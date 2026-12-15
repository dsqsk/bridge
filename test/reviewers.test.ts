import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Executor, Work } from '../src/core/executor.ts'
import { accountKey } from '../src/codex-billing.ts'
import { liveCodexReviewer, stateManifestLoader } from '../src/reviewers.ts'
import { Runtime } from '../src/runtime.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-codex.cjs')
const PASS = { verdict: 'pass', findings: [{ path: 'src/a.ts', line: 2, note: '空表导出包含表头' }] }
const ZERO = { ordinaryUsageAllowed: true, rateLimitsByLimitId: null, accountId: 'acct-A',
  rateLimits: { primary: null, secondary: null, credits: { hasCredits: false, unlimited: false, balance: null } } }

interface Setup {
  readonly root: string
  readonly workspace: string
  readonly stateDir: string
  readonly scratch: string
  readonly bin: string
  readonly confirmation: string
  scenario(value: object): Promise<void>
  execs(): Promise<number>
  live(extra?: object): ReturnType<typeof liveCodexReviewer>
}

async function setup(t: TestContext): Promise<Setup> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-b06-runtime-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  const bin = join(root, 'bin')
  const scratch = join(root, 'scratch')
  await mkdir(join(workspace, 'src'), { recursive: true })
  await mkdir(bin)
  await mkdir(scratch)
  await writeFile(join(workspace, 'src/a.ts'), 'export const header = false\nexport const rows = []\n')
  await copyFile(FIXTURE, join(bin, 'codex.js'))
  await chmod(join(bin, 'codex.js'), 0o755)
  const confirmation = join(root, 'confirmation.json')
  await writeFile(confirmation, JSON.stringify({
    path: join(bin, 'codex.js'), version: '0.163.0', account: accountKey('acct-A'), autoTopUpOff: true,
    confirmedAt: new Date(Date.now() - 60_000).toISOString(),
  }))
  const scenario = (value: object) => writeFile(join(bin, 'scenario.json'), JSON.stringify(value))
  await scenario({ mode: 'answer', answer: PASS, limits: ZERO })
  return {
    root, workspace, stateDir: join(root, 'state'), scratch, bin, confirmation, scenario,
    async execs() {
      const text = await readFile(join(bin, 'calls.jsonl'), 'utf8').catch(() => '')
      return text.split('\n').filter(Boolean).length
    },
    live(extra = {}) {
      return liveCodexReviewer({
        allowLive: true, stateDir: join(root, 'state'), confirmationFile: confirmation,
        executable: join(bin, 'codex.js'), scratch, killGraceMs: 200,
        env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: root },
        ...extra,
      })
    },
  }
}

function author(workspace: string): Executor {
  return {
    id: 'mock-author', capabilities: { readOnly: false, images: false },
    async run(work: Work) {
      if (work.role !== 'author') throw new Error('author only')
      await writeFile(join(workspace, 'src/a.ts'), 'export const header = true\nexport const rows = []\n')
      return { kind: 'submitted', artifact: { kind: 'code', snapshot: 'claimed', evidence: ['src/a.ts'] } }
    },
  }
}

async function runTask(s: Setup, reviewer: Executor) {
  const writer = author(s.workspace)
  const runtime = await Runtime.start({ stateDir: s.stateDir, workspace: s.workspace, allow: ['.'], executors: [writer, reviewer] })
  try {
    await runtime.submit({ id: 'b06-5', goal: '修复空表导出', criteria: ['空表导出含表头'], author: writer.id, reviewer: reviewer.id, maxRevisions: 0 })
    await runtime.drain()
    const ticket = runtime.read('b06-5')!.ticket
    return { ticket, ready: ticket.state === 'ready' ? (await runtime.verifyReady('b06-5')).ok : false }
  } finally {
    await runtime.close()
  }
}

test('live reviewer is off unless asked for explicitly and confirmed', async t => {
  const s = await setup(t)
  await assert.rejects(s.live({ allowLive: false }), /allowLive/)
  await assert.rejects(s.live({ allowLive: undefined }), /allowLive/)
  await assert.rejects(s.live({ stateDir: 'state' }), /absolute/)
  await assert.rejects(s.live({ scratch: join(s.stateDir, 'tmp') }), /outside the state/)
  await assert.rejects(s.live({ scratch: s.root }), /outside the state/)
  await rm(s.confirmation)
  await assert.rejects(s.live(), /No valid billing confirmation/)
  assert.equal(await s.execs(), 0)
})

test('runtime with the live Codex reviewer: confirmed and isolated review reaches ready', async t => {
  const s = await setup(t)
  const { ticket, ready } = await runTask(s, await s.live())
  assert.equal(ticket.state, 'ready')
  assert.ok(ready, 'workspace still matches the reviewed snapshot')
  assert.equal(await s.execs(), 1)
  assert.deepEqual(await readdir(s.scratch), [])
})

test('runtime with the live Codex reviewer: credits, another account or broken isolation end in needs_human', async t => {
  const cases: Array<[string, object]> = [
    ['credits', { mode: 'answer', answer: PASS, limits: { ...ZERO, rateLimits: { ...ZERO.rateLimits, credits: { hasCredits: true, unlimited: false, balance: '3' } } } }],
    ['another account', { mode: 'answer', answer: PASS, limits: { ...ZERO, accountId: 'acct-B' } }],
    ['isolation probe fails to launch', { mode: 'answer', answer: PASS, limits: ZERO, sandbox: 'launch-fail' }],
    ['other client version', { mode: 'answer', answer: PASS, limits: ZERO, version: '0.999.0' }],
  ]
  for (const [name, scenario] of cases) {
    const s = await setup(t)
    await s.scenario(scenario)
    const { ticket } = await runTask(s, await s.live())
    assert.equal(ticket.state, 'needs_human', name)
    assert.equal(await s.execs(), 0, name)
  }
})

test('stateManifestLoader accepts only a stored manifest that reseals to the asked ID', async t => {
  const s = await setup(t)
  const idle: Executor = { id: 'other', capabilities: { readOnly: true, images: false }, run: async () => { throw new Error('unused') } }
  const runtime = await Runtime.start({ stateDir: s.stateDir, workspace: s.workspace, allow: ['.'], executors: [author(s.workspace), idle] })
  let snapshot: string
  try {
    // Submitting stores the baseline manifest of the workspace.
    await runtime.submit({ id: 'm', goal: 'g', criteria: ['c'], author: 'mock-author', reviewer: 'other', maxRevisions: 0 })
    const files = await readdir(join(s.stateDir, 'manifests'))
    snapshot = 'sha256:' + files[0]!.replace(/\.json$/, '')
  } finally {
    await runtime.close()
  }
  const load = stateManifestLoader(s.stateDir)
  assert.equal((await load(snapshot)).id, snapshot)
  await assert.rejects(load('sha256:' + '0'.repeat(64)))
  await assert.rejects(load('../x'), /Invalid snapshot/)
  const path = join(s.stateDir, 'manifests', snapshot.slice(7) + '.json')
  const body = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...body, files: body.files.map((f: object) => ({ ...f, size: 1 })) }))
  await assert.rejects(load(snapshot), /does not match/)
})
