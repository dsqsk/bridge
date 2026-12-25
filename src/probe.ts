import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { normalize, realParents, realRoot, type Manifest } from './artifacts.ts'
import type { CheckRecord, Claim } from './ledger.ts'
import type { Audit, AuditSubject, Checker, Inconclusive } from './runtime.ts'
import { canonical } from './store.ts'
import { momentOf, type Inputs } from './terms.ts'

// Bridge's own checks. It reads frozen files and judges them by rules that were registered before. The
// rules are data: nothing here can run a command, a script or code of the candidate, or use the network.
// A check ends in one of three ways: pass, fail, or nothing can be said. The last one leaves no evidence.
// Design: docs/reviews/B14-claude-r3.md.

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
type Scalar = null | boolean | number | string

export interface Window { readonly from: string, readonly to: string }
export type Total = { readonly op: 'count' } | { readonly op: 'sum' | 'max' | 'min' | 'p95', readonly field: string }
export type Compare = '<' | '<=' | '=' | '>=' | '>'
export type Rule =
  // The file exists, and contains this text if there is one.
  | { readonly kind: 'text', readonly includes?: string }
  // A JSON file has this value at a JSON pointer.
  | { readonly kind: 'value', readonly pointer: string, readonly equals: Json }
  // A figure over the rows of a JSONL file. Every row must have the fields that are named.
  | { readonly kind: 'rows', readonly where?: { readonly [field: string]: Scalar }, readonly of: Total, readonly compare: Compare, readonly value: number }
  // The rows of the candidate and of the sample have the same keys and agree in these fields.
  | { readonly kind: 'match', readonly key: string, readonly fields: readonly string[] }

export interface CheckSpec {
  readonly name: string
  readonly version: number
  // The only measurement it holds for. Without it, the check does not depend on the measurement.
  readonly measurement?: Json
  // One file of the candidate. A check without it never sees the workspace.
  readonly candidate?: string
  // Registered samples. Each is judged by itself.
  readonly samples?: readonly string[]
  // What has to be known about every sample.
  readonly needs?: { readonly window?: Window, readonly baseline?: true, readonly earlier?: true }
  readonly rule: Rule
}

// A frozen file outside the workspace. What is not known about it has to be said.
export interface Sample {
  readonly id: string
  readonly path: string
  readonly sha256: string
  // When it was observed.
  readonly window: Window | 'missing'
  // The state of the system at that time, such as a cold cache.
  readonly baseline: Json
  // What had been tried before, which may have changed that state. Empty if nothing was.
  readonly earlier: readonly string[] | 'missing'
}

export interface Bounds {
  readonly file: number
  readonly total: number
  readonly rows: number
  readonly samples: number
  readonly milliseconds: number
}
const BOUNDS: Bounds = { file: 8 << 20, total: 32 << 20, rows: 200_000, samples: 64, milliseconds: 10_000 }

export interface ProbeOptions {
  readonly id: string
  readonly specs: readonly CheckSpec[]
  readonly samples?: readonly Sample[]
  // Absolute directory for what was measured. Outside the workspace.
  readonly evidenceDir: string
  // Only to make them smaller.
  readonly bounds?: Partial<Bounds>
}

// What was found, enough to judge it again. `damaged`: the candidate cannot be read as the rule needs it.
export type Measured =
  | { readonly kind: 'text', readonly exists: boolean, readonly found?: boolean }
  | { readonly kind: 'value', readonly present: boolean, readonly value?: Json, readonly digest?: string }
  | { readonly kind: 'rows', readonly rows: number, readonly value: number }
  | { readonly kind: 'match', readonly candidate: number, readonly sample: number, readonly missing: number, readonly extra: number, readonly different: number }
  | { readonly kind: 'damaged', readonly reason: string }

type Conditions = Pick<Sample, 'id' | 'sha256' | 'window' | 'baseline' | 'earlier'>
export interface ProbeEvidence {
  readonly format: typeof FORMAT
  readonly runId: number
  readonly purpose: Claim['purpose']
  readonly definition: string
  readonly snapshot: string
  readonly measurement: unknown
  readonly specs: readonly { readonly digest: string, readonly spec: CheckSpec }[]
  readonly candidates: readonly { readonly path: string, readonly sha256: string, readonly size: number }[]
  readonly samples: readonly (Conditions & { readonly size: number })[]
  readonly environment: { readonly program: string, readonly node: string, readonly system: string }
  readonly startedAt: string
  readonly endedAt: string
  readonly observations: readonly {
    readonly seq: number
    readonly check: string
    readonly sample?: string
    readonly expected: Rule
    readonly measured: Measured
    readonly result: 'pass' | 'fail'
    // Where it went wrong, the first ones only.
    readonly examples?: readonly string[]
  }[]
}

export interface Probe extends Checker {
  readonly detached: readonly string[]
  inputs(claim: Claim): Inputs
  audit(subject: AuditSubject): Promise<Audit>
  // What a run measured, by the digest in its record.
  evidence(materialDigest: string): Promise<ProbeEvidence>
}

const FORMAT = 'bridge-probe/1'
// Goes up whenever the same input could be judged differently.
export const PROGRAM = 'probe/1'
const EXAMPLES = 20
const KEPT = 4096

// Nothing can be said. The text is shown to the user.
class Unclear extends Error {
  readonly cause: Inconclusive['cause']
  constructor(text: string, cause: Inconclusive['cause'] = 'invalid') {
    super(text)
    this.cause = cause
  }
}
// The content is not what the rule needs.
class Damaged extends Error {}

export function createProbe(options: ProbeOptions): Probe {
  const { id } = options
  if (!hasText(id)) throw new Error('Invalid probe id')
  if (typeof options.evidenceDir !== 'string' || !isAbsolute(options.evidenceDir)) throw new Error('Evidence directory must be an absolute path')
  const evidenceDir = resolve(options.evidenceDir)
  const bounds = boundsFrom(options.bounds ?? {})
  const samples = new Map((options.samples ?? []).map(sampleFrom).map(item => [item.id, item]))
  if (samples.size !== (options.samples ?? []).length) throw new Error('Duplicate sample')
  const specs = new Map(options.specs.map(specFrom).map(spec => [spec.name, { spec, digest: digestOf(spec) }]))
  if (specs.size !== options.specs.length) throw new Error('Duplicate check')
  if (specs.size === 0) throw new Error('No checks')
  for (const { spec } of specs.values()) {
    const unknown = spec.samples?.find(item => !samples.has(item))
    if (unknown !== undefined) throw new Error(`Check ${spec.name} names an unknown sample: ${unknown}`)
  }

  const registered = (names: readonly string[]) => names.map(name => {
    const found = specs.get(name)
    if (!found) throw new Unclear('没有登记检查 ' + name)
    return found
  })
  const read = async (digest: string): Promise<ProbeEvidence> => {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid digest')
    const body = await readFile(join(evidenceDir, digest + '.json'))
    if (sha256(body) !== digest) throw new Error('Evidence does not match its digest')
    return JSON.parse(body.toString('utf8')) as ProbeEvidence
  }

  return Object.freeze({
    id,
    checks: Object.freeze([...specs.keys()]),
    detached: Object.freeze([...specs.values()].filter(({ spec }) => spec.candidate === undefined).map(({ spec }) => spec.name)),
    outside: Object.freeze([evidenceDir, ...[...samples.values()].map(item => item.path)]),
    evidence: read,

    inputs(claim: Claim): Inputs {
      const own = (claim.definition.checks ?? []).flatMap(name => specs.get(name)?.spec ?? [])
      return { read: unique(own.flatMap(item => item.candidate ?? [])), samples: unique(own.flatMap(item => item.samples ?? [])) }
    },

    async run(claim: Claim, workspace: string, signal: AbortSignal, manifest?: Manifest): Promise<CheckRecord | Inconclusive> {
      try {
        const startedAt = new Date()
        const own = registered(claim.definition.checks ?? [])
        const reader = new Reader(bounds, signal, workspace, manifest)
        for (const { spec } of own) admit(spec, claim, samples)
        if (unique(own.flatMap(({ spec }) => spec.samples ?? [])).length > bounds.samples) throw new Unclear(`样例超过 ${bounds.samples} 个`)

        const observations: ProbeEvidence['observations'][number][] = []
        for (const { spec } of own) {
          for (const sample of spec.samples ?? [undefined]) {
            const { measured, examples } = await measure(spec, sample === undefined ? undefined : samples.get(sample)!, claim.purpose, reader)
            observations.push({
              seq: observations.length + 1, check: spec.name, ...(sample === undefined ? {} : { sample }), expected: spec.rule, measured,
              result: judge(spec.rule, measured) ? 'pass' : 'fail', ...(examples && examples.length > 0 ? { examples } : {}),
            })
          }
        }
        const evidence: ProbeEvidence = {
          format: FORMAT, runId: claim.runId, purpose: claim.purpose, definition: claim.definitionDigest, snapshot: claim.inputSnapshot,
          measurement: claim.definition.measurement, specs: own, candidates: reader.candidates,
          samples: reader.samples.map(({ sample: { id: name, sha256: sum, window, baseline, earlier }, size }) =>
            ({ id: name, sha256: sum, window, baseline, earlier, size })),
          environment: { program: PROGRAM, node: process.version, system: process.platform + '/' + process.arch },
          startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), observations,
        }
        reader.tick()
        const { path, digest } = await keep(evidenceDir, JSON.stringify(evidence))
        return {
          runId: claim.runId, definition: claim.definitionDigest, count: observations.length,
          observations: observations.map(({ seq, check, result }) =>
            ({ seq, check, result, measurement: claim.definition.measurement, material: path, materialDigest: digest })),
        }
      } catch (error) {
        if (error instanceof Unclear) return { blocked: error.message, cause: error.cause }
        throw error
      }
    },

    async audit(subject: AuditSubject): Promise<Audit> {
      const { record, purpose, definition, definitionDigest, inputSnapshot, runId, cited } = subject
      const faults: string[] = []
      const [first] = record.observations
      // The user is shown this path, so it has to be the one that is looked at here.
      if (!first || record.observations.some(item => item.materialDigest !== first.materialDigest || item.material !== join(evidenceDir, first.materialDigest + '.json'))) {
        return { faults: ['记录没有指向同一份材料'], notes: [] }
      }
      let evidence: ProbeEvidence
      try {
        evidence = await read(first.materialDigest)
      } catch {
        return { faults: ['材料缺失或被改动'], notes: [] }
      }
      const expect = (holds: boolean, fault: string) => { if (!holds) faults.push(fault) }
      try {
        expect(evidence.format === FORMAT && evidence.environment.program === PROGRAM, '检查程序的版本已变')
        expect(evidence.runId === runId && evidence.purpose === purpose && evidence.definition === definitionDigest
          && evidence.snapshot === inputSnapshot, '材料属于另一次运行')
        expect(same(evidence.measurement, definition.measurement), '材料的测量条件与记录不同')
        const seen = evidence.observations
        expect(record.count === seen.length && record.observations.length === seen.length && record.observations.every((item, index) =>
          item.seq === seen[index]!.seq && item.check === seen[index]!.check && item.result === seen[index]!.result
          && same(item.measurement, evidence.measurement)), '账本记录与材料逐条对不上')

        // By what is registered now, not by what the material says about itself.
        const own = (definition.checks ?? []).flatMap(name => specs.get(name) ?? [])
        const wanted = own.flatMap(({ spec }) => (spec.samples ?? [undefined]).map(sample => ({ check: spec.name, sample })))
        const present = own.length === definition.checks?.length
        expect(present && same(evidence.specs.map(item => item.digest), own.map(item => item.digest)), '检查规格已变')
        expect(same(evidence.samples.map(item => item.id).sort(), unique(own.flatMap(({ spec }) => spec.samples ?? [])).sort()), '材料没有写明全部样例')
        expect(evidence.samples.every(item => same(conditionsOf(item), samples.has(item.id) ? conditionsOf(samples.get(item.id)!) : null)), '样例已变')
        expect(same(wanted.map(item => [item.check, item.sample ?? null]), seen.map(item => [item.check, item.sample ?? null])), '材料没有包括全部检查和样例')
        const judged = seen.map(item => {
          const spec = specs.get(item.check)?.spec
          return spec === undefined || ![spec.rule.kind, 'damaged'].includes(item.measured.kind) ? undefined : judge(spec.rule, item.measured) ? 'pass' : 'fail'
        })
        expect(seen.every((item, index) => judged[index] === item.result)
          && cited.every(item => seen[item.seq - 1]?.check === item.check && judged[item.seq - 1] === item.result), '按现在的规格重新判定，结论不同')
        return { faults, notes: evidence.samples.flatMap(missingOf) }
      } catch {
        return { faults: ['材料的格式无法识别'], notes: [] }
      }
    },
  })
}

// Whether what was observed under one set of conditions can stand for the other. What is missing on
// both sides may differ, so it never counts as the same.
export function comparable(a: ProbeEvidence, b: ProbeEvidence): { readonly same: boolean, readonly differences: readonly string[] } {
  const snapshot = (item: ProbeEvidence) => (item.specs.some(({ spec }) => spec.candidate !== undefined) ? item.snapshot : null)
  const list = (item: ProbeEvidence, key: keyof Conditions) => item.samples.map(sample => [sample.id, sample[key]])
  const known = (key: 'window' | 'baseline' | 'earlier') => ![...a.samples, ...b.samples].some(item => item[key] === 'missing')
  const equal: readonly (readonly [string, boolean])[] = [
    ['candidate', same(snapshot(a), snapshot(b))],
    ['samples', same(list(a, 'sha256'), list(b, 'sha256'))],
    ['specs', same(a.specs.map(item => item.digest), b.specs.map(item => item.digest))],
    ['measurement', same(a.measurement, b.measurement)],
    ['window', known('window') && same(list(a, 'window'), list(b, 'window'))],
    ['baseline', known('baseline') && same(list(a, 'baseline'), list(b, 'baseline'))],
    ['earlier', known('earlier') && same(list(a, 'earlier'), list(b, 'earlier'))],
    ['program', a.environment.program === b.environment.program],
    ['node', a.environment.node === b.environment.node],
  ]
  const differences = equal.filter(([, holds]) => !holds).map(([name]) => name)
  return { same: differences.length === 0, differences }
}

// ---------- One check ----------

// Before anything is read: is this the question the check can answer?
function admit({ name, measurement, samples: wanted, needs }: CheckSpec, claim: Claim, samples: ReadonlyMap<string, Sample>): void {
  if (measurement !== undefined && !same(measurement, claim.definition.measurement)) throw new Unclear(`检查 ${name} 只适用于另一种测量条件`)
  for (const sample of (wanted ?? []).map(item => samples.get(item)!)) {
    if (needs?.window) {
      if (sample.window === 'missing') throw new Unclear(`样例 ${sample.id} 没有记录观测时间，需要 ${span(needs.window)}`)
      const gaps = uncovered(needs.window, sample.window)
      if (gaps.length > 0) throw new Unclear(`样例 ${sample.id} 缺少 ${gaps.map(span).join('、')} 的观测`)
    }
    if (needs?.baseline && sample.baseline === 'missing') throw new Unclear(`样例 ${sample.id} 没有记录运行基线`)
    if (needs?.earlier && sample.earlier === 'missing') throw new Unclear(`样例 ${sample.id} 没有记录先前做过的试探`)
  }
}

interface Finding { readonly measured: Measured, readonly examples?: readonly string[] }

async function measure(spec: CheckSpec, sample: Sample | undefined, purpose: Claim['purpose'], reader: Reader): Promise<Finding> {
  const { rule, candidate: path, name } = spec
  // Read first: a sample that was changed says nothing about the candidate.
  const frozen = sample && await reader.sample(sample)
  const mine = path === undefined ? undefined : await reader.candidate(path)
  const ofSample = <T>(find: () => T): T => {
    try {
      return whole(find)
    } catch (error) {
      if (error instanceof Damaged) throw new Unclear(`样例 ${sample!.id} 无法用于检查 ${name}：${error.message}`)
      throw error
    }
  }
  const finding = (): Finding => {
    if (path !== undefined && mine === undefined) {
      if (rule.kind === 'text') return { measured: { kind: 'text', exists: false } }
      throw new Damaged('没有文件 ' + path)
    }
    const body = (mine ?? frozen)!
    if (rule.kind === 'match') return compareRows(rule, rowsOf(mine!, reader), ofSample(() => rowsOf(frozen!, reader)), ofSample)
    if (rule.kind === 'rows') return { measured: total(rule, rowsOf(body, reader), name) }
    return { measured: rule.kind === 'text' ? textOf(rule, body) : valueOf(rule, body) }
  }
  let found: Finding
  if (path === undefined) {
    found = ofSample(finding)
  } else {
    try {
      found = whole(finding)
    } catch (error) {
      if (!(error instanceof Damaged)) throw error
      found = { measured: { kind: 'damaged', reason: error.message } }
    }
  }
  reader.tick()
  // A broken candidate is not acceptable, but it does not refute what the question asks about. Only when
  // the question is whether the file exists, its absence is the answer.
  const { measured } = found
  const absent = measured.kind === 'text' && !measured.exists && rule.kind === 'text' && rule.includes !== undefined
  if (purpose !== 'acceptance' && (measured.kind === 'damaged' || absent)) {
    throw new Unclear(`候选无法用于检查 ${name}：${measured.kind === 'damaged' ? measured.reason : '没有文件 ' + path}`)
  }
  return found
}

// Content nested so deep that it cannot be walked is damaged, not a failure of the engine.
function whole<T>(find: () => T): T {
  try {
    return find()
  } catch (error) {
    if (error instanceof RangeError) throw new Damaged('内容嵌套过深')
    throw error
  }
}

export function judge(rule: Rule, measured: Measured): boolean {
  if (measured.kind === 'damaged') return false
  if (measured.kind !== rule.kind) throw new Error('Measured by another rule')
  switch (rule.kind) {
    case 'text': {
      const { exists, found } = measured as Extract<Measured, { kind: 'text' }>
      return exists === true && (rule.includes === undefined || found === true)
    }
    case 'value': {
      const { present, value, digest } = measured as Extract<Measured, { kind: 'value' }>
      return present === true && (digest === undefined ? same(value, rule.equals) : digest === digestOf(rule.equals))
    }
    case 'rows': {
      const { value } = measured as Extract<Measured, { kind: 'rows' }>
      if (!Number.isFinite(value)) throw new Error('Not a number')
      return { '<': value < rule.value, '<=': value <= rule.value, '=': value === rule.value, '>=': value >= rule.value, '>': value > rule.value }[rule.compare]
    }
    case 'match': {
      const { missing, extra, different } = measured as Extract<Measured, { kind: 'match' }>
      return missing === 0 && extra === 0 && different === 0
    }
  }
}

function textOf({ includes }: Extract<Rule, { kind: 'text' }>, body: Buffer): Measured {
  return { kind: 'text', exists: true, ...(includes === undefined ? {} : { found: decode(body).includes(includes) }) }
}

function valueOf({ pointer }: Extract<Rule, { kind: 'value' }>, body: Buffer): Measured {
  let value = parse(decode(body))
  for (const part of pointer.split('/').slice(1).map(item => item.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    const listed = Array.isArray(value) ? /^(0|[1-9]\d*)$/.test(part) : typeof value === 'object' && value !== null
    if (!listed || !Object.hasOwn(value as object, part)) return { kind: 'value', present: false }
    value = (value as Record<string, Json>)[part]!
  }
  const text = canonical(value)
  return { kind: 'value', present: true, ...(Buffer.byteLength(text) > KEPT ? { digest: sha256(text) } : { value }) }
}

type Row = Readonly<Record<string, Json>>
function rowsOf(body: Buffer, reader: Reader): Row[] {
  const lines = decode(body).split('\n').filter(line => line.trim() !== '')
  reader.count(lines.length)
  return lines.map((line, index) => {
    const row = parse(line, index + 1)
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Damaged(`第 ${index + 1} 行不是对象`)
    return row as Row
  })
}

function field(row: Row, name: string, index: number): Json {
  if (!Object.hasOwn(row, name)) throw new Damaged(`第 ${index + 1} 条没有字段 ${name}`)
  return row[name]!
}

function total({ where, of }: Extract<Rule, { kind: 'rows' }>, rows: readonly Row[], check: string): Measured {
  // Filtered by every field before judging, so that a misspelt name is noticed instead of matching nothing.
  const kept = rows.map((row, index) => ({ row, index }))
    .filter(({ row, index }) => Object.entries(where ?? {}).map(([name, value]) => field(row, name, index) === value).every(Boolean))
  if (of.op === 'count') return { kind: 'rows', rows: kept.length, value: kept.length }
  const values = kept.map(({ row, index }) => {
    const value = field(row, of.field, index)
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Damaged(`第 ${index + 1} 条的 ${of.field} 不是有限的数`)
    return value
  })
  if (of.op !== 'sum' && values.length === 0) throw new Unclear(`检查 ${check} 没有符合条件的数据`)
  // Too large on the way is as bad as in the end: what was added there may be lost.
  const add = (sum: number, item: number) => {
    if (Math.abs(sum + item) > Number.MAX_SAFE_INTEGER) throw new Damaged('合计超出可精确表示的范围')
    return sum + item
  }
  const sorted = [...values].sort((a, b) => a - b)
  const value = of.op === 'sum' ? values.reduce(add, 0)
    : of.op === 'min' ? sorted[0]! : of.op === 'max' ? sorted.at(-1)! : sorted[Math.ceil(sorted.length * 95 / 100) - 1]!
  return { kind: 'rows', rows: kept.length, value }
}

function compareRows({ key, fields }: Extract<Rule, { kind: 'match' }>, mine: readonly Row[], frozen: readonly Row[], ofSample: <T>(find: () => T) => T): Finding {
  const byKey = (rows: readonly Row[], needed: readonly string[]) => {
    const known = new Map<string, Row>()
    rows.forEach((row, index) => {
      const value = field(row, key, index)
      if (typeof value !== 'string' && typeof value !== 'number') throw new Damaged(`第 ${index + 1} 条的 ${key} 不能作键`)
      const name = JSON.stringify(value)
      if (known.has(name)) throw new Damaged(`键 ${short(name)} 重复`)
      needed.forEach(item => field(row, item, index))
      known.set(name, row)
    })
    return known
  }
  const expected = ofSample(() => byKey(frozen, fields))
  const actual = byKey(mine, [])
  const missing = [...expected.keys()].filter(name => !actual.has(name))
  const extra = [...actual.keys()].filter(name => !expected.has(name))
  const different = [...expected].flatMap(([name, row]) => {
    const other = actual.get(name)
    const wrong = other ? fields.filter(item => !Object.hasOwn(other, item) || !same(other[item], row[item])) : []
    return wrong.length === 0 ? [] : [`${short(name)} 的 ${wrong.join('、')} 不一致`]
  })
  return {
    measured: { kind: 'match', candidate: actual.size, sample: expected.size, missing: missing.length, extra: extra.length, different: different.length },
    examples: [...missing.map(name => `缺少 ${short(name)}`), ...extra.map(name => `多出 ${short(name)}`), ...different].slice(0, EXAMPLES),
  }
}

// ---------- Reading ----------

// Reads each file once, compares it with its digest and keeps to the bounds of the run.
class Reader {
  readonly candidates: { readonly path: string, readonly sha256: string, readonly size: number }[] = []
  readonly samples: { readonly sample: Sample, readonly size: number }[] = []
  readonly #bounds: Bounds
  readonly #signal: AbortSignal
  readonly #workspace: string
  readonly #manifest: Manifest | undefined
  readonly #deadline: number
  readonly #known = new Map<string, Buffer | undefined>()
  #bytes = 0
  #rows = 0

  constructor(bounds: Bounds, signal: AbortSignal, workspace: string, manifest: Manifest | undefined) {
    this.#bounds = bounds
    this.#signal = signal
    this.#workspace = workspace
    this.#manifest = manifest
    this.#deadline = performance.now() + bounds.milliseconds
  }

  tick(): void {
    this.#signal.throwIfAborted()
    if (performance.now() > this.#deadline) throw new Unclear(`检查超过 ${this.#bounds.milliseconds} 毫秒`)
  }

  count(rows: number): void {
    this.#rows += rows
    if (this.#rows > this.#bounds.rows) throw new Unclear(`数据超过 ${this.#bounds.rows} 行`)
  }

  // Undefined when the snapshot has no such file.
  async candidate(path: string): Promise<Buffer | undefined> {
    const key = 'file ' + path
    if (this.#known.has(key)) return this.#known.get(key)
    if (!this.#manifest || this.#workspace === '') throw new Unclear('检查没有拿到候选文件')
    const listed = this.#manifest.files.find(file => file.path === path)
    if (listed) {
      if (listed.size > this.#bounds.file) throw new Unclear(`文件 ${path} 超过 ${this.#bounds.file} 字节`)
      await realRoot(this.#workspace)
      if (await realParents(this.#workspace, path)) throw new Unclear(`文件 ${path} 的目录在检查时被改动`)
      const body = await this.#read(join(this.#workspace, ...path.split('/')), '文件 ' + path)
      if (sha256(body) !== listed.sha256) throw new Unclear(`文件 ${path} 与候选版本不符`)
      this.candidates.push({ path, sha256: listed.sha256, size: body.length })
      this.#known.set(key, body)
    } else {
      this.#known.set(key, undefined)
    }
    this.tick()
    return this.#known.get(key)
  }

  async sample(sample: Sample): Promise<Buffer> {
    const key = 'sample ' + sample.id
    const known = this.#known.get(key)
    if (known) return known
    // Where a sample lies is configured, and the engine made sure that it is not in the workspace.
    const body = await this.#read(sample.path, '样例 ' + sample.id)
    if (sha256(body) !== sample.sha256) throw new Unclear(`样例 ${sample.id} 与登记的内容不同`)
    this.samples.push({ sample, size: body.length })
    this.#known.set(key, body)
    this.tick()
    return body
  }

  async #read(path: string, name: string): Promise<Buffer> {
    let handle
    try {
      // Neither follows a link nor waits for the other end of a pipe.
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch {
      throw new Unclear(name + ' 读不到')
    }
    try {
      if (!(await handle.stat()).isFile()) throw new Unclear(name + ' 不是普通文件')
      const parts: Buffer[] = []
      let size = 0
      for (;;) {
        const { bytesRead, buffer } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, null)
        if (bytesRead === 0) break
        size += bytesRead
        this.#bytes += bytesRead
        if (size > this.#bounds.file) throw new Unclear(`${name} 超过 ${this.#bounds.file} 字节`)
        if (this.#bytes > this.#bounds.total) throw new Unclear(`要读的内容合计超过 ${this.#bounds.total} 字节`)
        parts.push(buffer.subarray(0, bytesRead))
      }
      return Buffer.concat(parts, size)
    } finally {
      await handle.close()
    }
  }
}

// Written in full before it gets its name, as for manifests.
async function keep(directory: string, body: string): Promise<{ readonly path: string, readonly digest: string }> {
  const digest = sha256(body)
  const path = join(directory, digest + '.json')
  const draft = path + '.' + randomUUID() + '.tmp'
  await mkdir(directory, { recursive: true })
  try {
    await writeFile(draft, body, { flag: 'wx', flush: true })
    await link(draft, path)
  } finally {
    await rm(draft, { force: true })
  }
  return { path, digest }
}

// ---------- Registration ----------

const RULES = { text: ['includes'], value: ['pointer', 'equals'], rows: ['where', 'of', 'compare', 'value'], match: ['key', 'fields'] } as const

// Whatever is not known is refused, so that nobody believes a rule that is not applied.
function specFrom(input: CheckSpec): CheckSpec {
  const fail = (reason: string): never => { throw new Error(`Invalid check ${String(input?.name)}: ${reason}`) }
  const spec = copy(input, fail)
  only(spec, ['name', 'version', 'measurement', 'candidate', 'samples', 'needs', 'rule'], fail)
  const { name, version, candidate, samples, needs, rule } = spec
  if (!hasText(name) || !Number.isSafeInteger(version) || version < 1) fail('name and version')
  if (candidate !== undefined) {
    let path: string | undefined
    try { path = normalize(candidate) } catch { /* escapes the workspace */ }
    if (path !== candidate || path === '') fail('candidate must be a relative path in its shortest form')
  }
  if (samples !== undefined && (!isTexts(samples) || samples.length === 0 || new Set(samples).size !== samples.length)) fail('samples')
  if (needs !== undefined) {
    only(needs, ['window', 'baseline', 'earlier'], fail)
    if (samples === undefined || [needs.baseline, needs.earlier].some(item => item !== undefined && item !== true)) fail('needs')
    if (needs.window !== undefined && !isWindow(needs.window)) fail('window')
  }
  if (typeof rule !== 'object' || rule === null || !Object.hasOwn(RULES, rule.kind)) fail('unknown rule')
  only(rule, ['kind', ...RULES[rule.kind]], fail)
  if (rule.kind === 'match' ? candidate === undefined || samples === undefined : (candidate === undefined) === (samples === undefined)) fail('inputs do not fit the rule')
  switch (rule.kind) {
    case 'text':
      if (rule.includes !== undefined && (typeof rule.includes !== 'string' || rule.includes === '')) fail('includes')
      break
    case 'value':
      if (rule.equals === undefined || typeof rule.pointer !== 'string' || !/^(\/([^~/]|~[01])*)*$/.test(rule.pointer)) fail('pointer and value')
      break
    case 'rows': {
      const { where, of } = rule
      if (where !== undefined && (typeof where !== 'object' || where === null || Array.isArray(where)
        || Object.values(where).some(item => typeof item === 'object' && item !== null))) fail('where')
      if (typeof of !== 'object' || of === null || !['count', 'sum', 'max', 'min', 'p95'].includes(of.op)) fail('of')
      only(of, of.op === 'count' ? ['op'] : ['op', 'field'], fail)
      if (of.op !== 'count' && !hasText(of.field)) fail('field')
      if (!['<', '<=', '=', '>=', '>'].includes(rule.compare) || !Number.isFinite(rule.value)) fail('compare and value')
      break
    }
    case 'match':
      if (!hasText(rule.key) || !isTexts(rule.fields)) fail('key and fields')
  }
  return spec
}

function sampleFrom(input: Sample): Sample {
  const fail = (reason: string): never => { throw new Error(`Invalid sample ${String(input?.id)}: ${reason}`) }
  const sample = copy(input, fail)
  only(sample, ['id', 'path', 'sha256', 'window', 'baseline', 'earlier'], fail)
  const { id, path, sha256: sum, window, baseline, earlier } = sample
  if (!hasText(id) || typeof path !== 'string' || !isAbsolute(path) || !/^[0-9a-f]{64}$/.test(sum)) fail('id, path and digest')
  if (window !== 'missing' && !isWindow(window)) fail('window')
  if (baseline === undefined || (earlier !== 'missing' && !isTexts(earlier))) fail(`say 'missing' for what is not known`)
  return { ...sample, path: resolve(path) }
}

function boundsFrom(given: Partial<Bounds>): Bounds {
  for (const [name, value] of Object.entries(given)) {
    const most = Object.hasOwn(BOUNDS, name) ? BOUNDS[name as keyof Bounds] : undefined
    if (most === undefined || !Number.isSafeInteger(value) || value < 0 || value > most) throw new Error('Invalid bound ' + name)
  }
  return { ...BOUNDS, ...given }
}

// Frozen by copying, and only what JSON can carry: a function would vanish without a word.
function copy<T>(value: T, fail: (reason: string) => never): T {
  let result: T | undefined
  try { result = JSON.parse(JSON.stringify(value)) as T } catch { /* not JSON */ }
  return typeof result === 'object' && result !== null && isDeepStrictEqual(result, value) ? result : fail('not plain data')
}

function only(value: object, known: readonly string[], fail: (reason: string) => never): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('not an object')
  const unknown = Object.keys(value).find(key => !known.includes(key))
  if (unknown !== undefined) fail('unknown field ' + unknown)
}

// ---------- Small things ----------

function isWindow(value: unknown): value is Window {
  if (typeof value !== 'object' || value === null || Object.keys(value).sort().join() !== 'from,to') return false
  const from = momentOf((value as Window).from)
  const to = momentOf((value as Window).to)
  return from !== undefined && to !== undefined && from < to
}

// The parts of the needed window that were not observed.
function uncovered(needed: Window, seen: Window): Window[] {
  const at = (text: string) => momentOf(text)!
  if (at(seen.to) <= at(needed.from) || at(seen.from) >= at(needed.to)) return [needed]
  return [
    ...(at(seen.from) > at(needed.from) ? [{ from: needed.from, to: seen.from }] : []),
    ...(at(seen.to) < at(needed.to) ? [{ from: seen.to, to: needed.to }] : []),
  ]
}

function span({ from, to }: Window): string {
  return `${from} 至 ${to}`
}

function conditionsOf({ id, sha256: sum, window, baseline, earlier }: Conditions): Conditions {
  return { id, sha256: sum, window, baseline, earlier }
}

function missingOf({ id, window, baseline, earlier }: Conditions): string[] {
  const names = [...(window === 'missing' ? ['观测时间'] : []), ...(baseline === 'missing' ? ['运行基线'] : []), ...(earlier === 'missing' ? ['先前试探'] : [])]
  return names.length === 0 ? [] : [`样例 ${id} 没有记录${names.join('、')}`]
}

function decode(body: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    throw new Damaged('不是 UTF-8 文本')
  }
}

function parse(text: string, line?: number): Json {
  try {
    return exact(JSON.parse(text) as Json)
  } catch (error) {
    if (error instanceof RangeError || error instanceof Damaged) throw error
    throw new Damaged(line === undefined ? '不是 JSON' : `第 ${line} 行不是 JSON`)
  }
}

// Beyond these numbers two different ones in the file may be read as the same, or as infinite.
function exact(value: Json): Json {
  if (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new Damaged('有无法精确读取的数')
  if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) exact(item)
  return value
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}
function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(hasText)
}
function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}
function short(text: string): string {
  return text.length > 100 ? text.slice(0, 99) + '…' : text
}
function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}
function sha256(body: Buffer | string): string {
  return createHash('sha256').update(body).digest('hex')
}
function digestOf(value: unknown): string {
  return sha256(canonical(value))
}
