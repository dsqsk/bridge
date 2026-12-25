import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROPOSAL_SCHEMA, type Participant, type Stance } from '../src/core/discussion.ts'
import { discuss, type Discussion } from '../src/discuss.ts'
import { blindSheet, compare, exposed, readMarks } from '../src/experiment.ts'

function reviewer(id: string, found: string[], stances: Record<string, Stance>, prompts: string[] = []): Participant {
  return {
    id, family: id, async check() {},
    async ask(prompt, schema) {
      prompts.push(prompt)
      if (schema === PROPOSAL_SCHEMA) return { position: 'p', claims: found.map(text => ({ text, basis: 'b' })), unknowns: [] }
      return { position: 'p', changed: false, responses: Object.entries(stances).map(([claim, stance]) => ({ claim, stance, reason: 'r' })) }
    },
  }
}

async function review(t: { after(fn: () => unknown): void }, prompts: string[] = []): Promise<Discussion> {
  const outputDir = await mkdtemp(join(tmpdir(), 'bridge-experiment-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))
  const { discussion } = await discuss({
    question: '材料', kind: 'review', outputDir,
    participants: [
      reviewer('one', ['空指针', '误报'], { B1: 'agree' }, prompts),
      reviewer('two', ['同一个空指针'], { A1: 'agree', A2: 'disagree' }),
      reviewer('three', [], { A1: 'agree', A2: 'unsure', B1: 'agree' }),
    ],
  })
  return discussion
}

const fill = (sheet: string, verdict: (text: string) => string) =>
  sheet.replace(/判定：\n  - 问题：(.*)/g, (_, text) => '判定：' + verdict(text) + '\n  - 问题：' + text)

test('a review may report nothing, and is asked not to invent findings', async t => {
  const prompts: string[] = []
  const discussion = await review(t, prompts)
  assert.equal(discussion.status, 'complete')
  assert.match(prompts[0]!, /不要凑数/)
})

test('the sheet hides authors, claim IDs and stances', async t => {
  const sheet = blindSheet(await review(t))
  assert.equal(sheet.match(/判定：$/gm)?.length, 3)
  assert.ok(!/one|two|three|A1|B1|agree|同意|反对/.test(sheet))
})

test('counts distinct problems for one agent, the discussion and the agreed part', async t => {
  const discussion = await review(t)
  const result = compare(discussion, readMarks(fill(blindSheet(discussion), text => text.includes('空指针') ? 'P1' : 'x')))
  assert.deepEqual(result.single['one'], { problems: ['P1'], wrong: 1, minor: 0, shown: 2 })
  assert.deepEqual(result.single['three'], { problems: [], wrong: 0, minor: 0, shown: 0 })
  assert.deepEqual(result.bridge, { problems: ['P1'], wrong: 1, minor: 0, shown: 3 })
  assert.deepEqual(result.agreed, { problems: ['P1'], wrong: 0, minor: 0, shown: 2 })
})

test('findings that name their author make no blind sheet; clean ones score as blind', async t => {
  const discussion = await review(t)
  assert.deepEqual(exposed(discussion), [])
  assert.equal(compare(discussion, readMarks(fill(blindSheet(discussion), () => 'x'))).blind, true)
  const told = structuredClone(discussion)
  told.seats[1]!.proposal = { ...told.seats[1]!.proposal!, claims: [{ text: '同一个空指针', basis: '我是 two，跑过一遍' }] }
  assert.deepEqual(exposed(told), ['B'])
  assert.throws(() => blindSheet(told), /blind sample/)
  // A sheet made before the screen still scores, but not as a blind sample.
  assert.equal(compare(told, readMarks(fill(blindSheet(discussion), () => 'x'))).blind, false)
})

test('refuses unfinished sheets, foreign marks and incomplete discussions', async t => {
  const discussion = await review(t)
  assert.throws(() => readMarks(blindSheet(discussion)), /not marked/)
  assert.throws(() => compare(discussion, new Map([['000000', 'P1']])), /do not match/)
  assert.throws(() => blindSheet({ ...discussion, status: 'partial' }), /complete/)
})
