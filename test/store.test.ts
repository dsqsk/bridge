import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { cancel, open, pending, type Report, type Result, type Ticket } from '../src/core/review.ts'
import { openDatabase, ReportConflict, Store, VersionConflict, type Database } from '../src/store.ts'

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
const dump = (path: string, tables = LEGACY_TABLES) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return JSON.stringify(tables.map(name => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()))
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
  assert.equal(pragma(path, 'user_version'), 1)
  assert.equal(db.sql.prepare('SELECT mode FROM dispatch').get()!['mode'], 'legacy')
  const tables = db.sql.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all().map(row => String(row['name'])).filter(name => !LEGACY_TABLES.includes(name))
  assert.equal(tables.length, 16)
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
  assert.equal(pragma(path, 'user_version'), 1)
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
  assert.equal(pragma(path, 'user_version'), 1)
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
    assert.equal(pragma(path, 'user_version'), 1)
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

test('M3 an old program keeps working in legacy mode and finds nothing to claim in ledger mode', async t => {
  const { path, Old } = await oldDatabase(t)
  const db = opened(t, path)
  let old = new Old(path)
  assert.equal(old.claim('engine')?.id, 't/2')
  const ticket = old.read('t')!.ticket
  assert.equal(old.report(reportFor(ticket, review('s1', 'revise'))).ticket.state, 'authoring')
  old.claim('engine')
  old.fail('t/3', 'stopped')
  old.close()

  db.sql.prepare(`INSERT INTO dispatch_log (command_id, digest, mode, principal, body, at)
    VALUES ('c1', 'd', 'ledger', 'user:kun', '{}', 1)`).run()
  old = new Old(path)
  old.create(open(task('v')))
  assert.equal(old.claim('engine'), undefined)
  assert.equal(old.assignment('v/1')?.status, 'queued', 'the task waits in the queue')
  old.close()
})

test('M4 a newer format is refused and the file is not touched', t => {
  const path = tempDb(t)
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE future (x) ; PRAGMA user_version = 2')
  db.close()
  assert.throws(() => openDatabase(path), /newer than this program/)
  assert.throws(() => new Store(path), /newer than this program/)
  assert.equal(pragma(path, 'user_version'), 2)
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
