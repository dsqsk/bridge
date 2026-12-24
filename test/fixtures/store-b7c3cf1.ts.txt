import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { accept, escalate, pending, type Report, type Ticket } from './core/review.ts'

// Durable tickets and assignments on one SQLite file. Every write runs in a single
// IMMEDIATE transaction and compares the expected ticket version, so a stale writer,
// a repeated report or a failed transition never leaves a partial state behind.
//
// Assignment lifecycle:
//   queued -> claimed -> reported
//                     -> failed   (executor error or cancellation; reason kept, never re-queued)
//                     -> unknown  (claimed before a restart; needs a human, never re-queued)
//   queued | claimed  -> void     (the ticket moved on, e.g. user cancel; late reports refused)
// An assignment ID is enqueued at most once, so nothing is ever re-dispatched automatically.

export type AssignmentStatus = 'queued' | 'claimed' | 'reported' | 'failed' | 'unknown' | 'void'

export interface Assignment {
  readonly id: string
  readonly taskId: string
  readonly executor: string
  readonly status: AssignmentStatus
  readonly owner: string | null
  readonly claimedAt: number | null
  readonly reason: string | null
}

export interface Stored {
  readonly ticket: Ticket
  readonly version: number
}

export interface Conflict {
  readonly assignmentId: string
  readonly report: string
  readonly reason: string
  readonly at: number
}

export type ReportOutcome = Stored & { readonly outcome: 'accepted' | 'duplicate' }

export class VersionConflict extends Error {
  constructor(taskId: string) {
    super('Version conflict for ' + taskId)
    this.name = 'VersionConflict'
  }
}

export class ReportConflict extends Error {
  constructor(assignmentId: string) {
    super('Conflicting report for ' + assignmentId)
    this.name = 'ReportConflict'
  }
}

export interface StoreOptions {
  readonly now?: () => number
  readonly busyTimeoutMs?: number
  // Pure transition applied to a report; defaults to the review policy.
  readonly transition?: (ticket: Ticket, report: Report) => Ticket
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version > 0),
  state TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tickets(id),
  executor TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','claimed','reported','failed','unknown','void')),
  owner TEXT,
  claimed_at INTEGER,
  reason TEXT,
  report TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS assignments_status ON assignments(status, seq);
CREATE TABLE IF NOT EXISTS conflicts (
  id INTEGER PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  report TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
`

export class Store {
  readonly #db: DatabaseSync
  readonly #now: () => number
  readonly #transition: (ticket: Ticket, report: Report) => Ticket

  constructor(path: string, options: StoreOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#transition = options.transition ?? accept
    this.#db = new DatabaseSync(path)
    this.#db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`)
    this.#db.exec('PRAGMA journal_mode = WAL')
    this.#db.exec('PRAGMA foreign_keys = ON')
    this.#db.exec('PRAGMA synchronous = FULL')
    this.#tx(() => this.#db.exec(SCHEMA))
  }

  close() {
    this.#db.close()
  }

  // Save a new ticket and enqueue its first assignment in one transaction.
  create(ticket: Ticket): Stored {
    return this.#tx(() => {
      this.#db.prepare('INSERT INTO tickets (id, version, state, body) VALUES (?, 1, ?, ?)')
        .run(ticket.task.id, ticket.state, JSON.stringify(ticket))
      this.#enqueue(ticket)
      return this.#read(ticket.task.id)!
    })
  }

  read(taskId: string): Stored | undefined {
    return this.#read(taskId)
  }

  assignment(id: string): Assignment | undefined {
    const row = this.#db.prepare('SELECT * FROM assignments WHERE id = ?').get(id)
    return row && toAssignment(row)
  }

  assignments(taskId: string): Assignment[] {
    return this.#db.prepare('SELECT * FROM assignments WHERE task_id = ? ORDER BY seq').all(taskId)
      .map(toAssignment)
  }

  conflicts(assignmentId: string): Conflict[] {
    return this.#db.prepare('SELECT * FROM conflicts WHERE assignment_id = ? ORDER BY id').all(assignmentId)
      .map(row => ({
        assignmentId: str(row['assignment_id']), report: str(row['report']),
        reason: str(row['reason']), at: num(row['at']),
      }))
  }

  // Atomically take the oldest queued assignment. An executor holds at most one
  // claimed assignment at a time. Returns undefined when nothing can be claimed.
  claim(owner: string, executor?: string): Assignment | undefined {
    if (!owner.trim()) throw new Error('Empty owner')
    return this.#tx(() => {
      const row = this.#db.prepare(`
        UPDATE assignments SET status = 'claimed', owner = ?, claimed_at = ?
        WHERE id = (
          SELECT a.id FROM assignments a
          WHERE a.status = 'queued' AND (? IS NULL OR a.executor = ?)
            AND NOT EXISTS (SELECT 1 FROM assignments b WHERE b.executor = a.executor AND b.status = 'claimed')
          ORDER BY a.seq LIMIT 1)
        AND status = 'queued'
        RETURNING *`).get(owner, this.#now(), executor ?? null, executor ?? null)
      return row && toAssignment(row)
    })
  }

  // Record an executor report, apply the transition and enqueue the next assignment
  // in one transaction. A byte-identical repeat returns the stored result unchanged;
  // a different report for the same assignment is quarantined and refused.
  report(report: Report): ReportOutcome {
    const body = canonical(report)
    let conflict: string | undefined
    const result = this.#tx((): ReportOutcome | undefined => {
      const current = this.assignment(report.assignmentId)
      if (!current) throw new Error('Unknown assignment')
      const prior = this.#db.prepare('SELECT report FROM assignments WHERE id = ?').get(current.id)?.['report']
      if (current.status === 'reported') {
        if (prior === body) return { ...this.#read(current.taskId)!, outcome: 'duplicate' }
        conflict = 'different report for a reported assignment'
        return undefined
      }
      if (report.executor !== current.executor) {
        conflict = 'executor does not match assignment'
        return undefined
      }
      if (current.status !== 'claimed' && current.status !== 'unknown') {
        throw new Error('Assignment not active: ' + current.status)
      }

      // Mark the report first: if the transition or a later write fails,
      // the rollback has to undo this row too.
      this.#db.prepare(`UPDATE assignments SET status = 'reported', report = ? WHERE id = ?`)
        .run(body, current.id)
      const stored = this.#read(current.taskId)!
      const next = this.#transition(stored.ticket, report)
      this.#write(current.taskId, stored.version, next)
      return { ...this.#read(current.taskId)!, outcome: 'accepted' }
    })
    if (result) return result
    this.#tx(() => {
      this.#db.prepare('INSERT INTO conflicts (assignment_id, report, reason, at) VALUES (?, ?, ?, ?)')
        .run(report.assignmentId, body, conflict!, this.#now())
    })
    throw new ReportConflict(report.assignmentId)
  }

  // Conditional update for engine-made transitions such as a user cancel.
  // Active assignments that no longer match the ticket are voided and returned,
  // so the caller can abort their executors.
  update(taskId: string, expectedVersion: number, next: Ticket): Stored & { readonly revoked: string[] } {
    return this.#tx(() => {
      const revoked = this.#write(taskId, expectedVersion, next)
      return { ...this.#read(taskId)!, revoked }
    })
  }

  // Close a claimed assignment without a report (executor error, abort, quota).
  // The caller passes a redacted reason. The assignment is never re-queued.
  fail(assignmentId: string, reason: string): Assignment {
    if (!reason.trim()) throw new Error('Empty reason')
    return this.#tx(() => {
      const row = this.#db.prepare(`
        UPDATE assignments SET status = 'failed', reason = ?
        WHERE id = ? AND status IN ('claimed', 'unknown') RETURNING *`).get(reason, assignmentId)
      if (!row) throw new Error('Assignment not active')
      return toAssignment(row)
    })
  }

  // Call once at engine start-up, before any claim. Assignments that were claimed
  // when the previous process stopped have an unknown outcome: mark them for human
  // review instead of running them again.
  recover(): Assignment[] {
    return this.#tx(() => this.#markUnknown())
  }

  // Engine start-up: recover() and escalation in one transaction, safe to repeat.
  // Claimed assignments are marked unknown as in recover(); then every unknown
  // assignment that is still its ticket's pending run, including one stranded by an
  // earlier start-up that stopped before escalating, moves the ticket to needs_human.
  // Unknown rows keep their status and reason. Returns only the newly marked ones.
  recoverAndEscalate(): Assignment[] {
    return this.#tx(() => {
      const recovered = this.#markUnknown()
      // Only unknown runs of active tickets can still be pending; the check below decides.
      const unknown = this.#db.prepare(`
        SELECT a.* FROM assignments a JOIN tickets t ON t.id = a.task_id
        WHERE a.status = 'unknown' AND t.state IN ('authoring', 'reviewing') ORDER BY a.seq`)
        .all().map(toAssignment)
      for (const assignment of unknown) {
        const stored = this.#read(assignment.taskId)
        if (!stored || pending(stored.ticket)?.assignmentId !== assignment.id) continue
        this.#write(assignment.taskId, stored.version, escalate(stored.ticket, 'outcome unknown after restart'))
      }
      return recovered
    })
  }

  // Marks every claimed assignment unknown. Opens no transaction: callers run it inside #tx.
  #markUnknown(): Assignment[] {
    return this.#db.prepare(`
      UPDATE assignments SET status = 'unknown', reason = 'outcome unknown after restart'
      WHERE status = 'claimed' RETURNING *`).all().map(toAssignment)
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  #read(taskId: string): Stored | undefined {
    const row = this.#db.prepare('SELECT version, body FROM tickets WHERE id = ?').get(taskId)
    return row && { ticket: JSON.parse(str(row['body'])) as Ticket, version: num(row['version']) }
  }

  #write(taskId: string, expectedVersion: number, next: Ticket): string[] {
    if (next.task.id !== taskId) throw new Error('Task ID mismatch')
    const changed = this.#db.prepare(
      'UPDATE tickets SET version = version + 1, state = ?, body = ? WHERE id = ? AND version = ?',
    ).run(next.state, JSON.stringify(next), taskId, expectedVersion).changes
    if (Number(changed) !== 1) throw new VersionConflict(taskId)

    const keep = pending(next)?.assignmentId ?? null
    const revoked = this.#db.prepare(`
      UPDATE assignments SET status = 'void'
      WHERE task_id = ? AND status IN ('queued', 'claimed') AND (? IS NULL OR id <> ?)
      RETURNING id`).all(taskId, keep, keep).map(row => str(row['id'])).sort()
    this.#enqueue(next)
    return revoked
  }

  #enqueue(ticket: Ticket) {
    const next = pending(ticket)
    if (!next) return
    // INSERT OR IGNORE: an assignment that already exists in any status is never re-queued.
    this.#db.prepare(`
      INSERT OR IGNORE INTO assignments (id, seq, task_id, executor, status)
      VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM assignments), ?, ?, 'queued')`)
      .run(next.assignmentId, ticket.task.id, next.executor)
  }

  #tx<T>(body: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }
}

function toAssignment(row: Record<string, SQLOutputValue>): Assignment {
  const status = str(row['status']) as AssignmentStatus
  return Object.freeze({
    id: str(row['id']), taskId: str(row['task_id']), executor: str(row['executor']), status,
    owner: nullable(row['owner'], str), claimedAt: nullable(row['claimed_at'], num),
    reason: nullable(row['reason'], str),
  })
}

function nullable<T>(value: SQLOutputValue | undefined, read: (value: SQLOutputValue | undefined) => T) {
  return value === null || value === undefined ? null : read(value)
}

function str(value: SQLOutputValue | undefined): string {
  if (typeof value !== 'string') throw new Error('Corrupt store row')
  return value
}

function num(value: SQLOutputValue | undefined): number {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Corrupt store row')
  return Number(value)
}

// Stable JSON with sorted keys, so field order does not turn a repeat into a conflict.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  })
}
