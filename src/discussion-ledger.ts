import { createHash, randomUUID } from 'node:crypto'
import { claimIds, outcomes, parseCritique, parseProposal, type Critique, type Kind, type Voice } from './core/discussion.ts'
import type { Discussion, Failure, Journal, Seat } from './discuss.ts'
import { nextTask, type NextTask } from './next.ts'
import { canonical, type Database } from './store.ts'

// Discussions in the project database (format 3). Every step is one IMMEDIATE transaction that appends an
// event with the next version of the discussion, so the page and the terminal read one version from one place.
//
// What may call a model is decided here, before any call:
//   - A new discussion or a follow-up is first reserved with a stable id. Only one discussion in the whole
//     database is reserved or running at a time.
//   - begin() is the only step from reserved to running. Whoever runs the discussion has to take it, and
//     nothing may ask a participant before. A second launcher, a replayed confirmation or a restarted page
//     finds it taken and asks nobody.
//   - A follow-up is confirmed on the version the user saw, which changes with every decision and attempt.
//     An old page, or a decision changed in the same millisecond, is refused.
//   - An attempt that is reserved or running blocks the next one until a user states how many calls it made.
//     "Unknown", a timeout or a missing file is no such statement.
// The records under .bridge/discussions are an export. Losing or editing them changes nothing here.
// A discussion never touches a goal: it is bound to one revision of a goal, as context, and nothing more.

export type Status = 'reserved' | 'running' | Discussion['status'] | 'abandoned'
type Ended = Exclude<Discussion['status'], 'running'>
const ENDED: readonly string[] = ['complete', 'partial', 'failed', 'cancelled']
const ENGINE = 'bridge:discussion'
const MAX_CALLS = 100

export interface Decided {
  readonly choice: string
  readonly note: string
  readonly decidedAt: string
  // The event that recorded it, the version it was made on and the version it made.
  readonly seq: number
  readonly basis: number
  readonly version: number
  // The next step as it followed from this decision, by fixed rules. Null when there is none.
  readonly next: NextTask | null
}

export interface Attempt {
  readonly attempt: number
  readonly id: string
  readonly status: Status
  // The decision it carries out.
  readonly decisionSeq: number
  readonly asked: number
  readonly answered: number
  // What a user confirmed about it, when it was interrupted.
  readonly calls?: number
}

export interface DiscussionRecord {
  readonly id: string
  readonly kind: Kind
  readonly question: string
  readonly origin: 'ledger' | 'file'
  readonly status: Status
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly startedAt?: string
  readonly goal?: { readonly goalId: string, readonly goalRevision: number }
  readonly parent?: { readonly id: string, readonly attempt: number }
  readonly seats: readonly Seat[]
  readonly failures: readonly Failure[]
  // Questions sent to participants, and answers that came back. Between them lie the calls nobody can account for.
  readonly asked: number
  readonly answered: number
  readonly calls?: number
  // Why the ledger stopped it before a question went out: its goal or the decision it carried out changed.
  readonly stopped?: Reason
  readonly decision?: Decided
  readonly decisions: readonly Decided[]
  readonly attempts: readonly Attempt[]
}

export type Reason =
  | 'invalid' | 'unknown_discussion' | 'stale_version' | 'conflicting_duplicate' | 'not_ended' | 'not_a_question' | 'not_an_option'
  | 'no_next' | 'attempt_open' | 'already_done' | 'busy' | 'not_open' | 'calls_required' | 'unknown_goal' | 'goal_cancelled'
  | 'stale_goal' | 'stale_decision' | 'read_only' | 'exists'
export type Refused = { readonly r: 'rejected', readonly reason: Reason, readonly version?: number }
export type Done<T> = (({ readonly r: 'accepted' } | { readonly r: 'duplicate' }) & T) | Refused

export interface StartRequest {
  readonly kind: Kind
  readonly question: string
  readonly goal?: { readonly goalId: string, readonly goalRevision: number }
}
export interface Reserved { readonly id: string, readonly question: string, readonly kind: Kind }
export interface Confirmed extends Reserved { readonly attempt: number }
// What a user states about an interrupted discussion before another may start.
export interface Reconciliation {
  readonly calls: number
  // How they know that it has ended, and what it may have done besides.
  readonly process: string
  readonly effects: string
}

// Thrown to the process that runs a discussion when it may no longer record or ask, for example
// because a user confirmed it as interrupted meanwhile. The event is kept aside.
export class DiscussionClosed extends Error {
  constructor(id: string, status: string) {
    super('Discussion ' + id + ' is ' + status)
    this.name = 'DiscussionClosed'
  }
}

export interface DiscussionLedgerOptions {
  readonly now?: () => number
}

interface Row {
  readonly id: string
  readonly kind: Kind
  readonly question: string
  readonly origin: 'ledger' | 'file'
  readonly principal: string
  readonly parent: string | null
  readonly attempt: number | null
  readonly decisionSeq: number | null
  readonly goalId: string | null
  readonly goalRevision: number | null
  readonly status: Status
  readonly version: number
  readonly createdAt: number
}
interface Event {
  readonly seq: number
  readonly eventId: string
  readonly digest: string
  readonly kind: string
  readonly principal: string
  readonly version: number
  readonly body: Record<string, unknown>
  readonly at: number
}

export class DiscussionLedger {
  readonly #db: Database
  readonly #now: () => number

  constructor(database: Database, options: DiscussionLedgerOptions = {}) {
    this.#db = database
    this.#now = options.now ?? Date.now
  }

  // ---------- Reading ----------

  has(id: string): boolean {
    return this.#row(id) !== undefined
  }

  // Newest first.
  list(): string[] {
    return this.#db.sql.prepare('SELECT id FROM discussions ORDER BY created_at DESC, id DESC').all().map(row => String(row['id']))
  }

  // Discussions that are reserved or running, by whoever.
  live(): string[] {
    return this.#db.sql.prepare(`SELECT id FROM discussions WHERE status IN ('reserved','running') ORDER BY id`).all().map(row => String(row['id']))
  }

  read(id: string): DiscussionRecord | undefined {
    const row = this.#row(id)
    if (!row) return undefined
    const events = this.#events(id)
    let seats: Seat[] = []
    let failures: Failure[] = []
    let startedAt: string | undefined
    let asked = 0
    let answered = 0
    let calls: number | undefined
    let stopped: Reason | undefined
    const decisions: Decided[] = []
    for (const event of events) {
      const body = event.body
      if (event.kind === 'imported') {
        const saved = body['discussion'] as Discussion
        startedAt = saved.startedAt
        seats = saved.seats.map(seat => ({ ...seat }))
        failures = [...saved.failures]
      } else if (event.kind === 'began') {
        startedAt = String(body['startedAt'])
        seats = (body['seats'] as { name: string, participant: string }[]).map(({ name, participant }) => ({ name, participant }))
      } else if (event.kind === 'asking') {
        asked++
      } else if (event.kind === 'answered') {
        answered++
        const seat = seats.find(item => item.name === body['seat'])
        if (!seat) throw new Error('Answer of an unknown seat')
        if (body['phase'] === 'propose') seat.proposal = parseProposal(body['value'], row.kind)
        else seat.critique = body['value'] as Critique
      } else if (event.kind === 'failed') {
        failures.push({ name: String(body['name']), phase: body['phase'] as Failure['phase'], reason: String(body['reason']) })
      } else if (event.kind === 'reconciled' || event.kind === 'released') {
        calls = Number(body['calls'])
        if (typeof body['stale'] === 'string') stopped = body['stale'] as Reason
      } else if (event.kind === 'ended' && typeof body['stale'] === 'string') {
        stopped = body['stale'] as Reason
      } else if (event.kind === 'decided') {
        decisions.push({
          choice: String(body['choice']), note: String(body['note']), decidedAt: new Date(event.at).toISOString(),
          seq: event.seq, basis: Number(body['basis']), version: event.version, next: (body['next'] ?? null) as NextTask | null,
        })
      }
    }
    // Critiques are checked against the claims they answer, once all are known.
    seats = seats.map(({ critique, ...seat }) => {
      if (!critique) return seat
      const expected = seats.flatMap(other => other.name !== seat.name && other.proposal ? claimIds(other.name, other.proposal) : [])
      return { ...seat, critique: parseCritique(critique, expected) }
    })
    const last = events.at(-1)
    return {
      id, kind: row.kind, question: row.question, origin: row.origin, status: row.status, version: row.version,
      createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(last?.at ?? row.createdAt).toISOString(),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(row.goalId === null ? {} : { goal: { goalId: row.goalId, goalRevision: row.goalRevision! } }),
      ...(row.parent === null ? {} : { parent: { id: row.parent, attempt: row.attempt! } }),
      seats, failures, asked, answered, ...(calls === undefined ? {} : { calls }), ...(stopped === undefined ? {} : { stopped }),
      ...(decisions.length ? { decision: decisions.at(-1)! } : {}), decisions,
      attempts: this.#attempts(id),
    }
  }

  // The record in the form the report and the page use. Undefined before it began.
  discussion(id: string): Discussion | undefined {
    const record = this.read(id)
    if (!record || record.startedAt === undefined) return undefined
    const status = record.status === 'reserved' || record.status === 'abandoned' ? 'running' : record.status
    return { id, kind: record.kind, question: record.question, startedAt: record.startedAt, status, seats: record.seats.map(seat => ({ ...seat })), failures: [...record.failures] }
  }

  // ---------- Starting ----------

  // Reserves a new discussion. Nothing is asked until whoever runs it calls begin().
  start(principal: string, requestId: string, request: StartRequest): Done<Reserved> {
    const { kind, goal } = request
    // Asked as discuss() asks it.
    const question = typeof request.question === 'string' ? request.question.trim() : ''
    if (!filled(principal) || !filled(requestId) || (kind !== 'question' && kind !== 'review') || !filled(question)) return refused('invalid')
    if (goal !== undefined && (!filled(goal.goalId) || !Number.isSafeInteger(goal.goalRevision) || goal.goalRevision < 1)) return refused('invalid')
    const content = { kind, question, goal: goal ?? null }
    const digest = digestOf({ kind: 'reserved', principal, content })
    return this.#db.tx(() => {
      const prior = this.#db.sql.prepare(`SELECT discussion_id, digest FROM discussion_events WHERE kind = 'reserved' AND event_id = ?`).get(requestId)
      if (prior) {
        if (prior['digest'] !== digest) return this.#conflict(String(prior['discussion_id']), requestId, digest, content)
        const row = this.#row(String(prior['discussion_id']))!
        return { r: 'duplicate', id: row.id, question: row.question, kind: row.kind }
      }
      if (goal) {
        const bound = this.#goal(goal.goalId, goal.goalRevision)
        if (bound) return refused(bound)
      }
      if (this.live().length) return refused('busy')
      const id = this.#reserve(principal, requestId, digest, { kind, question, ...(goal ? { goal } : {}) })
      return { r: 'accepted', id, question, kind }
    })
  }

  // Makes a follow-up of a decided discussion. Bound to the version the user saw, so to the decision they saw
  // and to how far earlier attempts got.
  // With reconciled, the user states in the same step how far the open attempt they saw got.
  confirm(principal: string, requestId: string, id: string, seen: number, reconciled?: Reconciliation & { readonly discussion: string }): Done<Confirmed> {
    if (!filled(principal) || !filled(requestId) || !Number.isSafeInteger(seen)) return refused('invalid')
    const digest = digestOf({ kind: 'confirmed', principal, seen, reconciled: reconciled ?? null })
    return this.#db.tx(() => {
      const row = this.#row(id)
      if (!row) return refused('unknown_discussion')
      const prior = this.#prior(id, requestId)
      if (prior) {
        if (prior.digest !== digest) return this.#conflict(id, requestId, digest, { seen })
        const child = this.#row(String(prior.body['child']))!
        return { r: 'duplicate', id: child.id, question: child.question, kind: child.kind, attempt: child.attempt! }
      }
      if (row.version !== seen) return refused('stale_version', row.version)
      const decision = this.read(id)?.decision
      if (!decision?.next) return refused('no_next', row.version)
      // A follow-up keeps the goal revision of its discussion. Revised or cancelled since, it does not run.
      const bound = row.goalId === null ? undefined : this.#goal(row.goalId, row.goalRevision!)
      if (bound) return refused(bound, row.version)
      const open = this.#attempts(id).at(-1)
      if (open && (open.status === 'reserved' || open.status === 'running')) {
        if (!reconciled || reconciled.discussion !== open.id) return refused('attempt_open', row.version)
        const refusal = this.#settle(this.#row(open.id)!, principal, requestId + ':reconciled', reconciled)
        if (refusal) return { ...refusal, version: row.version }
      }
      const attempts = this.#attempts(id)
      const last = attempts.at(-1)
      const done = attempts.some(item => item.decisionSeq === decision.seq && (item.status === 'complete' || item.status === 'partial'))
      if (done) return refused('already_done', row.version)
      if (this.live().length) return refused('busy', row.version)
      const attempt = (last?.attempt ?? 0) + 1
      const child = this.#reserve(principal, requestId + '@' + id, digestOf({ kind: 'reserved', principal, parent: id, attempt }), {
        kind: 'question', question: decision.next.question,
        ...(row.goalId === null ? {} : { goal: { goalId: row.goalId, goalRevision: row.goalRevision! } }),
      }, { parent: id, attempt, decisionSeq: decision.seq })
      this.#append(id, requestId, digest, 'confirmed', principal, { seen, child, attempt, decision: decision.seq })
      return { r: 'accepted', id: child, question: decision.next.question, kind: 'question' as const, attempt }
    })
  }

  // A journal for the process that runs this discussion. It may only begin what is reserved.
  journal(id: string): Journal {
    return {
      id,
      begin: start => this.#begin(id, start),
      asking: (seat, phase) => this.#progress(id, 'asking:' + phase + ':' + seat, 'asking', { seat, phase }),
      answered: (seat, phase, value) => this.#progress(id, 'answered:' + phase + ':' + seat, 'answered', { seat, phase, value }),
      failed: failure => this.#progress(id, 'failed:' + failure.phase + ':' + failure.name, 'failed', { ...failure }),
      ended: status => this.#progress(id, 'ended', 'ended', { status }),
    }
  }

  #begin(id: string, { kind, question, startedAt, seats }: Parameters<Journal['begin']>[0]): boolean {
    return this.#db.tx(() => {
      const row = this.#row(id)
      // Anything else, including a question that is not the one reserved, starts nothing.
      if (!row || row.status !== 'reserved' || row.kind !== kind || row.question !== question) return false
      // The goal or the decision it was reserved for is no longer what it was: nothing was asked, and nothing
      // will be. It ends here, with no calls, so that it holds up nobody.
      const stale = this.#stale(row)
      if (stale) {
        this.#append(id, 'released', digestOf({ kind: 'released', stale }), 'released', ENGINE, { calls: 0, stale }, 'abandoned')
        this.#followed(row, 'abandoned')
        return false
      }
      this.#append(id, 'began', digestOf({ startedAt, seats }), 'began', ENGINE, { startedAt, seats: seats.map(({ name, participant }) => ({ name, participant })) }, 'running')
      return true
    })
  }

  #progress(id: string, eventId: string, kind: 'asking' | 'answered' | 'failed' | 'ended', body: Record<string, unknown>): void {
    const digest = digestOf({ kind, body })
    const closed = this.#db.tx(() => {
      const row = this.#row(id)
      if (!row) return 'unknown'
      const prior = this.#prior(id, eventId)
      if (prior?.digest === digest) return undefined
      if (prior || row.status !== 'running') {
        this.#quarantine(id, eventId, digest, body, prior ? 'different content for a recorded step' : 'discussion is ' + row.status)
        return row.status
      }
      // Before every question, also between rounds: a goal cancelled or revised, or a decision changed, since
      // it began stops it before the question goes out. What was asked and answered stays as it was.
      const stale = kind === 'asking' ? this.#stale(row) : undefined
      if (stale) {
        this.#quarantine(id, eventId, digest, body, 'stopped: ' + stale)
        this.#append(id, 'ended', digestOf({ kind: 'ended', body: { status: 'cancelled', stale } }), 'ended', ENGINE, { status: 'cancelled', stale }, 'cancelled')
        this.#followed(row, 'cancelled')
        return 'cancelled'
      }
      if (kind === 'ended') {
        const status = body['status']
        if (typeof status !== 'string' || !ENDED.includes(status)) throw new Error('Invalid end of a discussion')
        this.#append(id, eventId, digest, kind, ENGINE, body, status as Ended)
        this.#followed(row, status as Ended)
      } else {
        this.#append(id, eventId, digest, kind, ENGINE, body)
      }
      return undefined
    })
    if (closed !== undefined) throw new DiscussionClosed(id, closed)
  }

  // ---------- Deciding ----------

  // Records the user's choice on the version they saw. The next step follows from it by fixed rules and is
  // recorded with it, in the same transaction.
  decide(principal: string, requestId: string, id: string, seen: number, choice: string, note: string): Done<{ readonly decision: Decided }> {
    if (!filled(principal) || !filled(requestId) || !Number.isSafeInteger(seen) || typeof choice !== 'string' || typeof note !== 'string') return refused('invalid')
    const digest = digestOf({ kind: 'decided', principal, seen, choice, note })
    return this.#db.tx(() => {
      const row = this.#row(id)
      if (!row) return refused('unknown_discussion')
      const prior = this.#prior(id, requestId)
      if (prior) {
        if (prior.digest !== digest) return this.#conflict(id, requestId, digest, { seen, choice, note })
        return { r: 'duplicate', decision: this.read(id)!.decisions.find(item => item.seq === prior.seq)! }
      }
      if (row.kind !== 'question') return refused('not_a_question', row.version)
      if (!ENDED.includes(row.status) && row.status !== 'abandoned') return refused('not_ended', row.version)
      const record = this.read(id)!
      const voices = record.seats.filter((seat): seat is Seat & Voice => seat.proposal !== undefined)
      if (choice !== 'none' && !voices.some(seat => seat.name === choice)) return refused('not_an_option', row.version)
      if (row.version !== seen) return refused('stale_version', row.version)
      const next = nextTask({ question: row.question, seats: voices, outcomes: voices.length > 1 ? outcomes(voices) : [], decision: { choice, note } }) ?? null
      this.#append(id, requestId, digest, 'decided', principal, { basis: seen, choice, note, next })
      return { r: 'accepted', decision: this.read(id)!.decision! }
    })
  }

  // A record from before B13, taken over as it was when the user saw it so that a decision can be made on
  // it. The file stays as it is; from now on the ledger is what counts.
  adopt(principal: string, discussion: Discussion, revision: string): Done<{ readonly id: string }> {
    if (!filled(principal) || !ENDED.includes(discussion.status)) return refused('not_ended')
    const requestId = 'file:' + discussion.id + ':' + revision
    const digest = digestOf({ kind: 'imported', principal, revision })
    return this.#db.tx(() => {
      const row = this.#row(discussion.id)
      if (row) {
        const prior = this.#prior(discussion.id, requestId)
        return prior?.digest === digest ? { r: 'duplicate', id: row.id } : refused('exists', row.version)
      }
      this.#db.sql.prepare(`INSERT INTO discussions (id, kind, question, origin, principal, status, version, created_at)
        VALUES (?, ?, ?, 'file', ?, ?, 1, ?)`).run(discussion.id, discussion.kind, discussion.question, principal, discussion.status, Date.parse(discussion.startedAt))
      this.#insert(discussion.id, requestId, digest, 'imported', principal, 1, { revision, discussion })
      return { r: 'accepted', id: discussion.id }
    })
  }

  // ---------- After an interruption ----------

  // A user states that a reserved or running discussion has ended and how many calls it made. Only a number
  // that fits what was recorded counts: at least the answers received, at most the questions sent.
  reconcile(principal: string, requestId: string, id: string, stated: Reconciliation): Done<{ readonly version: number }> {
    if (!filled(principal) || !filled(requestId)) return refused('invalid')
    return this.#db.tx(() => {
      const row = this.#row(id)
      if (!row) return refused('unknown_discussion')
      const prior = this.#prior(id, requestId)
      if (prior) return prior.digest === digestOf(reconciliation(principal, stated)) ? { r: 'duplicate', version: prior.version } : this.#conflict(id, requestId, digestOf(stated ?? null), {})
      return this.#settle(row, principal, requestId, stated) ?? { r: 'accepted', version: this.#row(id)!.version }
    })
  }

  #settle(row: Row, principal: string, eventId: string, stated: Reconciliation): Refused | undefined {
    const body = reconciliation(principal, stated)
    if (!body) return refused('calls_required', row.version)
    if (row.status !== 'reserved' && row.status !== 'running') return refused('not_open', row.version)
    const { asked, answered } = this.#counts(row.id)
    if (body.body.calls < answered || body.body.calls > asked) return refused('calls_required', row.version)
    this.#append(row.id, eventId, digestOf(body), 'reconciled', principal, body.body, 'abandoned')
    this.#followed(row, 'abandoned')
    return undefined
  }

  // The process that reserved a discussion ran its launcher to the end, and the launcher never began it.
  // Nothing was asked: asking needs begin(). Only that process may say so.
  release(id: string): boolean {
    return this.#db.tx(() => {
      const row = this.#row(id)
      if (row?.status !== 'reserved') return false
      this.#append(id, 'released', digestOf({ kind: 'released' }), 'released', ENGINE, { calls: 0 }, 'abandoned')
      this.#followed(row, 'abandoned')
      return true
    })
  }

  quarantined(id: string): { readonly eventId: string, readonly reason: string }[] {
    return this.#db.sql.prepare('SELECT event_id, reason FROM discussion_quarantine WHERE discussion_id = ? ORDER BY id').all(id)
      .map(row => ({ eventId: String(row['event_id']), reason: String(row['reason']) }))
  }

  // ---------- Writing ----------

  #reserve(principal: string, requestId: string, digest: string, { kind, question, goal }: StartRequest,
    follow?: { readonly parent: string, readonly attempt: number, readonly decisionSeq: number }): string {
    const at = this.#now()
    const id = new Date(at).toISOString().slice(0, 19).replace(/[:T]/g, '-') + '-' + randomUUID().slice(0, 8)
    this.#db.sql.prepare(`INSERT INTO discussions (id, kind, question, origin, principal, parent_id, attempt, decision_seq, goal_id, goal_revision, status, version, created_at)
      VALUES (?, ?, ?, 'ledger', ?, ?, ?, ?, ?, ?, 'reserved', 1, ?)`)
      .run(id, kind, question, principal, follow?.parent ?? null, follow?.attempt ?? null, follow?.decisionSeq ?? null,
        goal?.goalId ?? null, goal?.goalRevision ?? null, at)
    this.#insert(id, requestId, digest, 'reserved', principal, 1, { kind, question, goal: goal ?? null, ...(follow ? { parent: follow.parent, attempt: follow.attempt } : {}) })
    return id
  }

  // The parent sees how its attempt ended, with a new version: a page that saw it running confirms nothing.
  #followed(row: Row, status: Ended | 'abandoned') {
    if (row.parent === null) return
    this.#append(row.parent, 'followed:' + row.attempt + ':' + status, digestOf({ child: row.id, status }), 'followed', ENGINE,
      { child: row.id, attempt: row.attempt, status })
  }

  #append(id: string, eventId: string, digest: string, kind: string, principal: string, body: object, status?: Status) {
    const version = this.#row(id)!.version + 1
    const changed = this.#db.sql.prepare(`UPDATE discussions SET version = ?, status = COALESCE(?, status) WHERE id = ? AND version = ?`)
      .run(version, status ?? null, id, version - 1).changes
    if (Number(changed) !== 1) throw new Error('Discussion changed meanwhile')
    this.#insert(id, eventId, digest, kind, principal, version, body)
  }

  #insert(id: string, eventId: string, digest: string, kind: string, principal: string, version: number, body: object) {
    this.#db.sql.prepare(`INSERT INTO discussion_events (discussion_id, event_id, digest, kind, principal, version, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, eventId, digest, kind, principal, version, canonical(body), this.#now())
  }

  #conflict(id: string, eventId: string, digest: string, body: object): Refused {
    this.#quarantine(id, eventId, digest, body, 'different content for a recorded request')
    return refused('conflicting_duplicate')
  }

  #quarantine(id: string, eventId: string, digest: string, body: object, reason: string) {
    this.#db.sql.prepare(`INSERT OR IGNORE INTO discussion_quarantine (discussion_id, event_id, digest, body, reason, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, eventId, digest, canonical(body), reason, this.#now())
  }

  // Why a discussion cannot be bound to this goal revision, if it cannot.
  #goal(goalId: string, revision: number): Reason | undefined {
    const row = this.#db.sql.prepare(`SELECT status, json_extract(body, '$.goal.goalRevision') AS revision FROM goals WHERE id = ?`).get(goalId)
    if (!row) return 'unknown_goal'
    if (row['status'] !== 'active') return 'goal_cancelled'
    return Number(row['revision']) === revision ? undefined : 'stale_goal'
  }

  // Why a reserved or running discussion may no longer ask: its goal revision is no longer the active one, or
  // the decision it carries out is no longer the latest of its parent.
  #stale(row: Row): Reason | undefined {
    if (row.goalId !== null) {
      const bound = this.#goal(row.goalId, row.goalRevision!)
      if (bound) return bound
    }
    if (row.parent !== null) {
      const latest = this.#db.sql.prepare(`SELECT max(seq) AS seq FROM discussion_events WHERE discussion_id = ? AND kind = 'decided'`).get(row.parent)
      if (Number(latest?.['seq']) !== row.decisionSeq) return 'stale_decision'
    }
    return undefined
  }

  #prior(id: string, eventId: string): Event | undefined {
    const row = this.#db.sql.prepare('SELECT * FROM discussion_events WHERE discussion_id = ? AND event_id = ?').get(id, eventId)
    return row && eventOf(row)
  }

  #counts(id: string): { asked: number, answered: number } {
    const row = this.#db.sql.prepare(`SELECT sum(kind = 'asking') AS asked, sum(kind = 'answered') AS answered FROM discussion_events WHERE discussion_id = ?`).get(id)
    return { asked: Number(row?.['asked'] ?? 0), answered: Number(row?.['answered'] ?? 0) }
  }

  #attempts(id: string): Attempt[] {
    return this.#db.sql.prepare('SELECT id FROM discussions WHERE parent_id = ? ORDER BY attempt').all(id).map(item => {
      const child = this.#row(String(item['id']))!
      const calls = this.#db.sql.prepare(`SELECT body FROM discussion_events WHERE discussion_id = ? AND kind IN ('reconciled','released')`).get(child.id)
      return {
        attempt: child.attempt!, id: child.id, status: child.status, decisionSeq: child.decisionSeq!, ...this.#counts(child.id),
        ...(calls ? { calls: Number((JSON.parse(String(calls['body'])) as { calls: number }).calls) } : {}),
      }
    })
  }

  #row(id: string): Row | undefined {
    const row = this.#db.sql.prepare('SELECT * FROM discussions WHERE id = ?').get(id)
    if (!row) return undefined
    const optional = (value: unknown) => value === null || value === undefined ? null : value
    return {
      id: String(row['id']), kind: row['kind'] as Kind, question: String(row['question']), origin: row['origin'] as Row['origin'],
      principal: String(row['principal']), parent: optional(row['parent_id']) as string | null,
      attempt: optional(row['attempt']) === null ? null : Number(row['attempt']),
      decisionSeq: optional(row['decision_seq']) === null ? null : Number(row['decision_seq']),
      goalId: optional(row['goal_id']) as string | null, goalRevision: optional(row['goal_revision']) === null ? null : Number(row['goal_revision']),
      status: row['status'] as Status, version: Number(row['version']), createdAt: Number(row['created_at']),
    }
  }

  #events(id: string): Event[] {
    return this.#db.sql.prepare('SELECT * FROM discussion_events WHERE discussion_id = ? ORDER BY seq').all(id).map(eventOf)
  }
}

function eventOf(row: Record<string, unknown>): Event {
  return {
    seq: Number(row['seq']), eventId: String(row['event_id']), digest: String(row['digest']), kind: String(row['kind']), principal: String(row['principal']),
    version: Number(row['version']), body: JSON.parse(String(row['body'])) as Record<string, unknown>, at: Number(row['at']),
  }
}

// A complete statement, or undefined. Unknown is not a number of calls.
function reconciliation(principal: string, stated: unknown) {
  const { calls, process, effects } = (typeof stated === 'object' && stated !== null ? stated : {}) as Record<string, unknown>
  if (typeof calls !== 'number' || !Number.isSafeInteger(calls) || calls < 0 || calls > MAX_CALLS || !filled(process) || !filled(effects)) return undefined
  return { kind: 'reconciled', principal, body: { calls, process: process.trim(), effects: effects.trim() } }
}

const refused = (reason: Reason, version?: number): Refused => ({ r: 'rejected', reason, ...(version === undefined ? {} : { version }) })
const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= 200_000
const digestOf = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
