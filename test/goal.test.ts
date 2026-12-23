import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, applyInput, createGoal, deliveryGaps, questionStatus, sharedView, startCheck } from '../src/core/goal.ts'
import type {
  Applied, Authority, Blocker, BranchBinding, Candidate, CollaborationMode, Criterion, EngineEvent, Evidence, GoalState,
  ModelClaim, PolicyView, Question, QuestionRef, QuestionSpec, Rejection, Rule, StaleReason, StartCheck, Status,
  TrustedInput, Verified, WorkIntent,
} from '../src/core/goal.ts'

// ---------- 夹具常量 ----------
// 主体 id 带类别前缀：身份鉴别属于 B11，这里只按契约传入"已鉴权"的主体
const G = 'g-refund'
const USER = 'user:owner'
const OTHER_USER = 'user:other'
const PLANNER = 'planner:auto'
const MODEL = 'model:m-a'
const PROBE = 'probe-a'
const PROBE_B = 'probe-b'
const ACC_REFUND = 'q-acc-refund'
const ACC_DOCS = 'q-acc-docs'
const ACC_PERF = 'q-acc-perf'

const refundC: Criterion = {
  criterionId: 'refund', version: 1, required: true,
  requiredChecks: ['row_count', 'amount_reconcile'], confirmation: 'objective',
}
// 主观准则：契约只要求客观准则的 requiredChecks 非空
const docsC: Criterion = { criterionId: 'docs', version: 1, required: true, requiredChecks: [], confirmation: { subjectiveBy: USER } }
const perfC: Criterion = { criterionId: 'perf', version: 1, required: false, requiredChecks: ['p95'], confirmation: 'objective' }

// ---------- 结构类型（与契约同构，用于在可信边界构造） ----------
type Perm = Authority['perms'][number]
type ProbeFinding = { readonly holds: boolean } | { readonly result: 'supported' | 'refuted' }
type EnvelopeData = {
  readonly inputId: string; readonly goalId: string; readonly goalRevision: number
  readonly target: QuestionRef; readonly digest: string
}
type InputData = EnvelopeData & (
  | { readonly source: 'probe'; readonly adapter: string; readonly evidence: readonly Evidence[]; readonly finding?: ProbeFinding }
  | { readonly source: 'user'; readonly userId: string; readonly act: { readonly choose: string } | { readonly confirm: boolean } }
  | { readonly source: 'rule'; readonly ruleId: string; readonly ruleVersion: number; readonly optionId: string })
type EventHead = { readonly goalId: string; readonly goalRevision: number; readonly eventId: string; readonly digest: string }
type EventBody =
  | { readonly e: 'snapshot_observed'; readonly kind: 'combined_final'; readonly candidate: Candidate }
  | { readonly e: 'goal_revised'; readonly revision: number; readonly statementDigest: string; readonly criteria: readonly Criterion[] }
  | { readonly e: 'authority_changed'; readonly authority: Authority }
  | { readonly e: 'rules_changed'; readonly version: number; readonly rules: readonly Rule[] }
  | { readonly e: 'question_registered'; readonly spec: QuestionSpec; readonly expectedVersion: number | null; readonly by: string }
  | { readonly e: 'question_withdrawn'; readonly target: QuestionRef; readonly by: string }
  | { readonly e: 'evidence_retracted'; readonly target: QuestionRef; readonly ref: string; readonly adapter: string }
  | { readonly e: 'reopen'; readonly target: QuestionRef; readonly byUser: string }
type EnvOpts = { readonly inputId?: string; readonly digest?: string; readonly goalId?: string; readonly goalRevision?: number }

// ---------- 通用工具 ----------
let seq = 0
function nextId(prefix: string): string {
  seq += 1
  return `${prefix}-${seq}`
}

// 深冻结：被测函数若原地修改状态或输入，严格模式下会直接抛错
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

// 唯一的可信边界：模拟 B11 适配器打上 Verified 标记
function trust<T>(data: T): Verified<T> {
  return deepFreeze(data) as Verified<T>
}
function trustInput(data: InputData): TrustedInput {
  return trust(data)
}
function trustEvent(data: EventHead & EventBody): EngineEvent {
  return trust(data)
}

// ---------- 状态读取 ----------
function created(r: ReturnType<typeof createGoal>): GoalState {
  if ('r' in r) assert.fail(`createGoal 被拒绝：${r.reason}`)
  return deepFreeze(r)
}
function base(criteria: readonly Criterion[] = [refundC, docsC, perfC]): GoalState {
  return created(createGoal({ goalId: G, goalRevision: 1 }, 'stmt-1', deepFreeze(criteria), { version: 1, holds: [], perms: [] }))
}
function applied(r: Applied): { readonly state: GoalState; readonly bumped: readonly QuestionRef[] } {
  if (r.r !== 'applied') assert.fail(`期望 applied，实际为 ${JSON.stringify(r)}`)
  return { state: deepFreeze(r.state), bumped: r.bumped }
}
function ok(r: Applied): GoalState {
  return applied(r).state
}
function rejected(r: Applied, reason: Rejection): void {
  assert.deepEqual(r, { r: 'rejected', reason })
}
// 取某 questionId 的最新版本
function q(s: GoalState, id: string): Question {
  const found = s.questions.filter((x) => x.ref.questionId === id).sort((a, b) => b.ref.version - a.ref.version)[0]
  if (found === undefined) assert.fail(`缺少问题 ${id}`)
  return found
}
function ref(s: GoalState, id: string): QuestionRef {
  return q(s, id).ref
}
function status(s: GoalState, id: string): Status {
  return questionStatus(s, ref(s, id))
}
function hasRef(refs: readonly QuestionRef[], questionId: string, version: number): boolean {
  return refs.some((r) => r.questionId === questionId && r.version === version)
}
function countId(refs: readonly QuestionRef[], questionId: string): number {
  return refs.filter((r) => r.questionId === questionId).length
}
function blockersOf(c: StartCheck): readonly Blocker[] {
  if (c.r !== 'blocked') assert.fail(`期望 blocked，实际为 ${JSON.stringify(c)}`)
  return c.blockers
}
function staleReasons(c: StartCheck): readonly StaleReason[] {
  if (c.r !== 'stale_intent') assert.fail(`期望 stale_intent，实际为 ${JSON.stringify(c)}`)
  assert.ok(!('blockers' in c), '过期意图不得计算阻塞')
  return [...new Set(c.reasons)].sort()
}

// ---------- 输入构造 ----------
function envelope(s: GoalState, target: QuestionRef, o: EnvOpts): EnvelopeData {
  const inputId = o.inputId ?? nextId('in')
  return {
    inputId, goalId: o.goalId ?? s.goal.goalId, goalRevision: o.goalRevision ?? s.goal.goalRevision,
    target, digest: o.digest ?? `dg-${inputId}`,
  }
}
function evid(s: GoalState, refId: string, check: string, result: 'pass' | 'fail', adapter = PROBE): Evidence {
  return { ref: refId, check, result, snapshotId: s.candidate.snapshotId, measurementDigest: s.candidate.measurementDigest, adapter }
}
function probe(
  s: GoalState, target: QuestionRef, evidence: readonly Evidence[],
  o: EnvOpts & { readonly finding?: ProbeFinding; readonly adapter?: string } = {},
): TrustedInput {
  return trustInput({
    ...envelope(s, target, o), source: 'probe', adapter: o.adapter ?? PROBE, evidence,
    ...(o.finding === undefined ? {} : { finding: o.finding }),
  })
}
function choose(s: GoalState, target: QuestionRef, optionId: string, o: EnvOpts & { readonly userId?: string } = {}): TrustedInput {
  return trustInput({ ...envelope(s, target, o), source: 'user', userId: o.userId ?? USER, act: { choose: optionId } })
}
function confirm(s: GoalState, target: QuestionRef, pass: boolean, o: EnvOpts & { readonly userId?: string } = {}): TrustedInput {
  return trustInput({ ...envelope(s, target, o), source: 'user', userId: o.userId ?? USER, act: { confirm: pass } })
}
function byRule(s: GoalState, target: QuestionRef, ruleId: string, ruleVersion: number, optionId: string, o: EnvOpts = {}): TrustedInput {
  return trustInput({ ...envelope(s, target, o), source: 'rule', ruleId, ruleVersion, optionId })
}

// ---------- 事件构造 ----------
function event(s: GoalState, body: EventBody, head: Partial<EventHead> = {}): EngineEvent {
  const eventId = head.eventId ?? nextId('ev')
  return trustEvent({
    goalId: head.goalId ?? s.goal.goalId,
    goalRevision: head.goalRevision ?? s.goal.goalRevision,
    eventId,
    digest: head.digest ?? `dg-${eventId}`,
    ...body,
  })
}
function fire(s: GoalState, body: EventBody, head: Partial<EventHead> = {}): Applied {
  return applyEvent(s, event(s, body, head))
}
function snapshotBody(s: GoalState, snapshotId: string | null, meas = 'meas-1', observation = s.candidate.observation + 1): EventBody {
  return { e: 'snapshot_observed', kind: 'combined_final', candidate: { observation, snapshotId, measurementDigest: meas } }
}
function reviseBody(s: GoalState, criteria: readonly Criterion[], statementDigest = s.statementDigest, revision = s.goal.goalRevision + 1): EventBody {
  return { e: 'goal_revised', revision, statementDigest, criteria }
}
function authorityBody(version: number, perms: readonly Perm[], holds: readonly string[] = []): EventBody {
  return { e: 'authority_changed', authority: { version, holds, perms } }
}
function rulesBody(version: number, rules: readonly Rule[]): EventBody {
  return { e: 'rules_changed', version, rules }
}
function registerBody(sp: QuestionSpec, expectedVersion: number | null = null, by = USER): EventBody {
  return { e: 'question_registered', spec: sp, expectedVersion, by }
}
function withdrawBody(target: QuestionRef, by = USER): EventBody {
  return { e: 'question_withdrawn', target, by }
}
function retractBody(target: QuestionRef, refId: string, adapter = PROBE): EventBody {
  return { e: 'evidence_retracted', target, ref: refId, adapter }
}
function reopenBody(target: QuestionRef, byUser = USER): EventBody {
  return { e: 'reopen', target, byUser }
}
function perm(permission: string, state: Perm['state'], since: number, by = USER): Perm {
  return { permission, state, by, since }
}
function rule(ruleId: string, version: number, target: QuestionRef, approvedOptionId: string): Rule {
  return { ruleId, version, questionId: target.questionId, questionVersion: target.version, approvedOptionId, approvedBy: USER }
}

type SpecOpts = {
  readonly impact?: QuestionSpec['impact']; readonly scope?: QuestionSpec['scope']; readonly dependsOn?: readonly string[]
  readonly expectedChecks?: readonly string[]; readonly usesStatement?: boolean; readonly usesSnapshot?: boolean
  readonly permission?: string; readonly options?: readonly string[]
}
function spec(questionId: string, kind: QuestionSpec['kind'], o: SpecOpts = {}): QuestionSpec {
  return {
    questionId, kind, impact: o.impact ?? 'none', scope: o.scope ?? 'goal', dependsOn: o.dependsOn ?? [],
    expectedChecks: o.expectedChecks ?? [], usesStatement: o.usesStatement ?? false, usesSnapshot: o.usesSnapshot ?? false,
    ...(o.permission === undefined ? {} : { permission: o.permission }),
    ...(o.options === undefined ? {} : { options: o.options }),
  }
}

// ---------- 复合步骤 ----------
function withSnapshot(s: GoalState, snapshotId: string | null, meas = 'meas-1'): GoalState {
  return ok(fire(s, snapshotBody(s, snapshotId, meas)))
}
function register(s: GoalState, sp: QuestionSpec, expectedVersion: number | null = null, by = USER): GoalState {
  return ok(fire(s, registerBody(sp, expectedVersion, by)))
}
function proveFact(s: GoalState, id: string, checks: readonly string[], holds = true, adapter = PROBE): GoalState {
  const evidence = checks.map((check) => evid(s, nextId('evd'), check, holds ? 'pass' : 'fail', adapter))
  return ok(applyInput(s, probe(s, ref(s, id), evidence, { adapter, finding: { holds } })))
}
function passRefund(s: GoalState, adapter = PROBE): GoalState {
  const evidence = [evid(s, nextId('evd'), 'row_count', 'pass', adapter), evid(s, nextId('evd'), 'amount_reconcile', 'pass', adapter)]
  return ok(applyInput(s, probe(s, ref(s, ACC_REFUND), evidence, { adapter })))
}

type IntentOpts = {
  readonly root: QuestionRef; readonly intentId?: string; readonly actor?: string; readonly requires?: readonly QuestionRef[]
  readonly authorityVersion?: number; readonly goalRevision?: number; readonly goalId?: string
  readonly statementRevision?: number; readonly sourceSnapshotId?: string; readonly mode?: CollaborationMode
}
function intent(s: GoalState, o: IntentOpts): WorkIntent {
  return {
    intentId: o.intentId ?? 'i-main', goalId: o.goalId ?? s.goal.goalId, goalRevision: o.goalRevision ?? s.goal.goalRevision,
    actor: o.actor ?? USER, root: o.root, requires: o.requires ?? [], authorityVersion: o.authorityVersion ?? s.authority.version,
    ...(o.statementRevision === undefined ? {} : { statementRevision: o.statementRevision }),
    ...(o.sourceSnapshotId === undefined ? {} : { sourceSnapshotId: o.sourceSnapshotId }),
    ...(o.mode === undefined ? {} : { mode: o.mode }),
  }
}
function binding(i: WorkIntent, o: Partial<BranchBinding> = {}): BranchBinding {
  return {
    branchId: o.branchId ?? 'b-1', goalId: o.goalId ?? i.goalId, intentId: o.intentId ?? i.intentId, root: o.root ?? i.root,
    runId: o.runId ?? 'run-1', sourceSnapshotId: o.sourceSnapshotId ?? 'base-0', goalRevision: o.goalRevision ?? i.goalRevision,
  }
}

// ---------- 类型探针：只供 tsc 检查，从不调用 ----------
function typeProbes(s: GoalState, claim: ModelClaim, ev: Evidence): void {
  // @ts-expect-error N18：ModelClaim 不可信，类型上不能传给 applyInput
  applyInput(s, claim)
  // @ts-expect-error 未经可信适配器包装的普通对象不是 TrustedInput
  const raw: TrustedInput = { inputId: 'x', goalId: G, goalRevision: 1, target: { questionId: 'q', version: 1 }, digest: 'd', source: 'probe', adapter: PROBE, evidence: [ev] }
  // @ts-expect-error ModelClaim 也不能冒充 EngineEvent
  applyEvent(s, claim)
  // @ts-expect-error 共享视图只读
  sharedView.viewVersion = 4
  // @ts-expect-error 策略 id 只能是 E01 或 C01
  const badPolicy: PolicyView['policies'][number] = { id: 'X99', version: 1 }
  void raw
  void badPolicy
}

// ================= 正向用例 =================

test('P1 两条必需准则与一条可选准则：生成三个验收问题，可选准则不产生交付缺口', () => {
  const s = base()
  assert.deepEqual(s.goal, { goalId: G, goalRevision: 1 })
  assert.equal(s.statementDigest, 'stmt-1')
  assert.equal(s.statementRevision, 1)
  assert.deepEqual(s.candidate, { observation: 0, snapshotId: null, measurementDigest: '' })
  assert.equal(s.rules.version, 0)
  assert.deepEqual(s.seen, [])
  assert.equal(s.questions.length, 3)
  for (const c of [refundC, docsC, perfC]) {
    const qq = q(s, 'q-acc-' + c.criterionId)
    assert.deepEqual(qq.ref, { questionId: 'q-acc-' + c.criterionId, version: 1 })
    assert.equal(qq.goalId, G)
    assert.equal(qq.lifecycle, 'active')
    assert.equal(qq.goalRevision, 1)
    assert.deepEqual(qq.origin, { from: 'criterion', criterionId: c.criterionId, criterionVersion: c.version })
    assert.deepEqual(qq.evidence, [])
  }
  assert.equal(status(s, ACC_REFUND), 'awaiting_snapshot')
  const gapIds = new Set(deliveryGaps(s).map((g) => g.question.questionId))
  assert.ok(gapIds.has(ACC_REFUND))
  assert.ok(gapIds.has(ACC_DOCS))
  assert.ok(!gapIds.has(ACC_PERF), '可选准则不产生交付缺口')
})

test('P2 只有验收问题未回答时 startCheck 返回 clear 并带审计 guard', () => {
  const s = base()
  const i = intent(s, { root: ref(s, ACC_REFUND) })
  assert.deepEqual(startCheck(s, i), {
    r: 'clear', guard: { goalRevision: 1, authorityVersion: 1, observation: 0, rulesVersion: 0 },
  })
})

test('P2 各协作模式与直接动作均可 clear；分支基线不与最终候选比较，模式不进入状态', () => {
  const s = withSnapshot(base(), 'snap-1')
  const before = structuredClone(s)
  const modes: readonly (CollaborationMode | undefined)[] = [undefined, 'exploration', 'co_design', 'adversarial_review', 'synthesis']
  for (const mode of modes) {
    const root = ref(s, ACC_REFUND)
    const i = intent(s, mode === undefined ? { root } : { root, mode })
    // binding.sourceSnapshotId 为 base-0，与候选 snap-1 不同也不影响
    assert.equal(startCheck(s, i, binding(i)).r, 'clear', `mode=${String(mode)}`)
  }
  assert.deepEqual(s, before)
})

test('P3 规则在规则表中且选项匹配：tradeoff 关闭', () => {
  let s = base([refundC])
  s = register(s, spec('q-db', 'tradeoff', { options: ['pg', 'mysql'] }))
  assert.equal(status(s, 'q-db'), 'open')
  s = ok(fire(s, rulesBody(1, [rule('r-db', 1, ref(s, 'q-db'), 'pg')])))
  assert.equal(s.rules.version, 1)
  const input = byRule(s, ref(s, 'q-db'), 'r-db', 1, 'pg', { inputId: 'in-p3' })
  s = ok(applyInput(s, input))
  assert.equal(status(s, 'q-db'), 'closed')
  assert.deepEqual(q(s, 'q-db').finding?.value, { optionId: 'pg', via: { ruleId: 'r-db', ruleVersion: 1 } })
  assert.ok(s.seen.some((x) => x.inputId === 'in-p3' && x.digest === 'dg-in-p3'))
})

test('P4 X 依赖的定向授权被拒绝：X 阻塞为 refused/targeted/不可推进，Y 照常 clear', () => {
  let s = base([refundC])
  s = register(s, spec('q-auth-x', 'authorization', { permission: 'db:prod', impact: 'start', scope: { intents: ['i-x'] } }))
  s = ok(fire(s, authorityBody(2, [perm('db:prod', 'denied', 2)])))
  assert.equal(status(s, 'q-auth-x'), 'refused')
  const root = ref(s, ACC_REFUND)
  const blockers = blockersOf(startCheck(s, intent(s, { intentId: 'i-x', root, requires: [ref(s, 'q-auth-x')] })))
  assert.ok(blockers.length > 0)
  assert.ok(blockers.every((b) => b.question.questionId === 'q-auth-x'))
  assert.deepEqual(blockers[0], { question: ref(s, 'q-auth-x'), status: 'refused', targeted: true, actionable: false })
  assert.equal(startCheck(s, intent(s, { intentId: 'i-y', root })).r, 'clear')
})

test('P5 fail 之后出现新候选，升版后收集齐两项 pass 即为 pass', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-1-rows', 'row_count', 'fail')])))
  assert.equal(status(s, ACC_REFUND), 'fail')
  assert.equal(q(s, ACC_REFUND).ref.version, 2, '首次观察 null→snap-1 已升版到 2')
  const next = applied(fire(s, snapshotBody(s, 'snap-2')))
  assert.ok(hasRef(next.bumped, ACC_REFUND, 3))
  s = next.state
  assert.equal(q(s, ACC_REFUND).ref.version, 3)
  assert.deepEqual(q(s, ACC_REFUND).evidence, [])
  assert.equal(status(s, ACC_REFUND), 'open')
  s = passRefund(s)
  assert.equal(status(s, ACC_REFUND), 'pass')
})

test('P6 四节点菱形：X 升版后 Y、Z、W 各升版一次，W 依赖指向最终版本，无关问题不变', () => {
  let s = base([refundC])
  s = register(s, spec('q-x', 'fact', { expectedChecks: ['x1'] }))
  s = register(s, spec('q-y', 'fact', { expectedChecks: ['y1'], dependsOn: ['q-x'] }))
  s = register(s, spec('q-z', 'fact', { expectedChecks: ['z1'], dependsOn: ['q-x'] }))
  s = register(s, spec('q-w', 'fact', { expectedChecks: ['w1'], dependsOn: ['q-y', 'q-z'] }))
  s = register(s, spec('q-u', 'fact', { expectedChecks: ['u1'] }))
  const unrelated = q(s, 'q-u')
  const r = applied(fire(s, registerBody(spec('q-x', 'fact', { expectedChecks: ['x1', 'x2'] }), 1)))
  const s2 = r.state
  assert.equal(q(s2, 'q-x').ref.version, 2)
  for (const id of ['q-y', 'q-z', 'q-w']) {
    assert.equal(countId(r.bumped, id), 1, `${id} 恰好升版一次`)
    assert.equal(q(s2, id).ref.version, 2)
    assert.ok(hasRef(r.bumped, id, 2))
  }
  assert.equal(countId(r.bumped, 'q-u'), 0)
  const wDeps = [...q(s2, 'q-w').deps].sort((a, b) => a.questionId.localeCompare(b.questionId))
  assert.deepEqual(wDeps, [ref(s2, 'q-y'), ref(s2, 'q-z')])
  assert.deepEqual(q(s2, 'q-y').deps, [ref(s2, 'q-x')])
  assert.deepEqual(q(s2, 'q-u'), unrelated)
})

test('P7 已接受输入在修订后被精确重放：返回 duplicate 与已存结果，状态不变', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  const input = probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-rows', 'row_count', 'pass')], { inputId: 'in-p7' })
  const first = applied(applyInput(s, input))
  s = first.state
  assert.ok(s.seen.some((x) => x.inputId === 'in-p7' && x.digest === 'dg-in-p7'))
  s = ok(fire(s, reviseBody(s, [refundC], 'stmt-2')))
  const before = structuredClone(s)
  assert.deepEqual(applyInput(s, input), {
    r: 'duplicate', stored: { inputId: 'in-p7', digest: 'dg-in-p7', bumped: first.bumped },
  })
  assert.deepEqual(s, before)
})

test('P8 只改陈述：验收升版为 open，旧 pass 不放行；usesStatement 问题升版，无关 fact 保留', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = register(s, spec('q-unrel', 'fact', { expectedChecks: ['u1'] }))
  s = register(s, spec('q-stmt', 'fact', { expectedChecks: ['s1'], usesStatement: true }))
  s = proveFact(s, 'q-unrel', ['u1'])
  s = proveFact(s, 'q-stmt', ['s1'])
  s = passRefund(s)
  assert.equal(status(s, ACC_REFUND), 'pass')
  const unrel = q(s, 'q-unrel')
  const r = applied(fire(s, reviseBody(s, [refundC], 'stmt-2')))
  const s2 = r.state
  assert.equal(s2.goal.goalRevision, 2)
  assert.equal(s2.statementDigest, 'stmt-2')
  assert.equal(s2.statementRevision, 2)
  const acc = q(s2, ACC_REFUND)
  assert.equal(q(s, ACC_REFUND).ref.version, 2, '首次观察后为 2')
  assert.equal(acc.ref.version, 3)
  assert.equal(acc.goalRevision, 2)
  assert.deepEqual(acc.evidence, [])
  assert.equal(status(s2, ACC_REFUND), 'open')
  assert.ok(hasRef(r.bumped, ACC_REFUND, 3))
  assert.ok(hasRef(r.bumped, 'q-stmt', 2))
  assert.equal(countId(r.bumped, 'q-unrel'), 0)
  assert.equal(q(s2, 'q-stmt').finding, undefined)
  assert.deepEqual(q(s2, 'q-unrel'), unrel)
  assert.equal(status(s2, 'q-unrel'), 'closed')
  assert.equal(status(passRefund(s2), ACC_REFUND), 'pass')
})

test('P9 注册 fact、tradeoff、authorization：依赖解析为当前版本，open 时保留', () => {
  let s = base([refundC])
  s = register(s, spec('q-f', 'fact', { expectedChecks: ['f1'] }))
  s = register(s, spec('q-f', 'fact', { expectedChecks: ['f1', 'f2'] }), 1)
  assert.equal(q(s, 'q-f').ref.version, 2)
  const tSpec = spec('q-t', 'tradeoff', { options: ['a', 'b'], dependsOn: ['q-f'] })
  const aSpec = spec('q-a', 'authorization', { permission: 'deploy', dependsOn: ['q-f'] })
  s = register(s, tSpec)
  s = register(s, aSpec)
  for (const [id, sp] of [['q-t', tSpec], ['q-a', aSpec]] as const) {
    const qq = q(s, id)
    assert.deepEqual(qq.ref, { questionId: id, version: 1 })
    assert.equal(qq.lifecycle, 'active')
    assert.deepEqual(qq.deps, [{ questionId: 'q-f', version: 2 }])
    assert.deepEqual(qq.origin, { from: 'registered', spec: sp, by: USER })
  }
  assert.equal(status(s, 'q-f'), 'open')
  assert.notEqual(status(s, 'q-t'), 'closed')
  // 规格完全相同且 active：不产生变化，依赖与证明要求保留
  const same = applied(fire(s, registerBody(tSpec, 1)))
  assert.deepEqual(same.bumped, [])
  assert.deepEqual(q(same.state, 'q-t'), q(s, 'q-t'))
})

test('P10 hold 期间授予先为 held，解除 hold 后直接 granted', () => {
  let s = base([refundC])
  s = register(s, spec('q-a', 'authorization', { permission: 'deploy', impact: 'start' }))
  s = ok(fire(s, authorityBody(2, [perm('deploy', 'granted', 2)], ['deploy'])))
  assert.equal(status(s, 'q-a'), 'held')
  const held = blockersOf(startCheck(s, intent(s, { root: ref(s, ACC_REFUND) })))
  assert.deepEqual(held.find((b) => b.question.questionId === 'q-a'),
    { question: ref(s, 'q-a'), status: 'held', targeted: false, actionable: false })
  s = ok(fire(s, authorityBody(3, [perm('deploy', 'granted', 2)])))
  assert.equal(status(s, 'q-a'), 'granted')
  assert.equal(q(s, 'q-a').ref.version, 1)
  assert.equal(startCheck(s, intent(s, { root: ref(s, ACC_REFUND) })).r, 'clear')
})

test('P11 产生冲突证据的适配器撤回那次执行：conflict 解除，按剩余证据派生', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = passRefund(s)
  s = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-b-rows', 'row_count', 'fail', PROBE_B)], { adapter: PROBE_B })))
  assert.equal(status(s, ACC_REFUND), 'conflict')
  s = ok(fire(s, retractBody(ref(s, ACC_REFUND), 'ev-b-rows', PROBE_B)))
  assert.ok(!q(s, ACC_REFUND).evidence.some((e) => e.ref === 'ev-b-rows'))
  assert.equal(status(s, ACC_REFUND), 'pass')
})

test('P12 被撤回的父问题恢复：子问题依赖刷新并升版，可以回答', () => {
  let s = base([refundC])
  const pSpec = spec('q-p', 'fact', { expectedChecks: ['p1'] })
  s = register(s, pSpec)
  s = register(s, spec('q-c', 'fact', { expectedChecks: ['c1'], dependsOn: ['q-p'] }))
  const oldParent = ref(s, 'q-p')
  const oldChild = ref(s, 'q-c')
  const w = applied(fire(s, withdrawBody(oldParent)))
  s = w.state
  assert.equal(q(s, 'q-p').lifecycle, 'withdrawn')
  assert.equal(questionStatus(s, oldParent), 'withdrawn')
  assert.equal(q(s, 'q-c').ref.version, 2)
  assert.ok(hasRef(w.bumped, 'q-c', 2))
  assert.equal(status(s, 'q-c'), 'waiting_dependency')
  assert.equal(questionStatus(s, oldChild), 'withdrawn', '旧版本引用派生为 withdrawn')
  const back = applied(fire(s, registerBody(pSpec, q(s, 'q-p').ref.version)))
  s = back.state
  assert.equal(q(s, 'q-p').lifecycle, 'active')
  assert.ok(q(s, 'q-p').ref.version > oldParent.version)
  assert.equal(q(s, 'q-c').ref.version, 3)
  assert.deepEqual(q(s, 'q-c').deps, [ref(s, 'q-p')])
  s = proveFact(s, 'q-p', ['p1'])
  s = proveFact(s, 'q-c', ['c1'])
  assert.equal(status(s, 'q-c'), 'closed')
})

// ================= 负向用例 =================

test('N1 跨目标输入或事件为 cross_goal，旧版本输入为 stale_version', () => {
  const s = withSnapshot(base([refundC]), 'snap-1')
  const target = ref(s, ACC_REFUND)
  const rows = (st: GoalState): readonly Evidence[] => [evid(st, nextId('evd'), 'row_count', 'pass')]
  rejected(applyInput(s, probe(s, target, rows(s), { goalId: 'g-other' })), 'cross_goal')
  rejected(fire(s, snapshotBody(s, 'snap-2'), { goalId: 'g-other' }), 'cross_goal')
  rejected(applyInput(s, probe(s, target, rows(s), { goalRevision: 0 })), 'stale_version')
  assert.equal(target.version, 2, '首次观察 null→snap-1 已升版到 2')
  rejected(applyInput(s, probe(s, { questionId: ACC_REFUND, version: 1 }, rows(s))), 'stale_version')
  rejected(applyInput(s, probe(s, { questionId: ACC_REFUND, version: 3 }, rows(s))), 'stale_version')
  const s2 = withSnapshot(s, 'snap-2')
  rejected(applyInput(s2, probe(s2, target, rows(s2))), 'stale_version')
})

test('N2 只有 row_count：状态 open，产生 amount_reconcile 缺口', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-rows', 'row_count', 'pass')])))
  assert.equal(status(s, ACC_REFUND), 'open')
  const gaps = deliveryGaps(s).filter((g) => g.question.questionId === ACC_REFUND)
  assert.deepEqual(gaps.map((g) => g.missing), ['amount_reconcile'])
  assert.deepEqual(gaps[0]?.question, ref(s, ACC_REFUND))
  assert.ok((gaps[0]?.nextCheck.length ?? 0) > 0)
})

test('I09 已 pass 后单次验收输入同时带合格 pass 与 fail：两种顺序都立即 conflict', () => {
  for (const order of [['pass', 'fail'], ['fail', 'pass']] as const) {
    let s = withSnapshot(base([refundC]), 'snap-1')
    s = passRefund(s)
    assert.equal(status(s, ACC_REFUND), 'pass')
    const version = q(s, ACC_REFUND).ref.version
    const mixed = order.map((r) => evid(s, nextId('evd'), 'row_count', r))
    s = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), mixed)))
    assert.equal(status(s, ACC_REFUND), 'conflict', `顺序 ${order.join('/')}`)
    assert.equal(q(s, ACC_REFUND).ref.version, version)
    assert.ok(deliveryGaps(s).some((g) => g.question.questionId === ACC_REFUND))
  }
})

test('I09 混合批次与分开到达的失效一致且只发生一次；重放无效果；测量不符仍拒绝；事实问题混合仍拒绝', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = passRefund(s)
  s = register(s, spec('q-dep', 'fact', { expectedChecks: ['d1'], dependsOn: [ACC_REFUND] }))
  s = proveFact(s, 'q-dep', ['d1'])
  assert.equal(status(s, 'q-dep'), 'closed')
  const childV = q(s, 'q-dep').ref.version
  // 分开到达：先 pass 再 fail
  const sp = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, nextId('evd'), 'row_count', 'pass')])))
  const sep = applied(applyInput(sp, probe(sp, ref(sp, ACC_REFUND), [evid(sp, nextId('evd'), 'row_count', 'fail')])))
  assert.equal(status(sep.state, ACC_REFUND), 'conflict')
  // 同批到达
  const inp = probe(s, ref(s, ACC_REFUND), [evid(s, nextId('evd'), 'row_count', 'pass'), evid(s, nextId('evd'), 'row_count', 'fail')])
  const mix = applied(applyInput(s, inp))
  assert.equal(status(mix.state, ACC_REFUND), 'conflict')
  const ids = (b: readonly QuestionRef[]): string[] => b.map((x) => `${x.questionId}@${x.version}`).sort()
  assert.deepEqual(ids(mix.bumped), [`q-dep@${childV + 1}`])
  assert.deepEqual(ids(sep.bumped), [`q-dep@${childV + 1}`])
  assert.equal(q(mix.state, 'q-dep').finding, undefined)
  assert.equal(q(sep.state, 'q-dep').finding, undefined)
  // 重复重放：不得再追加证据或再次失效
  const again = applyInput(mix.state, inp)
  assert.deepEqual(again, { r: 'duplicate', stored: { inputId: inp.inputId, digest: inp.digest, bumped: mix.bumped } })
  // 测量摘要不符：整批拒绝
  const bad = [evid(s, nextId('evd'), 'row_count', 'pass'), { ...evid(s, nextId('evd'), 'row_count', 'fail'), measurementDigest: 'meas-x' }]
  rejected(applyInput(s, probe(s, ref(s, ACC_REFUND), bad)), 'snapshot_mismatch')
  assert.equal(status(s, ACC_REFUND), 'pass')
  // 事实问题的混合证据仍按 §5/N28 拒绝
  const sf = register(s, spec('q-mix', 'fact', { expectedChecks: ['f1'] }))
  const fx = [evid(sf, nextId('evd'), 'f1', 'pass'), evid(sf, nextId('evd'), 'f1', 'fail')]
  rejected(applyInput(sf, probe(sf, ref(sf, 'q-mix'), fx)), 'unresolved_conflict')
})

test('I08 身份前缀：未知 u-bot 与空 user: 不能撤回 delivery 阻塞，已鉴权 USER 可以', () => {
  let s = base([refundC])
  s = register(s, spec('q-id', 'fact', { expectedChecks: ['d1'], impact: 'delivery' }), null, PLANNER)
  rejected(fire(s, withdrawBody(ref(s, 'q-id'), 'u-bot')), 'not_authorized')
  rejected(fire(s, withdrawBody(ref(s, 'q-id'), 'user:')), 'not_authorized')
  assert.equal(q(s, 'q-id').lifecycle, 'active')
  s = ok(fire(s, withdrawBody(ref(s, 'q-id'), USER)))
  assert.notEqual(q(s, 'q-id').lifecycle, 'active')
})

test('N3 已 pass 后同一快照出现矛盾的合格证据：立即 conflict，不需要 reopen', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = passRefund(s)
  const version = q(s, ACC_REFUND).ref.version
  s = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-b', 'amount_reconcile', 'fail', PROBE_B)], { adapter: PROBE_B })))
  assert.equal(status(s, ACC_REFUND), 'conflict')
  assert.equal(q(s, ACC_REFUND).ref.version, version)
  assert.ok(deliveryGaps(s).some((g) => g.question.questionId === ACC_REFUND))
})

test('N4 没有证据的假设不能关闭：kind_proof_mismatch', () => {
  let s = base([refundC])
  s = register(s, spec('q-h', 'hypothesis', { expectedChecks: ['h1'] }))
  rejected(applyInput(s, probe(s, ref(s, 'q-h'), [], { finding: { result: 'supported' } })), 'kind_proof_mismatch')
  rejected(applyInput(s, probe(s, ref(s, 'q-h'), [], { finding: { result: 'refuted' } })), 'kind_proof_mismatch')
  assert.equal(status(s, 'q-h'), 'open')
})

test('N5 规则选项不符、不在表中、版本不符或绑定旧问题版本均被拒绝', () => {
  let s = base([refundC])
  s = register(s, spec('q-db', 'tradeoff', { options: ['pg', 'mysql'] }))
  s = ok(fire(s, rulesBody(1, [rule('r-db', 1, ref(s, 'q-db'), 'pg')])))
  const target = ref(s, 'q-db')
  rejected(applyInput(s, byRule(s, target, 'r-db', 1, 'mysql')), 'option_not_bound')
  rejected(applyInput(s, byRule(s, target, 'r-none', 1, 'pg')), 'rule_not_applicable')
  rejected(applyInput(s, byRule(s, target, 'r-db', 2, 'pg')), 'rule_not_applicable')
  s = register(s, spec('q-db', 'tradeoff', { options: ['pg', 'mysql', 'sqlite'] }), 1)
  assert.equal(q(s, 'q-db').ref.version, 2)
  // 设计对“规则绑定旧问题版本”同时列出两个原因，任一即可
  const old = applyInput(s, byRule(s, ref(s, 'q-db'), 'r-db', 1, 'pg'))
  assert.ok(old.r === 'rejected' && (old.reason === 'rule_not_applicable' || old.reason === 'option_not_bound'))
  assert.equal(status(s, 'q-db'), 'open')
})

test('N6 hold 期间撤销：事件被接受，立即 revoked，随后用户输入被拒绝', () => {
  let s = base([refundC])
  s = register(s, spec('q-a', 'authorization', { permission: 'deploy' }))
  s = register(s, spec('q-t', 'tradeoff', { options: ['blue', 'green'], permission: 'deploy' }))
  s = ok(fire(s, authorityBody(2, [perm('deploy', 'granted', 2)], ['deploy'])))
  assert.equal(status(s, 'q-a'), 'held')
  rejected(applyInput(s, choose(s, ref(s, 'q-t'), 'blue')), 'authority_held_or_revoked')
  s = ok(fire(s, authorityBody(3, [perm('deploy', 'revoked', 3)], ['deploy'])))
  assert.equal(status(s, 'q-a'), 'revoked')
  rejected(applyInput(s, choose(s, ref(s, 'q-t'), 'blue')), 'authority_held_or_revoked')
})

test('N7 没有候选时提交验收证据为 snapshot_absent；快照不符为 snapshot_mismatch', () => {
  const s = base([refundC])
  const foreign: Evidence = { ref: 'ev-x', check: 'row_count', result: 'pass', snapshotId: 'snap-x', measurementDigest: 'meas-1', adapter: PROBE }
  rejected(applyInput(s, probe(s, ref(s, ACC_REFUND), [foreign])), 'snapshot_absent')
  const withCandidate = withSnapshot(s, 'snap-1')
  rejected(applyInput(withCandidate, probe(withCandidate, ref(withCandidate, ACC_REFUND), [foreign])), 'snapshot_mismatch')
  const cleared = withSnapshot(withCandidate, null, '')
  assert.equal(status(cleared, ACC_REFUND), 'awaiting_snapshot')
  rejected(applyInput(cleared, probe(cleared, ref(cleared, ACC_REFUND), [evid(cleared, 'ev-n', 'row_count', 'pass')])), 'snapshot_absent')
})

test('N8 迟到的旧 observation 快照事件为 stale_event，当前快照不变', () => {
  const s = withSnapshot(withSnapshot(base([refundC]), 'snap-1'), 'snap-2')
  const before = structuredClone(s)
  rejected(fire(s, snapshotBody(s, 'snap-old', 'meas-1', 1)), 'stale_event')
  rejected(fire(s, snapshotBody(s, 'snap-3', 'meas-1', s.candidate.observation)), 'stale_event')
  assert.equal(s.candidate.snapshotId, 'snap-2')
  assert.deepEqual(s, before)
})

test('N9 删除准则后再加回：版本号不复用，旧证据不沿用', () => {
  let s = withSnapshot(base([refundC, docsC]), 'snap-1')
  s = passRefund(s)
  const oldRef = ref(s, ACC_REFUND)
  s = ok(fire(s, reviseBody(s, [docsC])))
  assert.equal(q(s, ACC_REFUND).lifecycle, 'withdrawn')
  assert.equal(questionStatus(s, oldRef), 'withdrawn')
  const withdrawnVersion = q(s, ACC_REFUND).ref.version
  // 重新加入时版本必须高于高水位
  assert.equal(fire(s, reviseBody(s, [docsC, refundC])).r, 'rejected')
  s = ok(fire(s, reviseBody(s, [docsC, { ...refundC, version: 2 }])))
  const back = q(s, ACC_REFUND)
  assert.equal(back.lifecycle, 'active')
  assert.ok(back.ref.version > withdrawnVersion)
  assert.deepEqual(back.origin, { from: 'criterion', criterionId: 'refund', criterionVersion: 2 })
  assert.deepEqual(back.evidence, [])
  assert.equal(status(s, ACC_REFUND), 'open')
  assert.equal(questionStatus(s, oldRef), 'withdrawn')
})

test('N10 测量摘要相同而快照 id 不同：验收问题升版；仅测量变化同样升版', () => {
  let s = withSnapshot(base([refundC]), 'snap-1', 'meas-1')
  s = passRefund(s)
  const r = applied(fire(s, snapshotBody(s, 'snap-2', 'meas-1')))
  assert.ok(hasRef(r.bumped, ACC_REFUND, 3))
  assert.deepEqual(q(r.state, ACC_REFUND).evidence, [])
  assert.equal(status(r.state, ACC_REFUND), 'open')
  const m = applied(fire(r.state, snapshotBody(r.state, 'snap-2', 'meas-2')))
  assert.ok(hasRef(m.bumped, ACC_REFUND, 4))
})

test('N11 注册时依赖缺失或成环：missing_dependency / cyclic_dependency', () => {
  let s = base([refundC])
  rejected(fire(s, registerBody(spec('q-a', 'fact', { expectedChecks: ['a1'], dependsOn: ['q-missing'] }))), 'missing_dependency')
  s = register(s, spec('q-a', 'fact', { expectedChecks: ['a1'] }))
  s = register(s, spec('q-b', 'fact', { expectedChecks: ['b1'], dependsOn: ['q-a'] }))
  rejected(fire(s, registerBody(spec('q-a', 'fact', { expectedChecks: ['a1'], dependsOn: ['q-b'] }), 1)), 'cyclic_dependency')
  rejected(fire(s, registerBody(spec('q-a', 'fact', { expectedChecks: ['a1'], dependsOn: ['q-a'] }), 1)), 'cyclic_dependency')
  s = register(s, spec('q-c', 'fact', { expectedChecks: ['c1'] }))
  s = ok(fire(s, withdrawBody(ref(s, 'q-c'))))
  rejected(fire(s, registerBody(spec('q-d', 'fact', { expectedChecks: ['d1'], dependsOn: ['q-c'] }))), 'missing_dependency')
})

test('N12 同一 inputId 摘要不同：conflicting_duplicate；输入与事件共用去重表', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  const target = ref(s, ACC_REFUND)
  s = ok(applyInput(s, probe(s, target, [evid(s, 'ev-a', 'row_count', 'pass')], { inputId: 'in-dup', digest: 'dg-1' })))
  rejected(applyInput(s, probe(s, target, [evid(s, 'ev-b', 'amount_reconcile', 'pass')], { inputId: 'in-dup', digest: 'dg-2' })), 'conflicting_duplicate')
  s = ok(fire(s, snapshotBody(s, 'snap-2'), { eventId: 'ev-dup', digest: 'e-1' }))
  rejected(fire(s, snapshotBody(s, 'snap-3'), { eventId: 'ev-dup', digest: 'e-2' }), 'conflicting_duplicate')
  rejected(fire(s, snapshotBody(s, 'snap-4'), { eventId: 'in-dup', digest: 'zz' }), 'conflicting_duplicate')
})

test('N13 意图的版本、分支、快照或相关权限已过期：stale_intent 且给出全部原因', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = register(s, spec('q-a', 'authorization', { permission: 'deploy', impact: 'start', scope: { intents: ['i-1'] } }))
  s = ok(fire(s, authorityBody(2, [perm('deploy', 'granted', 2)])))
  const root = ref(s, ACC_REFUND)
  const qa = ref(s, 'q-a')
  const common = { intentId: 'i-1', root, requires: [qa], statementRevision: s.statementRevision, sourceSnapshotId: 'snap-1' }
  const fresh = intent(s, common)
  assert.equal(startCheck(s, fresh, binding(fresh)).r, 'clear')
  const cases: readonly { readonly i: WorkIntent; readonly b?: BranchBinding; readonly want: readonly StaleReason[] }[] = [
    { i: intent(s, { ...common, authorityVersion: 1 }), want: ['authority_version'] },
    { i: intent(s, { ...common, sourceSnapshotId: 'snap-0' }), want: ['source_snapshot'] },
    { i: intent(s, { ...common, statementRevision: 0 }), want: ['statement_revision'] },
    { i: fresh, b: binding(fresh, { intentId: 'i-other' }), want: ['branch_mismatch'] },
    { i: fresh, b: binding(fresh, { goalId: 'g-other' }), want: ['cross_goal'] },
    { i: intent(s, { ...common, goalId: 'g-other' }), want: ['cross_goal'] },
  ]
  for (const c of cases) assert.deepEqual(staleReasons(startCheck(s, c.i, c.b)), c.want)
  // 修订后：一个意图同时触发全部七类原因
  const s2 = ok(fire(s, reviseBody(s, [refundC], 'stmt-2')))
  const old = intent(s, { ...common, authorityVersion: 1, sourceSnapshotId: 'snap-0' })
  const all: readonly StaleReason[] = ['authority_version', 'branch_mismatch', 'cross_goal', 'goal_revision', 'question_version', 'source_snapshot', 'statement_revision']
  assert.deepEqual(staleReasons(startCheck(s2, old, binding(old, { goalId: 'g-other', intentId: 'i-other' }))), all)
})

test('N14 主观准则由非指定用户确认：not_designated', () => {
  const s = withSnapshot(base([docsC]), 'snap-1')
  rejected(applyInput(s, confirm(s, ref(s, ACC_DOCS), true, { userId: OTHER_USER })), 'not_designated')
  assert.equal(status(s, ACC_DOCS), 'open')
})

test('N15 向授权问题提交输入或 reopen 授权问题：kind_proof_mismatch', () => {
  let s = base([refundC])
  s = register(s, spec('q-a', 'authorization', { permission: 'deploy' }))
  // 先授予，确保第 5 步通过，拒绝来自第 6 步的种类检查
  s = ok(fire(s, authorityBody(2, [perm('deploy', 'granted', 2)])))
  rejected(applyInput(s, choose(s, ref(s, 'q-a'), 'yes')), 'kind_proof_mismatch')
  rejected(applyInput(s, confirm(s, ref(s, 'q-a'), true)), 'kind_proof_mismatch')
  rejected(applyInput(s, probe(s, ref(s, 'q-a'), [], { finding: { holds: true } })), 'kind_proof_mismatch')
  rejected(fire(s, reopenBody(ref(s, 'q-a'))), 'kind_proof_mismatch')
  assert.equal(status(s, 'q-a'), 'granted')
})

test('N16 fail 之后在同一版本追加 pass：conflict 而不是 pass；重复证据 ref 被拒绝', () => {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = ok(applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-fail', 'row_count', 'fail')])))
  assert.equal(status(s, ACC_REFUND), 'fail')
  s = passRefund(s)
  assert.equal(status(s, ACC_REFUND), 'conflict')
  const dup = applyInput(s, probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-fail', 'row_count', 'fail')]))
  assert.equal(dup.r, 'rejected')
})

test('N17 准则版本不变而内容改变：整个 goal_revised 为 stale_event', () => {
  const s = base([refundC, docsC])
  const before = structuredClone(s)
  rejected(fire(s, reviseBody(s, [{ ...refundC, requiredChecks: ['row_count'] }, docsC], 'stmt-2')), 'stale_event')
  assert.deepEqual(s, before)
})

test('N18 ModelClaim 传给 applyInput 是编译期类型错误（见 typeProbes）', () => {
  const claim: ModelClaim = { inputId: 'm-1', target: { questionId: ACC_REFUND, version: 1 }, text: '已通过', cites: ['ev-17-rows'] }
  assert.equal(typeof typeProbes, 'function')
  assert.equal(claim.text, '已通过')
})

test('N19 重复 criterionId、客观准则 checks 为空、版本降低：invalid_criteria', () => {
  const auth: Authority = { version: 1, holds: [], perms: [] }
  const bad: readonly (readonly Criterion[])[] = [
    [refundC, { ...docsC, criterionId: 'refund' }],
    [{ ...refundC, requiredChecks: [] }],
    [{ ...refundC, version: 0 }],
    [{ ...refundC, requiredChecks: ['row_count', 'row_count'] }],
  ]
  for (const c of bad) {
    assert.deepEqual(createGoal({ goalId: G, goalRevision: 1 }, 'stmt-1', c, auth), { r: 'rejected', reason: 'invalid_criteria' })
  }
  const v2 = { ...refundC, version: 2 }
  const s = base([v2])
  rejected(fire(s, reviseBody(s, [refundC])), 'invalid_criteria')
  rejected(fire(s, reviseBody(s, [v2, v2])), 'invalid_criteria')
})

test('N20 注册与验收同 id 的问题为 id_collision；规划适配器撤回 delivery 阻塞为 not_authorized', () => {
  let s = base([refundC, docsC])
  rejected(fire(s, registerBody(spec(ACC_REFUND, 'fact', { expectedChecks: ['x'] }))), 'id_collision')
  s = register(s, spec('q-d', 'fact', { expectedChecks: ['d1'], impact: 'delivery' }), null, PLANNER)
  rejected(fire(s, withdrawBody(ref(s, 'q-d'), PLANNER)), 'not_authorized')
  // 重新注册不得降低已有 delivery 阻塞
  rejected(fire(s, registerBody(spec('q-d', 'fact', { expectedChecks: ['d1'], impact: 'none' }), 1)), 'id_collision')
  assert.equal(q(s, 'q-d').lifecycle, 'active')
  // 已撤回的验收问题 id 同样不可注册
  const s2 = ok(fire(s, reviseBody(s, [docsC])))
  rejected(fire(s2, registerBody(spec(ACC_REFUND, 'fact', { expectedChecks: ['x'] }))), 'id_collision')
})

test('N21 clear 之后注册新的全局 start 阻塞：重新 startCheck 返回 blocked', () => {
  const s = base([refundC])
  const i = intent(s, { root: ref(s, ACC_REFUND) })
  assert.equal(startCheck(s, i).r, 'clear')
  const s2 = register(s, spec('q-g', 'fact', { expectedChecks: ['g1'], impact: 'start' }))
  const b = blockersOf(startCheck(s2, i))
  assert.deepEqual(b.find((x) => x.question.questionId === 'q-g'),
    { question: ref(s2, 'q-g'), status: 'open', targeted: false, actionable: true })
})

test('N22 模型 actor 给自己授予权限、root 带未授予权限：均阻塞，不得派发', () => {
  let s = base([refundC])
  s = register(s, spec('q-a', 'authorization', { permission: 'deploy', impact: 'start', scope: { intents: ['i-m'] } }))
  s = ok(fire(s, authorityBody(2, [perm('deploy', 'granted', 2, MODEL)])))
  const self = intent(s, { intentId: 'i-m', actor: MODEL, root: ref(s, ACC_REFUND), requires: [ref(s, 'q-a')] })
  const b = blockersOf(startCheck(s, self))
  const qa = b.find((x) => x.question.questionId === 'q-a')
  assert.equal(qa?.targeted, true)
  assert.equal(qa?.status, 'open')
  s = register(s, spec('q-r', 'authorization', { permission: 'prod' }))
  const rootI = intent(s, { intentId: 'i-r', root: ref(s, 'q-r') })
  const rb = blockersOf(startCheck(s, rootI))
  assert.ok(rb.some((x) => x.question.questionId === 'q-r' && x.targeted))
})

test('N23 已关闭的 tradeoff 或主观确认被另一个非重放输入覆盖：already_closed', () => {
  let s = base([refundC])
  s = register(s, spec('q-db', 'tradeoff', { options: ['pg', 'mysql'] }))
  s = ok(applyInput(s, choose(s, ref(s, 'q-db'), 'pg')))
  assert.equal(status(s, 'q-db'), 'closed')
  rejected(applyInput(s, choose(s, ref(s, 'q-db'), 'mysql')), 'already_closed')
  rejected(applyInput(s, choose(s, ref(s, 'q-db'), 'pg')), 'already_closed')
  assert.equal(status(s, 'q-db'), 'closed')
  let d = withSnapshot(base([docsC]), 'snap-1')
  d = ok(applyInput(d, confirm(d, ref(d, ACC_DOCS), true)))
  assert.equal(status(d, ACC_DOCS), 'pass')
  rejected(applyInput(d, confirm(d, ref(d, ACC_DOCS), false)), 'already_closed')
  assert.equal(status(d, ACC_DOCS), 'pass')
})

test('N24 父问题证据撤回后再次 pass：子问题已升版，旧答案不复活', () => {
  let s = base([refundC])
  s = register(s, spec('q-p', 'fact', { expectedChecks: ['p1'] }))
  s = register(s, spec('q-c', 'fact', { expectedChecks: ['c1'], dependsOn: ['q-p'] }))
  s = ok(applyInput(s, probe(s, ref(s, 'q-p'), [evid(s, 'ev-p1', 'p1', 'pass')], { finding: { holds: true } })))
  s = proveFact(s, 'q-c', ['c1'])
  assert.equal(status(s, 'q-c'), 'closed')
  const r = applied(fire(s, retractBody(ref(s, 'q-p'), 'ev-p1')))
  s = r.state
  assert.equal(status(s, 'q-p'), 'open')
  assert.equal(q(s, 'q-p').finding, undefined)
  assert.ok(hasRef(r.bumped, 'q-c', 2))
  s = proveFact(s, 'q-p', ['p1'])
  assert.equal(status(s, 'q-p'), 'closed')
  assert.equal(q(s, 'q-c').ref.version, 2)
  assert.equal(q(s, 'q-c').finding, undefined)
  assert.notEqual(status(s, 'q-c'), 'closed')
})

test('N25 不升版的事件被精确重放：duplicate，状态不变', () => {
  let s = base([refundC])
  const e = event(s, snapshotBody(s, 'snap-1'))
  const first = applied(applyEvent(s, e))
  s = first.state
  const before = structuredClone(s)
  assert.deepEqual(applyEvent(s, e), { r: 'duplicate', stored: { inputId: e.eventId, digest: e.digest, bumped: first.bumped } })
  assert.deepEqual(s, before)
  // 同一快照、observation 变大：不升版
  const version = q(s, ACC_REFUND).ref.version
  const same = event(s, snapshotBody(s, 'snap-1', 'meas-1'))
  const r = applied(applyEvent(s, same))
  assert.deepEqual(r.bumped, [])
  assert.equal(q(r.state, ACC_REFUND).ref.version, version)
  const snap = structuredClone(r.state)
  assert.deepEqual(applyEvent(r.state, same), { r: 'duplicate', stored: { inputId: same.eventId, digest: same.digest, bumped: [] } })
  assert.deepEqual(r.state, snap)
})

test('N26 撤销后重新授予：带该权限的已回答问题升版，旧意图 stale_intent，无关项不变', () => {
  let s = base([refundC])
  s = register(s, spec('q-t', 'tradeoff', { options: ['blue', 'green'], permission: 'deploy' }))
  s = register(s, spec('q-k', 'fact', { expectedChecks: ['k1'], dependsOn: ['q-t'] }))
  s = register(s, spec('q-u', 'fact', { expectedChecks: ['u1'] }))
  s = ok(fire(s, authorityBody(2, [perm('deploy', 'granted', 2), perm('read', 'granted', 2)])))
  s = ok(applyInput(s, choose(s, ref(s, 'q-t'), 'blue')))
  s = proveFact(s, 'q-k', ['k1'])
  s = proveFact(s, 'q-u', ['u1'])
  const oldIntent = intent(s, { intentId: 'i-1', root: ref(s, ACC_REFUND), requires: [ref(s, 'q-t')] })
  assert.equal(startCheck(s, oldIntent).r, 'clear')
  // 无关权限变化：不升版，旧意图仍 clear
  const unrelated = applied(fire(s, authorityBody(3, [perm('deploy', 'granted', 2), perm('read', 'revoked', 3)])))
  assert.deepEqual(unrelated.bumped, [])
  s = unrelated.state
  assert.equal(startCheck(s, oldIntent).r, 'clear')
  const uBefore = q(s, 'q-u')
  const revoke = applied(fire(s, authorityBody(4, [perm('deploy', 'revoked', 4), perm('read', 'revoked', 3)])))
  assert.ok(hasRef(revoke.bumped, 'q-t', 2))
  assert.ok(hasRef(revoke.bumped, 'q-k', 2))
  assert.equal(countId(revoke.bumped, 'q-u'), 0)
  s = ok(fire(revoke.state, authorityBody(5, [perm('deploy', 'granted', 5), perm('read', 'revoked', 3)])))
  assert.equal(q(s, 'q-t').ref.version, 2, '重新授予不再升版')
  assert.equal(q(s, 'q-t').finding, undefined)
  assert.deepEqual(q(s, 'q-u'), uBefore)
  const reasons = staleReasons(startCheck(s, oldIntent))
  assert.ok(reasons.includes('authority_version'))
  assert.ok(reasons.includes('question_version'))
  // 其他目标不受本目标事件影响
  const other = created(createGoal({ goalId: 'g-other', goalRevision: 1 }, 'stmt-o', [refundC], { version: 1, holds: [], perms: [] }))
  rejected(applyEvent(other, event(s, authorityBody(6, []))), 'cross_goal')
})

test('N27 修订后旧意图或分支未重新绑定：stale_intent，原因含 goal_revision', () => {
  const s = base([refundC])
  const old = intent(s, { root: ref(s, ACC_REFUND), mode: 'co_design' })
  assert.equal(startCheck(s, old, binding(old)).r, 'clear')
  const s2 = ok(fire(s, reviseBody(s, [refundC], 'stmt-2')))
  assert.ok(staleReasons(startCheck(s2, old, binding(old))).includes('goal_revision'))
  assert.ok(staleReasons(startCheck(s2, old)).includes('goal_revision'))
  const fresh = intent(s2, { root: ref(s2, ACC_REFUND), mode: 'co_design' })
  assert.equal(startCheck(s2, fresh, binding(fresh)).r, 'clear')
  assert.ok(staleReasons(startCheck(s2, fresh, binding(fresh, { goalRevision: 1 }))).includes('branch_mismatch'))
})

// N28 共用夹具：usesSnapshot 的 fact 及其下游
function n28Base(): GoalState {
  let s = withSnapshot(base([refundC]), 'snap-1')
  s = register(s, spec('q-f', 'fact', { expectedChecks: ['f1'], usesSnapshot: true }))
  s = register(s, spec('q-k', 'fact', { expectedChecks: ['k1'], dependsOn: ['q-f'] }))
  return s
}

test('N28 fact 结论与自身证据不符：kind_proof_mismatch，状态不变', () => {
  const s = n28Base()
  const target = ref(s, 'q-f')
  rejected(applyInput(s, probe(s, target, [evid(s, 'ev-1', 'f1', 'fail')], { finding: { holds: true } })), 'kind_proof_mismatch')
  rejected(applyInput(s, probe(s, target, [evid(s, 'ev-2', 'f1', 'pass')], { finding: { holds: false } })), 'kind_proof_mismatch')
  assert.equal(status(s, 'q-f'), 'open')
  assert.deepEqual(q(s, 'q-f').evidence, [])
})

test('N28 同一提交内同一 check 上 pass 与 fail 并存：unresolved_conflict', () => {
  const s = n28Base()
  const evidence = [evid(s, 'ev-a', 'f1', 'pass'), evid(s, 'ev-b', 'f1', 'fail')]
  rejected(applyInput(s, probe(s, ref(s, 'q-f'), evidence, { finding: { holds: false } })), 'unresolved_conflict')
  assert.equal(status(s, 'q-f'), 'open')
})

test('N28 已关闭 fact 收到合格相反证据：applied 并派生 conflict，下游失效，重放为 duplicate', () => {
  let s = n28Base()
  s = proveFact(s, 'q-f', ['f1'])
  s = proveFact(s, 'q-k', ['k1'])
  const version = q(s, 'q-f').ref.version
  // §9.7：快照不符的相反证据被拒绝
  const stale: Evidence = { ref: 'ev-stale', check: 'f1', result: 'fail', snapshotId: 'snap-0', measurementDigest: 'meas-1', adapter: PROBE_B }
  rejected(applyInput(s, probe(s, ref(s, 'q-f'), [stale], { adapter: PROBE_B, finding: { holds: false } })), 'snapshot_mismatch')
  const contra = probe(s, ref(s, 'q-f'), [evid(s, 'ev-contra', 'f1', 'fail', PROBE_B)], {
    adapter: PROBE_B, finding: { holds: false }, inputId: 'in-contra',
  })
  const r = applied(applyInput(s, contra))
  const s2 = r.state
  assert.equal(status(s2, 'q-f'), 'conflict')
  assert.equal(q(s2, 'q-f').ref.version, version)
  assert.ok(q(s2, 'q-f').evidence.some((e) => e.ref === 'ev-contra'))
  assert.deepEqual(q(s2, 'q-f').finding?.value, { holds: true }, '相反观察不覆盖已有 finding')
  assert.ok(hasRef(r.bumped, 'q-k', 2))
  assert.ok(s2.seen.some((x) => x.inputId === 'in-contra' && x.digest === 'dg-in-contra'))
  const before = structuredClone(s2)
  assert.deepEqual(applyInput(s2, contra), { r: 'duplicate', stored: { inputId: 'in-contra', digest: 'dg-in-contra', bumped: r.bumped } })
  assert.deepEqual(s2, before)
  assert.equal(q(s2, 'q-k').ref.version, 2)
})

test('N28 已关闭 fact 只收到覆盖结论的请求、没有合格证据：already_closed，不写入', () => {
  let s = n28Base()
  s = proveFact(s, 'q-f', ['f1'])
  const before = structuredClone(s)
  rejected(applyInput(s, probe(s, ref(s, 'q-f'), [], { finding: { holds: false } })), 'already_closed')
  assert.equal(status(s, 'q-f'), 'closed')
  assert.deepEqual(s, before)
})

test('N28 关键证据被撤回：回到 open，须重新证明才能关闭', () => {
  let s = n28Base()
  s = ok(applyInput(s, probe(s, ref(s, 'q-f'), [evid(s, 'ev-key', 'f1', 'pass')], { finding: { holds: true } })))
  assert.equal(status(s, 'q-f'), 'closed')
  s = ok(fire(s, retractBody(ref(s, 'q-f'), 'ev-key')))
  assert.equal(status(s, 'q-f'), 'open')
  assert.equal(q(s, 'q-f').finding, undefined)
  assert.equal(applyInput(s, probe(s, ref(s, 'q-f'), [], { finding: { holds: true } })).r, 'rejected')
  s = proveFact(s, 'q-f', ['f1'])
  assert.equal(status(s, 'q-f'), 'closed')
})

test('N28 requires 中的 fact 为 holds=false：意图被阻塞，依赖它的输入为 dependency_open', () => {
  let s = n28Base()
  s = proveFact(s, 'q-f', ['f1'], false)
  const i = intent(s, { root: ref(s, ACC_REFUND), requires: [ref(s, 'q-f')] })
  const b = blockersOf(startCheck(s, i))
  const fb = b.find((x) => x.question.questionId === 'q-f')
  assert.equal(fb?.targeted, true)
  assert.equal(fb?.actionable, false)
  rejected(applyInput(s, probe(s, ref(s, 'q-k'), [evid(s, 'ev-k', 'k1', 'pass')], { finding: { holds: true } })), 'dependency_open')
})

// ================= 不可变性与共享视图 =================

test('不可变：导出函数不修改传入的状态、输入与事件', () => {
  let s = withSnapshot(base(), 'snap-1')
  s = register(s, spec('q-f', 'fact', { expectedChecks: ['f1'] }))
  const before = structuredClone(s)
  const input = probe(s, ref(s, ACC_REFUND), [evid(s, 'ev-i', 'row_count', 'pass')])
  const inputBefore = structuredClone(input)
  const next = ok(applyInput(s, input))
  ok(fire(s, snapshotBody(s, 'snap-2')))
  ok(fire(s, reviseBody(s, [refundC, docsC, perfC], 'stmt-9')))
  applyInput(s, probe(s, ref(s, ACC_REFUND), [], { goalId: 'g-other' }))
  questionStatus(s, ref(s, ACC_REFUND))
  deliveryGaps(s)
  startCheck(s, intent(s, { root: ref(s, ACC_REFUND) }))
  assert.deepEqual(s, before)
  assert.deepEqual(input, inputBefore)
  assert.notEqual(next, s)
  assert.equal(q(s, ACC_REFUND).evidence.length, 0)
  assert.equal(q(next, ACC_REFUND).evidence.length, 1)
})

test('sharedView：满足 PolicyView，E01 与 C01 从同一只读投影得出建议', () => {
  const view: PolicyView = sharedView
  assert.equal(view.viewVersion, 3)
  assert.deepEqual(view.goal, { goalId: 'g-refund', goalRevision: 2 })
  assert.deepEqual(view.policies.map((p) => p.id), ['E01', 'C01'])
  // 当前验收：只有 row_count pass，缺口为 amount_reconcile
  const acc = view.questions.find((x) => x.kind === 'acceptance')
  assert.deepEqual(acc, { ref: { questionId: 'q-acc-refund', version: 2 }, kind: 'acceptance', state: 'open' })
  assert.deepEqual(view.evidence.map((e) => [e.check, e.result, e.snapshotId]), [['row_count', 'pass', 'snap-17']])
  assert.deepEqual(view.gaps.map((g) => g.missing), ['amount_reconcile'])
  assert.ok((view.gaps[0]?.nextCheck.length ?? 0) > 0)
  for (const r of [...view.evidence.map((e) => e.question), ...view.gaps.map((g) => g.question)]) {
    assert.ok(view.questions.some((x) => x.ref.questionId === r.questionId && x.ref.version === r.version))
  }
  // E01：依赖已拒绝授权的路径不可行，预算内且已授权的路径可行
  const stateOf = new Map(view.questions.map((x) => [x.ref.questionId, x.state]))
  const feasible = view.paths
    .filter((p) => p.estCost <= view.budget.remainingNetOfReserve && p.requires.every((r) => stateOf.get(r.questionId) === 'granted'))
    .map((p) => p.pathId)
  assert.deepEqual(feasible, ['P2'])
  // C01：候选快照作者不能做对抗评审
  const snap = view.candidateSnapshotId
  assert.equal(snap, 'snap-17')
  const eligible = view.contributors.filter((c) => snap === null || !c.authored.includes(snap)).map((c) => c.id)
  assert.deepEqual(eligible, ['m-b'])
  assert.equal(view.branches[0]?.sourceSnapshotId, 'snap-17')
  assert.equal(view.budget.unit, 'usd')
})

// ================= 回归用例 =================

// 授予（含 hold 期间授予再解除）后作答，再次 hold
function heldWithAnswers(): GoalState {
  let s = base([refundC])
  s = register(s, spec('q-a', 'authorization', { permission: 'deploy' }))
  s = register(s, spec('q-c', 'fact', { expectedChecks: ['c1'], dependsOn: ['q-a'] }))
  s = register(s, spec('q-t', 'tradeoff', { options: ['blue', 'green'], permission: 'deploy' }))
  s = register(s, spec('q-k', 'fact', { expectedChecks: ['k1'], dependsOn: ['q-t'] }))
  const g = applied(fire(s, authorityBody(2, [perm('deploy', 'granted', 2)], ['deploy'])))
  assert.deepEqual(g.bumped, [], 'hold 期间授予不升版')
  const u = applied(fire(g.state, authorityBody(3, [perm('deploy', 'granted', 2)])))
  assert.deepEqual(u.bumped, [], '解除 hold 不升版')
  s = u.state
  s = ok(applyInput(s, choose(s, ref(s, 'q-t'), 'blue')))
  s = proveFact(s, 'q-c', ['c1'])
  s = proveFact(s, 'q-k', ['k1'])
  for (const id of ['q-t', 'q-c', 'q-k']) assert.equal(q(s, id).ref.version, 1)
  const h = applied(fire(s, authorityBody(4, [perm('deploy', 'granted', 2)], ['deploy'])))
  assert.deepEqual(h.bumped, [], '纯 hold 不升版')
  return h.state
}

test('回归 §6.2 授予不升版；hold 期间撤销或拒绝立即使使用者及下游失效', () => {
  const s = heldWithAnswers()
  assert.equal(status(s, 'q-c'), 'waiting_dependency')
  assert.notEqual(q(s, 'q-c').finding, undefined, 'hold 期间保留答案')
  for (const state of ['revoked', 'denied'] as const) {
    const r = applied(fire(s, authorityBody(5, [perm('deploy', state, 5)], ['deploy'])))
    for (const id of ['q-t', 'q-c', 'q-k']) assert.ok(hasRef(r.bumped, id, 2), `${state}：${id} 升版`)
    assert.equal(status(r.state, 'q-a'), state === 'revoked' ? 'revoked' : 'refused')
    assert.equal(q(r.state, 'q-c').finding, undefined)
    assert.equal(q(r.state, 'q-k').finding, undefined)
  }
})

test('回归 §6.1 祖先 hold 期间撤回关键证据：子问题撤回时升版一次，旧答案不复活；纯 hold/unhold 保留答案', () => {
  let s = base([refundC])
  s = register(s, spec('q-a', 'authorization', { permission: 'db' }))
  s = register(s, spec('q-f', 'fact', { expectedChecks: ['f1'], dependsOn: ['q-a'] }))
  s = register(s, spec('q-c', 'fact', { expectedChecks: ['c1'], dependsOn: ['q-f'] }))
  s = ok(fire(s, authorityBody(2, [perm('db', 'granted', 2)])))
  s = ok(applyInput(s, probe(s, ref(s, 'q-f'), [evid(s, 'ev-f-key', 'f1', 'pass')], { finding: { holds: true } })))
  s = proveFact(s, 'q-c', ['c1'])
  const child = q(s, 'q-c')
  const held = applied(fire(s, authorityBody(3, [perm('db', 'granted', 2)], ['db'])))
  assert.deepEqual(held.bumped, [])
  assert.equal(status(held.state, 'q-f'), 'waiting_dependency')
  assert.deepEqual(q(held.state, 'q-c'), child)
  const lifted = applied(fire(held.state, authorityBody(4, [perm('db', 'granted', 2)])))
  assert.deepEqual(lifted.bumped, [])
  assert.equal(status(lifted.state, 'q-c'), 'closed', '纯 hold/unhold 后答案恢复')
  const r = applied(fire(held.state, retractBody(ref(held.state, 'q-f'), 'ev-f-key')))
  assert.equal(countId(r.bumped, 'q-c'), 1)
  assert.ok(hasRef(r.bumped, 'q-c', child.ref.version + 1))
  assert.equal(q(r.state, 'q-c').finding, undefined)
  assert.deepEqual(q(r.state, 'q-c').evidence, [])
  let t = ok(fire(r.state, authorityBody(4, [perm('db', 'granted', 2)])))
  assert.equal(status(t, 'q-f'), 'open')
  t = proveFact(t, 'q-f', ['f1'])
  assert.equal(status(t, 'q-f'), 'closed')
  assert.equal(q(t, 'q-c').ref.version, child.ref.version + 1)
  assert.equal(status(t, 'q-c'), 'open')
})

test('回归 §7 交付缺口只含 delivery 与必需验收；start-only 义务仍阻塞启动', () => {
  let s = base([refundC])
  s = register(s, spec('q-start', 'fact', { expectedChecks: ['s1'], impact: 'start' }))
  s = register(s, spec('q-del', 'fact', { expectedChecks: ['d1'], impact: 'delivery' }))
  const ids = new Set(deliveryGaps(s).map((g) => g.question.questionId))
  assert.ok(!ids.has('q-start'))
  assert.ok(ids.has('q-del'))
  assert.ok(ids.has(ACC_REFUND))
  const b = blockersOf(startCheck(s, intent(s, { root: ref(s, ACC_REFUND) })))
  assert.ok(b.some((x) => x.question.questionId === 'q-start' && !x.targeted))
  assert.ok(!b.some((x) => x.question.questionId === 'q-del'))
})

test('回归 §5 同一证据 ref 换信封指向另一条准则：整条拒绝，不做部分写入', () => {
  const ca: Criterion = { criterionId: 'a', version: 1, required: true, requiredChecks: ['row_count'], confirmation: 'objective' }
  const cb: Criterion = { ...ca, criterionId: 'b' }
  let s = withSnapshot(base([ca, cb]), 'snap-1')
  const shared = evid(s, 'ev-shared', 'row_count', 'pass')
  s = ok(applyInput(s, probe(s, ref(s, 'q-acc-a'), [shared])))
  assert.equal(status(s, 'q-acc-a'), 'pass')
  const before = structuredClone(s)
  rejected(applyInput(s, probe(s, ref(s, 'q-acc-b'), [shared], { inputId: 'in-reenvelope' })), 'kind_proof_mismatch')
  rejected(applyInput(s, probe(s, ref(s, 'q-acc-b'), [evid(s, 'ev-fresh', 'row_count', 'pass'), shared])), 'kind_proof_mismatch')
  assert.deepEqual(s, before)
  assert.equal(status(s, 'q-acc-b'), 'open')
  assert.ok(!s.seen.some((x) => x.inputId === 'in-reenvelope'))
})

test('回归 §7/§9 授权依赖未满足（open、为假）时不放行工作与下游；撤销立即可见', () => {
  let s = base([refundC])
  s = register(s, spec('q-f', 'fact', { expectedChecks: ['f1'] }))
  s = register(s, spec('q-a', 'authorization', { permission: 'db', dependsOn: ['q-f'], impact: 'start' }))
  s = register(s, spec('q-l', 'fact', { expectedChecks: ['l1'], dependsOn: ['q-a'] }))
  s = ok(fire(s, authorityBody(2, [perm('db', 'granted', 2)])))
  assert.equal(status(s, 'q-a'), 'waiting_dependency')
  const i = intent(s, { root: ref(s, ACC_REFUND), requires: [ref(s, 'q-a')] })
  assert.deepEqual(blockersOf(startCheck(s, i)).find((x) => x.question.questionId === 'q-a'),
    { question: ref(s, 'q-a'), status: 'waiting_dependency', targeted: true, actionable: false })
  const other = blockersOf(startCheck(s, intent(s, { intentId: 'i-y', root: ref(s, ACC_REFUND) })))
  assert.ok(other.some((x) => x.question.questionId === 'q-a' && !x.targeted), '全局 start 义务同样受依赖约束')
  rejected(applyInput(s, probe(s, ref(s, 'q-l'), [evid(s, 'ev-l', 'l1', 'pass')], { finding: { holds: true } })), 'dependency_open')
  assert.equal(status(ok(fire(s, authorityBody(3, [perm('db', 'revoked', 3)]))), 'q-a'), 'revoked')
  const neg = proveFact(s, 'q-f', ['f1'], false)
  assert.equal(status(neg, 'q-a'), 'waiting_dependency')
  assert.equal(startCheck(neg, i).r, 'blocked')
  const pos = proveFact(s, 'q-f', ['f1'])
  assert.equal(status(pos, 'q-a'), 'granted')
  assert.equal(startCheck(pos, i).r, 'clear')
  assert.equal(status(ok(fire(pos, authorityBody(3, [perm('db', 'granted', 2)], ['db']))), 'q-a'), 'held')
})

test('回归 §6 多重菱形：派生正确，撤回后每个下游恰好升版一次', () => {
  const layers = 14
  let s = base([refundC])
  s = register(s, spec('q-d0', 'fact', { expectedChecks: ['c'] }))
  for (let k = 1; k <= layers; k += 1) {
    s = register(s, spec(`q-l${k}`, 'fact', { expectedChecks: ['c'], dependsOn: [`q-d${k - 1}`] }))
    s = register(s, spec(`q-r${k}`, 'fact', { expectedChecks: ['c'], dependsOn: [`q-d${k - 1}`] }))
    s = register(s, spec(`q-d${k}`, 'fact', { expectedChecks: ['c'], dependsOn: [`q-l${k}`, `q-r${k}`] }))
  }
  s = proveFact(s, 'q-d0', ['c'])
  for (let k = 1; k <= layers; k += 1) for (const id of [`q-l${k}`, `q-r${k}`, `q-d${k}`]) s = proveFact(s, id, ['c'])
  const top = `q-d${layers}`
  assert.equal(status(s, top), 'closed')
  assert.equal(startCheck(s, intent(s, { root: ref(s, ACC_REFUND), requires: [ref(s, top)] })).r, 'clear')
  const key = q(s, 'q-d0').evidence[0]?.ref
  if (key === undefined) assert.fail('缺少证据')
  const r = applied(fire(s, retractBody(ref(s, 'q-d0'), key)))
  assert.equal(r.bumped.length, layers * 3)
  for (const x of r.bumped) assert.equal(countId(r.bumped, x.questionId), 1)
  assert.equal(status(r.state, 'q-d0'), 'open')
  assert.equal(q(r.state, top).ref.version, 2)
  assert.equal(q(r.state, top).finding, undefined)
  assert.equal(status(r.state, top), 'waiting_dependency')
})
