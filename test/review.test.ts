import test from 'node:test'
import assert from 'node:assert/strict'
import { accept, cancel, escalate, open, pending, resume, stopOf, type Result, type Ruling, type Ticket } from '../src/core/review.ts'

const task = {
  id: 't', goal: '修复导出', criteria: ['空表导出含表头'],
  author: 'a', reviewer: 'b', maxRevisions: 1,
}
const submit = (snapshot: string): Result => ({
  kind: 'submitted', artifact: { kind: 'code', snapshot, evidence: ['diff', 'test.log'] },
})
const review = (snapshot: string, verdict: 'pass' | 'revise' | 'dispute'): Result =>
  ({ kind: 'reviewed', snapshot, verdict, evidence: ['test.log#L12'] })
function send(ticket: Ticket, result: Result) {
  const assignment = pending(ticket)
  assert.ok(assignment)
  return accept(ticket, { ...assignment, result })
}

const start = open(task)
const first = send(start, submit('s1'))
const correction = send(first, review('s1', 'revise'))
const second = send(correction, submit('s2'))

test('one author, independent reviewer, bounded fix and review, then no further dispatch', () => {
  const ready = send(second, review('s2', 'pass'))
  assert.equal(ready.state, 'ready')
  assert.equal(ready.artifact.snapshot, 's2')
  assert.equal(ready.revisions, 1)
  assert.equal(pending(ready), null)
  assert.deepEqual(ready.history.map(r => r.executor), ['a', 'b', 'a', 'b'])
  assert.equal(start.history.length, 0)
})
test('invalid budgets and identical roles fail at creation', () => {
  assert.throws(() => open({ ...task, reviewer: 'a' }), /Independent/)
  for (const maxRevisions of [-1, 0.5, Infinity]) {
    assert.throws(() => open({ ...task, maxRevisions }), /limit/)
  }
})
test('reject replay, wrong executor, wrong role and stale approval', () => {
  assert.throws(() => accept(first, first.history[0]!), /assignment/)
  assert.throws(() => accept(first, { assignmentId: 't/2', executor: 'a', result: review('s1', 'pass') }), /assignment/)
  assert.throws(() => send(first, submit('s2')), /kind/)
  assert.throws(() => send(second, review('s1', 'pass')), /Stale/)
  assert.throws(() => send(correction, submit('s1')), /Repeated/)
})
test('require evidence from both roles', () => {
  assert.throws(() => send(start, {
    kind: 'submitted', artifact: { kind: 'design', snapshot: 'd', evidence: [] },
  }), /evidence/)
  assert.throws(() => send(first, {
    kind: 'reviewed', snapshot: 's1', verdict: 'pass', evidence: ['  '],
  }), /Empty/)
})
test('stop when disputed, blocked or over budget, including zero revisions', () => {
  const zero = send(open({ ...task, maxRevisions: 0 }), submit('s1'))
  for (const [ticket, reason] of [
    [send(first, review('s1', 'dispute')), 'dispute'],
    [send(start, { kind: 'blocked', reason: 'quota' }), 'quota'],
    [send(second, review('s2', 'revise')), 'revision_limit'],
    [send(zero, review('s1', 'revise')), 'revision_limit'],
  ] as const) {
    assert.equal(ticket.state, 'needs_human')
    assert.equal(ticket.reason, reason)
    assert.equal(pending(ticket), null)
  }
})
test('cancellation rejects in-flight reports', () => {
  const stopped = cancel(first, 'user')
  assert.equal(pending(stopped), null)
  assert.throws(() => accept(stopped, {
    ...pending(first)!, result: review('s1', 'pass'),
  }), /assignment/)
})

// ---------- B12: a stopped ticket goes on after a ruling ----------

const small = (maxRevisions: number) => open({ ...task, maxRevisions })
const stops = {
  dispute: () => send(send(start, submit('s1')), review('s1', 'dispute')),
  revision_limit: () => send(send(small(0), submit('s1')), review('s1', 'revise')),
  blocked: () => send(start, { kind: 'blocked', reason: 'no network' }),
  failed: () => escalate(start, 'executor error (Error)'),
} as const
const rulings: readonly Ruling[] = [{ act: 'retry' }, { act: 'rework', maxRevisions: 5 }, { act: 'review_again' }]

test('T1 each kind of stop allows exactly its own rulings', () => {
  const allowed = { dispute: ['rework', 'review_again'], revision_limit: ['rework'], blocked: ['retry'], failed: ['retry'] }
  for (const [cause, stopped] of Object.entries(stops)) {
    const ticket = stopped()
    assert.equal(stopOf(ticket).cause, cause)
    for (const ruling of rulings) {
      if ((allowed[cause as keyof typeof stops] as string[]).includes(ruling.act)) {
        const next = resume(ticket, ruling)
        assert.equal(next.state, ruling.act === 'review_again' ? 'reviewing' : 'authoring', cause + ' ' + ruling.act)
        assert.equal(next.revisions, ticket.revisions + (ruling.act === 'rework' ? 1 : 0))
        assert.deepEqual(next.history, ticket.history)
      } else {
        assert.throws(() => resume(ticket, ruling), /Not allowed after/, cause + ' ' + ruling.act)
      }
    }
  }
  assert.throws(() => resume(stops.dispute(), { act: 'approve' } as unknown as Ruling), /Not allowed after/)
  for (const ticket of [start, first, send(first, review('s1', 'pass')), cancel(stops.dispute(), 'user')]) {
    for (const ruling of rulings) assert.throws(() => resume(ticket, ruling), /Ticket not stopped/, ticket.state)
  }
})

test('T1 a ruling keeps the version under review and never passes it', () => {
  const again = resume(stops.dispute(), { act: 'review_again' })
  assert.ok(again.state === 'reviewing' && again.artifact.snapshot === 's1')
  assert.equal(pending(again)?.executor, 'b', 'the same independent reviewer')
  const rework = resume(stops.dispute(), { act: 'rework' })
  assert.ok(rework.state === 'authoring' && rework.previous?.snapshot === 's1')
  assert.throws(() => send(rework, submit('s1')), /Repeated snapshot/)

  // A stopped review is retried as a review, a stopped rework as a rework of the same version.
  const review2 = resume(escalate(first, 'x'), { act: 'retry' })
  assert.ok(review2.state === 'reviewing' && review2.artifact.snapshot === 's1')
  const rework2 = resume(escalate(correction, 'x'), { act: 'retry' })
  assert.ok(rework2.state === 'authoring' && rework2.previous?.snapshot === 's1' && rework2.revisions === 1)
  const fresh = resume(stops.failed(), { act: 'retry' })
  assert.ok(fresh.state === 'authoring' && fresh.previous === undefined)
})

test('T2 a run that ended without a report gets a successor with its own number', () => {
  const ids: (string | undefined)[] = []
  let ticket: Ticket = start
  for (let i = 0; i < 3; i++) {
    ids.push(pending(ticket)?.assignmentId)
    ticket = resume(escalate(ticket, 'x'), { act: 'retry' })
  }
  assert.deepEqual(ids, ['t/1', 't/1.1', 't/1.2'])
  const accepted = send(ticket, submit('s1'))
  assert.equal(pending(accepted)?.assignmentId, 't/2', 'a report starts the count again')
  assert.equal(accepted.rulings?.length, 3)
  assert.equal(pending(resume(send(accepted, review('s1', 'dispute')), { act: 'review_again' }))?.assignmentId, 't/3.1')
  assert.throws(() => accept(ticket, { assignmentId: 't/1', executor: 'a', result: submit('late') }), /Unexpected assignment/)
})

test('T3 a ticket stopped before `stop` was recorded is read from its history', () => {
  let seen = 0
  const old = (ticket: Ticket) => {
    const { stop, ...rest } = ticket as Extract<Ticket, { state: 'needs_human' }>
    assert.ok(stop)
    // Old records cannot tell a blocked run from a failed one; both are continued by a retry.
    assert.deepEqual(stopOf(rest), { ...stop, cause: stop.cause === 'blocked' ? 'failed' : stop.cause })
    seen++
  }
  const walk = (ticket: Ticket, version: number) => {
    if (ticket.state === 'needs_human') return old(ticket)
    if (ticket.state !== 'authoring' && ticket.state !== 'reviewing') return
    old(escalate(ticket, 'outcome unknown after restart'))
    walk(send(ticket, { kind: 'blocked', reason: 'x' }), version)
    if (ticket.state === 'authoring') return walk(send(ticket, submit('s' + (version + 1))), version + 1)
    for (const verdict of ['pass', 'revise', 'dispute'] as const) walk(send(ticket, review('s' + version, verdict)), version)
  }
  for (const limit of [0, 1, 2]) walk(small(limit), 0)
  assert.equal(seen, 33)

  // Stopped again after a ruling: the last review no longer says why.
  const later = escalate(resume(stops.dispute(), { act: 'rework' }), 'x')
  assert.deepEqual(stopOf(later), { stage: 'authoring', cause: 'failed' })
  const reviewing = escalate(resume(stops.dispute(), { act: 'review_again' }), 'x')
  assert.deepEqual(stopOf(reviewing), { stage: 'reviewing', cause: 'failed' })
})

test('T4 no ruling goes past the revision limit, which can only be raised', () => {
  const disputed = (limit: number) => send(send(small(limit), submit('s1')), review('s1', 'dispute'))
  assert.throws(() => resume(disputed(0), { act: 'rework' }), /Revision limit reached/)
  assert.throws(() => resume(disputed(0), { act: 'rework', maxRevisions: 0 }), /Revision limit reached/)
  for (const maxRevisions of [1, -1, 1.5, Number.NaN]) {
    assert.throws(() => resume(disputed(2), { act: 'rework', maxRevisions }), /can only be raised/)
  }
  assert.throws(() => resume(stops.revision_limit(), { act: 'rework' }), /Revision limit reached/)

  // Exactly used up by disputes, one round after the other.
  let ticket = resume(disputed(1), { act: 'rework' })
  ticket = send(send(ticket, submit('s2')), review('s2', 'dispute'))
  assert.throws(() => resume(ticket, { act: 'rework' }), /Revision limit reached/)
  const raised = resume(ticket, { act: 'rework', maxRevisions: 2 })
  assert.deepEqual([raised.revisions, raised.task.maxRevisions], [2, 2])
  assert.equal(send(send(raised, submit('s3')), review('s3', 'revise')).state, 'needs_human')
  // A review costs no revision, so it stays possible.
  assert.equal(resume(ticket, { act: 'review_again' }).state, 'reviewing')
})
