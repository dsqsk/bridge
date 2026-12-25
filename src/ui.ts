import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  ParticipantError, claimIds, outcomes, parseCritique, parseProposal, type ClaimOutcome, type Critique, type Kind, type Proposal, type Voice,
} from './core/discussion.ts'
import { report, type Discussion, type Failure } from './discuss.ts'
import type { Attempt, DiscussionLedger, DiscussionRecord, Reason, Refused, Status } from './discussion-ledger.ts'
import { nextTask, type Launcher, type NextTask } from './next.ts'
import { answer, pending, type Desk } from './ui-inbox.ts'
import { blindSheet, compare, exposed, readMarks, type Comparison } from './experiment.ts'

// The discussions of one place, for the local page and the terminal alike. Both go through one Discussions,
// so they show one version and record one decision per answer.
//
// With a ledger, a discussion started here, its progress, the user's decision, the confirmation of the next
// step and what a user confirmed after an interruption all live in the database (discussion-ledger.ts). The
// folder holds an export of each discussion, written as it runs, and the records from before B13. Those are
// read as they are and never written; a decision on one takes it over into the ledger first. Without a ledger
// everything is only read, apart from the blind score sheet, which is a file of the experiment as before.
//
// Only an explicit confirmation runs anything. Opening, refreshing, deciding and checking never spend quota.
// Reviews are scored blind. Until the score sheet is complete, authors, stances and conclusions are left out
// of the response itself, not just hidden by the page.

export interface Decision {
  // Letter of the participant whose conclusion was adopted, or none of them.
  readonly choice: string
  readonly note: string
  readonly decidedAt: string
}

// The latest attempt at the follow-up. starting and running: under way in this process. unconfirmed:
// reserved or running, but not here, so it may run elsewhere or have been interrupted. Nobody can tell
// until a user states how many calls it made, and until then nothing runs again.
export interface RunView {
  readonly attempt: number
  readonly discussion: string
  readonly status: 'starting' | 'running' | 'unconfirmed' | Exclude<Status, 'reserved' | 'running'>
  // Questions sent and answers received, as recorded before and after each call.
  readonly asked: number
  readonly answered: number
  // What a user confirmed it spent, once it was interrupted.
  readonly calls?: number
}

export interface NextView extends NextTask {
  // Whether this page can start the follow-up at all.
  readonly runnable: boolean
  readonly run?: RunView
}

export interface Summary {
  readonly id: string
  readonly kind: Kind
  readonly question: string
  readonly startedAt: string
  readonly status: Status
  // Question: a decision is stored. Review: the score sheet is complete.
  readonly decided: boolean
  // ledger: recorded in the database. file: a record from before B13, only read.
  readonly source: 'ledger' | 'file'
  readonly goal?: { readonly goalId: string, readonly goalRevision: number }
}

export interface DiscussionView extends Summary {
  readonly updatedAt: string
  // What the page and the terminal send back with a decision or a confirmation, so that one made on what is
  // no longer there is refused. The version in the ledger; for a file, a digest of what was read.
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
  // A follow-up: the discussion and attempt it carries out.
  readonly parent?: { readonly id: string, readonly attempt: number }
  // Questions sent and answers received so far.
  readonly asked?: number
  readonly answered?: number
}

const ID = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{8}$/
const STATUSES: readonly string[] = ['running', 'complete', 'partial', 'failed', 'cancelled']
const NOTE_CHARS = 4000
// Room for the material of a review, which may be 24 000 characters.
const BODY_BYTES = 131_072
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/

export class RequestError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

const REFUSALS: Readonly<Record<Reason, readonly [number, string]>> = {
  invalid: [400, '请求不完整'],
  not_an_option: [400, '请选择一个结论，或选“都不采纳”'],
  unknown_discussion: [404, '没有这场讨论'],
  stale_version: [409, '这场讨论的记录、决定或执行情况在你打开之后有了变化，请刷新后再操作'],
  conflicting_duplicate: [409, '同一个请求编号已经登记过不同的内容，这次没有登记'],
  not_ended: [409, '讨论还没结束，暂时不能记录决定'],
  not_a_question: [409, '审阅记录用打分表，不记录决定'],
  no_next: [409, '还没有可以执行的下一步'],
  attempt_open: [409, '上一次执行还没有结束，或者已经中断、结果不明。先核对它调用了几次客户端、怎样确认已经结束，再确认重新执行'],
  already_done: [409, '这一步已经执行过'],
  busy: [409, '另一场讨论正在进行或等待核对，请等它结束'],
  not_open: [409, '这场讨论没有在等核对'],
  calls_required: [409, '要写明上一次实际调用了几次客户端（不少于收到的回答，不多于发出的问题），以及怎样确认它已经结束、有没有别的影响。查不清就不能重新执行'],
  unknown_goal: [409, '没有这个目标'],
  goal_cancelled: [409, '目标已经取消'],
  stale_goal: [409, '目标在你看过之后有了新版本，请按新版本重新发起'],
  stale_decision: [409, '决定在确认之后改过，按旧决定的执行已经停止，请按新决定重新确认'],
  read_only: [409, '这里的记录只读'],
  exists: [409, '这场讨论已经在账本里，请刷新后再决定'],
}

function fail(result: Refused): never {
  const [code, message] = REFUSALS[result.reason]
  throw new RequestError(code, message)
}

// ---------- Records from before B13 ----------

// Read from the folder as written. Never written here.
export async function readDiscussion(dir: string, id: string): Promise<DiscussionView> {
  if (!ID.test(id)) throw new RequestError(404, '没有这场讨论')
  const directory = join(dir, id)
  const info = await lstat(directory).catch(() => undefined)
  if (!info?.isDirectory()) throw new RequestError(404, '没有这场讨论')
  try {
    const { saved, raw, mtime } = await readFileRecord(directory, id)
    const decided = saved.kind === 'question' ? await readDecision(directory) : undefined
    return await present(saved, {
      directory, updatedAt: mtime.toISOString(), revision: digest([raw, decided?.raw ?? '']), source: 'file',
      ...(decided ? { decision: decided.decision } : {}),
    })
  } catch {
    throw new RequestError(422, '记录损坏，无法显示')
  }
}

async function readFileRecord(directory: string, id: string): Promise<{ saved: Discussion, raw: string, mtime: Date }> {
  const file = join(directory, 'discussion.json')
  const { mtime } = await lstat(file)
  const raw = await readFile(file, 'utf8')
  const saved = JSON.parse(raw) as Discussion
  if (saved.id !== id || typeof saved.question !== 'string' || !STATUSES.includes(saved.status)
    || Number.isNaN(Date.parse(saved.startedAt)) || !Array.isArray(saved.seats) || !Array.isArray(saved.failures)) throw new Error('Bad record')
  // Records from before reviews existed carry no kind.
  const kind = (saved as { kind?: Kind }).kind ?? 'question'
  if (kind !== 'question' && kind !== 'review') throw new Error('Bad kind')
  const seats = saved.seats.map(seat => ({
    name: String(seat.name), participant: String(seat.participant), ...(seat.critique ? { critique: seat.critique } : {}),
    ...(seat.proposal ? { proposal: parseProposal(seat.proposal, kind) } : {}),
  }))
  return { saved: { ...saved, kind, seats, failures: saved.failures.map(({ name, phase, reason }) => ({ name: String(name), phase, reason: String(reason) })) }, raw, mtime }
}

async function readDecision(directory: string): Promise<{ decision: Decision, raw: string } | undefined> {
  const body = await readFile(join(directory, 'decision.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (body === undefined) return undefined
  const { choice, note, decidedAt } = JSON.parse(body) as Decision
  if (typeof choice !== 'string' || typeof note !== 'string' || typeof decidedAt !== 'string') throw new Error('Bad decision')
  return { decision: { choice, note, decidedAt }, raw: body }
}

// Newest first. A damaged record is named rather than hidden, and does not break the rest.
export async function listDiscussions(dir: string, skip: ReadonlySet<string> = new Set()): Promise<{ discussions: Summary[], unreadable: string[] }> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const discussions: Summary[] = []
  const unreadable: string[] = []
  for (const name of names.filter(item => ID.test(item) && !skip.has(item)).sort().reverse()) {
    try {
      discussions.push(summary(await readDiscussion(dir, name)))
    } catch {
      unreadable.push(name)
    }
  }
  return { discussions, unreadable }
}

const summary = ({ id, kind, question, startedAt, status, decided, source, goal }: DiscussionView): Summary =>
  ({ id, kind, question, startedAt, status, decided, source, ...(goal ? { goal } : {}) })

// ---------- One view for both sources ----------

interface Presented {
  readonly directory: string
  readonly updatedAt: string
  readonly revision: string
  readonly source: Summary['source']
  readonly decision?: Decision
}

async function present(saved: Omit<Discussion, 'status'> & { readonly status: Status }, { directory, updatedAt, revision, source, decision }: Presented): Promise<DiscussionView> {
  const { id, kind } = saved
  const seats = saved.seats.map(({ critique, ...seat }) => {
    if (!critique) return seat
    const expected = saved.seats.flatMap(other => other.name !== seat.name && other.proposal ? claimIds(other.name, other.proposal) : [])
    return { ...seat, critique: parseCritique(critique, expected) }
  })
  const voices = seats.filter((seat): seat is typeof seat & Voice => seat.proposal !== undefined)
  const base = {
    id, kind, question: saved.question, startedAt: saved.startedAt, status: saved.status, updatedAt, revision, source,
    failures: saved.failures.map(({ name, phase, reason }) => ({ name, phase, reason })),
  }
  const stage = (seat: { proposal?: Proposal, critique?: Critique }) => ({ proposed: !!seat.proposal, critiqued: !!seat.critique })
  const complete = saved.status === 'complete'
  const asRecord = { ...saved, seats, status: 'complete' } as Discussion
  const comparison = kind === 'review' && complete ? await readComparison(directory, asRecord) : undefined
  // Only a scored review shows authors and critiques. One that ended partial, failed or
  // cancelled is never scored, so it stays blind: status, stages and fixed failure reasons.
  const blind = kind === 'review' && !comparison
  if (blind) return {
    ...base, blind, decided: false, outcomes: [], seats: seats.map(seat => ({ name: seat.name, ...stage(seat) })),
    ...(!complete ? {} : exposed(asRecord).length ? { unscorable: true as const } : { findings: readFindings(blindSheet(asRecord)) }),
  }
  return {
    ...base, blind, decided: decision !== undefined || comparison !== undefined,
    seats: seats.map(seat => ({ ...seat, ...stage(seat) })),
    ...(comparison ? { comparison } : {}),
    outcomes: voices.length > 1 ? outcomes(voices) : [],
    ...(decision ? { decision } : {}),
  }
}

const readFindings = (sheet: string) =>
  [...sheet.matchAll(/^- \[([0-9a-f]{6})\] 判定：\n  - 问题：(.*)\n  - 依据：(.*)$/gm)]
    .map(([, key, text, basis]) => ({ key: key!, text: text!, basis: basis! }))

// The first complete score given on a page, whichever process gave it. Made with link(), which fails when the
// file exists, so of two scores sent at once exactly one is made and the other is refused. Never replaced.
const SCORED = 'scored.md'

const readOptional = (file: string) => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return undefined
  throw error
})

// The sheet is the same file the experiment command reads and writes, so either can be used. A score made on
// a page counts first: it is what was revealed.
async function readComparison(directory: string, discussion: Discussion): Promise<Comparison | undefined> {
  const sheet = await readOptional(join(directory, SCORED)) ?? await readOptional(join(directory, 'sheet.md'))
  if (sheet === undefined) return undefined
  try {
    return compare(discussion, readMarks(sheet))
  } catch {
    return undefined // Not fully marked yet.
  }
}

async function replace(file: string, content: string) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, content, { mode: 0o600 })
  await rename(temporary, file)
}

export const digest = (parts: readonly string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)

// ---------- The service ----------

export interface DiscussionsOptions {
  // Exports of the ledger's discussions, and the records from before B13.
  readonly dir: string
  // Without it, nothing but the blind score is written.
  readonly ledger?: DiscussionLedger
  // Without it, nothing runs from here.
  readonly launcher?: Launcher
  // The one person at this machine. Requests never name who they are.
  readonly user?: string
}

export class Discussions {
  readonly dir: string
  readonly #ledger: DiscussionLedger | undefined
  readonly #launcher: Launcher | undefined
  readonly #principal: string
  // Discussions this process runs now, by id.
  readonly #active = new Map<string, Promise<void>>()

  constructor({ dir, ledger, launcher, user = 'local' }: DiscussionsOptions) {
    this.dir = dir
    this.#ledger = ledger
    this.#launcher = launcher
    this.#principal = 'user:' + user
  }

  get runnable(): boolean {
    return this.#launcher !== undefined && this.#ledger !== undefined
  }

  async list(): Promise<{ discussions: Summary[], unreadable: string[] }> {
    const ids = this.#ledger?.list() ?? []
    const own = await Promise.all(ids.map(async id => summary(await this.view(id))))
    const files = await listDiscussions(this.dir, new Set(ids))
    return { discussions: [...own, ...files.discussions].sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0), unreadable: files.unreadable }
  }

  async view(id: string): Promise<DiscussionView> {
    if (!ID.test(id)) throw new RequestError(404, '没有这场讨论')
    let record: DiscussionRecord | undefined
    try {
      record = this.#ledger?.read(id)
    } catch {
      throw new RequestError(422, '记录损坏，无法显示')
    }
    if (!record) return this.#fileView(id)
    const decision = record.decision && { choice: record.decision.choice, note: record.decision.note, decidedAt: record.decision.decidedAt }
    const view = await present({
      id, kind: record.kind, question: record.question, startedAt: record.startedAt ?? record.createdAt, status: record.status,
      seats: record.seats.map(seat => ({ ...seat })), failures: [...record.failures],
    }, { directory: join(this.dir, id), updatedAt: record.updatedAt, revision: String(record.version), source: 'ledger', ...(decision ? { decision } : {}) })
    const extra = {
      ...(record.goal ? { goal: record.goal } : {}), ...(record.parent ? { parent: record.parent } : {}),
      asked: record.asked, answered: record.answered,
    }
    if (view.blind || !record.decision) return { ...view, ...extra }
    const { next } = record.decision
    if (!next) return { ...view, ...extra, next: null }
    const run = this.#shown(record)
    return { ...view, ...extra, next: { ...next, runnable: this.runnable, ...(run ? { run } : {}) } }
  }

  // A record from before B13: its decision is shown with the task that follows from it, which does not run
  // from here. Deciding again takes the record over into the ledger.
  async #fileView(id: string): Promise<DiscussionView> {
    const view = await readDiscussion(this.dir, id)
    if (!view.decision) return view
    const task = nextTask({ ...view, decision: view.decision })
    return { ...view, next: task ? { ...task, runnable: false } : null }
  }

  // The attempt of the decision shown, or one still open from an earlier decision, which blocks.
  #shown({ attempts, decision }: DiscussionRecord): RunView | undefined {
    const last: Attempt | undefined = attempts.at(-1)
    if (!last) return undefined
    const open = last.status === 'reserved' || last.status === 'running'
    if (!open && last.decisionSeq !== decision?.seq) return undefined
    const here = this.#active.has(last.id)
    const status = !open ? last.status as RunView['status'] : !here ? 'unconfirmed' : last.status === 'reserved' ? 'starting' : 'running'
    return {
      attempt: last.attempt, discussion: last.id, status, asked: last.asked, answered: last.answered,
      ...(last.calls === undefined ? {} : { calls: last.calls }),
    }
  }

  async decide(id: string, value: unknown): Promise<{ readonly repeated: boolean }> {
    const { choice, note, revision } = fields(value)
    if (typeof note !== 'string' || note.length > NOTE_CHARS) throw new RequestError(400, '备注过长')
    if (typeof revision !== 'string' || !/^(\d{1,15}|[0-9a-f]{16})$/.test(revision)) throw new RequestError(400, '缺少页面看到的记录版本，请刷新后再决定')
    if (typeof choice !== 'string' || choice.length > 8) throw new RequestError(400, '请选择一个结论，或选“都不采纳”')
    if (!ID.test(id)) throw new RequestError(404, '没有这场讨论')
    const ledger = this.#ledger
    if (!ledger) throw new RequestError(409, '这个目录的记录只读，不能在这里记录决定')
    let seen = Number(revision)
    // Versions of the ledger have at most 15 digits, digests of a file always 16 characters.
    if (revision.length === 16) {
      // A record from before B13, taken over as it was shown. Sent again, it is the version it was taken over at.
      const adopted = ledger.read(id)
      if (!adopted) {
        const view = await readDiscussion(this.dir, id)
        if (view.kind !== 'question') throw new RequestError(409, '审阅记录用打分表，不记录决定')
        if (view.status === 'running') throw new RequestError(409, '讨论还没结束，暂时不能记录决定')
        if (view.revision !== revision) fail({ r: 'rejected', reason: 'stale_version' })
        const allowed = ['none', ...view.seats.filter(seat => seat.proposal).map(seat => seat.name)]
        if (!allowed.includes(choice)) fail({ r: 'rejected', reason: 'not_an_option' })
        const { saved } = await readFileRecord(join(this.dir, id), id)
        const taken = ledger.adopt(this.#principal, saved, revision)
        if (taken.r === 'rejected') fail(taken)
      } else if (adopted.origin !== 'file') {
        fail({ r: 'rejected', reason: 'stale_version' })
      }
      seen = 1
    }
    const result = ledger.decide(this.#principal, 'decide-' + digest([id, revision, choice, note.trim()]), id, seen, choice, note.trim())
    if (result.r === 'rejected') fail(result)
    return { repeated: result.r === 'duplicate' }
  }

  // Confirms the follow-up of the decision shown and runs it. A repeat of the same confirmation is recorded
  // once and runs nothing.
  async confirm(id: string, value: unknown): Promise<{ readonly discussion: string, readonly repeated: boolean }> {
    if (!this.runnable) throw new RequestError(409, '这个目录的记录不能从网页执行')
    const ledger = this.#ledger!
    if (!ID.test(id) || !ledger.has(id)) {
      throw new RequestError(409, ID.test(id) && await readDiscussion(this.dir, id).then(() => true, () => false)
        ? '这是 B13 之前的记录，只读。先在这里重新记录决定，再执行下一步' : '没有这场讨论')
    }
    const { revision, reconciled } = fields(value)
    if (typeof revision !== 'string' || !/^\d{1,15}$/.test(revision)) throw new RequestError(409, '执行情况已经变化，请刷新后再确认')
    let stated: { discussion: string, calls: number, process: string, effects: string } | undefined
    if (reconciled !== undefined) {
      const { discussion, calls, process, effects } = fields(reconciled)
      if (typeof discussion !== 'string') throw new RequestError(400, '请求不完整')
      if (this.#active.has(discussion)) throw new RequestError(409, '上一次执行还在这个页面里进行，请等它结束')
      stated = { discussion, calls: calls as number, process: process as string, effects: effects as string }
    }
    const result = ledger.confirm(this.#principal, 'confirm-' + digest([id, revision, JSON.stringify(stated ?? null)]), id, Number(revision), stated)
    if (result.r === 'rejected') fail(result)
    if (result.r === 'accepted') this.#launch(result)
    return { discussion: result.id, repeated: result.r === 'duplicate' }
  }

  // A new discussion, perhaps about a goal. The caller has the user's explicit go-ahead to spend quota.
  async start(value: unknown): Promise<{ readonly discussion: string, readonly repeated: boolean }> {
    if (!this.runnable) throw new RequestError(409, '这里不能发起讨论')
    const { question, kind = 'question', goal, requestId } = fields(value)
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new RequestError(400, '缺少请求编号')
    if (typeof question !== 'string' || (kind !== 'question' && kind !== 'review')) throw new RequestError(400, '请求不完整')
    let bound: { goalId: string, goalRevision: number } | undefined
    if (goal !== undefined) {
      const { goalId, goalRevision } = fields(goal)
      if (typeof goalId !== 'string' || typeof goalRevision !== 'number') throw new RequestError(400, '目标要写明编号和版本')
      bound = { goalId, goalRevision }
    }
    const result = this.#ledger!.start(this.#principal, requestId, { kind, question, ...(bound ? { goal: bound } : {}) })
    if (result.r === 'rejected') fail(result)
    if (result.r === 'accepted') this.#launch(result)
    return { discussion: result.id, repeated: result.r === 'duplicate' }
  }

  // A user states how far a discussion got that is reserved or running, but not here.
  reconcile(id: string, value: unknown): void {
    const ledger = this.#ledger
    if (!ledger) throw new RequestError(409, '这里的记录只读')
    if (this.#active.has(id)) throw new RequestError(409, '这场讨论还在这个页面里进行，请等它结束')
    const { calls, process, effects } = fields(value)
    const stated = { calls: calls as number, process: process as string, effects: effects as string }
    const result = ledger.reconcile(this.#principal, 'reconcile-' + digest([id, JSON.stringify(stated)]), id, stated)
    if (result.r === 'rejected') fail(result)
  }

  #launch({ id, question, kind }: { readonly id: string, readonly question: string, readonly kind: Kind }) {
    const ledger = this.#ledger!
    const run = (async () => {
      try {
        await this.#launcher!.run(question, ledger.journal(id), kind)
      } catch {
        // What it did is in the ledger. An error leaves nothing else to do here.
      } finally {
        // It never began, so it asked nobody: the next attempt needs no reconciliation.
        try { ledger.release(id) } catch {}
      }
    })()
    this.#active.set(id, run)
    void run.finally(() => this.#active.delete(id))
  }

  // Settles when every discussion this process started has ended.
  async idle(): Promise<void> {
    while (this.#active.size) await Promise.all([...this.#active.values()])
  }

  async check() {
    if (!this.#launcher) throw new RequestError(409, '这个目录的记录不能从网页执行')
    try {
      return { participants: await this.#launcher.check() }
    } catch (error) {
      throw new RequestError(502, error instanceof ParticipantError ? error.message : '检查没有完成')
    }
  }

  // The report rebuilt from the record alone, with the decision after it. Nothing is written: the report.md
  // of the export may be lost or old. A review that is not scored stays blind here as well.
  async report(id: string): Promise<string> {
    const view = await this.view(id)
    if (view.blind) throw new RequestError(409, '这场审阅还没有打分，打分前不导出作者、互评和报告')
    const saved = await this.#record(id, view)
    const body = report(saved)
    if (!view.decision) return body
    const { choice, note, decidedAt } = view.decision
    return body + ['## 你的决定', '', (choice === 'none' ? '都不采纳。' : '采纳 ' + choice + ' 的结论。') + '记录于 ' + decidedAt + '。',
      ...(note ? ['', '备注：' + note.replace(/\s+/g, ' ').trim()] : []), ''].join('\n') + '\n'
  }

  async #record(id: string, view: DiscussionView): Promise<Discussion> {
    if (view.source === 'file') return (await readFileRecord(join(this.dir, id), id)).saved
    const record = this.#ledger!.read(id)!
    // The report names a run that has not ended, or never will, as running.
    const status = STATUSES.includes(record.status) ? record.status as Discussion['status'] : 'running'
    return { id, kind: record.kind, question: record.question, startedAt: record.startedAt ?? record.createdAt, status, seats: record.seats.map(seat => ({ ...seat })), failures: [...record.failures] }
  }

  // The blind score of a review, written to the sheet of its export as the experiment command expects.
  async score(id: string, value: unknown): Promise<void> {
    const view = await this.view(id)
    if (!view.findings) throw new RequestError(409, view.comparison ? '已经揭晓，打分不能再改'
      : view.unscorable ? '意见里有身份线索，不能作为盲样打分' : '这条记录不需要打分')
    const { marks, judgeMinutes, fixMinutes } = fields(value)
    for (const minutes of [judgeMinutes, fixMinutes]) {
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 6000) throw new RequestError(400, '用时请填整数分钟')
    }
    const given = fields(marks)
    const valid = (mark: unknown) => typeof mark === 'string' && /^(P[1-9]\d?|-|x)$/.test(mark)
    if (Object.keys(given).length !== view.findings.length || !view.findings.every(({ key }) => Object.hasOwn(given, key) && valid(given[key]))) {
      throw new RequestError(400, '每条意见都要有判定')
    }
    const directory = join(this.dir, id)
    const discussion = await this.#record(id, view)
    const blank = blindSheet(discussion)
    const filled = blank.replace(/^(- \[([0-9a-f]{6})\] 判定：)$/gm, (_, start: string, key: string) => start + String(given[key]))
      + '\n判断意见用时：' + judgeMinutes + ' 分钟\n\n预计修改用时：' + fixMinutes + ' 分钟\n'
    compare(discussion, readMarks(filled))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    // Only the first score counts, also against another page of the same folder: a later one is refused and
    // never replaces what was revealed.
    const claim = join(directory, SCORED)
    const temporary = claim + '.' + randomUUID() + '.tmp'
    await writeFile(temporary, filled, { mode: 0o600 })
    let first = true
    try {
      await link(temporary, claim)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      first = false
    } finally {
      await rm(temporary, { force: true })
    }
    await installSheet(directory, blank, await readFile(claim, 'utf8'))
    if (!first) throw new RequestError(409, '已经揭晓，打分不能再改')
  }
}

// Puts the first score into sheet.md, where the experiment command reads it. A sheet someone began to fill by
// hand is kept under another name. Running twice at once writes the same content twice.
async function installSheet(directory: string, blank: string, scored: string) {
  const file = join(directory, 'sheet.md')
  const old = await readOptional(file)
  if (old === scored) return
  if (old !== undefined && old !== blank) {
    await rename(file, join(directory, 'sheet-' + randomUUID().slice(0, 8) + '.md')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
  await replace(file, scored)
}

const fields = (value: unknown) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as Record<string, unknown>

// ---------- The page ----------

const ASSETS: Record<string, readonly [string, string]> = {
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
}

// The engine's questions, when this page runs beside one. The user is the one person at this
// machine, as the ledger knows them.
export interface Inbox {
  readonly desk: Desk
  readonly user: string
}

export function createUi(discussions: Discussions, inbox?: Inbox): Server {
  return createServer((request, response) => {
    handle(discussions, inbox, request, response).catch((error: unknown) => {
      const known = error instanceof RequestError
      send(response, known ? error.code : 500, 'application/json', JSON.stringify({ error: known ? error.message : '本机服务出错' }))
    })
  })
}

async function handle(discussions: Discussions, inbox: Inbox | undefined, request: IncomingMessage, response: ServerResponse) {
  // Any website can reach a local port; a rebound domain still sends its own Host.
  const host = request.headers.host ?? ''
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new RequestError(403, '只能从本机打开')
  const path = (request.url ?? '/').split('?')[0]!
  const json = (value: unknown) => send(response, 200, 'application/json', JSON.stringify(value))

  if (request.method === 'GET') {
    const asset = Object.hasOwn(ASSETS, path) ? ASSETS[path] : undefined
    if (asset) return send(response, 200, asset[1], await readFile(new URL('./ui/' + asset[0], import.meta.url)))
    if (path === '/api/discussions') return json({ ...await discussions.list(), runnable: discussions.runnable })
    if (path === '/api/inbox') return json(inbox ? { available: true, questions: await pending(inbox.desk) } : { available: false, questions: [] })
    const id = /^\/api\/discussions\/([\w-]+)$/.exec(path)?.[1]
    if (id) return json(await discussions.view(id))
    const exported = /^\/api\/discussions\/([\w-]+)\/report$/.exec(path)?.[1]
    if (exported) return send(response, 200, 'text/markdown', await discussions.report(exported))
  }
  const target = /^\/api\/discussions\/([\w-]+)\/(decision|score|check|run|reconcile)$/.exec(path)
  const answering = path === '/api/inbox/answer'
  const starting = path === '/api/discussions'
  if (request.method === 'PUT' && (target || answering || starting)) {
    // Only the page itself, or the terminal speaking for it on this machine.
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
    if (starting) return json(await discussions.start(value))
    const id = target![1]!
    const action = target![2]
    if (action === 'check') return json(await discussions.check())
    if (action === 'run') {
      const started = await discussions.confirm(id, value)
      return json({ ...await discussions.view(id), started })
    }
    if (action === 'reconcile') discussions.reconcile(id, value)
    else if (action === 'score') await discussions.score(id, value)
    else {
      const { repeated } = await discussions.decide(id, value)
      return json({ ...await discussions.view(id), repeated })
    }
    return json(await discussions.view(id))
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
