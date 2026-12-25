// Pure review policy. The caller authenticates the assignment and verifies artifacts.
export interface Task {
  readonly id: string
  readonly goal: string
  readonly criteria: readonly string[]
  readonly author: string
  readonly reviewer: string
  readonly maxRevisions: number
}

export interface Artifact {
  readonly kind: 'code' | 'design'
  readonly snapshot: string
  readonly evidence: readonly string[]
}

export type Result =
  | { readonly kind: 'submitted', readonly artifact: Artifact }
  | { readonly kind: 'reviewed', readonly snapshot: string,
      readonly verdict: 'pass' | 'revise' | 'dispute', readonly evidence: readonly string[] }
  | Blocked

// Why an executor could not go on, in the kinds the engine treats differently.
export type Cause = 'error' | 'invalid' | 'tradeoff' | 'quota' | 'permission'
export interface Asked {
  readonly text: string
  readonly options: readonly { readonly id: string, readonly text: string }[]
}
export interface Blocked {
  readonly kind: 'blocked'
  readonly reason: string
  readonly cause?: Cause
  // Only with a tradeoff: what the user has to choose between.
  readonly asks?: readonly Asked[]
}

export interface Report {
  readonly assignmentId: string
  readonly executor: string
  readonly result: Result
}

interface RecordBase {
  readonly task: Task
  readonly history: readonly Report[]
  readonly revisions: number
  // What the user decided when the ticket had stopped, each with the number of reports at that time.
  readonly rulings?: readonly { readonly at: number, readonly ruling: Ruling }[]
}

export type Ruling =
  | { readonly act: 'retry', readonly note?: string }
  | { readonly act: 'rework', readonly note?: string, readonly maxRevisions?: number }
  | { readonly act: 'review_again', readonly note?: string }

// Where a ticket was when it stopped, and what stopped it.
export interface Stop {
  readonly stage: 'authoring' | 'reviewing'
  readonly cause: 'dispute' | 'revision_limit' | 'blocked' | 'failed'
}

export type Ticket = RecordBase & (
  | { readonly state: 'authoring', readonly previous?: Artifact }
  | { readonly state: 'reviewing' | 'ready', readonly artifact: Artifact }
  // Tickets stopped by older programs have no `stop`; read it with stopOf().
  | { readonly state: 'needs_human', readonly reason: string, readonly stop?: Stop }
  | { readonly state: 'cancelled', readonly reason: string }
)

function requireText(value: string) {
  if (!value.trim()) throw new Error('Empty value')
}

function requireEvidence(items: readonly string[]) {
  if (!items.length) throw new Error('Missing evidence')
  items.forEach(requireText)
}

export function open(task: Task): Ticket {
  for (const field of [task.id, task.goal, task.author, task.reviewer]) requireText(field)
  requireEvidence(task.criteria)
  if (task.author.trim() === task.reviewer.trim()) throw new Error('Independent reviewer required')
  if (!Number.isSafeInteger(task.maxRevisions) || task.maxRevisions < 0) {
    throw new Error('Invalid revision limit')
  }
  return { state: 'authoring', task, history: [], revisions: 0 }
}

// Only the assignment ID and executor from the trusted dispatcher may identify a run.
export function pending(ticket: Ticket) {
  if (ticket.state !== 'authoring' && ticket.state !== 'reviewing') return null
  return {
    assignmentId: ticket.task.id + '/' + (ticket.history.length + 1) + suffix(ticket),
    executor: ticket.state === 'authoring' ? ticket.task.author : ticket.task.reviewer,
  }
}

// A run that ended without a report leaves the history as it was, so its successor needs a number of its own.
function suffix({ history, rulings = [] }: Ticket) {
  const again = rulings.filter(item => item.at === history.length).length
  return again === 0 ? '' : '.' + again
}

// Rulings the next executor has to know: all since the last submission or review.
export function openRulings({ history, rulings = [] }: Ticket): readonly Ruling[] {
  const done = history.findLastIndex(({ result }) => result.kind !== 'blocked') + 1
  return rulings.filter(item => item.at >= done).map(item => item.ruling)
}

// Older programs recorded only a reason. A dispute or a used-up limit ends the history with that review,
// because nothing runs after it; everything else counts as failed.
export function stopOf(ticket: Ticket): Stop {
  if (ticket.state !== 'needs_human') throw new Error('Ticket not stopped')
  if (ticket.stop) return ticket.stop
  const end = ticket.history.at(-1)?.result
  if (end?.kind === 'reviewed' && end.verdict === 'dispute') return { stage: 'reviewing', cause: 'dispute' }
  if (end?.kind === 'reviewed' && ticket.reason === 'revision_limit') return { stage: 'reviewing', cause: 'revision_limit' }
  const last = ticket.history.findLast(({ result }) => result.kind !== 'blocked')?.result
  return { stage: last?.kind === 'submitted' ? 'reviewing' : 'authoring', cause: 'failed' }
}

const ALLOWED: Readonly<Record<Stop['cause'], readonly Ruling['act'][]>> = {
  dispute: ['rework', 'review_again'], revision_limit: ['rework'], blocked: ['retry'], failed: ['retry'],
}

// Continues a stopped ticket the way the user decided. There is no ruling that passes a version:
// that takes an independent review. The caller makes sure that no earlier run is still going.
export function resume(ticket: Ticket, ruling: Ruling): Ticket {
  const { stage, cause } = stopOf(ticket)
  if (!ALLOWED[cause].includes(ruling.act)) throw new Error('Not allowed after ' + cause)
  const { task, history, revisions } = ticket
  const base = { task, history, revisions, rulings: [...ticket.rulings ?? [], { at: history.length, ruling }] }
  const submitted = history.findLast(({ result }) => result.kind === 'submitted')?.result
  const artifact = submitted?.kind === 'submitted' ? submitted.artifact : undefined
  if (ruling.act === 'rework') {
    const maxRevisions = ruling.maxRevisions ?? task.maxRevisions
    if (!Number.isSafeInteger(maxRevisions) || maxRevisions < task.maxRevisions) throw new Error('The limit can only be raised')
    if (revisions >= maxRevisions) throw new Error('Revision limit reached')
    return { ...base, task: { ...task, maxRevisions }, state: 'authoring', previous: required(artifact), revisions: revisions + 1 }
  }
  if (ruling.act === 'review_again' || stage === 'reviewing') return { ...base, state: 'reviewing', artifact: required(artifact) }
  return artifact ? { ...base, state: 'authoring', previous: artifact } : { ...base, state: 'authoring' }
}

function required(artifact: Artifact | undefined): Artifact {
  if (!artifact) throw new Error('No submitted version')
  return artifact
}

function kept({ rulings }: Ticket) {
  return rulings === undefined ? {} : { rulings }
}

export function cancel(ticket: Ticket, reason: string): Ticket {
  requireText(reason)
  const { task, history, revisions } = ticket
  return { state: 'cancelled', task, history, revisions, reason, ...kept(ticket) }
}

// Engine-made stop for an active ticket whose current run produced no acceptable
// report: executor error, outcome unknown after a restart, or evidence that changed.
// History is kept as is; no report is recorded and no assignment remains pending.
export function escalate(ticket: Ticket, reason: string): Ticket {
  requireText(reason)
  if (ticket.state !== 'authoring' && ticket.state !== 'reviewing') throw new Error('Ticket not active')
  const { task, history, revisions } = ticket
  return { state: 'needs_human', task, history, revisions, reason, stop: { stage: ticket.state, cause: 'failed' }, ...kept(ticket) }
}

export function accept(ticket: Ticket, report: Report): Ticket {
  const expected = pending(ticket)
  if (!expected || expected.assignmentId !== report.assignmentId ||
      expected.executor !== report.executor) throw new Error('Unexpected assignment')

  const base = { task: ticket.task, history: [...ticket.history, report], revisions: ticket.revisions, ...kept(ticket) }
  const stage = ticket.state === 'reviewing' ? 'reviewing' : 'authoring'
  const result = report.result
  if (result.kind === 'blocked') {
    requireText(result.reason)
    return { ...base, state: 'needs_human', reason: result.reason, stop: { stage, cause: 'blocked' } }
  }
  if (ticket.state === 'authoring' && result.kind === 'submitted') {
    const artifact = result.artifact
    requireText(artifact.snapshot)
    requireEvidence(artifact.evidence)
    if (ticket.previous && artifact.kind !== ticket.previous.kind) throw new Error('Changed artifact kind')
    if (ticket.history.some(({ result: prior }) =>
      prior.kind === 'submitted' && prior.artifact.snapshot === artifact.snapshot)) {
      throw new Error('Repeated snapshot')
    }
    return { ...base, state: 'reviewing', artifact }
  }
  if (ticket.state !== 'reviewing' || result.kind !== 'reviewed') throw new Error('Wrong result kind')
  if (ticket.artifact.snapshot !== result.snapshot) throw new Error('Stale review')
  requireEvidence(result.evidence)
  switch (result.verdict) {
    case 'pass':
      return { ...base, state: 'ready', artifact: ticket.artifact }
    case 'dispute':
      return { ...base, state: 'needs_human', reason: 'dispute', stop: { stage, cause: 'dispute' } }
    case 'revise':
      if (ticket.revisions >= ticket.task.maxRevisions) {
        return { ...base, state: 'needs_human', reason: 'revision_limit', stop: { stage, cause: 'revision_limit' } }
      }
      return { ...base, state: 'authoring', previous: ticket.artifact, revisions: ticket.revisions + 1 }
    default:
      throw new Error('Unknown verdict')
  }
}

const CAUSES: readonly unknown[] = ['error', 'invalid', 'tradeoff', 'quota', 'permission'] satisfies Cause[]
const SIZES = { asks: 3, options: [2, 5], text: 500, optionText: 200, optionId: 40 } as const

// Why an executor stopped comes from the executor and is not trusted: known fields only, within fixed sizes.
export function parseCause({ cause, asks }: { readonly cause?: unknown, readonly asks?: unknown }): Pick<Blocked, 'cause' | 'asks'> {
  const invalid = () => new Error('Invalid result')
  const text = (value: unknown, max: number) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid()
    return value
  }
  const list = (value: unknown, min: number, max: number) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) throw invalid()
    return value.map((item: unknown) => {
      if (typeof item !== 'object' || item === null) throw invalid()
      return item as Record<string, unknown>
    })
  }
  if (cause === undefined && asks === undefined) return {}
  if (!CAUSES.includes(cause)) throw invalid()
  if (asks === undefined) return { cause: cause as Cause }
  if (cause !== 'tradeoff') throw invalid()
  return { cause, asks: Object.freeze(list(asks, 1, SIZES.asks).map(ask => {
    const options = list(ask['options'], ...SIZES.options)
      .map(option => Object.freeze({ id: text(option['id'], SIZES.optionId), text: text(option['text'], SIZES.optionText) }))
    if (new Set(options.map(option => option.id)).size !== options.length) throw invalid()
    return Object.freeze({ text: text(ask['text'], SIZES.text), options: Object.freeze(options) })
  })) }
}
