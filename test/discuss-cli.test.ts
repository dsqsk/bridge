import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { accountKey } from '../src/codex-billing.ts'
import { DiscussionLedger } from '../src/discussion-ledger.ts'
import { openDatabase } from '../src/store.ts'
import { Discussions } from '../src/ui.ts'

// The discuss command end to end, with two fake clients in a scratch directory.

const CLI = join(import.meta.dirname, '..', 'src', 'discuss-cli.ts')

async function project(t: TestContext, statement: (path: string, family: string) => object, critiqueB: unknown = undefined) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-cli-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const answers = (claim: string, other: string) => [
    { position: '可以接受', claims: [{ text: claim, basis: '触发条件' }], unknowns: [] },
    { position: '仍可接受', changed: false, responses: [{ claim: other, stance: 'agree', reason: '理由' }] },
  ]
  const participants = []
  for (const [id, family, claim, other] of [['mock-author-a', 'claude', '第 3 行空指针', 'B1'], ['mock-author-b', 'antigravity', '第 9 行越界', 'A1']] as const) {
    const dir = join(root, id)
    await mkdir(dir)
    const script = join(dir, 'client.cjs')
    await copyFile(join(import.meta.dirname, 'fixtures', 'fake-client.cjs'), script)
    await chmod(script, 0o755)
    // Twice: a follow-up asks each client again.
    const given = [...answers(claim, other), ...answers(claim, other)]
    // A second-round answer that cannot be read: only this seat's critique fails.
    if (critiqueB !== undefined && id === 'mock-author-b') given[1] = critiqueB as never
    await writeFile(join(dir, 'scenario.json'), JSON.stringify({ family, answers: given }))
    participants.push({ id, client: family, executable: script, ...(family === 'antigravity' ? { model: 'gemini-test' } : {}), billing: statement(script, family) })
  }
  await mkdir(join(root, '.bridge'))
  await writeFile(join(root, '.bridge', 'discuss.json'), JSON.stringify({ participants }))
  await writeFile(join(root, 'material.txt'), 'function f(x) { return x.y }\n')
  const run = (...args: string[]) => new Promise<{ code: number, stdout: string }>(resolve => {
    execFile(process.execPath, ['--experimental-strip-types', CLI, ...args], {
      cwd: root, env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: root },
    }, (error, stdout) => resolve({ code: error ? Number(error.code) : 0, stdout }))
  })
  return { root, run }
}

const bound = (path: string, family: string) => ({
  path, version: '1.0.0', account: accountKey(family === 'claude' ? 'someone@example.invalid' : 'someone'), confirmedAt: new Date(Date.now() - 1000).toISOString(),
})

test('a complete review prints no authors, stances or report before scoring', async t => {
  const { root, run } = await project(t, bound)
  const { code, stdout } = await run('--live', '--review', 'material.txt', '审阅这段改动')
  assert.equal(code, 0, stdout)
  assert.match(stdout, /打分前不显示/)
  assert.ok(!/mock-author|同意|提出者|理由|空指针|越界/.test(stdout), stdout)
  // The report is still written beside the record, for after the score.
  const [id] = await readdir(join(root, '.bridge', 'discussions'))
  assert.match(await readFile(join(root, '.bridge', 'discussions', id!, 'report.md'), 'utf8'), /mock-author-a/)
})

test('a review that ended partial prints its state and reason, but no authors, stances or report', async t => {
  const { root, run } = await project(t, bound, { nonsense: true })
  const { code, stdout } = await run('--live', '--review', 'material.txt', '审阅这段改动')
  assert.equal(code, 1, stdout)
  const [id] = await readdir(join(root, '.bridge', 'discussions'))
  const saved = JSON.parse(await readFile(join(root, '.bridge', 'discussions', id!, 'discussion.json'), 'utf8'))
  assert.equal(saved.status, 'partial')
  assert.match(stdout, /审阅未完整结束（partial）/)
  assert.match(stdout, /^- 参与者 B 在互相质疑阶段停止：/m)
  assert.ok(!/mock-author|同意|提出者|理由|空指针|越界|# 讨论记录/.test(stdout), stdout)
})

test('an ordinary discussion prints its report, also when it ended partial', async t => {
  const { run } = await project(t, bound)
  const { code, stdout } = await run('--live', '要不要加缓存？')
  assert.equal(code, 0, stdout)
  assert.match(stdout, /# 讨论记录/)
  assert.match(stdout, /A（mock-author-a）/)
  const partial = await project(t, bound, { nonsense: true })
  const ended = await partial.run('--live', '要不要加缓存？')
  assert.equal(ended.code, 1, ended.stdout)
  assert.match(ended.stdout, /# 讨论记录/)
  assert.match(ended.stdout, /A（mock-author-a）/)
})

test('the terminal shows the version the page shows, and decides on it once', async t => {
  const { root, run } = await project(t, bound)
  assert.equal((await run('--live', '要不要加缓存？')).code, 0)
  const [id] = await readdir(join(root, '.bridge', 'discussions'))
  const calls = async () => (await readFile(join(root, 'mock-author-a', 'calls.jsonl'), 'utf8')).trim().split('\n').length
  const spent = await calls()
  const shown = await run('--show', id!)
  assert.equal(shown.code, 0, shown.stdout)
  const seen = /^版本：(\d+)$/m.exec(shown.stdout)?.[1]
  assert.ok(seen, shown.stdout)
  assert.match(shown.stdout, /^- A：仍可接受$/m)
  assert.match(shown.stdout, /还没有决定/)
  // The page reads the same version from the same database.
  const page = async () => {
    const db = openDatabase(join(root, '.bridge', 'discussions.db'))
    try {
      return await new Discussions({ dir: join(root, '.bridge', 'discussions'), ledger: new DiscussionLedger(db) }).view(id!)
    } finally {
      db.close()
    }
  }
  assert.equal((await page()).revision, seen)

  const decided = await run('--decide', id!, '--choice', 'B', '--note', '先测量', '--seen', seen!)
  assert.equal(decided.code, 0, decided.stdout)
  assert.match(decided.stdout, /^决定已记录。$/m)
  assert.match(decided.stdout, /决定：采纳 B，备注：先测量/)
  assert.match(decided.stdout, /下一步要发出的问题：/)
  const again = await run('--decide', id!, '--choice', 'B', '--note', '先测量', '--seen', seen!)
  assert.equal(again.code, 0)
  assert.match(again.stdout, /已经记录过，没有重复登记/)
  const stale = await run('--decide', id!, '--choice', 'A', '--seen', seen!)
  assert.equal(stale.code, 1)
  assert.equal((await page()).decision?.choice, 'B')
  assert.deepEqual((await readdir(join(root, '.bridge', 'discussions', id!))).filter(name => /decision/.test(name)), [], 'nothing beside the export')
  assert.equal((await run('--decide', id!, '--choice', 'A')).code, 2, 'a decision needs the version it was made on')

  const exported = await run('--export', id!)
  assert.equal(exported.code, 0)
  assert.ok(exported.stdout.startsWith(await readFile(join(root, '.bridge', 'discussions', id!, 'report.md'), 'utf8')))
  assert.match(exported.stdout, /## 你的决定/)
  assert.equal(await calls(), spent, 'reading and deciding call nobody')
  assert.equal((await run('--show', 'no-such-record')).code, 1)

  // Confirming the next step on the version shown runs it once, also when the command is repeated.
  const current = (await page()).revision
  assert.equal((await run('--confirm', id!, '--seen', String(Number(current) - 1))).code, 1, 'an older version')
  assert.equal(await calls(), spent)
  const confirmed = await run('--confirm', id!, '--seen', current)
  assert.equal(confirmed.code, 0, confirmed.stdout)
  assert.match(confirmed.stdout, /^已开始执行：/m)
  assert.match(confirmed.stdout, /第 1 次执行（.*）：已完成。/)
  assert.equal(await calls(), spent + 2)
  const repeated = await run('--confirm', id!, '--seen', current)
  assert.equal(repeated.code, 0)
  assert.match(repeated.stdout, /已经登记过，没有再执行/)
  assert.equal(await calls(), spent + 2)
})

test('an unscored review shows no authors in the terminal and is not exported', async t => {
  const { root, run } = await project(t, bound)
  assert.equal((await run('--live', '--review', 'material.txt', '审阅这段改动')).code, 0)
  const [id] = await readdir(join(root, '.bridge', 'discussions'))
  const shown = await run('--show', id!)
  assert.equal(shown.code, 0)
  assert.match(shown.stdout, /打分前不显示/)
  assert.ok(!/mock-author|同意|空指针|越界|可以接受/.test(shown.stdout), shown.stdout)
  const exported = await run('--export', id!)
  assert.equal(exported.code, 1)
  assert.equal(exported.stdout, '')
  assert.equal((await run('--decide', id!, '--choice', 'A', '--seen', '0'.repeat(16))).code, 1)
})

test('the check shows what a statement must name, as a digest only, and an old statement asks nobody', async t => {
  // The statement format from before B09-01: version and time only.
  const { root, run } = await project(t, () => ({ version: '1.0.0', confirmedAt: new Date().toISOString() }))
  const check = await run('预检')
  assert.match(check.stdout, /^- mock-author-a：不可用，未确认不会产生额外费用$/m)
  assert.ok(check.stdout.includes('本次检查到：路径 ' + join(root, 'mock-author-a', 'client.cjs') + '，版本 1.0.0，账户 ' + accountKey('someone@example.invalid')), check.stdout)
  assert.ok(!check.stdout.includes('someone@'), 'no plain account')
  const live = await run('--live', '要不要加缓存？')
  assert.equal(live.code, 1)
  for (const id of ['mock-author-a', 'mock-author-b']) await assert.rejects(readFile(join(root, id, 'calls.jsonl')), 'nobody was asked')
})
