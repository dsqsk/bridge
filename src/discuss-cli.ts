import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadParticipants } from './discuss-config.ts'
import { DiscussionLedger } from './discussion-ledger.ts'
import { nativeLauncher } from './next.ts'
import { openDatabase } from './store.ts'
import { parseKey, pendingText, type Pending } from './ui-inbox.ts'
import { digest, Discussions, RequestError, type DiscussionView } from './ui.ts'

// npm run discuss -- [--config file] [--live] [--review material.txt] [--goal id@revision] "question"
// --review appends the file to the question and asks for defects in it.
// Without --live it only checks clients, login and billing and shows what would be called.
// A complete review is scored blind, so its report is not printed: score it first.
//
// Saved discussions, the same as the page shows them and never calling a model:
//   --show <id>                               state, conclusions, decision, next step and the version
//   --decide <id> --choice A|none --seen <version> [--note text]
//   --export <id>                             the report rebuilt from the record
// Running the next step, which spends quota like --live:
//   --confirm <id> --seen <version> [--calls n --process text --effects text]
//   --reconcile <id> --calls n --process text --effects text   an interrupted discussion: how far it got
//
// By default these work on .bridge/discussions.db and the records in --dir (.bridge/discussions).
// --connect <http://127.0.0.1:port> works on the project host that address belongs to (src/ui-cli.ts --project)
// instead: the same database and version as its page, the goal's questions, and discussions about a goal:
//   --inbox                                   the questions that wait for an answer
//   --answer <key> --choice <option id>       answer one of them, as listed by --inbox

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', default: '.bridge/discuss.json' }, live: { type: 'boolean', default: false }, review: { type: 'string' },
    dir: { type: 'string', default: '.bridge/discussions' }, show: { type: 'string' }, decide: { type: 'string' }, export: { type: 'string' },
    choice: { type: 'string' }, note: { type: 'string', default: '' }, seen: { type: 'string' },
    confirm: { type: 'string' }, reconcile: { type: 'string' }, calls: { type: 'string' }, process: { type: 'string' }, effects: { type: 'string' },
    connect: { type: 'string' }, inbox: { type: 'boolean', default: false }, answer: { type: 'string' }, goal: { type: 'string' },
  },
})

// A goal belongs to a project host. Without one, nothing here may run in its name: refused before anything is
// checked or asked, rather than dropped.
if (values.goal !== undefined && (values.connect === undefined || !values.live)) {
  console.error('--goal 只能和 --connect（项目宿主的地址）及 --live 一起用。没有发起，也没有调用任何客户端')
  process.exit(2)
}

// Every request to a host, or every call to the discussions of this folder: both answer in the same shapes.
interface Place {
  view(id: string): Promise<DiscussionView>
  decide(id: string, body: object): Promise<{ repeated: boolean }>
  report(id: string): Promise<string>
  confirm(id: string, body: object): Promise<{ discussion: string, repeated: boolean }>
  reconcile(id: string, body: object): Promise<void>
  start(body: object): Promise<{ discussion: string, repeated: boolean }>
  inbox(): Promise<Pending[]>
  answer(body: object): Promise<{ r: string, message?: string }>
  // Settles when what this command started has ended. A host runs it on its own.
  idle(): Promise<void>
  close(): void
}

function remote(address: string): Place {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(address)) throw new Error('--connect 只接受本机回环地址，例如 http://127.0.0.1:4870')
  // Only the host named: a redirect, wherever it points, is an error and is not followed.
  const fetch = (path: string, init: RequestInit = {}) => globalThis.fetch(address + path, { ...init, redirect: 'error' })
  const call = async (method: string, path: string, body?: object) => {
    const response = await fetch(path, {
      method, headers: { origin: address, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const value = await response.json() as Record<string, unknown>
    if (!response.ok) throw new Error(String(value['error'] ?? response.status))
    return value
  }
  const path = (id: string, action = '') => '/api/discussions/' + encodeURIComponent(id) + (action ? '/' + action : '')
  return {
    view: async id => await call('GET', path(id)) as unknown as DiscussionView,
    decide: async (id, body) => ({ repeated: (await call('PUT', path(id, 'decision'), body))['repeated'] === true }),
    report: async id => {
      const response = await fetch(path(id, 'report'))
      if (!response.ok) throw new Error(String(((await response.json()) as Record<string, unknown>)['error']))
      return await response.text()
    },
    confirm: async (id, body) => (await call('PUT', path(id, 'run'), body))['started'] as { discussion: string, repeated: boolean },
    reconcile: async (id, body) => { await call('PUT', path(id, 'reconcile'), body) },
    start: async body => await call('PUT', '/api/discussions', body) as unknown as { discussion: string, repeated: boolean },
    inbox: async () => {
      const listed = await call('GET', '/api/inbox')
      if (listed['available'] !== true) throw new Error('这个地址没有连接项目引擎')
      return listed['questions'] as Pending[]
    },
    answer: async body => {
      const response = await fetch('/api/inbox/answer', { method: 'PUT', headers: { origin: address }, body: JSON.stringify(body) })
      return await response.json() as { r: string, message?: string }
    },
    idle: async () => {},
    close: () => {},
  }
}

// Ctrl+C cancels what runs here: it ends as cancelled, recorded, instead of leaving it to be reconciled.
const interrupt = new AbortController()
process.once('SIGINT', () => interrupt.abort())

// The first run in a folder makes .bridge for the ledger. Only showing or exporting makes nothing: without a
// ledger yet, they read the records from before B13 as they are.
function local(dir: string): Place {
  const path = resolve('.bridge/discussions.db')
  const writes = values.live || values.decide !== undefined || values.confirm !== undefined || values.reconcile !== undefined
  if (writes) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const database = writes || existsSync(path) ? openDatabase(path) : undefined
  const discussions = new Discussions({
    dir, ...(database ? { ledger: new DiscussionLedger(database) } : {}),
    launcher: nativeLauncher(process.cwd(), { outputDir: dir, signal: interrupt.signal, config: resolve(values.config) }),
  })
  const project = () => { throw new Error('目标的问题在项目宿主里：先运行 ui-cli --project，再加 --connect 它显示的地址') }
  return {
    view: id => discussions.view(id), decide: (id, body) => discussions.decide(id, body), report: id => discussions.report(id),
    confirm: (id, body) => discussions.confirm(id, body), reconcile: async (id, body) => discussions.reconcile(id, body),
    start: body => discussions.start(body), inbox: project, answer: project,
    idle: () => discussions.idle(), close: () => database?.close(),
  }
}

// What the user states about an interrupted discussion. A number only; anything else is refused by the ledger.
const stated = () => values.calls === undefined ? undefined
  : { calls: /^\d+$/.test(values.calls) ? Number(values.calls) : values.calls, process: values.process ?? '', effects: values.effects ?? '' }

const RUN = {
  starting: '正在启动。', running: '正在进行。', complete: '已完成。', partial: '已结束，有人缺席。', failed: '没有形成讨论。', cancelled: '已取消。',
  abandoned: '中断后已核对。', unconfirmed: '没有在这里进行，可能在别处进行或已经中断。核对之前不会再执行。',
} as const

const saved = values.show ?? values.decide ?? values.export ?? values.confirm ?? values.reconcile
if (saved !== undefined || values.inbox || values.answer !== undefined || (values.live && values.connect !== undefined)) {
  process.exitCode = await command()
  // Output to a pipe may still be queued: wait for it before the rest of this file is skipped.
  await new Promise(done => process.stdout.write('', done))
  process.exit()
}

const task = positionals.join(' ').trim()
if (!task) {
  console.error('用法：npm run discuss -- [--config 文件] [--live] [--review 材料文件] "问题"')
  console.error('　　　npm run discuss -- [--dir 目录 | --connect 地址] --show 编号 | --export 编号 | --decide 编号 --choice A --seen 版本 [--note 备注]')
  console.error('　　　npm run discuss -- [--connect 地址] --confirm 编号 --seen 版本 [--calls 次数 --process 怎样确认已结束 --effects 其他影响]')
  console.error('　　　npm run discuss -- --connect 地址 --inbox | --answer 编号 --choice 选项 | --live [--goal 目标@版本] "问题"')
  process.exit(2)
}

const question = values.review ? task + '\n\n' + await readFile(resolve(values.review), 'utf8') : task

async function command(): Promise<number> {
  let place: Place | undefined
  try {
    place = values.connect !== undefined ? remote(values.connect) : local(resolve(values.dir))
    const code = await act(place)
    await place.idle()
    return code
  } catch (error) {
    console.error('没有完成：' + (error instanceof Error ? error.message : String(error)))
    return error instanceof RequestError && error.code === 400 ? 2 : 1
  } finally {
    place?.close()
  }
}

async function act(place: Place): Promise<number> {
  if (values.inbox) {
    process.stdout.write(pendingText(await place.inbox()))
    return 0
  }
  if (values.answer !== undefined) {
    const key = parseKey(values.answer)
    if (!key || values.choice === undefined) {
      console.error('答复要写明 --answer（--inbox 列出的编号，原样复制）和 --choice（所选一项的编号）')
      return 2
    }
    // The same answer sent again has the same number and is recorded once.
    const result = await place.answer({
      ...key, choice: values.choice,
      answerId: 'cli-' + digest([values.answer, values.choice]),
    })
    console.log(result.r === 'accepted' ? '答复已登记。' : result.r === 'duplicate' ? '这个答复已经登记过，没有重复登记。' : '没有登记：' + result.message)
    return result.r === 'refused' ? 1 : 0
  }
  if (values.live) {
    // Only with --connect: the host runs it in the project.
    const goal = values.goal === undefined ? undefined : /^(.+)@(\d+)$/.exec(values.goal)
    if (goal === null) {
      console.error('--goal 要写成 目标编号@版本，例如 g@1')
      return 2
    }
    const kind = values.review ? 'review' : 'question'
    const task = positionals.join(' ').trim()
    const asked = values.review ? task + '\n\n' + await readFile(resolve(values.review), 'utf8') : task
    const { discussion, repeated } = await place.start({
      question: asked, kind, requestId: 'cli-' + randomUUID().replaceAll('-', '').slice(0, 24),
      ...(goal ? { goal: { goalId: goal[1], goalRevision: Number(goal[2]) } } : {}),
    })
    console.log((repeated ? '这次请求已经登记过：' : '已发起讨论：') + discussion + '。进展用 --show 查看。')
    return 0
  }
  if (values.export !== undefined) {
    process.stdout.write(await place.report(values.export))
    return 0
  }
  if (values.reconcile !== undefined) {
    const given = stated()
    if (!given) {
      console.error('核对要写明 --calls（实际调用了几次）、--process（怎样确认已经结束）和 --effects（有没有别的影响）')
      return 2
    }
    await place.reconcile(values.reconcile, given)
    console.log('已记录核对结果。')
  }
  if (values.decide !== undefined) {
    if (values.choice === undefined || values.seen === undefined) {
      console.error('记录决定要写明 --choice（参与者字母或 none）和 --seen（--show 显示的版本）')
      return 2
    }
    const decision = await place.decide(values.decide, { choice: values.choice, note: values.note, revision: values.seen })
    console.log(decision.repeated ? '这个决定已经记录过，没有重复登记。' : '决定已记录。')
  }
  if (values.confirm !== undefined) {
    if (values.seen === undefined) {
      console.error('确认执行要写明 --seen（--show 显示的版本）')
      return 2
    }
    const given = stated()
    const view = await place.view(values.confirm)
    const run = view.next?.run
    const started = await place.confirm(values.confirm, {
      revision: values.seen, ...(given && run ? { reconciled: { discussion: run.discussion, ...given } } : {}),
    })
    console.log(started.repeated ? '这次确认已经登记过，没有再执行。' : '已开始执行：' + started.discussion)
    await place.idle()
  }
  const view = await place.view(saved!)
  console.log(describe(view))
  return 0
}

// The lines a terminal shows of what the page shows.
function describe(view: DiscussionView): string {
  const lines = ['讨论 ' + view.id + '：' + view.status, '版本：' + view.revision, '问题：' + flat(view.question)]
  if (view.goal) lines.push('目标：' + view.goal.goalId + '@' + view.goal.goalRevision)
  if (view.source === 'file') lines.push('这是 B13 之前的记录，只读。重新记录决定后转入账本。')
  if (view.status === 'reserved' || view.status === 'running') lines.push('已发出 ' + (view.asked ?? 0) + ' 次提问，收到 ' + (view.answered ?? 0) + ' 次回答。')
  for (const { name, phase, reason } of view.failures) lines.push('- 参与者 ' + name + ' 在' + (phase === 'propose' ? '独立回答' : '互相质疑') + '阶段停止：' + reason)
  if (view.blind) {
    lines.push('这是还没打分的审阅：打分前不显示作者、意见和互评。')
    return lines.join('\n')
  }
  for (const seat of view.seats) {
    const position = seat.critique?.position ?? seat.proposal?.position
    if (position) lines.push('- ' + seat.name + '：' + flat(position))
  }
  const count = (status: string) => view.outcomes.filter(item => item.status === status).length
  if (view.outcomes.length) lines.push('分歧 ' + count('disputed') + '，尚无定论 ' + count('open') + '，共识 ' + count('agreed') + '。')
  if (view.kind !== 'question') return lines.join('\n')
  const { decision, next } = view
  lines.push(decision ? '决定：' + (decision.choice === 'none' ? '都不采纳' : '采纳 ' + decision.choice) + (decision.note ? '，备注：' + flat(decision.note) : '') + '（' + decision.decidedAt + '）'
    : view.status === 'running' || view.status === 'reserved' ? '讨论还没结束。' : '还没有决定。用 --decide ' + view.id + ' --choice 字母 --seen ' + view.revision + ' 记录。')
  if (next) {
    lines.push('下一步要发出的问题：', next.question)
    const run = next.run
    if (run) lines.push('第 ' + run.attempt + ' 次执行（' + run.discussion + '）：' + RUN[run.status]
      + (run.status === 'unconfirmed' ? '已发出 ' + run.asked + ' 次提问，收到 ' + run.answered + ' 次回答。' : ''))
  }
  return lines.join('\n')
}

function flat(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}

if (!values.live) {
  const participants = await loadParticipants(resolve(values.config), resolve('.bridge/raw'))
  console.log('预检：不调用模型，不消耗额度。')
  await Promise.all(participants.map(async item => {
    const state = await item.check(interrupt.signal).then(() => '可用', (error: Error) => '不可用，' + error.message)
    // What a statement has to name. Only the account digest is shown.
    const seen = state === '可用' ? undefined : item.observed()
    console.log('- ' + item.id + '：' + state + (seen ? '\n  本次检查到：路径 ' + seen.path + '，版本 ' + seen.version
      + (seen.account ? '，账户 ' + seen.account : '') : ''))
  }))
  console.log('加上 --live 后，每个可用的参与者最多被调用 2 次，合计最多 ' + participants.length * 2 + ' 次。')
} else {
  // A discussion of this folder, recorded in .bridge/discussions.db as it runs and exported to --dir.
  const dir = resolve(values.dir)
  const place = local(dir)
  let id: string
  try {
    id = (await place.start({ question, kind: values.review ? 'review' : 'question', requestId: 'cli-' + randomUUID().replaceAll('-', '').slice(0, 24) })).discussion
    await place.idle()
  } catch (error) {
    console.error('没有发起：' + (error instanceof Error ? error.message : String(error)))
    place.close()
    process.exit(1)
  }
  const view = await place.view(id)
  const directory = join(dir, id)
  place.close()
  if (view.kind === 'review' && view.status === 'complete') {
    // Authors, stances and critiques would spoil the blind score.
    console.log('审阅已完成。打分前不显示作者、互评和报告。')
    console.log('打分：在网页打开这场审阅，或运行 npm run experiment -- sheet ' + directory)
  } else if (view.kind === 'review') {
    // Never scored, still never shown unasked: only the state and the fixed failure reasons.
    console.log('审阅未完整结束（' + view.status + '），不能打分，也不显示作者、意见和互评。')
    for (const { name, phase, reason } of view.failures) {
      console.log('- 参与者 ' + name + ' 在' + (phase === 'propose' ? '独立回答' : '互相质疑') + '阶段停止：' + reason)
    }
    console.log('确实要看时，打开记录目录里的 report.md。')
  } else {
    console.log(await readFile(join(directory, 'report.md'), 'utf8').catch(() => describe(view)))
  }
  console.log('记录：' + directory)
  if (view.status !== 'complete') process.exitCode = 1
}
