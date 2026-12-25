import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROPOSAL_SCHEMA, type Participant } from '../src/core/discussion.ts'
import { discuss, NotBegun } from '../src/discuss.ts'
import { DiscussionClosed, DiscussionLedger } from '../src/discussion-ledger.ts'
import { Runtime } from '../src/runtime.ts'
import { openDatabase } from '../src/store.ts'
import { goal, mock as executor, page, probe, project } from './fixtures/project.ts'

// B13: discussions in the project database. One reserved id per attempt, one begin per id, one decision
// per version, and nothing runs again after an interruption until a user says how many calls it made.

const user = 'user:kun'
const stated = { process: '活动监视器里已没有这个进程', effects: '没有其他影响' }

// Two participants that answer at once. calls counts every question sent.
function participants(calls = { n: 0 }, stance = 'agree'): Participant[] {
  return ['甲', '乙'].map(id => ({
    id, family: id, async check() {},
    async ask(prompt: string, schema: object) {
      calls.n++
      if (schema === PROPOSAL_SCHEMA) return { position: id + ' 的结论', claims: [{ text: id + ' 的主张', basis: '依据' }], unknowns: [] }
      return { position: id + ' 的最终结论', changed: false,
        responses: [...prompt.matchAll(/"id": "([A-E]\d+)"/g)].map(match => ({ claim: match[1], stance, reason: '理由' })) }
    },
  }))
}

function setup(t: TestContext, now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-b13-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'bridge.db'))
  t.after(() => { if (db.sql.isOpen) db.close() })
  const ledger = new DiscussionLedger(db, now ? { now } : {})
  const count = (sql: string) => Number(Object.values(db.sql.prepare(sql).get()!)[0])
  const run = (id: string, question: string, calls = { n: 0 }) =>
    discuss({ question, participants: participants(calls), outputDir: join(dir, 'export'), journal: ledger.journal(id) })
  return { dir, db, ledger, count, run }
}

// A finished discussion with a decision for B, and the version that shows it.
async function decided(t: TestContext, now?: () => number) {
  const context = setup(t, now)
  const started = context.ledger.start(user, 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  assert.equal(started.r, 'accepted')
  const id = started.r === 'accepted' ? started.id : ''
  await context.run(id, '要不要加缓存？')
  const made = context.ledger.decide(user, 'decide-1', id, context.ledger.read(id)!.version, 'B', '先测量')
  assert.equal(made.r, 'accepted')
  return { ...context, id, version: context.ledger.read(id)!.version }
}

test('a reserved discussion is begun once: a second runner of the same id asks nobody', async t => {
  const { ledger, run } = setup(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: ' 要不要加缓存？ ' })
  assert.ok(started.r === 'accepted')
  assert.equal(ledger.read(started.id)!.status, 'reserved')
  assert.equal(ledger.read(started.id)!.question, '要不要加缓存？')
  const calls = { n: 0 }
  const { discussion } = await run(started.id, '要不要加缓存？', calls)
  assert.equal(discussion.status, 'complete')
  assert.equal(calls.n, 4)
  // The same journal again, as a second page or a replay would: nothing begins, nobody is asked.
  await assert.rejects(run(started.id, '要不要加缓存？', calls), NotBegun)
  assert.equal(calls.n, 4)
  const record = ledger.read(started.id)!
  assert.deepEqual([record.status, record.asked, record.answered], ['complete', 4, 4])
  assert.equal(record.seats[1]!.critique!.position, '乙 的最终结论')
})

test('a launcher may only begin the question that was reserved', async t => {
  const { ledger, run } = setup(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  assert.ok(started.r === 'accepted')
  const calls = { n: 0 }
  await assert.rejects(run(started.id, '换一个问题', calls), NotBegun)
  assert.equal(calls.n, 0)
  assert.equal(ledger.read(started.id)!.status, 'reserved')
})

test('the ledger is the record: a lost or edited export changes nothing', async t => {
  const { dir, ledger, run } = setup(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  assert.ok(started.r === 'accepted')
  await run(started.id, '要不要加缓存？')
  const before = ledger.read(started.id)
  const file = join(dir, 'export', started.id, 'discussion.json')
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('甲 的结论', '改过的结论'))
  assert.deepEqual(ledger.read(started.id), before)
  rmSync(join(dir, 'export'), { recursive: true })
  assert.deepEqual(ledger.read(started.id), before)
  assert.equal(ledger.discussion(started.id)!.seats[0]!.proposal!.position, '甲 的结论')
})

test('a request to start counts once; its number with other content is set aside; one discussion is live at a time', t => {
  const { ledger, count } = setup(t)
  const first = ledger.start(user, 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  const again = ledger.start(user, 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  assert.ok(first.r === 'accepted' && again.r === 'duplicate')
  assert.equal(again.id, first.id)
  const other = ledger.start(user, 'start-0001', { kind: 'question', question: '别的问题' })
  assert.equal(other.r === 'rejected' && other.reason, 'conflicting_duplicate')
  assert.equal(count('SELECT count(*) FROM discussion_quarantine'), 1)
  const second = ledger.start(user, 'start-0002', { kind: 'question', question: '别的问题' })
  assert.equal(second.r === 'rejected' && second.reason, 'busy')
  assert.equal(count('SELECT count(*) FROM discussions'), 1)
})

test('a decision counts once on the version seen; one on an older version changes nothing', async t => {
  const { ledger, id, version } = await decided(t)
  const record = ledger.read(id)!
  assert.equal(record.decision!.choice, 'B')
  assert.match(record.decision!.next!.question, /乙 的最终结论/)
  assert.match(record.decision!.next!.question, /先测量/)
  // The same request again.
  const again = ledger.decide(user, 'decide-1', id, version - 1, 'B', '先测量')
  assert.equal(again.r, 'duplicate')
  assert.equal(ledger.read(id)!.version, version)
  // Another choice made on what the user saw before.
  const stale = ledger.decide(user, 'decide-2', id, version - 1, 'A', '')
  assert.deepEqual(stale, { r: 'rejected', reason: 'stale_version', version })
  assert.equal(ledger.read(id)!.decision!.choice, 'B')
  for (const [choice, reason] of [['C', 'not_an_option'], ['A 的结论', 'not_an_option']] as const) {
    const refused = ledger.decide(user, 'decide-x' + choice.length, id, version, choice, '')
    assert.equal(refused.r === 'rejected' && refused.reason, reason)
  }
  const conflict = ledger.decide(user, 'decide-1', id, version - 1, 'A', '')
  assert.equal(conflict.r === 'rejected' && conflict.reason, 'conflicting_duplicate')
  // Changing the mind on the version shown keeps the earlier decision in the history.
  assert.equal(ledger.decide(user, 'decide-3', id, version, 'A', '').r, 'accepted')
  assert.deepEqual(ledger.read(id)!.decisions.map(item => [item.choice, item.basis]), [['B', version - 1], ['A', version]])
})

test('B13-03 two decisions in one millisecond: a confirmation made on the first is refused and runs nothing', async t => {
  const { ledger, id, version } = await decided(t, () => 1_766_620_800_000)
  assert.equal(ledger.decide(user, 'decide-2', id, version, 'A', '').r, 'accepted')
  const records = ledger.read(id)!.decisions
  assert.equal(records[0]!.decidedAt, records[1]!.decidedAt, 'same millisecond')
  // The page that showed B sends its version.
  const old = ledger.confirm(user, 'confirm-1', id, version)
  assert.deepEqual(old, { r: 'rejected', reason: 'stale_version', version: version + 1 })
  assert.deepEqual(ledger.read(id)!.attempts, [])
  const confirmed = ledger.confirm(user, 'confirm-2', id, version + 1)
  assert.ok(confirmed.r === 'accepted')
  assert.match(confirmed.question, /甲 的最终结论/, 'the follow-up of A, the decision shown')
})

test('B13-02 a confirmation reserves one attempt; repeated, replayed or from an older page it reserves nothing more', async t => {
  const { ledger, id, version, count } = await decided(t)
  const first = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(first.r === 'accepted')
  assert.equal(first.attempt, 1)
  assert.equal(ledger.read(first.id)!.status, 'reserved')
  assert.deepEqual(ledger.read(first.id)!.parent, { id, attempt: 1 })
  // The double click and the replay are the same request.
  const again = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(again.r === 'duplicate')
  assert.equal(again.id, first.id)
  // Another page that saw the same version.
  assert.deepEqual(ledger.confirm(user, 'confirm-2', id, version), { r: 'rejected', reason: 'stale_version', version: version + 1 })
  // A page that saw the attempt reserved.
  assert.deepEqual(ledger.confirm(user, 'confirm-3', id, version + 1), { r: 'rejected', reason: 'attempt_open', version: version + 1 })
  assert.equal(count('SELECT count(*) FROM discussions WHERE parent_id IS NOT NULL'), 1)
  // A discussion with the same question started elsewhere is no attempt of this one.
  assert.equal(ledger.start(user, 'start-same', { kind: 'question', question: first.question }).r, 'rejected', 'one live at a time')
})

test('B13-02 an attempt interrupted after its first answer runs again only after its calls are stated', async t => {
  const { db, ledger: before, id, version } = await decided(t)
  const ledger = before
  const first = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(first.r === 'accepted')
  // The process began, sent two questions, got one answer and died.
  const journal = ledger.journal(first.id)
  assert.equal(journal.begin({ kind: 'question', question: first.question, startedAt: new Date().toISOString(), seats: [{ name: 'A', participant: '甲' }, { name: 'B', participant: '乙' }] }), true)
  journal.asking('A', 'propose')
  journal.asking('B', 'propose')
  journal.answered('A', 'propose', { position: '先做', claims: [{ text: '先做', basis: '依据' }], unknowns: [] })
  const seen = before.read(id)!.version
  // After a restart nothing in memory knows of it, and it still blocks: the state is in the database.
  const restarted = new DiscussionLedger(db)
  assert.deepEqual(restarted.confirm(user, 'confirm-2', id, seen), { r: 'rejected', reason: 'attempt_open', version: seen })
  const attempt = { discussion: first.id, ...stated }
  for (const calls of ['unknown', -1, 0, 3, 1.5, 101] as unknown[]) {
    const refused = ledger.confirm(user, 'confirm-c' + String(calls).length + typeof calls, id, seen, { ...attempt, calls } as never)
    assert.equal(refused.r === 'rejected' && refused.reason, 'calls_required', String(calls))
  }
  for (const missing of [{ process: '' }, { effects: ' ' }]) {
    const refused = ledger.confirm(user, 'confirm-m' + Object.keys(missing)[0], id, seen, { ...attempt, calls: 1, ...missing })
    assert.equal(refused.r === 'rejected' && refused.reason, 'calls_required')
  }
  assert.equal(ledger.read(first.id)!.status, 'running', 'refusals change nothing')
  // Between the answers received and the questions sent.
  const second = ledger.confirm(user, 'confirm-3', id, seen, { ...attempt, calls: 2 })
  assert.ok(second.r === 'accepted')
  assert.equal(second.attempt, 2)
  assert.deepEqual(ledger.read(id)!.attempts.map(item => [item.attempt, item.status, item.calls]), [[1, 'abandoned', 2], [2, 'reserved', undefined]])
  // The old process comes back late: it may neither record nor go on.
  assert.throws(() => journal.answered('B', 'propose', { position: '迟到', claims: [{ text: '迟到', basis: '依据' }], unknowns: [] }), DiscussionClosed)
  assert.equal(ledger.read(first.id)!.answered, 1)
  assert.deepEqual(ledger.quarantined(first.id).map(item => item.eventId), ['answered:propose:B'])
})

test('a reconciliation needs a discussion that is open, and is recorded once', async t => {
  const { ledger } = setup(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '要不要加缓存？' })
  assert.ok(started.r === 'accepted')
  assert.equal(ledger.reconcile(user, 'r-0001', started.id, { calls: 1, ...stated }).r, 'rejected', 'nothing was sent')
  assert.equal(ledger.reconcile(user, 'r-0001', started.id, { calls: 0, ...stated }).r, 'accepted')
  assert.equal(ledger.reconcile(user, 'r-0001', started.id, { calls: 0, ...stated }).r, 'duplicate')
  const late = ledger.reconcile(user, 'r-0002', started.id, { calls: 0, ...stated })
  assert.equal(late.r === 'rejected' && late.reason, 'not_open')
  assert.equal(ledger.read(started.id)!.status, 'abandoned')
  // A reconciled discussion can no longer begin.
  assert.equal(ledger.journal(started.id).begin({ kind: 'question', question: '要不要加缓存？', startedAt: '', seats: [] }), false)
  assert.equal(ledger.start(user, 'start-0002', { kind: 'question', question: '下一个' }).r, 'accepted', 'no longer blocks')
})

test('a launcher that never began leaves nothing to reconcile; one that began does', async t => {
  const { ledger, id, version } = await decided(t)
  const first = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(first.r === 'accepted')
  assert.equal(ledger.release(first.id), true)
  assert.deepEqual(ledger.read(id)!.attempts.map(item => [item.status, item.calls]), [['abandoned', 0]])
  const second = ledger.confirm(user, 'confirm-2', id, ledger.read(id)!.version)
  assert.ok(second.r === 'accepted')
  ledger.journal(second.id).begin({ kind: 'question', question: second.question, startedAt: new Date().toISOString(), seats: [] })
  assert.equal(ledger.release(second.id), false, 'it may have asked')
  assert.equal(ledger.read(second.id)!.status, 'running')
})

test('a follow-up that ended is not run again for the same decision; a new decision may run', async t => {
  const { ledger, id, version, run } = await decided(t)
  const first = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(first.r === 'accepted')
  await run(first.id, first.question)
  const after = ledger.read(id)!
  assert.equal(after.version, version + 2, 'confirmed, then followed')
  assert.deepEqual(after.attempts.map(item => item.status), ['complete'])
  assert.deepEqual(ledger.confirm(user, 'confirm-2', id, after.version), { r: 'rejected', reason: 'already_done', version: after.version })
  assert.equal(ledger.decide(user, 'decide-2', id, after.version, 'A', '').r, 'accepted')
  assert.equal(ledger.confirm(user, 'confirm-3', id, after.version + 1).r, 'accepted')
})

test('records are only added to, and a discussion only moves forward', async t => {
  const { db, ledger, id } = await decided(t)
  assert.throws(() => db.sql.exec(`UPDATE discussion_events SET body = '{}'`), /append only/)
  assert.throws(() => db.sql.exec('DELETE FROM discussion_events'), /append only/)
  assert.throws(() => db.sql.exec('DELETE FROM discussions'), /append only/)
  assert.throws(() => db.sql.exec(`UPDATE discussions SET status = 'running', version = version + 1`), /immutable/)
  assert.throws(() => db.sql.exec(`UPDATE discussions SET question = 'x', version = version + 1`), /immutable/)
  assert.throws(() => db.sql.exec(`UPDATE discussions SET version = 1`), /immutable/)
  assert.throws(() => db.sql.exec(`INSERT INTO discussions (id, kind, question, origin, principal, status, version, created_at)
    VALUES ('x', 'question', 'q', 'ledger', 'u', 'reserved', 1, 1); INSERT INTO discussions (id, kind, question, origin, principal, status, version, created_at)
    VALUES ('y', 'question', 'q', 'ledger', 'u', 'reserved', 1, 1)`), /another discussion is live/)
  assert.equal(ledger.read(id)!.status, 'complete')
})

test('a record from before B13 is taken over as it was seen, once, and the file stays as it was', async t => {
  const { ledger } = setup(t)
  const saved = {
    id: '2026-12-22-00-00-00-aaaaaaaa', kind: 'question' as const, question: '旧问题', startedAt: '2026-12-22T00:00:00.000Z', status: 'complete' as const,
    seats: [{ name: 'A', participant: '甲', proposal: { position: '旧结论', claims: [], unknowns: [] } }, { name: 'B', participant: '乙' }], failures: [],
  }
  assert.equal(ledger.adopt(user, saved, 'a'.repeat(16)).r, 'accepted')
  assert.equal(ledger.adopt(user, saved, 'a'.repeat(16)).r, 'duplicate')
  assert.equal(ledger.adopt(user, saved, 'b'.repeat(16)).r, 'rejected')
  const record = ledger.read(saved.id)!
  assert.deepEqual([record.origin, record.version, record.seats[0]!.proposal!.position], ['file', 1, '旧结论'])
  assert.equal(ledger.decide(user, 'd-0001', saved.id, 1, 'A', '').r, 'accepted')
  assert.equal(ledger.adopt(user, { ...saved, status: 'running' as const }, 'c'.repeat(16)).r, 'rejected')
})

// ---------- Goals: one project database, one revision ----------

async function withGoal(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b13-goal-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(page(workspace), 'old\n')
  const stateDir = join(base, 'state')
  const runtime = await Runtime.start({ stateDir, workspace, allow: ['.'], executors: [executor('author'), executor('reviewer')], project: project([probe()]) })
  t.after(() => runtime.close())
  assert.equal((await runtime.createGoal('kun', 'create', goal())).r, 'accepted')
  const db = openDatabase(join(stateDir, 'bridge.db'))
  t.after(() => db.close())
  const count = (sql: string) => Number(Object.values(db.sql.prepare(sql).get()!)[0])
  return { runtime, ledger: new DiscussionLedger(db), count, outputDir: join(base, 'export') }
}

test('a discussion is bound to the current revision of an active goal of the same database, and changes nothing of it', async t => {
  const { runtime, ledger, count, outputDir } = await withGoal(t)
  for (const [goalId, goalRevision, reason] of [['nobody', 1, 'unknown_goal'], ['g', 2, 'stale_goal']] as const) {
    const refused = ledger.start(user, 'start-' + reason, { kind: 'question', question: '怎么量？', goal: { goalId, goalRevision } })
    assert.equal(refused.r === 'rejected' && refused.reason, reason)
  }
  const events = count('SELECT count(*) FROM events')
  const decisions = count('SELECT count(*) FROM decisions')
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '怎么量？', goal: { goalId: 'g', goalRevision: 1 } })
  assert.ok(started.r === 'accepted')
  await discuss({ question: '怎么量？', participants: participants(), outputDir, journal: ledger.journal(started.id) })
  assert.deepEqual(ledger.read(started.id)!.goal, { goalId: 'g', goalRevision: 1 })
  const version = ledger.read(started.id)!.version
  assert.equal(ledger.decide(user, 'decide-1', started.id, version, 'A', '').r, 'accepted')
  // Neither the discussion nor the decision about it closes, answers or permits anything of the goal.
  assert.deepEqual([count('SELECT count(*) FROM events'), count('SELECT count(*) FROM decisions')], [events, decisions])
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'authority'`), 0)
  // Cancelled since: its follow-up does not run.
  assert.equal(runtime.command('kun', 'cancel', { kind: 'cancel', goalId: 'g', reason: '不做了' }).r, 'accepted')
  const late = ledger.confirm(user, 'confirm-1', started.id, version + 1)
  assert.equal(late.r === 'rejected' && late.reason, 'goal_cancelled')
  const again = ledger.start(user, 'start-0002', { kind: 'question', question: '还量吗？', goal: { goalId: 'g', goalRevision: 1 } })
  assert.equal(again.r === 'rejected' && again.reason, 'goal_cancelled')
})

// Participants that run hook once, as the n-th question returns.
function hooked(calls: { n: number }, at: number, hook: () => void): Participant[] {
  let done = false
  return participants(calls).map(item => ({
    ...item, async ask(prompt: string, schema: object, signal: AbortSignal) {
      const value = await item.ask(prompt, schema, signal)
      if (calls.n === at && !done) {
        done = true
        hook()
      }
      return value
    },
  }))
}

test('B13-05 a goal cancelled before begin: nothing is asked, the reservation ends and holds up nobody', async t => {
  const { runtime, ledger, outputDir } = await withGoal(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '怎么量？', goal: { goalId: 'g', goalRevision: 1 } })
  assert.ok(started.r === 'accepted')
  assert.equal(runtime.command('kun', 'cancel', { kind: 'cancel', goalId: 'g', reason: '不做了' }).r, 'accepted')
  const calls = { n: 0 }
  await assert.rejects(discuss({ question: '怎么量？', participants: participants(calls), outputDir, journal: ledger.journal(started.id) }), NotBegun)
  assert.equal(calls.n, 0)
  const record = ledger.read(started.id)!
  assert.deepEqual([record.status, record.calls, record.stopped, record.asked], ['abandoned', 0, 'goal_cancelled', 0])
  assert.deepEqual(ledger.live(), [])
  assert.equal(ledger.start(user, 'start-0002', { kind: 'question', question: '别的问题' }).r, 'accepted')
})

test('B13-05 a goal cancelled as the last proposal returns: the critiques are not asked', async t => {
  const { runtime, ledger, outputDir } = await withGoal(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '怎么量？', goal: { goalId: 'g', goalRevision: 1 } })
  assert.ok(started.r === 'accepted')
  const calls = { n: 0 }
  const cancel = () => assert.equal(runtime.command('kun', 'cancel', { kind: 'cancel', goalId: 'g', reason: '不做了' }).r, 'accepted')
  await assert.rejects(discuss({ question: '怎么量？', participants: hooked(calls, 2, cancel), outputDir, journal: ledger.journal(started.id) }), DiscussionClosed)
  assert.equal(calls.n, 2)
  const record = ledger.read(started.id)!
  // The answers that came back are kept; the discussion has ended.
  assert.deepEqual([record.status, record.asked, record.answered, record.stopped], ['cancelled', 2, 2, 'goal_cancelled'])
  assert.equal(record.seats.filter(seat => seat.proposal).length, 2)
  assert.deepEqual(ledger.live(), [])
})

test('B13-05 a goal that stays active runs the whole discussion', async t => {
  const { ledger, outputDir } = await withGoal(t)
  const started = ledger.start(user, 'start-0001', { kind: 'question', question: '怎么量？', goal: { goalId: 'g', goalRevision: 1 } })
  assert.ok(started.r === 'accepted')
  const calls = { n: 0 }
  await discuss({ question: '怎么量？', participants: hooked(calls, 2, () => {}), outputDir, journal: ledger.journal(started.id) })
  assert.equal(calls.n, 4)
  assert.equal(ledger.read(started.id)!.stopped, undefined)
})

test('B13-05 a decision changed after its follow-up was confirmed: the old follow-up asks nobody, the new one may run', async t => {
  const { ledger, id, version, run } = await decided(t)
  const first = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(first.r === 'accepted')
  assert.equal(ledger.decide(user, 'decide-2', id, ledger.read(id)!.version, 'A', '改主意了').r, 'accepted')
  const calls = { n: 0 }
  await assert.rejects(run(first.id, first.question, calls), NotBegun)
  assert.equal(calls.n, 0)
  const child = ledger.read(first.id)!
  assert.deepEqual([child.status, child.calls, child.stopped], ['abandoned', 0, 'stale_decision'])
  // Nothing is left to reconcile: the follow-up of the new decision is confirmed on the version shown.
  const after = ledger.read(id)!
  assert.deepEqual(after.attempts.map(item => item.status), ['abandoned'])
  const second = ledger.confirm(user, 'confirm-2', id, after.version)
  assert.ok(second.r === 'accepted')
  assert.notEqual(second.question, first.question)
  await run(second.id, second.question, calls)
  assert.equal(calls.n, 4)
})

test('B13-05 a decision changed while its follow-up runs: no question goes out after it', async t => {
  const { ledger, id, version, dir } = await decided(t)
  const first = ledger.confirm(user, 'confirm-1', id, version)
  assert.ok(first.r === 'accepted')
  const calls = { n: 0 }
  const change = () => assert.equal(ledger.decide(user, 'decide-2', id, ledger.read(id)!.version, 'A', '').r, 'accepted')
  await assert.rejects(discuss({ question: first.question, participants: hooked(calls, 2, change), outputDir: join(dir, 'export'), journal: ledger.journal(first.id) }), DiscussionClosed)
  assert.equal(calls.n, 2)
  const child = ledger.read(first.id)!
  assert.deepEqual([child.status, child.asked, child.answered, child.stopped], ['cancelled', 2, 2, 'stale_decision'])
  assert.deepEqual(ledger.live(), [])
  assert.deepEqual(ledger.read(id)!.attempts.map(item => item.status), ['cancelled'])
})
