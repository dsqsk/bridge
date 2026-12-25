import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Unconfirmed } from '../src/core/executor.ts'
import type { Task } from '../src/core/review.ts'
import { createPolicy } from '../src/policy.ts'
import { Runtime, type ProjectOptions, type RuntimeOptions } from '../src/runtime.ts'
import { Store } from '../src/store.ts'
import {
  answer, badCalls, basis, confirmed, criterion, goal, mock, page, probe, project, recordOf, type Mock, type Probe, type Turn,
} from './fixtures/project.ts'

// Goals run by the engine. Case numbers are those of section 9 in docs/reviews/B12-claude-r3.md.

interface Where { readonly base: string, readonly workspace: string, readonly stateDir: string }
function dirs(t: test.TestContext): Where {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b12-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(page(workspace), 'old\n')
  return { base, workspace, stateDir: join(base, 'A') }
}

interface Crew { readonly author: Mock, readonly reviewer: Mock, readonly probe: Probe }
const crew = (author: Turn[] = [], reviewer: Turn[] = []): Crew =>
  ({ author: mock('author', author), reviewer: mock('reviewer', reviewer), probe: probe() })
async function start(t: test.TestContext, { workspace, stateDir }: Where, { author, reviewer, probe }: Crew,
  over: Partial<ProjectOptions> = {}, more: Partial<RuntimeOptions> = {}): Promise<Runtime> {
  const runtime = await Runtime.start({
    stateDir, workspace, allow: ['.'], executors: [author, reviewer], project: project([probe], over), ...more,
  })
  t.after(() => runtime.close())
  return runtime
}

const submitted = { kind: 'submitted', artifact: { kind: 'code', snapshot: '作者自称', evidence: ['src/export.ts'] } }
const write = ({ workspace }: Where, body: string): Turn => () => {
  writeFileSync(page(workspace), body)
  return submitted
}
const fails: Turn = () => { throw new Error('secret prompt /Users/x') }
const verdict = (value: 'pass' | 'revise' | 'dispute', note = 'src/export.ts#L1 看过'): Turn => work => ({
  kind: 'reviewed', snapshot: work.role === 'reviewer' ? work.artifact.snapshot : '', verdict: value, evidence: [note],
})
const blocked = (cause?: string, asks?: unknown): Turn => () => ({ kind: 'blocked', reason: '停下', cause, asks })
// Works until it is told to stop.
const endless = (seen: AbortSignal[] = []): Turn => (_work, signal) => new Promise((_resolve, reject) => {
  seen.push(signal)
  signal.addEventListener('abort', () => reject(signal.reason))
})
async function until(condition: () => boolean) {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'condition not reached')
}

const task = (id = 't', maxRevisions = 2): Task =>
  ({ id, goal: '修复导出', criteria: ['含表头'], author: 'author', reviewer: 'reviewer', maxRevisions })
const calls = ({ author, reviewer, probe }: Crew) => [author.works.length, reviewer.works.length, probe.claims.length]
const create = async (runtime: Runtime, over = {}, id = 'create') => {
  const result = await runtime.createGoal('kun', id, goal(over))
  assert.equal(result.r, 'accepted', JSON.stringify(result))
  return result
}
const send = (runtime: Runtime, id: string, command: Parameters<Runtime['command']>[2]) => {
  const result = runtime.command('kun', id, command)
  if (result.r === 'rejected') assert.fail(JSON.stringify(result))
  return result.outcome
}
const briefOf = async (runtime: Runtime, goalId = 'g') => (await runtime.brief(goalId)).goals[0]!
const waits = async (runtime: Runtime, goalId = 'g') => (await briefOf(runtime, goalId)).waiting.map(item => item.reason)
const askIds = async (runtime: Runtime) => (await briefOf(runtime)).questions.map(item => item.ref.questionId).filter(id => id.startsWith('ask:'))
const statuses = async (runtime: Runtime) => (await runtime.drain()).map(item => item.status)
const table = ({ stateDir }: Where, sql: string) => {
  const db = new DatabaseSync(join(stateDir, 'bridge.db'), { readOnly: true })
  try { return db.prepare(sql).all().map(row => Object.values(row)) } finally { db.close() }
}

// ---------- The whole way ----------

test('N1 N2 a failure, a dispute and an answer, across restarts, reach a version that passed review', async t => {
  const where = dirs(t)
  const team = crew([fails, write(where, 'header rows v1\n'), write(where, 'header rows v2\n')],
    [verdict('dispute', 'src/export.ts#L1 空表没有处理'), verdict('pass')])
  let runtime = await start(t, where, team, { auto: true })
  await create(runtime, { criteria: [criterion(), criterion('rows')] })
  await runtime.idle()
  assert.deepEqual([calls(team), (await briefOf(runtime)).hold?.reason], [[1, 0, 0], 'paused'])

  // Tried again exactly once, then checked for each criterion, then reviewed.
  assert.equal(send(runtime, 'a1', answer('ask:1.0', 'retry')).intents.length, 1)
  await runtime.idle()
  assert.deepEqual([calls(team), await askIds(runtime)], [[2, 1, 2], ['ask:5.0']])
  await runtime.close()

  // The answer is committed and the engine stops before anything is claimed.
  runtime = await start(t, where, team)
  const outcome = send(runtime, 'a2', answer('ask:5.0', 'revise'))
  assert.equal(outcome.intents.length, 1)
  assert.deepEqual(runtime.command('kun', 'a2', answer('ask:5.0', 'revise')), { r: 'duplicate', outcome })
  await runtime.close()
  assert.deepEqual(calls(team), [2, 1, 2])

  runtime = await start(t, where, team, { auto: true })
  await runtime.idle()
  assert.deepEqual(calls(team), [3, 2, 4])
  assert.deepEqual(runtime.command('kun', 'a2', answer('ask:5.0', 'revise')), { r: 'duplicate', outcome })
  const click = runtime.command('kun', 'a3', answer('ask:5.0', 'revise'))
  assert.equal(click.r === 'rejected' && click.reason, 'already_closed')
  await runtime.idle()
  assert.deepEqual(calls(team), [3, 2, 4], 'a repeated answer starts nothing')

  const [first, , rework] = team.author.works
  assert.ok(first?.role === 'author' && rework?.role === 'author')
  assert.deepEqual([first.goal, first.criteria, first.feedback, first.previous, first.decisions],
    ['修复导出', ['导出含 header', '导出含 rows'], [], undefined, undefined])
  assert.deepEqual(rework.feedback, ['src/export.ts#L1 空表没有处理'])
  assert.ok(rework.decisions?.some(item => item.choice === '按意见修改'))
  const reviewed = team.reviewer.works.map(item => (item.role === 'reviewer' ? item.artifact : undefined))
  assert.equal(rework.previous?.snapshot, reviewed[0]?.snapshot)
  assert.notEqual(reviewed[1]?.snapshot, reviewed[0]?.snapshot)
  assert.deepEqual(reviewed.map(item => item?.evidence), [[], []], 'the author explains nothing to the reviewer')
  assert.ok(team.reviewer.works[1]!.decisions?.some(item => item.choice === '按意见修改'))

  const brief = await briefOf(runtime)
  assert.deepEqual([brief.questions, brief.waiting, brief.pending, brief.hold], [[], [], [], undefined])
  assert.deepEqual(table(where, 'SELECT count(*), count(DISTINCT intent_id) FROM runs'), [[9, 9]])
  await runtime.close()
  assert.equal(existsSync(join(where.stateDir, 'engine.lock')), false)
})

test('N3 an answer that cannot be written completely changes nothing, and can be given again', async t => {
  const where = dirs(t)
  const team = crew([fails, write(where, 'header\n')], [verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  await runtime.idle()
  const dump = () => ['goals', 'events', 'decisions', 'intents', 'runs', 'branches'].map(name => table(where, 'SELECT * FROM ' + name))
  const before = dump()
  const { prepare } = DatabaseSync.prototype
  let nth = 1
  try {
    for (; ; nth++) {
      let writes = 0
      DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
        if (/^\s*(INSERT|UPDATE)/.test(sql) && ++writes === nth) throw new Error('injected failure')
        return prepare.call(this, sql)
      }
      try {
        const result = runtime.command('kun', 'a1', answer('ask:1.0', 'retry'))
        assert.equal(result.r, 'accepted')
        break
      } catch (error) {
        assert.match(String(error), /injected failure/)
      } finally {
        DatabaseSync.prototype.prepare = prepare
      }
      await runtime.idle()
      assert.deepEqual(dump(), before, 'after failed write ' + nth)
      assert.deepEqual(calls(team), [1, 0, 0])
    }
  } finally {
    DatabaseSync.prototype.prepare = prepare
  }
  assert.ok(nth > 4, 'only ' + nth)
  await runtime.idle()
  assert.deepEqual(calls(team), [2, 1, 1])
})

for (const [name, turn, options, team] of [
  ['an error', fails, ['retry', 'stop']],
  ['output that cannot be used', () => ({ kind: 'done' }), ['retry', 'stop']],
  ['an unknown cause', blocked('root'), ['retry', 'stop']],
  ['too many questions', blocked('tradeoff', Array.from({ length: 4 }, () => ({ text: 'x', options: [{ id: 'a', text: 'a' }, { id: 'b', text: 'b' }] }))),
    ['retry', 'stop']],
  ['no changes', () => submitted, ['retry', 'stop']],
  ['a quota', blocked('quota'), ['retry', 'stop']],
  ['a missing permission', blocked('permission'), ['retry', 'stop']],
  ['no cause given', blocked(), ['retry', 'stop']],
  ['a choice of the author', blocked('tradeoff', [{ text: '用哪种？', options: [{ id: 'stop', text: '甲' }, { id: 'b', text: '乙' }] }]),
    ['stop', 'x:b', 'x:stop']],
  ['a dispute', undefined, ['review_again', 'revise', 'stop']],
  ['a broken check record', undefined, ['retry', 'stop'], 'check'],
] as readonly (readonly [string, Turn | undefined, string[], string?])[]) {
  test('N4 stopped by ' + name + ': the user is asked, and stop ends it', async t => {
    const where = dirs(t)
    const base = crew(turn ? [turn] : [write(where, 'header\n')], [verdict('dispute')])
    const people = team === 'check' ? { ...base, probe: { ...base.probe, run: async (claim: never) => ({ ...recordOf(claim, [['header', true]]), count: 7 }) } } : base
    const runtime = await start(t, where, people, { auto: true })
    await create(runtime)
    await runtime.idle()
    const brief = await briefOf(runtime)
    const asked = brief.hold!.questions
    assert.deepEqual([brief.hold!.reason, asked.length], ['paused', 1])
    assert.deepEqual(Object.keys(asked[0]!.options).sort(), options)
    const before = calls(people)
    send(runtime, 'a', answer(asked[0]!.ref.questionId, 'stop'))
    await runtime.idle()
    assert.deepEqual([calls(people), (await briefOf(runtime)).hold?.reason], [before, 'stopped'])
    // Neither prompts nor paths of a failure are kept.
    assert.doesNotMatch(JSON.stringify(table(where, 'SELECT * FROM runs')), /secret|Users/)
  })
}

test('N4 the choice the author asked for reaches the next author run', async t => {
  const where = dirs(t)
  const team = crew([blocked('tradeoff', [{ text: '用哪种？', options: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }] }]), write(where, 'header\n')],
    [verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  await runtime.idle()
  send(runtime, 'a', answer('ask:1.0', 'x:b'))
  await runtime.idle()
  assert.deepEqual(calls(team), [2, 1, 1])
  assert.deepEqual(team.author.works[1]!.decisions?.map(item => [item.question, item.choice]), [['执行者提出：用哪种？', '乙']])
})

// ---------- Changing one's mind ----------

test('N9 an answer to an old question is refused, and a cancelled goal stays cancelled', async t => {
  const where = dirs(t)
  const team = crew([fails])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  await runtime.idle()
  send(runtime, 'r1', { kind: 'revise', goalId: 'g', goalRevision: 1, statement: '换一种做法', criteria: [criterion()] })
  const stale = runtime.command('kun', 'a1', answer('ask:1.0', 'retry'))
  assert.equal(stale.r === 'rejected' && stale.reason, 'stale_version')
  send(runtime, 'x', { kind: 'cancel', goalId: 'g', reason: '不需要了' })
  const late = runtime.command('kun', 'a2', answer('ask:1.0', 'retry', 1, 'g', 2))
  assert.equal(late.r === 'rejected' && late.reason, 'goal_cancelled')
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 0, 0])
  assert.equal(runtime.command('eve', 'x', answer('ask:1.0', 'retry')).r, 'rejected')
})

test('N10 when the user changes a decision, work on the old one is stopped and new work gets the new one', async t => {
  const where = dirs(t)
  const signals: AbortSignal[] = []
  const team = crew([endless(signals), write(where, 'header\n')], [verdict('pass')])
  const runtime = await start(t, where, team)
  await create(runtime)
  send(runtime, 'q', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '用哪种格式？', options: { csv: 'CSV', xlsx: 'Excel' },
    spec: { questionId: 'format', kind: 'tradeoff', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false,
      usesSnapshot: false, options: ['csv', 'xlsx'] },
  })
  send(runtime, 'a1', answer('format', 'csv'))
  runtime.wake()
  await until(() => signals.length === 1)
  assert.deepEqual(runtime.reconcile('kun', 'k', { runId: 1 }, confirmed), { outcome: 'still_running' })
  assert.deepEqual(team.author.works[0]!.decisions?.map(item => item.choice), ['CSV'])
  send(runtime, 'o', { kind: 'reopen', goalId: 'g', goalRevision: 1, target: { questionId: 'format', version: 1 } })
  assert.equal(signals[0]!.aborted, true, 'told at once')
  send(runtime, 'a2', answer('format', 'xlsx', 2))
  runtime.wake()
  await runtime.idle()
  assert.deepEqual(team.author.works.at(-1)!.decisions?.map(item => item.choice), ['Excel'])
  assert.deepEqual(calls(team), [2, 1, 1])
})

// ---------- The workspace is not what the work expects ----------

test('N11 changes left by a failed run hold the retry back; restoring the files lets it go on', async t => {
  const where = dirs(t)
  const team = crew([work => { writeFileSync(page(where.workspace), 'half\n'); return fails(work, AbortSignal.any([])) }, write(where, 'header\n')],
    [verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  await runtime.idle()
  send(runtime, 'a', answer('ask:1.0', 'retry'))
  await runtime.idle()
  assert.deepEqual([calls(team), await waits(runtime)], [[1, 0, 0], ['workspace_changed']])
  assert.deepEqual(table(where, 'SELECT count(*) FROM runs'), [[1]], 'waiting uses up nothing')
  const { changed: [change] } = await runtime.brief('g')
  assert.deepEqual([change?.differences, change?.origin.kind, change?.origin.by], [[{ path: 'src/export.ts', problem: 'modified' }], 'left', 'run:1'])
  assert.equal(change?.ways.length, 2)

  writeFileSync(page(where.workspace), 'old\n')
  runtime.wake()
  await runtime.idle()
  assert.deepEqual([calls(team), (await runtime.brief('g')).changed], [[2, 1, 1], []])
})

test('N11 keeping the changes means a new goal that starts from them', async t => {
  const where = dirs(t)
  const team = crew([work => { writeFileSync(page(where.workspace), 'half\n'); return fails(work, AbortSignal.any([])) }, write(where, 'header\n')],
    [verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  await runtime.idle()
  send(runtime, 'a', answer('ask:1.0', 'retry'))
  send(runtime, 'x', { kind: 'cancel', goalId: 'g', reason: '保留现在的内容，另建目标' })
  assert.deepEqual((await create(runtime, { goalId: 'h' }, 'create-h')).unfinished, [])
  await runtime.idle()
  assert.deepEqual(calls(team), [2, 1, 1])
  assert.equal(team.author.works[1]!.decisions, undefined, 'decisions stay with the old goal')
})

test('N11 the later of two goals waits for what the earlier one delivered, and is told so', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')], [verdict('pass')])
  const runtime = await start(t, where, team)
  assert.deepEqual((await create(runtime)).unfinished, [])
  const second = await create(runtime, { goalId: 'h' }, 'create-h')
  assert.equal(second.unfinished.length, 1)
  assert.equal((await runtime.submit(task())).unfinished.length, 2)
  runtime.cancel('t', '不用了')
  await runtime.drain()
  assert.deepEqual([calls(team), await waits(runtime, 'h')], [[1, 1, 1], ['workspace_changed']])
  const { changed: [change] } = await runtime.brief('h')
  assert.deepEqual([change?.origin.kind, change?.origin.by, change?.origin.of], ['delivered', 'run:1', 'g'])

  writeFileSync(page(where.workspace), 'by hand\n')
  assert.equal((await runtime.brief('h')).changed[0]?.origin.kind, 'unknown')
})

test('N12 content that was a candidate before cannot come back, also after a restart', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header A\n'), write(where, 'header B\n'), write(where, 'header A\n')], [verdict('revise'), verdict('revise')])
  let runtime = await start(t, where, team)
  await create(runtime)
  for (let i = 0; i < 6; i++) await runtime.step()
  assert.deepEqual(calls(team), [2, 2, 2])
  await runtime.close()
  runtime = await start(t, where, team)
  assert.deepEqual(await statuses(runtime), ['run_failed'])
  assert.deepEqual(calls(team), [3, 2, 2])
  assert.deepEqual(await askIds(runtime), ['ask:7.0'])
})

test('N13 after a dispute the user may have the same version reviewed again', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')], [verdict('dispute'), verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime, { limits: { ...goal().limits, runs: 3 } })
  await runtime.idle()
  send(runtime, 'a', answer('ask:3.0', 'review_again'))
  await runtime.idle()
  assert.deepEqual([calls(team), await waits(runtime)], [[1, 1, 1], ['limit_reached']], 'it counts like any other run')
  send(runtime, 'l', { kind: 'limits', goalId: 'g', goalRevision: 1, limits: goal().limits })
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 2, 1])
  const [one, two] = team.reviewer.works
  assert.equal(one?.role === 'reviewer' && one.artifact.snapshot, two?.role === 'reviewer' && two.artifact.snapshot)
})

test('N13 nobody reviews their own version, whatever the seat is called', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')])
  const runtime = await start(t, where, team, { principals: { author: 'model:a', reviewer: 'model:a', probe: 'tool:p' } })
  await create(runtime)
  await runtime.drain()
  assert.deepEqual([calls(team), await waits(runtime)], [[1, 0, 1], ['not_independent']])
})

// ---------- Waking and taking turns ----------

test('N14 many events start one round, and nothing runs while there is nothing to do', async t => {
  const where = dirs(t)
  let inside = 0
  const team = crew([async work => { assert.equal(++inside, 1); await new Promise(r => setTimeout(r, 20)); inside--; return write(where, 'header\n')(work, AbortSignal.any([])) }],
    [verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  for (let i = 0; i < 10; i++) send(runtime, 'l' + i, { kind: 'limits', goalId: 'g', goalRevision: 1, limits: { ...goal().limits, reopen: i } })
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 1, 1])
  runtime.wake()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual([calls(team), (await runtime.step()).status], [[1, 1, 1], 'idle'])
})

test('N14 a goal whose policy version is gone finishes what is registered and gets nothing new', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')], [verdict('pass')])
  let runtime = await start(t, where, team)
  await create(runtime)
  await runtime.close()
  const policy = createPolicy({ author: 'author', reviewer: 'reviewer', checkers: [team.probe] })
  runtime = await start(t, where, team, { policies: { p2: policy }, policyVersion: 'p2', auto: true })
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 0, 0])
  await runtime.close()
  await assert.rejects(start(t, where, team, { policyVersion: 'p9' }), /No policy for version p9/)
})

test('a policy that fails keeps no run from ending and refuses no recovery, but says so', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')])
  const good = createPolicy({ author: 'author', reviewer: 'reviewer', checkers: [team.probe] })
  let broken = false
  const policy = { ask: good.ask, next: (view: Parameters<typeof good.next>[0]) => { if (broken) throw new Error('policy bug'); return good.next(view) } }
  const runtime = await start(t, where, team, { policies: { p1: policy } })
  await create(runtime)
  broken = true
  assert.equal((await runtime.step()).status, 'run_reported')
  assert.match((await runtime.brief()).failure ?? '', /policy bug/)
  assert.throws(() => runtime.command('kun', 'l', { kind: 'limits', goalId: 'g', goalRevision: 1, limits: goal().limits }), /policy bug/)
  broken = false
  send(runtime, 'l', { kind: 'limits', goalId: 'g', goalRevision: 1, limits: goal().limits })
  assert.equal((await runtime.step()).status, 'run_reported')
  assert.equal(team.probe.claims.length, 1)
})

test('N18 tickets and goals take turns, and a restart begins with a ticket', async t => {
  const where = dirs(t)
  const team = crew([blocked(), blocked(), blocked(), blocked(), blocked()])
  let runtime = await start(t, where, team)
  await create(runtime)
  await runtime.step() // The goal asks and waits; its facts can still be checked.
  for (const id of ['f1', 'f2', 'f3']) {
    send(runtime, id, {
      kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '页面存在吗？', options: {},
      spec: { questionId: id, kind: 'fact', impact: 'none', scope: 'goal', dependsOn: [], expectedChecks: ['exists'], usesStatement: false, usesSnapshot: false },
    })
  }
  for (const id of ['t', 'u', 'v', 'w']) await runtime.submit(task(id))
  const sides = async (count: number) => {
    const seen = []
    for (let i = 0; i < count; i++) { const step = await runtime.step(); seen.push('runId' in step ? 'goal' : step.status === 'idle' ? 'idle' : 'ticket') }
    return seen
  }
  const seen = await sides(3)
  assert.ok(seen[0] !== seen[1] && seen[1] !== seen[2], seen.join())
  await runtime.close()
  runtime = await start(t, where, team)
  assert.deepEqual(await sides(2), ['ticket', 'goal'])
})

// ---------- Creating ----------

test('N16 creating a goal again gives the first result, although the workspace has changed', async t => {
  const where = dirs(t)
  const team = crew([fails, write(where, 'header\n')], [verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  const limits = { ...goal().limits, runs: 1 }
  const first = await create(runtime, { limits })
  await runtime.idle()
  writeFileSync(page(where.workspace), 'by hand\n')
  const again = await runtime.createGoal('kun', 'create', goal({ limits }))
  assert.deepEqual(again, { ...first, r: 'duplicate' })
  const other = await runtime.createGoal('kun', 'create', goal({ limits, statement: '别的' }))
  assert.equal(other.r === 'rejected' && other.reason, 'conflicting_duplicate')
  writeFileSync(page(where.workspace), 'old\n')

  send(runtime, 'a', answer('ask:1.0', 'retry'))
  await runtime.idle()
  assert.deepEqual([calls(team), await waits(runtime)], [[1, 0, 0], ['limit_reached']])
  send(runtime, 'l', { kind: 'limits', goalId: 'g', goalRevision: 1, limits: goal().limits })
  await runtime.idle()
  assert.deepEqual(calls(team), [2, 1, 1])
})

test('N17 checks and reviews are bound again after a revision or a new measurement; names never collide', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')], [verdict('pass'), verdict('pass'), verdict('pass')])
  const runtime = await start(t, where, team, { auto: true })
  const goalId = 'a/b%2F:c'
  await create(runtime, { goalId, criteria: [criterion('header', { criterionId: 'x/y' })] })
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 1, 1])
  send(runtime, 'm', { kind: 'measurement', goalId, goalRevision: 1, measurement: { on: 'other' } })
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 2, 2], 'measured and reviewed again, not written again')
  const criteria = [criterion('header', { criterionId: 'x/y' })]
  send(runtime, 'r', { kind: 'revise', goalId, goalRevision: 1, statement: '修复导出，并说明原因', criteria })
  await runtime.idle()
  assert.deepEqual(calls(team), [1, 3, 3])
  assert.equal(team.reviewer.works[2]?.goal, '修复导出，并说明原因')
  assert.deepEqual(table(where, 'SELECT id FROM branches'), [['a%2Fb%252F%3Ac/q-acc-x%2Fy']])
})

test('N17 without room for every criterion a goal is refused; a branch that finds no room later is named', async t => {
  const where = dirs(t)
  const runtime = await start(t, where, crew())
  const limits = { ...goal().limits, branches: 1 }
  const refused = await runtime.createGoal('kun', 'c', goal({ limits, criteria: [criterion(), criterion('rows')] }))
  assert.equal(refused.r === 'rejected' && refused.reason, 'branch_limit')
  await create(runtime, { limits })
  const outcome = send(runtime, 'f', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '存在吗？', options: {},
    spec: { questionId: 'f', kind: 'fact', impact: 'none', scope: 'goal', dependsOn: [], expectedChecks: ['exists'], usesStatement: false, usesSnapshot: false },
  })
  assert.deepEqual(outcome.refused.map(item => item.reason), ['branch_limit'])
  assert.throws(() => runtime.command('kun', 'z', { ...goal(), kind: 'create', baseline: 'x' } as never), /createGoal/)
})

test('N21 a second submission under the same number does not touch the baseline of the first', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')])
  const runtime = await start(t, where, team)
  await runtime.submit(task())
  writeFileSync(page(where.workspace), 'changed in between\n')
  await assert.rejects(runtime.submit(task()), /UNIQUE/)
  writeFileSync(page(where.workspace), 'old\n')
  assert.equal((await runtime.step()).status, 'accepted')

  // Two goals under one number at once: one of them exists, with its own baseline.
  const both = await Promise.all([runtime.createGoal('kun', 'c', goal()), runtime.createGoal('kun', 'c', goal())])
  assert.deepEqual(both.map(item => item.r).sort(), ['accepted', 'duplicate'])
})

test('N21 a ticket of an older program still starts from the baseline in its file', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'v1\n')])
  let runtime = await start(t, where, team)
  await runtime.submit(task())
  const [[baseline]] = table(where, 'SELECT baseline FROM tickets') as [[string]]
  await runtime.close()
  const db = new DatabaseSync(join(where.stateDir, 'bridge.db'))
  db.exec('UPDATE tickets SET baseline = NULL')
  db.close()
  const { createHash } = await import('node:crypto')
  mkdirSync(join(where.stateDir, 'baselines'), { recursive: true })
  const file = join(where.stateDir, 'baselines', createHash('sha256').update('t').digest('hex') + '.json')
  writeFileSync(file, JSON.stringify({ task: 't', snapshot: baseline }))
  runtime = await start(t, where, team)
  assert.equal((await runtime.step()).status, 'accepted')
})

test('M8 a stored manifest whose content was altered is not used', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header\n')])
  const runtime = await start(t, where, team)
  await create(runtime)
  const [[baseline]] = table(where, `SELECT id FROM snapshots`) as [[string]]
  const path = runtime.manifestPath(baseline)
  const body = JSON.parse(readFileSync(path, 'utf8')) as { files: { sha256: string }[] }
  writeFileSync(page(where.workspace), 'by hand\n')
  // The files now match the altered manifest, but its number says otherwise.
  const { createHash } = await import('node:crypto')
  Object.assign(body.files[0]!, { sha256: createHash('sha256').update('by hand\n').digest('hex'), size: 8 })
  writeFileSync(path, JSON.stringify(body))
  assert.deepEqual([(await runtime.step()).status, calls(team), await waits(runtime)], ['idle', [0, 0, 0], ['workspace_changed']])
  assert.deepEqual((await runtime.brief('g')).changed[0]?.differences, [{ path: '', problem: 'manifest' }])
})

test('M8 an earlier candidate whose manifest was altered cannot hide that content comes back', async t => {
  const where = dirs(t)
  const team = crew([write(where, 'header A\n'), write(where, 'header B\n'), write(where, 'header A\n')], [verdict('revise'), verdict('revise')])
  const runtime = await start(t, where, team)
  await create(runtime)
  await runtime.step()
  const [[report]] = table(where, 'SELECT report FROM runs WHERE id = 1') as [[string]]
  const path = runtime.manifestPath((JSON.parse(report) as { snapshot: { id: string } }).snapshot.id)
  for (let i = 0; i < 5; i++) await runtime.step()
  const body = JSON.parse(readFileSync(path, 'utf8')) as { files: { sha256: string }[] }
  Object.assign(body.files[0]!, { sha256: '0'.repeat(64) })
  writeFileSync(path, JSON.stringify(body))
  assert.equal((await runtime.step()).status, 'run_failed')
  assert.deepEqual(calls(team), [3, 2, 2])
})

test('a review or a version without evidence does not count', async t => {
  for (const evidence of [[], ['  ']]) {
    const where = dirs(t)
    const none = { ...submitted, artifact: { ...submitted.artifact, evidence } }
    const team = crew([work => { write(where, 'header\n')(work, AbortSignal.any([])); return none }])
    const runtime = await start(t, where, team)
    await create(runtime)
    assert.deepEqual(await statuses(runtime), ['run_failed'])
    assert.deepEqual(await askIds(runtime), ['ask:1.0'])

    const other = dirs(t)
    const pair = crew([write(other, 'header\n')], [work => ({ ...verdict('pass')(work, AbortSignal.any([])) as object, evidence })])
    const second = await start(t, other, pair)
    await create(second)
    assert.deepEqual(await statuses(second), ['run_reported', 'run_reported', 'run_failed'])
  }
})

test('T8 for goals too: what an executor hands in counts only for the very version it was given', async t => {
  const pass = (work: Parameters<Turn>[0]) => verdict('pass')(work, AbortSignal.any([])) as object
  const cases: readonly (readonly [string, (where: Where) => Crew])[] = [
    ['submitted without changes', () => crew([() => submitted])],
    ['evidence not in snapshot', where => crew([work => {
      write(where, 'header\n')(work, AbortSignal.any([]))
      return { ...submitted, artifact: { ...submitted.artifact, evidence: ['src/other.ts'] } }
    }])],
    ['evidence not in snapshot', where => crew([write(where, 'header\n')], [verdict('pass', 'src/other.ts#L1')])],
    ['review of another snapshot', where => crew([write(where, 'header\n')], [work => ({ ...pass(work), snapshot: 'sha256:' + '0'.repeat(64) })])],
    ['snapshot changed during review', where => crew([write(where, 'header\n')], [work => { writeFileSync(page(where.workspace), 'header, patched\n'); return pass(work) }])],
    ['snapshot changed during the check', where => {
      const team = crew([write(where, 'header\n')])
      const run: Probe['run'] = async claim => { writeFileSync(page(where.workspace), 'header, patched\n'); return recordOf(claim, [['header', true]]) }
      return { ...team, probe: { ...team.probe, run } }
    }],
  ]
  for (const [reason, build] of cases) {
    const where = dirs(t)
    const runtime = await start(t, where, build(where))
    await create(runtime)
    const last = (await runtime.drain()).at(-1)
    assert.equal(last?.status === 'run_failed' && last.reason, reason)
  }
})

// ---------- Runs whose end is not known ----------

test('W5 a run that cannot confirm its end is neither failed nor repeated, and holds the workspace', async t => {
  for (const kind of ['goal', 'ticket'] as const) {
    const where = dirs(t)
    const team = crew([() => { throw new Unconfirmed() }, write(where, 'header\n')])
    let runtime = await start(t, where, team)
    if (kind === 'goal') await create(runtime)
    else await runtime.submit(task())
    assert.equal((await runtime.step()).status, kind === 'goal' ? 'run_lost' : 'escalated')
    if (kind === 'goal') await runtime.submit(task('u'))
    else await create(runtime)
    assert.equal((await runtime.step()).status, 'idle')
    await runtime.close()

    runtime = await start(t, where, team)
    assert.equal((await runtime.step()).status, 'idle', 'also after a restart')
    const { unconfirmed: [open] } = await runtime.brief()
    const target = kind === 'goal' ? { runId: 1 } : { assignmentId: 't/1' }
    assert.deepEqual([open?.id, open?.executor, open?.of], kind === 'goal' ? ['run:1', 'author', 'g'] : ['t/1', 'author', 't'])
    for (const key of ['process', 'ownership', 'effects'] as const) {
      assert.deepEqual(runtime.reconcile('kun', 'k', target, { ...confirmed, [key]: ' ' }), { outcome: 'basis_required' })
    }
    assert.deepEqual(runtime.reconcile('eve', 'k', target, confirmed), { outcome: 'unknown_user' })
    assert.equal(runtime.reconcile('kun', 'k', target, confirmed).outcome, 'accepted')
    assert.equal(runtime.reconcile('kun', 'k', target, confirmed).outcome, 'duplicate')
    if (kind === 'goal') assert.deepEqual(await askIds(runtime), ['ask:1.0'], 'asked only now')
    else assert.equal(runtime.read('t')!.ticket.state, 'needs_human', 'confirming the end permits nothing')
    const step = await runtime.step()
    assert.equal('assignmentId' in step ? step.assignmentId : 'runId' in step && step.goalId, kind === 'goal' ? 'u/1' : 'g')
  }
})

test('W5 a cancelled run that is still going cannot be declared over while the engine watches it', async t => {
  const where = dirs(t)
  let finish!: (value: unknown) => void
  const team = crew([() => new Promise(resolve => { finish = resolve })])
  const runtime = await start(t, where, team)
  const { ticket } = await runtime.submit(task())
  await create(runtime)
  const running = runtime.step()
  await until(() => team.author.works.length === 1)
  runtime.cancel('t', '不用了')
  assert.deepEqual(runtime.reconcile('kun', 'k', { assignmentId: 't/1' }, confirmed), { outcome: 'still_running' })
  assert.deepEqual(await waits(runtime), ['unresolved_run'])
  assert.equal(ticket.state, 'authoring')
  finish(submitted)
  assert.equal((await running).status, 'revoked')
  assert.deepEqual(await waits(runtime), ['ready'])
})

test('closing while a goal works leaves the run for the next start, which waits for the user', async t => {
  const where = dirs(t)
  const team = crew([endless()])
  let runtime = await start(t, where, team, { auto: true })
  await create(runtime)
  await until(() => team.author.works.length === 1)
  await runtime.close()
  runtime = await start(t, where, team, { auto: true })
  await runtime.idle()
  assert.deepEqual([calls(team), await askIds(runtime)], [[1, 0, 0], []])
  assert.equal(runtime.reconcile('kun', 'k', { runId: 1 }, confirmed).outcome, 'accepted')
  assert.deepEqual(await askIds(runtime), ['ask:1.0'])
  assert.deepEqual(runtime.reconcile('kun', 'k2', { runId: 7 }, confirmed), { outcome: 'unknown_run' })
})

// The calls of a run nobody watched are the user's to state. Case names follow the joint checks in docs/plan.md.
const LOST = ['goal', 'ticket'] as const
const targetOf = (kind: typeof LOST[number]) => kind === 'goal' ? { runId: 1 } : { assignmentId: 't/1' }
async function lose(t: test.TestContext, kind: typeof LOST[number], limits = goal().limits) {
  const where = dirs(t)
  const team = crew([() => { throw new Unconfirmed() }, write(where, 'header\n')])
  const runtime = await start(t, where, team)
  if (kind === 'goal') await create(runtime, { limits })
  else await runtime.submit(task())
  await runtime.step()
  return { where, team, runtime }
}
const records = (where: Where) => ['tickets', 'assignments', 'rulings', 'conflicts', 'goals', 'runs', 'intents', 'decisions', 'events', 'quarantine']
  .map(name => table(where, 'SELECT * FROM ' + name))
// What was kept about the confirmation.
const kept = (where: Where, kind: typeof LOST[number]) => kind === 'goal'
  ? table(where, `SELECT body FROM decisions WHERE kind = 'reconcile'`).map(([body]) => (JSON.parse(String(body)) as { basis: string }).basis.split('\n').at(-1))
  : table(where, `SELECT body FROM rulings WHERE kind = 'reconcile'`).map(([body]) => (JSON.parse(String(body)) as { basis: { calls: unknown } }).basis.calls)

test('a confirmation without a usable number of calls is refused and changes nothing', async t => {
  for (const kind of LOST) {
    const { where, runtime } = await lose(t, kind)
    const before = records(where)
    for (const calls of [...badCalls, 'absent']) {
      const given = calls === 'absent' ? basis : { ...basis, calls }
      assert.deepEqual(runtime.reconcile('kun', 'k', targetOf(kind), given as typeof confirmed), { outcome: 'basis_required' }, `${kind} ${String(calls)}`)
    }
    assert.deepEqual(records(where), before)
    assert.equal((await runtime.brief()).unconfirmed.length, 1, 'the workspace is still held')
  }
})

test('the stated calls are kept as stated, once, also after a restart', async t => {
  const cases = [[3, '调用次数：3'], [0, '调用次数：0'], ['unknown', '调用次数：无法确定']] as const
  for (const kind of LOST) {
    for (const [calls, text] of cases) {
      const { where, team, runtime } = await lose(t, kind)
      const given = { ...basis, calls }
      assert.equal(runtime.reconcile('kun', 'k', targetOf(kind), given).outcome, 'accepted')
      const expected = [kind === 'goal' ? text : calls]
      assert.deepEqual(kept(where, kind), expected)
      await runtime.close()

      const again = await start(t, where, team)
      assert.equal(again.reconcile('kun', 'k', targetOf(kind), given).outcome, 'duplicate')
      const other = calls === 'unknown' ? 0 : 'unknown'
      assert.equal(again.reconcile('kun', 'k', targetOf(kind), { ...basis, calls: other }).outcome,
        kind === 'goal' ? 'conflicting_duplicate' : 'conflict', 'unknown is not zero')
      assert.deepEqual(kept(where, kind), expected)
      assert.equal(calls === 3 && kind === 'goal' ? table(where, 'SELECT reason FROM runs')[0]?.[0] : undefined,
        calls === 3 && kind === 'goal' ? `进程：${basis.process}\n改动归属：${basis.ownership}\n外部操作：${basis.effects}\n调用次数：3` : undefined)
    }
  }
})

test('whatever calls are stated, a lost run has used exactly one of the runs of its goal', async t => {
  for (const calls of [0, 1, 7, 'unknown'] as const) {
    for (const runs of [1, 2]) {
      const { team, runtime } = await lose(t, 'goal', { ...goal().limits, runs })
      assert.equal(runtime.reconcile('kun', 'k', { runId: 1 }, { ...basis, calls }).outcome, 'accepted')
      assert.equal(runtime.reconcile('kun', 'k', { runId: 1 }, { ...basis, calls }).outcome, 'duplicate')
      assert.equal((await runtime.step()).status, 'idle', 'a confirmation permits no new run')
      send(runtime, 'a', answer('ask:1.0', 'retry'))
      await runtime.drain()
      assert.deepEqual([team.author.works.length, await waits(runtime)], [runs, ['limit_reached']], `${calls} of ${runs}`)
    }
  }
})

test('whatever calls are stated, a ticket goes on only by a ruling and keeps its revisions', async t => {
  for (const calls of [0, 7, 'unknown'] as const) {
    const { team, runtime } = await lose(t, 'ticket')
    assert.equal(runtime.reconcile('kun', 'k', { assignmentId: 't/1' }, { ...basis, calls }).outcome, 'accepted')
    assert.equal((await runtime.step()).status, 'idle')
    const { version, ticket } = runtime.read('t')!
    assert.deepEqual([ticket.state, ticket.revisions, ticket.task.maxRevisions], ['needs_human', 0, 2])
    assert.equal(runtime.resume('kun', 'r', { taskId: 't', version, ruling: { act: 'retry' } }).outcome, 'accepted')
    await runtime.step()
    assert.deepEqual([team.author.works.length, runtime.read('t')!.ticket.revisions], [2, 0])
  }
})

// ---------- Engines that are killed ----------

const PROCESS = join(import.meta.dirname, 'fixtures', 'engine-process.ts')
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
function kill(t: test.TestContext, where: Where, role: string, name = 'A') {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', PROCESS, role, where.base, name], { encoding: 'utf8' })
  assert.equal(result.signal, 'SIGKILL', result.stdout + result.stderr)
  const pid = Number(/CHILD (\d+)/.exec(result.stdout)?.[1] ?? 0)
  const stop = async () => {
    if (!pid) return
    try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    for (let i = 0; i < 400 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 5))
  }
  t.after(stop)
  return { pid, stop }
}
const elsewhere = (where: Where, name = 'B'): Where => ({ ...where, stateDir: join(where.base, name) })

test('N19 killed between the commit and the signal: the run still counts as running until confirmed', async t => {
  const where = dirs(t)
  const { pid, stop } = kill(t, where, 'cancel')
  assert.ok(alive(pid))
  const team = crew([write(where, 'header\n')])
  const runtime = await start(t, where, team, { auto: true })
  assert.deepEqual(table(where, 'SELECT status, ended_at FROM runs'), [['void', null]])
  await create(runtime, { goalId: 'h' })
  await runtime.idle()
  assert.deepEqual([calls(team), await waits(runtime, 'h')], [[0, 0, 0], ['unresolved_run']])
  await stop()
  rmSync(join(where.workspace, 'out.txt'))
  send(runtime, 'x', { kind: 'cancel', goalId: 'h', reason: '基线里有旧进程的内容' })
  assert.equal(runtime.reconcile('kun', 'k', { runId: 1 }, confirmed).outcome, 'accepted')
  await create(runtime, { goalId: 'i' }, 'create-i')
  await runtime.idle()
  assert.equal(team.author.works.length, 1)
})

for (const when of ['before', 'after'] as const) {
  test(`N1 killed right ${when} the commit of an answer`, async t => {
    const where = dirs(t)
    kill(t, where, 'answer-' + when)
    const team = crew([write(where, 'header\n')], [verdict('pass')])
    const runtime = await start(t, where, team, { auto: true })
    await runtime.idle()
    if (when === 'before') assert.deepEqual([calls(team), await askIds(runtime)], [[0, 0, 0], ['ask:1.0']])
    const again = runtime.command('kun', 'a1', answer('ask:1.0', 'retry'))
    assert.equal(again.r, when === 'before' ? 'accepted' : 'duplicate')
    await runtime.idle()
    assert.deepEqual(calls(team), [1, 1, 1])
  })

  test(`N1 killed right ${when} the commit of a report`, async t => {
    const where = dirs(t)
    kill(t, where, 'report-' + when)
    const team = crew([], [verdict('pass')])
    const runtime = await start(t, where, team, { auto: true })
    await runtime.idle()
    assert.deepEqual(calls(team), when === 'after' ? [0, 1, 1] : [0, 0, 0])
    assert.deepEqual(table(where, 'SELECT status FROM runs WHERE id = 1'), [[when === 'after' ? 'reported' : 'unknown']])
  })
}

test('N21 killed before the commit of a new goal: one unused manifest, and it can be created again', async t => {
  const where = dirs(t)
  kill(t, where, 'create-before')
  assert.equal(readdirSync(join(where.stateDir, 'manifests')).length, 1)
  writeFileSync(page(where.workspace), 'changed\n')
  const runtime = await start(t, where, crew())
  const created = await runtime.createGoal('kun', 'c1', goal())
  assert.equal(created.r, 'accepted')
  assert.deepEqual([(await waits(runtime))[0], readdirSync(join(where.stateDir, 'manifests')).length], ['ready', 2])
})

// C4 of the code review.
test('N21 killed while writing a manifest: the same goal can be created again from the same files', async t => {
  const where = dirs(t)
  kill(t, where, 'save-torn')
  const runtime = await start(t, where, crew([write(where, 'header\n')], [verdict('pass')]))
  assert.equal((await runtime.createGoal('kun', 'c1', goal())).r, 'accepted')
  assert.deepEqual(await statuses(runtime), ['run_reported', 'run_reported', 'run_reported'])
  const files = readdirSync(join(where.stateDir, 'manifests'))
  assert.deepEqual([files.length, files.every(name => name.endsWith('.json'))], [2, true], 'nothing half-written is left')
})

test('W6 while a writer may be left, no other state directory gets the workspace', async t => {
  const where = dirs(t)
  const other = elsewhere(where)
  const { pid, stop } = kill(t, where, 'ticket')
  await assert.rejects(start(t, other, crew()), /still belongs to the state directory .*A \(/)
  const size = () => statSync(join(where.workspace, 'out.txt')).size
  const before = size()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.ok(alive(pid) && size() > before, 'it really goes on writing')

  let runtime = await start(t, where, crew())
  assert.deepEqual((await runtime.brief()).unconfirmed.map(item => item.id), ['t/1'])
  assert.equal((await runtime.step()).status, 'idle')
  await runtime.close()
  await assert.rejects(start(t, other, crew()), /still belongs/, 'closed, but not confirmed')

  await stop()
  runtime = await start(t, where, crew())
  assert.equal(runtime.reconcile('kun', 'k', { assignmentId: 't/1' }, confirmed).outcome, 'accepted')
  await runtime.close()
  await (await start(t, other, crew())).close()
  await (await start(t, where, crew())).close()
})

test('W7 W8 a lost state directory needs a full confirmation; a moved one goes on; a copy does not', async t => {
  const where = dirs(t)
  const other = elsewhere(where)
  await kill(t, where, 'ticket').stop()
  const from = await start(t, other, crew()).then(() => '', (error: Error) => /\(([0-9a-f-]{36})\)/.exec(error.message)?.[1] ?? '')
  assert.ok(from)
  const take = { takeOver: { from, by: 'kun', basis } }
  await assert.rejects(start(t, other, crew(), {}, take), /still exists/)
  rmSync(other.stateDir, { recursive: true, force: true })
  cpSync(where.stateDir, other.stateDir, { recursive: true })
  await assert.rejects(start(t, other, crew()), /still belongs/)
  rmSync(other.stateDir, { recursive: true })
  renameSync(where.stateDir, other.stateDir)
  const moved = await start(t, other, crew())
  assert.deepEqual((await moved.brief()).unconfirmed.map(item => item.id), ['t/1'])
  await moved.close()

  rmSync(other.stateDir, { recursive: true })
  await assert.rejects(start(t, where, crew()), /still belongs/)
  await assert.rejects(start(t, where, crew(), {}, { takeOver: { ...take.takeOver, basis: { ...basis, effects: '' } } }), /needs a user and a basis/)
  const taken = await start(t, where, crew(), {}, take)
  assert.deepEqual([(await taken.brief()).goals, taken.read('t')], [[], undefined], 'only the workspace is handed over')
})

test('W9 a start that fails leaves no owner; an idle engine that was killed does', async t => {
  const where = dirs(t)
  mkdirSync(where.stateDir)
  writeFileSync(join(where.stateDir, 'bridge.db'), 'not a database, but long enough to be read as one, or so it seems to be here')
  await assert.rejects(start(t, where, crew()))
  const other = elsewhere(where)
  await (await start(t, other, crew())).close()
  kill(t, where, 'idle', 'B')
  await assert.rejects(start(t, elsewhere(where, 'C'), crew()), /still belongs/)
  await (await start(t, other, crew())).close()
  await (await start(t, elsewhere(where, 'C'), crew())).close()
})

// ---------- Tickets go on ----------

test('T5 T8 a stopped ticket goes on as the user decides, with every earlier guarantee', async t => {
  const where = dirs(t)
  const team = crew([
    write(where, 'v1\n'), write(where, 'v1\n'), write(where, 'v2\n'), write(where, 'v3\n'),
  ], [verdict('dispute', 'src/export.ts#L1 有异议'), work => { writeFileSync(page(where.workspace), 'tampered\n'); return verdict('pass')(work, AbortSignal.any([])) },
    verdict('pass')])
  let runtime = await start(t, where, team, { auto: true })
  await runtime.submit(task())
  await runtime.idle()
  const seen = () => { const { ticket, version } = runtime.read('t')!; return { state: ticket.state, version, reason: 'reason' in ticket ? ticket.reason : '' } }
  const resume = (id: string, ruling: Parameters<Runtime['resume']>[2]['ruling'], version = seen().version) =>
    runtime.resume('kun', id, { taskId: 't', version, ruling }).outcome
  assert.equal(seen().state, 'needs_human')
  assert.equal(runtime.resume('eve', 'r0', { taskId: 't', version: seen().version, ruling: { act: 'rework' } }).outcome, 'unknown_user')
  assert.equal(resume('r0', { act: 'retry' }), 'not_allowed')
  assert.equal(resume('r0', { act: 'rework' }, 1), 'stale_version')

  // The author sees the objection. Sending the refused content again stops the ticket (R01-01).
  const at = seen().version
  assert.equal(resume('r1', { act: 'rework', note: '改表头' }), 'accepted')
  await runtime.idle()
  const second = team.author.works[1]!
  assert.deepEqual(second.role === 'author' && [second.feedback, second.rulings], [['src/export.ts#L1 有异议'], [{ from: 'user', act: 'rework', note: '改表头' }]])
  assert.equal(seen().state, 'needs_human')
  await runtime.close()
  runtime = await start(t, where, team, { auto: true })
  assert.equal(resume('r1', { act: 'rework', note: '改表头' }, at), 'duplicate')
  assert.equal(resume('r1', { act: 'rework', note: '别的' }, at), 'conflict')
  await runtime.idle()
  assert.equal(team.author.works.length, 2, 'a repeated ruling starts nothing')

  // A reviewer that writes cannot pass, also after resuming.
  assert.equal(resume('r2', { act: 'retry' }), 'accepted')
  await runtime.idle()
  assert.match(seen().reason, /snapshot changed during review/)
  // Changes from outside are not credited to anybody.
  assert.equal(resume('r3', { act: 'retry' }), 'accepted')
  await runtime.idle()
  assert.match(seen().reason, /snapshot changed before review/)
  const { changed: [change] } = await runtime.brief()
  assert.deepEqual([change?.waiting, change?.origin.kind], [['t'], 'unknown'])
  writeFileSync(page(where.workspace), 'v2\n')
  assert.equal(resume('r4', { act: 'retry' }), 'accepted')
  await runtime.idle()
  assert.deepEqual([seen().state, calls(team)], ['ready', [3, 3, 0]])
  assert.equal((await runtime.verifyReady('t')).ok, true)
})

test('a ticket and the goal work tied to it change in one transaction', async t => {
  const where = dirs(t)
  const runtime = await start(t, where, crew([fails]))
  await runtime.submit(task())
  await create(runtime)
  const db = new DatabaseSync(join(where.stateDir, 'bridge.db'))
  t.after(() => { db.close() })
  // The first policy ties no work to tickets, so the test does.
  db.exec(`CREATE TRIGGER no_settle BEFORE INSERT ON events WHEN NEW.kind = 'settle' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
  const before = runtime.read('t')
  assert.ok(before)
  const trigger = db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'intents'`).all().map(row => String(row['sql']))
  for (const row of db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'intents'`).all()) db.exec(`DROP TRIGGER "${String(row['name'])}"`)
  db.exec(`UPDATE intents SET ticket_id = 't'`)
  for (const sql of trigger) db.exec(sql)
  assert.throws(() => runtime.cancel('t', '不用了'), /injected failure/)
  assert.deepEqual(runtime.read('t'), before)
  db.exec('DROP TRIGGER no_settle')
  runtime.cancel('t', '不用了')
  assert.deepEqual(table(where, 'SELECT status FROM intents WHERE ticket_id IS NOT NULL').map(([status]) => status)[0], 'stale')
})

test('T6 a conflicting report is refused and leaves exactly one record', async t => {
  const where = dirs(t)
  const side = () => new Store(join(where.stateDir, 'bridge.db'))
  const team = crew([work => {
    // Somebody else reports for the same assignment while the author works.
    const store = side()
    try { store.report({ assignmentId: 't/1', executor: 'author', result: { kind: 'blocked', reason: '别人先回报' } }) } finally { store.close() }
    return write(where, 'v1\n')(work, AbortSignal.any([]))
  }])
  const runtime = await start(t, where, team)
  await runtime.submit(task())
  await runtime.step()
  assert.deepEqual(table(where, 'SELECT assignment_id FROM conflicts'), [['t/1']])
  const { ticket } = runtime.read('t')!
  assert.equal(ticket.state === 'needs_human' && ticket.reason, '别人先回报')
})

test('recovering tickets and goals is one transaction', async t => {
  const where = dirs(t)
  await kill(t, where, 'ticket').stop()
  const { prepare } = DatabaseSync.prototype
  let escalated = false
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    if (escalated && /\bruns\b/.test(sql)) throw new Error('injected failure')
    if (/UPDATE tickets/.test(sql)) escalated = true
    return prepare.call(this, sql)
  }
  try {
    await assert.rejects(start(t, where, crew()), /injected failure/)
  } finally {
    DatabaseSync.prototype.prepare = prepare
  }
  assert.deepEqual(table(where, 'SELECT a.status, t.state, t.version FROM assignments a JOIN tickets t ON t.id = a.task_id'), [['claimed', 'authoring', 1]])
  const runtime = await start(t, where, crew())
  assert.deepEqual([runtime.recovered.map(item => item.id), runtime.read('t')!.ticket.state], [['t/1'], 'needs_human'])
})

test('an engine without goals still refuses to touch what a goal may be writing', async t => {
  const where = dirs(t)
  await kill(t, where, 'cancel').stop()
  const runtime = await Runtime.start({ stateDir: where.stateDir, workspace: where.workspace, allow: ['.'], executors: [mock('author'), mock('reviewer')] })
  t.after(() => runtime.close())
  await runtime.submit(task())
  assert.equal((await runtime.step()).status, 'idle')
  assert.deepEqual((await runtime.brief()).unconfirmed.map(item => item.id), ['run:1'])
  assert.throws(() => runtime.command('kun', 'x', answer('q', 'a')), /without a project/)
})
