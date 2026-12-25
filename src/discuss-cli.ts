import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { discuss } from './discuss.ts'
import { nextTask } from './next.ts'
import { NativeParticipant, recordedBilling, statedBilling, type Family, type Statement } from './participants.ts'
import { readDiscussion, rebuildReport, saveDecision } from './ui.ts'

// npm run discuss -- [--config file] [--live] [--review material.txt] "question"
// --review appends the file to the question and asks for defects in it.
// Without --live it only checks clients, login and billing and shows what would be called.
// A complete review is scored blind, so its report is not printed: score it first.
//
// Saved discussions, the same as the page shows them and never calling a model:
//   --show <id>                               state, conclusions, decision and the version
//   --decide <id> --choice A|none --seen <version> [--note text]
//   --export <id>                             the report rebuilt from the record
// [--dir folder] picks the folder of the records, .bridge/discussions by default.

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', default: '.bridge/discuss.json' }, live: { type: 'boolean', default: false }, review: { type: 'string' },
    dir: { type: 'string', default: '.bridge/discussions' }, show: { type: 'string' }, decide: { type: 'string' }, export: { type: 'string' },
    choice: { type: 'string' }, note: { type: 'string', default: '' }, seen: { type: 'string' },
  },
})

if (values.show !== undefined || values.decide !== undefined || values.export !== undefined) {
  process.exitCode = await saved(resolve(values.dir))
  // Output to a pipe may still be queued: wait for it before the rest of this file is skipped.
  await new Promise(done => process.stdout.write('', done))
  process.exit()
}

const task = positionals.join(' ').trim()
if (!task) {
  console.error('用法：npm run discuss -- [--config 文件] [--live] [--review 材料文件] "问题"')
  console.error('　　　npm run discuss -- [--dir 目录] --show 编号 | --export 编号 | --decide 编号 --choice A --seen 版本 [--note 备注]')
  process.exit(2)
}

// Reads and decides through the same functions as the page, so both see the same version.
async function saved(dir: string): Promise<number> {
  try {
    if (values.export !== undefined) {
      process.stdout.write(await rebuildReport(dir, values.export))
      return 0
    }
    if (values.decide !== undefined) {
      if (values.choice === undefined || values.seen === undefined) {
        console.error('记录决定要写明 --choice（参与者字母或 none）和 --seen（--show 显示的版本）')
        return 2
      }
      const decision = await saveDecision(dir, values.decide, { choice: values.choice, note: values.note, revision: values.seen })
      console.log(decision.repeated ? '这个决定已经记录过，没有重复登记。' : '决定已记录。')
    }
    const view = await readDiscussion(dir, values.decide ?? values.show!)
    const lines = ['讨论 ' + view.id + '：' + view.status, '版本：' + view.revision, '问题：' + flat(view.question)]
    for (const { name, phase, reason } of view.failures) lines.push('- 参与者 ' + name + ' 在' + (phase === 'propose' ? '独立回答' : '互相质疑') + '阶段停止：' + reason)
    if (view.blind) {
      lines.push('这是还没打分的审阅：打分前不显示作者、意见和互评。')
    } else {
      for (const seat of view.seats) {
        const position = seat.critique?.position ?? seat.proposal?.position
        if (position) lines.push('- ' + seat.name + '：' + flat(position))
      }
      const count = (status: string) => view.outcomes.filter(item => item.status === status).length
      if (view.outcomes.length) lines.push('分歧 ' + count('disputed') + '，尚无定论 ' + count('open') + '，共识 ' + count('agreed') + '。')
      if (view.kind === 'question') {
        const { decision } = view
        lines.push(decision ? '决定：' + (decision.choice === 'none' ? '都不采纳' : '采纳 ' + decision.choice) + (decision.note ? '，备注：' + flat(decision.note) : '') + '（' + decision.decidedAt + '）'
          : view.status === 'running' ? '讨论还没结束。' : '还没有决定。用 --decide ' + view.id + ' --choice 字母 --seen ' + view.revision + ' 记录。')
        const next = decision && nextTask({ ...view, decision })
        if (next) lines.push('下一步要发出的问题：', next.question)
      }
    }
    console.log(lines.join('\n'))
    return 0
  } catch (error) {
    console.error('没有完成：' + (error instanceof Error ? error.message : String(error)))
    return 1
  }
}

function flat(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}

const question = values.review ? task + '\n\n' + await readFile(resolve(values.review), 'utf8') : task

interface Entry {
  readonly id: string
  readonly client: Family
  readonly executable: string
  readonly model?: string
  // Codex: the record written by its confirmation script, checked against live usage. It
  // must name the real path the check finds.
  readonly confirmationFile?: string
  // Other clients: what the user checked in the account settings. Real path, version and
  // account digest as the check prints them, and when.
  readonly billing?: Statement
}

const file = resolve(values.config)
const config = JSON.parse(await readFile(file, 'utf8')) as { participants: Entry[] }
const rawDir = resolve('.bridge/raw')
const participants = config.participants.map(({ id, client, executable, model, confirmationFile, billing }) => {
  if (client !== 'codex' && client !== 'claude' && client !== 'antigravity') throw new Error('Unknown client: ' + client)
  return new NativeParticipant(client, {
    id, executable,
    observe: async run => {
      await mkdir(rawDir, { recursive: true, mode: 0o700 })
      await writeFile(join(rawDir, Date.now() + '-' + client + '.json'), JSON.stringify(run, null, 2), { mode: 0o600 })
    },
    ...(model ? { model } : {}),
    billing: client === 'codex'
      ? confirmationFile ? recordedBilling(resolve(confirmationFile)) : async () => ({ kind: 'unknown' })
      : statedBilling(billing),
  })
})

const stop = new AbortController()
process.once('SIGINT', () => stop.abort())

if (!values.live) {
  console.log('预检：不调用模型，不消耗额度。')
  await Promise.all(participants.map(async item => {
    const state = await item.check(stop.signal).then(() => '可用', (error: Error) => '不可用，' + error.message)
    // What a statement has to name. Only the account digest is shown.
    const seen = state === '可用' ? undefined : item.observed()
    console.log('- ' + item.id + '：' + state + (seen ? '\n  本次检查到：路径 ' + seen.path + '，版本 ' + seen.version
      + (seen.account ? '，账户 ' + seen.account : '') : ''))
  }))
  console.log('加上 --live 后，每个可用的参与者最多被调用 2 次，合计最多 ' + participants.length * 2 + ' 次。')
} else {
  const { discussion, directory } = await discuss({
    question, kind: values.review ? 'review' : 'question', participants, outputDir: resolve('.bridge/discussions'), signal: stop.signal,
  })
  if (discussion.kind === 'review' && discussion.status === 'complete') {
    // Authors, stances and critiques would spoil the blind score.
    console.log('审阅已完成。打分前不显示作者、互评和报告。')
    console.log('打分：在网页打开这场审阅，或运行 npm run experiment -- sheet ' + directory)
  } else if (discussion.kind === 'review') {
    // Never scored, still never shown unasked: only the state and the fixed failure reasons.
    console.log('审阅未完整结束（' + discussion.status + '），不能打分，也不显示作者、意见和互评。')
    for (const { name, phase, reason } of discussion.failures) {
      console.log('- 参与者 ' + name + ' 在' + (phase === 'propose' ? '独立回答' : '互相质疑') + '阶段停止：' + reason)
    }
    console.log('确实要看时，打开记录目录里的 report.md。')
  } else {
    console.log(await readFile(join(directory, 'report.md'), 'utf8'))
  }
  console.log('记录：' + directory)
  if (discussion.status !== 'complete') process.exitCode = 1
}
