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
  | { readonly kind: 'blocked', readonly reason: string }

export interface Report {
  readonly assignmentId: string
  readonly executor: string
  readonly result: Result
}

interface RecordBase {
  readonly task: Task
  readonly history: readonly Report[]
  readonly revisions: number
}

export type Ticket = RecordBase & (
  | { readonly state: 'authoring', readonly previous?: Artifact }
  | { readonly state: 'reviewing' | 'ready', readonly artifact: Artifact }
  | { readonly state: 'needs_human' | 'cancelled', readonly reason: string }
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
    assignmentId: ticket.task.id + '/' + (ticket.history.length + 1),
    executor: ticket.state === 'authoring' ? ticket.task.author : ticket.task.reviewer,
  }
}

export function cancel(ticket: Ticket, reason: string): Ticket {
  requireText(reason)
  const { task, history, revisions } = ticket
  return { state: 'cancelled', task, history, revisions, reason }
}

// Engine-made stop for an active ticket whose current run produced no acceptable
// report: executor error, outcome unknown after a restart, or evidence that changed.
// History is kept as is; no report is recorded and no assignment remains pending.
export function escalate(ticket: Ticket, reason: string): Ticket {
  requireText(reason)
  if (ticket.state !== 'authoring' && ticket.state !== 'reviewing') throw new Error('Ticket not active')
  const { task, history, revisions } = ticket
  return { state: 'needs_human', task, history, revisions, reason }
}

export function accept(ticket: Ticket, report: Report): Ticket {
  const expected = pending(ticket)
  if (!expected || expected.assignmentId !== report.assignmentId ||
      expected.executor !== report.executor) throw new Error('Unexpected assignment')

  const base = { task: ticket.task, history: [...ticket.history, report], revisions: ticket.revisions }
  const result = report.result
  if (result.kind === 'blocked') {
    requireText(result.reason)
    return { ...base, state: 'needs_human', reason: result.reason }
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
      return { ...base, state: 'needs_human', reason: 'dispute' }
    case 'revise':
      if (ticket.revisions >= ticket.task.maxRevisions) {
        return { ...base, state: 'needs_human', reason: 'revision_limit' }
      }
      return { ...base, state: 'authoring', previous: ticket.artifact, revisions: ticket.revisions + 1 }
    default:
      throw new Error('Unknown verdict')
  }
}
