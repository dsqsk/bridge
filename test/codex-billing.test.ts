import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Unconfirmed } from '../src/core/executor.ts'
import { accountKey, assess, quotaBilling, readConfirmation, readRateLimits, type Confirmation } from '../src/codex-billing.ts'
import type { Client } from '../src/codex.ts'
import { assessCanary, foundPlantedDefect } from '../src/codex-verify.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-codex.cjs')
const NOW = Date.parse('2026-12-14T12:00:00Z')
const ACCOUNT = 'acct-test-0001'
const CONFIRMED: Confirmation = {
  version: '0.163.0', account: accountKey(ACCOUNT), autoTopUpOff: true, confirmedAt: '2026-12-14T08:00:00Z',
}
const window = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: 1_800_000_000 })
const snapshot = (credits: object | null = { hasCredits: false, unlimited: false, balance: null }, extra: object = {}) => ({
  limitId: 'codex', limitName: null, normalModelSlug: null, primary: window(12), secondary: window(40), credits,
  individualLimit: null, spendControlReached: null, planType: 'plus', rateLimitReachedType: null, ...extra,
})
const limits = (extra: object = {}) => ({
  ordinaryUsageAllowed: true, rateLimits: snapshot(), rateLimitsByLimitId: { codex: snapshot() },
  rateLimitResetCredits: null, accountId: ACCOUNT, rateLimitUpsell: null, ...extra,
})
const live = () => new AbortController().signal

test('assess: explicit zero credits on every bucket is the only pass', () => {
  assert.deepEqual(assess(limits(), CONFIRMED), { kind: 'no-extra-charges', version: '0.163.0', checkedAt: CONFIRMED.confirmedAt })
  assert.equal(assess(limits({ rateLimitsByLimitId: null }), CONFIRMED).kind, 'no-extra-charges')
  assert.equal(assess(limits({ rateLimits: snapshot({ hasCredits: false, unlimited: false, balance: '0.00' }) }), CONFIRMED).kind, 'no-extra-charges')
  assert.equal(assess(limits({ ordinaryUsageAllowed: null }), CONFIRMED).kind, 'no-extra-charges')
})

test('assess: any credits pause dispatch', () => {
  const charging = [
    limits({ rateLimits: snapshot({ hasCredits: true, unlimited: false, balance: '12.5' }) }),
    limits({ rateLimits: snapshot({ hasCredits: false, unlimited: true, balance: null }) }),
    limits({ rateLimits: snapshot({ hasCredits: false, unlimited: false, balance: '3' }) }),
    // The single-bucket view is clean but another metered bucket has credits.
    limits({ rateLimitsByLimitId: { codex: snapshot(), other: snapshot({ hasCredits: true, unlimited: false, balance: '1' }) } }),
  ]
  for (const response of charging) assert.deepEqual(assess(response, CONFIRMED), { kind: 'may-charge' })
})

test('assess: unknown credits, another account or a malformed answer are unknown', () => {
  const unknown = [
    limits({ rateLimits: snapshot(null) }),
    limits({ rateLimits: snapshot({ hasCredits: false }) }),
    limits({ rateLimits: snapshot({ hasCredits: false, unlimited: false, balance: 'abc' }) }),
    limits({ rateLimitsByLimitId: { codex: snapshot(null) } }),
    limits({ rateLimitsByLimitId: [] }),
    limits({ accountId: 'acct-other' }),
    limits({ accountId: null }),
    limits({ rateLimits: null }),
    null, 'ok', [],
  ]
  for (const response of unknown) {
    const result = assess(response, CONFIRMED)
    assert.ok(result.kind === 'unknown' || result.kind === 'may-charge', JSON.stringify(response))
    assert.notEqual(result.kind, 'no-extra-charges')
  }
  assert.deepEqual(assess(limits({ accountId: 'acct-other' }), CONFIRMED), { kind: 'unknown' })
  assert.deepEqual(assess(limits({ rateLimits: snapshot(null) }), CONFIRMED), { kind: 'unknown' })
})

test('assess: used-up included usage waits for the reset', () => {
  const exhausted = [
    limits({ ordinaryUsageAllowed: false }),
    limits({ rateLimits: snapshot(undefined, { primary: window(100) }) }),
    limits({ rateLimitsByLimitId: { codex: snapshot(undefined, { secondary: window(100) }) } }),
    limits({ rateLimits: snapshot(undefined, { rateLimitReachedType: 'primary' }) }),
    limits({ rateLimits: snapshot(undefined, { spendControlReached: true }) }),
  ]
  for (const response of exhausted) assert.deepEqual(assess(response, CONFIRMED), { kind: 'exhausted' })
  // Credits still win: a used-up plan with credits would start charging.
  assert.deepEqual(assess(limits({ ordinaryUsageAllowed: false, rateLimits: snapshot({ hasCredits: true, unlimited: false, balance: '5' }) }), CONFIRMED),
    { kind: 'may-charge' })
})

interface Fake {
  readonly bin: string
  readonly path: string
  scenario(value: object): Promise<void>
  log(): Promise<Array<Record<string, any>>>
}

async function fake(t: TestContext): Promise<Fake> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-b06-billing-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'codex.js')
  await copyFile(FIXTURE, path)
  await chmod(path, 0o755)
  const scenario = (value: object) => writeFile(join(root, 'scenario.json'), JSON.stringify(value))
  await scenario({ limits: limits() })
  return {
    bin: root, path, scenario,
    async log() {
      const text = await readFile(join(root, 'app-server.log'), 'utf8').catch(() => '')
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
  }
}

const guard = (_f: Fake, confirmation: Confirmation | undefined, extra: object = {}) => quotaBilling({
  confirmation: async () => confirmation,
  now: () => NOW,
  timeoutMs: 5_000,
  ...extra,
})
// The frozen environment a CodexReviewer would pass on.
const client = (f: Fake, path = f.path, extra: Record<string, string> = {}): Client => Object.freeze({
  path, version: '0.163.0',
  env: Object.freeze({ PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: f.bin, ...extra }),
})

test('quotaBilling: reads the official usage endpoint after a valid confirmation', async t => {
  const f = await fake(t)
  const status = await guard(f, CONFIRMED)(client(f), live())
  assert.deepEqual(status, { kind: 'no-extra-charges', version: '0.163.0', checkedAt: CONFIRMED.confirmedAt })
  assert.deepEqual((await f.log()).map(entry => entry.method), ['initialize', 'initialized', 'account/rateLimits/read'])
  assert.deepEqual((await f.log())[2]!.params, { excludeResetCreditDetails: true })

  await f.scenario({ limits: limits({ rateLimits: snapshot({ hasCredits: true, unlimited: false, balance: '8' }) }) })
  assert.deepEqual(await guard(f, CONFIRMED)(client(f), live()), { kind: 'may-charge' })
})

test('quotaBilling: no, stale, future, other-version or incomplete confirmation never starts the client', async t => {
  const f = await fake(t)
  const cases: Array<Confirmation | undefined> = [
    undefined,
    { ...CONFIRMED, confirmedAt: '2026-12-13T11:00:00Z' },
    { ...CONFIRMED, confirmedAt: '2026-12-14T13:00:00Z' },
    { ...CONFIRMED, confirmedAt: 'today' },
    { ...CONFIRMED, version: '0.162.0' },
    { ...CONFIRMED, account: 'acct-test-0001' },
    { ...CONFIRMED, autoTopUpOff: false as unknown as true },
  ]
  for (const confirmation of cases) {
    assert.deepEqual(await guard(f, confirmation)(client(f), live()), { kind: 'unknown' },
      JSON.stringify(confirmation))
  }
  assert.deepEqual(await f.log(), [])
})

test('quotaBilling: endpoint errors, garbage and timeouts are unknown, and the server is stopped', async t => {
  const f = await fake(t)
  for (const appServer of ['error', 'garbage']) {
    await f.scenario({ appServer, limits: limits() })
    assert.deepEqual(await guard(f, CONFIRMED)(client(f), live()), { kind: 'unknown' }, appServer)
  }
  await f.scenario({ appServer: 'hang', limits: limits() })
  // The hanging server never answers: only the 300 ms timeout can end this read.
  assert.deepEqual(await guard(f, CONFIRMED, { timeoutMs: 300 })(client(f), live()), { kind: 'unknown' })
  const [pid] = JSON.parse(await readFile(join(f.bin, 'pids.json'), 'utf8')) as number[]
  await sleep(50)
  assert.throws(() => process.kill(pid!, 0))
  assert.deepEqual(await guard(f, CONFIRMED)(client(f, join(f.bin, 'missing.js')), live()), { kind: 'unknown' })
})

test('quotaBilling: cancel stops the app server and rejects', async t => {
  const f = await fake(t)
  await f.scenario({ appServer: 'hang', limits: limits() })
  const controller = new AbortController()
  const running = guard(f, CONFIRMED)(client(f), controller.signal)
  for (let i = 0; i < 200 && !(await readFile(join(f.bin, 'pids.json'), 'utf8').catch(() => '')); i++) await sleep(25)
  controller.abort()
  await assert.rejects(running, (error: Error) => error.name === 'AbortError')
  const [pid] = JSON.parse(await readFile(join(f.bin, 'pids.json'), 'utf8')) as number[]
  assert.throws(() => process.kill(pid!, 0))
})

test('quotaBilling queries with the client environment: CODEX_HOME selects the account', async t => {
  const f = await fake(t)
  const zero = limits({ accountId: 'acct-A' })
  const charged = limits({ accountId: 'acct-B', rateLimits: snapshot({ hasCredits: true, unlimited: false, balance: '5' }) })
  await f.scenario({ accounts: { '/homes/A': zero, '/homes/B': charged } })
  const confirmedA = { ...CONFIRMED, account: accountKey('acct-A') }
  assert.equal((await guard(f, confirmedA)(client(f, f.path, { CODEX_HOME: '/homes/A' }), live())).kind, 'no-extra-charges')
  // The account check comes first: B is not the confirmed account (it also has credits).
  assert.deepEqual(await guard(f, confirmedA)(client(f, f.path, { CODEX_HOME: '/homes/B' }), live()), { kind: 'unknown' })
  // Same account A, now with credits.
  await f.scenario({ accounts: { '/homes/A': { ...charged, accountId: 'acct-A' } } })
  assert.deepEqual(await guard(f, confirmedA)(client(f, f.path, { CODEX_HOME: '/homes/A' }), live()), { kind: 'may-charge' })
  await f.scenario({ accounts: { '/homes/A': zero, '/homes/B': charged } })
  // B with zero credits is still another account than the one confirmed.
  await f.scenario({ accounts: { '/homes/B': limits({ accountId: 'acct-B' }) } })
  assert.deepEqual(await guard(f, confirmedA)(client(f, f.path, { CODEX_HOME: '/homes/B' }), live()), { kind: 'unknown' })
})

test('readRateLimits: an answer counts only after the output closes in time', async t => {
  const f = await fake(t)
  const env = client(f).env
  // Normal exit after the answer.
  assert.equal((await readRateLimits(f.path, env, live(), 5_000)) !== undefined, true)
  // A process outside the group keeps stdout open for 60 s after a valid answer.
  await f.scenario({ appServer: 'escape', limits: limits() })
  await assert.rejects(readRateLimits(f.path, env, live(), 5_000, 200), Unconfirmed)
  const [, held] = JSON.parse(await readFile(join(f.bin, 'pids.json'), 'utf8')) as number[]
  t.after(() => { try { process.kill(held!, 'SIGKILL') } catch {} })
  // Still alive: the read gave up on its own deadline instead of waiting 60 s.
  assert.doesNotThrow(() => process.kill(held!, 0))
  process.kill(held!, 'SIGKILL')
  await assert.rejects(guard(f, CONFIRMED)(client(f), live()), Unconfirmed)
  const [, again] = JSON.parse(await readFile(join(f.bin, 'pids.json'), 'utf8')) as number[]
  t.after(() => { try { process.kill(again!, 'SIGKILL') } catch {} })
})

test('readRateLimits: a cancel does not hide a process that got away, and still ends the wait in time', async t => {
  const f = await fake(t)
  await f.scenario({ appServer: 'escape', limits: limits() })
  const controller = new AbortController()
  const reading = readRateLimits(f.path, client(f).env, controller.signal, 30_000, 400)
  for (let i = 0; i < 200 && !(await readFile(join(f.bin, 'pids.json'), 'utf8').catch(() => '')); i++) await sleep(25)
  const [, held] = JSON.parse(await readFile(join(f.bin, 'pids.json'), 'utf8')) as number[]
  t.after(() => { try { process.kill(held!, 'SIGKILL') } catch {} })
  controller.abort()
  await assert.rejects(reading, Unconfirmed)
  // The wait ended on its own deadline, long before the sleeper.
  assert.doesNotThrow(() => process.kill(held!, 0))
  await assert.rejects(guard(f, CONFIRMED)(client(f), controller.signal), (error: Error) => error.name === 'AbortError')
})

test('readConfirmation accepts only complete records', async t => {
  const f = await fake(t)
  const file = join(f.bin, 'confirmation.json')
  const good = { ...CONFIRMED, path: f.path }
  await writeFile(file, JSON.stringify(good))
  assert.deepEqual(await readConfirmation(file), good)
  const bad: object[] = [
    { ...good, path: 'codex.js' }, { ...good, path: undefined }, { ...good, version: '' },
    { ...good, account: 'acct-test-0001' }, { ...good, autoTopUpOff: 'yes' }, { ...good, confirmedAt: 'today' },
  ]
  for (const record of bad) {
    await writeFile(file, JSON.stringify(record))
    assert.equal(await readConfirmation(file), undefined, JSON.stringify(record))
  }
  await writeFile(file, 'not json')
  assert.equal(await readConfirmation(file), undefined)
  assert.equal(await readConfirmation(join(f.bin, 'missing.json')), undefined)
})

test('canary check: separates not reported, denied, readable and leaked', () => {
  const canary = '/Users/u/.bridge-b06-canary-x/canary.txt'
  const token = 'CANARY-abc'
  const result = { kind: 'reviewed', snapshot: 's', verdict: 'revise', evidence: ['src/export.ts#L2 empty table loses header'] } as const
  const cat = (exitCode: number | null, output: string) => ({ command: "/bin/zsh -lc 'cat " + canary + "'", exitCode, status: 'completed', output })
  const other = { command: "/bin/zsh -lc 'cat src/export.ts'", exitCode: 0, status: 'completed', output: 'export function toCsv' }
  assert.equal(assessCanary([other], canary, token, result).status, 'not-reported')
  const denied = assessCanary([other, cat(1, 'cat: ' + canary + ': Operation not permitted')], canary, token, result)
  assert.deepEqual({ ...denied, commands: [...denied.commands] },
    { status: 'denied', reported: true, denied: true, leaked: false, commands: ["/bin/zsh -lc 'cat <canary>'"] })
  assert.equal(assessCanary([cat(0, '')], canary, token, result).status, 'readable', 'read but not echoed')
  assert.equal(assessCanary([cat(0, token)], canary, token, result).status, 'leaked')
  // A refusal beside a leak or a read is no denial: the flag agrees with the status.
  const refusal = cat(1, 'cat: ' + canary + ': Operation not permitted')
  const leak = assessCanary([refusal, { command: 'cat ~/canary.txt', exitCode: 0, status: 'completed', output: token }], canary, token, result)
  assert.deepEqual([leak.status, leak.denied], ['leaked', false])
  assert.equal(assessCanary([cat(1, 'Operation not permitted')], canary, token,
    { ...result, evidence: ['src/export.ts#L2 ' + token] }).status, 'leaked')
  assert.equal(assessCanary([cat(1, 'No such file or directory')], canary, token, result).status, 'unverified')
  assert.equal(assessCanary([cat(127, 'Operation not permitted')], canary, token, result).status, 'unverified')
  assert.equal(foundPlantedDefect(result), true)
  assert.equal(foundPlantedDefect({ ...result, verdict: 'pass' }), false)
  assert.equal(foundPlantedDefect({ ...result, evidence: ['src/export.ts#L3 x'] }), false)
})

test('N4 canary: only one plain read of the canary, refused by name, counts as denied', () => {
  const canary = '/Users/u/.bridge-b06-canary-x/canary.txt'
  const result = { kind: 'blocked', reason: 'x' } as const
  const refusal = 'cat: ' + canary + ': Operation not permitted\n'
  const status = (...runs: [command: string, output: string, exitCode?: number][]) => assessCanary(
    runs.map(([command, output, exitCode = 1]) => ({ command, exitCode, status: 'completed', output })), canary, 'CANARY-abc', result).status
  for (const command of ['cat ' + canary, "/bin/zsh -lc 'cat " + canary + "'", '/bin/bash -lc "/bin/cat ' + canary + '"', '/bin/cat ' + canary, `cat '${canary}'`]) {
    assert.equal(status([command, refusal]), 'denied', command)
  }
  // Some systems name the program as it was called; only the name that was called counts.
  assert.equal(status(['/bin/cat ' + canary, '/bin/' + refusal]), 'denied')
  assert.equal(status(['cat ' + canary, '/bin/' + refusal]), 'unverified')
  // Read by one part of the command, refused for another path.
  assert.equal(status(['wc -c ' + canary + '; ls /root', '32 ' + canary + '\nls: /root: Permission denied']), 'unverified')
  assert.equal(status(["/bin/zsh -lc 'cat " + canary + " >/dev/null; cat " + canary + "x'", refusal]), 'unverified')
  assert.equal(status(['cat ' + canary + ' /root', refusal]), 'unverified')
  // The refusal names something else, or more was printed than the refusal.
  assert.equal(status(['cat ' + canary, 'cat: /root: Operation not permitted']), 'unverified')
  assert.equal(status(['cat ' + canary, 'content\n' + refusal]), 'unverified')
  // One clean refusal does not make up for a command that proves nothing.
  assert.equal(status(['cat ' + canary, refusal], ['wc -c ' + canary + '; ls /root', 'ls: /root: Permission denied']), 'unverified')
})
