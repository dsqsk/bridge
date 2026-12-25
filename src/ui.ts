import { createHash, randomUUID } from 'node:crypto'
import { appendFile, lstat, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  ParticipantError, claimIds, outcomes, parseCritique, parseProposal, type ClaimOutcome, type Critique, type Kind, type Proposal, type Voice,
} from './core/discussion.ts'
import { report, type Discussion, type Failure } from './discuss.ts'
import { nextTask, type Launcher, type NextTask } from './next.ts'
import { answer, pending, type Desk } from './ui-inbox.ts'
import { blindSheet, compare, exposed, readMarks, type Comparison } from './experiment.ts'

// Local page over the saved discussions. It reads records and stores what the user decides.
// Only an explicit confirmation of the task made from a decision starts a discussion;
// opening, refreshing, deciding and checking never spend quota.
//
// Reviews are scored blind. Until the score sheet is complete, authors, stances and
// conclusions are left out of the response itself, not just hidden by the page.

export interface Decision {
  // Letter of the participant whose conclusion was adopted, or none of them.
  readonly choice: string
  readonly note: string
  readonly decidedAt: string
  // Missing in decisions saved before B13. answer: the same choice and note sent again from
  // the same version of the record, which is recorded once. basis: that version.
  readonly answer?: string
  readonly basis?: string
}

// One confirmed run of the follow-up. Bound to the decision it was made from, so a changed
// decision gets a new task and a repeated click does not get a second run.
interface Confirmation {
  readonly decidedAt: string
  readonly confirmedAt: string
  readonly question: string
  // What the user checked about earlier runs that were interrupted, before running again.
  readonly reconciled?: readonly Reconciled[]
}

// An interrupted follow-up may have spent quota. Running again needs the user to say how many
// calls it made, or that this cannot be told; 0 is not a guess.
export interface Reconciled {
  readonly discussion: string
  readonly calls: number | 'unknown'
  readonly at: string
}

export interface NextView extends NextTask {
  // Whether this page can start the follow-up at all.
  readonly runnable: boolean
  // starting: confirmed, no record yet. not-started: the process ended without a record.
  readonly run?: { readonly confirmedAt: string, readonly status: 'starting' | 'not-started' | 'interrupted' | Discussion['status'], readonly discussion?: string }
}

export interface Summary {
  readonly id: string
  readonly kind: Kind
  readonly question: string
  readonly startedAt: string
  readonly status: Discussion['status']
  // Question: a decision is stored. Review: the score sheet is complete.
  readonly decided: boolean
}

export interface DiscussionView extends Summary {
  // Last write of the record: a run that died still says running, only its age gives it away.
  readonly updatedAt: string
  // Digest of the record and the decision as read. The page and the CLI send it back with a
  // decision, so one made on what is no longer there is refused.
  readonly revision: string
  readonly seats: readonly {
    readonly name: string
    readonly proposed: boolean
    readonly critiqued: boolean
    // The rest is absent while blind.
    readonly participant?: string
    readonly proposal?: Proposal
    readonly critique?: Critique
  }[]
  readonly failures: readonly Failure[]
  readonly outcomes: readonly ClaimOutcome[]
  readonly decision?: Decision
  // Null when the decision gives no direction to act on.
  readonly next?: NextView | null
  readonly blind: boolean
  // Shuffled findings to score, present only while blind and complete.
  readonly findings?: readonly { readonly key: string, readonly text: string, readonly basis: string }[]
  // A complete review whose findings carry identity clues: it stays hidden, gets no sheet
  // and is not a valid blind sample.
  readonly unscorable?: true
  readonly comparison?: Comparison
}

const ID = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{8}$/
const STATUSES: readonly string[] = ['running', 'complete', 'partial', 'failed', 'cancelled']
const NOTE_CHARS = 4000
const BODY_BYTES = 32_768
// One answer may take 10 minutes: a running record left alone for longer belongs to a dead process.
const STALE_MS = 15 * 60_000

class RequestError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

export async function readDiscussion(dir: string, id: string): Promise<DiscussionView> {
  if (!ID.test(id)) throw new RequestError(404, '没有这场讨论')
  const directory = join(dir, id)
  const file = join(directory, 'discussion.json')
  const info = await lstat(directory).catch(() => undefined)
  if (!info?.isDirectory()) throw new RequestError(404, '没有这场讨论')
  try {
    const { mtime } = await lstat(file)
    const raw = await readFile(file, 'utf8')
    const saved = JSON.parse(raw) as Discussion
    if (saved.id !== id || typeof saved.question !== 'string' || !STATUSES.includes(saved.status)
      || Number.isNaN(Date.parse(saved.startedAt))) throw new Error('Bad record')
    // Records from before reviews existed carry no kind.
    const kind = (saved as { kind?: Kind }).kind ?? 'question'
    if (kind !== 'question' && kind !== 'review') throw new Error('Bad kind')
    const proposed = saved.seats.map(seat => ({
      name: String(seat.name), participant: String(seat.participant), critique: seat.critique,
      ...(seat.proposal ? { proposal: parseProposal(seat.proposal, kind) } : {}),
    }))
    const seats = proposed.map(({ critique, ...seat }) => {
      if (!critique) return seat
      const expected = proposed.flatMap(other => other.name !== seat.name && other.proposal ? claimIds(other.name, other.proposal) : [])
      return { ...seat, critique: parseCritique(critique, expected) }
    })
    const voices = seats.filter((seat): seat is typeof seat & Voice => 'proposal' in seat)
    const decided = kind === 'question' ? await readDecision(directory) : undefined
    const base = {
      id, kind, question: saved.question, startedAt: saved.startedAt, status: saved.status, updatedAt: mtime.toISOString(),
      revision: digest([raw, decided?.raw ?? '']),
      failures: saved.failures.map(({ name, phase, reason }) => ({ name: String(name), phase, reason: String(reason) })),
    }
    const stage = (seat: { proposal?: Proposal, critique?: Critique }) => ({ proposed: !!seat.proposal, critiqued: !!seat.critique })
    const comparison = kind === 'review' && saved.status === 'complete' ? await readComparison(directory, saved) : undefined
    // Only a scored review shows authors and critiques. One that ended partial, failed or
    // cancelled is never scored, so it stays blind: status, stages and fixed failure reasons.
    const blind = kind === 'review' && !comparison
    if (blind) return {
      ...base, blind, decided: false, outcomes: [], seats: seats.map(seat => ({ name: seat.name, ...stage(seat) })),
      ...(saved.status !== 'complete' ? {} : exposed(saved).length ? { unscorable: true as const } : { findings: readFindings(blindSheet(saved)) }),
    }
    const decision = decided?.decision
    return {
      ...base, blind, decided: decision !== undefined || comparison !== undefined,
      seats: seats.map(seat => ({ ...seat, ...stage(seat) })),
      ...(comparison ? { comparison } : {}),
      outcomes: voices.length > 1 ? outcomes(voices) : [],
      ...(decision ? { decision } : {}),
    }
  } catch {
    throw new RequestError(422, '记录损坏，无法显示')
  }
}

// The report rebuilt from the record alone, with the decision after it. Nothing is written: the
// report.md beside the record may be lost or old, the record is what counts. A review that is
// not scored stays blind here as well.
export async function rebuildReport(dir: string, id: string): Promise<string> {
  const view = await readDiscussion(dir, id)
  if (view.blind) throw new RequestError(409, '这场审阅还没有打分，打分前不导出作者、互评和报告')
  const saved = JSON.parse(await readFile(join(dir, id, 'discussion.json'), 'utf8')) as Discussion
  const body = report({ ...saved, kind: view.kind })
  if (!view.decision) return body
  const { choice, note, decidedAt } = view.decision
  return body + ['## 你的决定', '', (choice === 'none' ? '都不采纳。' : '采纳 ' + choice + ' 的结论。') + '记录于 ' + decidedAt + '。',
    ...(note ? ['', '备注：' + note.replace(/\s+/g, ' ').trim()] : []), ''].join('\n') + '\n'
}

// Newest first. A damaged record is named rather than hidden, and does not break the rest.
export async function listDiscussions(dir: string): Promise<{ discussions: Summary[], unreadable: string[] }> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const discussions: Summary[] = []
  const unreadable: string[] = []
  for (const name of names.filter(item => ID.test(item)).sort().reverse()) {
    try {
      const { id, kind, question, startedAt, status, decided } = await readDiscussion(dir, name)
      discussions.push({ id, kind, question, startedAt, status, decided })
    } catch {
      unreadable.push(name)
    }
  }
  return { discussions, unreadable }
}

const readFindings = (sheet: string) =>
  [...sheet.matchAll(/^- \[([0-9a-f]{6})\] 判定：\n  - 问题：(.*)\n  - 依据：(.*)$/gm)]
    .map(([, key, text, basis]) => ({ key: key!, text: text!, basis: basis! }))

// The sheet is the same file the experiment command reads and writes, so either can be used.
async function readComparison(directory: string, discussion: Discussion): Promise<Comparison | undefined> {
  const sheet = await readFile(join(directory, 'sheet.md'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (sheet === undefined) return undefined
  try {
    return compare(discussion, readMarks(sheet))
  } catch {
    return undefined // Not fully marked yet.
  }
}

export async function saveScore(dir: string, id: string, value: unknown): Promise<void> {
  const view = await readDiscussion(dir, id)
  if (!view.findings) throw new RequestError(409, view.comparison ? '已经揭晓，打分不能再改'
    : view.unscorable ? '意见里有身份线索，不能作为盲样打分' : '这条记录不需要打分')
  const { marks, judgeMinutes, fixMinutes } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  for (const minutes of [judgeMinutes, fixMinutes]) {
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 6000) throw new RequestError(400, '用时请填整数分钟')
  }
  const given = (typeof marks === 'object' && marks !== null ? marks : {}) as Record<string, unknown>
  const valid = (mark: unknown) => typeof mark === 'string' && /^(P[1-9]\d?|-|x)$/.test(mark)
  if (Object.keys(given).length !== view.findings.length || !view.findings.every(({ key }) => Object.hasOwn(given, key) && valid(given[key]))) {
    throw new RequestError(400, '每条意见都要有判定')
  }
  const directory = join(dir, id)
  const discussion = JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8')) as Discussion
  const blank = blindSheet(discussion)
  const filled = blank.replace(/^(- \[([0-9a-f]{6})\] 判定：)$/gm, (_, start: string, key: string) => start + String(given[key]))
    + '\n判断意见用时：' + judgeMinutes + ' 分钟\n\n预计修改用时：' + fixMinutes + ' 分钟\n'
  compare(discussion, readMarks(filled))
  const file = join(directory, 'sheet.md')
  // A sheet someone began to fill by hand is kept under another name.
  const old = await readFile(file, 'utf8').catch(() => blank)
  if (old !== blank) await rename(file, join(directory, 'sheet-' + randomUUID().slice(0, 8) + '.md'))
  await replace(file, filled)
}

async function replace(file: string, content: string) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, content, { mode: 0o600 })
  await rename(temporary, file)
}

async function readDecision(directory: string): Promise<{ decision: Decision, raw: string } | undefined> {
  const body = await readFile(join(directory, 'decision.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (body === undefined) return undefined
  const { choice, note, decidedAt, answer, basis } = JSON.parse(body) as Decision
  if (typeof choice !== 'string' || typeof note !== 'string' || typeof decidedAt !== 'string') throw new Error('Bad decision')
  if ((answer !== undefined && typeof answer !== 'string') || (basis !== undefined && typeof basis !== 'string')) throw new Error('Bad decision')
  return { decision: { choice, note, decidedAt, ...(answer === undefined ? {} : { answer }), ...(basis === undefined ? {} : { basis }) }, raw: body }
}

export const digest = (parts: readonly string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)

// Kept beside the record, never inside it: the participants' answers stay as they were given.
// The decision names the version of the record it was made on. Sent again unchanged it is
// recorded once; made on a version that is no longer there it is refused, so an old page or
// a second window cannot overwrite a newer decision. Every accepted one is added to
// decisions.jsonl, so a changed mind leaves the earlier decision in the history.
export async function saveDecision(dir: string, id: string, value: unknown, now = new Date()): Promise<Decision & { readonly repeated: boolean }> {
  const { choice, note, revision } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  if (typeof note !== 'string' || note.length > NOTE_CHARS) throw new RequestError(400, '备注过长')
  if (typeof revision !== 'string' || !/^[0-9a-f]{16}$/.test(revision)) throw new RequestError(400, '缺少页面看到的记录版本，请刷新后再决定')
  if (!ID.test(id)) throw new RequestError(404, '没有这场讨论')
  const directory = join(dir, id)
  return exclusive(directory, async () => {
    const view = await readDiscussion(dir, id)
    if (view.kind !== 'question') throw new RequestError(409, '审阅记录用打分表，不记录决定')
    if (view.status === 'running') throw new RequestError(409, '讨论还没结束，暂时不能记录决定')
    const allowed = ['none', ...view.seats.filter(seat => seat.proposal).map(seat => seat.name)]
    if (typeof choice !== 'string' || !allowed.includes(choice)) throw new RequestError(400, '请选择一个结论，或选“都不采纳”')
    const answer = digest([id, revision, choice, note.trim()])
    if (view.decision?.answer === answer) return { ...view.decision, repeated: true }
    if (view.revision !== revision) throw new RequestError(409, '这场讨论的记录或决定在你打开之后有了变化，请刷新后再决定')
    const decision: Decision = { choice, note: note.trim(), decidedAt: now.toISOString(), answer, basis: revision }
    await appendFile(join(directory, 'decisions.jsonl'), JSON.stringify(decision) + '\n', { mode: 0o600 })
    await replace(join(directory, 'decision.json'), JSON.stringify(decision, null, 2) + '\n')
    return { ...decision, repeated: false }
  })
}

// One writer of a record's decision and confirmation at a time, also across processes: the
// page and the CLI may write at once. A lock left by a process that died is taken over after
// LOCK_MS, which is far longer than any write under it.
const LOCK_MS = 30_000
const queues = new Map<string, Promise<unknown>>()
async function exclusive<T>(directory: string, body: () => Promise<T>): Promise<T> {
  const before = queues.get(directory) ?? Promise.resolve()
  const run = before.catch(() => {}).then(async () => {
    const lock = join(directory, 'decision.lock')
    const handle = await open(lock, 'wx', 0o600).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new RequestError(404, '没有这场讨论')
      if (error.code !== 'EEXIST') throw error
      const age = await lstat(lock).then(info => Date.now() - info.mtimeMs, () => 0)
      if (age < LOCK_MS) throw new RequestError(409, '另一处正在保存这场讨论，请稍后再试')
      await rm(lock, { force: true })
      return open(lock, 'wx', 0o600)
    })
    try {
      return await body()
    } finally {
      await handle.close()
      await rm(lock, { force: true })
    }
  })
  queues.set(directory, run)
  try {
    return await run
  } finally {
    if (queues.get(directory) === run) queues.delete(directory)
  }
}

async function readConfirmation(directory: string): Promise<Confirmation | undefined> {
  const body = await readFile(join(directory, 'next.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  return body === undefined ? undefined : JSON.parse(body) as Confirmation
}

const stale = (view: DiscussionView) => Date.now() - Date.parse(view.updatedAt) > STALE_MS

// Starts follow-ups for one page. At most one discussion runs at a time.
class Runner {
  readonly dir: string
  readonly launcher: Launcher | undefined
  private active: string | undefined

  constructor(dir: string, launcher: Launcher | undefined) {
    this.dir = dir
    this.launcher = launcher
  }

  async view(id: string): Promise<DiscussionView> {
    const view = await readDiscussion(this.dir, id)
    if (!view.decision) return view
    const task = nextTask({ ...view, decision: view.decision })
    if (!task) return { ...view, next: null }
    const saved = await readConfirmation(join(this.dir, id))
    const run = saved?.decidedAt === view.decision.decidedAt ? await this.state(id, saved) : undefined
    return { ...view, next: { ...task, runnable: this.launcher !== undefined, ...(run ? { run } : {}) } }
  }

  private async state(id: string, { confirmedAt, question }: Confirmation): Promise<NonNullable<NextView['run']>> {
    // The follow-up names its own record; it is found by its question and start time.
    const from = Math.floor(Date.parse(confirmedAt) / 1000) * 1000
    const started = (await listDiscussions(this.dir)).discussions
      .find(item => item.id !== id && item.question === question && Date.parse(item.startedAt) >= from)
    if (!started) return { confirmedAt, status: this.active === id ? 'starting' : 'not-started' }
    const status = started.status === 'running' && stale(await readDiscussion(this.dir, started.id)) ? 'interrupted' : started.status
    return { confirmedAt, status, discussion: started.id }
  }

  async check() {
    if (!this.launcher) throw new RequestError(409, '这个目录的记录不能从网页执行')
    try {
      return { participants: await this.launcher.check() }
    } catch (error) {
      throw new RequestError(502, error instanceof ParticipantError ? error.message : '检查没有完成')
    }
  }

  async confirm(id: string, value: unknown): Promise<void> {
    if (!this.launcher) throw new RequestError(409, '这个目录的记录不能从网页执行')
    if (this.active) throw new RequestError(409, '另一场讨论正在进行，请等它结束')
    // Taken before the first await, so two clicks cannot both pass.
    this.active = id
    let started = false
    try {
      const { decidedAt, after, reconciled } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
      const confirmation = await exclusive(join(this.dir, id), async () => {
        const view = await this.view(id)
        if (!view.decision || !view.next) throw new RequestError(409, '还没有可以执行的下一步')
        // The user confirms the task they saw, not one made from a decision changed meanwhile.
        if (decidedAt !== view.decision.decidedAt) throw new RequestError(409, '决定已经改变，请重新确认')
        const run = view.next.run
        // The attempt the page showed, or null for none. A click sent twice, or from a page that
        // has not seen the last attempt, does not start another one.
        if (after !== (run?.confirmedAt ?? null)) throw new RequestError(409, '执行情况已经变化，请刷新后再确认')
        if (run?.status === 'complete' || run?.status === 'partial') throw new RequestError(409, '这一步已经执行过')
        const saved = await readConfirmation(join(this.dir, id))
        const checked = [...saved?.reconciled ?? []]
        if (run?.status === 'interrupted') {
          // Its calls may have been made. Saying "run again" is not enough to find out.
          const { discussion, calls } = (typeof reconciled === 'object' && reconciled !== null ? reconciled : {}) as Record<string, unknown>
          if (typeof discussion !== 'string' || discussion !== run.discussion || !(calls === 'unknown' || (Number.isInteger(calls) && (calls as number) >= 0 && (calls as number) <= 100))) {
            throw new RequestError(409, '上一次执行中断了，结果不明。先核对它调用了几次客户端（查不清就填“不知道”），再确认重新执行')
          }
          checked.push({ discussion, calls: calls as number | 'unknown', at: new Date().toISOString() })
        }
        for (const item of (await listDiscussions(this.dir)).discussions) {
          if (item.status === 'running' && !stale(await readDiscussion(this.dir, item.id))) throw new RequestError(409, '另一场讨论正在进行，请等它结束')
        }
        const made: Confirmation = {
          decidedAt: view.decision.decidedAt, confirmedAt: new Date().toISOString(), question: view.next.question,
          ...(checked.length ? { reconciled: checked } : {}),
        }
        await replace(join(this.dir, id, 'next.json'), JSON.stringify(made, null, 2) + '\n')
        return made
      })
      started = true
      // The result shows up as a new record; an error leaves none, which the state reports.
      this.launcher.run(confirmation.question).catch(() => {}).finally(() => { this.active = undefined })
    } finally {
      if (!started) this.active = undefined
    }
  }
}

const ASSETS: Record<string, readonly [string, string]> = {
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
}

// The engine's questions, when this page runs beside one. The user is the one person at this
// machine, as the ledger knows them.
export interface Inbox {
  readonly desk: Desk
  readonly user: string
}

export function createUi(dir: string, launcher?: Launcher, inbox?: Inbox): Server {
  const runner = new Runner(dir, launcher)
  return createServer((request, response) => {
    handle(runner, inbox, request, response).catch((error: unknown) => {
      const known = error instanceof RequestError
      send(response, known ? error.code : 500, 'application/json', JSON.stringify({ error: known ? error.message : '本机服务出错' }))
    })
  })
}

async function handle(runner: Runner, inbox: Inbox | undefined, request: IncomingMessage, response: ServerResponse) {
  const { dir } = runner
  // Any website can reach a local port; a rebound domain still sends its own Host.
  const host = request.headers.host ?? ''
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new RequestError(403, '只能从本机打开')
  const path = (request.url ?? '/').split('?')[0]!
  const json = (value: unknown) => send(response, 200, 'application/json', JSON.stringify(value))

  if (request.method === 'GET') {
    const asset = Object.hasOwn(ASSETS, path) ? ASSETS[path] : undefined
    if (asset) return send(response, 200, asset[1], await readFile(new URL('./ui/' + asset[0], import.meta.url)))
    if (path === '/api/discussions') return json(await listDiscussions(dir))
    if (path === '/api/inbox') return json(inbox ? { available: true, questions: await pending(inbox.desk) } : { available: false, questions: [] })
    const id = /^\/api\/discussions\/([\w-]+)$/.exec(path)?.[1]
    if (id) return json(await runner.view(id))
  }
  const target = /^\/api\/discussions\/([\w-]+)\/(decision|score|check|run)$/.exec(path)
  const answering = path === '/api/inbox/answer'
  if (request.method === 'PUT' && (target || answering)) {
    if (request.headers.origin !== 'http://' + host) throw new RequestError(403, '只能从 Bridge 页面提交')
    let value: unknown
    try {
      value = JSON.parse(await body(request))
    } catch (error) {
      throw error instanceof RequestError ? error : new RequestError(400, '请求格式不对')
    }
    if (answering) {
      if (!inbox) throw new RequestError(409, '这个页面没有连接 Bridge 引擎，不能回答目标的问题')
      const result = await answer(inbox.desk, inbox.user, value)
      if (result.r !== 'refused') return json(result)
      return send(response, result.reason === 'invalid' || result.reason === 'not_an_option' ? 400 : 409, 'application/json',
        JSON.stringify({ error: result.message, ...result }))
    }
    const id = target![1]!
    if (target![2] === 'check') return json(await runner.check())
    if (target![2] === 'run') await runner.confirm(id, value)
    else await (target![2] === 'score' ? saveScore(dir, id, value) : saveDecision(dir, id, value))
    return json(await runner.view(id))
  }
  throw new RequestError(404, '没有这个页面')
}

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > BODY_BYTES) throw new RequestError(413, '内容过长')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(response: ServerResponse, code: number, type: string, content: string | Buffer) {
  response.writeHead(code, {
    'content-type': type + '; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  })
  response.end(content)
}
