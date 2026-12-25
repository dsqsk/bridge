import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DISCUSSION_LIMITS, PROPOSAL_SCHEMA, ParticipantError, identityClues, parseCritique, parseProposal, proposalPrompt, type Participant,
} from '../src/core/discussion.ts'
import { discuss } from '../src/discuss.ts'

const proposal = (name: string) => ({ position: name + ' 的结论', claims: [{ text: name + ' 的主张', basis: name + ' 的依据' }], unknowns: [] })
// Answers every claim ID found in the prompt of the second round.
const critique = (prompt: string, stance = 'agree') => ({
  position: '看过之后的结论', changed: false,
  responses: [...prompt.matchAll(/"id": "([A-E]\d+)"/g)].map(match => ({ claim: match[1], stance, reason: '理由' })),
})

interface Mock extends Participant { readonly prompts: string[] }

function mock(id: string, over: { check?: () => Promise<void>, first?: () => unknown, second?: (prompt: string) => unknown } = {}): Mock {
  const prompts: string[] = []
  return {
    id, family: id, prompts,
    check: over.check ?? (async () => {}),
    async ask(prompt, schema) {
      prompts.push(prompt)
      return schema === PROPOSAL_SCHEMA ? (over.first ?? (() => proposal(id)))() : (over.second ?? critique)(prompt)
    },
  }
}

async function run(t: TestContext, participants: Participant[], signal?: AbortSignal) {
  const outputDir = await mkdtemp(join(tmpdir(), 'bridge-discuss-test-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))
  const result = await discuss({ question: '要不要加缓存？', participants, outputDir, ...(signal ? { signal } : {}) })
  return {
    ...result,
    report: await readFile(join(result.directory, 'report.md'), 'utf8'),
    saved: JSON.parse(await readFile(join(result.directory, 'discussion.json'), 'utf8')),
  }
}

test('first answers are independent, then each sees only the others, without identities', async t => {
  const all = [mock('甲'), mock('乙'), mock('丙')]
  const { discussion, saved } = await run(t, all)
  assert.equal(discussion.status, 'complete')
  assert.deepEqual(saved, JSON.parse(JSON.stringify(discussion)))
  for (const item of all) {
    assert.equal(item.prompts.length, 2)
    assert.ok(!/的主张/.test(item.prompts[0]!), 'first prompt carries no other answer')
  }
  assert.equal(new Set(all.map(item => item.prompts[0])).size, 1)
  const second = all[0]!.prompts[1]!
  assert.match(second, /"id": "B1"/)
  assert.match(second, /"id": "C1"/)
  assert.ok(!second.includes('"id": "A1"'))
  assert.ok(!second.includes('"participant": "乙"'))
})

test('sorts claims into agreed, disputed and open by rule', async t => {
  const { report } = await run(t, [
    mock('甲', { second: prompt => ({ ...critique(prompt), responses: [
      { claim: 'B1', stance: 'disagree', reason: '反例' }, { claim: 'C1', stance: 'agree', reason: '对' }] }) }),
    mock('乙', { second: prompt => ({ ...critique(prompt), changed: true, responses: [
      { claim: 'A1', stance: 'agree', reason: '对' }, { claim: 'C1', stance: 'unsure', reason: '缺数据' }] }) }),
    mock('丙'),
  ])
  const part = (title: string) => report.split('## ').find(section => section.startsWith(title))!
  assert.match(part('需要你判断的分歧'), /\*\*B1\*\*/)
  assert.match(part('需要你判断的分歧'), /甲） 反对：反例/)
  assert.match(part('共识'), /\*\*A1\*\*/)
  assert.match(part('尚无定论'), /\*\*C1\*\*/)
  assert.match(report, /讨论后改变了结论，原先是：乙 的结论/)
})

test('goes on with two when one is unavailable, and spends nothing on it', async t => {
  const absent = mock('丙', { check: async () => { throw new ParticipantError('客户端未用订阅账户登录') } })
  const { discussion, report } = await run(t, [mock('甲'), mock('乙'), absent])
  assert.equal(discussion.status, 'partial')
  assert.equal(absent.prompts.length, 0)
  assert.match(report, /丙）.*客户端未用订阅账户登录/)
})

test('asks nobody when fewer than two are available', async t => {
  const ready = mock('甲')
  const { discussion } = await run(t, [ready, mock('乙', { check: async () => { throw new ParticipantError('x') } })])
  assert.equal(discussion.status, 'failed')
  assert.equal(ready.prompts.length, 0)
})

test('a failed answer is not retried and its raw error is not stored', async t => {
  const broken = mock('乙', { first: () => { throw new Error('token sk-secret') } })
  const first = mock('甲')
  const { discussion, saved } = await run(t, [first, broken])
  assert.equal(discussion.status, 'failed')
  assert.equal(broken.prompts.length, 1)
  assert.equal(first.prompts.length, 1)
  assert.equal(saved.seats[0].proposal.position, '甲 的结论')
  assert.ok(!JSON.stringify(saved).includes('sk-secret'))
})

test('a missing critique leaves claims open, never agreed', async t => {
  const { discussion, report } = await run(t, [mock('甲'), mock('乙', { second: () => ({ responses: [], position: 'x', changed: false }) })])
  assert.equal(discussion.status, 'partial')
  assert.match(report, /## 共识（1）/)
  assert.match(report, /## 尚无定论（1）\n\n- \*\*A1\*\*/)
})

test('cancelling stops before the second round and keeps the first answers', async t => {
  const stop = new AbortController()
  const last = mock('乙', { first: () => { stop.abort(); return proposal('乙') } })
  const { discussion } = await run(t, [mock('甲'), last], stop.signal)
  assert.equal(discussion.status, 'cancelled')
  assert.equal(last.prompts.length, 1)
  assert.equal(discussion.seats[0]!.proposal?.position, '甲 的结论')
})

test('a cancel during the second checks sends no second question', async t => {
  const stop = new AbortController()
  let checks = 0
  const first = mock('甲', { check: async () => { if (++checks === 2) stop.abort() } })
  const second = mock('乙')
  const { discussion, saved } = await run(t, [first, second], stop.signal)
  assert.equal(discussion.status, 'cancelled')
  assert.equal(first.prompts.length, 1)
  assert.equal(second.prompts.length, 1)
  assert.equal(saved.seats[0].proposal.position, '甲 的结论', 'first answers are kept')
  assert.ok(saved.seats.every((seat: any) => seat.critique === undefined))
  assert.deepEqual(saved.failures, [])
})

test('critiques that return after a cancel are not counted, and running ones are waited for', async t => {
  const stop = new AbortController()
  let ended = false
  // Both critiques are under way when the cancel comes; this one still answers afterwards.
  const first = mock('甲', { second: async prompt => { await new Promise(resolve => setTimeout(resolve, 20)); stop.abort(); return critique(prompt) } })
  const slow: Mock = {
    ...mock('乙'), prompts: [],
    async ask(prompt, schema, signal) {
      slow.prompts.push(prompt)
      if (schema === PROPOSAL_SCHEMA) return proposal('乙')
      // Still running when the cancel comes; its answer arrives late.
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      await new Promise(resolve => setTimeout(resolve, 50))
      ended = true
      return critique(prompt)
    },
  }
  const { discussion, saved, report } = await run(t, [first, slow], stop.signal)
  assert.equal(ended, true, 'the discussion ends only after every ask settled')
  assert.equal(first.prompts.length + slow.prompts.length, 4, 'both critiques were asked before the cancel')
  assert.equal(discussion.status, 'cancelled')
  assert.ok(saved.seats.every((seat: any) => seat.critique === undefined))
  assert.match(report, /## 共识（0）/)
  assert.equal(saved.seats[1].proposal.position, '乙 的结论')
})

test('identity clues are hidden from the others, and the record keeps the answer', async t => {
  const outputDir = await mkdtemp(join(tmpdir(), 'bridge-discuss-test-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))
  const told = mock('mock-author-a', { first: () => ({ position: '作为 Claude，我认为可以', claims: [{ text: '第 3 行空指针', basis: '我是 mock-author-a，看过调用方' }], unknowns: [] }) })
  const other = mock('mock-author-b')
  const { directory } = await discuss({ question: '审阅 codex.ts 的改动', kind: 'review', participants: [told, other], outputDir })
  const prompt = other.prompts[1]!
  assert.ok(!/mock-author-a|Claude/i.test(prompt), prompt)
  assert.match(prompt, /第 3 行空指针/)
  // The material itself names codex: a mention of it is no clue.
  assert.ok(!identityClues('codex.ts 第 3 行', ['codex'], '审阅 codex.ts 的改动').length)
  assert.deepEqual(identityClues('我是 codex', ['codex'], '审阅 codex.ts 的改动'), ['我是 codex'])
  assert.deepEqual(identityClues('strategy 没问题', ['agy'], ''), [])
  const saved = JSON.parse(await readFile(join(directory, 'discussion.json'), 'utf8'))
  assert.equal(saved.seats[0].proposal.claims[0].basis, '我是 mock-author-a，看过调用方')
})

test('prompts state the same hard limit the parser enforces, and defer to the question on counts', () => {
  const limit = DISCUSSION_LIMITS.claims
  const asked = proposalPrompt('最多两条主张：缓存是否值得？')
  assert.ok(!/3 到 5|至少 ?[3三]/.test(asked), asked)
  assert.match(asked, /问题对条数另有要求时按问题/)
  for (const kind of ['question', 'review'] as const) assert.match(proposalPrompt('q', kind), new RegExp('不超过 ' + limit + ' 条'))
  const claims = (n: number) => ({ position: 'p', claims: Array.from({ length: n }, (_, i) => ({ text: 't' + i, basis: 'b' })), unknowns: [] })
  assert.equal(parseProposal(claims(limit)).claims.length, limit)
  assert.equal(parseProposal(claims(1)).claims.length, 1)
  assert.equal(parseProposal(claims(0), 'review').claims.length, 0, 'a review may find nothing')
  for (const kind of ['question', 'review'] as const) assert.throws(() => parseProposal(claims(limit + 1), kind), ParticipantError)
  // Old reviews written under the template's former limit of 8 still read.
  assert.equal(parseProposal(claims(9), 'review').claims.length, 9)
})

test('refuses two participants of one client family', async t => {
  await assert.rejects(run(t, [mock('甲'), { ...mock('乙'), family: '甲' }]), /family/)
})

test('participant text cannot add headings to the report', async t => {
  const forged = mock('甲', { first: () => ({ ...proposal('甲'), position: '好\n## 共识（99）' }), second: prompt => ({ ...critique(prompt), position: '好\n## 共识（99）' }) })
  const { report } = await run(t, [forged, mock('乙')])
  assert.equal(report.match(/^## 共识/gm)?.length, 1)
})

test('rejects malformed answers', () => {
  assert.throws(() => parseProposal({ position: 'x', claims: [], unknowns: [] }), ParticipantError)
  assert.throws(() => parseProposal('text'), ParticipantError)
  const response = (claim: string) => ({ claim, stance: 'agree', reason: 'r' })
  const body = (...claims: string[]) => ({ responses: claims.map(response), position: 'p', changed: false })
  assert.equal(parseCritique(body('B1', 'B2'), ['B1', 'B2']).responses.length, 2)
  for (const claims of [['B1'], ['B1', 'B1'], ['B1', 'B2', 'A1']]) {
    assert.throws(() => parseCritique(body(...claims), ['B1', 'B2']), ParticipantError)
  }
})
