import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  ParticipantError, claimIds, outcomes, parseCritique, parseProposal, type ClaimOutcome, type Critique, type Kind, type Proposal, type Voice,
} from './core/discussion.ts'
import type { Discussion, Failure } from './discuss.ts'
import { nextTask, type Launcher, type NextTask } from './next.ts'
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
}

// One confirmed run of the follow-up. Bound to the decision it was made from, so a changed
// decision gets a new task and a repeated click does not get a second run.
interface Confirmation {
  readonly decidedAt: string
  readonly confirmedAt: string
  readonly question: string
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
    const saved = JSON.parse(await readFile(file, 'utf8')) as Discussion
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
    const base = {
      id, kind, question: saved.question, startedAt: saved.startedAt, status: saved.status, updatedAt: mtime.toISOString(),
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
    const decision = kind === 'question' ? await readDecision(directory) : undefined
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

async function readDecision(directory: string): Promise<Decision | undefined> {
  const body = await readFile(join(directory, 'decision.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (body === undefined) return undefined
  const { choice, note, decidedAt } = JSON.parse(body) as Decision
  if (typeof choice !== 'string' || typeof note !== 'string' || typeof decidedAt !== 'string') throw new Error('Bad decision')
  return { choice, note, decidedAt }
}

// Kept beside the record, never inside it: the participants' answers stay as they were given.
export async function saveDecision(dir: string, id: string, value: unknown, now = new Date()): Promise<Decision> {
  const view = await readDiscussion(dir, id)
  if (view.kind !== 'question') throw new RequestError(409, '审阅记录用打分表，不记录决定')
  if (view.status === 'running') throw new RequestError(409, '讨论还没结束，暂时不能记录决定')
  const { choice, note } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const allowed = ['none', ...view.seats.filter(seat => seat.proposal).map(seat => seat.name)]
  if (typeof choice !== 'string' || !allowed.includes(choice)) throw new RequestError(400, '请选择一个结论，或选“都不采纳”')
  if (typeof note !== 'string' || note.length > NOTE_CHARS) throw new RequestError(400, '备注过长')
  const decision = { choice, note: note.trim(), decidedAt: now.toISOString() }
  await replace(join(dir, id, 'decision.json'), JSON.stringify(decision, null, 2) + '\n')
  return decision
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
      const view = await this.view(id)
      if (!view.decision || !view.next) throw new RequestError(409, '还没有可以执行的下一步')
      // The user confirms the task they saw, not one made from a decision changed meanwhile.
      if ((value as { decidedAt?: unknown } | null)?.decidedAt !== view.decision.decidedAt) throw new RequestError(409, '决定已经改变，请重新确认')
      const last = view.next.run?.status
      if (last === 'complete' || last === 'partial') throw new RequestError(409, '这一步已经执行过')
      for (const item of (await listDiscussions(this.dir)).discussions) {
        if (item.status === 'running' && !stale(await readDiscussion(this.dir, item.id))) throw new RequestError(409, '另一场讨论正在进行，请等它结束')
      }
      const confirmation: Confirmation = { decidedAt: view.decision.decidedAt, confirmedAt: new Date().toISOString(), question: view.next.question }
      await replace(join(this.dir, id, 'next.json'), JSON.stringify(confirmation, null, 2) + '\n')
      started = true
      // The result shows up as a new record; an error leaves none, which the state reports.
      this.launcher.run(view.next.question).catch(() => {}).finally(() => { this.active = undefined })
    } finally {
      if (!started) this.active = undefined
    }
  }
}

const ASSETS: Record<string, readonly [string, string]> = {
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
}

export function createUi(dir: string, launcher?: Launcher): Server {
  const runner = new Runner(dir, launcher)
  return createServer((request, response) => {
    handle(runner, request, response).catch((error: unknown) => {
      const known = error instanceof RequestError
      send(response, known ? error.code : 500, 'application/json', JSON.stringify({ error: known ? error.message : '本机服务出错' }))
    })
  })
}

async function handle(runner: Runner, request: IncomingMessage, response: ServerResponse) {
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
    const id = /^\/api\/discussions\/([\w-]+)$/.exec(path)?.[1]
    if (id) return json(await runner.view(id))
  }
  const target = /^\/api\/discussions\/([\w-]+)\/(decision|score|check|run)$/.exec(path)
  if (request.method === 'PUT' && target) {
    if (request.headers.origin !== 'http://' + host) throw new RequestError(403, '只能从 Bridge 页面提交')
    let value: unknown
    try {
      value = JSON.parse(await body(request))
    } catch (error) {
      throw error instanceof RequestError ? error : new RequestError(400, '请求格式不对')
    }
    const id = target[1]!
    if (target[2] === 'check') return json(await runner.check())
    if (target[2] === 'run') await runner.confirm(id, value)
    else await (target[2] === 'score' ? saveScore(dir, id, value) : saveDecision(dir, id, value))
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
