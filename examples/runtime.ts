import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Executor } from '../src/core/executor.ts'
import type { Result } from '../src/core/review.ts'
import { Runtime } from '../src/runtime.ts'

// Offline integration demo: real temp files, SQLite store, two mock executors and an
// engine restart before the first review. Nothing here reads accounts or calls a model.
const base = mkdtempSync(join(tmpdir(), 'bridge-demo-'))
const workspace = join(base, 'workspace')
const stateDir = join(base, 'state')
mkdirSync(join(workspace, 'src'), { recursive: true })
const page = join(workspace, 'src', 'home.css')
writeFileSync(page, '.cta { white-space: nowrap; width: 360px; }\n')

const authorEdits = [
  '.cta { white-space: nowrap; width: 360px; } /* v1 */\n',
  '.cta { white-space: normal; max-width: 100%; }\n',
]
const author: Executor = {
  id: 'mock-author', capabilities: { readOnly: false, images: false },
  async run(work) {
    if (work.role !== 'author') throw new Error('author only')
    writeFileSync(page, authorEdits.shift() ?? '')
    return { kind: 'submitted', artifact: { kind: 'code', snapshot: '作者自称的版本号', evidence: ['src/home.css'] } }
  },
}
const reviewer: Executor = {
  id: 'mock-reviewer', capabilities: { readOnly: true, images: false },
  async run(work): Promise<Result> {
    if (work.role !== 'reviewer') throw new Error('reviewer only')
    const css = readFileSync(join(work.workspace, 'src', 'home.css'), 'utf8')
    const clipped = css.includes('width: 360px')
    return {
      kind: 'reviewed', snapshot: work.artifact.snapshot, verdict: clipped ? 'revise' : 'pass',
      evidence: [clipped ? 'src/home.css#L1 固定 360px，320px 宽度下按钮被截断' : 'src/home.css#L1 宽度随容器收缩'],
    }
  },
}

const short = (id: string) => id.slice(0, 15)
const options = { stateDir, workspace, allow: ['.'], executors: [author, reviewer] }
try {
  console.log('离线集成演示 · 临时目录、SQLite 与模拟执行器，结果均为模拟数据')
  let runtime = await Runtime.start(options)
  await runtime.submit({
    id: 'demo', goal: '改版会员首页', criteria: ['320px 宽度下主按钮完整可见'],
    author: author.id, reviewer: reviewer.id, maxRevisions: 2,
  })
  const report = async () => {
    const step = await runtime.step()
    if (step.status !== 'accepted') throw new Error('Unexpected step ' + JSON.stringify(step))
    const ticket = step.ticket
    const snapshot = ticket.state === 'reviewing' || ticket.state === 'ready' ? short(ticket.artifact.snapshot) : ''
    console.log(step.assignmentId, '→', ticket.state, snapshot)
  }
  await report()
  await runtime.close()
  runtime = await Runtime.start(options)
  console.log('审阅前重启引擎，遗留的未完成派工', runtime.recovered.length, '项')
  while (runtime.read('demo')?.ticket.state !== 'ready') await report()
  const check = await runtime.verifyReady('demo')
  console.log('交付前复核快照', check.ok ? '一致' : '不一致')
  await runtime.close()
  if (!check.ok) throw new Error('Snapshot changed')
} finally {
  rmSync(base, { recursive: true, force: true })
}
