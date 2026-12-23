
# B10 目标与问题契约设计

## 1 范围与定位

B10 是新增的纯 TypeScript 核心模块，只含类型、纯函数签名和离线测试。它不改动现有的 Task、Ticket、作者与审阅执行器、派发、存储和权限。旧 Ticket 照常对快照做独立审阅，ready 只表示该子流程通过，needs_human 保持暂停，cancelled 仍是终态。B10 不读取 Ticket。B11 的适配层可以把 ready 的 Ticket 转成一条 check 为 `independent_review` 的普通证据，但它不能单独让任何标准通过。needs_human 和 cancelled 的 Ticket 不产生证据。

本模块假定只有一个本地引擎负责写入。B10 把状态和输入映射成新状态或拒绝，不做 I/O，也不做路由。本文是作者设计，没有核对仓库，接口落点需要 Codex 对照代码确认。

## 2 证明、信任与下游

| 类别 | 内容 |
|---|---|
| B10 证明 | 版本一致、行为者有权限、问题类型与答案类型匹配、hold 生效、证据覆盖 `requiredChecks`、绑定的是最终合并快照且测量条件一致、判定没有过期 |
| B10 信任的输入 | `Evidence.trusted` 标志、快照的 `inputsDigest`、行为者身份、`receivedAt` 时钟、`contentDigest` |
| B11 | 原子去重、持久化、Run 生命周期、`storageVersion` |
| B12 | 意图过期后的恢复 |
| B14 | 可信探针（只有它能把 `trusted` 置为 true）、最终交付评估 |

## 3 身份与版本

`goalId` 永远不变，`userRevision` 只在用户修订目标时递增。`questionId` 在问题的整个生命周期内不变。`questionVersion` 在内容改变、撤权后重开或者出现新最终快照后重开时递增。`authorityVersion` 在批准规则或撤销授权时递增。`storageVersion` 属于 B11，B10 只透传，从不比较。这几种版本互不替代，存储版本相同并不说明问题版本相同。

## 4 接口增量

```ts
// proposed: core/b10/goalQuestion.ts — declarations only, pure, no I/O
export type GoalId = `goal:${string}`;
export type QuestionId = `q:${string}`;
export type CriterionId = `crit:${string}`;
export type InputId = `in:${string}`;
export type EvidenceId = `ev:${string}`;
export type SnapshotId = `snap:${string}`;
export type IntentId = `intent:${string}`;
export type RunId = `run:${string}`;
export type RuleId = `rule:${string}`;
export type PathId = `path:${string}`;
export type UserId = `user:${string}`;
export type ActorId = UserId | `agent:${string}` | `probe:${string}` | "engine";

export type QuestionKind = "fact" | "hypothesis" | "tradeoff" | "authorization" | "acceptance";
export type Impact = "start" | "delivery";
/** absent mode on WorkIntent = direct action */
export type CollaborationMode = "author_reviewer" | "independent_parallel";

export interface QuestionRef { readonly questionId: QuestionId; readonly questionVersion: number }
export interface VersionBasis {
  readonly goalRevision: number;
  readonly questionVersion: number;
  readonly authorityVersion: number;
}
/** owned by B11, carried opaquely, never compared by B10 */
export interface StorageVersion { readonly opaque: string }

export interface MeasurementConditions {
  readonly environment: string;
  readonly dataset: string;
  readonly tolerance?: string;
}

export interface Criterion {
  readonly criterionId: CriterionId;
  readonly required: boolean;
  readonly statement: string;
  readonly requiredChecks: readonly [string, ...string[]];
  readonly measurement: MeasurementConditions;
  readonly method:
    | { readonly kind: "objective" }
    | { readonly kind: "subjective"; readonly confirmer: UserId };
}

export interface Hold { readonly holdId: string; readonly scope: GoalId | QuestionId; readonly setBy: UserId }

export interface Goal {
  readonly goalId: GoalId;
  readonly userRevision: number;
  readonly statement: string;
  readonly criteria: readonly Criterion[];
  readonly holds: readonly Hold[];
  // intentionally no `mode`
}

export interface Provenance {
  readonly inputId: InputId;
  readonly actor: ActorId;
  readonly ruleId?: RuleId;
  readonly basis: VersionBasis;
  readonly evidence: readonly EvidenceId[];
  readonly receivedAt: string;
}

export interface TradeoffOption { readonly optionId: string; readonly summary: string }

export interface CriterionVerdict {
  readonly criterionId: CriterionId;
  readonly outcome: "pass" | "fail";
  readonly question: QuestionRef;
  readonly goalRevision: number;
  readonly snapshotId: SnapshotId;
  readonly inputsDigest: string;
  readonly measurement: MeasurementConditions;
  readonly evidence: readonly EvidenceId[];
  readonly confirmation:
    | { readonly kind: "objective" }
    | { readonly kind: "subjective"; readonly confirmedBy: UserId };
}

export type Resolution =
  | { readonly kind: "fact"; readonly value: string }
  | { readonly kind: "hypothesis"; readonly outcome: "supported" | "refuted" }
  | { readonly kind: "option_chosen"; readonly optionId: string }
  | { readonly kind: "granted"; readonly scope: string }
  | { readonly kind: "refused" }
  | { readonly kind: "verdict"; readonly verdict: CriterionVerdict }
  | { readonly kind: "superseded"; readonly byGoalRevision: number };

export interface Question {
  readonly ref: QuestionRef;
  readonly goalId: GoalId;
  readonly kind: QuestionKind;
  readonly prompt: string;
  readonly goalImpact: Impact | "none";
  readonly dependsOn: readonly { readonly on: QuestionId; readonly impact: Impact }[];
  readonly criterionId?: CriterionId;           // acceptance only
  readonly options?: readonly TradeoffOption[]; // tradeoff only
  readonly topic?: string;                      // tradeoff rule matching
  readonly state:
    | { readonly status: "open" }
    | { readonly status: "closed"; readonly resolution: Resolution; readonly provenance: Provenance };
  readonly raisedBy: Provenance;
}

export interface Grant {
  readonly grantId: string;
  readonly scope: string;
  readonly from: QuestionRef;
  readonly grantedBy: UserId;
  readonly revokedAtAuthorityVersion?: number;
}
export interface ApprovedRule {
  readonly ruleId: RuleId;
  readonly approvedBy: UserId;
  readonly goalId: GoalId;
  readonly goalRevision: number;
  readonly topic: string;
  readonly chooseOptionId: string;
  readonly revoked: boolean;
}
export interface AuthorityState {
  readonly authorityVersion: number;
  readonly grants: readonly Grant[];
  readonly rules: readonly ApprovedRule[];
}

export interface Evidence {
  readonly evidenceId: EvidenceId;
  readonly check: string;
  readonly outcome: "pass" | "fail";
  readonly snapshotId: SnapshotId;
  readonly inputsDigest: string;
  readonly measurement: MeasurementConditions;
  readonly producedBy: ActorId;
  readonly trusted: boolean; // set true only by B14 trusted-probe adapter
  readonly runId?: RunId;
}
export interface CandidateSnapshot {
  readonly snapshotId: SnapshotId;
  readonly goalId: GoalId;
  readonly goalRevision: number;
  readonly kind: "partial" | "final_combined";
  readonly fromRuns: readonly RunId[];
  readonly inputsDigest: string;
}

/** root branch is bound to one versioned question */
export interface RootBranchBinding { readonly branchRoot: string; readonly question: QuestionRef }
export interface WorkIntent {
  readonly intentId: IntentId;
  readonly binding: RootBranchBinding;
  readonly mode?: CollaborationMode;
}
/** owned by B11, read-only here */
export interface RunRef {
  readonly runId: RunId;
  readonly intentId: IntentId;
  readonly status: "running" | "finished" | "cancelled";
}

interface InputBase {
  readonly inputId: InputId;
  readonly contentDigest: string;
  readonly actor: ActorId;
  readonly receivedAt: string;
}
export type EngineInput =
  | (InputBase & {
      readonly type: "answer";
      readonly target: QuestionRef;
      readonly basis: VersionBasis;
      readonly resolution: Resolution;
      readonly evidence: readonly EvidenceId[];
      readonly ruleId?: RuleId;
    })
  | (InputBase & {
      readonly type: "raise_question";
      readonly basis: VersionBasis;
      readonly question: Omit<Question, "ref" | "state" | "raisedBy">;
    })
  | (InputBase & {
      readonly type: "revise_goal";
      readonly actor: UserId;
      readonly expectedRevision: number;
      readonly statement: string;
      readonly criteria: readonly Criterion[];
    })
  | (InputBase & { readonly type: "set_hold" | "release_hold"; readonly actor: UserId; readonly hold: Hold })
  | (InputBase & {
      readonly type: "approve_rule";
      readonly actor: UserId;
      readonly expectedAuthorityVersion: number;
      readonly rule: ApprovedRule;
    })
  | (InputBase & {
      readonly type: "revoke";
      readonly actor: UserId;
      readonly expectedAuthorityVersion: number;
      readonly target: { readonly grantId: string } | { readonly ruleId: RuleId };
    })
  | (InputBase & { readonly type: "snapshot_observed"; readonly actor: "engine"; readonly snapshot: CandidateSnapshot });

export interface EngineState {
  readonly goal: Goal;
  readonly questions: Readonly<Partial<Record<QuestionId, Question>>>;
  readonly authority: AuthorityState;
  /** inputId -> contentDigest; semantic dedupe only, atomicity is B11 */
  readonly applied: Readonly<Partial<Record<InputId, string>>>;
  readonly storageVersion?: StorageVersion;
}

export type RejectCode =
  | "invalid_criteria" | "unknown_ref" | "id_conflict" | "hold_active" | "stale_basis"
  | "already_closed" | "wrong_kind" | "not_authorized" | "criteria_immutable"
  | "rule_not_applicable" | "authority_revoked" | "dependency_open"
  | "insufficient_evidence" | "snapshot_not_final" | "measurement_mismatch";

export interface Invalidation {
  readonly question: QuestionRef; // the superseded ref
  readonly reason: "goal_revised" | "authority_revoked" | "snapshot_changed";
}
export interface Blocker {
  readonly question: QuestionRef;
  readonly impact: Impact;
  readonly reason: "unanswered" | "refused" | "hold" | "failed" | "stale_verdict" | "dependency_open";
}

export type ApplyResult =
  | { readonly ok: true; readonly duplicate: false; readonly state: EngineState; readonly invalidated: readonly Invalidation[] }
  | { readonly ok: true; readonly duplicate: true; readonly state: EngineState }
  | { readonly ok: false; readonly code: RejectCode; readonly detail: string };

export interface EvalContext { readonly evidence: readonly Evidence[]; readonly snapshot?: CandidateSnapshot }

export declare function createGoal(input: {
  readonly inputId: InputId; readonly actor: UserId; readonly goalId: GoalId;
  readonly statement: string; readonly criteria: readonly Criterion[]; readonly receivedAt: string;
}): { readonly ok: true; readonly state: EngineState } | { readonly ok: false; readonly code: "invalid_criteria"; readonly detail: string };
export declare function applyInput(state: EngineState, input: EngineInput, ctx: EvalContext): ApplyResult;
export declare function deriveBlockers(state: EngineState, snapshot?: CandidateSnapshot): readonly Blocker[];
export declare function canStartGoal(state: EngineState): boolean;
export declare function canStartIntent(state: EngineState, intent: WorkIntent):
  { readonly ok: true } | { readonly ok: false; readonly code: "stale_basis" | "hold_active" | "dependency_open"; readonly blockers: readonly Blocker[] };
export declare function isVerdictCurrent(state: EngineState, verdict: CriterionVerdict, snapshot: CandidateSnapshot): boolean;
/** structural precondition only; final evaluation is B14 */
export declare function structurallyDeliverable(state: EngineState, snapshot: CandidateSnapshot):
  { readonly ok: true } | { readonly ok: false; readonly blockers: readonly Blocker[] };

// ---- shared policy input for E01 (choose paths) and C01 (collaborate vs direct) ----
export interface Gap {
  readonly criterionId: CriterionId;
  readonly missingChecks: readonly string[];
  readonly untrustedChecks: readonly string[];
}
export interface Contributor {
  readonly actor: ActorId;
  readonly independenceGroup: string;
  readonly evidence: readonly EvidenceId[];
}
export interface PathOption {
  readonly pathId: PathId;
  readonly binding: RootBranchBinding;
  readonly coversChecks: readonly string[];
  readonly estimatedCost: { readonly tokens: number; readonly runs: number };
}
export interface PolicyInputV1 {
  readonly schema: "b10.policy-input";
  readonly schemaVersion: 1;
  readonly goal: { readonly goalId: GoalId; readonly userRevision: number };
  readonly authorityVersion: number;
  readonly question: QuestionRef & { readonly kind: QuestionKind };
  readonly snapshot?: { readonly snapshotId: SnapshotId; readonly kind: CandidateSnapshot["kind"]; readonly inputsDigest: string };
  readonly evidence: readonly Evidence[];
  readonly gaps: readonly Gap[];
  readonly remainingBudget: { readonly tokens: number; readonly runs: number; readonly wallClockMs: number };
  readonly contributors: readonly Contributor[];
  readonly paths: readonly PathOption[];
}
export interface E01Output { readonly policy: "E01"; readonly basedOn: QuestionRef; readonly chosen: readonly PathId[] }
export interface C01Output {
  readonly policy: "C01";
  readonly basedOn: QuestionRef;
  readonly decision: { readonly kind: "direct_action" } | { readonly kind: "collaborate"; readonly mode: CollaborationMode };
}
export type E01Policy = (input: PolicyInputV1) => E01Output; // advisory, pure
export type C01Policy = (input: PolicyInputV1) => C01Output; // advisory, pure

// criterion crit:refund-reconciled requires
// ["row_count_match", "per_refund_amount_match", "audit_trail_complete"]
export const fixtureRefundAuditV1 = {
  schema: "b10.policy-input",
  schemaVersion: 1,
  goal: { goalId: "goal:refund-audit", userRevision: 2 },
  authorityVersion: 4,
  question: { questionId: "q:accept:crit:refund-reconciled", questionVersion: 3, kind: "acceptance" },
  snapshot: { snapshotId: "snap:c7", kind: "final_combined", inputsDigest: "sha256:9f1e" },
  evidence: [
    {
      evidenceId: "ev:rows", check: "row_count_match", outcome: "pass",
      snapshotId: "snap:c7", inputsDigest: "sha256:9f1e",
      measurement: { environment: "staging-ro", dataset: "refunds-2026-11" },
      producedBy: "probe:ledger", trusted: true,
    },
    {
      evidenceId: "ev:amount-agent", check: "per_refund_amount_match", outcome: "pass",
      snapshotId: "snap:c7", inputsDigest: "sha256:9f1e",
      measurement: { environment: "staging-ro", dataset: "refunds-2026-11" },
      producedBy: "agent:author-1", trusted: false, runId: "run:r12",
    },
  ],
  gaps: [{
    criterionId: "crit:refund-reconciled",
    missingChecks: ["audit_trail_complete"],
    untrustedChecks: ["per_refund_amount_match"],
  }],
  remainingBudget: { tokens: 120000, runs: 3, wallClockMs: 1800000 },
  contributors: [
    { actor: "agent:author-1", independenceGroup: "ig:author", evidence: ["ev:amount-agent"] },
    { actor: "probe:ledger", independenceGroup: "ig:trusted-probe", evidence: ["ev:rows"] },
  ],
  paths: [
    {
      pathId: "path:probe-amounts",
      binding: { branchRoot: "root:refund-audit@c7", question: { questionId: "q:accept:crit:refund-reconciled", questionVersion: 3 } },
      coversChecks: ["per_refund_amount_match"],
      estimatedCost: { tokens: 20000, runs: 1 },
    },
    {
      pathId: "path:build-audit-trail",
      binding: { branchRoot: "root:refund-audit@c7", question: { questionId: "q:accept:crit:refund-reconciled", questionVersion: 3 } },
      coversChecks: ["audit_trail_complete"],
      estimatedCost: { tokens: 70000, runs: 2 },
    },
  ],
} as const satisfies PolicyInputV1;
```

## 5 状态迁移规则

`applyInput` 的检查顺序是固定的，依次为去重、引用存在、hold、版本基线、是否已关闭、类型与行为者权限、依赖、证据与快照。任何一项失败都会原样返回旧状态，不记录 `inputId`，也不留下部分写入，结果为 `ok: false` 加一个确定的 `RejectCode`。

| 输入 | 前置条件 | 效果 | 典型失败 |
|---|---|---|---|
| `createGoal` | 至少一条 required 标准，`criterionId` 不重复 | `userRevision=1`，每条 required 标准生成一个 `q:accept:<criterionId>`，版本为 1，`goalImpact="delivery"` | `invalid_criteria` |
| `answer` fact/hypothesis | 基线三项都等于当前值，agent 提交 fact 时必须附证据 | 关闭问题并记录来源，hypothesis 只记 supported 或 refuted，不当作事实使用 | `stale_basis`、`wrong_kind` |
| `answer` tradeoff | 行为者是用户，或者 `ruleId` 指向一条未撤销的规则，且 `goalId`、`goalRevision`、`topic` 都匹配，选项也存在 | 关闭问题，`Provenance.ruleId` 保留规则 | `not_authorized`、`rule_not_applicable` |
| `answer` authorization | 只有用户能答 | granted 生成 Grant。refused 关闭问题但不生成 Grant，若 `goalImpact` 不是 none 就以 refused 原因继续阻塞 | `not_authorized` |
| `answer` acceptance | 快照为 `final_combined` 且 `goalRevision` 一致，证据与快照的 `snapshotId`、`inputsDigest`、`measurement` 一致。判 pass 时，objective 标准要求每个 requiredCheck 都有 trusted 且结果为 pass 的证据，subjective 标准要求行为者是指定确认人 | 记录判定并关闭问题，fail 也会关闭问题，但标准不算通过 | `insufficient_evidence`、`snapshot_not_final`、`measurement_mismatch` |
| `raise_question` | 不能是 acceptance 类型，基线必须是当前值 | 新建 open 问题，可声明 `goalImpact` 为 start | `wrong_kind` |
| `revise_goal` | 用户发起，`expectedRevision` 等于当前修订号 | `userRevision+1`。内容变化的标准对应的问题版本递增并重开，新增的标准生成问题，删除的标准对应问题标记为 superseded | `criteria_immutable`、`stale_basis` |
| `revoke` | 用户发起，`expectedAuthorityVersion` 等于当前值 | `authorityVersion+1`。授权问题版本递增并重开，规则失效 | `stale_basis` |
| `snapshot_observed` | 只能由 engine 提交 | 已有判定的 `inputsDigest` 与新快照不同时，验收问题版本递增并重开 | `unknown_ref` |

普通答案不能修改标准，不能授予权限，不能绕过 hold，也不能恢复已撤销的权限。被撤销的权限只有在用户回答新版本授权问题时才能恢复。agent 想关闭 acceptance 问题必须通过修订目标，而这只有用户能做，所以会被拒绝为 `criteria_immutable`。

## 6 失效、过期、重复与阻塞

失效由版本递增表达。旧的 `QuestionRef` 并不删除，它绑定的意图在 `canStartIntent` 中会返回 `stale_basis`，后续交给 B12 恢复。判定绑定了快照摘要和目标修订号，任何一项变化都会让 `isVerdictCurrent` 返回假，所以旧的 pass 不会用到已变化的输入上。

如果 `inputId` 已出现过且摘要相同，就视为重复，返回 `duplicate: true` 并保持状态不变。摘要不同则拒绝为 `id_conflict`。原子性由 B11 负责。

未答复的阻塞点用一个 open 问题表达，再配合 `goalImpact` 或 `dependsOn.impact`。`deriveBlockers` 给出原因，`canStartGoal` 只看 start 影响。验收问题只影响交付，因此没有争议的目标可以在验收前开始。不同问题上的意图只检查各自的问题和依赖，彼此不加锁，可以并存。只有作用于整个目标的 hold 会暂停全部意图。

## 7 共享夹具与两个策略

根分支通过 `RootBranchBinding` 绑定到一个带版本的问题。`WorkIntent` 表达要做的事，`RunRef` 是实际运行，`CandidateSnapshot` 是运行产出的候选。mode 只能出现在意图上，`Goal` 类型没有这个字段。

`fixtureRefundAuditV1` 同时是 E01 和 C01 的输入。E01 读取 gaps、paths 和剩余预算来挑选路径。C01 读取 contributors 的独立性分组和证据可信度，决定直接执行还是协作。两个策略都只给建议，由引擎把结果变成意图，策略不写状态，也不检查权限。这个夹具里只有行数匹配是可信的，金额核对来自作者本人且不可信，审计轨迹还缺失，所以标准不能通过。

## 8 测试矩阵

| ID | 场景 | 期望 |
|---|---|---|
| P1 | 用两条 required 标准建目标 | 生成两个 v1 验收问题，`canStartGoal` 为真 |
| P2 | 用户回答 tradeoff | 关闭，来源中有用户 |
| P3 | 适用规则回答 tradeoff | 关闭，来源中有 `ruleId` |
| P4 | 用户拒绝授权 | 关闭，不生成 Grant，以 refused 原因阻塞 |
| P5 | 验收 fail | 关闭，标准未通过，交付被阻塞 |
| P6 | 三项 check 都 trusted 且 pass，快照为 final_combined | pass，`structurallyDeliverable` 通过 |
| P7 | 指定确认人做主观确认 | pass |
| P8 | 同 id 同摘要的输入重放 | `duplicate: true`，状态不变 |
| P9 | 两个问题上各有意图 | 都能启动 |
| P10 | 夹具分别交给 E01 和 C01 | 都通过类型检查，`basedOn` 一致，冻结后的输入未被修改 |
| N1 | 退款审计只有行数匹配 | `insufficient_evidence` |
| N2 | 基于 partial 快照判 pass | `snapshot_not_final` |
| N3 | 判 pass 后快照摘要改变 | 判定过期，问题重开，交付被阻塞 |
| N4 | agent 答 authorization | `not_authorized` |
| N5 | agent 不带规则回答 tradeoff | `not_authorized` |
| N6 | 规则已撤销，或目标修订号已变化 | `rule_not_applicable` |
| N7 | 用旧 `questionVersion` 提交答案 | `stale_basis` |
| N8 | hold 期间 agent 提交答案 | `hold_active` |
| N9 | 撤权后用旧版本的 granted 答案恢复 | `stale_basis` |
| N10 | 同 id 不同摘要 | `id_conflict` |
| N11 | 非指定的人做主观确认 | `not_authorized` |
| N12 | 测量条件不一致 | `measurement_mismatch` |
| N13 | 给 `Goal` 加 mode 字段 | `@ts-expect-error` 成立 |

## 9 取舍与未决边界

**取舍一。** 我选择基线版本必须严格相等，不做自动合并。这样实现简单、可证明，旧答案也无法渗入新状态，代价是修订目标后所有判定都要重做，重试次数会变多。

**取舍二。** `trusted` 作为外部输入，B10 不自行验证。这样能保持模块纯净，并把信任集中到 B14，但如果适配层出错，B10 会把错误标志当真。

**未决一。** 指定确认人长期不可用时，是否允许用户转让确认权，目前没有定义。

**未决二。** 规则只在同一个目标修订号下有效，这可能过严。是否允许规则跨修订继续生效，需要用户决定。

**未决三。** 预算的单位和扣减由谁负责还没有归属，夹具里的数值只是只读快照。
