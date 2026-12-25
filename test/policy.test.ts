import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ended, View } from '../src/ledger.ts'
import { createPolicy, type Policy } from '../src/policy.ts'
import { Runtime } from '../src/runtime.ts'
import { answer, criterion, goal, mock, page, probe, project, type Turn } from './fixtures/project.ts'

const seats = { author: 'author', reviewer: 'reviewer', checkers: [{ id: 'probe', checks: ['header', 'exists'] }] }

test('every reason to stop asks something that can be answered with stop, and an option of an executor never means retry', () => {
  const { ask } = createPolicy(seats)
  const ended = (stop?: unknown, verdict?: string) => ({ run: { id: 1, stop }, intent: {}, verdict, policyVersion: 'p1' }) as unknown as Ended
  for (const cause of ['error', 'invalid', 'quota', 'permission', 'tradeoff']) {
    const [only, ...rest] = ask(ended({ cause }))
    assert.deepEqual([Object.keys(only!.options), rest], [['retry', 'stop'], []], cause)
  }
  assert.deepEqual(Object.keys(ask(ended())[0]!.options), ['retry', 'stop'])
  assert.deepEqual(Object.keys(ask(ended(undefined, 'dispute'))[0]!.options).sort(), ['review_again', 'revise', 'stop'])
  const [asked] = ask(ended({ cause: 'tradeoff', asks: [{ text: '?', options: [{ id: 'retry', text: 'a' }, { id: 'stop', text: 'b' }] }] }))
  assert.deepEqual(asked!.options, { 'x:retry': 'a', 'x:stop': 'b', stop: '都不选，停止' })
})

// Runs the policy in an engine and keeps every view it was given.
async function engine(t: test.TestContext, author: Turn[], reviewer: Turn[] = []) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b12-'))
  const workspace = join(base, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(page(workspace), 'old\n')
  const views: View[] = []
  const checker = probe()
  const inner = createPolicy({ author: 'author', reviewer: 'reviewer', checkers: [checker] })
  const policy: Policy = { ask: inner.ask, next: view => { views.push(view); return inner.next(view) } }
  const works = mock('author', author)
  const runtime = await Runtime.start({
    stateDir: join(base, 'A'), workspace, allow: ['.'], executors: [works, mock('reviewer', reviewer)],
    project: project([checker], { policies: { p1: policy } }),
  })
  t.after(async () => { await runtime.close(); rmSync(base, { recursive: true, force: true }) })
  return { runtime, views, checker, works, inner, workspace }
}
const blocked: Turn = () => ({ kind: 'blocked', reason: '停下' })

test('a goal without a required criterion gets no work, instead of work that is refused every time', async t => {
  const { runtime, views, inner } = await engine(t, [])
  assert.equal((await runtime.createGoal('kun', 'c', goal())).r, 'accepted')
  const view = views.at(-1)!
  const fresh = { ...view, intents: [], runs: [] }
  assert.deepEqual(inner.next(fresh).map(item => item.purpose), ['work'])
  const criteria = view.state.criteria.map(item => ({ ...item, required: false }))
  assert.deepEqual(inner.next({ ...fresh, state: { ...view.state, criteria } }), [])
  const refused = await runtime.createGoal('kun', 'd', goal({ goalId: 'h', criteria: [criterion('header', { required: false })] }))
  assert.equal(refused.r === 'rejected' && refused.reason, 'required_criterion_missing')
})

test('a fact check that failed is tried again once per answer, not by itself', async t => {
  const { runtime, checker, works } = await engine(t, [blocked])
  let broken = 2
  const run = checker.run
  Object.assign(checker, { run: async (...args: Parameters<typeof run>) => { if (broken-- > 0) { checker.claims.push(args[0]); throw new Error('no page') } return await run(...args) } })
  await runtime.createGoal('kun', 'c', goal())
  await runtime.step()
  runtime.command('kun', 'f', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '页面存在吗？', options: {},
    spec: { questionId: 'f', kind: 'fact', impact: 'none', scope: 'goal', dependsOn: [], expectedChecks: ['exists'], usesStatement: false, usesSnapshot: false },
  })
  for (const count of [1, 2]) {
    assert.deepEqual((await runtime.drain()).map(step => step.status), ['run_failed'])
    assert.equal(checker.claims.length, count)
    const id = `ask:${count + 1}.0`
    assert.equal(runtime.command('kun', 'a' + count, answer(id, 'retry')).r, 'accepted')
  }
  assert.deepEqual((await runtime.drain()).map(step => step.status), ['run_reported'])
  assert.deepEqual([checker.claims.length, works.works.length], [3, 1], 'the stopped author was not started by it')
})

test('a policy only proposes checks its checkers can do', async t => {
  const { runtime, views, inner } = await engine(t, [])
  await runtime.createGoal('kun', 'c', goal())
  const view = views.at(-1)!
  const state = { ...view.state, candidate: { ...view.state.candidate, snapshotId: 'sha256:1' } }
  const fresh = { ...view, state, intents: [], runs: [] }
  assert.deepEqual(inner.next(fresh).map(item => [item.purpose, item.executor]), [['acceptance', 'probe']])
  assert.deepEqual(createPolicy({ ...seats, checkers: [] }).next(fresh).map(item => item.purpose), ['review'])
})

test('a choice of the user counts as one, also when its option is called retry', async t => {
  const { runtime, views } = await engine(t, [])
  await runtime.createGoal('kun', 'c', goal())
  runtime.command('kun', 'q', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '导出失败时怎么办？', options: { retry: '自动重试', stop: '报错' },
    spec: { questionId: 'q', kind: 'tradeoff', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false,
      usesSnapshot: false, options: ['retry', 'stop'] },
  })
  assert.equal(runtime.command('kun', 'a', answer('q', 'retry')).r, 'accepted')
  runtime.command('kun', 'l', { kind: 'limits', goalId: 'g', goalRevision: 1, limits: goal().limits })
  const current = views.at(-1)!.intents.filter(item => item.status === 'open')
  assert.deepEqual(current.map(item => item.work.requires.map(ref => ref.questionId)), [['q']])
})

// C1 of the code review: the check was dropped with the old decisions and never proposed again.
for (const kind of ['fact', 'acceptance'] as const) {
  test(`C1 a permitted retry of a ${kind} check survives a new decision, and still happens once`, async t => {
    const writes: Turn = work => {
      writeFileSync(page(work.workspace), 'header\n')
      return { kind: 'submitted', artifact: { kind: 'code', snapshot: 'x', evidence: ['src/export.ts'] } }
    }
    const { runtime, checker } = await engine(t, [kind === 'fact' ? blocked : writes],
      [work => ({ kind: 'reviewed', snapshot: work.role === 'reviewer' ? work.artifact.snapshot : '', verdict: 'pass', evidence: ['src/export.ts'] })])
    const run = checker.run
    let broken = true
    Object.assign(checker, { run: async (...args: Parameters<typeof run>) => {
      if (!broken) return await run(...args)
      broken = false
      throw new Error('no page')
    } })
    const send = (id: string, command: Parameters<Runtime['command']>[2]) => {
      const result = runtime.command('kun', id, command)
      if (result.r !== 'accepted') assert.fail(JSON.stringify(result))
      return result.outcome
    }
    const register = (questionId: string, spec: object, options = {}) => ({
      kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: questionId + '?', options,
      spec: { questionId, impact: 'none', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false, usesSnapshot: false, ...spec },
    }) as unknown as Parameters<Runtime['command']>[2]
    await runtime.createGoal('kun', 'c', goal())
    await runtime.step()
    if (kind === 'fact') send('f', register('f', { kind: 'fact', expectedChecks: ['exists'] }))
    assert.equal((await runtime.step()).status, 'run_failed')
    const [retry] = send('a', answer('ask:2.0', 'retry')).intents
    assert.ok(retry)

    // Before it is claimed, the user decides something else, twice.
    for (const id of ['q1', 'q2']) {
      send(id, register(id, { kind: 'tradeoff', options: ['a', 'b'] }, { a: '甲', b: '乙' }))
      const { stale, intents } = send('a-' + id, answer(id, 'a'))
      assert.deepEqual([stale.length, intents.length], [1, 1], 'replaced by one that knows the decision')
    }
    const steps = await runtime.drain()
    assert.equal(steps[0]?.status, 'run_reported')
    assert.equal(checker.claims.length, 1, 'tried again once')
    if (kind === 'acceptance') assert.equal(steps.length, 2, 'and then reviewed')
  })
}
