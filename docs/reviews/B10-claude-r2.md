# B10 目标与问题契约设计 · 第二版

## 1 范围与边界

本版只新增纯模块 `src/core/goal.ts` 和离线测试 `test/goal.test.ts`。Task、Ticket、执行器、派发、存储和权限模块都不改，本设计也不申请修改旧模块的权限。单一本地引擎是唯一的写入者。

B10 只证明一件事。在给定可信输入的前提下，状态迁移是正确的。可信输入的外部校验、原子去重、持久化和运行由 B11 负责，恢复由 B12 负责，可信探针和最终就绪判定由 B14 负责。B10 算出的交付缺口为空，只是 B14 判定就绪的必要条件，并不充分。

旧 Ticket 的 ready 只说明某个快照的独立评审子流程通过了。它可以作为证据被引用，但不能直接让准则通过。needs_human 仍然保持暂停，cancelled 仍然是终态。

## 2 契约

```ts
// src/core/goal.ts 提议声明，strict + exactOptionalPropertyTypes + noUncheckedIndexedAccess
declare const verified: unique symbol;
/** 只能由引擎外部校验器产出，模型 JSON 无法自带此标记 */
export type Verified<T> = T & { readonly [verified]: true };

export type GoalRef = { readonly goalId: string; readonly goalRevision: number };
export type QuestionRef = { readonly questionId: string; readonly version: number };
export type QuestionKind = "fact" | "hypothesis" | "tradeoff" | "authorization" | "acceptance";
export type Impact = "start" | "delivery" | "none";
export type CollaborationMode = "exploration" | "co_design" | "adversarial_review" | "synthesis";

export interface Criterion {
  readonly criterionId: string;
  readonly version: number;
  readonly required: boolean;
  readonly requiredChecks: readonly string[];
  readonly confirmation: "objective" | { readonly subjectiveBy: string };
}

/** 每个问题只记录自己依赖的字段，不相关的事件不会使它失效 */
export interface Basis {
  readonly statementRevision?: number;
  readonly dependsOn: readonly QuestionRef[];
  readonly criterionVersion?: number;
  readonly authorityVersion?: number;
  readonly candidateSnapshotId?: string;
  readonly measurementDigest?: string;
  readonly inputsDigest: string;
}

export type Outcome =
  | { readonly kind: "fact"; readonly holds: boolean; readonly evidence: readonly string[] }
  | { readonly kind: "hypothesis"; readonly result: "supported" | "refuted"; readonly evidence: readonly string[] }
  | { readonly kind: "tradeoff"; readonly optionId: string }
  | { readonly kind: "authorization"; readonly decision: "granted" | "refused" }
  | { readonly kind: "acceptance"; readonly verdict: "pass" | "fail" | "conflict"; readonly evidence: readonly string[] };

export type QuestionStatus =
  | { readonly s: "open" } | { readonly s: "awaiting_snapshot" } | { readonly s: "withdrawn" }
  | { readonly s: "stale"; readonly previous: Outcome }
  | { readonly s: "closed"; readonly outcome: Outcome; readonly basis: Basis; readonly sourceInputId: string };

export interface Question {
  readonly goalId: string;
  readonly ref: QuestionRef;
  readonly kind: QuestionKind;
  readonly impact: Impact;
  readonly scope: "goal" | { readonly intents: readonly string[] };
  readonly criterionId?: string;
  readonly permission?: string;
  readonly options?: readonly string[];
  readonly status: QuestionStatus;
}

export interface InputEnvelope { readonly inputId: string; readonly goal: GoalRef; readonly target: QuestionRef; readonly basis: Basis }
export type TrustedInput = Verified<InputEnvelope & (
  | { readonly source: "engine_probe"; readonly outcome: Outcome }
  | { readonly source: "user"; readonly userId: string; readonly outcome: Outcome }
  | { readonly source: "rule"; readonly ruleId: string; readonly ruleVersion: number; readonly approvedOptionId: string; readonly outcome: Outcome }
)>;
/** 不可信，只能保存和引用，类型上无法传给 applyInput */
export interface ModelClaim { readonly inputId: string; readonly target: QuestionRef; readonly text: string; readonly cites: readonly string[] }

export type EngineEvent = Verified<
  | { readonly e: "snapshot_observed"; readonly snapshotId: string | null; readonly measurementDigest: string }
  | { readonly e: "goal_revised"; readonly goal: GoalRef; readonly statementDigest: string; readonly criteria: readonly Criterion[] }
  | { readonly e: "authority_changed"; readonly version: number; readonly holds: readonly string[]; readonly revoked: readonly string[] }
  | { readonly e: "reopen"; readonly target: QuestionRef; readonly byUser: string }
>;

export interface WorkIntent {
  readonly intentId: string;
  readonly goal: GoalRef;
  readonly root: QuestionRef;
  readonly requires: readonly QuestionRef[];
  readonly mode?: CollaborationMode; // 缺省即 none，表示直接动作
}
export interface BranchBinding {
  readonly branchId: string; readonly intentId: string; readonly root: QuestionRef;
  readonly runId?: string; readonly sourceSnapshotId: string; readonly goalRevision: number;
}

export interface GoalState {
  readonly goal: GoalRef;
  readonly statementDigest: string;
  readonly criteria: readonly Criterion[];
  readonly questions: readonly Question[];
  readonly currentSnapshotId: string | null;
  readonly measurementDigest: string;
  readonly authority: { readonly version: number; readonly holds: readonly string[]; readonly revoked: readonly string[] };
  readonly seenInputs: readonly { readonly inputId: string; readonly digest: string }[];
}
export interface Gap { readonly question: QuestionRef; readonly missing: string; readonly nextCheck: string }
export type Rejection = "cross_goal" | "stale_revision" | "stale_version" | "conflicting_duplicate"
  | "basis_mismatch" | "kind_proof_mismatch" | "option_not_bound" | "authority_held_or_revoked" | "snapshot_absent";
export type Applied =
  | { readonly r: "applied"; readonly state: GoalState; readonly staled: readonly QuestionRef[] }
  | { readonly r: "duplicate" } | { readonly r: "rejected"; readonly reason: Rejection };

export declare function createGoal(goal: GoalRef, statementDigest: string, criteria: readonly Criterion[]): GoalState;
export declare function applyInput(s: GoalState, i: TrustedInput): Applied;
export declare function applyEvent(s: GoalState, ev: EngineEvent): Applied;
export declare function startBlockers(s: GoalState, intent: WorkIntent): readonly QuestionRef[];
export declare function deliveryGaps(s: GoalState): readonly Gap[];

/** 引擎生成的只读投影，E01 与 C01 读取同一份，都不能写入状态 */
export interface PolicyView {
  readonly viewVersion: number;
  readonly goal: GoalRef;
  readonly authorityVersion: number;
  readonly policies: readonly { readonly id: "E01" | "C01"; readonly version: number }[];
  readonly candidateSnapshotId: string | null;
  readonly questions: readonly { readonly ref: QuestionRef; readonly kind: QuestionKind;
    readonly state: "open" | "awaiting_snapshot" | "stale" | "closed" | "granted" | "refused" }[];
  readonly branches: readonly BranchBinding[];
  readonly contributors: readonly { readonly id: string; readonly role: "author" | "reviewer" | "user"; readonly authored: readonly string[] }[];
  readonly evidence: readonly { readonly ref: string; readonly question: QuestionRef; readonly snapshotId: string; readonly check: string }[];
  readonly gaps: readonly Gap[];
  readonly budget: { readonly remainingNetOfReserve: number; readonly unit: "usd" };
  readonly paths: readonly { readonly pathId: string; readonly requires: readonly QuestionRef[]; readonly estCost: number }[];
}

export const sharedView = {
  viewVersion: 3,
  goal: { goalId: "g-refund", goalRevision: 2 },
  authorityVersion: 5,
  policies: [{ id: "E01", version: 1 }, { id: "C01", version: 1 }],
  candidateSnapshotId: "snap-17",
  questions: [
    { ref: { questionId: "q-acc-refund", version: 2 }, kind: "acceptance", state: "open" },
    { ref: { questionId: "q-auth-prod", version: 1 }, kind: "authorization", state: "refused" },
    { ref: { questionId: "q-auth-replica", version: 1 }, kind: "authorization", state: "granted" },
  ],
  branches: [{ branchId: "b-1", intentId: "i-impl", root: { questionId: "q-acc-refund", version: 2 },
    runId: "run-9", sourceSnapshotId: "snap-17", goalRevision: 2 }],
  contributors: [{ id: "m-a", role: "author", authored: ["snap-17"] }, { id: "m-b", role: "reviewer", authored: [] }],
  evidence: [{ ref: "ev-17-rows", question: { questionId: "q-acc-refund", version: 2 }, snapshotId: "snap-17", check: "row_count" }],
  gaps: [{ question: { questionId: "q-acc-refund", version: 2 }, missing: "amount_reconcile",
    nextCheck: "on replica, compare amount per refund_id against audit table" }],
  budget: { remainingNetOfReserve: 40, unit: "usd" },
  paths: [
    { pathId: "P1", requires: [{ questionId: "q-auth-prod", version: 1 }], estCost: 10 },
    { pathId: "P2", requires: [{ questionId: "q-auth-replica", version: 1 }], estCost: 25 },
  ],
} as const satisfies PolicyView;
```

## 3 身份与绑定

`goalId` 始终不变。`goalRevision` 只在用户修订目标时增加。问题由 `questionId` 和单调递增的 `version` 共同标识，版本号永不复用。删除一条准则时，对应问题转为 withdrawn。之后重新加入这条准则，沿用原 id，并取下一个版本号。`authorityVersion` 来自外部权限记录。存储版本属于 B11，不进入本契约。

下面四种绑定彼此独立。
- 分支的根绑定一个带版本的问题。
- 意图声明自己依赖哪些问题。
- `runId` 由 B11 分配。
- 候选快照由引擎观察得到。

`mode` 只出现在意图上，从不进入目标状态。

## 4 各类问题的证明规则

当前合格证据必须由引擎记录，并且它的目标修订、问题版本、快照和测量条件都与当前状态一致。

| kind | 可关闭来源 | 证明要求 |
|---|---|---|
| fact | engine_probe | 当前合格证据支撑 holds |
| hypothesis | engine_probe | 实验证据给出 supported 或 refuted，未经验证的假设不能关闭阻塞问题 |
| tradeoff | user，或仍然适用且经用户批准的 rule | 规则的 approvedOptionId 必须等于 optionId，并且在 options 内。规则版本未撤销 |
| authorization | user | refused 会关闭问题，但不允许任何动作 |
| acceptance | 客观准则由 engine_probe 给出，主观准则由 subjectiveBy 指定的用户给出 | 绑定当前候选快照和测量条件，requiredChecks 全部覆盖，并且没有冲突 |

模型的说法只能存成 ModelClaim。它引用了证据，也不会因此变成证明。同一快照和测量条件下如果同时出现 pass 和 fail，判定为 conflict，准则不通过，并生成缺口。退款审计准则要求同时具备 row_count 和 amount_reconcile 两项检查，只有行数一致时只会产生一个缺口。

用户授权不算证据，证据也不能授予权限。普通回答不能修改准则，不能授予权限，不能绕过 hold，也不能恢复已撤销的权限。准则只能通过 goal_revised 修改。恢复已撤销的权限，需要外部给出更高 authorityVersion 的新授权。

## 5 迁移规则与失败行为

applyInput 按下面的顺序检查。任何一步失败都直接拒绝，状态不变。
1. goalId 不一致时拒绝为 cross_goal。
2. 修订号不一致时拒绝为 stale_revision。
3. 目标版本不是当前版本，或问题已 withdrawn 时，拒绝为 stale_version。
4. 同一 inputId 摘要相同时返回 duplicate，摘要不同时拒绝为 conflicting_duplicate。
5. basis 与问题当前的依赖字段不一致时，拒绝为 basis_mismatch。快照不是当前快照也属于这一类。
6. 来源不符合第 4 节的规则时，拒绝为 kind_proof_mismatch 或 option_not_bound。
7. 涉及的权限处于 hold 或 revoked 时，拒绝为 authority_held_or_revoked。撤销优先于 hold。
8. 验收问题在当前没有快照时拒绝为 snapshot_absent，问题保持 awaiting_snapshot。

全部通过后，问题转为 closed，并返回被连带置为 stale 的问题列表。

已关闭的问题要重新回答，必须先由事件把它置为 stale，或由用户 reopen。此时版本号加一。根或依赖指向旧版本的意图随之失效，不能再启动运行。

准则失败之后，需要新的快照或新的测量条件把验收问题置为 stale 并升版。引擎随后在新版本上记录这条准则专属的新客观结果。旧的 pass 和旧的 fail 都不能沿用。

## 6 失效、阻塞与并存

每个事件只与相关的依赖字段比较。
- 只修改目标陈述时，只影响填了 statementRevision 的问题。
- 新快照只影响验收问题。
- 父问题升版时，引擎沿 dependsOn 求传递闭包，只把后代置为 stale，无关问题不受影响。

还没有回答的阻塞问题，表现为 open、stale 或 awaiting_snapshot 状态，同时 impact 为 start 或 delivery。startBlockers 只针对单个意图计算。验收问题的 impact 都是 delivery，所以没有争议的目标可以在验收之前开始。可选准则不会产生交付阻塞。

如果意图 X 依赖一个已被拒绝、作用范围只有 X 的授权问题，X 会被阻塞，无关的意图 Y 照常进行。因为阻塞按意图计算，针对不同问题的工作可以同时存在。

## 7 同一视图服务两个策略

E01 与 C01 读取同一份 sharedView。
- **E01** 看到 P1 依赖已被拒绝的 q-auth-prod，所以 P1 不可行。P2 依赖已授权的 q-auth-replica，成本 25 不超过扣除预留后的剩余预算 40，所以 P2 可行。
- **C01** 看到 m-a 是 snap-17 的作者，所以把 m-a 排除出对这个快照的 adversarial_review。m-b 仍有资格。

缺口给出了具体的下一项检查。两个策略都只给出建议，迁移和权限检查仍由引擎执行。本设计不定义策略的输出类型。

## 8 测试矩阵

| ID | 场景 | 预期 |
|---|---|---|
| P1 | 创建时有两条必需准则和一条可选准则 | 生成两个验收问题 |
| P2 | 只有验收问题未回答 | startBlockers 为空 |
| P3 | 规则选择与批准的选项一致 | tradeoff 关闭 |
| P4 | X 依赖的授权被拒绝 | X 被阻塞，Y 不受影响 |
| P5 | 准则失败后观察到新快照，再记录新的 pass | 验收问题升版后 pass |
| P6 | 父问题升版 | 只有后代变为 stale |
| P7 | 重复输入且摘要相同 | duplicate，状态不变 |
| N1 | 跨目标、旧修订或旧版本的输入 | 分别拒绝 |
| N2 | 只有 row_count | 不通过，生成缺口 |
| N3 | 同一快照上 pass 与 fail 并存 | conflict |
| N4 | 用未经验证的假设关闭阻塞问题 | kind_proof_mismatch |
| N5 | 规则选择了一个存在但未被批准的选项 | option_not_bound |
| N6 | 权限被撤销后又有用户授权，或权限在 hold 中 | 拒绝 |
| N7 | 当前没有快照时提交验收输入 | snapshot_absent |
| N8 | 只修改目标陈述 | 无关的已关闭问题保持 closed |
| N9 | 删除准则后再加回 | 版本号不复用 |

## 9 权衡与未决边界

本版选择按问题记录依据，而不是用一个全局摘要。好处是失效更精确，代价是每类问题都要列出自己依赖的字段。

以下边界尚未解决。
- 规则是否仍然适用，由谁在外部校验。
- 主观确认的交互形态。
- estCost 由谁提供。

这三项都作为前置条件交给 B11 或 B14。

## 10 对评审意见的回应

- **01** 协作模式改为 exploration、co_design、adversarial_review 和 synthesis 四种，只出现在意图上，缺省为直接动作。目标文件仅限两个，不定义策略输出、授权管理或运行时。
- **02** 依据中加入当前候选快照和逐字段比较，规定了重新回答、失败重测、准则删除和重新加入的规则，并说明了旧意图如何失效。
- **03** 规定了每类问题的证明要求和规则精确绑定，拒绝授权不会解除阻塞，撤销优先于 hold，传递失效沿 dependsOn 计算，可信标记无法由模型提供。
- **04** 输入跨目标、跨修订、跨问题或指向旧快照时一律拒绝。模型说法、可信输入和 B14 的最终判定三者分开处理。
- **05** 共享视图包含分支、快照、修订、角色、证据引用、扣除预留后的预算、带下一项检查的缺口、策略版本和权限版本。两个策略的预期结论只依据视图中给出的字段。
