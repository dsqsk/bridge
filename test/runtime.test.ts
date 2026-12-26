import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Executor, Work } from '../src/core/executor.ts'
import { createManifest } from '../src/artifacts.ts'
import { cancel, escalate, open, type Report, type Result, type Task } from '../src/core/review.ts'
import { Runtime } from '../src/runtime.ts'
import { ReportConflict, Store } from '../src/store.ts'

const task = (id = 't', maxRevisions = 2): Task => ({
  id, goal: '修复导出', criteria: ['空表导出含表头'], author: 'author', reviewer: 'reviewer', maxRevisions,
})

type Turn = (work: Work, signal: AbortSignal) => unknown
interface Mock extends Executor { readonly works: Work[] }

// A scripted executor: each run takes the next turn. Running past the script fails the test.
function mock(id: string, turns: Turn[], readOnly = id === 'reviewer'): Mock {
  const works: Work[] = []
  return {
    id, works, capabilities: { readOnly, images: false },
    async run(work, signal) {
      works.push(work)
      const turn = turns[works.length - 1]
      if (!turn) throw new Error('unexpected run ' + works.length + ' of ' + id)
      // Untrusted output on purpose: the dispatcher parses it.
      return await turn(work, signal) as Result
    },
  }
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'condition not reached')
}

function dirs(t: test.TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b04-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  const stateDir = join(base, 'state')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'export.ts'), 'export const header = false\n')
  return { workspace, stateDir }
}

async function start(t: test.TestContext, where: { workspace: string, stateDir: string }, executors: Executor[]) {
  const runtime = await Runtime.start({ ...where, allow: ['.'], executors })
  t.after(() => runtime.close())
  return runtime
}

const write = (workspace: string, body: string) => () => {
  writeFileSync(join(workspace, 'src', 'export.ts'), body)
  return { kind: 'submitted', artifact: { kind: 'code', snapshot: 'author-says-v1', evidence: ['src/export.ts'] } }
}
// The user confirms that a run nobody watches has ended.
const basis = { process: '已确认结束', ownership: '没有留下改动', effects: '没有外部操作', calls: 1 }
const confirm = (runtime: Runtime, assignmentId: string) =>
  assert.equal(runtime.reconcile('kun', 'confirm-' + assignmentId, { assignmentId }, basis).outcome, 'accepted')
const verdict = (v: 'pass' | 'revise' | 'dispute', note = 'src/export.ts#L1') => (work: Work) => {
  assert.equal(work.role, 'reviewer')
  return { kind: 'reviewed', snapshot: work.role === 'reviewer' ? work.artifact.snapshot : '', verdict: v, evidence: [note] }
}

test('two rounds on real files with a restart before review reach ready', async t => {
  const where = dirs(t)
  const author = mock('author', [
    write(where.workspace, 'export const header = false // v1\n'),
    write(where.workspace, 'export const header = true\n'),
  ])
  const reviewer = mock('reviewer', [
    verdict('revise', 'src/export.ts#L1 空表导出缺表头'),
    verdict('pass'),
  ])

  let runtime = await start(t, where, [author, reviewer])
  assert.deepEqual(runtime.recovered, [])
  await runtime.submit(task())
  const first = await runtime.step()
  assert.equal(first.status, 'accepted')
  const v1 = runtime.read('t')!.ticket
  assert.equal(v1.state, 'reviewing')
  const s1 = v1.state === 'reviewing' ? v1.artifact.snapshot : ''
  assert.match(s1, /^sha256:[0-9a-f]{64}$/, 'the engine snapshot replaces the author claim')
  assert.notEqual(s1, 'author-says-v1')
  assert.equal(JSON.parse(readFileSync(runtime.manifestPath(s1), 'utf8')).id, s1)

  await runtime.close() // restart before the first review
  runtime = await start(t, where, [author, reviewer])
  assert.deepEqual(runtime.recovered, [])

  const steps = await runtime.drain()
  assert.deepEqual(steps.map(step => [step.status, 'assignmentId' in step ? step.assignmentId : '']),
    [['accepted', 't/2'], ['accepted', 't/3'], ['accepted', 't/4']])
  const done = runtime.read('t')!
  assert.equal(done.ticket.state, 'ready')
  assert.equal(done.ticket.revisions, 1)
  assert.equal(author.works.length + reviewer.works.length, 4, 'each assignment ran exactly once')

  // The reviewer saw the engine snapshots; the rework saw the reviewer feedback and the first version.
  const [review1, review2] = reviewer.works
  assert.equal(review1?.role === 'reviewer' && review1.artifact.snapshot, s1)
  const rework = author.works[1]!
  assert.ok(rework.role === 'author')
  assert.deepEqual(rework.feedback, ['src/export.ts#L1 空表导出缺表头'])
  assert.equal(rework.previous?.snapshot, s1)
  const s2 = done.ticket.state === 'ready' ? done.ticket.artifact.snapshot : ''
  assert.equal(review2?.role === 'reviewer' && review2.artifact.snapshot, s2)
  assert.notEqual(s2, s1)
  assert.equal(JSON.parse(readFileSync(runtime.manifestPath(s2), 'utf8')).baseline, s1)

  assert.deepEqual(await runtime.verifyReady('t'), { ok: true, issues: [] })
  writeFileSync(join(where.workspace, 'src', 'export.ts'), 'tampered after review\n')
  const late = await runtime.verifyReady('t')
  assert.equal(late.ok, false, 'delivery check catches a change after review')
  assert.deepEqual(late.issues, [{ path: 'src/export.ts', problem: 'modified' }])
})

test('old reports and repeated deliveries cannot move the ticket', async t => {
  const where = dirs(t)
  const author = mock('author', [
    write(where.workspace, 'v1\n'),
    write(where.workspace, 'v2\n'),
  ])
  const reviewer = mock('reviewer', [verdict('revise'), verdict('pass')])
  const runtime = await start(t, where, [author, reviewer])
  await runtime.submit(task())
  await runtime.step() // t/1 submitted
  await runtime.step() // t/2 revise
  await runtime.step() // t/3 submitted v2
  const before = runtime.read('t')!
  assert.equal(before.ticket.state, 'reviewing')
  const history = before.ticket.history

  // A late delivery path that reaches the same database (another connection).
  const side = new Store(join(where.stateDir, 'bridge.db'))
  t.after(() => side.close())

  // Repeating an accepted report is answered from the store and changes nothing.
  for (const report of history) {
    const again = side.report(JSON.parse(JSON.stringify(report)) as Report)
    assert.equal(again.outcome, 'duplicate')
    assert.equal(again.version, before.version)
  }
  // The old review, altered or resent against the next assignment, is refused.
  const oldReview = history[1]!
  assert.throws(() => side.report({ ...oldReview, result: { ...oldReview.result, verdict: 'pass' } as Report['result'] }),
    ReportConflict)
  assert.throws(() => side.report({ ...oldReview, assignmentId: 't/4' }), /Assignment not active: queued/)
  assert.deepEqual(runtime.read('t'), before)
  assert.deepEqual(runtime.assignments('t').map(a => [a.id, a.status]),
    [['t/1', 'reported'], ['t/2', 'reported'], ['t/3', 'reported'], ['t/4', 'queued']])

  // The pass of the current snapshot still goes through.
  const last = await runtime.step()
  assert.equal(last.status, 'accepted')
  assert.equal(runtime.read('t')!.ticket.state, 'ready')
})

test('a review of an older snapshot is rejected and handed to a human', async t => {
  const where = dirs(t)
  let firstSnapshot = ''
  const author = mock('author', [write(where.workspace, 'v1\n'), write(where.workspace, 'v2\n')])
  const reviewer = mock('reviewer', [
    work => {
      firstSnapshot = work.role === 'reviewer' ? work.artifact.snapshot : ''
      return verdict('revise')(work)
    },
    () => ({ kind: 'reviewed', snapshot: firstSnapshot, verdict: 'pass', evidence: ['src/export.ts#L1'] }),
  ])
  const runtime = await start(t, where, [author, reviewer])
  await runtime.submit(task())
  const steps = await runtime.drain()
  const last = steps.at(-1)!
  assert.equal(last.status, 'escalated')
  assert.equal(last.status === 'escalated' && last.reason, 'report rejected: Stale review')
  const stored = runtime.read('t')!
  assert.equal(stored.ticket.state, 'needs_human')
  assert.equal(stored.ticket.history.length, 3, 'the stale pass is not in the history')
  assert.equal(runtime.assignments('t').at(-1)?.status, 'void')
  assert.equal((await runtime.step()).status, 'idle', 'nothing is retried')
})

test('tampered files or manifests stop the review before it runs', async t => {
  for (const tamper of ['file', 'new-file', 'manifest', 'manifest-missing', 'manifest-swapped'] as const) {
    await t.test(tamper, async t => {
      const where = dirs(t)
      const author = mock('author', [write(where.workspace, 'v1\n')])
      const reviewer = mock('reviewer', [verdict('pass')])
      const runtime = await start(t, where, [author, reviewer])
      await runtime.submit(task())
      await runtime.step()
      const ticket = runtime.read('t')!.ticket
      const snapshot = ticket.state === 'reviewing' ? ticket.artifact.snapshot : ''
      const manifest = runtime.manifestPath(snapshot)
      if (tamper === 'file') writeFileSync(join(where.workspace, 'src', 'export.ts'), 'v1 edited\n')
      if (tamper === 'new-file') writeFileSync(join(where.workspace, 'extra.ts'), 'sneaked in\n')
      if (tamper === 'manifest') {
        const body = JSON.parse(readFileSync(manifest, 'utf8'))
        body.files[0].sha256 = 'f'.repeat(64)
        writeFileSync(manifest, JSON.stringify(body))
      }
      if (tamper === 'manifest-missing') rmSync(manifest)
      if (tamper === 'manifest-swapped') {
        // Edit the file and store a correctly sealed manifest of the edit under the old ID.
        writeFileSync(join(where.workspace, 'src', 'export.ts'), 'v1 edited\n')
        const { manifest: forged } = await createManifest({ root: where.workspace, allow: ['.'] })
        assert.notEqual(forged.id, snapshot)
        writeFileSync(manifest, JSON.stringify(forged))
      }

      const step = await runtime.step()
      assert.equal(step.status, 'escalated')
      assert.match(step.status === 'escalated' ? step.reason : '', /^snapshot changed before review: /)
      assert.equal(reviewer.works.length, 0, 'the reviewer never ran')
      assert.equal(runtime.read('t')!.ticket.state, 'needs_human')
    })
  }
})

test('a reviewer that writes during review cannot pass the snapshot', async t => {
  const where = dirs(t)
  const author = mock('author', [write(where.workspace, 'v1\n')])
  const reviewer = mock('reviewer', [work => {
    writeFileSync(join(where.workspace, 'src', 'export.ts'), 'fixed by reviewer\n')
    return verdict('pass')(work)
  }])
  const runtime = await start(t, where, [author, reviewer])
  await runtime.submit(task())
  const steps = await runtime.drain()
  assert.deepEqual(steps.map(s => s.status), ['accepted', 'escalated'])
  const last = steps[1]!
  assert.equal(last.status === 'escalated' && last.reason, 'snapshot changed during review: modified src/export.ts')
  assert.equal(runtime.read('t')!.ticket.state, 'needs_human')
})

test('executor errors go to a human with a redacted reason and are not retried', async t => {
  const where = dirs(t)
  const author = mock('author', [() => { throw new TypeError('token sk-secret-123 at /Users/me/.config') }])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  await runtime.submit(task())
  const step = await runtime.step()
  assert.equal(step.status, 'escalated')
  assert.equal(step.status === 'escalated' && step.reason, 'executor error (TypeError)')
  const stored = runtime.read('t')!
  assert.equal(stored.ticket.state, 'needs_human')
  assert.ok(!JSON.stringify(stored).includes('sk-secret'))
  assert.equal((await runtime.step()).status, 'idle')
  assert.equal(author.works.length, 1)
})

test('invalid output, unchanged rework and unknown executors are handed to a human', async t => {
  await t.test('invalid output', async t => {
    const where = dirs(t)
    const runtime = await start(t, where, [mock('author', [() => ({ kind: 'reviewed', verdict: 'pass' })]), mock('reviewer', [])])
    await runtime.submit(task())
    const step = await runtime.step()
    assert.equal(step.status === 'escalated' && step.reason, 'Invalid result')
  })
  await t.test('unchanged rework', async t => {
    const where = dirs(t)
    const author = mock('author', [write(where.workspace, 'v1\n'), write(where.workspace, 'v1\n')])
    const runtime = await start(t, where, [author, mock('reviewer', [verdict('revise')])])
    await runtime.submit(task())
    const steps = await runtime.drain()
    assert.equal(steps.at(-1)?.status === 'escalated' && steps.at(-1)?.status, 'escalated')
    const last = steps.at(-1)!
    assert.equal(last.status === 'escalated' && last.reason, 'submitted without changes')
  })
  await t.test('unregistered executor', async t => {
    const where = dirs(t)
    const first = await start(t, where, [mock('author', []), mock('reviewer', [])])
    await assert.rejects(first.submit({ ...task(), reviewer: 'nobody' }), /Executor not registered: nobody/)
    await first.submit(task())
    await first.close()
    const runtime = await start(t, where, []) // restarted without the author
    const step = await runtime.step()
    assert.equal(step.status === 'escalated' && step.reason, 'executor not registered: author')
  })
})

test('a user cancel during a run drops the result and queues nothing', async t => {
  const where = dirs(t)
  let runtime: Runtime
  let finished = false
  const author = mock('author', [async () => {
    runtime.cancel('t', '用户改了需求')
    finished = true
    return write(where.workspace, 'v1\n')()
  }])
  runtime = await start(t, where, [author, mock('reviewer', [])])
  await runtime.submit(task())
  const step = await runtime.step()
  assert.ok(finished)
  assert.deepEqual(step, { status: 'revoked', assignmentId: 't/1' })
  const stored = runtime.read('t')!
  assert.equal(stored.ticket.state, 'cancelled')
  assert.equal(stored.ticket.history.length, 0)
  assert.deepEqual(runtime.assignments('t').map(a => [a.id, a.status]), [['t/1', 'void']])
  assert.equal((await runtime.step()).status, 'idle')
})

test('a review stranded by a crash during recovery goes to a human once and refuses late reports', async t => {
  const where = dirs(t)
  const first = await start(t, where, [mock('author', [write(where.workspace, 'v1')]), mock('reviewer', [])])
  await first.submit(task())
  await first.step()
  const before = first.read('t')!.ticket
  assert.equal(before.state, 'reviewing')
  const snapshot = before.state === 'reviewing' ? before.artifact.snapshot : ''
  await first.close()
  // A previous start-up committed recover() and stopped before escalating.
  const side = new Store(join(where.stateDir, 'bridge.db'))
  t.after(() => side.close())
  assert.equal(side.claim('old')?.id, 't/2')
  assert.equal(side.recover()[0]?.id, 't/2')

  const reviewer = mock('reviewer', [])
  const next = await start(t, where, [mock('author', []), reviewer])
  assert.deepEqual(next.recovered, [], 'nothing was newly claimed')
  const stored = next.read('t')!
  assert.equal(stored.ticket.state, 'needs_human')
  assert.equal(stored.ticket.state === 'needs_human' && stored.ticket.reason, 'outcome unknown after restart')
  assert.equal(stored.version, 3)
  assert.deepEqual(side.assignments('t').map(a => [a.id, a.status, a.reason]),
    [['t/1', 'reported', null], ['t/2', 'unknown', 'outcome unknown after restart']])
  assert.equal((await next.step()).status, 'idle')

  // A late pass for the old review, delivered through a second connection.
  assert.throws(() => side.report({
    assignmentId: 't/2', executor: 'reviewer',
    result: { kind: 'reviewed', snapshot, verdict: 'pass', evidence: ['src/export.ts#L1'] },
  }), /Unexpected assignment/)
  assert.equal(next.read('t')!.ticket.state, 'needs_human')
  assert.equal(next.read('t')!.version, 3)
  await next.close()

  const again = await start(t, where, [mock('author', []), reviewer])
  assert.deepEqual(again.recovered, [])
  assert.equal(again.read('t')!.version, 3, 'repeated start-up writes nothing')
  assert.equal(reviewer.works.length, 0, 'the review is never re-dispatched')
})

function sqlite(path: string, sql: string) {
  const db = new DatabaseSync(path)
  try { db.exec(sql) } finally { db.close() }
}

function ticketRow(path: string, id: string) {
  const db = new DatabaseSync(path)
  try {
    const row = db.prepare('SELECT version, body FROM tickets WHERE id = ?').get(id)
    assert.ok(row, 'ticket row missing')
    return { version: Number(row['version']), ticket: JSON.parse(String(row['body'])) as unknown }
  } finally { db.close() }
}

test('a failed escalation rolls back recovery and a later start-up escalates once', async t => {
  const where = dirs(t)
  const dbPath = join(where.stateDir, 'bridge.db')
  const first = await start(t, where, [mock('author', [write(where.workspace, 'v1')]), mock('reviewer', [])])
  await first.submit(task())
  await first.step()
  const before = first.read('t')!
  assert.equal(before.ticket.state, 'reviewing')
  await first.close()
  const side = new Store(dbPath)
  t.after(() => side.close())
  assert.equal(side.claim('old')?.id, 't/2')

  // Abort the escalation write so the start-up transaction must roll back as a whole.
  sqlite(dbPath, `CREATE TRIGGER fail_escalation BEFORE UPDATE ON tickets
    BEGIN SELECT RAISE(ABORT, 'injected escalation failure'); END`)
  const reviewer = mock('reviewer', [])
  await assert.rejects(
    Runtime.start({ ...where, allow: ['.'], executors: [mock('author', []), reviewer] }),
    /injected escalation failure/)
  assert.deepEqual(side.assignments('t').map(a => [a.id, a.status, a.reason]),
    [['t/1', 'reported', null], ['t/2', 'claimed', null]], 'the claim was not marked unknown')
  const unchanged = ticketRow(dbPath, 't')
  assert.equal(unchanged.version, before.version)
  assert.deepEqual(unchanged.ticket, before.ticket)

  sqlite(dbPath, 'DROP TRIGGER fail_escalation')
  const next = await start(t, where, [mock('author', []), reviewer])
  assert.deepEqual(next.recovered.map(a => a.id), ['t/2'])
  const stored = next.read('t')!
  assert.equal(stored.ticket.state, 'needs_human')
  assert.equal(stored.ticket.state === 'needs_human' && stored.ticket.reason, 'outcome unknown after restart')
  assert.equal(stored.version, before.version + 1)
  assert.deepEqual(side.assignments('t').map(a => [a.id, a.status, a.reason]),
    [['t/1', 'reported', null], ['t/2', 'unknown', 'outcome unknown after restart']])
  await next.close()

  const again = await start(t, where, [mock('author', []), reviewer])
  assert.deepEqual(again.recovered, [])
  assert.equal(again.read('t')!.version, before.version + 1, 'escalated exactly once')
  assert.equal(reviewer.works.length, 0, 'the review is never re-dispatched')
})

test('an authoring run stranded by a crash during recovery goes to a human while other work runs', async t => {
  const where = dirs(t)
  const previous = await start(t, where, [mock('author', []), mock('reviewer', [])])
  await previous.submit(task('t'))
  await previous.submit(task('u'))
  await previous.submit(task('v'))
  const side = new Store(join(where.stateDir, 'bridge.db'))
  t.after(() => side.close())
  assert.equal(side.claim('old', 'author')?.id, 't/1')
  assert.equal(side.recover()[0]?.id, 't/1')
  // The engine started after that recovery claimed u/1 and died mid-run too.
  // That was possible before format 2. Now the database refuses while the end of t/1 is not known.
  assert.equal(side.claim('old-2', 'author'), undefined)
  const db = new DatabaseSync(join(where.stateDir, 'bridge.db'))
  const gate = String(db.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'assignments_gate'`).get()!['sql'])
  db.exec(`DROP TRIGGER assignments_gate; UPDATE assignments SET status = 'claimed', owner = 'old-2', claimed_at = 1 WHERE id = 'u/1'; ${gate}`)
  db.close()
  await previous.close()

  const author = mock('author', [write(where.workspace, 'v1\n')])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  assert.deepEqual(runtime.recovered.map(a => [a.id, a.status]), [['u/1', 'unknown']])
  for (const id of ['t', 'u']) {
    const stored = runtime.read(id)!
    assert.equal(stored.ticket.state, 'needs_human')
    assert.equal(stored.version, 2)
  }
  assert.throws(() => side.report({
    assignmentId: 't/1', executor: 'author',
    result: { kind: 'submitted', artifact: { kind: 'code', snapshot: 'late', evidence: ['src/export.ts'] } },
  }), /Unexpected assignment/)
  assert.equal(runtime.read('t')!.ticket.state, 'needs_human')

  assert.equal((await runtime.step()).status, 'idle', 'both may still be writing')
  confirm(runtime, 't/1')
  assert.equal((await runtime.step()).status, 'idle')
  confirm(runtime, 'u/1')
  assert.deepEqual([runtime.read('t')!.version, runtime.read('u')!.version], [2, 2])
  const step = await runtime.step()
  assert.equal(step.status === 'accepted' && step.assignmentId, 'v/1', 'other queued work runs')
  assert.equal(author.works.length, 1, 't/1 and u/1 never run again')
  await runtime.close()

  const again = await start(t, where, [author, mock('reviewer', [])])
  assert.deepEqual(again.recovered, [])
  assert.equal(again.read('t')!.version, 2)
  assert.equal(again.read('u')!.version, 2)
  assert.equal(again.read('v')!.ticket.state, 'reviewing')
})

test('recovery leaves a cancelled ticket with a stranded unknown assignment alone', async t => {
  const where = dirs(t)
  const previous = await start(t, where, [mock('author', []), mock('reviewer', [])])
  await previous.submit(task('t'))
  await previous.submit(task('u'))
  const side = new Store(join(where.stateDir, 'bridge.db'))
  t.after(() => side.close())
  assert.equal(side.claim('old', 'author')?.id, 't/1')
  assert.equal(side.recover()[0]?.id, 't/1')
  const stored = side.read('t')!
  side.update('t', stored.version, cancel(stored.ticket, 'user cancelled'))
  await previous.close()

  const author = mock('author', [write(where.workspace, 'u1\n')])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  assert.deepEqual(runtime.recovered, [])
  assert.equal(runtime.read('t')!.ticket.state, 'cancelled')
  assert.equal(runtime.read('t')!.version, 2)
  assert.deepEqual(side.assignments('t').map(a => a.status), ['unknown'])
  assert.equal((await runtime.step()).status, 'idle', 'it may still be writing')
  confirm(runtime, 't/1')
  assert.equal(runtime.read('t')!.version, 2)
  const step = await runtime.step()
  assert.equal(step.status === 'accepted' && step.assignmentId, 'u/1', 'other queued work runs')
  await runtime.close()

  const again = await start(t, where, [author, mock('reviewer', [])])
  assert.equal(again.read('t')!.ticket.state, 'cancelled')
  assert.equal(again.read('t')!.version, 2)
})

test('a run in flight when the engine died is marked unknown and handed to a human once', async t => {
  const where = dirs(t)
  // The previous engine created two tickets and claimed t/1, then died before the run ended.
  const previous = await start(t, where, [mock('author', []), mock('reviewer', [])])
  await previous.submit(task('t'))
  await previous.submit(task('u'))
  const side = new Store(join(where.stateDir, 'bridge.db'))
  assert.equal(side.claim('engine-old')?.id, 't/1')
  side.close()
  await previous.close()

  const author = mock('author', [write(where.workspace, 'u1\n')])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  assert.deepEqual(runtime.recovered.map(a => [a.id, a.status]), [['t/1', 'unknown']])
  const t1 = runtime.read('t')!.ticket
  assert.equal(t1.state, 'needs_human')
  assert.equal(t1.state === 'needs_human' && t1.reason, 'outcome unknown after restart')

  assert.equal((await runtime.step()).status, 'idle', 'it may still be writing')
  confirm(runtime, 't/1')
  const step = await runtime.step()
  assert.equal(step.status === 'accepted' && step.assignmentId, 'u/1', 'other work continues')
  assert.equal(author.works.length, 1, 't/1 never runs again')
  await runtime.close()

  const again = await start(t, where, [author, mock('reviewer', [])])
  assert.deepEqual(again.recovered, [], 'recovery found nothing new on the next start')
  assert.equal(again.read('t')!.version, 2)
})

test('only one engine may run on a state directory', async t => {
  const where = dirs(t)
  const first = await start(t, where, [])
  await assert.rejects(Runtime.start({ ...where, allow: ['.'], executors: [] }), /Another engine is running/)
  await first.close()
  const second = await start(t, where, [])
  await second.close()

  // A lock left by a process that has exited is taken over.
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  writeFileSync(join(where.stateDir, 'engine.lock'), JSON.stringify({ pid: gone, token: 'old' }))
  const third = await start(t, where, [])
  await third.close()

  writeFileSync(join(where.stateDir, 'engine.lock'), '')
  await assert.rejects(Runtime.start({ ...where, allow: ['.'], executors: [] }), /Unreadable engine lock/)
})

test('a closed runtime refuses work and leaves claims for recovery', async t => {
  const where = dirs(t)
  let release!: () => void
  const author = mock('author', [(_work, signal) => new Promise((resolve, reject) => {
    release = () => resolve(write(where.workspace, 'v1\n')())
    signal.addEventListener('abort', () => reject(signal.reason))
  })])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  await runtime.submit(task())
  const running = assert.rejects(runtime.step(), /Runtime is closed/)
  await until(() => author.works.length === 1)
  await runtime.close()
  await running
  await assert.rejects(runtime.submit(task('x')), /Runtime is closed/)
  void release

  const next = await start(t, where, [])
  assert.deepEqual(next.recovered.map(a => a.id), ['t/1'])
  assert.equal(next.read('t')!.ticket.state, 'needs_human')
})

test('state and workspace must be separate absolute directories', async t => {
  const where = dirs(t)
  const base = { allow: ['.'], executors: [] }
  await assert.rejects(Runtime.start({ ...base, workspace: where.workspace, stateDir: join(where.workspace, '.bridge') }),
    /must not contain each other/)
  await assert.rejects(Runtime.start({ ...base, workspace: where.workspace, stateDir: 'state' }), /absolute/)
  await assert.rejects(Runtime.start({ ...base, workspace: where.workspace, stateDir: where.stateDir, allow: [] }),
    /Empty authorization/)
  const twice = mock('author', [])
  await assert.rejects(Runtime.start({ ...base, ...where, executors: [twice, twice] }), /Duplicate executor/)
})

test('escalate moves only active tickets and keeps their history', () => {
  const ticket = open(task())
  const stopped = escalate(ticket, 'executor error (Error)')
  assert.deepEqual(stopped, {
    state: 'needs_human', task: task(), history: [], revisions: 0, reason: 'executor error (Error)', stop: { stage: 'authoring', cause: 'failed' },
  })
  assert.throws(() => escalate(ticket, ' '), /Empty value/)
  assert.throws(() => escalate(stopped, 'again'), /Ticket not active/)
})

// What an executor cites may hold paths or parts of a prompt, so a refusal keeps none of it (B12 C3).
const LEAK = '/Users/alice/private prompt-content'
function assertNothingKept(stateDir: string, steps: readonly unknown[]) {
  assert.doesNotMatch(JSON.stringify(steps), /alice|prompt-content/)
  const files = readdirSync(stateDir, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
  assert.ok(files.some(item => item.name === 'bridge.db'))
  for (const item of files) assert.doesNotMatch(readFileSync(join(item.parentPath, item.name), 'latin1'), /alice|prompt-content/, item.name)
}

test('B04 rework: evidence must point at files of the snapshot', async t => {
  await t.test('author cites a file that does not exist', async t => {
    const where = dirs(t)
    const author = mock('author', [() => {
      writeFileSync(join(where.workspace, 'src', 'export.ts'), 'v1\n')
      return { kind: 'submitted', artifact: { kind: 'code', snapshot: 'x', evidence: ['src/export.ts', LEAK] } }
    }])
    const reviewer = mock('reviewer', [verdict('pass')])
    const runtime = await start(t, where, [author, reviewer])
    await runtime.submit(task())
    const steps = await runtime.drain()
    assert.deepEqual(steps.map(s => s.status), ['escalated'])
    assert.equal(steps[0]?.status === 'escalated' && steps[0].reason, 'evidence not in snapshot')
    assertNothingKept(where.stateDir, steps)
    assert.equal(reviewer.works.length, 0)
    await assert.rejects(runtime.verifyReady('t'), /not ready/)
  })
  await t.test('reviewer cites a file that does not exist', async t => {
    const where = dirs(t)
    const author = mock('author', [write(where.workspace, 'v1\n')])
    const reviewer = mock('reviewer', [verdict('pass', LEAK)])
    const runtime = await start(t, where, [author, reviewer])
    await runtime.submit(task())
    const steps = await runtime.drain()
    assert.deepEqual(steps.map(s => s.status), ['accepted', 'escalated'])
    assert.equal(steps[1]?.status === 'escalated' && steps[1].reason, 'evidence not in snapshot')
    assertNothingKept(where.stateDir, steps)
    assert.equal(runtime.read('t')!.ticket.state, 'needs_human')
  })
})

test('B04 rework: one executor instance cannot register under two IDs', async t => {
  const where = dirs(t)
  const shared = mock('author', [])
  const aliases: Executor[] = [
    { ...shared, id: 'reviewer' },
    Object.assign(Object.create(shared) as Executor, { id: 'reviewer' }),
    new Proxy(shared, { get: (target, key) => key === 'id' ? 'reviewer' : Reflect.get(target, key) }),
  ]
  for (const alias of aliases) {
    await assert.rejects(Runtime.start({ ...where, allow: ['.'], executors: [shared, alias] }),
      /reviewer is an alias of author/)
  }
  // Two separate instances of one adapter class are fine.
  class Adapter implements Executor {
    readonly capabilities = { readOnly: true, images: false }
    readonly id: string
    constructor(id: string) { this.id = id }
    async run(): Promise<Result> { return { kind: 'blocked', reason: 'unused' } }
  }
  const ok = await start(t, where, [new Adapter('author'), new Adapter('reviewer')])
  await ok.close()
})

test('B04 rework: a cancelled author that has not exited holds the workspace', async t => {
  const where = dirs(t)
  let releaseA!: () => void
  const exitedA = new Promise<void>(resolve => { releaseA = resolve })
  const order: string[] = []
  const author = mock('author', [
    async () => { // ignores the abort until it really exits
      order.push('A start')
      await exitedA
      order.push('A exit')
      return write(where.workspace, 'a\n')()
    },
    async () => {
      order.push('B start')
      return write(where.workspace, 'b\n')()
    },
  ])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  await runtime.submit(task('a'))
  const first = runtime.step()
  await until(() => order.length === 1)
  runtime.cancel('a', '用户取消')
  await runtime.submit(task('b'))
  const second = runtime.step()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(order, ['A start'], 'task b waits for the cancelled author to exit')

  releaseA()
  assert.deepEqual(await first, { status: 'revoked', assignmentId: 'a/1' })
  const next = await second
  assert.deepEqual(order, ['A start', 'A exit'])
  // The cancelled author wrote after b was submitted, so b does not start on a foreign workspace.
  assert.equal(next.status === 'escalated' && next.reason, 'workspace changed before authoring: modified src/export.ts')
  assert.equal(runtime.read('a')!.ticket.state, 'cancelled')
})

test('B04 rework: outside edits before authoring are not credited to the author', async t => {
  await t.test('before rework', async t => {
    const where = dirs(t)
    const author = mock('author', [
      write(where.workspace, 'v1\n'),
      () => ({ kind: 'submitted', artifact: { kind: 'code', snapshot: 'v2', evidence: ['src/export.ts'] } }),
    ])
    const reviewer = mock('reviewer', [verdict('revise'), verdict('pass')])
    const runtime = await start(t, where, [author, reviewer])
    await runtime.submit(task())
    await runtime.step()
    await runtime.step()
    writeFileSync(join(where.workspace, 'src', 'export.ts'), 'fixed by someone else\n')
    const step = await runtime.step()
    assert.equal(step.status === 'escalated' && step.reason, 'workspace changed before authoring: modified src/export.ts')
    assert.equal(author.works.length, 1, 'the author does not run on a changed workspace')
    assert.equal(reviewer.works.length, 1)
    assert.equal(runtime.read('t')!.ticket.state, 'needs_human')
  })
  await t.test('before the first round', async t => {
    const where = dirs(t)
    const author = mock('author', [() =>
      ({ kind: 'submitted', artifact: { kind: 'code', snapshot: 'v1', evidence: ['src/export.ts'] } })])
    const runtime = await start(t, where, [author, mock('reviewer', [])])
    await runtime.submit(task())
    writeFileSync(join(where.workspace, 'src', 'export.ts'), 'edited after submit\n')
    const step = await runtime.step()
    assert.equal(step.status === 'escalated' && step.reason, 'workspace changed before authoring: modified src/export.ts')
    assert.equal(author.works.length, 0)
  })
  await t.test('author that changes nothing', async t => {
    const where = dirs(t)
    const author = mock('author', [() =>
      ({ kind: 'submitted', artifact: { kind: 'code', snapshot: 'v1', evidence: ['src/export.ts'] } })])
    const runtime = await start(t, where, [author, mock('reviewer', [])])
    await runtime.submit(task())
    const step = await runtime.step()
    assert.equal(step.status === 'escalated' && step.reason, 'submitted without changes')
  })
})

test('B04 rework: closing waits for a running executor before releasing the engine', async t => {
  const where = dirs(t)
  let exit!: () => void
  const exited = new Promise<void>(resolve => { exit = resolve })
  const author = mock('author', [async () => {
    await exited // ignores the abort
    return write(where.workspace, 'late\n')()
  }])
  const runtime = await start(t, where, [author, mock('reviewer', [])])
  await runtime.submit(task())
  const running = assert.rejects(runtime.step(), /Runtime is closed/)
  await until(() => author.works.length === 1)
  const closing = runtime.close()
  await new Promise(resolve => setTimeout(resolve, 20))
  await assert.rejects(Runtime.start({ ...where, allow: ['.'], executors: [] }), /Another engine is running/)
  exit()
  await closing
  await running
  const next = await start(t, where, [])
  assert.deepEqual(next.recovered.map(a => a.id), ['t/1'], 'the late result was not recorded')
})

test('B04 rework 2: a stored manifest changed or removed during review stops the ticket', async t => {
  for (const v of ['pass', 'revise'] as const) {
    for (const tamper of ['modified', 'deleted'] as const) {
      await t.test(v + ' / ' + tamper, async t => {
        const where = dirs(t)
        let runtime: Runtime
        const author = mock('author', [write(where.workspace, 'v1\n')])
        const reviewer = mock('reviewer', [work => {
          const path = runtime.manifestPath(work.role === 'reviewer' ? work.artifact.snapshot : '')
          if (tamper === 'deleted') rmSync(path)
          else {
            const body = JSON.parse(readFileSync(path, 'utf8'))
            body.files[0].sha256 = '0'.repeat(64)
            writeFileSync(path, JSON.stringify(body))
          }
          return verdict(v)(work)
        }])
        runtime = await start(t, where, [author, reviewer])
        await runtime.submit(task())
        const steps = await runtime.drain()
        assert.deepEqual(steps.map(s => s.status), ['accepted', 'escalated'])
        assert.equal(steps[1]?.status === 'escalated' && steps[1].reason, 'snapshot changed during review: manifest')
        const stored = runtime.read('t')!
        assert.equal(stored.ticket.state, 'needs_human')
        assert.equal(stored.ticket.history.length, 1, 'the review report is not accepted')
        assert.deepEqual(runtime.assignments('t').map(a => [a.id, a.status]), [['t/1', 'reported'], ['t/2', 'void']],
          'no new assignment')
        assert.equal(author.works.length, 1)
      })
    }
  }
})

test('R01-01: content that was already sent back cannot return in a later round', async t => {
  const reason = (step: Awaited<ReturnType<Runtime['step']>> | undefined) => step?.status === 'escalated' ? step.reason : undefined

  await t.test('after an intermediate version', async t => {
    const where = dirs(t)
    const reviewer = mock('reviewer', [verdict('revise'), verdict('revise')])
    const runtime = await start(t, where, [mock('author', ['A', 'B', 'A'].map(body => write(where.workspace, body))), reviewer])
    await runtime.submit(task())
    const steps = await runtime.drain()
    assert.equal(reason(steps.at(-1)), 'submitted content repeats t/1')
    assert.equal(runtime.read('t')?.ticket.state, 'needs_human')
    assert.equal(reviewer.works.length, 2, 'the repeated content is not reviewed again')
  })
  await t.test('when the intermediate version had an extra file', async t => {
    const where = dirs(t)
    const extra = join(where.workspace, 'src', 'extra.ts')
    const author = mock('author', [
      write(where.workspace, 'A'),
      () => { writeFileSync(extra, 'x'); return write(where.workspace, 'B')() },
      () => { rmSync(extra); return write(where.workspace, 'A')() },
    ])
    const runtime = await start(t, where, [author, mock('reviewer', [verdict('revise'), verdict('revise')])])
    await runtime.submit(task())
    assert.equal(reason((await runtime.drain()).at(-1)), 'submitted content repeats t/1')
  })
  await t.test('after a restart', async t => {
    const where = dirs(t)
    const first = await start(t, where, [
      mock('author', [write(where.workspace, 'A'), write(where.workspace, 'B')]),
      mock('reviewer', [verdict('revise'), verdict('revise')]),
    ])
    await first.submit(task())
    for (let i = 0; i < 4; i++) await first.step()
    await first.close()
    const next = await start(t, where, [mock('author', [write(where.workspace, 'A')]), mock('reviewer', [])])
    assert.equal(reason((await next.drain()).at(-1)), 'submitted content repeats t/1')
  })
  await t.test('an earlier manifest that cannot be read stops the ticket without leaking its path', async t => {
    const where = dirs(t)
    const reviewer = mock('reviewer', [verdict('revise'), verdict('revise')])
    const runtime = await start(t, where, [mock('author', ['A', 'B', 'C'].map(body => write(where.workspace, body))), reviewer])
    await runtime.submit(task())
    const submitted = await runtime.step()
    assert.ok(submitted.status === 'accepted' && submitted.ticket.state === 'reviewing')
    for (let i = 0; i < 3; i++) await runtime.step()
    rmSync(runtime.manifestPath(submitted.ticket.artifact.snapshot))
    assert.equal(reason(await runtime.step()), 'earlier manifest unavailable: t/1')
    assert.equal(reviewer.works.length, 2)
  })
  await t.test('new content in every round still reaches ready', async t => {
    const where = dirs(t)
    const runtime = await start(t, where, [
      mock('author', ['A', 'B', 'C'].map(body => write(where.workspace, body))),
      mock('reviewer', [verdict('revise'), verdict('revise'), verdict('pass')]),
    ])
    await runtime.submit(task())
    await runtime.drain()
    assert.equal(runtime.read('t')?.ticket.state, 'ready')
  })
})
