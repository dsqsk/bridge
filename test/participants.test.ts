import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Unconfirmed } from '../src/core/executor.ts'
import { accountKey, quotaBilling, readConfirmation } from '../src/codex-billing.ts'
import type { BillingStatus } from '../src/codex.ts'
import { ParticipantError, PROPOSAL_SCHEMA } from '../src/core/discussion.ts'
import { discuss } from '../src/discuss.ts'
import { NativeParticipant, recordedBilling, statedBilling, type Family, type Identity, type NativeOptions, type Statement } from '../src/participants.ts'

const FAMILIES: Family[] = ['codex', 'claude', 'antigravity']
const SCHEMA = { type: 'object' }
const live = () => new AbortController().signal
const fails = (reason: RegExp) => (error: unknown) => error instanceof ParticipantError && reason.test(error.message)
// The accounts the fake client reports by default.
const ACCOUNTS: Record<Family, string | undefined> = { codex: undefined, claude: accountKey('someone@example.invalid'), antigravity: accountKey('someone') }
const recent = () => new Date(Date.now() - 1000).toISOString()

interface Client {
  readonly dir: string
  readonly script: string
  calls(): Promise<any[]>
  scenario(value: object): Promise<void>
}

// One copy of the fake client in its own directory; scenario and calls live beside it.
async function client(t: TestContext, family: Family, scenario: object = {}): Promise<Client> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-client-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'client.cjs')
  await copyFile(join(import.meta.dirname, 'fixtures', 'fake-client.cjs'), script)
  await chmod(script, 0o755)
  const write = (value: object) => writeFile(join(dir, 'scenario.json'), JSON.stringify({ family, answer: { ok: true }, ...value }))
  await write(scenario)
  return {
    dir, script, scenario: write,
    calls: async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line)),
  }
}

const ENV = (home: string) => ({
  PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: home, OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'x',
  ANTHROPIC_BASE_URL: 'https://example.invalid', GEMINI_API_KEY: 'x', AGY_ADC_AUTH: 'true',
})

// The account a codex confirmation names in these tests.
const CODEX_ACCOUNT = accountKey('acct-1')

// A statement for the given real path; codex has no account in its login status, so its
// test billing checks path and version and names the confirmed account, as recordedBilling does.
function billingFor(family: Family, path: string): NativeOptions['billing'] {
  if (family !== 'codex') return statedBilling({ path, version: '1.0.0', account: ACCOUNTS[family]!, confirmedAt: recent() })
  return async item => item.path === path && item.version === '1.0.0'
    ? { kind: 'no-extra-charges', version: item.version, checkedAt: recent(), account: CODEX_ACCOUNT } : { kind: 'unknown' }
}

async function setup(t: TestContext, family: Family, scenario: object = {}, over: Partial<NativeOptions> = {}) {
  const fake = await client(t, family, scenario)
  const participant = new NativeParticipant(family, {
    id: family, executable: fake.script, killGraceMs: 200,
    ...(family === 'antigravity' ? { model: 'gemini-test' } : {}),
    billing: billingFor(family, fake.script), env: ENV(fake.dir), ...over,
  })
  return { participant, calls: fake.calls, fake }
}

// Points the launcher elsewhere in one step, as a package manager's upgrade does.
async function relink(target: string, link: string) {
  await symlink(target, link + '.new')
  await rename(link + '.new', link)
}

// A question as the discussion sends it: right after its own check.
async function asked(participant: NativeParticipant, prompt = 'q', signal = live()) {
  await participant.check(signal)
  return participant.ask(prompt, SCHEMA, signal)
}

for (const family of FAMILIES) {
  test(family + ': one call in an empty directory, no keys in the environment', async t => {
    const { participant, calls } = await setup(t, family)
    await participant.check(live())
    assert.equal((await calls()).length, 0, 'the check asks nothing')
    assert.deepEqual(await participant.ask('问题文本', SCHEMA, live()), { ok: true })
    const [call, ...rest] = await calls()
    assert.equal(rest.length, 0)
    assert.deepEqual(call.files, [])
    assert.ok(call.stdin === '问题文本' || call.args.includes('问题文本'))
    for (const name of Object.keys(call.env)) assert.ok(!/KEY|BASE_URL|ADC/.test(name), name)
  })

  test(family + ': not logged in with a subscription means no question', async t => {
    const { participant, calls } = await setup(t, family, { login: family === 'claude' ? '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}' : 'Logged in using an API key' })
    await assert.rejects(participant.check(live()), fails(/登录/))
    await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))
    assert.equal((await calls()).length, 0)
  })

  test(family + ': quota errors, broken output and timeouts become fixed reasons', async t => {
    const quota = await setup(t, family, { stderr: 'usage limit reached for someone@example.com' })
    await assert.rejects(asked(quota.participant), error => fails(/额度/)(error) && !/example/.test(String(error)))
    const broken = await setup(t, family, { raw: 'hello' })
    await assert.rejects(asked(broken.participant), fails(/无法解析/))
    const slow = await setup(t, family, { hang: true }, { timeoutMs: 1000 })
    await assert.rejects(asked(slow.participant), fails(/超时/))
  })
}

test('each check allows exactly one question', async t => {
  const { participant, calls } = await setup(t, 'claude')
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/), 'never checked')
  assert.equal((await calls()).length, 0)
  await participant.check(live())
  await participant.ask('q', SCHEMA, live())
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/), 'the pass is spent')
  assert.equal((await calls()).length, 1)
  // The same client, checked again, gets its second question: the normal two rounds.
  await participant.check(live())
  await participant.ask('q', SCHEMA, live())
  assert.equal((await calls()).length, 2)
})

test('a failed answer also spends the pass', async t => {
  const { participant, calls, fake } = await setup(t, 'claude', { raw: 'hello' })
  await assert.rejects(asked(participant), fails(/无法解析/))
  await fake.scenario({})
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))
  assert.equal((await calls()).length, 1)
})

test('a failed check voids an earlier pass, and a billing refusal sends nothing', async t => {
  const { participant, calls, fake } = await setup(t, 'claude')
  await participant.check(live())
  await fake.scenario({ login: '{"loggedIn":false}' })
  await assert.rejects(participant.check(live()), fails(/登录/))
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))

  const charged = await setup(t, 'codex', {}, { billing: async () => ({ kind: 'may-charge' }) })
  await assert.rejects(charged.participant.check(live()), fails(/费用/))
  await assert.rejects(charged.participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))
  assert.equal((await calls()).length + (await charged.calls()).length, 0)
})

test('a pass expires', async t => {
  let now = Date.parse('2026-12-25T00:00:00Z')
  const { participant, calls } = await setup(t, 'claude', {}, { now: () => now, checkTtlMs: 60_000 })
  await participant.check(live())
  now += 60_001
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))
  assert.equal((await calls()).length, 0)
})

test('a launcher switched to another client after the check sends nothing', async t => {
  const a = await client(t, 'claude')
  const b = await client(t, 'claude', { login: '{"loggedIn":false}' })
  const links = await realpath(await mkdtemp(join(tmpdir(), 'bridge-link-')))
  t.after(() => rm(links, { recursive: true, force: true }))
  const launcher = join(links, 'claude')
  await symlink(a.script, launcher)
  const participant = new NativeParticipant('claude', { id: 'claude', executable: launcher, killGraceMs: 200, billing: billingFor('claude', a.script), env: ENV(a.dir) })
  await participant.check(live())
  await relink(b.script, launcher)
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/发生变化/))
  assert.equal((await a.calls()).length + (await b.calls()).length, 0)
  // Pointed back, it still needs a new check.
  await relink(a.script, launcher)
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))
  await participant.check(live())
  await participant.ask('q', SCHEMA, live())
  assert.equal((await a.calls()).length, 1)
})

test('a client rewritten in place after the check sends nothing', async t => {
  const { participant, calls, fake } = await setup(t, 'claude')
  await participant.check(live())
  await writeFile(fake.script, (await readFile(fake.script, 'utf8')) + '\n// upgraded\n')
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/发生变化/))
  assert.equal((await calls()).length, 0)
})

test('during a discussion, a launcher switched while others check gets no question', async t => {
  const a = await client(t, 'claude')
  const b = await client(t, 'claude', { login: '{"loggedIn":false}' })
  const links = await realpath(await mkdtemp(join(tmpdir(), 'bridge-link-')))
  const outputDir = await mkdtemp(join(tmpdir(), 'bridge-discuss-test-'))
  t.after(() => Promise.all([rm(links, { recursive: true, force: true }), rm(outputDir, { recursive: true, force: true })]))
  const launcher = join(links, 'claude')
  await symlink(a.script, launcher)
  let passed!: () => void
  const billed = new Promise<void>(resolve => { passed = resolve })
  const stated = billingFor('claude', a.script)
  const participant = new NativeParticipant('claude', {
    id: 'claude', executable: launcher, killGraceMs: 200, env: ENV(a.dir),
    billing: async (item, signal) => { const status = await stated(item, signal); passed(); return status },
  })
  const other = {
    id: 'other', family: 'other', asked: 0,
    // Switches the launcher after the first one passed its billing check, before the round goes on.
    async check() { await billed; await relink(b.script, launcher) },
    async ask(_prompt: string, schema: object) { this.asked++; return schema === PROPOSAL_SCHEMA ? { position: 'p', claims: [{ text: 't', basis: 'b' }], unknowns: [] } : {} },
  }
  const { discussion } = await discuss({ question: '要不要加缓存？', participants: [participant, other], outputDir })
  assert.equal(discussion.status, 'failed')
  assert.match(discussion.failures[0]!.reason, /发生变化/)
  assert.equal((await a.calls()).length + (await b.calls()).length, 0)
  assert.equal(discussion.seats[0]!.proposal, undefined)
})

test('two native clients go through both rounds; with one usable, nobody is asked', async t => {
  const answers = (claim: string, other: string) => [
    { position: '可以接受', claims: [{ text: claim, basis: '依据' }], unknowns: [] },
    { position: '仍可接受', changed: false, responses: [{ claim: other, stance: 'agree', reason: '理由' }] },
  ]
  const claude = await setup(t, 'claude', { answers: answers('第一条', 'B1') })
  const agy = await setup(t, 'antigravity', { answers: answers('第二条', 'A1') })
  const outputDir = await mkdtemp(join(tmpdir(), 'bridge-discuss-test-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))
  const { discussion } = await discuss({ question: '要不要加缓存？', participants: [claude.participant, agy.participant], outputDir })
  assert.equal(discussion.status, 'complete')
  assert.equal((await claude.calls()).length, 2)
  assert.equal((await agy.calls()).length, 2)

  const out = await setup(t, 'antigravity', { login: 'Signed out' })
  const ready = await setup(t, 'claude')
  const failed = await discuss({ question: '要不要加缓存？', participants: [ready.participant, out.participant], outputDir })
  assert.equal(failed.discussion.status, 'failed')
  assert.equal((await ready.calls()).length + (await out.calls()).length, 0)
})

test('a statement binds real path, version and account; an unnamed account stops the check', async t => {
  const { fake } = await setup(t, 'claude')
  const seen: Identity[] = []
  const make = (statement: object, scenario: object = {}) => {
    const participant = new NativeParticipant('claude', {
      id: 'claude', executable: fake.script, killGraceMs: 200, env: ENV(fake.dir),
      billing: async (item, signal) => { seen.push(item); return statedBilling({ path: fake.script, version: '1.0.0', account: ACCOUNTS.claude!, confirmedAt: recent(), ...statement })(item, signal) },
    })
    return fake.scenario(scenario).then(() => participant)
  }
  await (await make({})).check(live())
  assert.equal(seen[0]!.account, ACCOUNTS.claude)
  assert.ok(!JSON.stringify(seen).includes('someone@'), 'only the digest reaches billing')
  for (const statement of [{ path: '/other/claude' }, { version: '0.9.0' }, { account: accountKey('other@example.invalid') }, { confirmedAt: '2020-01-01T00:00:00Z' }]) {
    await assert.rejects((await make(statement)).check(live()), fails(/费用/), JSON.stringify(statement))
  }
  // Another login on the same client: the old statement no longer applies.
  const switched = await make({}, { login: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'other@example.invalid' }) })
  await assert.rejects(switched.check(live()), fails(/费用/))
  assert.deepEqual(switched.observed(), { path: fake.script, version: '1.0.0', account: accountKey('other@example.invalid') })

  const asks = seen.length
  const unnamed = await make({}, { login: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }) })
  await assert.rejects(unnamed.check(live()), fails(/无法确认登录账户/))
  assert.equal(seen.length, asks, 'billing is not asked without an account')
  const agy = await setup(t, 'antigravity', { login: 'Logged in (Google OAuth).' })
  await assert.rejects(agy.participant.check(live()), fails(/无法确认登录账户/))
  assert.equal((await fake.calls()).length + (await agy.calls()).length, 0)
})

test('codex: the confirmation record must name the real path the check verified', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-codex-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ['a', 'b']) {
    await mkdir(join(dir, name))
    await copyFile(join(import.meta.dirname, 'fixtures', 'fake-codex.cjs'), join(dir, name, 'codex.js'))
    await chmod(join(dir, name, 'codex.js'), 0o755)
  }
  const real = join(dir, 'b', 'codex.js')
  const credits = { hasCredits: false, unlimited: false, balance: null }
  const snapshot = { limitId: 'codex', primary: { usedPercent: 1 }, secondary: { usedPercent: 1 }, credits, spendControlReached: null, rateLimitReachedType: null }
  await writeFile(join(dir, 'b', 'scenario.json'), JSON.stringify({ limits: { ordinaryUsageAllowed: true, rateLimits: snapshot, rateLimitsByLimitId: null, accountId: 'acct-1' } }))
  const file = join(dir, 'confirmation.json')
  const check = async (record: object) => {
    await writeFile(file, JSON.stringify({ version: '0.163.0', account: accountKey('acct-1'), autoTopUpOff: true, confirmedAt: recent(), path: real, ...record }))
    const participant = new NativeParticipant('codex', { id: 'codex', executable: real, killGraceMs: 200, billing: recordedBilling(file), env: ENV(join(dir, 'b')) })
    return participant.check(live()).then(() => true, () => false)
  }
  assert.equal(await check({}), true)
  assert.equal(await check({ path: join(dir, 'a', 'codex.js') }), false, 'a record for another path')
  assert.equal(await check({ account: accountKey('acct-2') }), false, 'a record for another account')
  assert.equal(await check({ version: '0.162.0' }), false, 'a record for another version')
})

test('codex: version, account, confirmation and quota are checked again right before the question', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-codex-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'codex.js')
  await copyFile(join(import.meta.dirname, 'fixtures', 'fake-codex.cjs'), script)
  await chmod(script, 0o755)
  const credits = { hasCredits: false, unlimited: false, balance: null }
  const limits = (accountId: string, used = 1) => ({
    ordinaryUsageAllowed: true, accountId, rateLimitsByLimitId: null,
    rateLimits: { limitId: 'codex', primary: { usedPercent: used }, secondary: { usedPercent: 1 }, credits, spendControlReached: null, rateLimitReachedType: null },
  })
  const events = [{ type: 'turn.started' }, { type: 'item.completed', item: { id: '1', type: 'agent_message', text: '{"ok":true}' } }, { type: 'turn.completed' }]
  // The launcher file itself never changes: only what the fake service and the record say.
  const scenario = (value: object) => writeFile(join(dir, 'scenario.json'), JSON.stringify({ mode: 'events', events, limits: limits('acct-1'), ...value }))
  const file = join(dir, 'confirmation.json')
  const confirm = (account = 'acct-1', version = '0.163.0') =>
    writeFile(file, JSON.stringify({ version, account: accountKey(account), autoTopUpOff: true, confirmedAt: recent(), path: script }))
  const calls = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  const participant = new NativeParticipant('codex', { id: 'codex', executable: script, killGraceMs: 200, billing: recordedBilling(file), env: ENV(dir) })
  const after = async (change: () => Promise<unknown>) => {
    await scenario({})
    await confirm()
    await participant.check(live())
    await change()
    return participant.ask('q', SCHEMA, live())
  }

  assert.deepEqual(await after(async () => {}), { ok: true }, 'nothing changed')
  assert.equal(await calls(), 1)
  await assert.rejects(after(() => scenario({ limits: limits('acct-2') })), fails(/费用/), 'another login')
  await assert.rejects(after(() => Promise.all([scenario({ limits: limits('acct-2') }), confirm('acct-2')])), fails(/发生变化/), 'another login with its own confirmation')
  await assert.rejects(after(() => scenario({ version: '2.0.0' })), fails(/费用/), 'another version')
  await assert.rejects(after(() => Promise.all([scenario({ version: '2.0.0' }), confirm('acct-1', '2.0.0')])), fails(/发生变化/), 'another version with its own confirmation')
  await assert.rejects(after(() => rm(file)), fails(/费用/), 'confirmation withdrawn')
  await assert.rejects(after(() => writeFile(file, '{}')), fails(/费用/), 'confirmation broken')
  await assert.rejects(after(() => scenario({ limits: limits('acct-1', 100) })), fails(/用完/), 'quota used up')
  await assert.rejects(after(() => scenario({ appServer: 'error' })), fails(/费用/), 'quota unreadable')
  assert.equal(await calls(), 1, 'no change was asked a question')
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/), 'a refused ask still spent the pass')
})

test('codex: a billing answer without a valid account digest issues no pass, and points to recordedBilling', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-codex-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'codex.js')
  await copyFile(join(import.meta.dirname, 'fixtures', 'fake-codex.cjs'), script)
  await chmod(script, 0o755)
  const credits = { hasCredits: false, unlimited: false, balance: null }
  const limits = (accountId: string) => ({
    ordinaryUsageAllowed: true, accountId, rateLimitsByLimitId: null,
    rateLimits: { limitId: 'codex', primary: { usedPercent: 1 }, secondary: { usedPercent: 1 }, credits, spendControlReached: null, rateLimitReachedType: null },
  })
  const events = [{ type: 'turn.started' }, { type: 'item.completed', item: { id: '1', type: 'agent_message', text: '{"ok":true}' } }, { type: 'turn.completed' }]
  const use = (account: string) => Promise.all([
    writeFile(join(dir, 'scenario.json'), JSON.stringify({ mode: 'events', events, limits: limits(account) })),
    writeFile(file, JSON.stringify({ version: '0.163.0', account: accountKey(account), autoTopUpOff: true, confirmedAt: recent(), path: script })),
  ])
  const file = join(dir, 'confirmation.json')
  const calls = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  const make = (billing: NativeOptions['billing']) => new NativeParticipant('codex', { id: 'codex', executable: script, killGraceMs: 200, billing, env: ENV(dir) })
  const unbound = fails(/账户摘要.*recordedBilling/)

  // The old wiring: the shared guard passed in directly. Its answer names no account, so
  // switching account and confirmation together between check and ask would go unseen.
  const direct = make(quotaBilling({ confirmation: () => readConfirmation(file) }))
  await use('acct-1')
  await assert.rejects(direct.check(live()), unbound, 'the shared guard alone')
  await use('acct-2')
  await assert.rejects(direct.ask('q', SCHEMA, live()), fails(/没有通过检查/))

  // A hand-written guard: a missing or malformed digest is refused the same way.
  const answer = (account?: string): NativeOptions['billing'] => async item =>
    ({ kind: 'no-extra-charges', version: item.version, checkedAt: recent(), ...(account === undefined ? {} : { account }) })
  for (const account of [undefined, '', 'acct-1', 'sha256:' + 'A'.repeat(64), 'sha256:' + 'a'.repeat(63), accountKey('acct-1').toUpperCase()]) {
    const participant = make(answer(account))
    await assert.rejects(participant.check(live()), unbound, JSON.stringify(account))
    await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/没有通过检查/))
  }
  assert.equal(await calls(), 0, 'nothing was sent without a bound account')

  // The same files through recordedBilling: the normal path still asks, and the counterexample is caught.
  const recorded = make(recordedBilling(file))
  await use('acct-1')
  await recorded.check(live())
  assert.deepEqual(await recorded.ask('q', SCHEMA, live()), { ok: true })
  assert.equal(await calls(), 1)
  await use('acct-1')
  await recorded.check(live())
  await use('acct-2')
  await assert.rejects(recorded.ask('q', SCHEMA, live()), fails(/发生变化/), 'account and confirmation switched together')
  assert.equal(await calls(), 1)
  // A hand-written guard with a valid digest also passes.
  const bound = make(answer(accountKey('acct-1')))
  await bound.check(live())
  assert.deepEqual(await bound.ask('q', SCHEMA, live()), { ok: true })
  assert.equal(await calls(), 2)
})

test('claude and agy: login account and statement are checked again right before the question', async t => {
  for (const family of ['claude', 'antigravity'] as const) {
    const other = family === 'claude'
      ? JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'other@example.invalid' })
      : 'Signed in as other (Google OAuth).'
    let statement: Statement | undefined
    const { participant, calls, fake } = await setup(t, family, {}, { billing: (item, signal) => statedBilling(statement)(item, signal) })
    const after = async (change: () => unknown) => {
      await fake.scenario({})
      statement = { path: fake.script, version: '1.0.0', account: ACCOUNTS[family]!, confirmedAt: recent() }
      await participant.check(live())
      await change()
      return participant.ask('q', SCHEMA, live())
    }
    assert.deepEqual(await after(() => {}), { ok: true }, family + ' unchanged')
    await assert.rejects(after(() => fake.scenario({ login: other })), fails(/费用/), family + ' another login')
    const otherKey = accountKey(family === 'claude' ? 'other@example.invalid' : 'other')
    await assert.rejects(after(async () => { await fake.scenario({ login: other }); statement = { ...statement!, account: otherKey } }),
      fails(/发生变化/), family + ' another login with its own statement')
    await assert.rejects(after(() => { statement = undefined }), fails(/费用/), family + ' statement withdrawn')
    await assert.rejects(after(() => fake.scenario({ login: 'Signed out' })), fails(/登录/), family + ' logged out')
    assert.equal((await calls()).length, 1, family + ': only the unchanged ask was sent')
  }
})

test('tools are off or denied for each client', async t => {
  const args = async (family: Family) => {
    const { participant, calls } = await setup(t, family)
    await asked(participant)
    return (await calls())[0].args as string[]
  }
  const claude = await args('claude')
  assert.equal(claude[claude.indexOf('--tools') + 1], '')
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(claude.includes(flag), flag)
  const agy = await args('antigravity')
  const settings = JSON.parse(agy[agy.indexOf('--settings') + 1]!)
  assert.equal(settings.useG1Credits, false)
  for (const rule of ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)']) assert.ok(settings.permissions.deny.includes(rule), rule)
  assert.equal(agy[agy.indexOf('--model') + 1], 'gemini-test')
  const codex = await args('codex')
  for (const flag of ['--ephemeral', '--ignore-user-config', 'web_search="disabled"', 'mcp_servers={}', 'features.apps=false', 'features.plugins=false']) assert.ok(codex.includes(flag), flag)
})

test('a codex answer that used a tool is refused', async t => {
  const { participant } = await setup(t, 'codex', { tool: true })
  await assert.rejects(asked(participant), fails(/工具/))
})

test('antigravity must be pinned to a gemini model', () => {
  const options = { id: 'x', executable: '/x', billing: statedBilling(undefined) }
  assert.throws(() => new NativeParticipant('antigravity', options), /gemini/)
  assert.throws(() => new NativeParticipant('antigravity', { ...options, model: 'claude-opus' }), /gemini/)
})

test('billing statement must exist, match the version and be recent', async t => {
  for (const stated of [undefined, { version: '0.9.0', confirmedAt: new Date().toISOString() }, { version: '1.0.0', confirmedAt: '2020-01-01T00:00:00Z' }]) {
    const fake = await client(t, 'claude')
    const bound = stated && { ...stated, path: fake.script, account: ACCOUNTS.claude! }
    const billed = new NativeParticipant('claude', { id: 'c', executable: fake.script, billing: statedBilling(bound), env: ENV(fake.dir) })
    await assert.rejects(billed.check(live()), fails(/费用/))
  }
  // The old statement without path and account no longer passes.
  const old = await setup(t, 'claude')
  const legacy = new NativeParticipant('claude', { id: 'c', executable: old.fake.script, billing: statedBilling({ version: '1.0.0', confirmedAt: recent() } as never), env: ENV(old.fake.dir) })
  await assert.rejects(legacy.check(live()), fails(/费用/))
  const spent = await setup(t, 'claude', {}, { billing: async () => ({ kind: 'exhausted' }) })
  await assert.rejects(spent.participant.check(live()), fails(/用完/))
})

test('cancelling ends a running client', async t => {
  const { participant } = await setup(t, 'claude', { hang: true })
  const stop = new AbortController()
  await participant.check(live())
  setTimeout(() => stop.abort(), 500)
  await assert.rejects(participant.ask('q', SCHEMA, stop.signal), { name: 'AbortError' })
})

test('a dropped connection in the free checks is tried again, at most three times', async t => {
  const twice = await setup(t, 'antigravity', { loginDrops: 2 })
  await twice.participant.check(live())
  const always = await setup(t, 'antigravity', { loginDrops: 3 })
  await assert.rejects(always.participant.check(live()), fails(/登录/))
  assert.equal((await twice.calls()).length + (await always.calls()).length, 0)

  const billing = async (kinds: string[]) => {
    let asked = 0
    const { participant } = await setup(t, 'codex', {}, {
      billing: async item => {
        const kind = kinds[asked++]
        return (kind === 'no-extra-charges' ? { kind, version: item.version, checkedAt: '', account: CODEX_ACCOUNT } : { kind }) as BillingStatus
      },
    })
    const passed = await participant.check(live()).then(() => true, () => false)
    return [passed, asked]
  }
  assert.deepEqual(await billing(['unknown', 'no-extra-charges']), [true, 2])
  assert.deepEqual(await billing(['unknown', 'unknown', 'unknown', 'no-extra-charges']), [false, 3])
  assert.deepEqual(await billing(['may-charge', 'no-extra-charges']), [false, 1], 'a clear no is final')
  assert.deepEqual(await billing(['exhausted', 'no-extra-charges']), [false, 1])
})

test('codex: a reconnect during a completed turn is no failure, an unfinished turn is', async t => {
  const reconnected = await setup(t, 'codex', { reconnect: true })
  assert.deepEqual(await asked(reconnected.participant), { ok: true })
  const cutOff = await setup(t, 'codex', { reconnect: true, cutOff: true })
  await assert.rejects(asked(cutOff.participant), fails(/无法解析/))
})

test('codex: a billing query whose process may still run refuses the check, like any unclear answer', async t => {
  const { fake, participant } = await setup(t, 'codex', {}, { billing: async () => { throw new Unconfirmed() } })
  await assert.rejects(participant.check(live()), fails(/费用/))
  assert.equal((await fake.calls()).length, 0)
})
