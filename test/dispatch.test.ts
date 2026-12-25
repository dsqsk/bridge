import test from 'node:test'
import assert from 'node:assert/strict'
import type { Executor, Work } from '../src/core/executor.ts'
import { accept, cancel, escalate, open, pending, resume, type Result, type Ticket } from '../src/core/review.ts'
import { dispatch, perform } from '../src/dispatch.ts'

const workspace = '/tmp/bridge-b01'
const task = {
  id: 't', goal: '修复导出', criteria: ['空表导出含表头'],
  author: 'author', reviewer: 'reviewer', maxRevisions: 2,
}

type Mock = Executor & { readonly calls: Work[] }
function mock(id: string, outputs: unknown[], capabilities = { readOnly: true, images: true }): Mock {
  const calls: Work[] = []
  return {
    id, capabilities, calls,
    async run(work) {
      calls.push(work)
      if (!outputs.length) throw new Error('Unexpected run')
      return outputs.shift() as Result
    },
  }
}
const live = () => new AbortController().signal
const submit = (snapshot: string, kind: 'code' | 'design' = 'code') =>
  ({ kind: 'submitted', artifact: { kind, snapshot, evidence: ['diff', 'test.log'] } })
const review = (snapshot: string, verdict: string, evidence = ['test.log#L12']) =>
  ({ kind: 'reviewed', snapshot, verdict, evidence })

async function step(ticket: Ticket, executor: Executor) {
  return accept(ticket, await dispatch({ ticket, executor, workspace, signal: live() }))
}

test('two mock executors complete rework and re-review, one run per dispatch', async () => {
  const author = mock('author', [
    { ...submit('s1'), artifact: { ...submit('s1').artifact, rationale: '作者解释', session: 'sess-1' }, session: 'sess-1' },
    submit('s2'),
  ])
  const reviewer = mock('reviewer', [review('s1', 'revise', ['空表缺表头 test.log#L3']), review('s2', 'pass')])

  let ticket = open(task)
  for (const executor of [author, reviewer, author, reviewer]) {
    const runs = author.calls.length + reviewer.calls.length
    ticket = await step(ticket, executor)
    assert.equal(author.calls.length + reviewer.calls.length, runs + 1)
  }

  assert.equal(ticket.state, 'ready')
  assert.equal(ticket.artifact.snapshot, 's2')
  assert.equal(ticket.revisions, 1)
  assert.deepEqual(ticket.history.map(r => [r.assignmentId, r.executor]),
    [['t/1', 'author'], ['t/2', 'reviewer'], ['t/3', 'author'], ['t/4', 'reviewer']])

  const [first, rework] = author.calls
  assert.deepEqual(first, {
    assignmentId: 't/1', goal: task.goal, criteria: task.criteria, workspace, role: 'author', feedback: [],
  })
  assert.equal(rework?.role, 'author')
  assert.deepEqual(rework?.role === 'author' && rework.feedback, ['空表缺表头 test.log#L3'])
  assert.deepEqual(rework?.role === 'author' && rework.previous,
    { kind: 'code', snapshot: 's1', evidence: ['diff', 'test.log'] })

  // Reviewers see only goal, criteria, workspace and the snapshot's evidence.
  for (const [work, snapshot] of reviewer.calls.map((w, i) => [w, `s${i + 1}`] as const)) {
    assert.deepEqual(work, {
      assignmentId: work.assignmentId, goal: task.goal, criteria: task.criteria, workspace,
      role: 'reviewer', artifact: { kind: 'code', snapshot, evidence: ['diff', 'test.log'] },
    })
    assert.ok(Object.isFrozen(work))
  }
  assert.doesNotMatch(JSON.stringify(reviewer.calls), /sess-1|作者解释/)
  assert.doesNotMatch(JSON.stringify(ticket.history), /sess-1|作者解释/)
})

test('reviewer input drops session and author rationale even if the ticket carries them', async () => {
  const start = open(task)
  const tainted = { ...submit('s1').artifact, rationale: '作者解释', session: 'sess-1' }
  const reviewing = accept(start, { ...pending(start)!, result: { kind: 'submitted', artifact: tainted } as Result })
  const reviewer = mock('reviewer', [review('s1', 'pass')])
  await dispatch({ ticket: reviewing, executor: reviewer, workspace, signal: live() })
  assert.deepEqual(reviewer.calls[0]?.role === 'reviewer' && reviewer.calls[0].artifact,
    { kind: 'code', snapshot: 's1', evidence: ['diff', 'test.log'] })
})

test('wrong executor or role is refused before running', async () => {
  const start = open(task)
  const reviewing = await step(start, mock('author', [submit('s1')]))
  for (const [ticket, executor] of [
    [start, mock('reviewer', [submit('s1')])],
    [reviewing, mock('author', [review('s1', 'pass')])],
    [start, mock('author ', [submit('s1')])],
  ] as const) {
    await assert.rejects(dispatch({ ticket, executor, workspace, signal: live() }), /Wrong executor/)
    assert.equal(executor.calls.length, 0)
  }
})

test('reviewer without enforced read-only is refused', async () => {
  const reviewing = await step(open(task), mock('author', [submit('s1')]))
  const writer = mock('reviewer', [review('s1', 'pass')], { readOnly: false, images: true })
  await assert.rejects(dispatch({ ticket: reviewing, executor: writer, workspace, signal: live() }), /read-only/)
  assert.equal(writer.calls.length, 0)
})

test('design work requires image input for review and rework', async () => {
  const blind = { readOnly: true, images: false }
  const reviewing = await step(open(task), mock('author', [submit('d1', 'design')]))
  const reviewer = mock('reviewer', [review('d1', 'pass')], blind)
  await assert.rejects(dispatch({ ticket: reviewing, executor: reviewer, workspace, signal: live() }), /image/)
  assert.equal(reviewer.calls.length, 0)

  const rework = await step(reviewing, mock('reviewer', [review('d1', 'revise')]))
  const author = mock('author', [submit('d2', 'design')], blind)
  await assert.rejects(dispatch({ ticket: rework, executor: author, workspace, signal: live() }), /image/)
  assert.equal(author.calls.length, 0)

  // Code review does not need images.
  const code = await step(open(task), mock('author', [submit('s1')]))
  assert.equal((await step(code, mock('reviewer', [review('s1', 'pass')], blind))).state, 'ready')
})

test('cancellation before or during a run yields no report', async () => {
  const before = new AbortController()
  before.abort()
  const idle = mock('author', [submit('s1')])
  await assert.rejects(dispatch({ ticket: open(task), executor: idle, workspace, signal: before.signal }),
    { name: 'AbortError' })
  assert.equal(idle.calls.length, 0)

  // The executor observes the signal, but still returns a late result.
  const during = new AbortController()
  let seen: AbortSignal | undefined
  const late: Executor = {
    id: 'author', capabilities: { readOnly: true, images: true },
    async run(_work, signal) {
      seen = signal
      during.abort()
      return submit('s1') as Result
    },
  }
  await assert.rejects(dispatch({ ticket: open(task), executor: late, workspace, signal: during.signal }),
    { name: 'AbortError' })
  assert.equal(seen, during.signal)
})

test('nothing is dispatched for finished, cancelled or blocked tickets', async () => {
  const ready = await step(await step(open(task), mock('author', [submit('s1')])),
    mock('reviewer', [review('s1', 'pass')]))
  const blocked = await step(open(task), mock('author', [{ kind: 'blocked', reason: 'quota' }]))
  for (const ticket of [ready, blocked, cancel(open(task), 'user')]) {
    const executor = mock('author', [submit('s9')])
    await assert.rejects(dispatch({ ticket, executor, workspace, signal: live() }), /No pending/)
    assert.equal(executor.calls.length, 0)
  }
})

test('workspace must be an absolute path', async () => {
  for (const path of ['', '  ', 'relative/dir']) {
    const executor = mock('author', [submit('s1')])
    await assert.rejects(dispatch({ ticket: open(task), executor, workspace: path, signal: live() }), /absolute/)
    assert.equal(executor.calls.length, 0)
  }
})

test('executor output cannot change identity, role or shape of the result', async () => {
  const start = open(task)
  const reviewing = await step(start, mock('author', [submit('s1')]))
  for (const [ticket, id, output] of [
    [start, 'author', review('s1', 'pass')],
    [reviewing, 'reviewer', submit('s2')],
    [reviewing, 'reviewer', review('s1', 'approve')],
    [reviewing, 'reviewer', { ...review('s1', 'pass'), evidence: 'test.log' }],
    [start, 'author', { kind: 'submitted', artifact: { kind: 'video', snapshot: 's1', evidence: ['x'] } }],
    [start, 'author', { kind: 'blocked' }],
    [start, 'author', null],
    [start, 'author', 'pass'],
  ] as const) {
    await assert.rejects(dispatch({ ticket, executor: mock(id, [output]), workspace, signal: live() }), /Invalid result/)
  }

  const report = await dispatch({
    ticket: reviewing, workspace, signal: live(),
    executor: mock('reviewer', [{ ...review('s1', 'pass'), assignmentId: 't/9', executor: 'author', next: 'x' }]),
  })
  assert.deepEqual(report, { assignmentId: 't/2', executor: 'reviewer', result: review('s1', 'pass') })
})

test('executor errors propagate without a report', async () => {
  const failing: Executor = {
    id: 'author', capabilities: { readOnly: true, images: true },
    async run() { throw new Error('process exited 1') },
  }
  await assert.rejects(dispatch({ ticket: open(task), executor: failing, workspace, signal: live() }), /exited/)
  assert.ok(pending(open(task)))
})

// ---------- B12 ----------

async function workOf(ticket: Ticket): Promise<Work> {
  const executor = mock(pending(ticket)!.executor, [{ kind: 'blocked', reason: 'x' }])
  await dispatch({ ticket, executor, workspace, signal: live() })
  return executor.calls[0]!
}

test('T7 the author gets the objections to the version at hand, also after a dispute or a stop', async () => {
  const objections = ['src/export.ts#L3 表头缺失']
  let ticket = await step(open(task), mock('author', [submit('s1')]))
  ticket = await step(ticket, mock('reviewer', [review('s1', 'dispute', objections)]))
  ticket = resume(ticket, { act: 'rework', note: '按审阅意见改' })
  let work = await workOf(ticket)
  assert.ok(work.role === 'author')
  assert.deepEqual(work.feedback, objections)
  assert.deepEqual(work.rulings, [{ from: 'user', act: 'rework', note: '按审阅意见改' }])

  // A blocked and a failed attempt in between hide neither the objections nor what the user decided.
  ticket = resume(await step(ticket, mock('author', [{ kind: 'blocked', reason: 'x' }])), { act: 'retry' })
  ticket = resume(escalate(ticket, 'executor error (Error)'), { act: 'retry', note: '网络已恢复' })
  work = await workOf(ticket)
  assert.ok(work.role === 'author')
  assert.deepEqual(work.feedback, objections)
  assert.deepEqual(work.rulings?.map(item => [item.act, item.note]),
    [['rework', '按审阅意见改'], ['retry', undefined], ['retry', '网络已恢复']])

  // Once the new version is in, both are done with.
  ticket = await step(ticket, mock('author', [submit('s2')]))
  work = await workOf(ticket)
  assert.equal(work.rulings, undefined)
  assert.ok(!JSON.stringify(work).includes(objections[0]!), 'a reviewer does not see the earlier review')
})

test('a blocked result may say why and offer choices; anything else in it is dropped', async () => {
  const asks = [{ text: '用哪种格式？', options: [{ id: 'csv', text: 'CSV' }, { id: 'tsv', text: 'TSV' }] }]
  const run = async (extra: object) => (await dispatch({
    ticket: open(task), workspace, signal: live(), executor: mock('author', [{ kind: 'blocked', reason: 'x', ...extra }]),
  })).result
  assert.deepEqual(await run({}), { kind: 'blocked', reason: 'x' })
  assert.deepEqual(await run({ cause: 'quota', approved: true }), { kind: 'blocked', reason: 'x', cause: 'quota' })
  assert.deepEqual(await run({ cause: 'tradeoff', asks: [{ ...asks[0], approvedBy: 'user:kun' }] }),
    { kind: 'blocked', reason: 'x', cause: 'tradeoff', asks })

  const option = (id: string, text = 'x') => ({ id, text })
  const one = (options: unknown, text = 'x') => ({ cause: 'tradeoff', asks: [{ text, options }] })
  for (const bad of [
    { cause: 'approved' }, { cause: 1 }, { asks }, { cause: 'quota', asks }, { cause: 'tradeoff', asks: [] },
    { cause: 'tradeoff', asks: [asks[0], asks[0], asks[0], asks[0]] }, { cause: 'tradeoff', asks: 'x' },
    one([option('a')]), one(['a', 'b', 'c', 'd', 'e', 'f'].map(id => option(id))), one([option('a'), option('a')]),
    one([option('a'), option(' ')]), one([option('a'), option('b', '')]), one([option('a'), option('b')], ' '),
    one([option('a'), option('b')], 'x'.repeat(501)), one([option('a'), option('b', 'x'.repeat(201))]),
    one([option('a'), option('x'.repeat(41))]),
  ]) await assert.rejects(run(bad), /Invalid result/, JSON.stringify(bad).slice(0, 80))
})

test('work that does not come from a ticket is run under the same rules', async () => {
  const work: Work = { assignmentId: 'run:1', goal: 'g', criteria: ['c'], workspace, role: 'reviewer',
    artifact: { kind: 'code', snapshot: 's1', evidence: ['a.ts'] }, decisions: [{ id: 'd1', question: 'q', choice: 'csv' }] }
  const reviewer = mock('reviewer', [review('s1', 'pass'), submit('s2')])
  assert.deepEqual(await perform(reviewer, work, live()), review('s1', 'pass'))
  assert.deepEqual(reviewer.calls[0]?.decisions, work.decisions)
  await assert.rejects(perform(reviewer, work, live()), /Invalid result/)
  await assert.rejects(perform(mock('x', [], { readOnly: false, images: false }), work, live()), /read-only/)
  await assert.rejects(perform(reviewer, { ...work, workspace: 'here' }, live()), /absolute/)
})
