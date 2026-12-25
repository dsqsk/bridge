import { isAbsolute } from 'node:path'
import type { Executor, Work } from './core/executor.ts'
import { openRulings, parseCause, pending, type Artifact, type Report, type Result, type Ticket } from './core/review.ts'

// One claimed assignment. Persistence and claiming belong to the store;
// state transitions belong to the engine.
export interface Dispatch {
  readonly ticket: Ticket
  readonly executor: Executor
  readonly workspace: string
  readonly signal: AbortSignal
}

// Runs the pending assignment of a ticket exactly once and returns a report
// whose identity comes from the assignment, never from the executor output.
export async function dispatch({ ticket, executor, workspace, signal }: Dispatch): Promise<Report> {
  const assignment = pending(ticket)
  if (!assignment) throw new Error('No pending assignment')
  if (executor.id !== assignment.executor) throw new Error('Wrong executor for assignment')
  const result = await perform(executor, buildWork(ticket, assignment.assignmentId, workspace), signal)
  return Object.freeze({ assignmentId: assignment.assignmentId, executor: assignment.executor, result })
}

// Runs one piece of work, whatever it belongs to. Only the fields of an allowed result come back.
export async function perform(executor: Executor, work: Work, signal: AbortSignal): Promise<Result> {
  if (!work.workspace.trim() || !isAbsolute(work.workspace)) throw new Error('Workspace must be an absolute path')
  requireCapabilities(executor, work)
  signal.throwIfAborted()

  const output = await executor.run(work, signal)
  // A cancelled assignment no longer accepts results, even if the executor finished.
  signal.throwIfAborted()
  return parseResult(work.role, output)
}

function buildWork(ticket: Ticket, assignmentId: string, workspace: string): Work {
  const { goal, criteria } = ticket.task
  const rulings = openRulings(ticket).map(({ act, note }) => Object.freeze({ from: 'user' as const, act, ...(note === undefined ? {} : { note }) }))
  const common = { assignmentId, goal, criteria: Object.freeze([...criteria]), workspace,
    ...(rulings.length > 0 ? { rulings: Object.freeze(rulings) } : {}) }
  if (ticket.state === 'authoring') {
    const feedback = Object.freeze(lastRevisionRequest(ticket))
    return Object.freeze(ticket.previous
      ? { ...common, role: 'author', feedback, previous: copyArtifact(ticket.previous) }
      : { ...common, role: 'author', feedback })
  }
  if (ticket.state === 'reviewing') {
    // Only the frozen snapshot reaches the reviewer: no session, no author rationale.
    return Object.freeze({ ...common, role: 'reviewer', artifact: copyArtifact(ticket.artifact) })
  }
  throw new Error('No pending assignment')
}

// What the reviewer objected to in the version the author now changes. A blocked or failed attempt
// in between does not hide it.
function lastRevisionRequest(ticket: Ticket): string[] {
  if (ticket.state !== 'authoring' || !ticket.previous) return []
  const { snapshot } = ticket.previous
  const last = ticket.history.findLast(({ result }) => result.kind === 'reviewed' && result.snapshot === snapshot)?.result
  return last?.kind === 'reviewed' && last.verdict !== 'pass' ? [...last.evidence] : []
}

function copyArtifact({ kind, snapshot, evidence }: Artifact): Artifact {
  return Object.freeze({ kind, snapshot, evidence: Object.freeze([...evidence]) })
}

function requireCapabilities(executor: Executor, work: Work) {
  if (work.role === 'reviewer' && !executor.capabilities.readOnly) {
    throw new Error('Reviewer must enforce read-only execution')
  }
  const artifact = work.role === 'reviewer' ? work.artifact : work.previous
  if (artifact?.kind === 'design' && !executor.capabilities.images) {
    throw new Error('Design work requires image input')
  }
}

// Executor output is untrusted: keep only known fields of the kinds allowed for the role.
function parseResult(role: Work['role'], output: unknown): Result {
  const value = record(output)
  switch (value['kind']) {
    case 'blocked':
      return Object.freeze({ kind: 'blocked', reason: text(value['reason']), ...parseCause(value) })
    case 'submitted': {
      if (role !== 'author') break
      const artifact = record(value['artifact'])
      const kind = artifact['kind']
      if (kind !== 'code' && kind !== 'design') throw new Error('Invalid result')
      return Object.freeze({ kind: 'submitted', artifact: Object.freeze({
        kind, snapshot: text(artifact['snapshot']), evidence: texts(artifact['evidence']),
      }) })
    }
    case 'reviewed': {
      if (role !== 'reviewer') break
      const verdict = value['verdict']
      if (verdict !== 'pass' && verdict !== 'revise' && verdict !== 'dispute') {
        throw new Error('Invalid result')
      }
      return Object.freeze({
        kind: 'reviewed', snapshot: text(value['snapshot']), verdict, evidence: texts(value['evidence']),
      })
    }
  }
  throw new Error('Invalid result')
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid result')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid result')
  return value
}

function texts(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw new Error('Invalid result')
  return Object.freeze(value.map(text))
}
