import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BillingStatus } from '../src/codex.ts'
import { ParticipantError } from '../src/core/discussion.ts'
import { NativeParticipant, statedBilling, type Family, type NativeOptions } from '../src/participants.ts'

const FAMILIES: Family[] = ['codex', 'claude', 'antigravity']
const SCHEMA = { type: 'object' }
const live = () => new AbortController().signal
const fails = (reason: RegExp) => (error: unknown) => error instanceof ParticipantError && reason.test(error.message)

async function setup(t: TestContext, family: Family, scenario: object = {}, over: Partial<NativeOptions> = {}) {
  const bin = await mkdtemp(join(tmpdir(), 'bridge-client-'))
  t.after(() => rm(bin, { recursive: true, force: true }))
  const executable = join(bin, 'client.cjs')
  await copyFile(join(import.meta.dirname, 'fixtures', 'fake-client.cjs'), executable)
  await chmod(executable, 0o755)
  await writeFile(join(bin, 'scenario.json'), JSON.stringify({ family, answer: { ok: true }, ...scenario }))
  const participant = new NativeParticipant(family, {
    id: family, executable, killGraceMs: 200,
    ...(family === 'antigravity' ? { model: 'gemini-test' } : {}),
    billing: statedBilling({ version: '1.0.0', confirmedAt: new Date(Date.now() - 1000).toISOString() }),
    env: {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: bin, OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'x',
      ANTHROPIC_BASE_URL: 'https://example.invalid', GEMINI_API_KEY: 'x', AGY_ADC_AUTH: 'true',
    },
    ...over,
  })
  const calls = async () => (await readFile(join(bin, 'calls.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { participant, calls }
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
    const { participant } = await setup(t, family, { login: family === 'claude' ? '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}' : 'Logged in using an API key' })
    await assert.rejects(participant.check(live()), fails(/登录/))
  })

  test(family + ': quota errors, broken output and timeouts become fixed reasons', async t => {
    const quota = await setup(t, family, { stderr: 'usage limit reached for someone@example.com' })
    await assert.rejects(quota.participant.ask('q', SCHEMA, live()), error => fails(/额度/)(error) && !/example/.test(String(error)))
    const broken = await setup(t, family, { raw: 'hello' })
    await assert.rejects(broken.participant.ask('q', SCHEMA, live()), fails(/无法解析/))
    const slow = await setup(t, family, { hang: true }, { timeoutMs: 1000 })
    await assert.rejects(slow.participant.ask('q', SCHEMA, live()), fails(/超时/))
  })
}

test('tools are off or denied for each client', async t => {
  const args = async (family: Family) => {
    const { participant, calls } = await setup(t, family)
    await participant.ask('q', SCHEMA, live())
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
  await assert.rejects(participant.ask('q', SCHEMA, live()), fails(/工具/))
})

test('antigravity must be pinned to a gemini model', () => {
  const options = { id: 'x', executable: '/x', billing: statedBilling(undefined) }
  assert.throws(() => new NativeParticipant('antigravity', options), /gemini/)
  assert.throws(() => new NativeParticipant('antigravity', { ...options, model: 'claude-opus' }), /gemini/)
})

test('billing statement must exist, match the version and be recent', async t => {
  for (const stated of [undefined, { version: '0.9.0', confirmedAt: new Date().toISOString() }, { version: '1.0.0', confirmedAt: '2020-01-01T00:00:00Z' }]) {
    const { participant } = await setup(t, 'claude', {}, { billing: statedBilling(stated) })
    await assert.rejects(participant.check(live()), fails(/费用/))
  }
  const spent = await setup(t, 'claude', {}, { billing: async () => ({ kind: 'exhausted' }) })
  await assert.rejects(spent.participant.check(live()), fails(/用完/))
})

test('cancelling ends a running client', async t => {
  const { participant } = await setup(t, 'claude', { hang: true })
  const stop = new AbortController()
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
      billing: async client => {
        const kind = kinds[asked++]
        return (kind === 'no-extra-charges' ? { kind, version: client.version, checkedAt: '' } : { kind }) as BillingStatus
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
  assert.deepEqual(await reconnected.participant.ask('q', SCHEMA, live()), { ok: true })
  const cutOff = await setup(t, 'codex', { reconnect: true, cutOff: true })
  await assert.rejects(cutOff.participant.ask('q', SCHEMA, live()), fails(/无法解析/))
})
