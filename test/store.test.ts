import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { cancel, escalate, open, pending, type Report, type Result, type Ticket } from '../src/core/review.ts'
import { openDatabase, ReportConflict, Store, VersionConflict, type Database } from '../src/store.ts'
import { badCalls } from './fixtures/project.ts'

const task = (id = 't') => ({
  id, goal: '修复导出', criteria: ['空表导出含表头'], author: 'author', reviewer: 'reviewer', maxRevisions: 2,
})
const submit = (snapshot: string): Result =>
  ({ kind: 'submitted', artifact: { kind: 'code', snapshot, evidence: ['diff', 'test.log'] } })
const review = (snapshot: string, verdict: 'pass' | 'revise' | 'dispute'): Result =>
  ({ kind: 'reviewed', snapshot, verdict, evidence: ['test.log#L12'] })
const reportFor = (ticket: Ticket, result: Result): Report => ({ ...pending(ticket)!, result })
const by = { principal: 'user:kun' }
const basis = { process: '活动监视器里已没有它', ownership: '工作区没有新改动', effects: '没有联网或外部操作', calls: 1 }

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
  assert.equal(store.claim('engine-2'), undefined, 'the lost author may still be writing, so nobody else starts')
  assert.equal(store.assignment('t/1')?.status, 'unknown')
  assert.deepEqual(store.recover(), [])

  // Re-saving the same ticket does not re-queue the unknown assignment.
  const same = store.update('t', 1, ticket)
  assert.deepEqual(same.revoked, [])
  assert.equal(store.assignment('t/1')?.status, 'unknown')
  assert.equal(store.assignments('t').length, 1)

  // A report that turns up later is refused: nobody can say whose content the workspace holds.
  const seen = observe(store)
  assert.throws(() => store.report(reportFor(ticket, submit('s1'))), /Unexpected assignment/)
  assert.equal(observe(store), seen)
  // A user who confirmed the end closes it, and the ticket goes on with a run of its own.
  const stopped = store.update('t', 2, escalate(ticket, 'outcome unknown after restart'))
  const refused = store.resume({ ...by, commandId: 'r1', taskId: 't', version: stopped.version, ruling: { act: 'retry' } })
  assert.equal(refused.outcome, 'needs_reconcile')
  assert.equal(store.reconcile({ ...by, commandId: 'r2', assignmentId: 't/1', basis }).outcome, 'accepted')
  assert.equal(store.assignment('t/1')?.status, 'failed')
  assert.equal(store.resume({ ...by, commandId: 'r1', taskId: 't', version: stopped.version, ruling: { act: 'retry' } }).outcome, 'accepted')
  assert.equal(store.claim('engine-2')?.id, 'u/1', 'other work continues')
  store.fail('u/1', 'stopped')
  assert.equal(store.claim('engine-2')?.id, 't/1.1')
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
  assert.equal(store.claim('engine'), undefined, 'the review waits until u/1 has stopped writing')
  store.fail('u/1', 'stopped')
  assert.equal(store.claim('engine')?.id, 't/2')
  assert.equal(store.claim('engine'), undefined)
  assert.throws(() => store.claim(' '), /Empty owner/)
})

// Six threads claim at the same moment, each up to four times. A finished claim is ended by its winner.
async function race(path: string, finish: boolean): Promise<string[]> {
  const storeUrl = new URL('../src/store.ts', import.meta.url).href
  const source = `
    const { parentPort, workerData } = require('node:worker_threads')
    import(workerData.storeUrl).then(async ({ Store }) => {
      const store = new Store(workerData.path, { busyTimeoutMs: 10000 })
      const shared = new Int32Array(workerData.gate)
      Atomics.wait(shared, 0, 0)
      const won = []
      const end = Date.now() + (workerData.finish ? 400 : 0)
      let overlap = 0
      do {
        for (let i = 0; i < 4; i++) {
          const a = store.claim(workerData.owner)
          if (!a) continue
          won.push(a.id)
          if (!workerData.finish) continue
          if (Atomics.add(shared, 1, 1) !== 0) overlap++
          await new Promise(resolve => setTimeout(resolve, 5))
          Atomics.sub(shared, 1, 1)
          store.fail(a.id, 'finished')
        }
        await new Promise(resolve => setTimeout(resolve, 2))
      } while (Date.now() < end)
      store.close()
      parentPort.postMessage(overlap ? { error: 'two writers at once' } : won)
    }, error => parentPort.postMessage({ error: String(error) }))`
  const gate = new SharedArrayBuffer(8)
  const workers = Array.from({ length: 6 }, (_, i) =>
    new Worker(source, { eval: true, workerData: { path, storeUrl, gate, finish, owner: 'w' + i } }))
  const results = workers.map(w => new Promise<unknown>((resolve, reject) => {
    w.once('message', resolve)
    w.once('error', reject)
  }))
  await new Promise(resolve => setTimeout(resolve, 300))
  Atomics.store(new Int32Array(gate), 0, 1)
  Atomics.notify(new Int32Array(gate), 0)
  const won = await Promise.all(results)
  for (const item of won) assert.ok(Array.isArray(item), JSON.stringify(item))
  return (won as string[][]).flat().sort()
}

test('parallel workers racing on one file never double-claim', async t => {
  const path = tempDb(t)
  const seed = openStore(t, path)
  for (const id of ['a', 'b', 'c']) seed.create({ ...open(task(id)), task: { ...task(id), author: 'author-' + id } })
  seed.close()
  assert.deepEqual(await race(path, true), ['a/1', 'b/1', 'c/1'], 'each assignment claimed exactly once, one writer at a time')
})

test('parallel workers may claim reviews side by side', async t => {
  const path = tempDb(t)
  const seed = openStore(t, path)
  const ids = ['a', 'b', 'c']
  for (const id of ids) {
    const { ticket } = seed.create(open({ ...task(id), reviewer: 'reviewer-' + id }))
    seed.claim('seed', 'author')
    seed.report(reportFor(ticket, submit('s-' + id)))
  }
  seed.close()
  assert.deepEqual(await race(path, false), ['a/2', 'b/2', 'c/2'], 'each assignment claimed exactly once')
  const check = openStore(t, path)
  for (const id of ids) assert.equal(check.assignment(id + '/2')?.status, 'claimed')
})

// ---------- B11: shared database, migration, backup and way back ----------

// src/store.ts of commit b7c3cf1, the last one before the ledger, kept byte for byte, so "an old
// program" is the real one without needing the Git history. It is .txt to stay out of the type
// check, where its import of ./core/review.ts would not resolve. Never edit it.
const OLD_STORE = new URL('./fixtures/store-b7c3cf1.ts.txt', import.meta.url)
const OLD_STORE_SHA256 = 'c00668f1a5c6113e05b5b11085f0a606aaf55d257768e6bc3272901c08f5693b'

async function oldProgram(t: test.TestContext): Promise<typeof Store> {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-b11-old-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'core'))
  const source = readFileSync(OLD_STORE)
  assert.equal(createHash('sha256').update(source).digest('hex'), OLD_STORE_SHA256, 'the old program was changed')
  writeFileSync(join(dir, 'store.ts'), source)
  copyFileSync(new URL('../src/core/review.ts', import.meta.url), join(dir, 'core/review.ts'))
  return (await import(pathToFileURL(join(dir, 'store.ts')).href) as { Store: typeof Store }).Store
}

// An old database with one reported, one queued and one failed assignment.
async function oldDatabase(t: test.TestContext) {
  const Old = await oldProgram(t)
  const path = tempDb(t)
  const store = new Old(path)
  const { ticket } = store.create(open(task()))
  store.claim('engine')
  store.report(reportFor(ticket, submit('s1')))
  store.create(open(task('u')))
  store.claim('engine', 'author')
  store.fail('u/1', 'quota exceeded')
  store.close()
  return { path, Old }
}

const LEGACY_TABLES = ['tickets', 'assignments', 'conflicts']
// Added by format 3.
const DISCUSSION_TABLES = ['discussions', 'discussion_events', 'discussion_quarantine']
// The columns that old programs know.
const LEGACY_COLUMNS = {
  tickets: 'id, version, state, body', conflicts: 'id, assignment_id, report, reason, at',
  assignments: 'id, seq, task_id, executor, status, owner, claimed_at, reason, report',
}
const dump = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return JSON.stringify(Object.entries(LEGACY_COLUMNS).map(([name, columns]) => db.prepare(`SELECT ${columns} FROM ${name} ORDER BY 1`).all()))
  } finally {
    db.close()
  }
}
const pragma = (path: string, name: string) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Object.values(db.prepare('PRAGMA ' + name).get()!)[0]
  } finally {
    db.close()
  }
}
const backups = (path: string) => readdirSync(dirname(path)).filter(name => name.endsWith('.bak')).sort()

function opened(t: test.TestContext, path: string): Database {
  const db = openDatabase(path)
  t.after(() => { if (db.sql.isOpen) db.close() })
  return db
}

// Runs `act` around one SQL statement of the migration, in place of a crash or another process.
function intercept(t: test.TestContext, match: RegExp, act: (original: () => void) => void) {
  const original = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    if (match.test(sql)) act(() => original.call(this, sql))
    else original.call(this, sql)
  }
  const restore = () => { DatabaseSync.prototype.exec = original }
  t.after(restore)
  return restore
}

test('one database serves both a store and other callers, and the owner closes it', t => {
  const db = opened(t, tempDb(t))
  const store = new Store(db)
  store.create(open(task()))
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM tickets').get()!['n'], 1)
  store.close()
  assert.equal(store.read('t')?.version, 1, 'closing a store that borrowed the database leaves it open')

  assert.throws(() => db.tx(() => { store.create(open(task('u'))) }), /Nested transaction/)
  assert.equal(store.read('u'), undefined)
  assert.throws(() => db.tx(() => {
    db.sql.exec(`UPDATE tickets SET version = 9`)
    throw new Error('stop')
  }), /stop/)
  assert.equal(store.read('t')?.version, 1)
})

test('M1 an old database keeps every row, gains empty ledger tables and leaves a usable backup', async t => {
  const { path, Old } = await oldDatabase(t)
  const before = dump(path)
  assert.equal(pragma(path, 'user_version'), 0)

  const db = opened(t, path)
  assert.equal(dump(path), before)
  assert.equal(pragma(path, 'user_version'), 3)
  const tables = db.sql.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all().map(row => String(row['name'])).filter(name => !LEGACY_TABLES.includes(name))
  assert.equal(tables.length, 17 + DISCUSSION_TABLES.length)
  for (const name of tables) assert.equal(db.sql.prepare(`SELECT count(*) AS n FROM ${name}`).get()!['n'], 0, name)
  db.close()

  const [backup, ...rest] = backups(path)
  assert.deepEqual(rest, [])
  const copy = join(dirname(path), backup!)
  assert.equal(pragma(copy, 'user_version'), 0)
  assert.equal(dump(copy), before)
  const restored = new Old(copy)
  assert.equal(restored.claim('engine')?.id, 't/2')
  restored.close()

  opened(t, path).close()
  assert.equal(backups(path).length, 1, 'opening a migrated database does nothing more')
})

test('M1 a new database is created in the new format without a backup', t => {
  const path = tempDb(t)
  opened(t, path).close()
  assert.equal(pragma(path, 'user_version'), 3)
  assert.deepEqual(backups(path), [])
})

test('M2 a write between backup and lock is included by backing up again', async t => {
  const { path, Old } = await oldDatabase(t)
  let writes = 0
  intercept(t, /^VACUUM INTO/, original => {
    original()
    if (writes++ > 0) return
    const other = new Old(path)
    other.create(open(task('late')))
    other.close()
  })
  const db = opened(t, path)
  assert.equal(writes, 2)
  assert.equal(new Store(db).read('late')?.version, 1)
  const [backup, ...rest] = backups(path)
  assert.deepEqual(rest, [], 'the outdated backup is removed')
  assert.equal(dump(join(dirname(path), backup!)), dump(path))
})

test('M2 constant writes stop the migration after three attempts and keep the old format', async t => {
  const { path, Old } = await oldDatabase(t)
  let writes = 0
  const restore = intercept(t, /^VACUUM INTO/, original => {
    original()
    const other = new Old(path)
    other.create(open(task('late-' + writes++)))
    other.close()
  })
  assert.throws(() => openDatabase(path), /kept changing/)
  assert.equal(writes, 3)
  assert.equal(pragma(path, 'user_version'), 0)
  assert.deepEqual(backups(path), [])
  restore()
  opened(t, path)
  assert.equal(pragma(path, 'user_version'), 3)
})

for (const [name, match, message] of [
  ['the backup fails', /^VACUUM INTO/, /disk full/],
  ['the process stops before the new format is committed', /^PRAGMA user_version = /, /disk full/],
] as const) {
  test(`M2 when ${name}, the old format and data stay and the migration can be repeated`, async t => {
    const { path } = await oldDatabase(t)
    const before = dump(path)
    const restore = intercept(t, match, () => { throw new Error('disk full') })
    assert.throws(() => openDatabase(path), message)
    restore()
    assert.equal(pragma(path, 'user_version'), 0)
    assert.equal(dump(path), before)
    const db = new DatabaseSync(path, { readOnly: true })
    assert.equal(db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE name = 'goals'`).get()!['n'], 0)
    db.close()
    assert.deepEqual(backups(path), [])

    opened(t, path)
    assert.equal(pragma(path, 'user_version'), 3)
    assert.equal(dump(path), before)
  })
}

test('M2 a backup that does not match the database stops the migration', async t => {
  const { path } = await oldDatabase(t)
  intercept(t, /^VACUUM INTO/, original => {
    original()
    const copy = new DatabaseSync(join(dirname(path), backups(path)[0]!))
    copy.prepare('DELETE FROM assignments WHERE id = ?').run('u/1')
    copy.close()
  })
  assert.throws(() => openDatabase(path), /Backup does not match/)
  assert.equal(pragma(path, 'user_version'), 0)
})

test('M3 an old program works under the same exclusion as everybody else', async t => {
  const { path, Old } = await oldDatabase(t)
  const db = opened(t, path)
  const old = new Old(path)
  t.after(() => old.close())
  assert.equal(old.claim('engine')?.id, 't/2')
  const ticket = old.read('t')!.ticket
  assert.equal(old.report(reportFor(ticket, review('s1', 'revise'))).ticket.state, 'authoring')

  // While somebody writes it finds nothing to claim, and its own writing keeps others out.
  const store = new Store(db)
  store.create(open({ ...task('v'), author: 'other' }))
  assert.equal(store.claim('engine', 'other')?.id, 'v/1')
  assert.equal(old.claim('engine'), undefined)
  assert.equal(old.assignment('t/3')?.status, 'queued', 'the task waits in the queue')
  store.fail('v/1', 'stopped')
  assert.equal(old.claim('engine')?.id, 't/3')
  store.create(open({ ...task('w'), author: 'other' }))
  assert.equal(store.claim('engine'), undefined)
})

test('M4 a newer format is refused and the file is not touched', t => {
  const path = tempDb(t)
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE future (x) ; PRAGMA user_version = 4')
  db.close()
  assert.throws(() => openDatabase(path), /newer than this program/)
  assert.throws(() => new Store(path), /newer than this program/)
  assert.equal(pragma(path, 'user_version'), 4)
  assert.equal(pragma(path, 'journal_mode'), 'delete', 'not even the journal mode changed')
  assert.deepEqual(readdirSync(dirname(path)), [basename(path)])
})

test('M5 restoring the backup loses later writes, passes the checks and lets the old program continue', async t => {
  const { path, Old } = await oldDatabase(t)
  const before = dump(path)
  const db = opened(t, path)
  const store = new Store(db)
  store.create(open(task('later')))
  store.claim('engine', 'reviewer')
  assert.notEqual(dump(path), before)

  // Section 7: move the three files aside while -wal still exists, then copy the backup.
  const aside = join(dirname(path), 'aside')
  mkdirSync(aside)
  assert.ok(readdirSync(dirname(path)).includes(basename(path) + '-wal'))
  for (const suffix of ['', '-wal', '-shm']) renameSync(path + suffix, join(aside, basename(path) + suffix))
  db.close()
  const [backup] = backups(path)
  copyFileSync(join(dirname(path), backup!), path)

  assert.equal(pragma(path, 'integrity_check'), 'ok')
  const check = new DatabaseSync(path, { readOnly: true })
  assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), [])
  check.close()
  assert.equal(pragma(path, 'user_version'), 0)
  assert.equal(dump(path), before)
  const old = new Old(path)
  assert.equal(old.read('later'), undefined, 'writes after the backup are gone')
  assert.equal(old.claim('engine')?.id, 't/2')
  old.close()
})

// ---------- B12: format 2, exclusion, rulings ----------

// src/store.ts of commit e67add0, the last program that writes format 1. Never edit it.
const FORMAT1_STORE = new URL('./fixtures/store-e67add0.ts.txt', import.meta.url)
const FORMAT1_STORE_SHA256 = '3ac9eba47f95e75d87d6e0a7fd372f6e4908ff261c68e7b54f1ec25407f46468'

async function format1Program(t: test.TestContext): Promise<typeof Store> {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-b12-old-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'core'))
  const source = readFileSync(FORMAT1_STORE)
  assert.equal(createHash('sha256').update(source).digest('hex'), FORMAT1_STORE_SHA256, 'the old program was changed')
  writeFileSync(join(dir, 'store.ts'), source)
  copyFileSync(new URL('../src/core/review.ts', import.meta.url), join(dir, 'core/review.ts'))
  return (await import(pathToFileURL(join(dir, 'store.ts')).href) as { Store: typeof Store }).Store
}
const occupied = (db: Database) => db.sql.prepare('SELECT id, access, watched FROM occupancy ORDER BY id').all()
  .map(row => [row['id'], row['access'], row['watched']])

for (const [format, program] of [[0, oldProgram], [1, format1Program]] as const) {
  test(`M6 format ${format} is upgraded with every unfinished run listed, also after an interruption`, async t => {
    const Old = await program(t)
    const path = tempDb(t)
    const old = new Old(path)
    // claimed, cancelled while claimed, queued, cancelled while queued
    for (const id of ['c', 'v', 'q', 'w']) old.create(open({ ...task(id), author: 'author-' + id }))
    old.claim('o', 'author-c')
    old.claim('o', 'author-v')
    for (const id of ['v', 'w']) old.update(id, 1, cancel(old.read(id)!.ticket, 'user'))
    old.close()
    assert.equal(pragma(path, 'user_version'), format)
    const before = dump(path)

    const restore = intercept(t, /^PRAGMA user_version = /, () => { throw new Error('disk full') })
    assert.throws(() => openDatabase(path), /disk full/)
    restore()
    assert.equal(pragma(path, 'user_version'), format)
    assert.deepEqual(backups(path), [])

    const db = opened(t, path)
    assert.equal(pragma(path, 'user_version'), 3)
    assert.equal(dump(path), before)
    assert.equal(backups(path).length, 1)
    assert.equal(pragma(join(dirname(path), backups(path)[0]!), 'user_version'), format)
    assert.deepEqual(occupied(db), [['c/1', 'write', 1], ['v/1', 'write', 0]], 'both count as writers')

    const store = new Store(db)
    store.recoverAndEscalate()
    assert.equal(store.claim('n'), undefined)
    assert.equal(store.reconcile({ ...by, commandId: 'k1', assignmentId: 'c/1', basis }).outcome, 'accepted')
    assert.equal(store.claim('n'), undefined, 'v/1 is still open')
    assert.equal(store.reconcile({ ...by, commandId: 'k2', assignmentId: 'v/1', basis }).outcome, 'accepted')
    assert.equal(store.claim('n')?.id, 'q/1')
  })
}

test('M7 an old program that was open during the upgrade leaves its ended runs to be confirmed', async t => {
  const { path } = await oldDatabase(t)
  const Format1 = await format1Program(t)
  const old = new Format1(path)
  t.after(() => old.close())
  const ticket = old.read('t')!.ticket
  old.claim('o', 'reviewer')
  old.create(open(task('x')))

  const store = openStore(t, path)
  assert.throws(() => new Format1(path), /newer than this program/)
  assert.equal(old.claim('o', 'author'), undefined, 'the trigger holds for it too')
  // It cancels without writing when the run ended, so nobody may write yet.
  old.update('t', old.read('t')!.version, cancel(ticket, 'user'))
  assert.deepEqual(store.unended(), [{ id: 't/2', access: 'write', watched: false }], 'without a recorded access it counts as a writer')
  assert.equal(store.claim('n'), undefined)
  store.reconcile({ ...by, commandId: 'k', assignmentId: 't/2', basis })
  assert.equal(store.claim('n')?.id, 'x/1')
})

test('a ticket keeps its own baseline, written together with it', t => {
  const store = openStore(t, tempDb(t))
  store.create(open(task()), 'sha256:first')
  assert.throws(() => store.create(open(task()), 'sha256:second'), /UNIQUE|constraint/i)
  assert.equal(store.baseline('t'), 'sha256:first')
  store.create(open(task('u')))
  assert.equal(store.baseline('u'), undefined, 'a ticket without one, as from an older program')
  assert.equal(store.baseline('missing'), undefined)
})

test('several steps in one atomic change either all happen or none', t => {
  const db = opened(t, tempDb(t))
  const store = new Store(db)
  store.create(open(task()))
  const both = () => { store.create(open(task('u'))); store.claim('engine') }
  assert.throws(() => db.atomic(() => { both(); throw new Error('stop') }), /stop/)
  assert.deepEqual([store.read('u'), store.assignment('t/1')?.status], [undefined, 'queued'])

  // A step that fails and is handled takes only itself back.
  db.atomic(() => {
    both()
    assert.throws(() => store.create(open(task())), /UNIQUE|constraint/i)
  })
  assert.deepEqual([store.read('u')?.version, store.assignment('t/1')?.status], [1, 'claimed'])
  assert.throws(() => db.atomic(() => db.atomic(() => {})), /Nested transaction/)
  assert.throws(() => db.tx(() => db.atomic(() => {})), /Nested transaction/)
  assert.throws(() => db.tx(() => store.create(open(task('w')))), /Nested transaction/, 'the usual rule is back afterwards')
})

test('T6 a refused report returns with its record already saved', t => {
  const path = tempDb(t)
  const db = opened(t, path)
  const store = new Store(db)
  const { ticket } = store.create(open(task()))
  store.claim('engine')
  store.report(reportFor(ticket, submit('s1')))
  const changed = reportFor(ticket, submit('other'))
  assert.deepEqual(db.atomic(() => store.receive(changed)), { outcome: 'conflict' })
  // Another connection sees it at once: nothing is left to be written after the answer.
  assert.equal(openStore(t, path).conflicts('t/1').length, 1)
  assert.throws(() => store.report(changed), ReportConflict)
  assert.equal(store.conflicts('t/1').length, 2)
  // If the whole change fails, nobody was told, and the record goes with it.
  assert.throws(() => db.atomic(() => { store.receive(changed); throw new Error('stop') }), /stop/)
  assert.equal(store.conflicts('t/1').length, 2)
})

test('a cancelled writer holds the workspace until its end is known; a lost reader does not', t => {
  const store = openStore(t, tempDb(t))
  const first = store.create(open(task()))
  store.create(open({ ...task('u'), author: 'other' }))
  store.claim('engine')
  store.update('t', 1, cancel(first.ticket, 'user'))
  assert.equal(store.claim('engine'), undefined, 'told to stop is not the same as stopped')
  assert.deepEqual(store.unended(), [{ id: 't/1', access: 'write', watched: false }])
  store.ended('t/1')
  assert.deepEqual(store.unended(), [])
  assert.equal(store.claim('engine')?.id, 'u/1')

  const reviewing = store.report(reportFor(store.read('u')!.ticket, submit('s1')))
  assert.equal(store.claim('engine')?.id, 'u/2')
  store.create(open({ ...task('w'), author: 'third' }))
  assert.equal(store.claim('engine'), undefined, 'a review in progress keeps writers out')
  store.ended('u/2')
  assert.equal(store.claim('engine'), undefined, 'a claimed run is not over because somebody says so')
  store.recover()
  assert.deepEqual(store.unended(), [{ id: 'u/2', access: 'read', watched: false }])
  assert.equal(store.claim('engine')?.id, 'w/1')
  assert.equal(reviewing.ticket.state, 'reviewing')
})

test('a queued writer does not hide a review that may run beside another', t => {
  const store = openStore(t, tempDb(t))
  for (const id of ['a', 'b']) {
    const { ticket } = store.create(open({ ...task(id), reviewer: 'reviewer-' + id }))
    store.claim('engine', 'author')
    store.report(reportFor(ticket, submit('s-' + id)))
  }
  store.create(open(task('x')))
  assert.equal(store.claim('engine')?.id, 'a/2')
  assert.equal(store.claim('engine')?.id, 'b/2')
  assert.equal(store.claim('engine'), undefined)
})

function disputed(store: Store, id = 't') {
  const { ticket } = store.create(open(task(id)))
  store.claim('engine')
  const next = store.report(reportFor(ticket, submit('s1')))
  store.claim('engine')
  return store.report(reportFor(next.ticket, review('s1', 'dispute')))
}

test('T5 a ruling counts once, for the version the user saw', t => {
  const store = openStore(t, tempDb(t))
  const stopped = disputed(store)
  const command = { ...by, commandId: 'c1', taskId: 't', version: stopped.version, ruling: { act: 'rework', note: '按意见改' } } as const
  const stale = store.resume({ ...command, version: stopped.version - 1 })
  assert.deepEqual(stale, { ...stopped, outcome: 'stale_version' }, 'with the current content')
  assert.deepEqual(store.rulings('t'), [], 'a refusal does not use up the command')

  const accepted = store.resume(command)
  assert.equal(accepted.outcome, 'accepted')
  assert.ok(accepted.outcome === 'accepted' && accepted.version === stopped.version + 1)
  assert.deepEqual(store.assignments('t').map(a => [a.id, a.status]), [['t/1', 'reported'], ['t/2', 'reported'], ['t/3.1', 'queued']])

  store.claim('engine')
  store.report(reportFor(store.read('t')!.ticket, submit('s2')))
  const after = observe(store)
  assert.deepEqual(store.resume(command), { ...accepted, outcome: 'duplicate' }, 'the original answer, whatever happened since')
  assert.equal(store.resume({ ...command, ruling: { act: 'review_again' } }).outcome, 'conflict')
  assert.equal(store.resume({ ...command, principal: 'user:other' }).outcome, 'conflict')
  assert.equal(store.resume({ ...command, commandId: 'c2' }).outcome, 'stale_version')
  assert.equal(observe(store), after)
  assert.equal(store.conflicts('command:c1').length, 2)

  const [ruling, ...rest] = store.rulings('t')
  assert.deepEqual(rest, [])
  assert.deepEqual([ruling?.kind, ruling?.principal, ruling?.body], ['resume', 'user:kun', command.ruling])
})

test('T5 a ruling the ticket does not allow changes nothing', t => {
  const store = openStore(t, tempDb(t))
  const stopped = disputed(store)
  const before = observe(store)
  const attempt = { ...by, commandId: 'c1', taskId: 't', version: stopped.version }
  assert.deepEqual(store.resume({ ...attempt, ruling: { act: 'retry' } }), { ...stopped, outcome: 'not_allowed', reason: 'Not allowed after dispute' })
  assert.equal(store.resume({ ...attempt, taskId: 'missing', ruling: { act: 'retry' } }).outcome, 'unknown_ticket')
  for (const field of ['commandId', 'principal']) {
    assert.throws(() => store.resume({ ...attempt, ruling: { act: 'rework' }, [field]: ' ' }), /Empty/)
  }
  assert.equal(observe(store), before)
  assert.equal(store.resume({ ...attempt, ruling: { act: 'review_again' } }).outcome, 'accepted', 'the same command number still works')
})

test('a confirmation needs all four grounds, counts once and only closes what is open', t => {
  const store = openStore(t, tempDb(t))
  store.create(open(task()))
  const command = { ...by, commandId: 'k1', assignmentId: 't/1', basis }
  assert.equal(store.reconcile(command).outcome, 'not_open', 'never claimed')
  store.claim('engine')
  assert.equal(store.reconcile(command).outcome, 'still_running')
  store.recoverAndEscalate()
  for (const key of ['process', 'ownership', 'effects']) {
    assert.equal(store.reconcile({ ...command, basis: { ...basis, [key]: '  ' } }).outcome, 'basis_required', key)
    assert.equal(store.reconcile({ ...command, basis: { ...basis, [key]: undefined } as unknown as typeof basis }).outcome, 'basis_required', key)
  }
  for (const calls of badCalls) {
    assert.equal(store.reconcile({ ...command, basis: { ...basis, calls } as typeof basis }).outcome, 'basis_required', String(calls))
  }
  assert.deepEqual(store.unended().map(item => item.id), ['t/1'])
  assert.deepEqual(store.rulings('t'), [])

  assert.equal(store.reconcile(command).outcome, 'accepted')
  assert.deepEqual([store.assignment('t/1')?.status, store.read('t')?.ticket.state], ['failed', 'needs_human'])
  assert.deepEqual(store.unended(), [])
  assert.deepEqual(store.rulings('t').map(item => [item.kind, item.body]), [['reconcile', { assignmentId: 't/1', basis }]])
  assert.equal(store.reconcile(command).outcome, 'duplicate')
  assert.equal(store.reconcile({ ...command, basis: { ...basis, effects: '发过一封邮件' } }).outcome, 'conflict')
  assert.equal(store.reconcile({ ...command, basis: { ...basis, calls: 2 } }).outcome, 'conflict')
  assert.equal(store.reconcile({ ...command, commandId: 'k2' }).outcome, 'not_open')
  assert.equal(store.reconcile({ ...command, commandId: 'k2', assignmentId: 'x/1' }).outcome, 'unknown_assignment')
})

test('a confirmation from before calls were asked for is still read as it was written', t => {
  const path = tempDb(t)
  const db = opened(t, path)
  const store = new Store(db)
  store.create(open(task()))
  const { calls: _, ...old } = basis
  const body = { assignmentId: 't/1', basis: old }
  db.sql.prepare(`INSERT INTO rulings (command_id, digest, ticket_id, ticket_version, kind, principal, body, outcome, at)
    VALUES ('k0', 'd', 't', 1, 'reconcile', 'user:kun', ?, ?, 1)`).run(JSON.stringify(body), JSON.stringify(store.read('t')))
  assert.deepEqual(new Store(opened(t, path)).rulings('t').map(item => item.body), [body], 'nothing is filled in')
})

test('rulings are never changed or removed', t => {
  const db = opened(t, tempDb(t))
  const store = new Store(db)
  const stopped = disputed(store)
  store.resume({ ...by, commandId: 'c1', taskId: 't', version: stopped.version, ruling: { act: 'review_again' } })
  assert.throws(() => db.sql.exec(`UPDATE rulings SET principal = 'x'`), /append only/)
  assert.throws(() => db.sql.exec('DELETE FROM rulings'), /append only/)
})

// ---------- B13: format 3, discussions in the same file ----------

// A format 2 database as the program before B13 left it: format 3 only adds, so taking the additions away
// gives exactly its schema. It holds a ticket, a goal and their events.
function format2Database(t: test.TestContext) {
  const path = tempDb(t)
  const db = openDatabase(path)
  const store = new Store(db)
  store.create(open(task()))
  store.claim('engine')
  db.sql.exec(`INSERT INTO goals (id, version, status, statement, measurement, limits, policy_version, body)
    VALUES ('g', 1, 'active', '修复导出', '{}', '{}', 'p1', '{"goal":{"goalRevision":1}}')`)
  db.sql.exec(`INSERT INTO events (goal_id, event_id, digest, kind, principal, body, outcome, at) VALUES ('g', 'e1', 'd', 'create', 'user:kun', '{}', '{}', 1)`)
  db.sql.exec(DISCUSSION_TABLES.toReversed().map(name => `DROP TABLE ${name};`).join('') + 'PRAGMA user_version = 2')
  db.close()
  return path
}
const goalRows = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return JSON.stringify(['goals', 'events'].map(name => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()))
  } finally {
    db.close()
  }
}

test('M8 format 2 is upgraded to 3 with a backup; tickets and goals stay, discussions start empty', t => {
  const path = format2Database(t)
  const before = [dump(path), goalRows(path)]
  assert.equal(pragma(path, 'user_version'), 2)
  const db = opened(t, path)
  assert.equal(pragma(path, 'user_version'), 3)
  assert.deepEqual([dump(path), goalRows(path)], before)
  for (const name of DISCUSSION_TABLES) assert.equal(db.sql.prepare(`SELECT count(*) AS n FROM ${name}`).get()!['n'], 0, name)
  assert.equal(new Store(db).assignment('t/1')?.status, 'claimed')
  const [backup, ...rest] = backups(path)
  assert.deepEqual(rest, [])
  const copy = join(dirname(path), backup!)
  assert.equal(pragma(copy, 'user_version'), 2)
  assert.deepEqual([dump(copy), goalRows(copy)], before)
  db.close()
  opened(t, path).close()
  assert.equal(backups(path).length, 1, 'opening it again does nothing more')
})

test('M8 an upgrade from format 2 that stops before it is committed leaves format 2 and can be repeated', t => {
  const path = format2Database(t)
  const before = [dump(path), goalRows(path)]
  const restore = intercept(t, /^PRAGMA user_version = /, () => { throw new Error('disk full') })
  assert.throws(() => openDatabase(path), /disk full/)
  restore()
  assert.equal(pragma(path, 'user_version'), 2)
  assert.deepEqual([dump(path), goalRows(path)], before)
  const check = new DatabaseSync(path, { readOnly: true })
  assert.equal(check.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE name = 'discussions'`).get()!['n'], 0)
  check.close()
  assert.deepEqual(backups(path), [])
  opened(t, path)
  assert.equal(pragma(path, 'user_version'), 3)
})

test('M8 a backup that lost goals stops the upgrade from format 2', t => {
  const path = format2Database(t)
  intercept(t, /^VACUUM INTO/, original => {
    original()
    const copy = new DatabaseSync(join(dirname(path), backups(path)[0]!))
    copy.exec(`DROP TRIGGER events_no_delete; DELETE FROM events`)
    copy.close()
  })
  assert.throws(() => openDatabase(path), /Backup does not match the database: events/)
  assert.equal(pragma(path, 'user_version'), 2)
})

// The program before B13 refuses any format above 2 by the same check as this one, which the old format 1
// program shows with the real code.
test('M8 an older program refuses the upgraded file', async t => {
  const path = tempDb(t)
  opened(t, path).close()
  assert.equal(pragma(path, 'user_version'), 3)
  const Format1 = await format1Program(t)
  assert.throws(() => new Format1(path), /newer than this program/)
})
