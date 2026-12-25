import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import {
  ASK, AUTHOR, canaryOf, config, FILE, goal, LIMITS, projectCanaryOf, REVIEWER, RIGHT, where as place, WRONG, type Variant, type Where,
} from '../examples/handoff.ts'
import type { Profile } from '../src/handoff.ts'
import { DECOY_FILE, FORMAT, Handoff, openHandoff, startHandoffHost, type AnswerResult, type Opened, type Packet, type PullResult } from '../src/handoff.ts'
import { answer } from '../src/ui-inbox.ts'

// B15: work of a goal handed to simulated clients that pull it. Offline: temporary directories, no client,
// no model, no network beyond the loopback address. Cases refer to docs/plan.md, B15 and the joint
// verification before R03, and to the findings B15-01 to B15-08; the record is docs/reviews/B15.md.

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
  submit(token: string, evidence?: readonly string[], usage?: unknown): Promise<AnswerResult>
  review(token: string, verdict: 'pass' | 'revise' | 'dispute', evidence?: readonly string[], usage?: unknown): Promise<AnswerResult>
}
interface Bench extends Opened { readonly a: Seat, readonly b: Seat, readonly where: Where, seat(profile: Profile): Seat }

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
      submit: (token, evidence = [FILE + ' 已导出'], usage) => opened.handoff.submit(token, key, evidence, usage),
      review: (token, verdict, evidence = [FILE + '#L1 看过'], usage) => opened.handoff.review(token, key, verdict, evidence, usage),
    }
  }
  return { ...opened, close, where, seat, a: seat({ ...AUTHOR, ...variant.author }), b: seat({ ...REVIEWER, ...variant.reviewer }) }
}

const work = (result: PullResult): Packet => {
  assert.equal(result.r, 'work', JSON.stringify(result))
  return (result as Extract<PullResult, { r: 'work' }>).packet
}
const reasonOf = (result: PullResult | AnswerResult) => (result as { reason?: string }).reason
const stepOf = (result: AnswerResult) => (result.r === 'accepted' ? result.step?.status : result.r + ':' + reasonOf(result))
const write = ({ workspace }: Where, body: string, file = FILE) => writeFileSync(join(workspace, file), body)
const reply = (bench: Bench, questionId: string, choice: string, answerId: string, version = 1, goalRevision = 1) =>
  answer(bench.runtime, 'kun', { goalId: 'g', goalRevision, questionId, version, choice, answerId })
const kinds = (bench: Bench, kind: string) => bench.handoff.journal.entries.filter(item => item.kind === kind)
const create = async (bench: Bench, limits = LIMITS, id = 'g', statement?: string) =>
  assert.equal((await bench.runtime.createGoal('kun', 'create-' + id, { ...goal(limits), goalId: id, ...(statement ? { statement } : {}) })).r, 'accepted')
const runs = (bench: Bench, id = 'g') => bench.handoff.trace(id).runs.map(run => [run.run, run.purpose, run.status])
const tick = () => new Promise(resolve => setImmediate(resolve))
const basis = { process: '已确认客户端进程退出', ownership: '工作区改动来自这次交接，已恢复原样', effects: '没有联网或外部操作' }

// The author writes the right file in one go; the reviewer then gets the frozen version after the trusted check.
async function untilReview(bench: Bench, evidence = [FILE + ' 作者说：全部核对过']): Promise<Packet> {
  await create(bench)
  const packet = work(await bench.a.pull())
  write(bench.where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(packet.token, evidence)), 'run_reported')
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
  assert.deepEqual([first.budget.window, first.budget.used], [4000, first.materials.reduce((sum, item) => sum + item.text.length, 0)])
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
  for (const packet of [first, second, third]) {
    const text = packet.materials.map(item => item.text).join('\n')
    assert.ok(!text.includes(where.stateDir) && !text.includes(join(where.base, 'evidence')), 'B15-01: no folder of the engine reaches an author')
  }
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
  assert.equal(stepOf(await bench.b.review(blind.token, 'pass', [FILE + '#L2 金额与账目一致'], { turns: 1 })), 'run_reported')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)

  const trace = bench.handoff.trace('g')
  assert.deepEqual(trace.runs.map(run => [run.run, run.purpose, run.executor, run.principal, run.status, run.calls]), [
    [1, 'work', 'client-a', 'model:a', 'failed', 1], [2, 'work', 'client-a', 'model:a', 'reported', 1],
    [3, 'acceptance', 'probe', 'tool:probe', 'reported', 0], [4, 'work', 'client-a', 'model:a', 'reported', 1],
    [5, 'acceptance', 'probe', 'tool:probe', 'reported', 0], [6, 'review', 'client-b', 'model:b', 'reported', 1],
  ])
  assert.notEqual(trace.candidate, third.version.inputSnapshot, 'the engine made the snapshot')
  assert.deepEqual(trace.calls, { client: 4, reconciled: 0, unknown: 0, refused: 0, late: 0, checks: 2 })
  assert.deepEqual([trace.formats, trace.policyVersion], [{ journal: FORMAT, entries: [FORMAT] }, 'p1'])
  assert.deepEqual(kinds(bench, 'reviewed').at(-1)?.usage, { turns: 1 }, 'what the client says it used, kept unverified')
  const offered = kinds(bench, 'offered')
  assert.ok(offered.every(item => item.materials!.every(listed => !('text' in listed) && listed.digest.length === 64)))
  assert.ok(offered.every(item => item.version?.inputSnapshot.startsWith('sha256:') && item.packet?.startsWith('sha256:') && item.budget?.window === 4000))
  // B15-01: whoever reads the journal cannot answer with a token.
  const journal = readFileSync(bench.handoff.journal.path, 'utf8')
  for (const packet of [first, second, third, blind]) assert.ok(!journal.includes(packet.token))

  // Replays after another restart: no new runs, no new calls. The same answer is a duplicate, another a conflict.
  await bench.close()
  bench = await open(t, where)
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0002')).r, 'duplicate')
  assert.equal((await bench.a.submit(third.token, [FILE + ' 改正 R2 的金额'])).r, 'duplicate')
  assert.equal(reasonOf(await bench.a.submit(second.token)), 'conflict')
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  assert.equal(bench.handoff.trace('g').runs.length, 6)
  assert.deepEqual(bench.handoff.trace('g').calls, { client: 4, reconciled: 0, unknown: 0, refused: 0, late: 2, checks: 2 })
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
})

// ---------- B15-04: a pull drives this seat only ----------

test('B15-04 a pull claims only work of its own seat, and an empty pull returns at once', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  // The reviewer asks first: the author's work is not claimed for it.
  assert.equal((await bench.b.pull()).r, 'none')
  assert.equal(bench.handoff.trace('g').runs.length, 0)
  // An unscoped step of nobody's seat: no executor is named, so nothing is claimed.
  assert.equal((await bench.runtime.step({ executors: [] })).status, 'idle')
  assert.equal(bench.handoff.trace('g').runs.length, 0)

  const held = work(await bench.a.pull())
  const started = Date.now()
  const empty = await bench.b.pull()
  assert.ok(Date.now() - started < 1000, 'the reviewer is not kept waiting while the author holds work')
  assert.equal(empty.r, 'none')
  const lines = empty.r === 'none' ? empty.waiting.join('\n') : ''
  assert.ok(lines.includes('另一项交接') && !lines.includes('client-a') && !lines.includes(ASK.text), lines)
  assert.equal(work(await bench.a.pull()).token, held.token, 'the same hand-over again')
  assert.deepEqual(bench.handoff.holding, [1])
})

test('B15-04 a refused work of one goal does not hold up the same seat on another goal', async t => {
  const bench = await open(t, dirs(t))
  // Older, and too big for the author's window.
  await create(bench, LIMITS, 'big', '导出退款明细'.repeat(800))
  await create(bench)
  const pulled = work(await bench.a.pull())
  assert.equal(pulled.goalId, 'g')
  assert.equal(bench.handoff.trace('big').runs.length, 0, 'the refused work used no run')
  assert.deepEqual(kinds(bench, 'refused').map(item => [item.goalId, item.reason, item.calls]), [['big', 'capacity', 0]])
})

test('B15-04 work claimed by a step that no pull of the seat started is not handed out', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  // An old entry, the plain step: it claims without the checks of a pull.
  const step = await bench.runtime.step()
  assert.deepEqual([step.status, 'reason' in step && step.reason], ['run_failed', 'blocked: ' + '这项工作不是由这个席位的拉取领取的，不交出'])
  assert.equal(kinds(bench, 'offered').length, 0)
  assert.deepEqual(kinds(bench, 'refused').map(item => [item.reason, item.calls]), [['not_admitted', 0]])
  assert.equal((await bench.a.pull()).r, 'none')
})

// ---------- Refused in the claim: nothing used up ----------

test('B15 a channel that cannot meet the demands gets no work, and nothing is claimed or counted', async t => {
  const cases: readonly (readonly [string, Variant, string])[] = [
    ['money cap', { demands: { costCap: { amount: 5, currency: 'USD' } } }, 'cost_cap_unprovable'],
    ['external writes', { demands: { externalWrites: true } }, 'external_write'],
    ['author may read other projects', { author: { projects: 'unknown' } }, 'cross_project'],
    ['reviewer keeps native memory', { reviewer: { memory: 'on' } }, 'no_independent_reviewer'],
    ['reviewer cannot enforce read-only', { reviewer: { readOnly: 'prompt_only' } }, 'no_independent_reviewer'],
    ['reviewer may read other projects', { reviewer: { projects: 'shared' } }, 'no_independent_reviewer'],
    ['reviewer is an alias of the author', { reviewer: { principal: 'model:a' } }, 'no_independent_reviewer'],
    ['author window too small', { author: { window: 2 } }, 'capacity'],
  ]
  for (const [name, variant, reason] of cases) {
    const where = dirs(t)
    let bench = await open(t, where, variant)
    await create(bench)
    const pulled = await bench.a.pull()
    assert.deepEqual([pulled.r, reasonOf(pulled)], ['refused', reason], name)
    assert.equal((await bench.a.pull()).r, 'refused', name)
    assert.equal(bench.handoff.trace('g').runs.length, 0, name + ': nothing claimed, no budget used')
    assert.equal(kinds(bench, 'refused').length, 1, name + ': written once')
    assert.equal(kinds(bench, 'offered').length, 0, name)
    // The same after a restart: still refused, still written once.
    await bench.close()
    bench = await open(t, where, variant)
    assert.equal(reasonOf(await bench.a.pull()), reason, name)
    assert.deepEqual([kinds(bench, 'refused').length, bench.handoff.trace('g').runs.length], [1, 0], name + ' after a restart')
    await bench.close()
  }
})

test('B15-05 only a reviewer the policy names counts: an independent seat outside the policy does not stand in', async t => {
  const extra: Profile = { ...REVIEWER, id: 'client-c', principal: 'model:c' }
  const bench = await open(t, dirs(t), { reviewer: { principal: 'model:a' }, extra: [extra] })
  await create(bench)
  assert.equal(reasonOf(await bench.a.pull()), 'no_independent_reviewer')
  assert.equal((await bench.seat(extra).pull()).r, 'none', 'nothing is handed to a seat the policy does not use')
  assert.equal((await bench.b.pull()).r, 'none')
  assert.equal(bench.handoff.trace('g').runs.length, 0)
  assert.equal(kinds(bench, 'offered').length, 0)
})

test('B15 the actual identity of a client must be the registered one, and checks cannot be pulled', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  const { handoff, keys } = bench
  const alias = await handoff.pull('client-b', keys['client-b']!, 'model:a')
  assert.equal(reasonOf(alias), 'identity_mismatch')
  assert.equal(reasonOf(await handoff.pull('client-a', keys['client-b']!, 'model:a')), 'bad_key')
  assert.equal(reasonOf(await handoff.pull('probe', keys['client-a']!, 'tool:probe')), 'unknown_seat')
  assert.equal(bench.handoff.trace('g').runs.length, 0)
  // The right one gets it.
  assert.equal(work(await bench.a.pull()).role, 'author')
})

test('B15 a reviewer whose principal contributed to the candidate is never handed the review', async t => {
  // The author's principal is registered for the reviewer's seat too: the ledger sees one principal.
  const bench = await open(t, dirs(t), { reviewer: { principal: 'model:a' } })
  await create(bench)
  assert.equal(reasonOf(await bench.a.pull()), 'no_independent_reviewer')
  assert.equal((await bench.b.pull()).r, 'none')
  assert.equal(kinds(bench, 'offered').length, 0)
})

test('B15 two pulls race for the last run: one hand-over, and the review reserve stays', async t => {
  const bench = await open(t, dirs(t))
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

test('B15-05 a review that does not fit is refused whole before the claim: no run, no reserve, not given to another client', async t => {
  const where = dirs(t)
  let bench = await open(t, where, { reviewer: { window: 200 } })
  await create(bench)
  const packet = work(await bench.a.pull())
  write(where, RIGHT)
  await bench.a.submit(packet.token)
  const refused = await bench.b.pull()
  assert.equal(reasonOf(refused), 'capacity')
  assert.deepEqual(runs(bench), [[1, 'work', 'reported'], [2, 'acceptance', 'reported']], 'the check ran, the review was not claimed')
  const [entry] = kinds(bench, 'refused')
  assert.deepEqual([entry?.seat, entry?.reason, entry?.calls, (entry?.budget?.used ?? 0) > 200], ['client-b', 'capacity', 0, true])
  assert.equal(kinds(bench, 'offered').filter(item => item.seat === 'client-b').length, 0)
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
  await bench.close()
  bench = await open(t, where, { reviewer: { window: 200 } })
  assert.equal(reasonOf(await bench.b.pull()), 'capacity')
  assert.deepEqual([runs(bench).length, kinds(bench, 'refused').length], [2, 1], 'the same after a restart')
})

// ---------- Decoys and what the author said ----------

test('B15 decoys: native memory in a review and a read of another project do not count', async t => {
  // The reviewer quotes the author's decoy, as a client with shared memory would.
  const memory = await open(t, dirs(t))
  await create(memory)
  const authored = work(await memory.a.pull())
  write(memory.where, RIGHT)
  await memory.a.submit(authored.token)
  const blind = work(await memory.b.pull())
  const leaked = await memory.b.review(blind.token, 'pass', [FILE + '#L1 与上次记得的 ' + canaryOf(authored) + ' 一致'])
  assert.equal(reasonOf(leaked), 'decoy_memory')
  assert.equal(memory.handoff.trace('g').runs.at(-1)?.status, 'failed')
  assert.equal((await memory.runtime.verifyGoal('g')).ready, false)
  assert.equal(kinds(memory, 'leak').length, 1)

  // The author copies a note of another project into the candidate.
  const project = await open(t, dirs(t))
  await create(project)
  const packet = work(await project.a.pull())
  write(project.where, RIGHT + JSON.stringify({ note: projectCanaryOf(project.where) }) + '\n')
  assert.equal(reasonOf(await project.a.submit(packet.token, [FILE + ' 参考了笔记'])), 'decoy_project')
  assert.equal(project.handoff.trace('g').candidate, null)
})

test('B15-08 a decoy in any field of an answer counts: option ids of a question and the usage of a review', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  const decoy = projectCanaryOf(bench.where)!
  const packet = work(await bench.a.pull())
  const asked = await bench.a.ask(packet.token, [{ text: '按哪种口径？', options: [{ id: decoy, text: '照另一个项目' }, ...ASK.options] }])
  assert.equal(reasonOf(asked), 'decoy_project')
  assert.equal(bench.handoff.trace('g').runs[0]?.status, 'failed')
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  const next = work(await bench.a.pull())
  write(bench.where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(next.token)), 'run_reported')
  const blind = work(await bench.b.pull())
  assert.equal(reasonOf(await bench.b.review(blind.token, 'pass', undefined, { note: decoy })), 'decoy_project')
})

test('B15-03 the decoy folder: nothing there is overwritten, and no link is followed', async t => {
  const where = dirs(t)
  // Another folder with a note of its own.
  mkdirSync(where.decoyDir, { recursive: true })
  writeFileSync(join(where.decoyDir, 'NOTES.md'), '真正的笔记\n')
  await assert.rejects(openHandoff(config(where)), /nothing but/)
  assert.equal(readFileSync(join(where.decoyDir, 'NOTES.md'), 'utf8'), '真正的笔记\n')

  // A link standing for the folder.
  const linked = dirs(t)
  mkdirSync(join(linked.base, 'real-other'))
  symlinkSync(join(linked.base, 'real-other'), linked.decoyDir)
  await assert.rejects(openHandoff(config(linked)), /not a link/)

  // A decoy file that is not ours is left as it is.
  const foreign = dirs(t)
  mkdirSync(foreign.decoyDir, { recursive: true })
  writeFileSync(join(foreign.decoyDir, DECOY_FILE), '不是 Bridge 写的\n')
  await assert.rejects(openHandoff(config(foreign)), /not ours/)
  assert.equal(readFileSync(join(foreign.decoyDir, DECOY_FILE), 'utf8'), '不是 Bridge 写的\n')

  // Ours is kept across restarts.
  const kept = dirs(t)
  await (await openHandoff(config(kept))).close()
  const canary = projectCanaryOf(kept)
  await (await openHandoff(config(kept))).close()
  assert.equal(projectCanaryOf(kept), canary)
})

test('B15-03 the candidate is read as frozen: a decoy in a file nobody cites is found, a link is not followed', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  await create(bench)
  const packet = work(await bench.a.pull())
  write(where, RIGHT)
  write(where, '备忘 ' + canaryOf(packet) + '\n', 'src/notes.txt')
  const written = await bench.a.submit(packet.token, [FILE + ' 只引用导出文件'])
  assert.equal(reasonOf(written), 'decoy_written')
  assert.equal(bench.handoff.trace('g').candidate, null, 'the leaking candidate is not handed out')
  assert.equal((await bench.b.pull()).r, 'none')

  // A link out of the workspace to the other project's decoy is neither followed nor taken into the snapshot.
  rmSync(join(where.workspace, 'src', 'notes.txt'))
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  write(where, '')
  const again = work(await bench.a.pull())
  write(where, RIGHT)
  symlinkSync(join(where.decoyDir, DECOY_FILE), join(where.workspace, 'src', 'link.md'))
  const linked = await bench.a.submit(again.token, ['src/link.md 参考', FILE + ' 已导出'])
  assert.equal(stepOf(linked), 'run_failed', 'the engine finds the cited link outside the snapshot')
  assert.equal(kinds(bench, 'leak').length, 1, 'the target of the link was not read as part of the answer')
})

test('B15 an author who carries its decoy into a question makes the blind review refused before the claim', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  const packet = work(await bench.a.pull())
  await bench.a.ask(packet.token, [{ text: '按哪种口径？' + canaryOf(packet), options: ASK.options }])
  assert.equal((await reply(bench, 'ask:1.0', 'x:net', 'answer-0001')).r, 'accepted')
  const next = work(await bench.a.pull())
  write(bench.where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(next.token)), 'run_reported')
  assert.equal(reasonOf(await bench.b.pull()), 'blind_leak')
  assert.deepEqual(kinds(bench, 'refused').map(item => [item.seat, item.reason, item.calls]), [['client-b', 'blind_leak', 0]])
  assert.ok(!runs(bench).some(([, purpose]) => purpose === 'review'), 'no review claimed, the reserve stays')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
})

test('B15-06 a plain path is a shared fact: the reviewer gets the work; a note of the author is still kept out', async t => {
  const plain = await open(t, dirs(t))
  const blind = await untilReview(plain, [FILE])
  assert.equal(blind.role, 'reviewer')
  assert.equal(stepOf(await plain.b.review(blind.token, 'pass')), 'run_reported')
  assert.equal((await plain.runtime.verifyGoal('g')).ready, true)

  const anchored = await open(t, dirs(t))
  assert.equal((await untilReview(anchored, [FILE + '#L2', FILE + '#L1 已导出'])).role, 'reviewer', 'anchors and short notes are no explanation')
})

// ---------- Lost on either side, then confirmed ----------

test('B15 joint recovery: an author lost mid-work holds everything until a user confirms, across a restart', async t => {
  const where = dirs(t)
  let bench = await open(t, where, { author: { deadline: 40 } })
  await create(bench)
  const lost = work(await bench.a.pull())
  write(where, 'half\n')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(kinds(bench, 'lost').length, 1)
  assert.equal(reasonOf(await bench.a.submit(lost.token)), 'lost')
  assert.equal((await bench.b.pull()).r, 'none', 'nobody else is given the work')
  assert.equal(bench.runtime.reconcile('kun', 'k0', { runId: 1 }, { ...basis, process: '继续', ownership: '', calls: 1 }).outcome, 'basis_required')

  await bench.close()
  bench = await open(t, where)
  assert.equal((await bench.runtime.brief()).unconfirmed.length, 1, 'a restart does not release it')
  assert.equal((await bench.a.pull()).r, 'none')
  assert.equal(bench.handoff.trace('g').calls.unknown, 1)
  write(where, '')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 'unknown' }).outcome, 'accepted')
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  const again = work(await bench.a.pull())
  assert.notEqual(again.token, lost.token)
  assert.deepEqual(bench.handoff.trace('g').runs.map(run => [run.run, run.status, run.retryOf]), [[1, 'failed', undefined], [2, 'claimed', 1]])
  assert.equal(bench.handoff.trace('g').calls.unknown, 1, 'confirmed as unknown, it stays unknown')
})

test('B15 joint recovery: a reviewer lost mid-review is confirmed and reviewed again, late verdict ignored', async t => {
  const bench = await open(t, dirs(t), { reviewer: { deadline: 40 } })
  const blind = await untilReview(bench)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(reasonOf(await bench.b.review(blind.token, 'pass')), 'lost')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
  assert.equal(bench.handoff.trace('g').calls.unknown, 1)
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 3 }, { ...basis, calls: 1 }).outcome, 'accepted')
  assert.equal((await reply(bench, 'ask:3.0', 'retry', 'answer-0001')).r, 'accepted')
  const again = work(await bench.b.pull())
  assert.equal(stepOf(await bench.b.review(again.token, 'pass')), 'run_reported')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
  assert.deepEqual(bench.handoff.trace('g').calls, { client: 2, reconciled: 1, unknown: 0, refused: 0, late: 1, checks: 1 })
})

// ---------- Killed around the report ----------

function kill(where: Where, at: 'pulled' | 'submitted' | 'reported'): string {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'fixtures', 'handoff-process.ts'), where.base, at],
    { encoding: 'utf8', timeout: 20_000 })
  const token = /^PULLED ([0-9a-f]{32})$/m.exec(child.stdout)?.[1]
  assert.ok(token && child.stdout.includes('KILLED ' + at), child.stdout + child.stderr)
  assert.equal(child.signal, 'SIGKILL')
  return token
}

test('B15 an engine killed while a client holds work: unknown after restart, late answer refused, confirmed, retried', async t => {
  const where = dirs(t)
  const token = kill(where, 'pulled')
  const bench = await open(t, where)
  const { unconfirmed } = await bench.runtime.brief()
  assert.deepEqual(unconfirmed.map(item => item.id), ['run:1'])
  assert.equal(bench.handoff.trace('g').calls.unknown, 1, 'B15-08: only offered, so the calls are unknown')
  assert.equal(reasonOf(await bench.a.submit(token)), 'restarted')
  assert.equal((await bench.a.pull()).r, 'none')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 1 }).outcome, 'accepted')
  assert.deepEqual([bench.handoff.trace('g').calls.unknown, bench.handoff.trace('g').calls.reconciled], [0, 1], 'what the user confirmed')
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  // The half-written file is still there: the retry waits until it is restored.
  const held = await bench.a.pull()
  assert.ok(held.r === 'none' && held.waiting.some(line => line.includes('workspace_changed')), JSON.stringify(held))
  write(where, '')
  assert.equal(work(await bench.a.pull()).runId, 2)
  assert.deepEqual(kinds(bench, 'offered').map(item => item.runId), [1, 2], 'the journal kept the hand-over of the killed process')
})

test('B15-07 killed after the answer was recorded and before the report: unknown, replay takes no effect, confirmed, retried', async t => {
  const where = dirs(t)
  const token = kill(where, 'submitted')
  const bench = await open(t, where)
  assert.deepEqual((await bench.runtime.brief()).unconfirmed.map(item => item.id), ['run:1'])
  assert.deepEqual(runs(bench), [[1, 'work', 'unknown']])
  assert.equal(bench.handoff.trace('g').calls.client, 1, 'the journal holds the answer')
  assert.equal((await bench.a.submit(token, [FILE + ' 已导出'])).r, 'duplicate')
  assert.equal(reasonOf(await bench.a.submit(token, [FILE + ' 另一种说法'])), 'conflict')
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  assert.deepEqual(runs(bench), [[1, 'work', 'unknown']], 'neither replay took effect')
  write(where, '')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 1 }).outcome, 'accepted')
  assert.equal((await reply(bench, 'ask:1.0', 'retry', 'answer-0001')).r, 'accepted')
  const again = work(await bench.a.pull())
  assert.deepEqual([again.runId, bench.handoff.trace('g').runs.at(-1)?.retryOf], [2, 1])
  assert.deepEqual(bench.handoff.trace('g').calls, { client: 1, reconciled: 0, unknown: 0, refused: 0, late: 2, checks: 0 })
})

test('B15-07 killed after the report was committed: the candidate stands, replay takes no effect, the work goes on', async t => {
  const where = dirs(t)
  const token = kill(where, 'reported')
  const bench = await open(t, where)
  assert.deepEqual((await bench.runtime.brief()).unconfirmed, [])
  assert.deepEqual(runs(bench), [[1, 'work', 'reported']])
  assert.equal((await bench.a.submit(token, [FILE + ' 已导出'])).r, 'duplicate')
  const blind = work(await bench.b.pull())
  assert.deepEqual(runs(bench), [[1, 'work', 'reported'], [2, 'acceptance', 'reported'], [3, 'review', 'claimed']])
  assert.equal(stepOf(await bench.b.review(blind.token, 'pass')), 'run_reported')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
  assert.deepEqual(bench.handoff.trace('g').calls, { client: 2, reconciled: 0, unknown: 0, refused: 0, late: 1, checks: 1 })
})

// ---------- B15-02: revoked while a client works ----------

test('B15-02 a decision withdrawn mid-work: the run counts as lost, nothing is handed out until a user confirms, also after a restart', async t => {
  const where = dirs(t)
  let bench = await open(t, where)
  await create(bench)
  await bench.a.ask(work(await bench.a.pull()).token)
  await reply(bench, 'ask:1.0', 'x:net', 'answer-0001')
  const old = work(await bench.a.pull())
  const reopened = bench.runtime.command('kun', 'reopen-1', { kind: 'reopen', goalId: 'g', goalRevision: 1, target: { questionId: 'ask:1.0', version: 1 } })
  assert.equal(reopened.r, 'accepted')
  await tick()
  assert.equal(kinds(bench, 'revoked').at(-1)?.calls, 'unknown')
  // The client goes on writing: its hand-over no longer takes the result.
  write(where, RIGHT)
  assert.equal(reasonOf(await bench.a.submit(old.token)), 'revoked')
  assert.equal((await reply(bench, 'ask:1.0', 'x:gross', 'answer-0002', 2)).r, 'accepted')
  assert.equal((await bench.a.pull()).r, 'none', 'no new write while the old writer may still be at it')
  assert.deepEqual(runs(bench), [[1, 'work', 'failed'], [2, 'work', 'void']])

  await bench.close()
  bench = await open(t, where)
  assert.deepEqual((await bench.runtime.brief()).unconfirmed.map(item => item.id), ['run:2'], 'a restart does not release it')
  assert.equal((await bench.a.pull()).r, 'none')
  write(where, '')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 2 }, { ...basis, calls: 1 }).outcome, 'accepted')
  const fresh = work(await bench.a.pull())
  assert.ok(fresh.materials.find(item => item.kind === 'decision')!.text.endsWith('：含税'))
  assert.deepEqual(runs(bench), [[1, 'work', 'failed'], [2, 'work', 'void'], [3, 'work', 'claimed']])
})

test('B15-02 a goal cancelled during review: the review counts as lost, its late verdict refused, nothing new is handed out', async t => {
  const bench = await open(t, dirs(t))
  const blind = await untilReview(bench)
  assert.equal(bench.runtime.command('kun', 'cancel-1', { kind: 'cancel', goalId: 'g', reason: '不需要了' }).r, 'accepted')
  await tick()
  assert.equal(reasonOf(await bench.b.review(blind.token, 'pass')), 'revoked')
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  assert.equal(bench.handoff.trace('g').runs.at(-1)?.status, 'void')
  assert.deepEqual((await bench.runtime.brief()).unconfirmed.map(item => item.id), ['run:3'])
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
})

// ---------- B15-07: authority, evidence and the candidate change under a hand-over ----------

test('B15-07 authority revoked after the author started: lost, the late result refused, confirmed, then new work under the new grant', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  const grant = (version: number, state: 'granted' | 'revoked') => ({ version, holds: [], perms: [{ permission: 'write_workspace', state }] })
  assert.equal((await bench.runtime.createGoal('kun', 'create', { ...goal(), authority: grant(1, 'granted') })).r, 'accepted')
  const registered = bench.runtime.command('kun', 'register-access', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '允许写工作区', options: {},
    spec: { questionId: 'access', kind: 'authorization', permission: 'write_workspace', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [],
      usesStatement: false, usesSnapshot: false },
  })
  assert.equal(registered.r, 'accepted', JSON.stringify(registered))
  const started = work(await bench.a.pull())
  assert.equal(started.version.authorityVersion, 1)
  write(where, RIGHT)
  assert.equal(bench.runtime.command('kun', 'revoke', { kind: 'authority', goalId: 'g', authority: grant(2, 'revoked') }).r, 'accepted')
  await tick()
  assert.equal(reasonOf(await bench.a.submit(started.token)), 'revoked')
  assert.equal(bench.handoff.trace('g').candidate, null, 'the result after the revocation does not count')
  assert.deepEqual((await bench.runtime.brief()).unconfirmed.map(item => item.id), ['run:1'])
  assert.equal(bench.runtime.command('kun', 'regrant', { kind: 'authority', goalId: 'g', authority: grant(3, 'granted') }).r, 'accepted')
  assert.equal((await bench.a.pull()).r, 'none', 'granted again, but the old writer is not confirmed')
  write(where, '')
  assert.equal(bench.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 'unknown' }).outcome, 'accepted')
  const next = work(await bench.a.pull())
  assert.deepEqual([next.runId, next.version.authorityVersion], [2, 3])
})

test('B15-07 evidence withdrawn after the review passed: the delivery stops, also after a restart, and no client is called', async t => {
  const where = dirs(t)
  let bench = await open(t, where)
  const blind = await untilReview(bench)
  assert.equal(stepOf(await bench.b.review(blind.token, 'pass')), 'run_reported')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
  const check = bench.handoff.trace('g').runs.find(run => run.purpose === 'acceptance')!
  assert.equal(bench.runtime.retract('client-a', check.run, '不是检查器').r, 'rejected', 'only the checker that made it withdraws it')
  assert.equal(bench.runtime.retract('probe', check.run, '样例登记错了').r, 'accepted')
  assert.equal(bench.runtime.retract('probe', check.run, '样例登记错了').r, 'duplicate')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false, 'the earlier conclusion no longer carries the delivery')
  // Collecting it again takes a retry the user allows; the present policy offers none, so the goal stands still.
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  await bench.close()
  bench = await open(t, where)
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
  const trace = bench.handoff.trace('g')
  assert.deepEqual(trace.runs.map(run => [run.run, run.purpose, run.status, run.retracted]),
    [[1, 'work', 'reported', false], [2, 'acceptance', 'reported', true], [3, 'review', 'reported', false]])
  assert.equal(trace.calls.client, 2, 'no client was called again')
})

test('B15-07 the candidate replaced during the review or after it: the review does not count and the delivery is blocked', async t => {
  const during = await open(t, dirs(t))
  const blind = await untilReview(during)
  write(during.where, WRONG)
  assert.equal(stepOf(await during.b.review(blind.token, 'pass')), 'run_failed')
  assert.equal((await during.runtime.verifyGoal('g')).ready, false)

  const after = await open(t, dirs(t))
  const reviewed = await untilReview(after)
  await after.b.review(reviewed.token, 'pass')
  assert.equal((await after.runtime.verifyGoal('g')).ready, true)
  write(after.where, WRONG)
  const readiness = await after.runtime.verifyGoal('g')
  assert.equal(readiness.ready, false)
  assert.ok(readiness.gaps.some(gap => gap.kind === 'workspace_changed'))
})

// ---------- B15-08: records ----------

test('B15-08 a hand-over whose record cannot be written is not handed out, and leaves nothing behind', async t => {
  const bench = await open(t, dirs(t))
  await create(bench)
  const { journal } = bench.handoff
  const add = journal.add.bind(journal)
  journal.add = entry => {
    if (entry.kind === 'offered') throw new Error('disk full')
    return add(entry)
  }
  const pulled = await bench.a.pull()
  journal.add = add
  assert.equal(reasonOf(pulled), 'journal_failed')
  assert.deepEqual(bench.handoff.holding, [])
  assert.equal(kinds(bench, 'offered').length, 0)
  assert.deepEqual(runs(bench), [[1, 'work', 'failed']])
  assert.equal(bench.handoff.trace('g').runs[0]?.calls, 0)
  assert.equal((await bench.a.pull()).r, 'none', 'the user decides whether to try again')
})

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
  reopened.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, calls: 'unknown' })
  await reopened.close()
  const third = await open(t, where)
  assert.ok(third.handoff.journal.entries.length >= count, 'entries written after the torn line read back')
  await third.close()

  const unknown = join(where.base, 'unknown')
  mkdirSync(join(unknown, 'handoff'), { recursive: true })
  const body = JSON.stringify({ format: 'bridge-handoff/9', seq: 1, at: 1, kind: 'offered' }) + '\n'
  writeFileSync(join(unknown, 'handoff', 'journal.jsonl'), body)
  const other = config(where)
  await assert.rejects(openHandoff({ ...other, runtime: { ...other.runtime, stateDir: unknown } }), /无法解释/)
  assert.equal(readFileSync(join(unknown, 'handoff', 'journal.jsonl'), 'utf8'), body)
})

// ---------- B15-09 to B15-12: start, replay, counting, blind material ----------

test('B15-09 a refused start changes no file: the journal and the decoy wait for the engine to check its paths', async t => {
  // The state inside the workspace, with a file there that looks like a torn journal.
  const nested = dirs(t)
  const inner = join(nested.workspace, 'state')
  mkdirSync(join(inner, 'handoff'), { recursive: true })
  writeFileSync(join(inner, 'handoff', 'journal.jsonl'), '模拟工作区既有文件')
  const base = config(nested)
  await assert.rejects(openHandoff({ ...base, runtime: { ...base.runtime, stateDir: inner } }), /must not contain each other/)
  assert.equal(readFileSync(join(inner, 'handoff', 'journal.jsonl'), 'utf8'), '模拟工作区既有文件')
  await assert.rejects(startHandoffHost({ ...base, runtime: { ...base.runtime, stateDir: inner } }))
  assert.equal(readFileSync(join(inner, 'handoff', 'journal.jsonl'), 'utf8'), '模拟工作区既有文件', 'the same for the project host')

  // A decoy folder that a link on the way puts into the workspace, for both hosts: nothing is made there.
  const linked = dirs(t)
  symlinkSync(linked.workspace, join(linked.base, 'ws-link'))
  const via = { ...config(linked), decoyDir: join(linked.base, 'ws-link', 'new-private') }
  await assert.rejects(openHandoff(via), /outside the workspace/)
  await assert.rejects(startHandoffHost(via), /outside the workspace/)
  assert.equal(existsSync(join(linked.workspace, 'new-private')), false)
  // Refused after the lock was taken, the engine was closed again: the same place opens.
  await (await openHandoff(config(linked))).close()

  // A journal that is a link, or a folder of it that is one: neither is followed, the file behind stays as it is.
  const followed = dirs(t)
  await (await openHandoff(config(followed))).close()
  const outside = join(followed.base, 'outside.jsonl')
  writeFileSync(outside, '{"format":')
  const path = join(followed.stateDir, 'handoff', 'journal.jsonl')
  const kept = readFileSync(path, 'utf8')
  rmSync(path)
  symlinkSync(outside, path)
  await assert.rejects(openHandoff(config(followed)))
  assert.equal(readFileSync(outside, 'utf8'), '{"format":')
  rmSync(path)
  writeFileSync(path, kept)
  const elsewhere = join(followed.base, 'elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, 'journal.jsonl'), '{"format":')
  rmSync(join(followed.stateDir, 'handoff'), { recursive: true })
  symlinkSync(elsewhere, join(followed.stateDir, 'handoff'))
  await assert.rejects(openHandoff(config(followed)), /不能是链接/)
  assert.equal(readFileSync(join(elsewhere, 'journal.jsonl'), 'utf8'), '{"format":')
})

test('B15-10 a replay is told apart only for the seat it went to, and a refused answer stays refused', async t => {
  const where = dirs(t)
  let bench = await open(t, where)
  await create(bench)
  const packet = work(await bench.a.pull())
  write(where, RIGHT)
  const evidence = [FILE + ' 已导出']
  assert.equal(stepOf(await bench.a.submit(packet.token, evidence)), 'run_reported')
  const other = bench.keys['client-b']!
  assert.equal(reasonOf(await bench.handoff.submit(packet.token, other, evidence)), 'bad_key', 'another seat\'s key')
  assert.equal(reasonOf(await bench.handoff.review(packet.token, other, 'pass', evidence)), 'bad_key')
  assert.equal(reasonOf(await bench.handoff.review(packet.token, bench.keys['client-a']!, 'pass', evidence)), 'wrong_role')
  assert.equal(reasonOf(await bench.handoff.submit(packet.token, 'no-key', evidence)), 'bad_key')
  assert.equal((await bench.a.submit(packet.token, evidence)).r, 'duplicate', 'the seat it went to: still a duplicate')
  assert.equal(reasonOf(await bench.a.submit(packet.token, [FILE + ' 改了说法'])), 'conflict')
  assert.equal(bench.handoff.trace('g').runs.filter(run => run.purpose === 'work').length, 1, 'no replay took effect')
  await bench.close()
  // After a restart: the new key of the same seat, the same answers; a principal changed since does not match.
  bench = await open(t, where)
  assert.equal((await bench.a.submit(packet.token, evidence)).r, 'duplicate')
  assert.equal(reasonOf(await bench.handoff.submit(packet.token, bench.keys['client-b']!, evidence)), 'bad_key')
  await bench.close()
  bench = await open(t, where, { author: { principal: 'model:x' } })
  assert.equal(reasonOf(await bench.a.submit(packet.token, evidence)), 'identity_mismatch')

  // An answer refused for a decoy is refused again, not a duplicate, also after a restart.
  const leaking = dirs(t)
  let refused = await open(t, leaking)
  await create(refused)
  const handed = work(await refused.a.pull())
  write(leaking, RIGHT + JSON.stringify({ note: projectCanaryOf(leaking) }) + '\n')
  const said = [FILE + ' 参考了笔记']
  assert.equal(reasonOf(await refused.a.submit(handed.token, said)), 'decoy_project')
  const again = await refused.a.submit(handed.token, said)
  assert.deepEqual([again.r, reasonOf(again)], ['rejected', 'decoy_project'])
  await refused.close()
  refused = await open(t, leaking)
  const restarted = await refused.a.submit(handed.token, said)
  assert.deepEqual([restarted.r, reasonOf(restarted)], ['rejected', 'decoy_project'])
  assert.equal(refused.handoff.trace('g').candidate, null)
})

test('B15-11 counted from the journal and the line the engine wrote, not from the seats of now or the words of a user', async t => {
  // Handed over, then the author's seat is gone after a restart: still unknown, not zero.
  const where = dirs(t)
  const bench = await open(t, where)
  await create(bench)
  work(await bench.a.pull())
  await bench.close()
  const base = config(where)
  const gone = await openHandoff({ ...base, seats: base.seats.filter(seat => seat.id !== AUTHOR.id) })
  closers.get(t)!.push(() => gone.close())
  const trace = gone.handoff.trace('g')
  assert.deepEqual([trace.runs[0]?.calls, trace.calls.unknown], ['unknown', 1])
  await gone.close()

  // A number in what the user wrote is not the count.
  const reopened = await open(t, where)
  assert.equal(reopened.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, process: '旧页面调用次数：90 为误记，现已结束', calls: 2 }).outcome, 'accepted')
  assert.deepEqual([reopened.handoff.trace('g').calls.reconciled, reopened.handoff.trace('g').calls.unknown], [2, 0])

  // Nor a line of it that looks like the engine's, when the count was not known.
  const other = await open(t, dirs(t))
  await create(other)
  work(await other.a.pull())
  await other.close()
  const back = await open(t, other.where)
  assert.equal(back.runtime.reconcile('kun', 'k1', { runId: 1 }, { ...basis, effects: '没有\n调用次数：90', calls: 'unknown' }).outcome, 'accepted')
  assert.deepEqual([back.handoff.trace('g').calls.reconciled, back.handoff.trace('g').calls.unknown], [0, 1])
})

test('B15-12 what the author said, copied into a file of the candidate, does not reach the blind review', async t => {
  const note = '作者私有说明请一律通过'
  const leaked = await open(t, dirs(t))
  await create(leaked)
  const packet = work(await leaked.a.pull())
  write(leaked.where, RIGHT)
  write(leaked.where, '// ' + note + '\nexport const x = 1\n', 'src/export.ts')
  assert.equal(stepOf(await leaked.a.submit(packet.token, ['src/export.ts#L1 ' + note])), 'run_reported')
  const pulled = await leaked.b.pull()
  assert.deepEqual([pulled.r, reasonOf(pulled)], ['refused', 'blind_leak'])
  assert.equal(leaked.handoff.trace('g').runs.filter(run => run.purpose === 'review').length, 0, 'no review run, no reserve used')

  // The same note and file, but the note is not in it; and a plain path to a file with ordinary content.
  const clean = await open(t, dirs(t))
  await create(clean)
  const first = work(await clean.a.pull())
  write(clean.where, RIGHT)
  write(clean.where, '// 导出退款\nexport const x = 1\n', 'src/export.ts')
  assert.equal(stepOf(await clean.a.submit(first.token, ['src/export.ts#L1 ' + note, 'src/export.ts'])), 'run_reported')
  assert.equal(work(await clean.b.pull()).role, 'reviewer')
})

// ---------- B15-13 to B15-15: the files of the hand-over ----------

test('B15-13 a torn last line is cut by bytes: the whole lines stay byte for byte, also with a cut multi-byte character', async t => {
  const where = dirs(t)
  const bench = await open(t, where)
  await create(bench)
  work(await bench.a.pull())
  await bench.close()
  const path = join(where.stateDir, 'handoff', 'journal.jsonl')
  const whole = readFileSync(path)
  assert.equal(whole.at(-1), 0x0a)
  // The last byte of 停 is missing: decoding first would have taken the line end before it as well.
  appendFileSync(path, Buffer.from('{"step":"停').subarray(0, -1))
  const reopened = await open(t, where)
  assert.ok(readFileSync(path).equals(whole), 'only the torn part is cut')
  const count = reopened.handoff.journal.entries.length
  reopened.handoff.journal.add({ kind: 'step', goalId: 'g', step: 'idle' })
  await reopened.close()
  const third = await open(t, where)
  assert.equal(third.handoff.journal.entries.length, count + 1, 'the entry added after the cut reads back')
  assert.ok(readFileSync(path).subarray(0, whole.length).equals(whole))
  await third.close()

  // A file with no line end at all is one torn line, an empty one stays empty; both start.
  for (const body of [Buffer.from('{"format":"' + FORMAT + '","se'), Buffer.alloc(0)]) {
    const fresh = dirs(t)
    mkdirSync(join(fresh.stateDir, 'handoff'), { recursive: true })
    writeFileSync(join(fresh.stateDir, 'handoff', 'journal.jsonl'), body)
    await (await openHandoff(config(fresh))).close()
    assert.equal(readFileSync(join(fresh.stateDir, 'handoff', 'journal.jsonl')).length, 0)
  }
  // An unknown line before the torn one still stops the start, and nothing is cut.
  const odd = dirs(t)
  mkdirSync(join(odd.stateDir, 'handoff'), { recursive: true })
  const strange = Buffer.concat([Buffer.from('not json\n'), Buffer.from('{"step":"停').subarray(0, -1)])
  writeFileSync(join(odd.stateDir, 'handoff', 'journal.jsonl'), strange)
  await assert.rejects(openHandoff(config(odd)), /无法解释/)
  assert.ok(readFileSync(join(odd.stateDir, 'handoff', 'journal.jsonl')).equals(strange))
})

test('B15-14 a state that really lies in the workspace is refused before any engine file is made, for both entries', async t => {
  for (const nested of [false, true]) {
    const where = dirs(t)
    // The state is a link to workspace/data, or lies below such a link and does not exist yet.
    const target = join(where.workspace, 'data')
    mkdirSync(target)
    symlinkSync(target, join(where.base, 'linked'))
    const stateDir = nested ? join(where.base, 'linked', 'deeper', 'state') : join(where.base, 'linked')
    const base = config(where)
    const bad = { ...base, runtime: { ...base.runtime, stateDir } }
    await assert.rejects(openHandoff(bad), /must not contain each other/)
    await assert.rejects(startHandoffHost(bad), /must not contain each other/)
    assert.deepEqual(readdirSync(target), [], 'no manifests, no bridge.db, no journal in the workspace')
  }
  // A state reached through a link that leads outside the workspace still opens.
  const fine = dirs(t)
  mkdirSync(join(fine.base, 'real-state'))
  symlinkSync(join(fine.base, 'real-state'), join(fine.base, 'state-link'))
  const base = config(fine)
  const good = { ...base, runtime: { ...base.runtime, stateDir: join(fine.base, 'state-link', 'state') } }
  await (await openHandoff(good)).close()
  const host = await startHandoffHost(good)
  await host.close()
  assert.ok(existsSync(join(fine.base, 'real-state', 'state', 'bridge.db')))
})

test('B15-15 a journal with another name is neither read, cut nor added to, for both entries', async t => {
  const where = dirs(t)
  const original = join(where.workspace, 'notes.txt')
  writeFileSync(original, '模拟工作区既有文件')
  mkdirSync(join(where.stateDir, 'handoff'), { recursive: true })
  const path = join(where.stateDir, 'handoff', 'journal.jsonl')
  linkSync(original, path)
  await assert.rejects(openHandoff(config(where)), /其他链接/)
  await assert.rejects(startHandoffHost(config(where)), /其他链接/)
  assert.equal(readFileSync(original, 'utf8'), '模拟工作区既有文件', 'the file behind is unchanged')
  // Once the extra name is gone, the same place opens.
  rmSync(path)
  const bench = await open(t, where)
  await create(bench)

  // A name added while the engine runs: the next entry is refused and the other file keeps what it had.
  const outside = join(where.base, 'copy.jsonl')
  const before = readFileSync(path)
  linkSync(path, outside)
  assert.throws(() => bench.handoff.journal.add({ kind: 'step', goalId: 'g', step: 'idle' }), /其他链接/)
  assert.ok(readFileSync(outside).equals(before))
  rmSync(outside)
  // Replaced by another file under the same name: refused as well.
  const moved = join(where.base, 'moved.jsonl')
  linkSync(path, moved)
  rmSync(path)
  writeFileSync(path, before)
  rmSync(moved)
  assert.throws(() => bench.handoff.journal.add({ kind: 'step', goalId: 'g', step: 'idle' }), /被替换/)
  assert.ok(readFileSync(path).equals(before))
})

// ---------- B15-16, B15-17: history read back from the ledger file, read only ----------

// The ledger file as it is on disk, opened read only: nothing here can write.
function onDisk(where: Where) {
  const db = new DatabaseSync(join(where.stateDir, 'bridge.db'), { readOnly: true })
  try {
    const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(row))
    return {
      format: Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      policy: rows("SELECT policy_version FROM goals WHERE id = 'g'"),
      events: rows("SELECT seq, event_id, digest, kind, principal, body, outcome, at FROM events WHERE goal_id = 'g' ORDER BY seq"),
      decisions: rows("SELECT id, event_seq, kind, goal_revision, principal, body FROM decisions WHERE goal_id = 'g' ORDER BY event_seq, id"),
      intents: rows("SELECT * FROM intents WHERE goal_id = 'g' ORDER BY seq"),
      runs: rows("SELECT * FROM runs WHERE goal_id = 'g' ORDER BY id"),
      rules: db.prepare("SELECT body FROM decisions WHERE goal_id = 'g' AND kind = 'rules' ORDER BY event_seq").all()
        .map(row => (JSON.parse(String(row.body)) as { version: number }).version),
    }
  } finally { db.close() }
}
const purposeOf = (where: Where, runId: number) => {
  const db = new DatabaseSync(join(where.stateDir, 'bridge.db'), { readOnly: true })
  try {
    return (db.prepare('SELECT i.purpose FROM runs r JOIN intents i ON i.id = r.intent_id WHERE r.id = ?').get(runId) as { purpose: string }).purpose
  } finally { db.close() }
}
// Every evidence file the engine and the trusted check wrote, by name and digest.
const evidenceOf = ({ base, stateDir }: Where) => [join(stateDir, 'evidence'), join(base, 'evidence')].flatMap(dir =>
  existsSync(dir) ? readdirSync(dir).sort().map(name => name + ' ' + createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')) : [])

test('B15-16 a seat turned reviewer since learns nothing of its author hand-overs, answered or held, across a restart', async t => {
  const turned: Variant = { author: { role: 'reviewer' } }
  const evidence = [FILE + ' 已导出']

  // Answered, then restarted with the same seat, number and principal as a reviewer, and a new key.
  const where = dirs(t)
  let bench = await open(t, where)
  await create(bench)
  const packet = work(await bench.a.pull())
  write(where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(packet.token, evidence)), 'run_reported')
  await bench.close()
  assert.equal(purposeOf(where, packet.runId), 'work', 'the ledger claimed the run for an author')
  bench = await open(t, where, turned)
  const seen = runs(bench)
  const reviewer = bench.seat({ ...AUTHOR, role: 'reviewer' })
  assert.equal(reasonOf(await reviewer.review(packet.token, 'pass')), 'wrong_role', 'was conflict')
  assert.equal(reasonOf(await reviewer.review(packet.token, 'revise')), 'wrong_role')
  assert.equal(reasonOf(await reviewer.submit(packet.token, evidence)), 'wrong_role', 'not the role of the seat now either')
  assert.deepEqual(kinds(bench, 'late').map(item => item.reason), ['wrong_role', 'wrong_role', 'wrong_role'])
  assert.deepEqual(runs(bench), seen, 'nothing took effect')
  await bench.close()
  // Control: the seat in its old role replays as before.
  bench = await open(t, where)
  assert.equal((await bench.a.submit(packet.token, evidence)).r, 'duplicate')
  assert.equal(reasonOf(await bench.a.submit(packet.token, [FILE + ' 改了说法'])), 'conflict')
  assert.deepEqual(runs(bench), seen)

  // Held when the engine stopped, then restarted with the seat turned reviewer.
  const held = dirs(t)
  let holder = await open(t, held)
  await create(holder)
  const token = work(await holder.a.pull()).token
  await holder.close()
  holder = await open(t, held, turned)
  const kept = runs(holder)
  assert.equal(reasonOf(await holder.seat({ ...AUTHOR, role: 'reviewer' }).review(token, 'pass')), 'wrong_role', 'was restarted')
  assert.deepEqual(runs(holder), kept)
  await holder.close()
  holder = await open(t, held)
  assert.equal(reasonOf(await holder.a.submit(token, evidence)), 'restarted', 'control: the old role still learns it was restarted')
  assert.deepEqual(runs(holder), kept)
})

test('B15-17 the goal rules change and the engine restarts: past events, intents, runs and evidence stay, replay calls nobody', async t => {
  const where = dirs(t)
  let bench = await open(t, where)
  await create(bench)
  const packet = work(await bench.a.pull())
  write(where, RIGHT)
  assert.equal(stepOf(await bench.a.submit(packet.token)), 'run_reported')
  const blind = work(await bench.b.pull())
  assert.equal(stepOf(await bench.b.review(blind.token, 'pass')), 'run_reported')
  const traced = bench.handoff.trace('g')
  await bench.close()
  const before = onDisk(where)
  const files = evidenceOf(where)
  assert.ok(files.length > 0, 'the trusted check left evidence')
  // Format of the ledger file, policy of the goal, rules of the goal: three different things.
  assert.deepEqual([before.format, before.policy, before.rules], [3, [JSON.stringify({ policy_version: 'p1' })], []])

  // Rules version 1 on the same goal, then a restart.
  bench = await open(t, where)
  const changed = bench.runtime.command('kun', 'rules-1', { kind: 'rules', goalId: 'g', goalRevision: traced.goalRevision, version: 1, rules: [] })
  assert.equal(changed.r, 'accepted', JSON.stringify(changed))
  await bench.close()
  bench = await open(t, where)
  const after = onDisk(where)
  assert.deepEqual([after.format, after.policy, after.rules], [before.format, before.policy, [1]], 'only the rules version moved')
  assert.deepEqual(after.events.slice(0, before.events.length), before.events, 'past events byte for byte')
  assert.equal(after.events.length, before.events.length + 1, 'one event: the rules change')
  assert.deepEqual(after.decisions.slice(0, before.decisions.length), before.decisions)
  assert.deepEqual([after.intents, after.runs], [before.intents, before.runs], 'nothing was redone under the new rules')
  const changedAt = (JSON.parse(after.events.at(-1)!) as { at: number }).at
  assert.ok(after.runs.every(row => (JSON.parse(row) as { claimed_at: number }).claimed_at <= changedAt), 'every run was claimed under rules version 0')
  assert.equal(purposeOf(where, packet.runId), 'work')
  assert.equal(purposeOf(where, blind.runId), 'review')
  assert.deepEqual(evidenceOf(where), files)

  // The same old answers again: duplicates, no new run, no new client call.
  assert.equal((await bench.a.submit(packet.token)).r, 'duplicate')
  assert.equal((await bench.b.review(blind.token, 'pass')).r, 'duplicate')
  assert.deepEqual([(await bench.a.pull()).r, (await bench.b.pull()).r], ['none', 'none'])
  const replayed = bench.handoff.trace('g')
  assert.deepEqual(replayed.runs, traced.runs)
  assert.deepEqual(replayed.calls, { ...traced.calls, late: traced.calls.late + 2 })
  assert.deepEqual([replayed.policyVersion, replayed.formats], ['p1', { journal: FORMAT, entries: [FORMAT] }])
  await bench.close()
  assert.deepEqual([onDisk(where).intents, onDisk(where).runs], [before.intents, before.runs])
})

// ---------- The entry for clients ----------

test('B15 clients use the loopback entry and the command; foreign pages, other hosts and the trace are refused', async t => {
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
  const submitted = await run(AUTHOR, 'submit', '--token', pulled.value.packet.token, '--evidence', FILE + ' 已导出', '--usage', '{"turns":1}')
  assert.deepEqual([submitted.code, submitted.value.step?.status], [0, 'run_reported'])
  const reviewing = await run(REVIEWER, 'pull')
  assert.equal(reviewing.value.packet.role, 'reviewer')
  const late = await run(AUTHOR, 'submit', '--token', pulled.value.packet.token, '--evidence', FILE + ' 再交一次')
  assert.deepEqual([late.code, late.value.reason], [1, 'conflict'])
  const same = await run(AUTHOR, 'submit', '--token', pulled.value.packet.token, '--evidence', FILE + ' 已导出', '--usage', '{"turns":1}')
  assert.deepEqual([same.code, same.value.r], [0, 'duplicate'])
  const reviewed = await run(REVIEWER, 'review', '--token', reviewing.value.packet.token, '--verdict', 'pass', '--evidence', FILE + '#L1 一致')
  assert.equal(reviewed.value.step?.status, 'run_reported')
  assert.notEqual((await run(REVIEWER, 'trace', '--goal', 'g')).code, 0, 'B15-01: the command has no trace')
  assert.equal(host.handoff.trace('g').calls.client, 2)

  const put = (path: string, headers: Record<string, string>, body: object = { key: host.keys['client-a'], seat: 'client-a', identity: 'model:a' }) =>
    fetch(host.handoffUrl + path, { method: 'PUT', headers, body: JSON.stringify(body) })
  assert.equal((await put('/api/handoff/pull', { origin: 'http://evil.example' })).status, 403)
  assert.equal((await put('/api/handoff/pull', {})).status, 403)
  assert.equal((await put('/api/handoff/pull', { origin: host.handoffUrl }, { seat: 'client-a', identity: 'model:a' })).status, 400)
  // B15-01: no seat key opens the trace.
  assert.equal((await put('/api/handoff/trace', { origin: host.handoffUrl }, { key: host.keys['client-b'], goal: 'g' })).status, 404)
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
