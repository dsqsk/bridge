declare const verified: unique symbol;
/** 只能由 B11 可信适配器产出（保证见 §3）；模型 JSON 无法携带此标记 */
export type Verified<T> = T & { readonly [verified]: true };
export type GoalRef = { readonly goalId: string; readonly goalRevision: number };
export type QuestionRef = { readonly questionId: string; readonly version: number };
export type QuestionKind = "fact" | "hypothesis" | "tradeoff" | "authorization" | "acceptance";
export type Impact = "start" | "delivery" | "none";
export type CollaborationMode = "exploration" | "co_design" | "adversarial_review" | "synthesis";
/** 只描述最终合并候选快照，不是分支基线（见 BranchBinding.sourceSnapshotId）；snapshotId 为 null 表示当前没有候选；observation 由快照适配器单调分配 */
export interface Candidate { readonly observation: number; readonly snapshotId: string | null; readonly measurementDigest: string }
export interface Criterion { readonly criterionId: string; readonly version: number; readonly required: boolean;
  readonly requiredChecks: readonly string[]; readonly confirmation: "objective" | { readonly subjectiveBy: string } }
export interface QuestionSpec { readonly questionId: string; readonly kind: Exclude<QuestionKind, "acceptance">;
  readonly impact: Impact; readonly scope: "goal" | { readonly intents: readonly string[] };
  readonly dependsOn: readonly string[]; readonly expectedChecks: readonly string[];
  readonly usesStatement: boolean; readonly usesSnapshot: boolean; readonly permission?: string; readonly options?: readonly string[] }
export interface Evidence { readonly ref: string; readonly check: string; readonly result: "pass" | "fail";
  readonly snapshotId: string | null; readonly measurementDigest: string; readonly adapter: string }
export type Finding = { readonly holds: boolean } | { readonly result: "supported" | "refuted" }
  | { readonly optionId: string; readonly via: { readonly userId: string } | { readonly ruleId: string; readonly ruleVersion: number } };
export interface Question { readonly goalId: string; readonly ref: QuestionRef; readonly lifecycle: "active" | "withdrawn";
  readonly origin: { readonly from: "criterion"; readonly criterionId: string; readonly criterionVersion: number }
    | { readonly from: "registered"; readonly spec: QuestionSpec; readonly by: string };
  readonly deps: readonly QuestionRef[]; readonly goalRevision: number; readonly statementRevision?: number; readonly evidence: readonly Evidence[];
  readonly finding?: { readonly value: Finding; readonly inputId: string };
  readonly confirmation?: { readonly userId: string; readonly pass: boolean; readonly inputId: string } }
interface Envelope { readonly inputId: string; readonly goalId: string; readonly goalRevision: number; readonly target: QuestionRef; readonly digest: string }
export type TrustedInput = Verified<Envelope & (
  | { readonly source: "probe"; readonly adapter: string; readonly evidence: readonly Evidence[];
      readonly finding?: { readonly holds: boolean } | { readonly result: "supported" | "refuted" } }
  | { readonly source: "user"; readonly userId: string; readonly act: { readonly choose: string } | { readonly confirm: boolean } }
  | { readonly source: "rule"; readonly ruleId: string; readonly ruleVersion: number; readonly optionId: string })>;
/** 不可信：只能保存与引用，类型上无法传给 applyInput */
export interface ModelClaim { readonly inputId: string; readonly target: QuestionRef; readonly text: string; readonly cites: readonly string[] }
export interface Authority { readonly version: number; readonly holds: readonly string[];
  readonly perms: readonly { readonly permission: string; readonly state: "granted" | "denied" | "revoked"; readonly by: string; readonly since: number }[] }
export interface Rule { readonly ruleId: string; readonly version: number; readonly questionId: string; readonly questionVersion: number; readonly approvedOptionId: string; readonly approvedBy: string }
export type EngineEvent = Verified<{ readonly goalId: string; readonly goalRevision: number; readonly eventId: string; readonly digest: string } & (
  | { readonly e: "snapshot_observed"; readonly kind: "combined_final"; readonly candidate: Candidate }
  | { readonly e: "goal_revised"; readonly revision: number; readonly statementDigest: string; readonly criteria: readonly Criterion[] }
  | { readonly e: "authority_changed"; readonly authority: Authority }
  | { readonly e: "rules_changed"; readonly version: number; readonly rules: readonly Rule[] }
  | { readonly e: "question_registered"; readonly spec: QuestionSpec; readonly expectedVersion: number | null; readonly by: string }
  | { readonly e: "question_withdrawn"; readonly target: QuestionRef; readonly by: string }
  | { readonly e: "evidence_retracted"; readonly target: QuestionRef; readonly ref: string; readonly adapter: string }
  | { readonly e: "reopen"; readonly target: QuestionRef; readonly byUser: string })>;
/** inputId 也存放 eventId，输入与事件共用一张去重表 */
export interface Stored { readonly inputId: string; readonly digest: string; readonly bumped: readonly QuestionRef[] }
export interface GoalState { readonly goal: GoalRef; readonly statementDigest: string; readonly statementRevision: number;
  readonly criteria: readonly Criterion[]; readonly questions: readonly Question[]; readonly candidate: Candidate;
  readonly authority: Authority; readonly rules: { readonly version: number; readonly list: readonly Rule[] };
  readonly seen: readonly Stored[] }
export type Rejection = "cross_goal" | "conflicting_duplicate" | "withdrawn" | "stale_version" | "stale_event"
  | "dependency_open" | "missing_dependency" | "cyclic_dependency" | "authority_held_or_revoked" | "kind_proof_mismatch"
  | "check_not_required" | "option_not_bound" | "rule_not_applicable" | "not_designated" | "snapshot_absent" | "snapshot_mismatch"
  | "invalid_criteria" | "id_collision" | "not_authorized" | "self_approval" | "unresolved_conflict" | "already_closed";
export type Applied = { readonly r: "applied"; readonly state: GoalState; readonly bumped: readonly QuestionRef[] }
  | { readonly r: "duplicate"; readonly stored: Stored } | { readonly r: "rejected"; readonly reason: Rejection };
export type Status = "open" | "waiting_dependency" | "awaiting_snapshot" | "held" | "closed" | "granted"
  | "refused" | "revoked" | "pass" | "fail" | "conflict" | "withdrawn";
export interface Blocker { readonly question: QuestionRef; readonly status: Status; readonly targeted: boolean; readonly actionable: boolean }
export interface Gap { readonly question: QuestionRef; readonly missing: string; readonly nextCheck: string }
export interface WorkIntent { readonly intentId: string; readonly goalId: string; readonly goalRevision: number; readonly actor: string; readonly root: QuestionRef;
  readonly requires: readonly QuestionRef[]; readonly authorityVersion: number;
  readonly statementRevision?: number; readonly sourceSnapshotId?: string; readonly mode?: CollaborationMode }
export interface BranchBinding { readonly branchId: string; readonly goalId: string; readonly intentId: string; readonly root: QuestionRef;
  readonly runId?: string; readonly sourceSnapshotId: string; readonly goalRevision: number }
export type StaleReason = "cross_goal" | "goal_revision" | "branch_mismatch" | "question_version" | "statement_revision" | "authority_version" | "source_snapshot";
export type StartCheck = { readonly r: "stale_intent"; readonly reasons: readonly StaleReason[] }
  | { readonly r: "blocked"; readonly blockers: readonly Blocker[] }
  | { readonly r: "clear"; readonly guard: { readonly goalRevision: number; readonly authorityVersion: number; readonly observation: number; readonly rulesVersion: number } };
/** 引擎生成的只读投影；E01 与 C01 读同一份，均不能写状态 */
export interface PolicyView { readonly viewVersion: number; readonly goal: GoalRef; readonly authorityVersion: number;
  readonly policies: readonly { readonly id: "E01" | "C01"; readonly version: number }[];
  readonly candidateSnapshotId: string | null; readonly measurementDigest: string;
  readonly questions: readonly { readonly ref: QuestionRef; readonly kind: QuestionKind; readonly state: Status }[];
  readonly branches: readonly BranchBinding[];
  readonly contributors: readonly { readonly id: string; readonly role: "author" | "reviewer" | "user"; readonly authored: readonly string[] }[];
  readonly evidence: readonly { readonly ref: string; readonly question: QuestionRef; readonly snapshotId: string; readonly check: string; readonly result: "pass" | "fail" }[];
  readonly gaps: readonly Gap[]; readonly budget: { readonly remainingNetOfReserve: number; readonly unit: "usd" };
  readonly paths: readonly { readonly pathId: string; readonly requires: readonly QuestionRef[]; readonly estCost: number }[] }
export const sharedView = {
  viewVersion: 3, goal: { goalId: "g-refund", goalRevision: 2 }, authorityVersion: 5,
  policies: [{ id: "E01", version: 1 }, { id: "C01", version: 1 }],
  candidateSnapshotId: "snap-17", measurementDigest: "meas-4",
  questions: [
    { ref: { questionId: "q-acc-refund", version: 2 }, kind: "acceptance", state: "open" },
    { ref: { questionId: "q-auth-prod", version: 1 }, kind: "authorization", state: "refused" },
    { ref: { questionId: "q-auth-replica", version: 1 }, kind: "authorization", state: "granted" },
  ],
  branches: [{ branchId: "b-1", goalId: "g-refund", intentId: "i-impl", root: { questionId: "q-acc-refund", version: 2 },
    runId: "run-9", sourceSnapshotId: "snap-17", goalRevision: 2 }],
  contributors: [{ id: "m-a", role: "author", authored: ["snap-17"] }, { id: "m-b", role: "reviewer", authored: [] }],
  evidence: [{ ref: "ev-17-rows", question: { questionId: "q-acc-refund", version: 2 }, snapshotId: "snap-17", check: "row_count", result: "pass" }],
  gaps: [{ question: { questionId: "q-acc-refund", version: 2 }, missing: "amount_reconcile",
    nextCheck: "on replica, compare amount per refund_id against audit table" }],
  budget: { remainingNetOfReserve: 40, unit: "usd" },
  paths: [
    { pathId: "P1", requires: [{ questionId: "q-auth-prod", version: 1 }], estCost: 10 },
    { pathId: "P2", requires: [{ questionId: "q-auth-replica", version: 1 }], estCost: 25 },
  ],
} as const satisfies PolicyView;

// ===== B10 实现：以下导出函数与私有辅助追加在 v6 契约声明之后 =====

/**
 * 验收问题 id 前缀。已注册问题不得占用该命名空间：
 * 否则日后新增准则可能与已注册问题撞 id（设计未覆盖，失败即关闭，按 id_collision 拒绝）
 */
const ACC_PREFIX = 'q-acc-'
const REGISTRABLE: readonly string[] = ['fact', 'hypothesis', 'tradeoff', 'authorization']

type PermStatus = 'open' | 'held' | 'granted' | 'refused' | 'revoked'
type EntryState = 'none' | 'granted' | 'denied' | 'revoked'
type ProbeInput = Extract<TrustedInput, { readonly source: 'probe' }>
type UserInput = Extract<TrustedInput, { readonly source: 'user' }>
type RuleInput = Extract<TrustedInput, { readonly source: 'rule' }>
type Via = Extract<Finding, { readonly optionId: string }>['via']
/** 派生上下文：actor 仅用于识别"非用户主体给自己授权" */
interface Ctx { readonly actor?: string }
interface Tally { readonly pass: boolean; readonly fail: boolean }
/** 事件效果：mid 为未升版的中间状态，seeds 自身升版，dropped 为新撤回的问题 */
interface Effect { readonly mid: GoalState; readonly seeds: ReadonlySet<string>; readonly dropped: ReadonlySet<string> }

// ---------- 导出函数 ----------

export function createGoal(goal: GoalRef, statementDigest: string, criteria: readonly Criterion[], authority: Authority): GoalState | { readonly r: 'rejected'; readonly reason: 'invalid_criteria' } {
  if (!validCriteria(criteria)) return { r: 'rejected', reason: 'invalid_criteria' }
  const ref: GoalRef = { goalId: goal.goalId, goalRevision: goal.goalRevision }
  return {
    goal: ref, statementDigest, statementRevision: ref.goalRevision, criteria,
    questions: criteria.map(c => acceptanceQuestion(ref, ref.goalRevision, c)),
    candidate: { observation: 0, snapshotId: null, measurementDigest: '' },
    authority, rules: { version: 0, list: [] }, seen: []
  }
}

export function applyInput(s: GoalState, i: TrustedInput): Applied {
  if (i.goalId !== s.goal.goalId) return reject('cross_goal')
  // 精确重放排在一切版本检查之前（§9.2）
  const dup = replay(s, i.inputId, i.digest)
  if (dup !== undefined) return dup
  const q = findQ(s, i.target.questionId)
  // 未知问题无当前版本可匹配，按 stale_version 拒绝（失败即关闭）
  if (q === undefined) return reject('stale_version')
  if (q.lifecycle === 'withdrawn') return reject('withdrawn')
  if (i.goalRevision !== s.goal.goalRevision || i.target.version !== q.ref.version) return reject('stale_version')
  // 授权问题不接受任何输入；其 permission 是被请求的对象而非使用前提，故先于 §9.4/9.5 按种类拒绝
  if (kindOf(q) === 'authorization') return reject('kind_proof_mismatch')
  if (!depsSatisfied(s, q, deriver(s))) return reject('dependency_open')
  const perm = specOf(q)?.permission
  if (perm !== undefined && permState(s.authority, perm) !== 'granted') return reject('authority_held_or_revoked')
  const next = answer(s, q, i)
  return typeof next === 'string' ? reject(next) : commit(s, effect(replaceQ(s, next)), i.inputId, i.digest)
}

export function applyEvent(s: GoalState, ev: EngineEvent): Applied {
  if (ev.goalId !== s.goal.goalId) return reject('cross_goal')
  const dup = replay(s, ev.eventId, ev.digest)
  if (dup !== undefined) return dup
  // 只有完整权威的权限快照可以跨越修订（§6.2、§9）
  if (ev.e !== 'authority_changed' && ev.goalRevision !== s.goal.goalRevision) return reject('stale_event')
  const fx = eventEffect(s, ev)
  return typeof fx === 'string' ? reject(fx) : commit(s, fx, ev.eventId, ev.digest)
}

export function questionStatus(s: GoalState, ref: QuestionRef): Status {
  const q = findQ(s, ref.questionId)
  // 未知、已撤回或旧版本引用一律视为 withdrawn，绝不满足
  if (q === undefined || q.lifecycle === 'withdrawn' || q.ref.version !== ref.version) return 'withdrawn'
  return statusOf(s, q)
}

export function startCheck(s: GoalState, intent: WorkIntent, binding?: BranchBinding): StartCheck {
  const reasons = staleReasons(s, intent, binding)
  if (reasons.length > 0) return { r: 'stale_intent', reasons }
  const blockers = blockersOf(s, intent)
  if (blockers.length > 0) return { r: 'blocked', blockers }
  return { r: 'clear', guard: { goalRevision: s.goal.goalRevision, authorityVersion: s.authority.version, observation: s.candidate.observation, rulesVersion: s.rules.version } }
}

export function deliveryGaps(s: GoalState): readonly Gap[] {
  const derive = deriver(s)
  return s.questions.flatMap(q => (q.lifecycle === 'active' ? gapsOf(s, q, derive) : []))
}

// ---------- 通用工具 ----------

/**
 * 唯一的主体约定：B11 适配器把鉴权后的用户规范化为 'user:<非空 id>'。
 * 其他任何形式（模型、worker、规划或探针适配器、无法识别的主体）一律不是用户，
 * 特权检查（规则批准人、撤回阻塞、自我授予判定）失败即关闭
 */
const USER_PREFIX = 'user:'
function isUser(principal: string): boolean {
  return principal.startsWith(USER_PREFIX) && principal.length > USER_PREFIX.length
}

function distinct(xs: readonly string[]): boolean {
  return new Set(xs).size === xs.length
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, k) => x === b[k])
}

function sameRef(a: QuestionRef, b: QuestionRef): boolean {
  return a.questionId === b.questionId && a.version === b.version
}

function reject(reason: Rejection): Applied {
  return { r: 'rejected', reason }
}

function replay(s: GoalState, id: string, digest: string): Applied | undefined {
  const hit = s.seen.find(x => x.inputId === id)
  if (hit === undefined) return undefined
  return hit.digest === digest ? { r: 'duplicate', stored: hit } : reject('conflicting_duplicate')
}

function effect(mid: GoalState, seeds: ReadonlySet<string> = new Set<string>(), dropped: ReadonlySet<string> = new Set<string>()): Effect {
  return { mid, seeds, dropped }
}

function idsOf(qs: readonly Question[]): Set<string> {
  return new Set(qs.map(q => q.ref.questionId))
}

// ---------- 问题访问 ----------

function findQ(s: GoalState, id: string): Question | undefined {
  return s.questions.find(q => q.ref.questionId === id)
}

function replaceQ(s: GoalState, q: Question): GoalState {
  return { ...s, questions: s.questions.map(x => (x.ref.questionId === q.ref.questionId ? q : x)) }
}

function specOf(q: Question): QuestionSpec | undefined {
  return q.origin.from === 'registered' ? q.origin.spec : undefined
}

function kindOf(q: Question): QuestionKind {
  return q.origin.from === 'registered' ? q.origin.spec.kind : 'acceptance'
}

function criterionOf(s: GoalState, q: Question): Criterion | undefined {
  const o = q.origin
  return o.from === 'criterion' ? s.criteria.find(c => c.criterionId === o.criterionId) : undefined
}

function snapshotBound(q: Question): boolean {
  return q.origin.from === 'criterion' || q.origin.spec.usesSnapshot
}

function tracksStatement(q: Question): boolean {
  return q.origin.from === 'criterion' || q.origin.spec.usesStatement
}

function answered(q: Question): boolean {
  return q.finding !== undefined || q.confirmation !== undefined || q.evidence.length > 0
}

/** 传递依赖（按 questionId，含已撤回节点） */
function ancestors(s: GoalState, id: string): Set<string> {
  const out = new Set<string>()
  const walk = (x: string): void => {
    for (const d of findQ(s, x)?.deps ?? []) {
      if (out.has(d.questionId)) continue
      out.add(d.questionId)
      walk(d.questionId)
    }
  }
  walk(id)
  return out
}

function closureIds(s: GoalState, ids: readonly string[]): Set<string> {
  return new Set(ids.flatMap(id => [id, ...ancestors(s, id)]))
}

function withoutFinding(q: Question): Question {
  const base: Question = { goalId: q.goalId, ref: q.ref, lifecycle: q.lifecycle, origin: q.origin, deps: q.deps, goalRevision: q.goalRevision, evidence: q.evidence }
  const stmt = q.statementRevision === undefined ? base : { ...base, statementRevision: q.statementRevision }
  return q.confirmation === undefined ? stmt : { ...stmt, confirmation: q.confirmation }
}

function acceptanceQuestion(goal: GoalRef, statementRevision: number, c: Criterion): Question {
  return {
    goalId: goal.goalId, ref: { questionId: ACC_PREFIX + c.criterionId, version: 1 }, lifecycle: 'active',
    origin: { from: 'criterion', criterionId: c.criterionId, criterionVersion: c.version },
    deps: [], goalRevision: goal.goalRevision, statementRevision, evidence: []
  }
}

function registeredQuestion(s: GoalState, spec: QuestionSpec, by: string, deps: readonly QuestionRef[]): Question {
  const base: Question = {
    goalId: s.goal.goalId, ref: { questionId: spec.questionId, version: 1 }, lifecycle: 'active',
    origin: { from: 'registered', spec, by }, deps, goalRevision: s.goal.goalRevision, evidence: []
  }
  return spec.usesStatement ? { ...base, statementRevision: s.statementRevision } : base
}

// ---------- 权限 ----------

/** 同一权限多条目时取最坏：revoked > denied > granted（失败即关闭） */
function entryState(a: Authority, p: string): EntryState {
  const es = a.perms.filter(x => x.permission === p)
  if (es.length === 0) return 'none'
  if (es.some(x => x.state === 'revoked')) return 'revoked'
  return es.some(x => x.state === 'denied') ? 'denied' : 'granted'
}

/** 撤销优先于 hold；非用户 actor 给自己的授予对其意图视为 open */
function permState(a: Authority, p: string, actor?: string): PermStatus {
  const e = entryState(a, p)
  if (e === 'none') return 'open'
  if (e === 'revoked') return 'revoked'
  if (e === 'denied') return 'refused'
  if (actor !== undefined && !isUser(actor) && a.perms.some(x => x.permission === p && x.by === actor)) return 'open'
  return a.holds.includes(p) ? 'held' : 'granted'
}

/** 使用权限的非授权问题：缺授予时无法直接回答，按 held（不可推进）呈现 */
function usageStatus(p: PermStatus): Status {
  return p === 'open' ? 'held' : p
}

function sinceOf(a: Authority, p: string): number {
  return Math.max(Number.NEGATIVE_INFINITY, ...a.perms.filter(x => x.permission === p).map(x => x.since))
}

// ---------- 状态派生 ----------

/** 单次派生内的状态函数：按 questionId 记忆化，只在一次 state/actor 派生内有效，无全局状态 */
type Derive = (q: Question) => Status

function deriver(s: GoalState, ctx: Ctx = {}): Derive {
  const memo = new Map<string, Status>()
  const visiting = new Set<string>()
  const derive: Derive = q => {
    const id = q.ref.questionId
    const hit = memo.get(id)
    if (hit !== undefined) return hit
    // 状态无环；防御性地把环视为未满足
    if (visiting.has(id)) return 'waiting_dependency'
    visiting.add(id)
    const st = computeStatus(s, q, ctx, derive)
    visiting.delete(id)
    memo.set(id, st)
    return st
  }
  return derive
}

function statusOf(s: GoalState, q: Question, ctx: Ctx = {}): Status {
  return deriver(s, ctx)(q)
}

/**
 * 撤销与拒绝立即可见，不被依赖等待或祖先 hold 掩盖；
 * 其余情况（含授权问题）依赖未满足时一律 waiting_dependency：有效授予也不能绕过未满足的依赖（§7、§9）
 */
function computeStatus(s: GoalState, q: Question, ctx: Ctx, derive: Derive): Status {
  if (q.lifecycle === 'withdrawn') return 'withdrawn'
  const o = q.origin
  if (o.from === 'criterion') return acceptanceStatus(s, q)
  const spec = o.spec
  const p = spec.permission === undefined ? undefined : permState(s.authority, spec.permission, ctx.actor)
  if (p === 'revoked' || p === 'refused') return p
  if (!depsSatisfied(s, q, derive)) return 'waiting_dependency'
  if (spec.kind === 'authorization') return p ?? 'open'
  if (p !== undefined && p !== 'granted') return usageStatus(p)
  return spec.kind === 'tradeoff' ? tradeoffStatus(s, q, spec) : proofStatus(s, q, spec)
}

function depsSatisfied(s: GoalState, q: Question, derive: Derive): boolean {
  return q.deps.every(d => {
    const p = findQ(s, d.questionId)
    return p !== undefined && p.lifecycle === 'active' && p.ref.version === d.version && satisfiesDep(p, derive(p))
  })
}

/** 作为依赖或 requires：结论必须为真，否定结论从不授权工作 */
function satisfiesDep(q: Question, st: Status): boolean {
  if (st === 'granted' || st === 'pass') return true
  if (st !== 'closed') return false
  const v = q.finding?.value
  if (v === undefined) return false
  if ('holds' in v) return v.holds
  if ('result' in v) return v.result === 'supported'
  return true
}

/** 作为全局或交付义务：已回答（含否定结论）即满足 */
function satisfiesObligation(st: Status): boolean {
  return st === 'closed' || st === 'granted' || st === 'pass'
}

function eligible(s: GoalState, q: Question): readonly Evidence[] {
  if (!snapshotBound(q)) return q.evidence
  return q.evidence.filter(e => e.snapshotId === s.candidate.snapshotId && e.measurementDigest === s.candidate.measurementDigest)
}

function tally(ev: readonly Evidence[], check: string): Tally {
  const rs = ev.filter(e => e.check === check)
  return { pass: rs.some(e => e.result === 'pass'), fail: rs.some(e => e.result === 'fail') }
}

function hasConflict(ev: readonly Evidence[]): boolean {
  return [...new Set(ev.map(e => e.check))].some(ch => {
    const t = tally(ev, ch)
    return t.pass && t.fail
  })
}

function findingFits(kind: QuestionKind, f: Finding): boolean {
  return kind === 'fact' ? 'holds' in f : kind === 'hypothesis' && 'result' in f
}

/** finding 与证据一致：holds/supported 要求全部 pass，否定结论要求至少一条 fail */
function consistent(f: Finding, ev: readonly Evidence[]): boolean {
  const allPass = ev.every(e => e.result === 'pass')
  if ('holds' in f) return f.holds === allPass
  if ('result' in f) return (f.result === 'supported') === allPass
  return false
}

function proves(spec: QuestionSpec, ev: readonly Evidence[], f: Finding): boolean {
  return findingFits(spec.kind, f) && spec.expectedChecks.every(ch => ev.some(e => e.check === ch)) && consistent(f, ev)
}

function proofStatus(s: GoalState, q: Question, spec: QuestionSpec): Status {
  if (spec.usesSnapshot && s.candidate.snapshotId === null) return 'awaiting_snapshot'
  const ev = eligible(s, q)
  if (hasConflict(ev)) return 'conflict'
  // 防御：finding 若已不被合格证据支持则不算关闭
  return q.finding !== undefined && proves(spec, ev, q.finding.value) ? 'closed' : 'open'
}

function tradeoffStatus(s: GoalState, q: Question, spec: QuestionSpec): Status {
  if (spec.usesSnapshot && s.candidate.snapshotId === null) return 'awaiting_snapshot'
  const v = q.finding?.value
  if (v === undefined || !('optionId' in v) || !(spec.options ?? []).includes(v.optionId)) return 'open'
  const via = v.via
  return 'ruleId' in via && !ruleApplies(s, q, via.ruleId, via.ruleVersion, v.optionId) ? 'open' : 'closed'
}

/** 验收判定顺序见 §5：无候选 → 冲突 → 失败 → 缺检查 → 主观确认 → 通过 */
function acceptanceStatus(s: GoalState, q: Question): Status {
  const c = criterionOf(s, q)
  if (c === undefined) return 'withdrawn'
  if (s.candidate.snapshotId === null) return 'awaiting_snapshot'
  const ev = eligible(s, q)
  const per = c.requiredChecks.map(ch => tally(ev, ch))
  if (per.some(t => t.pass && t.fail)) return 'conflict'
  if (per.some(t => t.fail)) return 'fail'
  if (per.some(t => !t.pass)) return 'open'
  if (c.confirmation === 'objective') return 'pass'
  const cf = q.confirmation
  if (cf === undefined || cf.userId !== c.confirmation.subjectiveBy) return 'open'
  return cf.pass ? 'pass' : 'fail'
}

// ---------- 规则 ----------

/** 规则表中同 id 必须唯一，否则视为不适用（失败即关闭） */
function soleRule(s: GoalState, ruleId: string): Rule | undefined {
  const hits = s.rules.list.filter(r => r.ruleId === ruleId)
  return hits.length === 1 ? hits[0] : undefined
}

function ruleApplies(s: GoalState, q: Question, ruleId: string, ruleVersion: number, optionId: string): boolean {
  const r = soleRule(s, ruleId)
  return r !== undefined && r.version === ruleVersion && r.questionId === q.ref.questionId
    && r.questionVersion === q.ref.version && r.approvedOptionId === optionId && isUser(r.approvedBy)
}

// ---------- 输入受理 ----------

function answer(s: GoalState, q: Question, i: TrustedInput): Question | Rejection {
  const o = q.origin
  if (o.from === 'criterion') {
    const c = criterionOf(s, q)
    if (c === undefined) return 'withdrawn'
    if (i.source === 'probe') return acceptanceProbe(s, q, c, i)
    return i.source === 'user' ? confirm(s, q, c, i) : 'kind_proof_mismatch'
  }
  const spec = o.spec
  if (spec.kind === 'tradeoff') {
    if (i.source === 'rule') return ruleChoice(s, q, spec, i)
    if (i.source !== 'user') return 'kind_proof_mismatch'
    const act = i.act
    return 'choose' in act ? choose(s, q, spec, act.choose, { userId: i.userId }, i.inputId) : 'kind_proof_mismatch'
  }
  if (spec.kind === 'authorization') return 'kind_proof_mismatch'
  return i.source === 'probe' ? proofProbe(s, q, spec, i) : 'kind_proof_mismatch'
}

/**
 * 证据形状：check 在允许集内、ref 在本次提交内不重复、由提交该输入的适配器亲自执行。
 * 证据专属于一条准则/一个问题：同一 ref 已出现在状态内任一问题（含其他准则的验收问题）时整条拒绝，
 * 防止同一次执行换信封重复计入；超出状态生命周期的执行身份由 B11 保证
 */
function evidenceFault(s: GoalState, i: ProbeInput, allowed: readonly string[]): Rejection | undefined {
  if (!i.evidence.every(e => allowed.includes(e.check))) return 'check_not_required'
  const refs = i.evidence.map(e => e.ref)
  const used = new Set(s.questions.flatMap(x => x.evidence.map(e => e.ref)))
  const fresh = distinct(refs) && refs.every(r => !used.has(r))
  return fresh && i.evidence.every(e => e.adapter === i.adapter) ? undefined : 'kind_proof_mismatch'
}

function snapshotFault(s: GoalState, ev: readonly Evidence[]): Rejection | undefined {
  if (s.candidate.snapshotId === null) return 'snapshot_absent'
  const match = ev.every(e => e.snapshotId === s.candidate.snapshotId && e.measurementDigest === s.candidate.measurementDigest)
  return match ? undefined : 'snapshot_mismatch'
}

function proofProbe(s: GoalState, q: Question, spec: QuestionSpec, i: ProbeInput): Question | Rejection {
  const f = i.finding
  if (f !== undefined && !findingFits(spec.kind, f)) return 'kind_proof_mismatch'
  // 已关闭版本上不带证据的输入只是想改判结论
  if (q.finding !== undefined && i.evidence.length === 0) return 'already_closed'
  if (i.evidence.length === 0) return 'kind_proof_mismatch'
  const shape = evidenceFault(s, i, spec.expectedChecks)
  if (shape !== undefined) return shape
  if (!spec.expectedChecks.every(ch => i.evidence.some(e => e.check === ch))) return 'kind_proof_mismatch'
  if (hasConflict(i.evidence)) return 'unresolved_conflict'
  if (f !== undefined && !consistent(f, i.evidence)) return 'kind_proof_mismatch'
  const snap = spec.usesSnapshot ? snapshotFault(s, i.evidence) : undefined
  if (snap !== undefined) return snap
  const evidence = [...q.evidence, ...i.evidence]
  // 合格相反观察只追加证据，不覆盖已有 finding，由派生得出 conflict
  if (f === undefined || q.finding !== undefined) return { ...q, evidence }
  return { ...q, evidence, finding: { value: f, inputId: i.inputId } }
}

function acceptanceProbe(s: GoalState, q: Question, c: Criterion, i: ProbeInput): Question | Rejection {
  if (i.finding !== undefined || i.evidence.length === 0) return 'kind_proof_mismatch'
  const shape = evidenceFault(s, i, c.requiredChecks)
  if (shape !== undefined) return shape
  // §5：同一次执行的结果一起到达（§3），合格的 pass 与 fail 同批出现不拒绝，
  // 全部校验通过后整批追加，与分开到达一样由派生得出 conflict，结果与到达顺序无关
  const snap = snapshotFault(s, i.evidence)
  if (snap !== undefined) return snap
  return { ...q, evidence: [...q.evidence, ...i.evidence] }
}

function confirm(s: GoalState, q: Question, c: Criterion, i: UserInput): Question | Rejection {
  const act = i.act
  if (!('confirm' in act) || c.confirmation === 'objective') return 'kind_proof_mismatch'
  if (i.userId !== c.confirmation.subjectiveBy) return 'not_designated'
  if (q.confirmation !== undefined) return 'already_closed'
  if (s.candidate.snapshotId === null) return 'snapshot_absent'
  return { ...q, confirmation: { userId: i.userId, pass: act.confirm, inputId: i.inputId } }
}

function choose(s: GoalState, q: Question, spec: QuestionSpec, optionId: string, via: Via, inputId: string): Question | Rejection {
  if (!(spec.options ?? []).includes(optionId)) return 'option_not_bound'
  if (q.finding !== undefined) return 'already_closed'
  if (spec.usesSnapshot && s.candidate.snapshotId === null) return 'snapshot_absent'
  return { ...q, finding: { value: { optionId, via }, inputId } }
}

/** approvedBy 须为可确认的用户；无法确认（含模型、worker）按 self_approval 拒绝 */
function ruleChoice(s: GoalState, q: Question, spec: QuestionSpec, i: RuleInput): Question | Rejection {
  const r = soleRule(s, i.ruleId)
  if (r === undefined || r.version !== i.ruleVersion || r.questionId !== q.ref.questionId || r.questionVersion !== q.ref.version) return 'rule_not_applicable'
  if (i.optionId !== r.approvedOptionId) return 'option_not_bound'
  if (!isUser(r.approvedBy)) return 'self_approval'
  return choose(s, q, spec, i.optionId, { ruleId: r.ruleId, ruleVersion: r.version }, i.inputId)
}

// ---------- 升版与提交 ----------

/**
 * 统一提交：先找出因非 hold 原因失去满足的问题，再对 seeds 及全部下游做一次性升版，
 * 菱形汇合节点只升一次，deps 指向父问题最终版本
 */
function commit(before: GoalState, fx: Effect, id: string, digest: string): Applied {
  const lost = lostSatisfaction(before, fx.mid, fx.seeds)
  const parents = new Set([...fx.seeds, ...lost, ...fx.dropped])
  const targets = new Set([...fx.seeds, ...childrenOf(fx.mid.questions, parents)])
  const { questions, bumped } = applyBumps(fx.mid, targets)
  const stored: Stored = { inputId: id, digest, bumped }
  return { r: 'applied', state: { ...fx.mid, questions, seen: [...fx.mid.seen, stored] }, bumped }
}

/**
 * 真正的失效种子：同一版本上"自身满足"由真变假（证据撤回、冲突、撤销、拒绝等）。
 * 自身满足忽略依赖与 hold：授予与 hold/unhold 从不构成失去满足（§6.2 授予不升版），
 * 祖先 hold 期间的撤回或撤销也不会被掩盖；下游由 childrenOf 沿反向依赖传播。
 * 每个问题只做一次非递归判定，合法的多重菱形不会路径爆炸
 */
function lostSatisfaction(before: GoalState, after: GoalState, skip: ReadonlySet<string>): readonly string[] {
  const prev = new Map(before.questions.map(x => [x.ref.questionId, x]))
  return after.questions.filter(q => {
    const old = prev.get(q.ref.questionId)
    return !skip.has(q.ref.questionId) && old !== undefined && old.ref.version === q.ref.version
      && ownSatisfied(before, old) && !ownSatisfied(after, q)
  }).map(q => q.ref.questionId)
}

/** 自身满足（结论为真）：held 的授予视为仍然有效，依赖状态不参与 */
function ownSatisfied(s: GoalState, q: Question): boolean {
  if (q.lifecycle !== 'active') return false
  const o = q.origin
  if (o.from === 'criterion') return acceptanceStatus(s, q) === 'pass'
  const spec = o.spec
  const granted = spec.permission !== undefined && entryState(s.authority, spec.permission) === 'granted'
  if (spec.kind === 'authorization') return granted
  if (spec.permission !== undefined && !granted) return false
  return satisfiesDep(q, spec.kind === 'tradeoff' ? tradeoffStatus(s, q, spec) : proofStatus(s, q, spec))
}

/** 反向依赖的传递闭包，只含 active 问题 */
function childrenOf(qs: readonly Question[], parents: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  let frontier: ReadonlySet<string> = parents
  while (frontier.size > 0) {
    const current = frontier
    const next = new Set<string>()
    for (const q of qs) {
      const id = q.ref.questionId
      if (q.lifecycle !== 'active' || out.has(id) || !q.deps.some(d => current.has(d.questionId))) continue
      out.add(id)
      next.add(id)
    }
    frontier = next
  }
  return out
}

function applyBumps(s: GoalState, ids: ReadonlySet<string>): { readonly questions: readonly Question[]; readonly bumped: readonly QuestionRef[] } {
  const targets = new Set([...ids].filter(id => findQ(s, id)?.lifecycle === 'active'))
  const versionOf = (id: string): number | undefined => {
    const q = findQ(s, id)
    return q === undefined ? undefined : q.ref.version + (targets.has(id) ? 1 : 0)
  }
  const questions = s.questions.map(q => (targets.has(q.ref.questionId) ? renew(s, q, versionOf) : q))
  const bumped = topoOrder(s.questions, targets).map(q => ({ questionId: q.ref.questionId, version: q.ref.version + 1 }))
  return { questions, bumped }
}

/** 升版：版本加一，清除 finding/evidence/confirmation，deps 刷新为父问题最终版本 */
function renew(s: GoalState, q: Question, versionOf: (id: string) => number | undefined): Question {
  const deps = q.deps.map(d => ({ questionId: d.questionId, version: versionOf(d.questionId) ?? d.version }))
  const base: Question = {
    goalId: q.goalId, ref: { questionId: q.ref.questionId, version: q.ref.version + 1 }, lifecycle: 'active',
    origin: q.origin, deps, goalRevision: s.goal.goalRevision, evidence: []
  }
  return tracksStatement(q) ? { ...base, statementRevision: s.statementRevision } : base
}

function topoOrder(qs: readonly Question[], ids: ReadonlySet<string>): readonly Question[] {
  const pending = qs.filter(q => ids.has(q.ref.questionId))
  const done = new Set<string>()
  const order: Question[] = []
  while (order.length < pending.length) {
    const ready = pending.find(q => !done.has(q.ref.questionId) && q.deps.every(d => !ids.has(d.questionId) || done.has(d.questionId)))
    // 状态无环时 ready 必然存在；防御性地按原顺序收尾
    const pick = ready ?? pending.find(q => !done.has(q.ref.questionId))
    if (pick === undefined) break
    done.add(pick.ref.questionId)
    order.push(pick)
  }
  return order
}

// ---------- 事件 ----------

function eventEffect(s: GoalState, ev: EngineEvent): Effect | Rejection {
  switch (ev.e) {
    case 'snapshot_observed': return onSnapshot(s, ev.candidate)
    case 'goal_revised': return onRevision(s, ev.revision, ev.statementDigest, ev.criteria)
    case 'authority_changed': return onAuthority(s, ev.authority)
    case 'rules_changed': return onRules(s, ev.version, ev.rules)
    case 'question_registered': return onRegister(s, ev.spec, ev.expectedVersion, ev.by)
    case 'question_withdrawn': return onWithdraw(s, ev.target, ev.by)
    case 'evidence_retracted': return onRetract(s, ev.target, ev.ref, ev.adapter)
    case 'reopen': return onReopen(s, ev.target)
  }
}

/** kind 由类型保证为 combined_final；observation 必须严格递增 */
function onSnapshot(s: GoalState, c: Candidate): Effect | Rejection {
  if (c.observation <= s.candidate.observation) return 'stale_event'
  const changed = c.snapshotId !== s.candidate.snapshotId || c.measurementDigest !== s.candidate.measurementDigest
  const candidate: Candidate = { observation: c.observation, snapshotId: c.snapshotId, measurementDigest: c.measurementDigest }
  const seeds = changed ? idsOf(s.questions.filter(q => q.lifecycle === 'active' && snapshotBound(q))) : new Set<string>()
  return effect({ ...s, candidate }, seeds)
}

function onRevision(s: GoalState, revision: number, statementDigest: string, criteria: readonly Criterion[]): Effect | Rejection {
  if (revision !== s.goal.goalRevision + 1) return 'stale_event'
  if (!validCriteria(criteria)) return 'invalid_criteria'
  const mark = highWaterViolation(s, criteria)
  if (mark !== undefined) return mark
  const goal: GoalRef = { goalId: s.goal.goalId, goalRevision: revision }
  const statementChanged = statementDigest !== s.statementDigest
  const statementRevision = statementChanged ? revision : s.statementRevision
  const seeds = new Set<string>()
  const dropped = new Set<string>()
  const revised = s.questions.map((q): Question => {
    const id = q.ref.questionId
    const o = q.origin
    if (o.from === 'registered') {
      if (statementChanged && o.spec.usesStatement && q.lifecycle === 'active') seeds.add(id)
      return q
    }
    const c = criteria.find(x => x.criterionId === o.criterionId)
    if (c === undefined) {
      if (q.lifecycle === 'active') dropped.add(id)
      return { ...q, lifecycle: 'withdrawn' }
    }
    // 保留或重新加入的验收问题一律升版，旧证据与确认不沿用
    seeds.add(id)
    return { ...q, lifecycle: 'active', origin: { from: 'criterion', criterionId: c.criterionId, criterionVersion: c.version } }
  })
  const known = idsOf(s.questions)
  const created = criteria.filter(c => !known.has(ACC_PREFIX + c.criterionId)).map(c => acceptanceQuestion(goal, statementRevision, c))
  return effect({ ...s, goal, statementDigest, statementRevision, criteria, questions: [...revised, ...created] }, seeds, dropped)
}

/**
 * 高水位取自状态中（含已撤回）验收问题的 origin.criterionVersion。
 * 低于高水位为 invalid_criteria；等于高水位但内容变化为 stale_event；
 * 被删除准则以相同版本重新加入无从比较内容，按 invalid_criteria 拒绝（失败即关闭）
 */
function highWaterViolation(s: GoalState, criteria: readonly Criterion[]): Rejection | undefined {
  const marks = criteria.map(c => ({ c, q: findQ(s, ACC_PREFIX + c.criterionId) }))
  const lowered = marks.some(({ c, q }) => q !== undefined && (q.origin.from === 'registered'
    || c.version < q.origin.criterionVersion || (c.version === q.origin.criterionVersion && q.lifecycle === 'withdrawn')))
  if (lowered) return 'invalid_criteria'
  const rewritten = marks.some(({ c, q }) => q !== undefined && q.origin.from === 'criterion'
    && c.version === q.origin.criterionVersion && !sameCriterion(s.criteria.find(x => x.criterionId === c.criterionId), c))
  return rewritten ? 'stale_event' : undefined
}

function sameCriterion(a: Criterion | undefined, b: Criterion): boolean {
  if (a === undefined || a.criterionId !== b.criterionId || a.version !== b.version || a.required !== b.required) return false
  if (!sameList(a.requiredChecks, b.requiredChecks)) return false
  const ca = a.confirmation
  const cb = b.confirmation
  return ca === 'objective' || cb === 'objective' ? ca === cb : ca.subjectiveBy === cb.subjectiveBy
}

function validCriteria(cs: readonly Criterion[]): boolean {
  return distinct(cs.map(c => c.criterionId)) && cs.every(validCriterion)
}

/** 客观准则必须有检查，避免空检查被当作通过；主观准则必须指定确认人 */
function validCriterion(c: Criterion): boolean {
  const checksOk = distinct(c.requiredChecks) && c.requiredChecks.every(x => x.length > 0)
  const confirmOk = c.confirmation === 'objective' ? c.requiredChecks.length > 0 : c.confirmation.subjectiveBy.length > 0
  return c.criterionId.length > 0 && Number.isInteger(c.version) && c.version >= 1 && checksOk && confirmOk
}

/** 完整权威快照：已回答且其权限失去授予（含条目消失）的问题升版，授权问题经派生失效带动下游 */
function onAuthority(s: GoalState, a: Authority): Effect | Rejection {
  if (a.version <= s.authority.version) return 'stale_event'
  const lostGrant = (p: string): boolean => entryState(s.authority, p) === 'granted' && entryState(a, p) !== 'granted'
  const seeds = idsOf(s.questions.filter(q => {
    const spec = specOf(q)
    return q.lifecycle === 'active' && spec !== undefined && spec.kind !== 'authorization'
      && spec.permission !== undefined && lostGrant(spec.permission) && answered(q)
  }))
  return effect({ ...s, authority: a }, seeds)
}

function onRules(s: GoalState, version: number, rules: readonly Rule[]): Effect | Rejection {
  if (version <= s.rules.version) return 'stale_event'
  const mid: GoalState = { ...s, rules: { version, list: rules } }
  return effect(mid, idsOf(s.questions.filter(q => q.lifecycle === 'active' && closedByStaleRule(mid, q))))
}

/** 依据规则关闭、而该规则已不在表中或已变化的 tradeoff；用户直接关闭的不受影响 */
function closedByStaleRule(s: GoalState, q: Question): boolean {
  const v = q.finding?.value
  if (v === undefined || !('optionId' in v)) return false
  const via = v.via
  return 'ruleId' in via && !ruleApplies(s, q, via.ruleId, via.ruleVersion, v.optionId)
}

function onRegister(s: GoalState, spec: QuestionSpec, expected: number | null, by: string): Effect | Rejection {
  const id = spec.questionId
  if (id.startsWith(ACC_PREFIX) || s.questions.some(q => q.origin.from === 'criterion' && q.ref.questionId === id)) return 'id_collision'
  const old = findQ(s, id)
  if (old === undefined ? expected !== null : expected !== old.ref.version) return 'stale_event'
  const deps = resolveDeps(s, spec)
  if (typeof deps === 'string') return deps
  if (!kindFits(spec)) return 'kind_proof_mismatch'
  if (old === undefined) return effect({ ...s, questions: [...s.questions, registeredQuestion(s, spec, by, deps)] })
  const prev = specOf(old)
  if (prev === undefined) return 'id_collision'
  if (old.lifecycle === 'active') {
    if (weakens(prev, spec)) return 'id_collision'
    if (sameSpec(prev, spec)) return effect(s)
  }
  // 规格变化或恢复已撤回问题：写入新规格与依赖后升版，下游随之刷新
  const revived: Question = { ...old, lifecycle: 'active', origin: { from: 'registered', spec, by }, deps }
  return effect(replaceQ(s, revived), new Set([id]))
}

/** 依赖必须存在且 active，加边后不得成环；解析为各依赖当前版本 */
function resolveDeps(s: GoalState, spec: QuestionSpec): readonly QuestionRef[] | Rejection {
  const ids = [...new Set(spec.dependsOn)]
  const refs: QuestionRef[] = []
  for (const id of ids) {
    const p = findQ(s, id)
    if (p === undefined || p.lifecycle !== 'active') return 'missing_dependency'
    refs.push({ questionId: p.ref.questionId, version: p.ref.version })
  }
  const cyclic = ids.some(id => id === spec.questionId || ancestors(s, id).has(spec.questionId))
  return cyclic ? 'cyclic_dependency' : refs
}

function kindFits(spec: QuestionSpec): boolean {
  if (spec.questionId.length === 0 || !REGISTRABLE.includes(spec.kind)) return false
  if (spec.permission !== undefined && spec.permission.length === 0) return false
  if (spec.kind === 'authorization') return spec.permission !== undefined
  if (spec.kind === 'tradeoff') return spec.options !== undefined && spec.options.length > 0 && distinct(spec.options)
  return spec.expectedChecks.length > 0 && distinct(spec.expectedChecks)
}

/**
 * 重新注册不得削弱已生效的阻塞：impact 不变、scope 不缩小。
 * 另外 permission 不得移除或替换，否则可借重新注册绕过授权（设计未明说，失败即关闭）
 */
function weakens(prev: QuestionSpec, next: QuestionSpec): boolean {
  if (prev.permission !== undefined && next.permission !== prev.permission) return true
  if (prev.impact === 'none') return false
  if (next.impact !== prev.impact) return true
  const ps = prev.scope
  const ns = next.scope
  if (ns === 'goal') return false
  return ps === 'goal' || !ps.intents.every(x => ns.intents.includes(x))
}

function sameSpec(a: QuestionSpec, b: QuestionSpec): boolean {
  return a.questionId === b.questionId && a.kind === b.kind && a.impact === b.impact && sameScope(a.scope, b.scope)
    && sameList(a.dependsOn, b.dependsOn) && sameList(a.expectedChecks, b.expectedChecks)
    && a.usesStatement === b.usesStatement && a.usesSnapshot === b.usesSnapshot && a.permission === b.permission
    && (a.options === undefined) === (b.options === undefined) && sameList(a.options ?? [], b.options ?? [])
}

function sameScope(a: QuestionSpec['scope'], b: QuestionSpec['scope']): boolean {
  return a === 'goal' || b === 'goal' ? a === b : sameList(a.intents, b.intents)
}

/** 事件目标定位与 CAS：不存在或版本不符为 stale_event，已撤回为 withdrawn */
function locate(s: GoalState, target: QuestionRef): Question | Rejection {
  const q = findQ(s, target.questionId)
  if (q === undefined) return 'stale_event'
  if (q.lifecycle === 'withdrawn') return 'withdrawn'
  return q.ref.version === target.version ? q : 'stale_event'
}

/** 验收问题只能经 goal_revised 撤回；有 impact 的问题只能由可确认的用户撤回 */
function onWithdraw(s: GoalState, target: QuestionRef, by: string): Effect | Rejection {
  const q = locate(s, target)
  if (typeof q === 'string') return q
  const spec = specOf(q)
  if (spec === undefined) return 'not_authorized'
  if (spec.impact !== 'none' && !isUser(by)) return 'not_authorized'
  return effect(replaceQ(s, { ...q, lifecycle: 'withdrawn' }), new Set<string>(), new Set([q.ref.questionId]))
}

/** 只有产生该证据的适配器可撤回；剩余证据不再证明 finding 时清除之，回到 open */
function onRetract(s: GoalState, target: QuestionRef, ref: string, adapter: string): Effect | Rejection {
  const q = locate(s, target)
  if (typeof q === 'string') return q
  const hit = q.evidence.find(e => e.ref === ref)
  // 无此证据：可能是迟到或伪造的撤回，失败即关闭
  if (hit === undefined) return 'stale_event'
  if (hit.adapter !== adapter) return 'not_authorized'
  const trimmed: Question = { ...q, evidence: q.evidence.filter(e => e.ref !== ref) }
  return effect(replaceQ(s, dropUnproven(s, trimmed)))
}

function dropUnproven(s: GoalState, q: Question): Question {
  const spec = specOf(q)
  if (spec === undefined || q.finding === undefined || (spec.kind !== 'fact' && spec.kind !== 'hypothesis')) return q
  return proves(spec, eligible(s, q), q.finding.value) ? q : withoutFinding(q)
}

function onReopen(s: GoalState, target: QuestionRef): Effect | Rejection {
  const q = locate(s, target)
  if (typeof q === 'string') return q
  if (kindOf(q) === 'authorization') return 'kind_proof_mismatch'
  return effect(s, new Set([q.ref.questionId]))
}

// ---------- 启动检查 ----------

function staleReasons(s: GoalState, intent: WorkIntent, binding: BranchBinding | undefined): readonly StaleReason[] {
  const out: StaleReason[] = []
  const goalId = s.goal.goalId
  if (intent.goalId !== goalId || (binding !== undefined && binding.goalId !== goalId)) out.push('cross_goal')
  // binding 是否必须存在由 B11 判定；存在时必须与意图逐项一致，基线快照不与候选比较
  if (binding !== undefined && (binding.intentId !== intent.intentId || !sameRef(binding.root, intent.root)
    || binding.goalRevision !== intent.goalRevision)) out.push('branch_mismatch')
  if (intent.goalRevision !== s.goal.goalRevision) out.push('goal_revision')
  if (!refsCurrent(s, [intent.root, ...intent.requires])) out.push('question_version')
  if (intent.statementRevision !== undefined && intent.statementRevision !== s.statementRevision) out.push('statement_revision')
  if (permissionsFor(s, intent).some(p => sinceOf(s.authority, p) > intent.authorityVersion)) out.push('authority_version')
  if (intent.sourceSnapshotId !== undefined && intent.sourceSnapshotId !== s.candidate.snapshotId) out.push('source_snapshot')
  return out
}

/** 引用及其传递 deps 都必须是 active 的当前版本（requires 的传递依赖也一并检查，失败即关闭） */
function refsCurrent(s: GoalState, refs: readonly QuestionRef[]): boolean {
  const visited = new Set<string>()
  const ok = (r: QuestionRef): boolean => {
    const q = findQ(s, r.questionId)
    if (q === undefined || q.lifecycle !== 'active' || q.ref.version !== r.version) return false
    if (visited.has(r.questionId)) return true
    visited.add(r.questionId)
    return q.deps.every(ok)
  }
  return refs.every(ok)
}

function startScope(q: Question): QuestionSpec['scope'] | undefined {
  const spec = specOf(q)
  return q.lifecycle === 'active' && spec !== undefined && spec.impact === 'start' ? spec.scope : undefined
}

function isGlobalStart(q: Question): boolean {
  return startScope(q) === 'goal'
}

function isStartFor(q: Question, intentId: string): boolean {
  const scope = startScope(q)
  return scope !== undefined && scope !== 'goal' && scope.intents.includes(intentId)
}

/** 引擎自行推导涉及的权限：root、requires、start 问题及它们的传递依赖，意图不能缩小 */
function permissionsFor(s: GoalState, intent: WorkIntent): readonly string[] {
  const starts = s.questions.filter(q => isGlobalStart(q) || isStartFor(q, intent.intentId)).map(q => q.ref.questionId)
  const ids = closureIds(s, [intent.root.questionId, ...intent.requires.map(r => r.questionId), ...starts])
  return [...ids].flatMap(id => {
    const q = findQ(s, id)
    const perm = q === undefined ? undefined : specOf(q)?.permission
    return perm === undefined ? [] : [perm]
  })
}

function blockersOf(s: GoalState, intent: WorkIntent): readonly Blocker[] {
  const ctx: Ctx = { actor: intent.actor }
  const derive = deriver(s, ctx)
  const rootId = intent.root.questionId
  const root = findQ(s, rootId)
  const found = new Map<string, Blocker>()
  const add = (q: Question, status: Status, targeted: boolean): void => {
    if (!found.has(q.ref.questionId)) found.set(q.ref.questionId, { question: q.ref, status, targeted, actionable: status === 'open' })
  }
  // 定向：requires 与 root 的传递依赖，要求结论为真；root 本身不算答案阻塞
  const pathIds = new Set([...intent.requires.map(r => r.questionId), ...ancestors(s, rootId)])
  for (const id of pathIds) {
    const q = findQ(s, id)
    if (q === undefined || id === rootId) continue
    const st = derive(q)
    if (!satisfiesDep(q, st)) add(q, st, true)
  }
  // 定向：root 若带 permission，必须有效授予
  const perm = root === undefined ? undefined : specOf(root)?.permission
  if (root !== undefined && perm !== undefined) {
    const p = permState(s.authority, perm, intent.actor)
    if (p !== 'granted') add(root, kindOf(root) === 'authorization' ? p : usageStatus(p), true)
  }
  // 定向：作用于本意图的 start 义务；全局：goal 范围的 start 义务；解决该问题本身的工作不被它阻塞
  for (const q of s.questions) {
    if (q.ref.questionId === rootId) continue
    const targeted = isStartFor(q, intent.intentId)
    if (!targeted && !isGlobalStart(q)) continue
    const st = derive(q)
    if (!satisfiesObligation(st)) add(q, st, targeted)
  }
  return [...found.values()]
}

// ---------- 交付缺口 ----------

function gap(q: Question, missing: string, nextCheck: string): Gap {
  return { question: q.ref, missing, nextCheck }
}

function candidateLabel(s: GoalState): string {
  return `candidate ${s.candidate.snapshotId ?? 'none'} (measurement ${s.candidate.measurementDigest})`
}

/** 交付缺口只含未 pass 的必需验收与未满足的 delivery 已注册问题；start-only 义务由 startCheck 阻塞，不计入（§7） */
function gapsOf(s: GoalState, q: Question, derive: Derive): readonly Gap[] {
  const st = derive(q)
  const o = q.origin
  if (o.from === 'criterion') {
    const c = criterionOf(s, q)
    return c !== undefined && c.required && st !== 'pass' ? acceptanceGaps(s, q, c, st) : []
  }
  if (o.spec.impact !== 'delivery' || satisfiesObligation(st)) return []
  return registeredGaps(s, q, o.spec, st, derive)
}

function acceptanceGaps(s: GoalState, q: Question, c: Criterion, st: Status): readonly Gap[] {
  if (st === 'awaiting_snapshot') return [gap(q, 'candidate_snapshot', 'wait for a combined_final candidate snapshot')]
  const ev = eligible(s, q)
  const checks = c.requiredChecks.flatMap(ch => checkGap(s, q, ch, tally(ev, ch)))
  const conf = confirmationGap(q, c)
  const all = conf === undefined ? checks : [...checks, conf]
  return all.length > 0 ? all : [gap(q, st, `resolve ${st} state on ${candidateLabel(s)}`)]
}

function checkGap(s: GoalState, q: Question, ch: string, t: Tally): readonly Gap[] {
  if (t.pass && t.fail) return [gap(q, ch, `conflicting ${ch} results: retract the faulty run, observe a new candidate, or reopen`)]
  if (t.fail) return [gap(q, ch, `${ch} failed: fix and observe a new candidate, revise the criterion, or reopen`)]
  return t.pass ? [] : [gap(q, ch, `run ${ch} on ${candidateLabel(s)}`)]
}

function confirmationGap(q: Question, c: Criterion): Gap | undefined {
  if (c.confirmation === 'objective') return undefined
  const by = c.confirmation.subjectiveBy
  const cf = q.confirmation
  if (cf === undefined || cf.userId !== by) return gap(q, 'confirmation', `confirmation by ${by}`)
  return cf.pass ? undefined : gap(q, 'confirmation', `confirmation by ${by} was negative: observe a new candidate, revise the criterion, or reopen`)
}

function registeredGaps(s: GoalState, q: Question, spec: QuestionSpec, st: Status, derive: Derive): readonly Gap[] {
  if (st === 'waiting_dependency') return dependencyGaps(s, q, derive)
  if (st === 'awaiting_snapshot') return [gap(q, 'candidate_snapshot', 'wait for a combined_final candidate snapshot')]
  if (spec.permission !== undefined && (spec.kind === 'authorization' || st === 'held' || st === 'refused' || st === 'revoked')) {
    return [gap(q, `permission:${spec.permission}`, `obtain an effective grant of ${spec.permission} in the authority record`)]
  }
  if (spec.kind === 'tradeoff') return [gap(q, 'choice', `choose one of: ${(spec.options ?? []).join(', ')}`)]
  if (st === 'conflict') return [gap(q, 'conflict', 'retract the faulty run, observe a new candidate, or reopen')]
  const ev = eligible(s, q)
  const missing = spec.expectedChecks.filter(ch => !ev.some(e => e.check === ch))
  const where = spec.usesSnapshot ? ` on ${candidateLabel(s)}` : ''
  if (missing.length > 0) return missing.map(ch => gap(q, ch, `run ${ch}${where}`))
  return [gap(q, 'finding', 'submit a finding consistent with the complete evidence set')]
}

function dependencyGaps(s: GoalState, q: Question, derive: Derive): readonly Gap[] {
  const gaps = q.deps.flatMap(d => {
    const p = findQ(s, d.questionId)
    if (p === undefined || p.lifecycle === 'withdrawn') return [gap(q, `dependency:${d.questionId}`, '依赖已撤回，请恢复或重新注册')]
    const ok = p.ref.version === d.version && satisfiesDep(p, derive(p))
    return ok ? [] : [gap(q, `dependency:${d.questionId}`, `advance or restore dependency ${d.questionId}`)]
  })
  return gaps.length > 0 ? gaps : [gap(q, 'dependency', 'advance dependencies')]
}
