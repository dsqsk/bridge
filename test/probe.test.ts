import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createManifest } from '../src/artifacts.ts'
import type { AuthorityInput, CheckRecord, Claim, Command, CriterionInput, Examination, Intent, Proof, Proposal } from '../src/ledger.ts'
import { createPolicy, type Policy } from '../src/policy.ts'
import {
  comparable, createProbe, judge, type Bounds, type CheckSpec, type Probe, type ProbeEvidence, type Rule, type Sample,
} from '../src/probe.ts'
import { assess } from '../src/readiness.ts'
import { Runtime, type Checker, type Inconclusive, type NewGoal, type ProjectOptions } from '../src/runtime.ts'
import { openDatabase } from '../src/store.ts'
import { termsFault } from '../src/terms.ts'
import { answer, confirmed, goal, mock, project, recordOf, type Mock, type Turn } from './fixtures/project.ts'

// Checks by trusted programs and the judgement before a delivery. Case numbers are those of section 7
// in docs/reviews/B14-claude-r3.md.

const FILE = 'src/refunds.jsonl'
const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex')
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
const LEDGER = lines({ id: 1, amount: 10 }, { id: 2, amount: 20 })
const WRONG = lines({ id: 1, amount: 10 }, { id: 2, amount: 25 })
const PEAK = { from: '2026-12-01T09:00:00+08:00', to: '2026-12-01T11:00:00+08:00' }

interface Where { readonly base: string, readonly workspace: string, readonly samples: string, readonly evidenceDir: string, readonly stateDir: string }
function dirs(t: test.TestContext): Where {
  const base = mkdtempSync(join(tmpdir(), 'bridge-b14-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const where = { base, workspace: join(base, 'workspace'), samples: join(base, 'samples'), evidenceDir: join(base, 'evidence'), stateDir: join(base, 'state') }
  mkdirSync(join(where.workspace, 'src'), { recursive: true })
  mkdirSync(where.samples)
  writeFileSync(join(where.workspace, FILE), 'old\n')
  return where
}
function sample({ samples }: Where, id: string, body: string, over: Partial<Sample> = {}): Sample {
  const path = join(samples, id)
  writeFileSync(path, body)
  return { id, path, sha256: sha(body), window: PEAK, baseline: { cache: 'cold' }, earlier: [], ...over }
}

const matches: CheckSpec = { name: 'refunds', version: 1, candidate: FILE, samples: ['books'], rule: { kind: 'match', key: 'id', fields: ['amount'] } }
const slow = (over: Partial<CheckSpec> = {}): CheckSpec => ({
  name: 'slow', version: 1, samples: ['trace'], rule: { kind: 'rows', where: { ok: true }, of: { op: 'p95', field: 'ms' }, compare: '>', value: 100 }, ...over,
})
const TRACE = lines({ ok: true, ms: 90 }, { ok: true, ms: 250 }, { ok: false, ms: 9999 })

// ---------- One check at a time ----------

const claimOf = (checks: readonly string[], over: Partial<Claim> = {}, measurement: unknown = { on: 'page' }): Claim => ({
  runId: 7, goalId: 'g', intentId: 'i', branchId: 'b', executor: 'probe', purpose: 'check', access: 'read', inputSnapshot: 'sha256:' + '0'.repeat(64),
  work: {} as Intent['work'], definition: { checks, measurement } as unknown as Claim['definition'], definitionDigest: 'd', materials: [], reports: [], ...over,
})
interface One { readonly spec: CheckSpec, readonly samples?: readonly Sample[], readonly bounds?: Partial<Bounds>, readonly claim?: Partial<Claim>, readonly before?: () => void }
async function once(where: Where, { spec, samples = [], bounds, claim, before }: One): Promise<{ probe: Probe, out: CheckRecord | Inconclusive }> {
  const probe = createProbe({ id: 'probe', specs: [spec], samples, evidenceDir: where.evidenceDir, ...(bounds === undefined ? {} : { bounds }) })
  const { manifest } = await createManifest({ root: where.workspace, allow: ['.'] })
  before?.()
  return { probe, out: await probe.run(claimOf([spec.name], claim), where.workspace, new AbortController().signal, manifest) }
}
const results = (out: CheckRecord | Inconclusive) => ('blocked' in out ? out.blocked : out.observations.map(item => item.result).join())
const measuredBy = async (probe: Probe, out: CheckRecord | Inconclusive): Promise<ProbeEvidence> => {
  if ('blocked' in out) assert.fail(out.blocked)
  return probe.evidence(out.observations[0]!.materialDigest)
}

test('P4 a rule that is not known exactly is refused at registration', t => {
  const where = dirs(t)
  const books = sample(where, 'books', LEDGER)
  const make = (spec: unknown, samples: unknown = [books]) => () =>
    createProbe({ id: 'probe', specs: [spec as CheckSpec], samples: samples as Sample[], evidenceDir: where.evidenceDir })
  const text = { name: 'x', version: 1, candidate: 'a.txt', rule: { kind: 'text' } }
  assert.doesNotThrow(make(text))
  assert.doesNotThrow(make(matches))
  const refused: [string, unknown, unknown?][] = [
    ['unknown field', { ...text, command: 'npm test' }],
    ['unknown rule', { ...text, rule: { kind: 'run', command: 'ls' } }],
    ['unknown field of a rule', { ...text, rule: { kind: 'text', matches: '.*' } }],
    ['function', { ...text, rule: { kind: 'text', includes: () => true } }],
    ['inherited rule', { ...text, rule: { kind: 'constructor' } }],
    ['parent directory', { ...text, candidate: '../a.txt' }],
    ['hidden parent directory', { ...text, candidate: 'src/../../a.txt' }],
    ['absolute path', { ...text, candidate: '/etc/passwd' }],
    ['the workspace itself', { ...text, candidate: '.' }],
    ['no input', { name: 'x', version: 1, rule: { kind: 'text' } }],
    ['two inputs for one', { ...text, samples: ['books'] }],
    ['match without a sample', { ...matches, samples: undefined }],
    ['match without a candidate', { name: 'x', version: 1, samples: ['books'], rule: matches.rule }],
    ['no samples in the list', { ...matches, samples: [] }],
    ['unknown sample', { ...matches, samples: ['other'] }],
    ['a window that ends before it begins', { ...matches, needs: { window: { from: PEAK.to, to: PEAK.from } } }],
    ['a window without a zone', { ...matches, needs: { window: { from: '2026-12-01T09:00:00', to: '2026-12-01T11:00:00' } } }],
    ['a day that does not exist', { ...matches, needs: { window: { from: '2026-02-30T00:00:00Z', to: '2026-03-05T00:00:00Z' } } }],
    ['conditions without samples', { ...text, needs: { baseline: true } }],
    ['comparison', { ...slow(), samples: ['books'], rule: { ...slow().rule, compare: 'about' } }],
    ['infinite limit', { ...slow(), samples: ['books'], rule: { ...slow().rule, value: Infinity } }],
    ['condition left out', matches, [{ ...books, earlier: undefined }]],
    ['relative path of a sample', matches, [{ ...books, path: 'books' }]],
    ['the same sample twice', matches, [books, books]],
  ]
  for (const [name, spec, samples] of refused) assert.throws(make(spec, samples ?? [books]), name)
  assert.throws(() => createProbe({ id: 'probe', specs: [matches, matches], samples: [books], evidenceDir: where.evidenceDir }), /Duplicate check/)
  assert.throws(() => createProbe({ id: 'probe', specs: [matches], samples: [books], evidenceDir: where.evidenceDir, bounds: { milliseconds: 20_000 } }), /Invalid bound/)
})

test('P7 P19 each rule gives the figure it promises, and says so when it cannot', async t => {
  const where = dirs(t)
  const file = (body: string | Buffer) => writeFileSync(join(where.workspace, FILE), body)
  const ask = async (rule: Rule, body: string | Buffer, purpose: Claim['purpose'] = 'check') => {
    file(body)
    return results((await once(where, { spec: { name: 'x', version: 1, candidate: FILE, rule }, claim: { purpose } })).out)
  }
  const rows = (of: object, value: number, compare = '=') => ({ kind: 'rows', of, compare, value }) as Rule
  const twenty = lines(...Array.from({ length: 20 }, (_, index) => ({ ms: index + 1 })))
  assert.equal(await ask({ kind: 'text', includes: '表头' }, '含表头'), 'pass')
  assert.equal(await ask({ kind: 'text', includes: '表头' }, '没有'), 'fail')
  assert.equal(await ask({ kind: 'value', pointer: '/a~1b/1/~0c', equals: { x: [1], y: null } }, JSON.stringify({ 'a/b': [0, { '~c': { y: null, x: [1] } }] })), 'pass')
  assert.equal(await ask({ kind: 'value', pointer: '/length', equals: 1 }, '[5]'), 'fail')
  assert.equal(await ask({ kind: 'value', pointer: '', equals: 'x'.repeat(9000) }, JSON.stringify('x'.repeat(9000))), 'pass')
  assert.equal(await ask(rows({ op: 'p95', field: 'ms' }, 19), twenty), 'pass')
  assert.equal(await ask(rows({ op: 'max', field: 'ms' }, 20), twenty), 'pass')
  assert.equal(await ask(rows({ op: 'min', field: 'ms' }, 1), twenty), 'pass')
  assert.equal(await ask(rows({ op: 'sum', field: 'ms' }, 210), twenty), 'pass')
  assert.equal(await ask(rows({ op: 'count' }, 20, '<'), twenty), 'fail')
  // Nothing there: no rows are zero rows, but they have no largest one.
  assert.equal(await ask(rows({ op: 'count' }, 0), ''), 'pass')
  assert.equal(await ask(rows({ op: 'sum', field: 'ms' }, 0), ''), 'pass')
  assert.match(await ask(rows({ op: 'max', field: 'ms' }, 0), ''), /没有符合条件的数据/)
  // Broken content: not acceptable, but no answer to a question about facts.
  const deep = '['.repeat(1_000_000) + ']'.repeat(1_000_000)
  const broken: [string, Rule, string | Buffer][] = [
    ['not JSON', rows({ op: 'count' }, 0, '>='), '{'], ['not an object', rows({ op: 'count' }, 0, '>='), '[1]\n'],
    ['not a number', rows({ op: 'sum', field: 'ms' }, 0), lines({ ms: '1' })], ['misspelt field', rows({ op: 'sum', field: 'mss' }, 0), lines({ ms: 1 })],
    ['misspelt filter', { kind: 'rows', where: { okk: true }, of: { op: 'count' }, compare: '=', value: 0 }, lines({ ok: true })],
    ['no UTF-8', { kind: 'text', includes: 'a' }, Buffer.from([0x61, 0xff])], ['nested too deep', { kind: 'value', pointer: '', equals: [] }, deep],
    ['a number too large to be one', { kind: 'value', pointer: '', equals: null }, '1e400'],
    ['the same further down', { kind: 'value', pointer: '/a', equals: [null] }, '{"a":[1e400]}'],
    ['a number that is read as another one', { kind: 'value', pointer: '', equals: 1 }, '9007199254740993'],
    // Each number is exact and so is the end, but the 1 is lost on the way.
    ['a sum too large on the way', rows({ op: 'sum', field: 'ms' }, 0), lines(...[-9007199254740990, -9007199254740990, 1, 9007199254740990, 9007199254740990].map(ms => ({ ms })))],
    ['too large a sum', rows({ op: 'sum', field: 'ms' }, 0), '{"ms":9007199254740991}\n{"ms":9007199254740991}\n'],
  ]
  for (const [name, rule, body] of broken) {
    assert.match(await ask(rule, body), /^候选无法用于检查 x/, name)
    assert.equal(await ask(rule, body, 'acceptance'), 'fail', name)
  }
})

test('P7 candidate and sample are compared row by row, and repeated or missing keys are not guessed', async t => {
  const where = dirs(t)
  const ask = async (mine: string, frozen: string, purpose: Claim['purpose'] = 'acceptance') => {
    writeFileSync(join(where.workspace, FILE), mine)
    return once(where, { spec: matches, samples: [sample(where, 'books', frozen)], claim: { purpose } })
  }
  assert.equal(results((await ask(LEDGER, lines({ amount: 20, id: 2 }, { id: 1, amount: 10 }))).out), 'pass')
  const { probe, out } = await ask(lines({ id: 1, amount: 11 }, { id: 3, amount: 1 }), LEDGER)
  assert.equal(results(out), 'fail')
  const [seen] = (await measuredBy(probe, out)).observations
  assert.deepEqual([seen!.measured, seen!.examples], [
    { kind: 'match', candidate: 2, sample: 2, missing: 1, extra: 1, different: 1 }, ['缺少 2', '多出 3', '1 的 amount 不一致'],
  ])
  assert.equal(results((await ask(lines({ id: '1', amount: 10 }, { id: 2, amount: 20 }), LEDGER)).out), 'fail')
  assert.equal(results((await ask(lines({ id: 1 }, { id: 2, amount: 20 }), LEDGER)).out), 'fail')
  assert.equal(results((await ask(LEDGER + LEDGER, LEDGER)).out), 'fail')
  assert.match(results((await ask(LEDGER + LEDGER, LEDGER, 'check')).out), /键 1 重复/)
  // Nothing on both sides agrees, nothing on one side does not.
  assert.deepEqual([results((await ask('', '')).out), results((await ask(LEDGER, '')).out), results((await ask('', LEDGER)).out)], ['pass', 'fail', 'fail'])
  // The sample itself is no use. That is never the fault of the candidate.
  for (const [frozen, why] of [[LEDGER + LEDGER, /重复/], ['{"id":1,"amount":1e400}', /无法精确读取/], [lines({ id: 1 }), /没有字段 amount/], ['{', /不是 JSON/]] as const) {
    assert.match(results((await ask(LEDGER, frozen)).out), new RegExp('^样例 books 无法用于检查 refunds.*' + why.source))
  }
})

test('P3 P4 P24 nothing outside the snapshot is read, and nothing blocks the check', async t => {
  const where = dirs(t)
  const file = join(where.workspace, FILE)
  const spec: CheckSpec = { name: 'x', version: 1, candidate: FILE, rule: { kind: 'text', includes: 'secret' } }
  writeFileSync(join(where.base, 'refunds.jsonl'), 'secret')
  const cases: [string, () => void, RegExp][] = [
    ['changed', () => writeFileSync(file, 'secret'), /与候选版本不符/],
    ['gone', () => rmSync(file), /读不到/],
    ['a link', () => { rmSync(file); symlinkSync(join(where.base, 'refunds.jsonl'), file) }, /读不到/],
    // Equal content behind it, so only the look at the directories can notice.
    ['a linked directory', () => { renameSync(join(where.workspace, 'src'), join(where.base, 'moved')); symlinkSync(join(where.base, 'moved'), join(where.workspace, 'src')) }, /目录在检查时被改动/],
    ['a pipe', () => { rmSync(file); assert.equal(spawnSync('mkfifo', [file]).status, 0) }, /不是普通文件/],
  ]
  for (const [name, before, why] of cases) {
    rmSync(where.workspace, { recursive: true, force: true })
    rmSync(join(where.base, 'moved'), { recursive: true, force: true })
    mkdirSync(join(where.workspace, 'src'), { recursive: true })
    writeFileSync(file, 'plain')
    // An acceptance does not fail for it either: it is not what was handed in.
    assert.match(results((await once(where, { spec, claim: { purpose: 'acceptance' }, before })).out), why, name)
  }
  // Not in the snapshot: links and secrets never get in, so there is no such file.
  rmSync(where.workspace, { recursive: true, force: true })
  mkdirSync(join(where.workspace, 'src'), { recursive: true })
  symlinkSync(join(where.base, 'refunds.jsonl'), file)
  assert.match(results((await once(where, { spec })).out), /没有文件/)
  assert.equal(results((await once(where, { spec, claim: { purpose: 'acceptance' } })).out), 'fail')
  // Whether it exists is the question itself here, so that has an answer.
  assert.equal(results((await once(where, { spec: { ...spec, rule: { kind: 'text' } } })).out), 'fail')
})

test('P3 nothing a checker relies on may lie in the workspace, not even through a link', async t => {
  const where = dirs(t)
  const trace = sample(where, 'trace', TRACE)
  const within = join(where.workspace, 'trace')
  writeFileSync(within, TRACE)
  const byLink = join(where.base, 'link')
  const nowhere = join(where.base, 'nowhere')
  symlinkSync(join('workspace', 'later'), nowhere)
  symlinkSync(where.workspace, byLink)
  // The check never gets the path of the workspace, so only the engine can notice.
  const begin = (path: string, evidenceDir = where.evidenceDir) => {
    const checker = createProbe({ id: 'probe', specs: [slow()], samples: [{ ...trace, path }], evidenceDir })
    assert.deepEqual(checker.detached, ['slow'])
    return start(t, where, { checkers: [checker] })
  }
  for (const [path, evidence] of [[within], [join(byLink, 'trace')], [trace.path, join(where.workspace, 'new', 'evidence')], [trace.path, join(byLink, 'evidence')], [trace.path, nowhere]] as const) {
    await assert.rejects(begin(path, evidence), /must not keep .* in the workspace/)
  }
  await begin(trace.path)
})

test('P6 P19 beyond a bound nothing is said, and nothing is left behind', async t => {
  const where = dirs(t)
  writeFileSync(join(where.workspace, FILE), LEDGER)
  const books = sample(where, 'books', LEDGER)
  const more = ['a', 'b', 'c'].map(id => sample(where, id, LEDGER))
  const bounds: [Partial<Bounds>, RegExp][] = [
    [{ file: 5 }, /超过 5 字节/], [{ total: LEDGER.length + 5 }, /合计超过/], [{ rows: 3 }, /超过 3 行/], [{ milliseconds: 0 }, /超过 0 毫秒/],
  ]
  for (const [limit, why] of bounds) assert.match(results((await once(where, { spec: matches, samples: [books], bounds: limit })).out), why)
  const many: One = { spec: { ...matches, samples: ['a', 'b', 'c'] }, samples: more }
  assert.match(results((await once(where, { ...many, bounds: { samples: 2 } })).out), /样例超过 2 个/)
  assert.equal(existsSync(where.evidenceDir), false)
  assert.equal(results((await once(where, many)).out), 'pass,pass,pass')
  const changed = await once(where, { spec: matches, samples: [books], before: () => writeFileSync(books.path, WRONG) })
  assert.deepEqual(changed.out, { blocked: '样例 books 与登记的内容不同', cause: 'invalid' })
  const probe = createProbe({ id: 'probe', specs: [slow()], samples: [sample(where, 'trace', TRACE)], evidenceDir: where.evidenceDir })
  await assert.rejects(async () => probe.run(claimOf(['slow']), '', AbortSignal.abort(new Error('told to stop'))), /told to stop/)
})

test('P9 a sample from another time, or of unknown conditions, answers nothing', async t => {
  const where = dirs(t)
  const ask = async (needs: NonNullable<CheckSpec['needs']>, over: Partial<Sample>, spec: Partial<CheckSpec> = {}) =>
    results((await once(where, { spec: slow({ needs, ...spec }), samples: [sample(where, 'trace', TRACE, over)] })).out)
  assert.equal(await ask({ window: PEAK, baseline: true, earlier: true }, {}), 'pass')
  // The same time in another zone.
  assert.equal(await ask({ window: PEAK }, { window: { from: '2026-12-01T01:00:00Z', to: '2026-12-01T03:00:00Z' } }), 'pass')
  assert.equal(await ask({ window: PEAK }, { window: { from: '2026-12-01T10:00:00+08:00', to: '2026-12-01T12:00:00+08:00' } }),
    '样例 trace 缺少 2026-12-01T09:00:00+08:00 至 2026-12-01T10:00:00+08:00 的观测')
  assert.match(await ask({ window: PEAK }, { window: { from: '2026-12-01T02:00:00+08:00', to: '2026-12-01T04:00:00+08:00' } }), /缺少 2026-12-01T09.* 至 2026-12-01T11/)
  assert.match(await ask({ window: PEAK }, { window: 'missing' }), /没有记录观测时间/)
  assert.match(await ask({ baseline: true }, { baseline: 'missing' }), /没有记录运行基线/)
  assert.match(await ask({ earlier: true }, { earlier: 'missing' }), /没有记录先前做过的试探/)
  assert.match(await ask({}, {}, { measurement: { on: 'other' } }), /另一种测量条件/)
  // Two halves do not make a whole: every sample has to cover the time by itself.
  const halves = [sample(where, 'a', TRACE, { window: { ...PEAK, to: '2026-12-01T10:00:00+08:00' } }), sample(where, 'b', TRACE, { window: { ...PEAK, from: '2026-12-01T10:00:00+08:00' } })]
  assert.match(results((await once(where, { spec: slow({ samples: ['a', 'b'], needs: { window: PEAK } }), samples: halves })).out), /样例 a 缺少/)
})

test('P5 a check does its work where processes, the network and writing to the workspace are forbidden', async t => {
  const where = dirs(t)
  writeFileSync(join(where.workspace, FILE), WRONG)
  const books = sample(where, 'books', LEDGER)
  const { manifest } = await createManifest({ root: where.workspace, allow: ['.'] })
  const src = (name: string) => new URL('../src/' + name, import.meta.url).href
  const script = join(where.base, 'alone.mjs')
  writeFileSync(script, `
    const { createProbe } = await import(${JSON.stringify(src('probe.ts'))})
    const { default: net } = await import('node:net')
    const { default: dns } = await import('node:dns')
    const deny = () => { process.stdout.write('NETWORK'); process.exit(3) }
    net.Socket.prototype.connect = deny; dns.lookup = deny; globalThis.fetch = deny
    const probe = createProbe(${JSON.stringify({ id: 'probe', specs: [matches], samples: [books], evidenceDir: where.evidenceDir })})
    const out = await probe.run(${JSON.stringify(claimOf(['refunds']))}, ${JSON.stringify(where.workspace)}, new AbortController().signal, ${JSON.stringify(manifest)})
    process.stdout.write(out.blocked ?? out.observations.map(item => item.result).join())
    try { (await import('node:fs')).writeFileSync(${JSON.stringify(join(where.workspace, 'x'))}, 'x'); process.stdout.write(' WROTE') } catch (error) { process.stdout.write(' ' + error.code) }
    try { (await import('node:child_process')).spawnSync('true'); process.stdout.write(' SPAWNED') } catch (error) { process.stdout.write(' ' + error.code) }
  `)
  mkdirSync(where.evidenceDir)
  // Node's own permission model: no child processes, no workers, writing to the evidence directory only.
  const ran = spawnSync(process.execPath, ['--no-warnings', '--experimental-strip-types', '--permission', '--allow-fs-read=*',
    `--allow-fs-write=${where.evidenceDir}/*`, script], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(ran.stdout, 'fail ERR_ACCESS_DENIED ERR_ACCESS_DENIED', ran.stderr)
  // Nothing that could start a program or a connection is within its reach.
  const seen = new Set<string>()
  const visit = (path: string) => {
    if (seen.has(path)) return
    seen.add(path)
    const text = readFileSync(path, 'utf8')
    assert.doesNotMatch(text, /\beval\(|new Function|\bimport\(|\bfetch\(|createRequire/, path)
    for (const [, kind, from] of text.matchAll(/^(?:import|export) (type )?[^'\n]*(?:\n[^'\n]*)*? from '([^']+)'/gm)) {
      if (kind) continue
      if (from!.startsWith('.')) visit(join(dirname(path), from!))
      else assert.ok(['node:crypto', 'node:fs', 'node:fs/promises', 'node:path', 'node:util', 'node:sqlite'].includes(from!), `${path} imports ${from}`)
    }
  }
  visit(fileURLToPath(new URL('../src/probe.ts', import.meta.url)))
  assert.ok(seen.size >= 3)
})

test('P8 observations stand for each other only under the same known conditions', async t => {
  const where = dirs(t)
  const seen = async (over: Partial<Sample> = {}, spec: Partial<CheckSpec> = {}, measurement?: unknown, body = TRACE) => {
    const probe = createProbe({ id: 'probe', specs: [slow(spec)], samples: [sample(where, 'trace', body, over)], evidenceDir: where.evidenceDir })
    return measuredBy(probe, await probe.run(claimOf(['slow'], {}, measurement), '', new AbortController().signal))
  }
  const base = await seen()
  assert.deepEqual(comparable(base, await seen()), { same: true, differences: [] })
  // Its own snapshot does not matter to a check that never looks at it.
  assert.equal(comparable(base, { ...await seen(), snapshot: 'other' }).same, true)
  const changed: [string, ProbeEvidence][] = [
    ['samples', await seen({}, {}, undefined, TRACE + lines({ ok: true, ms: 1 }))], ['specs', await seen({}, { version: 2 })],
    ['measurement', await seen({}, {}, { on: 'warm' })], ['window', await seen({ window: { ...PEAK, to: '2026-12-01T12:00:00+08:00' } })],
    ['baseline', await seen({ baseline: { cache: 'warm' } })], ['earlier', await seen({ earlier: ['清过缓存'] })],
    ['program', { ...base, environment: { ...base.environment, program: 'probe/0' } }], ['node', { ...base, environment: { ...base.environment, node: 'v1' } }],
  ]
  for (const [name, other] of changed) assert.deepEqual(comparable(base, other).differences, [name])
  const unknown = await seen({ window: 'missing', baseline: 'missing', earlier: 'missing' })
  assert.deepEqual(comparable(unknown, unknown).differences, ['window', 'baseline', 'earlier'])
  // With a candidate, its snapshot counts, and so do the samples next to it.
  writeFileSync(join(where.workspace, FILE), LEDGER)
  const run = async () => { const { probe, out } = await once(where, { spec: matches, samples: [sample(where, 'books', LEDGER)] }); return measuredBy(probe, out) }
  const one = await run()
  assert.deepEqual(comparable(one, { ...await run(), snapshot: 'other' }).differences, ['candidate'])
  assert.throws(() => judge(matches.rule, base.observations[0]!.measured), /another rule/)
})

test('P11 P26 terms that cannot be read exactly allow nothing', () => {
  const now = Date.parse('2026-12-25T00:00:00Z')
  const inputs = { read: ['src/a'], samples: ['s'] }
  const terms = (over = {}) => JSON.stringify({ read: ['src'], samples: ['s'], until: '2026-12-26T00:00:00+08:00', ...over })
  assert.equal(termsFault(undefined, undefined, now), undefined)
  assert.equal(termsFault(terms(), inputs, now), undefined)
  assert.equal(termsFault(terms({ read: ['.'] }), inputs, now), undefined)
  for (const bad of ['', '{}', 'null', '[]', '只读 src', terms({ until: undefined }), terms({ read: undefined }), terms({ samples: 's' }), terms({ note: 'x' }),
    terms({ until: '2026-12-26' }), terms({ until: '2026-12-26T00:00:00' }), terms({ until: '2026-02-30T00:00:00Z' }), terms({ read: ['../x'] })]) {
    assert.equal(termsFault(bad, inputs, now), '授权条款无法识别', bad)
  }
  assert.equal(termsFault(terms({ until: '2026-12-25T00:00:00Z' }), inputs, now), '授权已过期')
  assert.equal(termsFault(terms({ read: [] }), inputs, now), '授权不包括文件 src/a')
  assert.equal(termsFault(terms({ read: ['sr'] }), inputs, now), '授权不包括文件 src/a')
  for (const path of ['src/../secret', '/etc/passwd', '../x']) {
    assert.equal(termsFault(terms({ read: ['.'] }), { ...inputs, read: [path] }, now), path === 'src/../secret' ? undefined : '授权不包括文件 ' + path)
    assert.equal(termsFault(terms(), { ...inputs, read: [path] }, now), '授权不包括文件 ' + path)
  }
  assert.equal(termsFault(terms({ samples: [] }), inputs, now), '授权不包括样例 s')
  assert.equal(termsFault(terms(), undefined, now), '检查器没有说明要读什么')
})

test('P13 evidence measured under other conditions is a gap, wherever it comes from', () => {
  const proof = { question: { questionId: 'q', version: 1 }, needed: true, currentMeasurement: false, run: { id: 3 } } as unknown as Proof
  const examination = {
    goal: { id: 'g', version: 1, status: 'active', state: { goal: { goalRevision: 1 }, candidate: { snapshotId: 's' } } },
    gaps: [], unfinished: [], pending: [], unresolved: [], optional: [], review: { runId: 2, verdict: 'pass', faults: [] }, evidence: [proof],
  } as unknown as Examination
  const facts = { audits: [{ faults: [], notes: [] }], workspace: [], writing: [], queuedWrites: [] }
  assert.deepEqual(assess(examination, facts).gaps.map(item => item.kind), ['measurement_changed'])
  assert.equal(assess({ ...examination, evidence: [{ ...proof, currentMeasurement: true }] }, facts).ready, true)
})

// ---------- In the engine ----------

const criterion = (id = 'refunds', over: Partial<CriterionInput> = {}): CriterionInput =>
  ({ criterionId: id, version: 1, required: true, requiredChecks: [id], confirmation: 'objective', text: '退款与账目一致', ...over })
const submitted = { kind: 'submitted', artifact: { kind: 'code', snapshot: '作者自称', evidence: [FILE] } }
const write = (body: string): Turn => work => { writeFileSync(join(work.workspace, FILE), body); return submitted }
const verdict = (value: 'pass' | 'revise' | 'dispute'): Turn => work =>
  ({ kind: 'reviewed', snapshot: work.role === 'reviewer' ? work.artifact.snapshot : '', verdict: value, evidence: [FILE + ' 看过'] })

interface Bench { readonly runtime: Runtime, readonly author: Mock, readonly reviewer: Mock, readonly where: Where }
interface Setup { readonly author?: Turn[], readonly reviewer?: Turn[], readonly checkers?: readonly Checker[], readonly over?: Partial<ProjectOptions> }
async function start(t: test.TestContext, where: Where, { author = [write(LEDGER)], reviewer = [verdict('pass'), verdict('pass'), verdict('pass')], checkers, over }: Setup = {}): Promise<Bench> {
  const team = { author: mock('author', author), reviewer: mock('reviewer', reviewer) }
  const runtime = await Runtime.start({
    stateDir: where.stateDir, workspace: where.workspace, allow: ['.'], executors: [team.author, team.reviewer],
    project: project(checkers ?? [standard(where)], over),
  })
  t.after(() => runtime.close().catch(() => undefined))
  return { runtime, ...team, where }
}
const standard = (where: Where, specs: readonly CheckSpec[] = [matches, slow()], samples: Partial<Record<'books' | 'trace', Sample>> = {}) => createProbe({
  id: 'probe', specs, evidenceDir: where.evidenceDir, samples: [samples.books ?? sample(where, 'books', LEDGER), samples.trace ?? sample(where, 'trace', TRACE)],
})
const create = async ({ runtime }: Bench, over: Partial<NewGoal> = {}) => {
  const made = await runtime.createGoal('kun', 'create', goal({ criteria: [criterion()], ...over }))
  assert.equal(made.r, 'accepted', JSON.stringify(made))
}
let ids = 0
type Sent = Parameters<Runtime['command']>[2]
const send = ({ runtime }: Bench, command: Sent) => {
  const result = runtime.command('kun', 'c' + ++ids, command)
  if (result.r === 'rejected') assert.fail(JSON.stringify(result))
  return result.outcome
}
type Spec = Extract<Command, { kind: 'register' }>['spec']
const register = (bench: Bench, over: Partial<Spec> & { readonly questionId: string }, options: Record<string, string> = {}, goalRevision = 1) => send(bench, {
  kind: 'register', goalId: 'g', goalRevision, expectedVersion: null, text: '问题 ' + over.questionId, options,
  spec: { kind: 'fact', impact: 'delivery', scope: 'goal', dependsOn: [], expectedChecks: ['slow'], usesStatement: false, usesSnapshot: false, ...over },
})
const tradeoff = (bench: Bench, questionId: string) =>
  register(bench, { questionId, kind: 'tradeoff', expectedChecks: [], options: ['a', 'b'] }, { a: '甲', b: '乙' })
const reopen = (bench: Bench, questionId: string, version = 1, goalRevision = 1) => send(bench, { kind: 'reopen', goalId: 'g', goalRevision, target: { questionId, version } })
const measure = (bench: Bench, measurement: unknown) => send(bench, { kind: 'measurement', goalId: 'g', goalRevision: 1, measurement })
const allow = (bench: Bench, version: number, terms?: string, perms: AuthorityInput['perms'] = []) =>
  send(bench, { kind: 'authority', goalId: 'g', authority: { version, holds: [], perms, ...(terms === undefined ? {} : { terms }) } })
const briefOf = async ({ runtime }: Bench) => (await runtime.brief('g')).goals[0]!
const open = async (bench: Bench) => (await briefOf(bench)).questions.map(item => item.ref.questionId)
const asked = async (bench: Bench) => (await briefOf(bench)).questions.filter(item => item.ref.questionId.startsWith('ask:') && item.status === 'open')
const drain = async ({ runtime }: Bench) => (await runtime.drain()).map(item => item.status)
const gaps = async ({ runtime }: Bench) => [...new Set((await runtime.verifyGoal('g')).gaps.map(item => item.kind))]
const ready = async (bench: Bench) => { const found = await bench.runtime.verifyGoal('g'); assert.deepEqual(found.gaps, []); assert.equal(found.ready, true); return found }
// What the author was told when it was sent back.
const feedbackOf = ({ author }: Bench) => { const work = author.works[1]!; return work.role === 'author' ? work.feedback.join() : '' }
const evidenceOf = async (bench: Bench, questionId: string) => (await briefOf(bench)).evidence.filter(item => item.question.questionId === questionId)

test('P1 a fact that a sample can settle is settled without asking, and the goal gets ready', async t => {
  const bench = await start(t, dirs(t))
  await create(bench)
  register(bench, { questionId: 'peak', impact: 'start' })
  const first = await bench.runtime.step()
  assert.deepEqual([first.status, bench.author.works.length, bench.reviewer.works.length], ['run_reported', 0, 0])
  assert.equal((await open(bench)).includes('peak'), false)
  assert.deepEqual(await drain(bench), ['run_reported', 'run_reported', 'run_reported'])
  const found = await ready(bench)
  assert.deepEqual([found.unverified, found.queuedWrites, found.basis.reviewRun], [[], [], 4])
  assert.match(found.basis.candidate!, /^sha256:/)
  assert.equal((await briefOf(bench)).decisions.some(item => item.kind === 'answer'), false)
})

test('P2 a counterexample sends the candidate back before a reviewer is even asked', async t => {
  const bench = await start(t, dirs(t), { author: [write(WRONG), write(LEDGER)] })
  await create(bench)
  register(bench, { questionId: 'fine', expectedChecks: ['quick'], impact: 'none' })
  // The author claims success.
  await bench.runtime.step()
  const failed = await bench.runtime.step()
  assert.deepEqual([failed.status, bench.reviewer.works.length], ['run_reported', 0])
  assert.ok((await gaps(bench)).includes('requirement'))
  await drain(bench)
  assert.equal(bench.author.works.length, 2)
  assert.match(feedbackOf(bench), /检查 refunds 未通过/)
  assert.equal((await asked(bench)).length, 0)
  await ready(bench)
})

test('P2 a counterexample beats two models that both said it passes', async t => {
  const where = dirs(t)
  // At first the frozen sample itself is wrong, so everybody agrees.
  let bench = await start(t, where, { author: [write(WRONG)], checkers: [standard(where, undefined, { books: sample(where, 'books', WRONG) })] })
  await create(bench)
  await drain(bench)
  await ready(bench)
  assert.equal(bench.reviewer.works.length, 1)
  await bench.runtime.close()
  bench = await start(t, where, { author: [write(LEDGER)] })
  assert.deepEqual(await gaps(bench), ['evidence_invalid'])
  reopen(bench, 'q-acc-refunds', (await evidenceOf(bench, 'q-acc-refunds'))[0]!.question.version)
  assert.equal((await bench.runtime.step()).status, 'run_reported')
  assert.deepEqual((await evidenceOf(bench, 'q-acc-refunds')).map(item => item.result), ['fail'])
  assert.ok((await gaps(bench)).includes('requirement'))
  await drain(bench)
  assert.deepEqual([bench.author.works.length, bench.reviewer.works.length], [1, 1])
  await ready(bench)
})

test('P2 a fact that the sample refutes is closed as not holding', async t => {
  const where = dirs(t)
  const bench = await start(t, where, { checkers: [standard(where, [matches, slow()], { trace: sample(where, 'trace', lines({ ok: true, ms: 5 })) })] })
  await create(bench)
  register(bench, { questionId: 'peak' })
  await drain(bench)
  assert.deepEqual((await evidenceOf(bench, 'peak')).map(item => item.result), ['fail'])
  assert.equal((await open(bench)).includes('peak'), false)
})

test('P7 results that differ are all kept and settle nothing', async t => {
  const where = dirs(t)
  const bodies = [LEDGER, LEDGER, WRONG].map((body, index) => sample(where, 's' + index, body))
  const three = { samples: ['s0', 's1', 's2'] }
  const probe = createProbe({ id: 'probe', evidenceDir: where.evidenceDir, samples: bodies, specs: [{ ...matches, ...three },
    { name: 'slow', version: 1, ...three, rule: { kind: 'rows', of: { op: 'sum', field: 'amount' }, compare: '=', value: 30 } }] })
  const bench = await start(t, where, { author: [write(LEDGER), write(LEDGER + '\n')], checkers: [probe] })
  await create(bench)
  register(bench, { questionId: 'sum', impact: 'start' })
  await bench.runtime.step()
  const [question] = await asked(bench)
  assert.match(question!.text, /slow 有 2 条通过、1 条不通过，记录：.*\.json/)
  send(bench, answer(question!.ref.questionId, 'stop'))
  reopen(bench, question!.ref.questionId)
  assert.equal((await evidenceOf(bench, 'sum')).length, 0)
  assert.ok((await gaps(bench)).includes('requirement'))
  // For a criterion they are all recorded, contradict each other and go back to the author.
  const other = await start(t, { ...where, stateDir: join(where.base, 'other'), workspace: second(where) }, { author: [write(LEDGER), write(LEDGER + '\n')], checkers: [probe] })
  await create(other)
  await other.runtime.step()
  await other.runtime.step()
  assert.deepEqual((await evidenceOf(other, 'q-acc-refunds')).map(item => item.result), ['pass', 'pass', 'fail'])
  assert.deepEqual((await briefOf(other)).questions.map(item => item.status), ['conflict'])
  await other.runtime.step()
  assert.equal(other.author.works.length, 2)
})
function second({ base }: Where): string {
  const workspace = join(base, 'second')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, FILE), 'old\n')
  return workspace
}

test('P9 P20 what is missing is named, every answer leads somewhere, and nothing repeats by itself', async t => {
  const where = dirs(t)
  const early = { from: '2026-12-01T02:00:00+08:00', to: '2026-12-01T04:00:00+08:00' }
  const specs = [matches, slow({ needs: { window: PEAK } })]
  const lacking = standard(where, specs, { trace: sample(where, 'trace', TRACE, { window: early }) })
  let bench = await start(t, where, { checkers: [lacking] })
  await create(bench)
  register(bench, { questionId: 'peak', impact: 'start' })
  assert.deepEqual(await drain(bench), ['run_failed'])
  const [first] = await asked(bench)
  assert.match(first!.text, /^检查得不出结论：样例 trace 缺少 2026-12-01T09.* 的观测。/)
  assert.deepEqual(Object.values(first!.options), ['已补齐，再查一次', '停止'])
  assert.equal((await evidenceOf(bench, 'peak')).length, 0)
  // Not mended: it stops again and says so once more.
  send(bench, answer(first!.ref.questionId, 'retry'))
  assert.deepEqual(await drain(bench), ['run_failed'])
  const [second] = await asked(bench)
  assert.equal(second!.ref.questionId, 'ask:2.0')
  send(bench, answer('ask:2.0', 'stop'))
  assert.deepEqual([await drain(bench), (await briefOf(bench)).hold?.reason], [[], 'stopped'])
  assert.ok((await gaps(bench)).includes('hold'))
  await bench.runtime.close()
  // Mended while it was stopped, and then allowed.
  bench = await start(t, where, { checkers: [standard(where, specs)] })
  assert.deepEqual(await drain(bench), [])
  reopen(bench, 'ask:2.0')
  send(bench, answer('ask:2.0', 'retry', 2))
  assert.deepEqual(await drain(bench), ['run_reported', 'run_reported', 'run_reported', 'run_reported'])
  await ready(bench)
})

test('P11 P26 a check without permission stops, and the answer to its question grants nothing', async t => {
  const where = dirs(t)
  const late = '2099-01-01T00:00:00Z'
  const terms = (read: string[], samples: string[], until = late) => JSON.stringify({ read, samples, until })
  const bench = await start(t, where)
  await create(bench, { authority: { version: 1, holds: [], perms: [], terms: terms(['src'], []) } })
  register(bench, { questionId: 'peak', impact: 'start' })
  assert.deepEqual(await drain(bench), ['run_failed'])
  const [first] = await asked(bench)
  assert.match(first!.text, /授权不包括样例 trace.*这里的回答不会增加权限/)
  send(bench, answer('ask:1.0', 'retry'))
  assert.deepEqual(await drain(bench), ['run_failed'])
  let version = 1
  for (const [text, why] of [['', /无法识别/], [terms(['src'], ['trace'], '2020-01-01T00:00:00Z'), /已过期/]] as const) {
    allow(bench, ++version, text)
    const [question] = await asked(bench)
    send(bench, answer(question!.ref.questionId, 'retry'))
    assert.deepEqual(await drain(bench), ['run_failed'])
    assert.match((await asked(bench))[0]!.text, why)
  }
  // Leaving the terms out lifts them.
  allow(bench, ++version)
  const [last] = await asked(bench)
  send(bench, answer(last!.ref.questionId, 'retry'))
  assert.deepEqual(await drain(bench), ['run_reported', 'run_reported', 'run_reported', 'run_reported'])
})

test('P26 a checker that does not say what it reads gets nothing under terms', async t => {
  const where = dirs(t)
  const { inputs: _inputs, ...silent } = standard(where)
  const bench = await start(t, where, { checkers: [silent] })
  await create(bench, { authority: { version: 1, holds: [], perms: [], terms: '{"read":["."],"samples":["books","trace"],"until":"2099-01-01T00:00:00Z"}' } })
  register(bench, { questionId: 'peak', impact: 'start' })
  assert.deepEqual(await drain(bench), ['run_failed'])
  assert.match((await asked(bench))[0]!.text, /没有说明要读什么/)
})

// Runs something in the middle of a check, after it has measured.
const during = (probe: Probe, act: (claim: Claim) => void | Promise<void>): Checker => ({
  ...probe, run: async (claim, workspace, signal, manifest) => { const out = await probe.run(claim, workspace, signal, manifest); await act(claim); return out },
})

test('P6 P11 terms or permissions that change during a check leave neither pass nor fail', async t => {
  for (const [name, ended, change] of [
    ['terms', 'run_failed', (bench: Bench) => { allow(bench, 2, '{"read":["src"],"samples":["trace","books"],"until":"2099-01-01T00:00:00Z"}', [{ permission: 'read:trace', state: 'granted' }]) }],
    ['permission', 'run_revoked', (bench: Bench) => { allow(bench, 2, undefined, [{ permission: 'read:trace', state: 'revoked' }]) }],
  ] as const) {
    const where = dirs(t)
    let bench!: Bench
    bench = await start(t, where, { checkers: [during(standard(where), () => change(bench))] })
    await create(bench, { authority: { version: 1, holds: [], perms: [{ permission: 'read:trace', state: 'granted' }] } })
    register(bench, { questionId: 'peak', permission: 'read:trace', impact: 'start' })
    assert.equal((await bench.runtime.step()).status, ended, name)
    assert.equal((await evidenceOf(bench, 'peak')).length, 0, name)
    assert.ok((await gaps(bench)).includes('requirement'), name)
  }
})

test('P12 F4 a check that never looks at the workspace does not wait for it', async t => {
  const where = dirs(t)
  const claims: Claim[] = []
  const workspaces: string[] = []
  const inner = standard(where)
  const checker: Checker = { ...inner, run: (claim, workspace, signal, manifest) => {
    claims.push(claim)
    workspaces.push(workspace + (manifest === undefined ? '' : 'files'))
    return inner.run(claim, workspace, signal, manifest)
  } }
  const bench = await start(t, where, { checkers: [checker] })
  await create(bench)
  await drain(bench)
  writeFileSync(join(where.workspace, FILE), '手工改动\n')
  register(bench, { questionId: 'peak' })
  assert.deepEqual(await drain(bench), ['run_reported'])
  assert.deepEqual([claims.map(item => item.access), workspaces], [['read', 'none'], [where.workspace + 'files', '']])
  // The workspace is still not what was accepted.
  assert.deepEqual(await gaps(bench), ['workspace_changed'])
})

test('P12 F9 facts that have to be settled first do not wait for each other', async t => {
  for (const dependsOn of [[], ['one']]) {
    const bench = await start(t, dirs(t))
    await create(bench)
    register(bench, { questionId: 'one', impact: 'start' })
    register(bench, { questionId: 'two', impact: 'start', dependsOn })
    // Nothing is written before both are known.
    assert.deepEqual([(await bench.runtime.step()).status, (await bench.runtime.step()).status, bench.author.works.length], ['run_reported', 'run_reported', 0])
    await drain(bench)
    await ready(bench)
    await bench.runtime.close()
  }
})

test('P12 F1 P10 whatever a record leaves out or changes is found by looking at the material', async t => {
  const where = dirs(t)
  const inner = standard(where, [matches, { ...matches, name: 'second', samples: ['books', 'trace'] }, slow()], { trace: sample(where, 'trace', lines({ id: 1, amount: 1 })) })
  const lying = (change: (record: CheckRecord) => CheckRecord): Checker => ({ ...inner, run: async (...args) => {
    const out = await inner.run(...args)
    return 'blocked' in out ? out : change(out)
  } })
  const renumber = (record: CheckRecord, observations: CheckRecord['observations']): CheckRecord =>
    ({ ...record, count: observations.length, observations: observations.map((item, index) => ({ ...item, seq: index + 1 })) })
  const lies: [string, (record: CheckRecord) => CheckRecord][] = [
    ['leaves out the failure', record => renumber(record, record.observations.filter(item => item.result === 'pass'))],
    ['turns the failure round', record => ({ ...record, observations: record.observations.map(item => ({ ...item, result: 'pass' as const })) })],
    ['invents its material', record => recordOf(claimOf(['second'], { runId: record.runId, definitionDigest: record.definition }, record.observations[0]!.measurement), [['second', true]])],
  ]
  for (const [index, [name, lie]] of lies.entries()) {
    const own = { ...where, stateDir: join(where.base, 'lie' + index), workspace: join(where.base, 'w' + index) }
    mkdirSync(join(own.workspace, 'src'), { recursive: true })
    writeFileSync(join(own.workspace, FILE), 'old\n')
    const bench = await start(t, own, { checkers: [lying(lie)] })
    await create(bench, { criteria: [criterion('second')] })
    await drain(bench)
    // The ledger cannot know. The question looks closed.
    assert.equal((await open(bench)).length, 0, name)
    assert.deepEqual(await gaps(bench), ['evidence_invalid'], name)
  }
})

test('P10 the audit names every difference between record, material and what is registered', async t => {
  const where = dirs(t)
  writeFileSync(join(where.workspace, FILE), LEDGER)
  const samples = [sample(where, 'books', LEDGER), sample(where, 'trace', lines({ id: 1, amount: 1 }))]
  const spec: CheckSpec = { ...matches, samples: ['books', 'trace'] }
  const { probe, out } = await once(where, { spec, samples, claim: { purpose: 'acceptance' } })
  if ('blocked' in out) assert.fail(out.blocked)
  const claim = claimOf([spec.name], { purpose: 'acceptance' })
  const subject = {
    runId: 7, purpose: claim.purpose, definition: claim.definition, definitionDigest: 'd', inputSnapshot: claim.inputSnapshot, record: out,
    cited: out.observations.map(({ seq, check, result }) => ({ seq, check, result })),
  }
  assert.deepEqual(await probe.audit(subject), { faults: [], notes: [] })
  const [one, two] = out.observations as [CheckRecord['observations'][number], CheckRecord['observations'][number]]
  const record = (observations: CheckRecord['observations'], count = observations.length) => ({ ...subject, record: { ...out, count, observations } })
  const cases: [string, typeof subject, RegExp][] = [
    ['one left out', record([one]), /逐条对不上/], ['another order', record([two, one]), /逐条对不上/], ['another count', record([one, two], 1), /逐条对不上/],
    ['another result', record([one, { ...two, result: 'pass' }]), /逐条对不上/], ['another measurement', record([one, { ...two, measurement: 1 }]), /逐条对不上/],
    ['a path that leads nowhere', record(out.observations.map(item => ({ ...item, material: '/nowhere/' + item.materialDigest + '.json' }))), /同一份材料/],
    ['two materials', record([one, { ...two, materialDigest: 'x' }]), /同一份材料/], ['nothing', record([]), /同一份材料/],
    ['another run', { ...subject, runId: 8 }, /另一次运行/], ['another snapshot', { ...subject, inputSnapshot: 'x' }, /另一次运行/],
    ['another purpose', { ...subject, purpose: 'check' }, /另一次运行/], ['another definition', { ...subject, definitionDigest: 'x' }, /另一次运行/],
    ['cited differently', { ...subject, cited: [{ ...subject.cited[1]!, result: 'pass' }] }, /结论不同/],
  ]
  for (const [name, changed, why] of cases) assert.match((await probe.audit(changed)).faults.join(), why, name)

  const again = (over: Partial<CheckSpec> = {}, others = samples) => createProbe({ id: 'probe', specs: [{ ...spec, ...over }], samples: others, evidenceDir: where.evidenceDir })
  assert.match((await again({ version: 2 }).audit(subject)).faults.join(), /规格已变/)
  assert.match((await again({ samples: ['books'] }).audit(subject)).faults.join(), /规格已变.*没有包括全部/)
  assert.match((await again({ name: 'other' }).audit(subject)).faults.join(), /规格已变/)
  assert.match((await again({}, [{ ...samples[0]!, baseline: 'missing' }, samples[1]!]).audit(subject)).faults.join(), /样例已变/)
  // Another kind of rule cannot judge what this one measured, but that is not a broken file.
  const text = createProbe({ id: 'probe', specs: [{ name: 'refunds', version: 2, candidate: FILE, rule: { kind: 'text' } }], evidenceDir: where.evidenceDir })
  assert.match((await text.audit(subject)).faults.join(), /规格已变/)
  assert.doesNotMatch((await text.audit(subject)).faults.join(), /格式无法识别/)
  const [name] = readdirSync(where.evidenceDir)
  const path = join(where.evidenceDir, name!)
  const body = readFileSync(path, 'utf8')
  writeFileSync(path, body.replace('"result":"fail"', '"result":"pass"'))
  assert.match((await probe.audit(subject)).faults.join(), /缺失或被改动/)
  // Rewritten under its own digest. Judged again from what was measured, it still does not hold.
  const forge = async (text: string, cited = 2) => {
    const digest = sha(text)
    writeFileSync(join(where.evidenceDir, digest + '.json'), text)
    const observations = out.observations.map(item => ({ ...item, result: 'pass' as const, material: join(where.evidenceDir, digest + '.json'), materialDigest: digest }))
    return (await probe.audit({ ...record(observations), cited: subject.cited.slice(0, cited).map(item => ({ ...item, result: 'pass' })) })).faults.join()
  }
  assert.match(await forge(body.replace('"result":"fail"', '"result":"pass"')), /结论不同/)
  // Also where the question cites only the observation that is right.
  assert.match(await forge(body.replace('"result":"fail"', '"result":"pass"'), 1), /结论不同/)
  assert.match(await forge(body.replace('probe/1', 'probe/0')), /检查程序的版本已变/)
  assert.match(await forge(JSON.stringify({ ...JSON.parse(body) as object, samples: [] })), /没有写明全部样例/)
  assert.match(await forge('{"format":"bridge-probe/1"}'), /无法识别/)
  rmSync(path)
  assert.match((await probe.audit(subject)).faults.join(), /缺失或被改动/)
})

test('P8 P16 a changed rule or sample is noticed, and each has a way back to ready', async t => {
  const where = dirs(t)
  let bench = await start(t, where)
  await create(bench)
  register(bench, { questionId: 'peak' })
  await drain(bench)
  await ready(bench)
  const restart = async (checker: Checker) => {
    await bench.runtime.close()
    bench = await start(t, where, { checkers: [checker] })
    assert.deepEqual(await drain(bench), [])
  }
  // The rule of the criterion, with a new version of the criterion.
  await restart(standard(where, [{ ...matches, version: 2 }, slow()]))
  assert.deepEqual(await gaps(bench), ['evidence_invalid'])
  send(bench, { kind: 'revise', goalId: 'g', goalRevision: 1, statement: '修复导出', criteria: [criterion('refunds', { version: 2, text: '退款逐笔一致' })] })
  await drain(bench)
  await ready(bench)
  // The rule of the fact, and the sample of the criterion.
  await restart(standard(where, [{ ...matches, version: 2 }, slow({ version: 2 })], { books: sample(where, 'books', LEDGER, { earlier: ['重算过'] }) }))
  assert.equal((await bench.runtime.verifyGoal('g')).gaps.length, 2)
  const version = async (questionId: string) => (await evidenceOf(bench, questionId))[0]!.question.version
  reopen(bench, 'peak', await version('peak'), 2)
  reopen(bench, 'q-acc-refunds', await version('q-acc-refunds'), 2)
  await drain(bench)
  await ready(bench)
})

test('P16 a stricter limit is applied to the same version', async t => {
  const where = dirs(t)
  const limit = (value: number, version: number): CheckSpec =>
    ({ name: 'refunds', version, candidate: FILE, rule: { kind: 'rows', of: { op: 'sum', field: 'amount' }, compare: '<=', value } })
  let bench = await start(t, where, { checkers: [standard(where, [limit(30, 1), slow()])] })
  await create(bench)
  await drain(bench)
  await ready(bench)
  await bench.runtime.close()
  bench = await start(t, where, { author: [write(lines({ id: 1, amount: 10 }))], checkers: [standard(where, [limit(20, 2), slow()])] })
  send(bench, { kind: 'revise', goalId: 'g', goalRevision: 1, statement: '修复导出', criteria: [criterion('refunds', { version: 2, text: '合计不超过 20' })] })
  assert.equal((await bench.runtime.step()).status, 'run_reported')
  assert.deepEqual((await evidenceOf(bench, 'q-acc-refunds')).map(item => item.result), ['fail'])
  await drain(bench)
  assert.equal(bench.author.works.length, 1)
  await ready(bench)
})

test('P12 F2 P17 facts are measured again under new conditions, those that rest on them too', async t => {
  const bench = await start(t, dirs(t))
  await create(bench)
  register(bench, { questionId: 'one' })
  register(bench, { questionId: 'two', dependsOn: ['one'] })
  await drain(bench)
  await ready(bench)
  measure(bench, { on: 'warm' })
  assert.ok((await gaps(bench)).includes('requirement'))
  await drain(bench)
  assert.deepEqual([(await evidenceOf(bench, 'one'))[0]!.question.version, (await evidenceOf(bench, 'two'))[0]!.question.version], [2, 2])
  await ready(bench)
  // A choice that rested on the old fact has to be made again.
  register(bench, { questionId: 'pick', kind: 'tradeoff', dependsOn: ['one'], expectedChecks: [], options: ['a', 'b'] }, { a: '甲', b: '乙' })
  send(bench, answer('pick', 'a'))
  measure(bench, { on: 'cold' })
  assert.ok((await open(bench)).includes('pick'))
})

test('P17 a result measured under the old conditions does not count, wherever it waits', async t => {
  const where = dirs(t)
  const measured: string[] = []
  let act: (() => void) | undefined
  const checker = during(standard(where), claim => { measured.push(claim.work.root.questionId + JSON.stringify(claim.definition.measurement)); act?.(); act = undefined })
  const bench = await start(t, where, { checkers: [checker] })
  await create(bench)
  // While it runs.
  register(bench, { questionId: 'one', impact: 'start' })
  act = () => measure(bench, { on: 'warm' })
  assert.equal((await bench.runtime.step()).status, 'run_revoked')
  assert.equal((await evidenceOf(bench, 'one')).length, 0)
  await drain(bench)
  assert.deepEqual((await evidenceOf(bench, 'one')).length, 1)
  // Before it begins.
  register(bench, { questionId: 'two' })
  measure(bench, { on: 'hot' })
  await drain(bench)
  assert.deepEqual(measured.filter(item => item.startsWith('two')), ['two{"on":"hot"}'])
  await ready(bench)
})

test('P17 a result that was held by a stop is dropped when the conditions change', async t => {
  const where = dirs(t)
  let count = 0
  const inner = standard(where)
  let bench!: Bench
  const checker: Checker = { ...inner, run: async (...args) => {
    count++
    if (count === 1) return { blocked: '先停一下', cause: 'invalid' }
    if (count === 2) send(bench, answer('ask:1.0', 'stop'))
    return inner.run(...args)
  } }
  bench = await start(t, where, { checkers: [checker] })
  await create(bench)
  register(bench, { questionId: 'one', impact: 'start' })
  await bench.runtime.step()
  register(bench, { questionId: 'two', impact: 'start' })
  await bench.runtime.step()
  assert.deepEqual((await briefOf(bench)).pending, [2])
  assert.ok((await gaps(bench)).includes('result_pending'))
  measure(bench, { on: 'warm' })
  assert.deepEqual((await briefOf(bench)).pending, [])
  reopen(bench, 'ask:1.0')
  send(bench, answer('ask:1.0', 'retry', 2))
  await drain(bench)
  await ready(bench)
})

test('P12 F8 P22 a choice changed or added after the review is reviewed again', async t => {
  for (const added of [false, true]) {
    const bench = await start(t, dirs(t), { author: [write(LEDGER), write(LEDGER + '\n')], reviewer: [verdict('pass'), verdict('revise'), verdict('pass')] })
    await create(bench)
    tradeoff(bench, 'format')
    send(bench, answer('format', 'a'))
    await drain(bench)
    await ready(bench)
    if (added) tradeoff(bench, 'colour')
    else reopen(bench, 'format')
    send(bench, added ? answer('colour', 'b') : answer('format', 'b', 2))
    // Before the new review.
    assert.ok((await gaps(bench)).includes('review_not_current'))
    assert.equal((await bench.runtime.step()).status, 'run_reported')
    assert.deepEqual((bench.reviewer.works[1]!.decisions ?? []).map(item => item.choice), added ? ['甲', '乙'] : ['乙'])
    assert.ok((await gaps(bench)).includes('review_not_passed'))
    // It says no, so the author gets its remarks.
    await drain(bench)
    assert.deepEqual([bench.author.works.length, bench.reviewer.works.length], [2, 3])
    assert.match(feedbackOf(bench), /看过/)
    await ready(bench)
    await bench.runtime.close()
  }
})

test('P13 P22 a review made under other permissions is made again, once for each change', async t => {
  const bench = await start(t, dirs(t))
  const grant = (version: number, state: 'granted' | 'revoked') => allow(bench, version, undefined, [{ permission: 'read:trace', state }])
  await create(bench)
  await drain(bench)
  await ready(bench)
  register(bench, { questionId: 'peak', impact: 'start', permission: 'read:trace' })
  assert.deepEqual(await drain(bench), [])
  grant(2, 'granted')
  assert.deepEqual(await drain(bench), ['run_reported', 'run_reported'])
  await ready(bench)
  grant(3, 'revoked')
  assert.equal((await bench.runtime.verifyGoal('g')).ready, false)
  grant(4, 'granted')
  await drain(bench)
  await ready(bench)
  assert.deepEqual([bench.author.works.length, bench.reviewer.works.length, await drain(bench)], [1, 3, []])
  // A permission that nothing here rests on changes nothing.
  allow(bench, 5, undefined, [{ permission: 'read:trace', state: 'granted' }, { permission: 'other', state: 'granted' }])
  assert.deepEqual(await drain(bench), [])
  await ready(bench)
})

test('P22 a choice that is withdrawn leads to one more review, whatever the last one said', async t => {
  for (const said of ['pass', 'revise'] as const) {
    const bench = await start(t, dirs(t), { reviewer: [verdict('pass'), verdict(said), verdict('pass'), verdict('pass')] })
    await create(bench)
    await drain(bench)
    tradeoff(bench, 'format')
    send(bench, answer('format', 'a'))
    assert.equal((await bench.runtime.step()).status, 'run_reported')
    send(bench, { kind: 'withdraw', goalId: 'g', goalRevision: 1, target: { questionId: 'format', version: 1 } })
    // The first review passed without that choice, but the last one is what counts.
    assert.ok((await gaps(bench)).includes('review_not_current'))
    await drain(bench)
    assert.deepEqual([bench.author.works.length, bench.reviewer.works.length], [1, 3], said)
    await ready(bench)
    // Nothing is reviewed while a choice is being made again.
    tradeoff(bench, 'colour')
    assert.deepEqual(await drain(bench), [])
    send(bench, answer('colour', 'a'))
    await drain(bench)
    assert.equal(bench.reviewer.works.length, 4)
    await ready(bench)
    reopen(bench, 'colour')
    assert.deepEqual(await drain(bench), [])
    await bench.runtime.close()
  }
})

test('P11 a permission for the whole goal holds back checks too, but nothing waits in a circle', async t => {
  const bench = await start(t, dirs(t))
  await create(bench, { authority: { version: 1, holds: [], perms: [{ permission: 'env', state: 'denied' }] } })
  register(bench, { questionId: 'may', kind: 'authorization', impact: 'start', permission: 'env', expectedChecks: [] })
  register(bench, { questionId: 'peak' })
  assert.deepEqual(await drain(bench), [])
  allow(bench, 2, undefined, [{ permission: 'env', state: 'granted' }])
  await drain(bench)
  assert.equal((await evidenceOf(bench, 'peak')).length, 1)
  await ready(bench)
  // A choice, or a permission, that rests on the fact cannot come before it.
  for (const kind of ['tradeoff', 'authorization'] as const) {
    const other = await start(t, dirs(t))
    await create(other)
    register(other, { questionId: 'peak', impact: 'start' })
    register(other, kind === 'tradeoff' ? { questionId: 'pick', kind, impact: 'start', dependsOn: ['peak'], expectedChecks: [], options: ['a', 'b'] }
      : { questionId: 'pick', kind, impact: 'start', dependsOn: ['peak'], expectedChecks: [], permission: 'env' }, kind === 'tradeoff' ? { a: '甲', b: '乙' } : {})
    assert.equal((await other.runtime.step()).status, 'run_reported', kind)
    assert.equal((await evidenceOf(other, 'peak')).length, 1, kind)
  }
})

test('P12 F5 P13 an objection of the reviewer is a gap although nothing else is missing', async t => {
  const bench = await start(t, dirs(t), { reviewer: [verdict('dispute'), verdict('pass')] })
  await create(bench)
  await drain(bench)
  assert.deepEqual((await gaps(bench)).sort(), ['hold', 'review_not_passed'])
  send(bench, answer('ask:3.0', 'review_again'))
  assert.ok((await gaps(bench)).includes('work_unfinished'))
  await drain(bench)
  await ready(bench)
})

test('P13 each condition alone keeps a goal from being ready', async t => {
  const where = dirs(t)
  let bench = await start(t, where)
  await create(bench)
  assert.ok((await gaps(bench)).includes('no_candidate'))
  await bench.runtime.step()
  await bench.runtime.step()
  assert.deepEqual((await gaps(bench)).sort(), ['review_missing', 'work_unfinished'])
  await drain(bench)
  await ready(bench)
  const file = join(where.workspace, FILE)
  writeFileSync(file, WRONG)
  assert.deepEqual(await gaps(bench), ['workspace_changed'])
  writeFileSync(file, LEDGER)
  // Something new that has to be known first.
  register(bench, { questionId: 'peak', impact: 'start' })
  assert.deepEqual((await gaps(bench)).sort(), ['review_not_current', 'work_unfinished'])
  await drain(bench)
  await ready(bench)
  // Whoever reviewed it is now known to be the one who wrote it.
  await bench.runtime.close()
  bench = await start(t, where, { over: { principals: { author: 'model:a', reviewer: 'model:a', probe: 'tool:probe' } } })
  assert.deepEqual(await gaps(bench), ['review_not_current'])
  await bench.runtime.close()
  // A checker that cannot look again.
  const { audit: _audit, ...plain } = standard(where)
  bench = await start(t, where, { checkers: [plain] })
  assert.deepEqual(await gaps(bench), ['evidence_unverifiable'])
  await bench.runtime.close()
  bench = await start(t, where)
  await ready(bench)
  send(bench, { kind: 'cancel', goalId: 'g', reason: '不做了' })
  assert.deepEqual(await gaps(bench), ['goal_inactive'])
  await assert.rejects(bench.runtime.verifyGoal('other'), /Unknown goal/)
})

test('P23 a review that was given up does not count', async t => {
  const where = dirs(t)
  let bench!: Bench
  bench = await start(t, where, { reviewer: [work => {
    // Something unclear comes up while it reviews, so its result has to wait.
    register(bench, { questionId: 'more', expectedChecks: ['slow'], permission: 'read:trace', impact: 'start' })
    return verdict('pass')(work, new AbortController().signal)
  }, verdict('pass')] })
  await create(bench)
  await drain(bench)
  const { pending } = await briefOf(bench)
  assert.equal(pending.length, 1)
  assert.ok((await gaps(bench)).includes('review_missing'))
  send(bench, { kind: 'discard', goalId: 'g', goalRevision: 1, runId: pending[0]! })
  assert.ok((await gaps(bench)).includes('review_missing'))
  allow(bench, 2, undefined, [{ permission: 'read:trace', state: 'granted' }])
  await drain(bench)
  assert.equal(bench.reviewer.works.length, 2)
  await ready(bench)
})

test('P25 evidence nobody rests on does not hold up the delivery, but is shown', async t => {
  const where = dirs(t)
  const plain: Checker = { id: 'plain', checks: ['nice'], detached: ['nice'], run: async claim => recordOf(claim, [['nice', true]]) }
  for (const required of [false, true]) {
    const own = { ...where, stateDir: join(where.base, 'r' + required), workspace: join(where.base, 'w' + required) }
    mkdirSync(join(own.workspace, 'src'), { recursive: true })
    writeFileSync(join(own.workspace, FILE), 'old\n')
    const trace = sample(where, 'trace', TRACE, { baseline: 'missing' })
    const bench = await start(t, own, { checkers: [standard(where, undefined, { trace }), plain] })
    await create(bench, { criteria: [criterion(), criterion('extra', { required: false, requiredChecks: ['refunds'] })] })
    register(bench, { questionId: 'nice', expectedChecks: ['nice'], impact: required ? 'delivery' : 'none' })
    register(bench, { questionId: 'peak' })
    await drain(bench)
    const { gaps: found, unverified } = await bench.runtime.verifyGoal('g')
    assert.deepEqual(found.map(item => item.kind), required ? ['evidence_unverifiable'] : [])
    assert.equal(unverified.some(item => item.includes('可选准则没有通过')), true)
    assert.equal(unverified.some(item => item.includes('nice')), !required)
    assert.equal(unverified.some(item => item.includes('样例 trace 没有记录运行基线')), true)
  }
})

test('P25 bad evidence counts exactly where the delivery rests on it', async t => {
  const plain: Checker = { id: 'plain', checks: ['nice'], detached: ['nice'], run: async claim => recordOf(claim, [['nice', true]]) }
  // A fact the delivery rests on through another one.
  const bench = await start(t, dirs(t), { checkers: [standard(dirs(t)), plain] })
  await create(bench)
  register(bench, { questionId: 'below', expectedChecks: ['nice'], impact: 'none' })
  register(bench, { questionId: 'peak', dependsOn: ['below'] })
  await drain(bench)
  const found = await bench.runtime.verifyGoal('g')
  assert.deepEqual(found.gaps.map(item => [item.kind, item.question?.questionId]), [['evidence_unverifiable', 'below']])

  // A criterion that is not required, checked by a policy that cares about it.
  const where = dirs(t)
  const checkers = [standard(where), plain]
  const inner = createPolicy({ author: 'author', reviewer: 'reviewer', checkers })
  const policy: Policy = { ask: inner.ask, next: view => {
    const planned = inner.next(view)
    const question = view.state.questions.find(item => item.origin.from === 'criterion' && item.origin.criterionId === 'nice')!
    if (planned.length > 0 || view.state.candidate.snapshotId === null || question.evidence.length > 0) return planned
    return [{ purpose: 'acceptance', executor: 'plain', access: 'read', root: question.ref, checks: ['nice'], branch: { id: 'nice', sourceSnapshotId: view.state.candidate.snapshotId } }]
  } }
  const other = await start(t, where, { checkers, over: { policies: { p1: policy } } })
  await create(other, { criteria: [criterion(), criterion('nice', { required: false })] })
  await drain(other)
  assert.equal((await evidenceOf(other, 'q-acc-nice')).length, 1)
  assert.match((await ready(other)).unverified.join(), /q-acc-nice 的证据.*无法复核/)
})

test('P18 a goal is not called ready while something moves', async t => {
  const where = dirs(t)
  let act: (() => void) | undefined
  const inner = standard(where)
  let audits = 0
  const checker: Checker = { ...inner, audit: async subject => { audits++; const found = await inner.audit(subject); act?.(); return found } }
  const bench = await start(t, where, { checkers: [checker] })
  await create(bench)
  await drain(bench)
  // A step that is queued but has not begun, and one that runs.
  const step = bench.runtime.step()
  assert.deepEqual(await gaps(bench), ['engine_busy'])
  assert.equal((await step).status, 'idle')
  // A command of the user in the middle: judged again, with what is true then.
  act = () => { act = undefined; tradeoff(bench, 'format') }
  audits = 0
  const found = await bench.runtime.verifyGoal('g')
  assert.deepEqual([found.ready, audits], [false, 2])
  assert.ok(found.gaps.some(item => item.kind === 'requirement'))
  send(bench, answer('format', 'a'))
  await drain(bench)
  await ready(bench)
  // It never settles.
  act = () => { send(bench, { kind: 'limits', goalId: 'g', goalRevision: 1, limits: goal().limits }) }
  assert.deepEqual(await gaps(bench), ['state_changing'])
  act = undefined
  // Others may wait to write, which is worth knowing. Steps do not begin while it is judged.
  await bench.runtime.submit({ id: 't', goal: '别的', criteria: ['x'], author: 'author', reviewer: 'reviewer', maxRevisions: 1 })
  const judged = bench.runtime.verifyGoal('g')
  const next = bench.runtime.step()
  const { ready: fine, queuedWrites } = await judged
  assert.deepEqual([fine, queuedWrites.length, bench.author.works.length], [true, 1, 1])
  await next
})

test('P15 P18 a restart neither repeats a check nor forgets one, and a lost run is a gap', async t => {
  const where = dirs(t)
  let bench = await start(t, where)
  await create(bench)
  register(bench, { questionId: 'peak', impact: 'start' })
  const restart = async (over: Setup = {}) => { await bench.runtime.close(); bench = await start(t, where, over) }
  // Registered, not begun.
  await restart()
  assert.equal((await bench.runtime.step()).status, 'run_reported')
  // Reported. Not asked again.
  await restart()
  await drain(bench)
  assert.deepEqual((await evidenceOf(bench, 'peak')).map(item => item.runId), [1])
  await restart()
  assert.deepEqual(await drain(bench), [])
  await ready(bench)
  // Claimed: it comes back only after a user has confirmed that it ended.
  let entered!: () => void
  const running = new Promise<void>(resolve => { entered = resolve })
  await restart({ checkers: [{ ...standard(where), run: (_claim, _workspace, signal) => { entered(); return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) }) } }] })
  reopen(bench, 'peak')
  const step = bench.runtime.step().catch(() => undefined)
  await running
  await bench.runtime.close()
  await step
  bench = await start(t, where)
  assert.deepEqual(await drain(bench), [])
  assert.ok((await gaps(bench)).includes('run_unresolved'))
  const [runId] = (await briefOf(bench)).unresolved
  assert.equal(bench.runtime.reconcile('kun', 'rec', { runId: runId! }, confirmed).outcome, 'accepted')
  send(bench, answer(`ask:${runId}.0`, 'retry'))
  await drain(bench)
  await ready(bench)
})

test('P18 a writer that was lost keeps every goal from being ready until a user has looked', async t => {
  const where = dirs(t)
  let entered!: () => void
  const running = new Promise<void>(resolve => { entered = resolve })
  const hang: Turn = (_work, signal) => { entered(); return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) }) }
  let bench = await start(t, where, { author: [write(LEDGER), hang] })
  await create(bench)
  await drain(bench)
  await ready(bench)
  await bench.runtime.submit({ id: 't', goal: '别的', criteria: ['x'], author: 'author', reviewer: 'reviewer', maxRevisions: 1 })
  const step = bench.runtime.step().catch(() => undefined)
  await running
  await bench.runtime.close()
  await step
  // Confirmed in the middle of a judgement, which has compared the files already: judged once more.
  const inner = standard(where)
  let act: (() => void) | undefined
  let audits = 0
  bench = await start(t, where, { checkers: [{ ...inner, audit: async subject => { audits++; const found = await inner.audit(subject); act?.(); return found } }] })
  assert.deepEqual(await gaps(bench), ['write_unfinished'])
  act = () => { act = undefined; assert.equal(bench.runtime.reconcile('kun', 'rec', { assignmentId: 't/1' }, confirmed).outcome, 'accepted') }
  audits = 0
  assert.equal((await bench.runtime.verifyGoal('g')).ready, true)
  assert.equal(audits, 2)
})

test('P14 P21 a policy can neither open the workspace to a check without access, nor pose as a checker, nor use the reserve', async t => {
  const where = dirs(t)
  const plans: (readonly Proposal[])[] = []
  const inner = standard(where, [matches, { ...matches, name: 'both' }, slow()])
  const policy: Policy = { ask: createPolicy({ author: 'author', reviewer: 'reviewer', checkers: [inner] }).ask, next: () => plans.shift() ?? [] }
  const bench = await start(t, where, { checkers: [inner], over: { policies: { p1: policy } } })
  await create(bench, { limits: { runs: 3, reserve: { review: 1, acceptance: 1 }, reopen: 5, revisions: 5, branches: 5 } })
  const mixed = { questionId: 'mixed', expectedChecks: ['both', 'slow'] }
  const propose = (questionId: string, checks: readonly string[], over: Partial<Proposal> = {}): Proposal => ({
    purpose: 'check', executor: 'probe', access: 'none', root: { questionId, version: 1 }, branch: { id: 'b-' + questionId, sourceSnapshotId: baseline }, checks, ...over,
  })
  const baseline = (await createManifest({ root: where.workspace, allow: ['.'] })).manifest.id
  const refusal = (proposal: Proposal, register_: () => ReturnType<typeof send>) => { plans.push([proposal]); return register_().refused.map(item => item.reason) }
  assert.deepEqual(refusal(propose('file', ['both']), () => register(bench, { questionId: 'file', expectedChecks: ['both'] })), ['check_needs_workspace'])
  assert.deepEqual(refusal(propose('mixed', ['both', 'slow']), () => register(bench, mixed)), ['check_needs_workspace'])
  assert.deepEqual(refusal(propose('model', ['slow'], { executor: 'reviewer' }), () => register(bench, { questionId: 'model' })), ['not_an_adapter'])
  assert.deepEqual(refusal(propose('free', ['slow']), () => register(bench, { questionId: 'free' })), [])
  assert.deepEqual(await drain(bench), ['run_reported'])
  // One run is used and two are kept for reviewing and accepting.
  assert.deepEqual(refusal(propose('more', ['slow']), () => register(bench, { questionId: 'more' })), [])
  assert.deepEqual([await drain(bench), (await briefOf(bench)).waiting.map(item => item.reason)], [[], ['reserved']])
  const odd: Checker = { ...inner, detached: ['nothing'] }
  await assert.rejects(start(t, { ...where, stateDir: join(where.base, 'odd'), workspace: second(where) }, { checkers: [odd] }), /Detached check/)
})

test('P8 two branches rest on one observation, across a restart, and each keeps its own permission', async t => {
  const where = dirs(t)
  const plans: (readonly Proposal[])[] = []
  const inner = standard(where)
  const { ask } = createPolicy({ author: 'author', reviewer: 'reviewer', checkers: [inner] })
  const over = { policies: { p1: { ask, next: () => plans.shift() ?? [] } } }
  let bench = await start(t, where, { over })
  await create(bench, { authority: { version: 1, holds: [], perms: [{ permission: 'try:b', state: 'denied' }] } })
  const baseline = (await createManifest({ root: where.workspace, allow: ['.'] })).manifest.id
  const on = (questionId: string, over_: Partial<Proposal>): Proposal =>
    ({ purpose: 'work', executor: 'reviewer', access: 'read', mode: 'exploration', operation: '沿这条路查', root: { questionId, version: 1 }, branch: { id: 'b-' + questionId, sourceSnapshotId: baseline }, ...over_ })
  plans.push([{ purpose: 'check', executor: 'probe', access: 'none', root: { questionId: 'seen', version: 1 }, branch: { id: 'b-seen', sourceSnapshotId: baseline }, checks: ['slow'] }])
  register(bench, { questionId: 'seen' })
  // Not before it has a result that counts.
  plans.push([on('a', { reports: [1] })])
  assert.deepEqual(register(bench, { questionId: 'a', kind: 'hypothesis' }).refused.map(item => item.reason), ['report_unknown'])
  assert.equal((await bench.runtime.step()).status, 'run_reported')
  const digest = (await evidenceOf(bench, 'seen'))[0]!.materialDigest
  await bench.runtime.close()
  bench = await start(t, where, { over })
  plans.push([on('a', { reports: [1] }), on('b', { reports: [1] })])
  const outcome = register(bench, { questionId: 'b', kind: 'hypothesis', permission: 'try:b' })
  assert.deepEqual([outcome.refused, outcome.intents.length], [[], 2])
  const { waiting, evidence } = await briefOf(bench)
  // Kept with the work, not only in the engine.
  await bench.runtime.close()
  const store = openDatabase(join(where.stateDir, 'bridge.db'))
  const kept = store.sql.prepare(`SELECT context FROM intents WHERE purpose = 'work' ORDER BY seq`).all().map(row => (JSON.parse(String(row['context'])) as Intent['context']).reports)
  store.close()
  assert.deepEqual(kept, [[1], [1]])
  // What was seen does not open the branch that is not allowed, and is still one piece of evidence.
  assert.deepEqual(waiting.map(item => item.reason), ['unsupported', 'blocked'])
  assert.deepEqual(evidence.map(item => [item.question.questionId, item.materialDigest]), [['seen', digest]])
  assert.equal((await inner.evidence(digest)).runId, 1)
})

test('P13 a check that is not well-behaved gives nothing', async t => {
  for (const out of [undefined, { blocked: '' , cause: 'invalid' }, { blocked: 'x', cause: 'tradeoff' }]) {
    const where = dirs(t)
    const bench = await start(t, where, { checkers: [{ ...standard(where), run: async () => out as unknown as CheckRecord }] })
    await create(bench)
    register(bench, { questionId: 'peak', impact: 'start' })
    assert.equal((await bench.runtime.step()).status, 'run_failed')
    assert.equal((await evidenceOf(bench, 'peak')).length, 0)
    await bench.runtime.close()
  }
})
