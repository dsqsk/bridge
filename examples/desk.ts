import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { PROPOSAL_SCHEMA, type Participant } from '../src/core/discussion.ts'
import type { Executor } from '../src/core/executor.ts'
import { discuss } from '../src/discuss.ts'
import { createPolicy } from '../src/policy.ts'
import { startProjectHost, type ProjectHost } from '../src/ui-host.ts'

// Offline demo of B13: one project, one engine, one bridge.db. The terminal answers the goal's question and
// starts, decides and follows up a discussion about the goal through the page's host, with mock clients.
//
//   node --experimental-strip-types examples/desk.ts                      runs the demo and cleans up
//   node --experimental-strip-types src/ui-cli.ts --project examples/desk.ts   opens the same project in the page
//
// Nothing here reads an account or calls a model. The project lives in a new temporary directory.

const nobody: Executor = {
  id: 'mock-author', capabilities: { readOnly: false, images: false },
  async run() { throw new Error('the host runs no work by itself') },
}

function voices(): Participant[] {
  return ['模拟甲', '模拟乙'].map(id => ({
    id, family: id, async check() {},
    async ask(prompt: string, schema: object) {
      if (schema === PROPOSAL_SCHEMA) return { position: id + '：按冷启动判定，暖启动只作参考', claims: [{ text: id + ' 认为冷启动更接近用户第一次打开', basis: '首次打开的体验' }], unknowns: [] }
      return { position: id + '：维持原结论', changed: false,
        responses: [...prompt.matchAll(/"id": "([A-E]\d+)"/g)].map(match => ({ claim: match[1], stance: 'agree', reason: '同意' })) }
    },
  }))
}

export default function desk(): ProjectHost {
  const base = mkdtempSync(join(tmpdir(), 'bridge-desk-'))
  const workspace = join(base, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'start.ts'), 'export const start = () => {}\n')
  return {
    user: 'demo-user',
    runtime: {
      stateDir: join(base, 'state'), workspace, allow: ['.'], executors: [nobody],
      project: {
        users: ['demo-user'], principals: { 'mock-author': 'model:a' }, policyVersion: 'v1',
        policies: { v1: createPolicy({ author: nobody.id, reviewer: 'nobody', checkers: [] }) },
      },
    },
    launcher: ({ outputDir, signal }) => ({
      async check() { return voices().map(item => ({ id: item.id, ready: true, reason: '' })) },
      async run(question, journal, kind) { await discuss({ question, kind: kind ?? 'question', outputDir, participants: voices(), journal, signal }) },
    }),
    async prepare(runtime) {
      if ((await runtime.brief('start')).goals.length) return
      await runtime.createGoal('demo-user', 'create', {
        goalId: 'start', statement: '缩短启动时间', measurement: { on: 'start.ts' }, authority: { version: 1, holds: [], perms: [] },
        criteria: [{ criterionId: 'fast', version: 1, required: true, requiredChecks: ['fast'], confirmation: 'objective', text: '启动不超过 1 秒' }],
        limits: { runs: 5, reserve: { review: 0, acceptance: 0 }, reopen: 1, revisions: 1, branches: 2 },
      })
      runtime.command('demo-user', 'ask-measure', {
        kind: 'register', goalId: 'start', goalRevision: 1, expectedVersion: null, text: '启动时间按什么量？',
        options: { cold: '只量冷启动', both: '冷暖都量，按冷启动判定' },
        spec: { questionId: 'measure', kind: 'tradeoff', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false, usesSnapshot: false, options: ['cold', 'both'] },
      })
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const project = desk()
  const base = join(project.runtime.stateDir, '..')
  const cli = fileURLToPath(new URL('../src/discuss-cli.ts', import.meta.url))
  const host = await startProjectHost(project)
  // The real discuss command, as a terminal would run it. Not synchronously: this process serves its requests.
  const run = async (...args: string[]) =>
    (await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--connect', host.url, ...args], { cwd: base, encoding: 'utf8' })).stdout
  try {
    console.log('离线演示“讨论接入项目” · 引擎只启动一次，网页和终端连同一个宿主，客户端都是模拟的')
    console.log('终端看到的问题：\n' + (await run('--inbox')).trimEnd())
    console.log((await run('--answer', 'start@1/measure@1', '--choice', 'both')).trimEnd(), '再发一次：', (await run('--answer', 'start@1/measure@1', '--choice', 'both')).trimEnd())
    const id = /已发起讨论：(\S+)。/.exec(await run('--live', '--goal', 'start@1', '暖启动的结果要不要单独报告？'))![1]!
    await host.discussions.idle()
    const seen = /^版本：(\d+)$/m.exec(await run('--show', id))![1]!
    console.log('关于目标 start@1 的讨论', id, '已结束，版本', seen)
    await run('--decide', id, '--choice', 'A', '--seen', seen)
    const current = /^版本：(\d+)$/m.exec(await run('--show', id))![1]!
    console.log('决定已记录，版本变为', current, '。按这个版本确认下一步：', (await run('--confirm', id, '--seen', current)).split('\n')[0])
    await host.discussions.idle()
    console.log('同一确认再发一次：', (await run('--confirm', id, '--seen', current)).split('\n')[0])
    const shown = await run('--show', id)
    console.log(shown.split('\n').filter(line => /^(决定|第 \d+ 次执行)/.test(line)).join('\n'))
    if (!/第 1 次执行（.*）：已完成。/.test(shown)) throw new Error('The follow-up did not run once')
  } finally {
    await host.close()
    rmSync(base, { recursive: true, force: true })
  }
}
