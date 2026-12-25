import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Executor } from '../src/core/executor.ts'
import { createPolicy } from '../src/policy.ts'
import { createProbe, type CheckSpec, type Sample } from '../src/probe.ts'
import { Runtime } from '../src/runtime.ts'

// Offline demo of B14: two models agree that an export is right, a frozen sample shows that it is not,
// and nobody has to ask the user. Then a sample from the wrong time of day is refused as an answer.
const base = mkdtempSync(join(tmpdir(), 'bridge-demo-'))
const workspace = join(base, 'workspace')
const samples = join(base, 'samples')
mkdirSync(join(workspace, 'src'), { recursive: true })
mkdirSync(samples)
const file = 'src/refunds.jsonl'
writeFileSync(join(workspace, file), '')

const rows = (...items: object[]) => items.map(item => JSON.stringify(item) + '\n').join('')
const drafts = [rows({ id: 'R1', amount: 10 }, { id: 'R2', amount: 25 }), rows({ id: 'R1', amount: 10 }, { id: 'R2', amount: 20 })]
const author: Executor = {
  id: 'mock-author', capabilities: { readOnly: false, images: false },
  async run(work) {
    if (work.role !== 'author') throw new Error('author only')
    console.log('  作者提交，并说导出正确。收到的意见：', work.feedback.join('；') || '无')
    writeFileSync(join(workspace, file), drafts.shift()!)
    return { kind: 'submitted', artifact: { kind: 'code', snapshot: '作者自称的版本号', evidence: [file] } }
  },
}
let reviews = 0
const reviewer: Executor = {
  id: 'mock-reviewer', capabilities: { readOnly: true, images: false },
  async run(work) {
    if (work.role !== 'reviewer') throw new Error('reviewer only')
    reviews++
    return { kind: 'reviewed', snapshot: work.artifact.snapshot, verdict: 'pass', evidence: [file + ' 看起来正确'] }
  },
}

const freeze = (id: string, body: string, window: Sample['window']): Sample => {
  const path = join(samples, id + '.jsonl')
  writeFileSync(path, body)
  return { id, path, sha256: createHash('sha256').update(body).digest('hex'), window, baseline: { cache: 'cold' }, earlier: [] }
}
const day = { from: '2026-12-01T00:00:00+08:00', to: '2026-12-02T00:00:00+08:00' }
const specs: CheckSpec[] = [
  { name: 'refunds', version: 1, candidate: file, samples: ['books'], rule: { kind: 'match', key: 'id', fields: ['amount'] } },
  {
    name: 'peak-slow', version: 1, samples: ['trace'], needs: { window: { from: '2026-12-01T09:00:00+08:00', to: '2026-12-01T11:00:00+08:00' } },
    rule: { kind: 'rows', of: { op: 'p95', field: 'ms' }, compare: '>', value: 200 },
  },
]
const checker = createProbe({
  id: 'probe', specs, evidenceDir: join(base, 'state', 'evidence'),
  samples: [
    freeze('books', rows({ id: 'R1', amount: 10 }, { id: 'R2', amount: 20 }), day),
    freeze('trace', rows({ ms: 40 }, { ms: 55 }), { from: '2026-12-01T02:00:00+08:00', to: '2026-12-01T04:00:00+08:00' }),
  ],
})

let runtime: Runtime | undefined
try {
  console.log('离线演示“可信检查” · 作者和审阅者是模拟的，检查是真的')
  runtime = await Runtime.start({
    stateDir: join(base, 'state'), workspace, allow: ['.'], executors: [author, reviewer],
    project: {
      users: ['demo-user'], checkers: [checker], policyVersion: 'v1',
      principals: { 'mock-author': 'model:a', 'mock-reviewer': 'model:b', probe: 'tool:probe' },
      policies: { v1: createPolicy({ author: author.id, reviewer: reviewer.id, checkers: [checker] }) },
    },
  })
  const created = await runtime.createGoal('demo-user', 'create-1', {
    goalId: 'demo', statement: '导出退款', measurement: { on: 'export' }, authority: { version: 1, holds: [], perms: [] },
    criteria: [{ criterionId: 'refunds', version: 1, required: true, requiredChecks: ['refunds'], confirmation: 'objective', text: '退款与账目一致' }],
    limits: { runs: 10, reserve: { review: 1, acceptance: 1 }, reopen: 2, revisions: 2, branches: 2 },
  })
  if (created.r === 'rejected') throw new Error('Goal refused: ' + created.reason)
  await runtime.drain()
  const first = await runtime.verifyGoal('demo')
  if (!first.ready || drafts.length > 0 || reviews !== 1) throw new Error('Expected the counterexample to send the first draft back')
  console.log('第一稿有一笔退款对不上，直接退回作者。第二稿通过检查和独立审阅，可以交给用户验收。用户没有被问')

  const asked = runtime.command('demo-user', 'ask-1', {
    kind: 'register', goalId: 'demo', goalRevision: 1, expectedVersion: null, text: '早高峰是否变慢', options: {},
    spec: { questionId: 'peak', kind: 'fact', impact: 'delivery', scope: 'goal', dependsOn: [], expectedChecks: ['peak-slow'], usesStatement: false, usesSnapshot: false },
  })
  if (asked.r === 'rejected') throw new Error('Question refused: ' + asked.reason)
  await runtime.drain()
  const question = (await runtime.brief('demo')).goals[0]?.hold?.questions[0]
  const second = await runtime.verifyGoal('demo')
  if (!question || second.ready) throw new Error('Expected the sample to be refused')
  console.log('再问早高峰是否变慢，手里只有凌晨的样例：', question.text)
  console.log('现在不能交付，缺口：', second.gaps.map(item => item.text).join('；'))
} finally {
  await runtime?.close()
  rmSync(base, { recursive: true, force: true })
}
