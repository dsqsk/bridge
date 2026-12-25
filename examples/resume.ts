import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Executor } from '../src/core/executor.ts'
import { createPolicy } from '../src/policy.ts'
import { Runtime, type Checker, type RuntimeOptions } from '../src/runtime.ts'

// Offline demo of B12: a reviewer disagrees, the user is asked and answers, the engine restarts,
// the author revises and the new version passes. Everything runs in a temporary directory.
const base = mkdtempSync(join(tmpdir(), 'bridge-demo-'))
const workspace = join(base, 'workspace')
mkdirSync(join(workspace, 'src'), { recursive: true })
const page = join(workspace, 'src', 'export.ts')
writeFileSync(page, 'export const rows = []\n')

const drafts = ["export const rows = ['表头']\n", "export const rows = ['表头', '没有数据']\n"]
const author: Executor = {
  id: 'mock-author', capabilities: { readOnly: false, images: false },
  async run(work) {
    if (work.role !== 'author') throw new Error('author only')
    console.log('  作者收到', work.feedback.length, '条意见，用户决定：', work.decisions?.map(item => item.choice).join('、') ?? '无')
    writeFileSync(page, drafts.shift()!)
    return { kind: 'submitted', artifact: { kind: 'code', snapshot: '作者自称的版本号', evidence: ['src/export.ts'] } }
  },
}
const reviewer: Executor = {
  id: 'mock-reviewer', capabilities: { readOnly: true, images: false },
  async run(work) {
    if (work.role !== 'reviewer') throw new Error('reviewer only')
    const passed = readFileSync(page, 'utf8').includes('没有数据')
    return {
      kind: 'reviewed', snapshot: work.artifact.snapshot, verdict: passed ? 'pass' : 'dispute',
      evidence: [passed ? 'src/export.ts#L1 空表有说明' : 'src/export.ts#L1 空表只有表头，用户会以为导出失败'],
    }
  },
}
const checker: Checker = {
  id: 'mock-check', checks: ['header'],
  async run(claim) {
    const passed = readFileSync(page, 'utf8').includes('表头')
    return {
      runId: claim.runId, definition: claim.definitionDigest, count: 1, observations: [{
        seq: 1, check: 'header', result: passed ? 'pass' : 'fail', measurement: claim.definition.measurement,
        material: `raw/${claim.runId}/1`, materialDigest: createHash('sha256').update(String(passed)).digest('hex'),
      }],
    }
  },
}

const options: RuntimeOptions = {
  stateDir: join(base, 'state'), workspace, allow: ['.'], executors: [author, reviewer],
  project: {
    users: ['demo-user'], checkers: [checker], policyVersion: 'v1',
    principals: { 'mock-author': 'model:a', 'mock-reviewer': 'model:b', 'mock-check': 'tool:check' },
    policies: { v1: createPolicy({ author: author.id, reviewer: reviewer.id, checkers: [checker] }) },
  },
}
let runtime: Runtime | undefined
try {
  console.log('离线演示“接回答复” · 执行者和检查都是模拟的')
  runtime = await Runtime.start(options)
  const created = await runtime.createGoal('demo-user', 'create-1', {
    goalId: 'demo', statement: '导出表格', measurement: { on: 'page' }, authority: { version: 1, holds: [], perms: [] },
    criteria: [{ criterionId: 'header', version: 1, required: true, requiredChecks: ['header'], confirmation: 'objective', text: '导出含表头' }],
    limits: { runs: 10, reserve: { review: 1, acceptance: 1 }, reopen: 2, revisions: 2, branches: 2 },
  })
  if (created.r === 'rejected') throw new Error('Goal refused: ' + created.reason)
  console.log('第一轮', (await runtime.drain()).map(step => step.status).join(' → '))

  const hold = (await runtime.brief('demo')).goals[0]?.hold
  const question = hold?.questions[0]
  if (!question) throw new Error('Expected a question')
  console.log('审阅者有异议，工作停下。问用户：', question.text, Object.values(question.options).join(' / '))
  const reply = {
    kind: 'answer', goalId: 'demo', goalRevision: 1,
    target: { questionId: question.ref.questionId, version: question.ref.version }, act: { choose: 'revise' },
  } as const
  const answered = runtime.command('demo-user', 'answer-1', reply)
  if (answered.r !== 'accepted') throw new Error('Answer not accepted')
  console.log('答复已提交，登记了', answered.outcome.intents.length, '项工作。引擎在派出之前重启')
  await runtime.close()

  runtime = await Runtime.start(options)
  const again = runtime.command('demo-user', 'answer-1', reply)
  console.log('重启后同一答复再发一次：', again.r, '，不会多派')
  if (again.r !== 'duplicate') throw new Error('Expected a duplicate')
  console.log('第二轮', (await runtime.drain()).map(step => step.status).join(' → '))
  const brief = (await runtime.brief('demo')).goals[0]
  if (drafts.length > 0 || brief?.hold || brief?.waiting.length !== 0) throw new Error('The revision did not pass')
  console.log('新版本通过独立审阅，没有剩下的问题和工作')
} finally {
  await runtime?.close()
  rmSync(base, { recursive: true, force: true })
}
