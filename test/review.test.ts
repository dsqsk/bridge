import test from 'node:test'
import assert from 'node:assert/strict'
import { accept, cancel, open, pending, type Result, type Ticket } from '../src/core/review.ts'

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
