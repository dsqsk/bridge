import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PROPOSAL_SCHEMA, type Participant } from '../src/core/discussion.ts'
import { discuss } from '../src/discuss.ts'
import { startProjectHost, type LaunchWith } from '../src/ui-host.ts'
import { goal, mock, page, probe, project, type Mock } from './fixtures/project.ts'

// B13-04: the project entry. One host process starts the engine once and keeps the discussions in the same
// bridge.db; the real discuss command reaches it over the loopback address and nothing else.

const CLI = join(import.meta.dirname, '..', 'src', 'discuss-cli.ts')

function participants(calls: { n: number }): Participant[] {
  return ['甲', '乙'].map(id => ({
    id, family: id, async check() {},
    async ask(prompt: string, schema: object) {
      calls.n++
      if (schema === PROPOSAL_SCHEMA) return { position: id + ' 的结论', claims: [{ text: id + ' 的主张', basis: '依据' }], unknowns: [] }
      return { position: id + ' 的最终结论', changed: false,
        responses: [...prompt.matchAll(/"id": "([A-E]\d+)"/g)].map(match => ({ claim: match[1], stance: 'agree', reason: '理由' })) }
    },
  }))
}

async function host(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b13-host-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(page(workspace), 'old\n')
  const stateDir = join(base, 'state')
  const executors: Mock[] = [mock('author'), mock('reviewer')]
  const calls = { n: 0 }
  const runs: string[] = []
  const launcher: LaunchWith = ({ outputDir, signal }) => ({
    async check() { return [{ id: '甲', ready: true, reason: '' }, { id: '乙', ready: true, reason: '' }] },
    async run(question, journal, kind) {
      runs.push(question)
      await discuss({ question, kind: kind ?? 'question', outputDir, participants: participants(calls), journal, signal })
    },
  })
  const options = { stateDir, workspace, allow: ['.'], executors, project: project([probe()], { auto: true }) }
  const started = await startProjectHost({ runtime: options, user: 'kun', launcher })
  t.after(() => started.close())
  const runtime = started.runtime!
  assert.equal((await runtime.createGoal('kun', 'create', goal())).r, 'accepted')
  assert.equal(runtime.command('kun', 'q', {
    kind: 'register', goalId: 'g', goalRevision: 1, expectedVersion: null, text: '冷启动时间怎么量？', options: { cold: '只量冷启动', both: '冷暖都量，按冷启动判定' },
    spec: { questionId: 'measure', kind: 'tradeoff', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false,
      usesSnapshot: false, options: ['cold', 'both'] },
  }).r, 'accepted')
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-b13-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = (...args: string[]) => new Promise<{ code: number, stdout: string, stderr: string }>(resolve => {
    execFile(process.execPath, ['--experimental-strip-types', CLI, ...args], { cwd, env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: cwd } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }))
  })
  const count = (sql: string) => {
    const db = new DatabaseSync(join(stateDir, 'bridge.db'), { readOnly: true })
    try { return Number(Object.values(db.prepare(sql).get()!)[0]) } finally { db.close() }
  }
  const get = async (path: string) => await (await fetch(started.url + path)).json() as any
  return { url: started.url, host: started, options, cli, count, calls, runs, executors, get, cwd }
}

test('B13-04 the terminal answers the goal through the host: one version, one recorded answer, never a free text', async t => {
  const { url, cli, count, get, executors } = await host(t)
  const listed = await cli('--connect', url, '--inbox')
  assert.equal(listed.code, 0, listed.stderr)
  assert.equal(listed.stdout, '[g@1/measure@1] 冷启动时间怎么量？\n  - both：冷暖都量，按冷启动判定\n  - cold：只量冷启动\n')
  assert.deepEqual((await get('/api/inbox')).questions.map((item: any) => item.key), ['g@1/measure@1'], 'the page shows the same')
  const answers = () => count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`)
  const worded = await cli('--connect', url, '--answer', 'g@1/measure@1', '--choice', '也测暖缓存')
  assert.equal(worded.code, 1)
  assert.match(worded.stdout, /只能选列出的一项/)
  assert.equal(answers(), 0)
  const first = await cli('--connect', url, '--answer', 'g@1/measure@1', '--choice', 'cold')
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /^答复已登记。$/m)
  const again = await cli('--connect', url, '--answer', 'g@1/measure@1', '--choice', 'cold')
  assert.match(again.stdout, /已经登记过，没有重复登记/)
  assert.equal(answers(), 1)
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'authority'`), 0, 'an answer permits nothing')
  // The project asked for automatic rounds; the host runs no work of a goal by itself.
  await new Promise(done => setTimeout(done, 100))
  assert.deepEqual(executors.map(item => item.works.length), [0, 0])
  assert.equal((await cli('--connect', url, '--inbox')).stdout, '没有等你回答的问题。\n')
})

test('B13-04 a discussion about a goal is started, decided and followed up from the terminal in the project database', async t => {
  const { url, cli, count, get, calls, runs, host: started } = await host(t)
  const stale = await cli('--connect', url, '--live', '--goal', 'g@2', '冷启动怎么量才算数？')
  assert.equal(stale.code, 1)
  assert.match(stale.stderr, /新版本/)
  assert.equal(runs.length, 0)
  const live = await cli('--connect', url, '--live', '--goal', 'g@1', '冷启动怎么量才算数？')
  assert.equal(live.code, 0, live.stderr)
  const id = /^已发起讨论：(\S+)。/m.exec(live.stdout)?.[1]
  assert.ok(id, live.stdout)
  await started.discussions.idle()
  assert.deepEqual([runs.length, calls.n], [1, 4])
  assert.equal(count(`SELECT count(*) FROM discussions WHERE goal_id = 'g' AND goal_revision = 1`), 1, 'in the bridge.db of the project')

  const shown = await cli('--connect', url, '--show', id!)
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /^目标：g@1$/m)
  const seen = /^版本：(\d+)$/m.exec(shown.stdout)?.[1]
  assert.equal((await get('/api/discussions/' + id)).revision, seen, 'the page reads the same version')
  assert.equal((await cli('--connect', url, '--decide', id!, '--choice', 'B', '--seen', seen!)).code, 0)
  assert.equal((await get('/api/discussions/' + id)).decision.choice, 'B')
  const stale2 = await cli('--connect', url, '--decide', id!, '--choice', 'A', '--seen', seen!)
  assert.equal(stale2.code, 1, 'decided on what is no longer shown')
  const exported = await cli('--connect', url, '--export', id!)
  assert.match(exported.stdout, /## 你的决定\n\n采纳 B/)

  const current = (await get('/api/discussions/' + id)).revision
  const confirmed = await cli('--connect', url, '--confirm', id!, '--seen', current)
  assert.equal(confirmed.code, 0, confirmed.stderr)
  await started.discussions.idle()
  const repeated = await cli('--connect', url, '--confirm', id!, '--seen', current)
  assert.match(repeated.stdout, /已经登记过，没有再执行/)
  await started.discussions.idle()
  assert.deepEqual([runs.length, calls.n], [2, 8], 'the follow-up ran once')
  const follow = (await get('/api/discussions/' + id)).next.run
  assert.equal(follow.status, 'complete')
  assert.deepEqual((await get('/api/discussions/' + follow.discussion)).goal, { goalId: 'g', goalRevision: 1 })
  // None of it touched the goal's question.
  assert.deepEqual((await get('/api/inbox')).questions.map((item: any) => item.key), ['g@1/measure@1'])
})

test('B13-04 the terminal talks only to a loopback address, and a second engine on the project is refused', async t => {
  const { url, cli, options } = await host(t)
  for (const address of ['http://example.com:4870', 'https://127.0.0.1:1', 'http://127.0.0.1:1/x', 'http://10.0.0.1:4870']) {
    const refused = await cli('--connect', address, '--inbox')
    assert.equal(refused.code, 1, address)
    assert.match(refused.stderr, /本机回环地址/)
  }
  // Requests do not say who they are: the host answers as its own user only.
  const response = await fetch(url + '/api/inbox/answer', {
    method: 'PUT', headers: { origin: url },
    body: JSON.stringify({ goalId: 'g', goalRevision: 1, questionId: 'measure', version: 1, choice: 'cold', answerId: 'click-0001', user: 'someone', userId: 'someone' }),
  })
  assert.equal(((await response.json()) as any).r, 'accepted')
  await assert.rejects(startProjectHost({ runtime: options, user: 'kun' }))
  await assert.rejects(startProjectHost({ runtime: options, user: 'stranger' }), /Not a user/)
})
