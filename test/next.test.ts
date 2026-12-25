import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DISCUSSION_LIMITS, outcomes } from '../src/core/discussion.ts'
import { NotBegun } from '../src/discuss.ts'
import { DiscussionLedger } from '../src/discussion-ledger.ts'
import { nativeLauncher, nextTask } from '../src/next.ts'
import { openDatabase } from '../src/store.ts'

const long = '长'.repeat(4000)
const seats = [
  { name: 'A', proposal: { position: '先测', claims: [{ text: '先测更省', basis: 'b' }], unknowns: ['额度'] },
    critique: { responses: [], position: '仍然先测', changed: false } },
  { name: 'B', proposal: { position: '先做', claims: [], unknowns: [] },
    critique: { responses: [{ claim: 'A1', stance: 'disagree' as const, reason: '测不出来' }], position: '先做', changed: false } },
]
const base = { question: '下一步做什么？', seats, outcomes: outcomes(seats) }

test('the task carries the adopted conclusion, the note and the objections to it', () => {
  const task = nextTask({ ...base, decision: { choice: 'A', note: '一周内' } })!
  for (const text of [task.question, task.brief]) for (const part of ['仍然先测', '一周内', '测不出来', '下一步做什么？']) assert.ok(text.includes(part), part)
  assert.ok(task.brief.includes('额度'))
  assert.ok(!nextTask({ ...base, decision: { choice: 'B', note: '' } })!.brief.includes('测不出来'))
})

test('adopting nobody needs a direction in the note', () => {
  assert.equal(nextTask({ ...base, decision: { choice: 'none', note: '' } }), undefined)
  assert.match(nextTask({ ...base, decision: { choice: 'none', note: '先休息' } })!.question, /先休息/)
})

test('the longest record still fits the question limit, and says what was cut', () => {
  const full = seats.map(seat => ({ ...seat, critique: { ...seat.critique, position: long, responses: seat.critique.responses.map(item => ({ ...item, reason: long })) } }))
  const task = nextTask({ question: long + long, seats: full, outcomes: outcomes(full), decision: { choice: 'A', note: long } })!
  assert.ok(task.question.length <= DISCUSSION_LIMITS.questionChars)
  assert.match(task.question, /已截断/)
})

test('the launcher reports unusable clients, and a run without them begins its reservation and calls nobody', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-next-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const launcher = nativeLauncher(root)
  await assert.rejects(launcher.check(), /discuss\.json/)
  await mkdir(join(root, '.bridge'))
  await writeFile(join(root, '.bridge/discuss.json'), JSON.stringify({ participants: [
    { id: 'one', client: 'claude', executable: join(root, 'missing') }, { id: 'two', client: 'antigravity', model: 'gemini-x', executable: join(root, 'missing') },
  ] }))
  const found = await launcher.check()
  assert.deepEqual(found.map(item => [item.id, item.ready]), [['one', false], ['two', false]])
  const db = openDatabase(join(root, '.bridge', 'discussions.db'))
  t.after(() => db.close())
  const ledger = new DiscussionLedger(db)
  const started = ledger.start('user:local', 'start-0001', { kind: 'question', question: '--live 要不要？' })
  assert.ok(started.r === 'accepted')
  await launcher.run('--live 要不要？', ledger.journal(started.id))
  const [name] = await readdir(join(root, '.bridge/discussions'))
  assert.equal(name, started.id)
  const saved = JSON.parse(await readFile(join(root, '.bridge/discussions', name!, 'discussion.json'), 'utf8'))
  assert.equal(saved.status, 'failed')
  assert.equal(saved.question, '--live 要不要？')
  assert.deepEqual([ledger.read(started.id)!.status, ledger.read(started.id)!.asked], ['failed', 0])
  await assert.rejects(readdir(join(root, '.bridge/raw')))
  // The same reservation again: it was begun, so nothing begins.
  await assert.rejects(launcher.run('--live 要不要？', ledger.journal(started.id)), NotBegun)
})
