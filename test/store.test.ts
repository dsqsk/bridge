import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { cancel, open, pending, type Report, type Result, type Ticket } from '../src/core/review.ts'
import { ReportConflict, Store, VersionConflict } from '../src/store.ts'

const task = (id = 't') => ({
  id, goal: '修复导出', criteria: ['空表导出含表头'], author: 'author', reviewer: 'reviewer', maxRevisions: 2,
})
const submit = (snapshot: string): Result =>
  ({ kind: 'submitted', artifact: { kind: 'code', snapshot, evidence: ['diff', 'test.log'] } })
const review = (snapshot: string, verdict: 'pass' | 'revise' | 'dispute'): Result =>
  ({ kind: 'reviewed', snapshot, verdict, evidence: ['test.log#L12'] })
const reportFor = (ticket: Ticket, result: Result): Report => ({ ...pending(ticket)!, result })

function tempDb(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-b03-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'bridge.db')
}

function openStore(t: test.TestContext, path: string, options?: ConstructorParameters<typeof Store>[1]) {
  const store = new Store(path, options)
  t.after(() => { if (isOpen(store)) store.close() })
  return store
}
const isOpen = (store: Store) => { try { store.read('-'); return true } catch { return false } }

// Snapshot of everything a test can observe, to prove a failed call changed nothing.
const observe = (store: Store, id = 't') =>
  JSON.stringify({ stored: store.read(id), assignments: store.assignments(id) })

test('state survives a restart and the queue resumes where it stopped', t => {
  const path = tempDb(t)
  let store = openStore(t, path)
  const created = store.create(open(task()))
  assert.equal(created.version, 1)
  assert.deepEqual(store.assignments('t').map(a => [a.id, a.executor, a.status]), [['t/1', 'author', 'queued']])

  assert.equal(store.claim('engine-1')?.id, 't/1')
  const afterSubmit = store.report(reportFor(created.ticket, submit('s1')))
  assert.equal(afterSubmit.outcome, 'accepted')
  assert.equal(afterSubmit.ticket.state, 'reviewing')
  store.close()

  store = openStore(t, path)
  assert.deepEqual(store.recover(), [], 'nothing was claimed at shutdown')
  const reopened = store.read('t')!
  assert.deepEqual(reopened, { ticket: afterSubmit.ticket, version: 2 })
  assert.deepEqual(store.assignments('t').map(a => [a.id, a.status]), [['t/1', 'reported'], ['t/2', 'queued']])

  const claimed = store.claim('engine-2')!
  assert.deepEqual([claimed.id, claimed.executor, claimed.owner], ['t/2', 'reviewer', 'engine-2'])
  const done = store.report(reportFor(reopened.ticket, review('s1', 'pass')))
  assert.equal(done.ticket.state, 'ready')
  assert.equal(done.version, 3)
  assert.equal(store.claim('engine-2'), undefined, 'a ready ticket has no further assignment')
})

test('a run claimed before a restart is marked unknown and never re-dispatched', t => {
  const path = tempDb(t)
  let store = openStore(t, path)
  const { ticket } = store.create(open(task()))
  store.create(open(task('u')))
  assert.equal(store.claim('engine-1', 'author')?.id, 't/1')
  store.close() // crash: the executor may or may not have written anything

  store = openStore(t, path)
  const before = store.read('t')
  const recovered = store.recover()
  assert.deepEqual(recovered.map(a => [a.id, a.status, a.reason]),
    [['t/1', 'unknown', 'outcome unknown after restart']])
  assert.deepEqual(store.read('t'), before, 'recovery does not move the ticket')
  assert.equal(store.claim('engine-2', 'author')?.id, 'u/1', 'other work continues')
  assert.equal(store.claim('engine-2', 'author'), undefined)
  assert.equal(store.assignment('t/1')?.status, 'unknown')
  assert.deepEqual(store.recover().map(a => a.id), ['u/1'])

  // Re-saving the same ticket does not re-queue the unknown assignment.
  const same = store.update('t', 1, ticket)
  assert.deepEqual(same.revoked, [])
  assert.equal(store.assignment('t/1')?.status, 'unknown')
  assert.equal(store.assignments('t').length, 1)

  // A human who confirmed the outcome can still record it; or close it as failed.
  assert.equal(store.report(reportFor(ticket, submit('s1'))).ticket.state, 'reviewing')
  assert.equal(store.fail('u/1', 'human: session lost, no evidence').status, 'failed')
  assert.equal(store.claim('engine-2')?.id, 't/2', 'only the confirmed path continues')
  assert.equal(store.claim('engine-2'), undefined)
  assert.deepEqual(store.assignments('u').map(a => a.status), ['failed'])
})

test('executor failure closes the assignment with a reason and does not retry', t => {
  const store = openStore(t, tempDb(t))
  store.create(open(task()))
  store.claim('engine')
  const before = store.read('t')
  const failed = store.fail('t/1', 'quota exceeded')
  assert.deepEqual([failed.status, failed.reason], ['failed', 'quota exceeded'])
  assert.deepEqual(store.read('t'), before)
  assert.equal(store.claim('engine'), undefined)
  assert.throws(() => store.fail('t/1', 'again'), /Assignment not active/)
  assert.throws(() => store.fail('t/1', ' '), /Empty reason/)
  assert.throws(() => store.report(reportFor(before!.ticket, submit('s1'))), /Assignment not active: failed/)
})

test('conditional update rejects a stale version and leaves the store unchanged', t => {
  const store = openStore(t, tempDb(t))
  const { ticket } = store.create(open(task()))
  store.claim('engine')
  const advanced = store.report(reportFor(ticket, submit('s1')))
  assert.equal(advanced.version, 2)

  const snapshot = observe(store)
  assert.throws(() => store.update('t', 1, cancel(ticket, 'user')), VersionConflict)
  assert.equal(observe(store), snapshot)
  assert.throws(() => store.update('t', 2, cancel(open(task('x')), 'user')), /Task ID mismatch/)
  assert.throws(() => store.update('missing', 1, cancel(open(task('missing')), 'user')), VersionConflict)

  // User cancel with the current version revokes the active assignment and refuses late reports.
  store.claim('engine')
  const cancelled = store.update('t', 2, cancel(advanced.ticket, 'user'))
  assert.deepEqual([cancelled.ticket.state, cancelled.version, cancelled.revoked], ['cancelled', 3, ['t/2']])
  assert.equal(store.assignment('t/2')?.status, 'void')
  assert.throws(() => store.report(reportFor(advanced.ticket, review('s1', 'pass'))), /Assignment not active: void/)
  assert.equal(store.read('t')?.ticket.state, 'cancelled')
  assert.equal(store.claim('engine'), undefined)
})

test('a repeated report returns the stored result; a different one is quarantined', t => {
  const store = openStore(t, tempDb(t))
  const { ticket } = store.create(open(task()))
  store.claim('engine')
  const report = reportFor(ticket, submit('s1'))
  const first = store.report(report)
  const after = observe(store)

  // Same content, different key order: still a duplicate, no new assignment or version.
  const reordered = { result: { artifact: { evidence: ['diff', 'test.log'], snapshot: 's1', kind: 'code' }, kind: 'submitted' },
    executor: 'author', assignmentId: 't/1' } as unknown as Report
  for (const repeat of [report, reordered]) {
    const again = store.report(repeat)
    assert.equal(again.outcome, 'duplicate')
    assert.deepEqual({ ticket: again.ticket, version: again.version }, { ticket: first.ticket, version: first.version })
    assert.equal(observe(store), after)
  }
  assert.deepEqual(store.conflicts('t/1'), [])

  const changed = reportFor(ticket, submit('s1-other'))
  assert.throws(() => store.report(changed), ReportConflict)
  assert.equal(observe(store), after)
  const [conflict] = store.conflicts('t/1')
  assert.equal(conflict?.reason, 'different report for a reported assignment')
  assert.match(conflict?.report ?? '', /s1-other/)

  // A report claiming another executor's identity is quarantined, not accepted.
  store.claim('engine')
  assert.throws(() => store.report({ assignmentId: 't/2', executor: 'author', result: review('s1', 'pass') }),
    ReportConflict)
  assert.equal(store.conflicts('t/2')[0]?.reason, 'executor does not match assignment')
  assert.equal(store.assignment('t/2')?.status, 'claimed')

  assert.throws(() => store.report({ assignmentId: 't/9', executor: 'author', result: submit('s9') }),
    /Unknown assignment/)
})

test('a report is only accepted for a claimed assignment', t => {
  const store = openStore(t, tempDb(t))
  const { ticket } = store.create(open(task()))
  const before = observe(store)
  assert.throws(() => store.report(reportFor(ticket, submit('s1'))), /Assignment not active: queued/)
  assert.equal(observe(store), before)
})

test('a failing transition rolls back the whole transaction', t => {
  const store = openStore(t, tempDb(t))
  const { ticket } = store.create(open(task()))
  store.claim('engine')
  const reviewing = store.report(reportFor(ticket, submit('s1')))
  store.claim('engine')
  const before = observe(store)

  // The policy refuses a review of a different snapshot after the report row was written.
  assert.throws(() => store.report(reportFor(reviewing.ticket, review('old', 'pass'))), /Stale review/)
  assert.equal(observe(store), before)
  assert.equal(store.assignment('t/2')?.status, 'claimed')

  // Recovery after the rollback: the correct report still goes through once.
  assert.equal(store.report(reportFor(reviewing.ticket, review('s1', 'revise'))).ticket.state, 'authoring')
  assert.deepEqual(store.assignments('t').map(a => [a.id, a.status]),
    [['t/1', 'reported'], ['t/2', 'reported'], ['t/3', 'queued']])
})

test('rollback also covers writes made after the transition', t => {
  const path = tempDb(t)
  const seed = openStore(t, path)
  const { ticket } = seed.create(open(task()))
  seed.claim('engine')
  seed.close()

  // The transition returns a ticket whose next assignment cannot be enqueued
  // (no executor), so the failure comes after the report and ticket rows were written.
  let ran = 0
  const store = openStore(t, path, {
    transition: (current: Ticket, report: Report) => {
      ran++
      const next = { ...current, history: [...current.history, report] } as Ticket
      return { ...next, task: { ...next.task, author: undefined as unknown as string } }
    },
  })
  const before = observe(store)
  assert.throws(() => store.report(reportFor(ticket, submit('s1'))))
  assert.equal(ran, 1)
  assert.equal(observe(store), before)
  assert.equal(store.assignment('t/1')?.status, 'claimed')

  assert.throws(() => store.create(open(task())), /UNIQUE|constraint/i)
  assert.equal(observe(store), before, 'duplicate create is rolled back')
})

test('two stores competing for one assignment: exactly one claim wins', t => {
  const path = tempDb(t)
  const a = openStore(t, path)
  const b = openStore(t, path)
  a.create(open(task()))
  const first = a.claim('engine-a')
  assert.equal(first?.owner, 'engine-a')
  assert.equal(b.claim('engine-b'), undefined)
  assert.equal(b.assignment('t/1')?.owner, 'engine-a')
})

test('an executor holds one claimed slot at a time', t => {
  const store = openStore(t, tempDb(t))
  const { ticket } = store.create(open(task()))
  store.create(open(task('u')))
  assert.equal(store.claim('engine')?.id, 't/1')
  assert.equal(store.claim('engine'), undefined, 'author is busy with t/1')
  store.report(reportFor(ticket, submit('s1')))
  assert.equal(store.claim('engine', 'author')?.id, 'u/1')
  assert.equal(store.claim('engine')?.id, 't/2')
  assert.throws(() => store.claim(' '), /Empty owner/)
})

test('parallel workers racing on one file never double-claim', async t => {
  const path = tempDb(t)
  const seed = openStore(t, path)
  for (const id of ['a', 'b', 'c']) seed.create({ ...open(task(id)), task: { ...task(id), author: 'author-' + id } })
  seed.close()

  const storeUrl = new URL('../src/store.ts', import.meta.url).href
  const source = `
    const { parentPort, workerData } = require('node:worker_threads')
    import(workerData.storeUrl).then(({ Store }) => {
      const store = new Store(workerData.path, { busyTimeoutMs: 10000 })
      const shared = new Int32Array(workerData.gate)
      Atomics.wait(shared, 0, 0)
      const won = []
      for (let i = 0; i < 4; i++) { const a = store.claim(workerData.owner); if (a) won.push(a.id) }
      store.close()
      parentPort.postMessage(won)
    }, error => parentPort.postMessage({ error: String(error) }))`
  const gate = new SharedArrayBuffer(4)
  const workers = Array.from({ length: 6 }, (_, i) =>
    new Worker(source, { eval: true, workerData: { path, storeUrl, gate, owner: 'w' + i } }))
  const results = workers.map(w => new Promise<unknown>((resolve, reject) => {
    w.once('message', resolve)
    w.once('error', reject)
  }))
  await new Promise(resolve => setTimeout(resolve, 300))
  Atomics.store(new Int32Array(gate), 0, 1)
  Atomics.notify(new Int32Array(gate), 0)
  const won = await Promise.all(results)
  for (const item of won) assert.ok(Array.isArray(item), JSON.stringify(item))
  const ids = (won as string[][]).flat().sort()
  assert.deepEqual(ids, ['a/1', 'b/1', 'c/1'], 'each assignment claimed exactly once')

  const check = openStore(t, path)
  for (const id of ['a', 'b', 'c']) assert.equal(check.assignment(id + '/1')?.status, 'claimed')
})
