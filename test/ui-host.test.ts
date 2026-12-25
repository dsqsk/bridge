import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PROPOSAL_SCHEMA, type Participant } from '../src/core/discussion.ts'
import { discuss } from '../src/discuss.ts'
import { startLocalHost, startProjectHost, type LaunchWith } from '../src/ui-host.ts'
import { goal, mock, page, probe, project, type Mock } from './fixtures/project.ts'

// B13-04: the project entry. One host process starts the engine once and keeps the discussions in the same
// bridge.db; the real discuss command reaches it over the loopback address and nothing else.

const CLI = join(import.meta.dirname, '..', 'src', 'discuss-cli.ts')
const UI_CLI = join(import.meta.dirname, '..', 'src', 'ui-cli.ts')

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

test('B13-06 ids with @ and / get keys of their own: an answer reaches the question it was listed for, an ambiguous key none', async t => {
  const { url, cli, count, get, host: started } = await host(t)
  const runtime = started.runtime!
  const ask = (goalId: string, questionId: string) => {
    const spec = { questionId, kind: 'tradeoff', impact: 'start', scope: 'goal', dependsOn: [], expectedChecks: [], usesStatement: false, usesSnapshot: false, options: ['cold', 'warm'] }
    assert.equal(runtime.command('kun', 'q-' + goalId + questionId, {
      kind: 'register', goalId, goalRevision: 1, expectedVersion: null, text: goalId + ' 的 ' + questionId, options: { cold: '冷', warm: '暖' }, spec,
    } as any).r, 'accepted')
  }
  for (const goalId of ['g2', 'g2@1/x']) assert.equal((await runtime.createGoal('kun', 'create-' + goalId, goal({ goalId }))).r, 'accepted')
  ask('g2', 'x@1/measure')
  ask('g2@1/x', 'measure')
  const listed = (await get('/api/inbox')).questions.filter((item: any) => item.goalId.startsWith('g2'))
  const keys = Object.fromEntries(listed.map((item: any) => [item.goalId + ' ' + item.questionId, item.key]))
  assert.deepEqual(keys, { 'g2 x@1/measure': 'g2@1/x%401%2Fmeasure@1', 'g2@1/x measure': 'g2%401%2Fx@1/measure@1' })
  const inbox = await cli('--connect', url, '--inbox')
  for (const key of Object.values(keys)) assert.match(inbox.stdout, new RegExp('^\\[' + (key as string).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '\\] ', 'm'), 'the terminal lists what the page lists')
  const answered = (goalId: string, questionId: string) =>
    count(`SELECT count(*) FROM decisions WHERE kind = 'answer' AND goal_id = '${goalId}' AND question_id = '${questionId}'`)
  // The key both of them had before: refused before anything is sent.
  for (const ambiguous of ['g2@1/x@1/measure@1', 'g2@1/x%2fmeasure@1', 'g2@01/measure@1', 'g2@1/%E0%A4%A@1']) {
    const refused = await cli('--connect', url, '--answer', ambiguous, '--choice', 'cold')
    assert.equal(refused.code, 2, ambiguous)
  }
  assert.equal(count(`SELECT count(*) FROM decisions WHERE kind = 'answer'`), 0)
  const first = await cli('--connect', url, '--answer', keys['g2 x@1/measure'], '--choice', 'cold')
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual([answered('g2', 'x@1/measure'), answered('g2@1/x', 'measure')], [1, 0])
  const second = await cli('--connect', url, '--answer', keys['g2@1/x measure'], '--choice', 'warm')
  assert.equal(second.code, 0, second.stderr)
  assert.deepEqual([answered('g2', 'x@1/measure'), answered('g2@1/x', 'measure')], [1, 1])
  // Simple ids keep the keys they had.
  assert.deepEqual((await get('/api/inbox')).questions.map((item: any) => item.key), ['g@1/measure@1'])
})

test('B13-07 a goal is never dropped: without --connect the terminal refuses it before any client is checked or asked', async t => {
  const { cli, cwd, runs } = await host(t)
  // A configuration whose clients would fail loudly if anything reached them.
  writeFileSync(join(cwd, 'discuss.json'), '{ "participants": [] }')
  for (const args of [['--live', '--goal', 'g@9', '问题'], ['--live', '--goal', 'g@1', '问题'], ['--goal', 'g@1', '问题']]) {
    const refused = await cli('--config', join(cwd, 'discuss.json'), ...args)
    assert.equal(refused.code, 2, args.join(' '))
    assert.match(refused.stderr, /--goal 只能和 --connect/)
    assert.equal(refused.stdout, '')
  }
  assert.equal(runs.length, 0)
  assert.equal(existsSync(join(cwd, '.bridge')), false, 'nothing was opened')
})

test('B13-07 the terminal follows no redirect: the host named is the only one it talks to', async t => {
  const { cli } = await host(t)
  let elsewhere = 0
  const target = createServer((_, response) => { elsewhere++; response.end('{"available":true,"questions":[]}') })
  const redirect = createServer((_, response) => { response.writeHead(307, { location: 'http://127.0.0.1:' + (target.address() as AddressInfo).port + '/api/inbox' }); response.end() })
  for (const server of [target, redirect]) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
  }
  const address = 'http://127.0.0.1:' + (redirect.address() as AddressInfo).port
  for (const args of [['--inbox'], ['--answer', 'g@1/measure@1', '--choice', 'cold'], ['--live', '--goal', 'g@1', '问题'], ['--export', '2026-12-22-00-00-00-aaaaaaaa']]) {
    const result = await cli('--connect', address, ...args)
    assert.notEqual(result.code, 0, args.join(' '))
  }
  assert.equal(elsewhere, 0)
})

test('B13-07 a project that names no launcher runs nothing: the host never falls back to the clients of this machine', async t => {
  await t.test('host', async () => {
    const base = mkdtempSync(join(tmpdir(), 'bridge-b13-bare-'))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const workspace = join(base, 'workspace')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(page(workspace), 'old\n')
    const bare = await startProjectHost({ runtime: { stateDir: join(base, 'state'), workspace, allow: ['.'], executors: [mock('author'), mock('reviewer')], project: project([probe()]) }, user: 'kun' })
    try {
      assert.equal(((await (await fetch(bare.url + '/api/discussions')).json()) as any).runnable, false)
      const response = await fetch(bare.url + '/api/discussions', {
        method: 'PUT', headers: { origin: bare.url }, body: JSON.stringify({ question: '问题', requestId: 'start-00000001' }),
      })
      assert.equal(response.status, 409)
      assert.deepEqual(bare.discussions.runnable, false)
    } finally {
      await bare.close()
    }
  })
  await t.test('ui-cli --project', async () => {
    // The real entry, with a project module that names no launcher. Only read, never asked to start.
    const base = mkdtempSync(join(tmpdir(), 'bridge-b13-entry-'))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const module = join(base, 'project.ts')
    writeFileSync(join(base, 'package.json'), '{ "type": "module" }')
    const workspace = join(base, 'workspace')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(page(workspace), 'old\n')
    writeFileSync(module, [
      `import { mock, project, probe } from ${JSON.stringify(join(import.meta.dirname, 'fixtures', 'project.ts'))}`,
      `export default { user: 'kun', runtime: { stateDir: ${JSON.stringify(join(base, 'state'))}, workspace: ${JSON.stringify(workspace)}, allow: ['.'],`,
      `  executors: [mock('author'), mock('reviewer')], project: project([probe()]) } }`,
    ].join('\n'))
    const child = spawn(process.execPath, ['--experimental-strip-types', UI_CLI, '--project', module, '--port', '0', '--no-open'],
      { cwd: base, env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: base }, stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { child.kill('SIGTERM') })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { err += chunk })
    const url = await new Promise<string>((done, failed) => {
      child.stdout.on('data', chunk => {
        out += chunk
        const found = /Bridge 界面：(\S+)/.exec(out)?.[1]
        if (found && /不能发起或执行讨论/.test(out)) done(found)
      })
      child.once('exit', code => failed(new Error('ui-cli exited ' + code + ': ' + out + err)))
    })
    assert.equal(((await (await fetch(url + '/api/discussions')).json()) as any).runnable, false)
    child.kill('SIGTERM')
    await once(child, 'exit')
  })
})

test('B13-08 a first run in an empty folder: the terminal reads a record from before B13 as it is, the local host starts', async t => {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b13-empty-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const files = join(base, 'files')
  const calls = { n: 0 }
  const { discussion } = await discuss({ question: '要不要加缓存？', outputDir: files, participants: participants(calls) })
  const record = join(files, discussion.id, 'discussion.json')
  const before = readFileSync(record)
  const run = (...args: string[]) => new Promise<{ code: number, stdout: string, stderr: string }>(resolve => {
    execFile(process.execPath, ['--experimental-strip-types', CLI, ...args], { cwd: base, env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: base } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }))
  })
  const shown = await run('--dir', 'files', '--show', discussion.id)
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /这是 B13 之前的记录，只读/)
  const exported = await run('--dir', 'files', '--export', discussion.id)
  assert.equal(exported.code, 0, exported.stderr)
  assert.equal(existsSync(join(base, '.bridge')), false, 'reading makes nothing')
  // Deciding needs the ledger: the first one makes it, and the file stays as it was.
  const revision = /^版本：(\S+)$/m.exec(shown.stdout)![1]!
  const decided = await run('--dir', 'files', '--decide', discussion.id, '--choice', 'A', '--seen', revision)
  assert.equal(decided.code, 0, decided.stderr)
  assert.ok(existsSync(join(base, '.bridge', 'discussions.db')))
  assert.deepEqual(readFileSync(record), before)
  assert.equal(calls.n, 4, 'nothing was asked again')
  // The page of a folder without .bridge.
  const fresh = join(base, 'fresh')
  const local = await startLocalHost({ dir: join(fresh, '.bridge', 'discussions'), ledgerPath: join(fresh, '.bridge', 'discussions.db') })
  try {
    const listed = (await (await fetch(local.url + '/api/discussions')).json()) as any
    assert.deepEqual(listed.discussions, [])
  } finally {
    await local.close()
  }
})
