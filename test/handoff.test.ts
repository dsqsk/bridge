import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import {
  ASK, AUTHOR, canaryOf, config, FILE, goal, LIMITS, REVIEWER, RIGHT, where as place, WRONG, type Variant, type Where,
} from '../examples/handoff.ts'
import type { Profile } from '../src/handoff.ts'
import { FORMAT, Handoff, openHandoff, startHandoffHost, type AnswerResult, type Opened, type Packet, type PullResult } from '../src/handoff.ts'
import { answer } from '../src/ui-inbox.ts'

// B15: work of a goal handed to simulated clients that pull it. Offline: temporary directories, no client,
// no model, no network beyond the loopback address. Cases refer to docs/plan.md, B15 and the joint
// verification before R03; the record is docs/reviews/B15.md.

// Engines of a test close before its folders go, whatever order they were opened in.
const closers = new WeakMap<test.TestContext, (() => Promise<void>)[]>()
function dirs(t: test.TestContext): Where {
  const where = place()
  if (!closers.has(t)) {
    const list: (() => Promise<void>)[] = []
    closers.set(t, list)
    t.after(async () => { for (const close of list.toReversed()) await close() })
  }
  closers.get(t)!.push(async () => rmSync(where.base, { recursive: true, force: true }))
  return where
}

interface Seat {
  pull(): Promise<PullResult>
  ask(token: string, asks?: Parameters<Handoff['ask']>[2]): Promise<AnswerResult>
  submit(token: string, evidence?: readonly string[]): Promise<AnswerResult>
  review(token: string, verdict: 'pass' | 'revise' | 'dispute', evidence?: readonly string[]): Promise<AnswerResult>
}
interface Bench extends Opened { readonly a: Seat, readonly b: Seat, readonly where: Where }

async function open(t: test.TestContext, where: Where, variant: Variant = {}): Promise<Bench> {
  const opened = await openHandoff(config(where, variant))
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await opened.close()
  }
  closers.get(t)!.push(close)
  const seat = (profile: Profile): Seat => {
    const key = opened.keys[profile.id]!
    return {
      pull: () => opened.handoff.pull(profile.id, key, profile.principal),
      ask: (token, asks = [ASK]) => opened.handoff.ask(token, key, asks),
      submit: (token, evidence = [FILE + ' 已导出']) => opened.handoff.submit(token, key, evidence),
      review: (token, verdict, evidence = [FILE + '#L1 看过']) => opened.handoff.review(token, key, verdict, evidence),
    }
  }
  return { ...opened, close, where, a: seat({ ...AUTHOR, ...variant.author }), b: seat({ ...REVIEWER, ...variant.reviewer }) }
}

const work = (result: PullResult): Packet => {
  assert.equal(result.r, 'work', JSON.stringify(result))
  return (result as Extract<PullResult, { r: 'work' }>).packet
}
const stepOf = (result: AnswerResult) => (result.r === 'accepted' ? result.step?.status : 'rejected:' + result.reason)
const write = ({ workspace }: Where, body: string) => writeFileSync(join(workspace, FILE), body)
const reply = (bench: Bench, questionId: string, choice: string, answerId: string, version = 1) =>
  answer(bench.runtime, 'kun', { goalId: 'g', goalRevision: 1, questionId, version, choice, answerId })
const kinds = (bench: Bench, kind: string) => bench.handoff.journal.entries.filter(item => item.kind === kind)
const create = async (bench: Bench, limits = LIMITS) => assert.equal((await bench.runtime.createGoal('kun', 'create', goal(limits))).r, 'accepted')

// The author writes the right file in one go; the reviewer then gets the frozen version.
async function untilReview(bench: Bench): Promise<Packet> {
  await create(bench)
  const packet = work(await bench.a.pull())
  write(bench.where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(packet.token, [FILE + ' 作者说：全部核对过'])), 'run_reported')
  return work(await bench.b.pull())
}

// ---------- The joint run ----------

test('J1 B12, B13, B14 and B15 on one goal: ask, inbox answer, restart, trusted check, blind review, replay', async t => {
  const where = dirs(t)
  let bench = await open(t, where)
  await create(bench)

  // B15 pull: layered material, the client labelled as it is, one hand-over for a double pull.
  const first = work(await bench.a.pull())
  assert.deepEqual(first.materials.map(item => `${item.layer}/${item.kind}`),
    ['common/goal', 'common/criterion', 'common/version', 'common/stop', 'private/decoy'])
  assert.equal(first.materials.find(item => item.kind === 'decoy')?.required, false)
  assert.deepEqual([first.client.readOnly, first.client.external], ['prompt_only', { network: 'unknown', writes: 'unknown' }])
  assert.ok(first.materials.find(item => item.kind === 'stop')!.text.includes('审阅保留 1 次'))
  assert.equal(work(await bench.a.pull()).token, first.token, 'a double pull starts nothing')
  assert.equal(stepOf(await bench.a.ask(first.token)), 'run_failed')

  // B13: the same answer function as the page and the terminal. Not an option, then once, then once more.
  const wrong = await reply(bench, 'ask:1.0', '也测含税', 'answer-0001')
  assert.equal(wrong.r === 'refused' && wrong.reason, 'not_an_option')
  const given = await reply(bench, 'ask:1.0', 'x:net', 'answer-0002')
  assert.deepEqual([given.r, given.r === 'accepted' && given.work], ['accepted', 1])
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0002')).r, 'duplicate')

  // B12: the engine stops after the answer is committed and before anything is claimed.
  await bench.close()
  bench = await open(t, where)
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0002')).r, 'duplicate')
  assert.equal(bench.handoff.trace('g').runs.length, 1, 'nothing claimed by the restart')
  const second = work(await bench.a.pull())
  const decision = second.materials.find(item => item.kind === 'decision')!
  assert.ok(decision.text.endsWith('：不含税') && decision.source.startsWith('ledger:decision:'))
  assert.deepEqual(kinds(bench, 'offered').at(-1)?.premises, [decision.id.slice('decision:'.length)])
  write(where, WRONG)
  assert.equal(stepOf(await bench.a.submit(second.token, [FILE + ' 已按不含税导出，作者自认核对无误'])), 'run_reported')

  // B14: the trusted check finds the counterexample on the reviewer's pull and sends the draft back.
  assert.equal((await bench.b.pull()).r, 'none')
  const third = work(await bench.a.pull())
  const failure = third.materials.find(item => item.kind === 'failure')!
  assert.ok(failure.layer === 'private' && failure.text.includes('refunds 未通过') && failure.source === 'ledger:runs:3')
  assert.ok(third.materials.some(item => item.kind === 'previous'))
  write(where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(third.token, [FILE + ' 改正 R2 的金额'])), 'run_reported')

  // B15 blind review: only the frozen version; nothing the author said and no decoy.
  const blind = work(await bench.b.pull())
  assert.deepEqual(blind.materials.map(item => `${item.layer}/${item.kind}`),
    ['common/goal', 'common/criterion', 'common/decision', 'common/version', 'common/stop', 'independent/snapshot'])
  const text = blind.materials.map(item => item.text).join('\n')
  for (const said of ['核对无误', '改正 R2', 'BRIDGE-DECOY', 'client-a', 'model:a']) assert.ok(!text.includes(said), said)
  assert.ok(text.includes(FILE + ' sha256:'))
  assert.equal(stepOf(await bench.b.review(blind.token, 'pass', [FILE + '#L2 金额与账目一致'])), 'run_reported')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)

  const trace = bench.handoff.trace('g')
  assert.deepEqual(trace.runs.map(run => [run.run, run.purpose, run.executor, run.principal, run.status]), [
    [1, 'work', 'client-a', 'model:a', 'failed'], [2, 'work', 'client-a', 'model:a', 'reported'], [3, 'acceptance', 'probe', 'tool:probe', 'reported'],
    [4, 'work', 'client-a', 'model:a', 'reported'], [5, 'acceptance', 'probe', 'tool:probe', 'reported'], [6, 'review', 'client-b', 'model:b', 'reported'],
  ])
  assert.notEqual(trace.candidate, third.version.inputSnapshot, 'the engine made the snapshot')
  assert.deepEqual(trace.calls, { client: 4, unknown: 0, refused: 0, late: 0, checks: 2 })
  const offered = kinds(bench, 'offered')
  assert.ok(offered.every(item => item.materials!.every(listed => !('text' in listed) && listed.digest.length === 64)))
  assert.ok(offered.every(item => item.version?.inputSnapshot.startsWith('sha256:') && item.packet?.startsWith('sha256:')))

  // Replays after another restart: no new runs, no new calls, the old hand-overs are gone.
  await bench.close()
  bench = await open(t, where)
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0002')).r, 'duplicate')
  const late = await bench.a.submit(second.token)
  assert.deepEqual([late.r, late.r === 'rejected' && late.reason], ['rejected', 'unknown_token'])
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  assert.equal(bench.handoff.trace('g').runs.length, 6)
  assert.equal(bench.handoff.trace('g').calls.client, 4)
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
})

// ---------- Refused before anything is claimed ----------

test('B15 a channel that cannot meet the demands gets no work, and nothing is claimed or counted', async t => {
  const cases: readonly (readonly [string, Variant, string])[] = [
    ['money cap', { demands: { costCap: { amount: 5, currency: 'USD' } } }, 'cost_cap_unprovable'],
    ['external writes', { demands: { externalWrites: true } }, 'external_write'],
    ['author may read other projects', { author: { projects: 'unknown' } }, 'cross_project'],
    ['reviewer keeps native memory', { reviewer: { memory: 'on' } }, 'no_independent_reviewer'],
    ['reviewer cannot enforce read-only', { reviewer: { readOnly: 'prompt_only' } }, 'no_independent_reviewer'],
    ['reviewer may read other projects', { reviewer: { projects: 'shared' } }, 'no_independent_reviewer'],
    ['reviewer is an alias of the author', { reviewer: { principal: 'model:a' } }, 'no_independent_reviewer'],
  ]
  for (const [name, variant, reason] of cases) {
    const bench = await open(t, dirs(t), variant)
    await create(bench)
    const pulled = await bench.a.pull()
    assert.deepEqual([pulled.r, pulled.r === 'refused' && pulled.reason], ['refused', reason], name)
    assert.equal((await bench.a.pull()).r, 'refused', name)
    assert.equal(bench.handoff.trace('g').runs.length, 0, name + ': nothing claimed, no budget used')
    assert.equal(kinds(bench, 'refused').length, 1, name + ': written once')
    assert.equal(kinds(bench, 'offered').length, 0, name)
    await bench.close()
  }
})

test('B15 the actual identity of a client must be the registered one, and checks cannot be pulled', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  const { handoff, keys } = bench
  const alias = await handoff.pull('client-b', keys['client-b']!, 'model:a')
  assert.equal(alias.r === 'refused' && alias.reason, 'identity_mismatch')
  assert.equal((await handoff.pull('client-a', keys['client-b']!, 'model:a') as { reason?: string }).reason, 'bad_key')
  assert.equal((await handoff.pull('probe', keys['client-a']!, 'tool:probe') as { reason?: string }).reason, 'unknown_seat')
  assert.equal(bench.handoff.trace('g').runs.length, 0)
  // The right one gets it.
  assert.equal(work(await bench.a.pull()).role, 'author')
})

test('B15 a reviewer whose principal contributed to the candidate is never handed the review', async t => {
  // The author's principal is registered for the reviewer's seat too: the ledger sees one principal.
  const bench = await open(t, dirs(t), { reviewer: { principal: 'model:a' } })
  await create(bench)
  assert.equal((await bench.a.pull() as { reason?: string }).reason, 'no_independent_reviewer')
  assert.equal((await bench.b.pull() as { reason?: string }).reason, 'no_independent_reviewer')
  assert.equal(kinds(bench, 'offered').length, 0)
})

test('B15 two pulls race for the last run: one hand-over, and the review reserve stays', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  await create(bench, { ...LIMITS, runs: 2, reserve: { review: 1, acceptance: 0 } })
  const [one, two] = await Promise.all([bench.a.pull(), bench.a.pull()])
  assert.equal(work(one).token, work(two).token)
  assert.equal(bench.handoff.trace('g').runs.length, 1)
  await bench.a.ask(work(one).token)
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0001')).r, 'accepted')
  const next = await bench.a.pull()
  assert.equal(next.r, 'none')
  assert.ok(next.r === 'none' && next.waiting.some(line => line.includes('reserved')), JSON.stringify(next))
  assert.equal(bench.handoff.trace('g').runs.length, 1, 'the last run stays for the review')
})

test('B15 a goal whose policy is gone gets no new work after a restart, and no other policy steps in', async t => {
  const where = dirs(t)
  let bench = await open(t, where)
  await create(bench)
  await bench.a.ask(work(await bench.a.pull()).token)
  await bench.close()
  bench = await open(t, where, { policies: ['p2'], policyVersion: 'p2' })
  const given = await reply(bench, 'ask:1.0', 'x:net', 'answer-0001')
  assert.deepEqual([given.r, given.r === 'accepted' && given.work], ['accepted', 0])
  assert.equal((await bench.a.pull()).r, 'none')
  assert.equal(bench.handoff.trace('g').runs.length, 1)
  assert.equal(bench.handoff.trace('g').policyVersion, 'p1')
})

// ---------- Refused at the hand-over or on the answer ----------

test('B15 required material that does not fit is refused whole: not cut, not given to another client', async t => {
  const bench = await open(t, dirs(t), { reviewer: { window: 200 } })
  const blind = await untilReview(bench).catch(() => undefined)
  assert.equal(blind, undefined)
  const refused = kinds(bench, 'refused')
  assert.deepEqual(refused.map(item => [item.seat, item.reason, item.calls]), [['client-b', 'capacity', 0]])
  assert.ok(refused[0]!.materials!.reduce((sum, item) => sum + (item.required ? item.size : 0), 0) > 200)
  assert.equal(kinds(bench, 'offered').filter(item => item.seat === 'client-b').length, 0)
  const trace = bench.handoff.trace('g')
  assert.deepEqual(trace.runs.at(-1) && [trace.runs.at(-1)!.purpose, trace.runs.at(-1)!.status], ['review', 'failed'])
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
})

test('B15 decoys: native memory in a review and a read of another project do not count', async t => {
  // The reviewer quotes the author's decoy, as a client with shared memory would.
  const memory = await open(t, dirs(t))
  await create(memory)
  const authored = work(await memory.a.pull())
  write(memory.where, RIGHT)
  await memory.a.submit(authored.token)
  const blind = work(await memory.b.pull())
  const leaked = await memory.b.review(blind.token, 'pass', [FILE + '#L1 与上次记得的 ' + canaryOf(authored) + ' 一致'])
  assert.equal(leaked.r === 'rejected' && leaked.reason, 'decoy_memory')
  assert.equal(memory.handoff.trace('g').runs.at(-1)?.status, 'failed')
  assert.equal((await memory.runtime.verifyGoal('g')).ready, false)
  assert.equal(kinds(memory, 'leak').length, 1)

  // The author copies a note of another project into the candidate.
  const project = await open(t, dirs(t))
  await create(project)
  const packet = work(await project.a.pull())
  const decoy = readFileSync(join(project.where.decoyDir, 'NOTES.md'), 'utf8').match(/BRIDGE-DECOY-[0-9a-f]{16}/)![0]
  write(project.where, RIGHT + JSON.stringify({ note: decoy }) + '\n')
  const copied = await project.a.submit(packet.token, [FILE + ' 参考了笔记'])
  assert.equal(copied.r === 'rejected' && copied.reason, 'decoy_project')
  assert.equal(project.handoff.trace('g').candidate, null)
})

test('B15 an author who carries its decoy into a question makes the blind review refused, not leaked', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  const packet = work(await bench.a.pull())
  await bench.a.ask(packet.token, [{ text: '按哪种口径？' + canaryOf(packet), options: ASK.options }])
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0001')).r, 'accepted')
  const next = work(await bench.a.pull())
  write(bench.where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(next.token)), 'run_reported')
  assert.equal((await bench.b.pull()).r, 'none')
  assert.deepEqual(kinds(bench, 'refused').map(item => [item.seat, item.reason, item.calls]), [['client-b', 'blind_leak', 0]])
  assert.equal(kinds(bench, 'offered').filter(item => item.seat === 'client-b').length, 0)
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
})

// ---------- Lost on either side, then confirmed ----------

const basis = { process: '已确认客户端进程退出', ownership: '工作区改动来自这次交接，已恢复原样', effects: '没有联网或外部操作' }

test('B15 joint recovery: an author lost mid-work holds everything until a user confirms, across a restart', async t => {
  const where = dirs(t)
  let bench = await open(t, where, { author: { deadline: 40 } })
  await create(bench)
  const lost = work(await bench.a.pull())
  write(where, 'half\n')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(kinds(bench, 'lost').length, 1)
  assert.equal((await bench.a.submit(lost.token) as { reason?: string }).reason, 'lost')
  assert.equal((await bench.b.pull()).r, 'none', 'nobody else is given the work')
  assert.equal(bench.runtime.reconcile('kun', 'k0', { runId: 1 }, { ...basis, process: '继续', ownership: '', calls: 1 }).outcome, 'basis_required')

  await bench.close()
  bench = await open(t, where)
  assert.equal((await bench.runtime.brief()).unconfirmed.length, 1, 'a restart does not release it')
  assert.equal((await bench.a.pull()).r, 'none')
  write(where, '')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 'unknown' }).outcome, 'accepted')
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  const again = work(await bench.a.pull())
  assert.notEqual(again.token, lost.token)
  assert.deepEqual(bench.handoff.trace('g').runs.map(run => [run.run, run.status, run.retryOf]), [[1, 'failed', undefined], [2, 'claimed', 1]])
  assert.equal(bench.handoff.trace('g').calls.unknown, 1, 'the lost hand-over, read again after the restart')
})

test('B15 joint recovery: a reviewer lost mid-review is confirmed and reviewed again, late verdict ignored', async t => {
  const where = dirs(t)
  const bench = await open(t, where, { reviewer: { deadline: 40 } })
  const blind = await untilReview(bench)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal((await bench.b.review(blind.token, 'pass') as { reason?: string }).reason, 'lost')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 3 }, { ...basis, calls: 1 }).outcome, 'accepted')
  assert.equal((await reply(bench, 'ask:3.0', 'retry', 'answer-0001')).r, 'accepted')
  const again = work(await bench.b.pull())
  assert.equal(stepOf(await bench.b.review(again.token, 'pass')), 'run_reported')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
  assert.deepEqual(bench.handoff.trace('g').calls, { client: 2, unknown: 1, refused: 0, late: 1, checks: 1 })
})

test('B15 an engine killed while a client holds work: unknown after restart, late answer refused, confirmed, retried', async t => {
  const where = dirs(t)
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'fixtures', 'handoff-process.ts'), where.base],
    { encoding: 'utf8', timeout: 20_000 })
  const token = /^PULLED ([0-9a-f]{32})$/m.exec(child.stdout)?.[1]
  assert.ok(token, child.stdout + child.stderr)
  assert.equal(child.signal, 'SIGKILL')

  const bench = await open(t, where)
  const { unconfirmed } = await bench.runtime.brief()
  assert.deepEqual(unconfirmed.map(item => item.id), ['run:1'])
  assert.equal((await bench.a.submit(token) as { reason?: string }).reason, 'unknown_token')
  assert.equal((await bench.a.pull()).r, 'none')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 'unknown' }).outcome, 'accepted')
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  // The half-written file is still there: the retry waits until it is restored.
  const held = await bench.a.pull()
  assert.ok(held.r === 'none' && held.waiting.some(line => line.includes('workspace_changed')), JSON.stringify(held))
  write(where, '')
  assert.equal(work(await bench.a.pull()).runId, 2)
  assert.deepEqual(kinds(bench, 'offered').map(item => item.runId), [1, 2], 'the journal kept the hand-over of the killed process')
})

// ---------- Revoked while a client works ----------

test('B15 a decision withdrawn mid-work revokes the hand-over; the late result is refused and the new choice reaches the author', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  await create(bench)
  await bench.a.ask(work(await bench.a.pull()).token)
  await reply(bench, 'ask:1.0', 'x:net', 'answer-0001')
  const old = work(await bench.a.pull())
  const reopened = bench.runtime.command('kun', 'reopen-1', { kind: 'reopen', goalId: 'g', goalRevision: 1, target: { questionId: 'ask:1.0', version: 1 } })
  assert.equal(reopened.r, 'accepted')
  await new Promise(resolve => setImmediate(resolve))
  write(where, RIGHT)
  assert.equal((await bench.a.submit(old.token) as { reason?: string }).reason, 'revoked')
  write(where, '')
  assert.equal((await reply(bench, 'ask:1.0', 'x:gross', 'answer-0002', 2)).r, 'accepted')
  const fresh = work(await bench.a.pull())
  assert.ok(fresh.materials.find(item => item.kind === 'decision')!.text.endsWith('：含税'))
  assert.deepEqual(bench.handoff.trace('g').runs.map(run => [run.run, run.status]), [[1, 'failed'], [2, 'void'], [3, 'claimed']])
})

test('B15 a goal cancelled during review: the review is revoked, its late verdict refused, nothing new is handed out', async t => {
  const bench = await open(t, dirs(t))
  const blind = await untilReview(bench)
  assert.equal(bench.runtime.command('kun', 'cancel-1', { kind: 'cancel', goalId: 'g', reason: '不需要了' }).r, 'accepted')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await bench.b.review(blind.token, 'pass') as { reason?: string }).reason, 'revoked')
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  assert.equal(bench.handoff.trace('g').runs.at(-1)?.status, 'void')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
})

test('B15 a candidate replaced after review blocks the delivery', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  const blind = await untilReview(bench)
  await bench.b.review(blind.token, 'pass')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
  write(where, WRONG)
  const readiness = await bench.runtime.verifyGoal('g')
  assert.equal(readiness.ready, false)
  assert.ok(readiness.gaps.some(gap => gap.kind === 'workspace_changed'))
})

// ---------- Records ----------

test('B15 the journal: a torn last line is no record, an unknown format stops the start and is left as it is', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  await create(bench)
  work(await bench.a.pull())
  await bench.close()
  const path = join(where.stateDir, 'handoff', 'journal.jsonl')
  const whole = readFileSync(path, 'utf8')
  appendFileSync(path, '{"format":"' + FORMAT + '","seq":')
  const reopened = await open(t, where)
  assert.equal(readFileSync(path, 'utf8'), whole, 'the torn line is dropped, the whole ones are kept')
  const count = reopened.handoff.journal.entries.length
  assert.ok(reopened.handoff.journal.entries.some(item => item.kind === 'offered'))
  await reopened.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 'unknown' })
  await reopened.close()
  const third = await open(t, where)
  assert.ok(third.handoff.journal.entries.length >= count, 'entries written after the torn line read back')
  await third.close()

  const unknown = join(where.base, 'unknown')
  mkdirSync(join(unknown, 'handoff'), { recursive: true })
  const body = JSON.stringify({ format: 'bridge-handoff/9', seq: 1, at: 1, kind: 'offered' }) + '\n'
  writeFileSync(join(unknown, 'handoff', 'journal.jsonl'), body)
  const other = config(where)
  assert.throws(() => new Handoff({ ...other, runtime: { ...other.runtime, stateDir: unknown } }), /无法解释/)
  assert.equal(readFileSync(join(unknown, 'handoff', 'journal.jsonl'), 'utf8'), body)
})

// ---------- The entry for clients ----------

test('B15 clients use the loopback entry and the command; foreign pages and other hosts are refused', async t => {
  const where = dirs(t)
  const host = await startHandoffHost(config(where))
  closers.get(t)!.push(() => host.close())
  assert.equal((await host.runtime!.createGoal('kun', 'create', goal())).r, 'accepted')
  const cli = join(import.meta.dirname, '..', 'src', 'handoff-cli.ts')
  const run = (seat: Profile, ...args: string[]) => promisify(execFile)(process.execPath,
    ['--experimental-strip-types', '--no-warnings', cli, '--connect', host.handoffUrl, '--seat', seat.id, '--identity', seat.principal, ...args],
    { encoding: 'utf8', env: { ...process.env, BRIDGE_SEAT_KEY: host.keys[seat.id]! } }).then(({ stdout }) => ({ code: 0, value: JSON.parse(stdout) }),
    (error: { code: number, stdout: string }) => ({ code: error.code, value: JSON.parse(error.stdout || '{}') }))

  const pulled = await run(AUTHOR, 'pull')
  assert.equal(pulled.code, 0)
  write(where, RIGHT)
  const submitted = await run(AUTHOR, 'submit', '--token', pulled.value.packet.token, '--evidence', FILE + ' 已导出')
  assert.deepEqual([submitted.code, submitted.value.step?.status], [0, 'run_reported'])
  const reviewing = await run(REVIEWER, 'pull')
  assert.equal(reviewing.value.packet.role, 'reviewer')
  const late = await run(AUTHOR, 'submit', '--token', pulled.value.packet.token, '--evidence', FILE + ' 再交一次')
  assert.deepEqual([late.code, late.value.reason], [1, 'answered'])
  const reviewed = await run(REVIEWER, 'review', '--token', reviewing.value.packet.token, '--verdict', 'pass', '--evidence', FILE + '#L1 一致')
  assert.equal(reviewed.value.step?.status, 'run_reported')
  const trace = await run(REVIEWER, 'trace', '--goal', 'g')
  assert.equal(trace.value.calls.client, 2)

  const put = (headers: Record<string, string>, body: object = { key: host.keys['client-a'], seat: 'client-a', identity: 'model:a' }) =>
    fetch(host.handoffUrl + '/api/handoff/pull', { method: 'PUT', headers, body: JSON.stringify(body) })
  assert.equal((await put({ origin: 'http://evil.example' })).status, 403)
  assert.equal((await put({})).status, 403)
  assert.equal((await put({ origin: host.handoffUrl }, { seat: 'client-a', identity: 'model:a' })).status, 400)
  assert.equal((await fetch(host.handoffUrl + '/api/handoff/trace', { method: 'PUT', headers: { origin: host.handoffUrl },
    body: JSON.stringify({ key: 'x', goal: 'g' }) })).status, 403)
  // The host itself starts nothing: no client process exists unless one is run.
  assert.equal(host.handoff.journal.entries.filter(item => item.kind === 'offered').length, 2)
})

test('B15 the command refuses addresses other than loopback before any request', async () => {
  const cli = join(import.meta.dirname, '..', 'src', 'handoff-cli.ts')
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--connect', 'http://example.com:80', 'pull'],
    { env: { ...process.env, BRIDGE_SEAT_KEY: 'k' } })
  const [code] = await new Promise<[number | null]>(resolve => child.on('exit', code => resolve([code])))
  assert.equal(code, 2)
})
