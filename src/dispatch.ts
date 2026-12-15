import { isAbsolute } from 'node:path'
import type { Executor, Work } from './core/executor.ts'
import { pending, type Artifact, type Report, type Result, type Ticket } from './core/review.ts'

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
  if (!workspace.trim() || !isAbsolute(workspace)) throw new Error('Workspace must be an absolute path')

  const work = buildWork(ticket, assignment.assignmentId, workspace)
  requireCapabilities(executor, work)
  signal.throwIfAborted()

  const output = await executor.run(work, signal)
  // A cancelled assignment no longer accepts results, even if the executor finished.
  signal.throwIfAborted()

  return Object.freeze({
    assignmentId: assignment.assignmentId,
    executor: assignment.executor,
    result: parseResult(work.role, output),
  })
}

function buildWork(ticket: Ticket, assignmentId: string, workspace: string): Work {
  const { goal, criteria } = ticket.task
  const common = { assignmentId, goal, criteria: Object.freeze([...criteria]), workspace }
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

function lastRevisionRequest(ticket: Ticket): string[] {
  const last = ticket.history.at(-1)?.result
  return last?.kind === 'reviewed' && last.verdict === 'revise' ? [...last.evidence] : []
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
      return Object.freeze({ kind: 'blocked', reason: text(value['reason']) })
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
