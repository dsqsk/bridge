import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Runtime } from '../src/runtime.ts'
import { createUi, Discussions } from '../src/ui.ts'
import { answer, keyOf, parseKey, pending, pendingText } from '../src/ui-inbox.ts'
import { goal, mock, page, probe, project } from './fixtures/project.ts'

// B13: questions of a goal answered from the page or the terminal. One version shown to both, one
// recorded decision per answer, nothing for what cannot be bound to exactly one option.

test('B13-06 a key names one question and reads back as it was written; simple ids keep their keys', () => {
  assert.equal(keyOf('g', 1, 'measure', 1), 'g@1/measure@1')
  const pairs = [['g2', 'x@1/measure'], ['g2@1/x', 'measure'], ['a%40b', 'q'], ['a@b', 'q'], ['目标', '问题 一'], ['g', '%']] as const
  const keys = pairs.map(([goalId, questionId]) => keyOf(goalId, 3, questionId, 7))
  assert.equal(new Set(keys).size, keys.length)
  pairs.forEach(([goalId, questionId], i) => assert.deepEqual(parseKey(keys[i]!), { goalId, goalRevision: 3, questionId, version: 7 }))
  for (const bad of ['g2@1/x@1/measure@1', 'g@1/measure', 'g@0/measure@1', 'g@1/measure@01', 'g@1/x%2fy@1', 'g@1/%zz@1', '@1/q@1', 'g@1/q@1 ', 'g@1//q@1']) {
    assert.equal(parseKey(bad), undefined, bad)
  }
})

async function engine(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b13-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(page(workspace), 'old\n')
  const stateDir = join(base, 'state')
  const runtime = await Runtime.start({
    stateDir, workspace, allow: ['.'], executors: [mock('author'), mock('reviewer')], project: project([probe()]),
  })
  t.after(() => runtime.close())
  assert.equal((await runtime.createGoal('kun', 'create', goal())).r, 'accepted')
  const registered = runtime.command('kun', 'q', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '冷启动时间怎么量？', options: { cold: '只量冷启动', both: '冷暖都量，按冷启动判定' },
    spec: { questionId: 'measure', kind: 'tradeoff', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false,
      usesSnapshot: false, options: ['cold', 'both'] },
  })
  assert.equal(registered.r, 'accepted')
  const count = (sql: string) => {
    const db = new DatabaseSync(join(stateDir, 'bridge.db'), { readOnly: true })
    try { return Number(Object.values(db.prepare(sql).get()!)[0]) } finally { db.close() }
  }
  return { runtime, count }
}

const shown = { goalId: 'g', goalRevision: 1, questionId: 'measure', version: 1 }

test('page and terminal show the same question, version and options', async t => {
  const { runtime } = await engine(t)
  const items = await pending(runtime)
  assert.deepEqual(items.map(({ key, text, options, holds }) => ({ key, text, options, holds })), [{
    key: 'g@1/measure@1', text: '冷启动时间怎么量？', holds: false,
    // In the order the ledger keeps them, whoever shows them.
    options: [{ id: 'both', text: '冷暖都量，按冷启动判定' }, { id: 'cold', text: '只量冷启动' }],
  }])
  assert.equal(pendingText(items), '[g@1/measure@1] 冷启动时间怎么量？\n  - both：冷暖都量，按冷启动判定\n  - cold：只量冷启动\n')
  assert.equal(pendingText([]), '没有等你回答的问题。\n')
})

test('a choice that is not exactly one listed option never reaches the ledger', async t => {
  const { runtime, count } = await engine(t)
  const events = count('SELECT count(*) FROM events')
  for (const [choice, reason] of [['也测暖缓存', 'not_an_option'], ['只量冷启动', 'not_an_option'], ['COLD', 'not_an_option'],
    ['cold,both', 'not_an_option'], ['', 'invalid']] as const) {
    const result = await answer(runtime, 'kun', { ...shown, choice, answerId: 'answer-' + reason + choice.length })
    assert.equal(result.r === 'refused' && result.reason, reason, choice)
    if (reason === 'not_an_option') assert.equal(result.r === 'refused' && result.current?.key, 'g@1/measure@1')
  }
  for (const bad of [null, [], 'cold', { ...shown, choice: 'cold' }, { ...shown, choice: 'cold', answerId: 'short' },
    { ...shown, version: 0, choice: 'cold', answerId: 'answer-0001' }, { ...shown, goalRevision: '1', choice: 'cold', answerId: 'answer-0001' },
    { ...shown, choice: ['cold'], answerId: 'answer-0001' }]) {
    const result = await answer(runtime, 'kun', bad)
    assert.equal(result.r === 'refused' && result.reason, 'invalid', JSON.stringify(bad))
  }
  assert.equal(count('SELECT count(*) FROM events'), events, 'nothing recorded')
  assert.equal(count('SELECT count(*) FROM quarantine'), 0)
  assert.equal((await pending(runtime)).length, 1, 'still waits for an answer')
})

test('one answer is recorded once, also when sent twice; a different one under its number is kept out', async t => {
  const { runtime, count } = await engine(t)
  const first = await answer(runtime, 'kun', { ...shown, choice: 'cold', answerId: 'click-0001' })
  assert.equal(first.r, 'accepted')
  const events = count('SELECT count(*) FROM events')
  const decisions = count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`)
  // The double click, or the same request sent again after a lost reply.
  const again = await answer(runtime, 'kun', { ...shown, choice: 'cold', answerId: 'click-0001' })
  assert.equal(again.r, 'duplicate')
  assert.equal(first.r === 'accepted' && again.r === 'duplicate' && again.decisionId, first.r === 'accepted' && first.decisionId)
  assert.deepEqual([count('SELECT count(*) FROM events'), count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`)], [events, decisions])
  // The same number with another choice is a conflict: it is set aside, not applied.
  const conflict = await answer(runtime, 'kun', { ...shown, choice: 'both', answerId: 'click-0001' })
  assert.equal(conflict.r === 'refused' && conflict.reason, 'conflicting_duplicate')
  assert.equal(count('SELECT count(*) FROM quarantine'), 1)
  // A second answer to a closed question changes nothing either.
  const late = await answer(runtime, 'kun', { ...shown, choice: 'both', answerId: 'click-0002' })
  assert.equal(late.r === 'refused' && late.reason, 'already_closed')
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`), decisions)
  assert.deepEqual(await pending(runtime), [])
  // An answer is a choice, never a permission.
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'authority'`), 0)
})

test('an answer to an older version is refused with the current one; answering that is recorded', async t => {
  const { runtime, count } = await engine(t)
  assert.equal((await answer(runtime, 'kun', { ...shown, choice: 'cold', answerId: 'click-0001' })).r, 'accepted')
  assert.equal(runtime.command('kun', 'reopen', { kind: 'reopen', goalId: 'g', goalRevision: 1, target: { questionId: 'measure', version: 1 } }).r, 'accepted')
  const decisions = count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`)
  // A page opened before the reopening still shows version 1.
  const old = await answer(runtime, 'kun', { ...shown, choice: 'both', answerId: 'click-0002' })
  assert.equal(old.r === 'refused' && old.reason, 'stale_version')
  assert.equal(old.r === 'refused' && old.current?.key, 'g@1/measure@2')
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`), decisions)
  // On the version now shown, the wording of an option still does not count as choosing it.
  const worded = await answer(runtime, 'kun', { ...shown, version: 2, choice: '冷暖都量，按冷启动判定', answerId: 'click-0003' })
  assert.equal(worded.r === 'refused' && worded.reason, 'not_an_option')
  assert.equal((await answer(runtime, 'kun', { ...shown, version: 2, choice: 'both', answerId: 'click-0004' })).r, 'accepted')
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`), decisions + 1)
})

test('a cancelled goal and an unknown user get no answer recorded', async t => {
  const { runtime, count } = await engine(t)
  const stranger = await answer(runtime, 'someone', { ...shown, choice: 'cold', answerId: 'click-0001' })
  assert.equal(stranger.r === 'refused' && stranger.reason, 'unknown_user')
  assert.equal(runtime.command('kun', 'cancel', { kind: 'cancel', goalId: 'g', reason: '不做了' }).r, 'accepted')
  assert.deepEqual(await pending(runtime), [], 'a cancelled goal asks nothing')
  const late = await answer(runtime, 'kun', { ...shown, choice: 'cold', answerId: 'click-0002' })
  assert.equal(late.r === 'refused' && late.reason, 'goal_cancelled')
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`), 0)
})

test('the page lists and answers the questions only beside an engine, and only from itself', async t => {
  const { runtime } = await engine(t)
  const dir = mkdtempSync(join(tmpdir(), 'bridge-b13-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const serve = async (inbox?: Parameters<typeof createUi>[1]) => {
    const server = createUi(new Discussions({ dir }), inbox)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  }
  const origin = await serve({ desk: runtime, user: 'kun' })
  const listed = await (await fetch(origin + '/api/inbox')).json() as any
  assert.equal(listed.available, true)
  assert.deepEqual(listed.questions.map((item: any) => item.key), ['g@1/measure@1'])
  const put = (body: object, from = origin, to = origin) =>
    fetch(to + '/api/inbox/answer', { method: 'PUT', headers: { origin: from }, body: JSON.stringify(body) })
  assert.equal((await put({ ...shown, choice: 'cold', answerId: 'click-0001' }, 'https://example.com')).status, 403)
  const worded = await put({ ...shown, choice: '也测暖缓存', answerId: 'click-0001' })
  assert.equal(worded.status, 400)
  assert.match((await worded.json() as any).error, /只能选列出的一项/)
  const codes = await Promise.all([put({ ...shown, choice: 'cold', answerId: 'click-0002' }), put({ ...shown, choice: 'cold', answerId: 'click-0002' })])
  assert.deepEqual((await Promise.all(codes.map(async item => (await item.json() as any).r))).sort(), ['accepted', 'duplicate'])
  assert.deepEqual((await (await fetch(origin + '/api/inbox')).json() as any).questions, [])

  const alone = await serve()
  assert.deepEqual(await (await fetch(alone + '/api/inbox')).json(), { available: false, questions: [] })
  assert.equal((await put({ ...shown, choice: 'cold', answerId: 'click-0003' }, alone, alone)).status, 409)
})
