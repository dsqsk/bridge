# B10 目标与问题契约设计 · 第六版

## 1 范围与边界

本版只新增两个文件：纯模块 `src/core/goal.ts` 和离线测试 `test/goal.test.ts`。Task、Ticket、执行器、派发、存储和权限模块都不修改，本设计也不申请修改旧模块的权限。

本节约定写入边界和分工。

- **写入边界**：所有导出函数都是纯函数。它们只接收状态和输入，返回新状态或结论，不读时钟，不做 I/O，不持有可变全局状态。只有单一本地引擎调用这些函数，并把结果写回存储。
- **B10 证明什么**：给定可信输入时，状态迁移和派生结论是正确的。
- **B11 负责**：可信适配器（鉴权、规范化摘要、执行检查）、原子去重存储、持久化、运行、派发前的原子复检，以及是否重试、何时重试。
- **B12 负责**：恢复。
- **B14 负责**：可信探针目录和最终就绪判定。`deliveryGaps` 为空只是 B14 判定就绪的必要条件，并不充分。
- **旧 Ticket 语义不变**：ready 只说明某个快照的独立评审子流程通过了。它可以作为证据引用，但不能直接让准则通过。needs_human 仍然是暂停，cancelled 仍然是终态。

## 2 契约

```ts
// src/core/goal.ts 提议声明 | strict + exactOptionalPropertyTypes + noUncheckedIndexedAccess | 无 import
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
export declare function createGoal(goal: GoalRef, statementDigest: string, criteria: readonly Criterion[], authority: Authority): GoalState | { readonly r: "rejected"; readonly reason: "invalid_criteria" };
export declare function applyInput(s: GoalState, i: TrustedInput): Applied;
export declare function applyEvent(s: GoalState, ev: EngineEvent): Applied;
export declare function questionStatus(s: GoalState, ref: QuestionRef): Status;
export declare function startCheck(s: GoalState, intent: WorkIntent, binding?: BranchBinding): StartCheck;
export declare function deliveryGaps(s: GoalState): readonly Gap[];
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
```

## 3 可信输入：Verified 对外保证什么

`Verified<T>` 只能由 B11 的可信适配器构造。B10 把下面几条当作前提，自己不重新校验。

- **没有不可信的信任标记**：适配器会丢弃模型或外部 JSON 自带的一切"已验证""已批准"类字段。`ModelClaim` 永远不会被包装成 Verified，引用了证据也不行。
- **actor 经过鉴权**：`userId`、`by`、`byUser`、`adapter` 都是适配器鉴权后填入的主体，不取自载荷原文。
- **B10 不读时钟**：先后顺序只看适配器分配的单调字段，包括 `observation`、`Authority.version`、`rules.version`、`revision`，以及 CAS 字段 `expectedVersion` 和 `target.version`。
- **目标绑定**：适配器的认证覆盖整个信封，其中包括 `goalId`、`target` 和 `digest`。`digest` 是信封中除 digest 字段本身以外全部内容的规范化哈希，由适配器计算。所以一个输入或事件无法改写 `goalId` 后挪到另一个目标上重放。
- **证据由可信适配器亲自执行**：每条 `Evidence` 都是可信适配器在 `snapshotId` 上、按 `measurementDigest` 描述的条件，亲自执行 `check` 得到的结果。
- **证据集完整**：同一次执行的所有结果都会一并提交，不能挑选。

跨次执行之间的冲突由 B10 检测，见 §5。

## 4 身份、绑定与问题注册

### 4.1 身份与版本

- `goalId` 永不变化。每次 `goal_revised`（陈述或准则有变化）`goalRevision` 加一。
- `statementRevision` 记录陈述摘要最后一次变化时的修订号。
- 问题以 `(goalId, questionId, version)` 标识。`version` 单调递增，永不复用。任何 `goal_revised` 都会让全部 active 验收问题升版并记录新的 `goalRevision`。已注册问题只按自己声明的依赖和 usesStatement 失效，见 §6。
- `authorityVersion` 来自外部权限记录。存储版本属于 B11。

### 4.2 问题从哪里来

- **验收问题**：`createGoal` 和 `goal_revised` 按准则生成验收问题，一条准则对应一个稳定的 questionId（例如退款准则对应 `q-acc-refund`）。来源记录在 `origin.criterion` 上。初始状态为：`candidate = { observation: 0, snapshotId: null, measurementDigest: "" }`，`rules.version = 0`，`statementRevision = goalRevision`。
- **其他四类问题**：只能通过 `question_registered` 事件引入。注册人是用户，或者是引擎内部的规划适配器。模型只能提交 `ModelClaim` 建议，由引擎或用户转成事件。注册只会增加义务，不会关闭任何问题，也不会授予任何权限。
- **证明要求和依赖独立于回答**：期望的证明要求（`spec.expectedChecks`）和带版本的依赖（`deps`）存放在问题本身，不存放在回答里。问题处于 open 或被重新打开时都保留这两项。

### 4.3 注册校验

1. `goalId` 不一致时拒绝为 cross_goal。事件的 goalRevision 不是当前值时拒绝为 stale_event。questionId 与任何准则生成的问题（包括已撤回的）相同时拒绝为 id_collision，注册因此无法替换或撤回验收义务。
2. `expectedVersion` 实现比较并交换（CAS）：
   - 新问题必须传 null。
   - 修改或恢复已有问题时，必须等于它当前的版本，已撤回的问题也一样。
   - 不一致时拒绝，原因为 stale_event。迟到的旧注册事件因此无法覆盖新注册。
3. `dependsOn` 中的每个 id 都必须存在，并且处于 active，否则拒绝为 missing_dependency。加上这条新边后，依赖图中不能出现环（按传递闭包判断），否则拒绝为 cyclic_dependency。
4. 字段要与种类一致：
   - authorization 必须带 `permission`。
   - tradeoff 必须带非空且不重复的 `options`。
   - fact 和 hypothesis 必须带非空的 `expectedChecks`。
   - acceptance 不能注册。
   - 不一致时拒绝为 kind_proof_mismatch。
5. 通过后，引擎把 `dependsOn` 解析为各依赖的当前版本，写入 `deps`。
   - 新问题从版本 1 开始。
   - 重新注册且规格有变化时，版本加一，并连带下游，见 §6。已有问题的 impact 为 start 或 delivery 时，重新注册不得降低或去掉 impact，也不得缩小 scope，否则拒绝为 id_collision。这类阻塞只能由用户撤回。
   - 规格完全相同且问题 active 时不产生变化。问题已撤回时，即使规格相同也升版并恢复为 active。

### 4.4 四种相互独立的绑定

- 分支的根绑定一个带版本的问题。
- 意图声明自己依赖哪些问题。
- `runId` 由 B11 分配。
- 候选快照由引擎观察得到。

`mode` 只出现在意图上，缺省表示直接动作，从不进入目标状态。

`BranchBinding.goalRevision` 必须等于意图的 goalRevision。目标修订之后，旧意图和旧分支都必须显式重新绑定到新修订，否则 §7 返回 stale_intent。

## 5 各类问题的证明规则

**合格证据**同时满足三点：

- 属于该问题的当前版本。
- `snapshotId` 和 `measurementDigest` 等于当前候选。
- 没有被撤回。

`usesSnapshot = false` 的 fact 和 hypothesis 不比较快照。

| kind | 谁可以推进 | 证明要求和派生状态 |
|---|---|---|
| fact | probe | 证据必须非空并覆盖全部 expectedChecks。finding 必须与它自己的证据一致：全部 pass 才能 holds=true，任一 fail 则 holds=false。不一致属于无效 finding，整条输入拒绝为 kind_proof_mismatch，不记录任何证据。同一提交内同一 check 上 pass 与 fail 并存时拒绝为 unresolved_conflict。关闭之后到达的合格相反证据按下文“冲突”处理 |
| hypothesis | probe | 规则同 fact。supported 要求全部 pass，refuted 要求至少一条 fail。没有证据时拒绝为 kind_proof_mismatch |
| tradeoff | user，或 rule | 选择必须在 options 内，规则条件见本表下方。已关闭的版本上，另一个非重放的选择拒绝为 already_closed，改选只能先 reopen |
| authorization | 不接受任何输入 | 状态只从当前 Authority 派生，见 §8 |
| acceptance | probe 追加证据；主观准则另需指定用户确认 | 按本表下方的判定顺序派生 |

**tradeoff 规则的条件**：规则必须同时满足以下三点，否则拒绝为 rule_not_applicable 或 option_not_bound。

- 它在当前规则表 `rules.list` 中。
- 它的 version 等于输入中的 ruleVersion。
- 它的 `questionId` 和 `questionVersion` 等于目标问题的当前版本，输入的 `optionId` 等于 `approvedOptionId` 并且在 options 内，否则为 option_not_bound。`approvedBy` 必须是经过鉴权的用户，用户可以批准自己注册的问题的取舍规则。只有当 approvedBy 是模型或 worker 主体时，才拒绝为 self_approval。

规则表只能由 `rules_changed` 写入，内容来自用户批准过的规则库，这是判断规则是否适用的唯一来源。

**验收判定顺序**：

1. 没有候选快照时为 awaiting_snapshot。
2. 任一必需 check 同时出现合格的 pass 和 fail 时为 conflict。冲突优先于失败，结果与证据到达顺序无关。
3. 任一必需 check 的合格结果只有 fail 时为 fail。
4. 有 check 还没有结果时为 open。
5. 主观准则还要求 `confirmation.userId` 等于 `subjectiveBy`。确认为 false 时为 fail，尚未确认时为 open。同一版本上另一个非重放确认拒绝为 already_closed。
6. 以上都不成立时为 pass。

`subjectiveBy` 写在准则中，随 `goal_revised` 一同由用户提交，这是指定确认人的唯一来源。

**准则校验**：createGoal 和 goal_revised 要求 criterionId 不重复、version 不小于 1、requiredChecks 不重复，客观准则的 requiredChecks 必须非空，避免空检查被当作通过。保留或重新加入的准则版本不得低于曾出现的最高版本。任一项不满足时整体拒绝为 invalid_criteria。

**按准则举证**：

- 证据中的 check 不在该准则的 requiredChecks 内时，拒绝为 check_not_required。
- 一条证据只能服务于它所针对的那条准则对应的验收问题。
- 退款审计准则要求同时具备 `row_count` 和 `amount_reconcile`。后者是行为检查：在副本上逐个 refund_id 比较退款金额与审计表。只有行数一致时，状态是 open，并产生 `amount_reconcile` 缺口。

**冲突**：

- 状态是派生出来的。对 fact 或 hypothesis，在已经 pass 或已关闭的版本上，与之矛盾的合格证据属于有效的相反观察。受理条件：证据由适配器亲自执行，绑定当前问题版本，覆盖相关 expectedChecks，与输入自身的 finding（如有）一致，并依次通过 §9 第 1–7 步全部检查（含 §9.7）。`usesSnapshot = true` 时还必须绑定当前候选的 snapshotId 和 measurementDigest。`usesSnapshot = false` 时不比较快照，§9.7 视为通过，但仍须绑定当前版本。受理的观察只追加证据，不覆盖已有 finding，问题版本不变。全部检查通过后才返回 `{ r: "applied", state, bumped }`：state 中该问题派生为 conflict，满足随之失去；bumped 列出按 §6 升版而失效的全部下游；同时把 `{ inputId, digest, bumped }` 记入 `seen`。不需要用户 reopen，快照没有变化也是如此。同一 inputId、同一 digest 的精确重放返回 duplicate，不再升版。无效输入（finding 与自身证据不符，或任一检查未通过）以及只想覆盖结论、没有合格相反证据的输入（包括对 tradeoff、subjective 的改判）一律返回 rejected：不写证据，不改状态，不记 `seen`，不做任何部分写入。
- 只有以下途径能解决冲突：
  1. 产生某条证据的适配器发出 `evidence_retracted`，声明那次执行不合格，例如执行环境故障。
  2. 新的候选快照或测量条件让问题升版。
  3. 准则修订。
  4. 用户 reopen，问题升版，证据全部重新收集。
- 以下做法都不能解决冲突：追加更多 pass、用户确认、模型说法、多数票。

**不自动重试**：B10 从不安排探针。它只给出带 nextCheck 的缺口。是否重新执行、何时执行，属于 B11 的策略，并受预算约束。

**授权与证据互不替代**：证据不能授予权限，用户的回答也不是证据。普通回答不能修改准则，不能授予权限，不能绕过 hold，也不能恢复已撤销的权限。

## 6 失效、升版与重估

### 6.1 升版

升版对问题做以下改动：

- version 加一。
- 清除 finding、evidence 和 confirmation。
- 把 deps 刷新为各父问题的当前版本。

引擎先沿反向依赖求传递闭包，再按拓扑序让每个受影响节点恰好升版一次。菱形依赖中汇合的节点也只升版一次，deps 刷新为各父问题的最终版本。无关问题不受影响。所有被升版的问题列在 `bumped` 中返回。

父问题只因 hold 暂时不满足时，子问题派生为 waiting_dependency 并保留答案，hold 解除后恢复。父问题因证据撤回、冲突、撤销或其他原因失去满足时，下游一律升版，旧答案不会在父问题重新满足后复活。

### 6.2 各事件只比较相关字段

所有事件都先校验 `goalId`，不一致时拒绝为 cross_goal。

**snapshot_observed**

- 只接受 `combined_final`，即最终合并候选。分支快照从不进入 B10。
- `observation` 小于或等于当前值时拒绝为 stale_event，迟到的旧快照事件因此无法回退新快照。
- `snapshotId` 或 `measurementDigest` 任一变化时，升版所有 active 的验收问题、`usesSnapshot` 问题及它们的下游。
- 测量摘要相同而 `snapshotId` 不同时，同样升版，因为快照身份以 id 为准。
- id 和摘要都不变、只有 observation 变大时，不升版。
- `snapshotId` 为 null 时同样升版，验收问题变为 awaiting_snapshot，此后的验收输入拒绝为 snapshot_absent。

**goal_revised**

- 只有经过鉴权、且有权修改本目标的用户发起的修订才能重新定义义务，仅仅是通过认证的调用方或适配器不够。`revision` 必须等于当前修订号加一，事件的 goalRevision 必须等于当前值，准则必须通过 §5 的校验，否则拒绝。
- 任何修订，包括只改陈述，都会升版全部 active 验收问题，清除旧证据和主观确认。旧的 pass 从不放行新修订。每个保留的验收问题都在新版本和新修订下重新判定，旧观察只有经适配器在新版本上重新提交经过验证的证据才能计入。重新判定不会自动触发重跑，是否重跑由 B11 在预算和上限内调度。
- 每个 criterionId 的高水位取自状态中对应问题的 `origin.criterionVersion`。已撤回的问题保留在状态中，所以准则删除后，高水位的来源就是这个已撤回问题的 origin。版本等于高水位但内容不同时，整个事件拒绝为 stale_event；低于高水位时拒绝为 invalid_criteria。重新加入被删除的准则时，版本必须高于高水位。
- 被删除的准则，对应问题变为 withdrawn。重新加入时沿用原 questionId，取下一个版本，旧证据不复用。
- 陈述摘要变化时，升版 `usesStatement` 的已注册问题，`statementRevision` 更新为本次修订号。其他已注册问题（例如无关 fact）的答案保留。

**authority_changed**

- 该事件必须是经过认证的权限适配器发出的完整权威快照，不能是增量。`version` 小于或等于当前值时拒绝。它是 §9 修订检查的唯一例外：通过 goalId 校验和认证重放检查之后，它可以跨越 goalRevision，也不受 hold 影响，所以失效不会被阻挡。普通用户输入一律不能跨越修订。
- 授予不升版任何问题。某权限从 granted 变为 revoked 或 denied 时，带该 permission 的已回答问题及其下游升版，依赖它的意图因 since 变化而失效。重新授予产生新的 since，旧意图必须重新绑定。只有本目标问题引用的权限会触发升版，其他权限变化不让任何问题变化。

**rules_changed**

- version 小于或等于当前值时拒绝。规则只在其 questionVersion 等于问题当前版本时适用。
- 依据某条规则关闭的 tradeoff，如果那条规则已不在规则表中或版本已变，该问题升版。由用户直接关闭的 tradeoff 不受影响。

**question_withdrawn**

- 以 `target.version` 做 CAS，不一致时拒绝。只能撤回已注册问题，验收问题只能经 goal_revised 删除准则而撤回。impact 不为 none 的问题只能由经过鉴权的用户撤回，规划适配器不能取消阻塞，否则拒绝为 not_authorized。
- 依赖被撤回问题的子问题升版，状态为 waiting_dependency，缺口中写明"依赖已撤回，请恢复或重新注册"。
- 父问题恢复后（重新注册并取得新版本），引擎刷新子问题的依赖引用，子问题再次升版并可以回答。

**evidence_retracted**

- 目标版本必须是当前版本。
- `adapter` 必须是产生该证据的那个适配器。
- 移除证据后重新派生状态。如果剩余证据不再完整覆盖 expectedChecks，或者与 finding 不一致，就清除 finding，问题回到 open，下游按 §6 升版。只有在当前版本上重新提交完整、有效的证明，问题才能再次关闭。

**reopen**

- 由用户发起，目标版本必须是当前版本。效果是升版。
- 授权问题不能 reopen，拒绝为 kind_proof_mismatch。要改变授权，只能去修改权限记录。

### 6.3 失败后的重估

- 某个版本 fail 之后，追加 pass 只会使状态变为 conflict，不会变为 pass。重复提交相同的证据 ref 会被拒绝。
- 合法的重估途径只有：新的候选快照或测量条件（自动升版）、准则修订、适配器撤回失败的那次执行、用户 reopen。
- 新版本上必须重新收集这条准则专属的证据。旧的 pass 和旧的 fail 都不能沿用。

### 6.4 不存在关闭后的死路

失效之后，问题总是处在新版本上，不会停留在"已关闭但不可用"的状态。每个未满足的状态都有明确的出路。

| 状态 | 出路 |
|---|---|
| open | 回答 |
| waiting_dependency | 推进父问题，或恢复父问题 |
| awaiting_snapshot | 出现新的合并候选 |
| held | 新的权限版本解除 hold |
| refused 或 revoked | 新的权限版本授予 |
| conflict | 撤回不合格的执行、出现新快照，或 reopen |
| fail | 新快照或新测量条件、准则修订，或 reopen |

## 7 意图启动检查：guard 与最终验收

`startCheck` 先校验意图与当前作用域是否一致，并收集全部失效原因。只要存在任何一条，就返回 `stale_intent`，不会在过期的输入上计算阻塞。

1. `intent.goalId` 或 `binding.goalId` 与当前目标不一致时，原因为 cross_goal。
2. 所有分支工作都必须提供 binding，不论是否带 `mode`，因为模式与分支相互独立。binding 的 intentId、root 和 goalRevision 必须与意图一致，否则原因为 branch_mismatch。`binding.sourceSnapshotId` 是分支基线，由 B11 经认证核对；它可以早于任何最终候选，也可以与候选不同，不与候选比较。
3. `intent.goalRevision` 不是当前修订时，原因为 goal_revision。root、requires 及 root 的传递 deps 都必须是 active 的当前版本，否则原因为 question_version。
4. 意图带有 `statementRevision` 时，它必须等于当前值，否则原因为 statement_revision。
5. 引擎自行推导本意图涉及的权限集合，包括 root、requires、它们的传递依赖以及全局 start 问题上的 permission，意图不能缩小这个集合。其中任一权限的 `since` 大于 `intent.authorityVersion` 时，原因为 authority_version。无关的权限变更不影响它。
6. 意图带有 `sourceSnapshotId` 时，表示它依赖当前最终候选，必须等于当前候选的 snapshotId（没有候选也算不等），否则原因为 source_snapshot。不依赖候选的工作省略此字段，包括候选出现之前的初期探索。

上面各项都通过后，引擎计算阻塞项。

- **全局阻塞**（`targeted: false`）：`scope` 为 goal、impact 为 start、并且尚未满足的已注册问题。以该问题为 root 的解决工作不把它算作自己的全局阻塞；其他全局阻塞、root 的 permission 以及第 5 步的权限检查照常适用。
- **定向阻塞**（`targeted: true`）：requires 中的问题、root 的 deps 的传递闭包，以及 scope 指向本意图且 impact 为 start 的问题，取其中尚未满足的。root 本身不算答案阻塞，但 root 若带 permission，该权限仍必须有效授予，否则作为定向阻塞返回。
- **"满足"的含义**：状态为 closed、granted 或 pass。作为全局义务或交付义务时，fact 结论为 holds=false、假设被 refuted 都算已经回答。作为 deps 或 requires 时，路径依赖的是结论为真，所以只有 holds=true 或 supported 才算满足；holds=false 和 refuted 派生为定向阻塞（actionable 为假），§9 也会拒绝为 dependency_open。否定结论从不授权工作。需要以“不成立”为前提的工作，应注册一个陈述相反的 fact。
- **`actionable`**：只有状态为 open 时为真，表示现在直接回答这个问题就能推进。refused 是已关闭的否定结论，与 waiting_dependency、held、conflict 一样，`actionable` 为假。
- **不能自我授予**：只禁止不可信的模型或 worker 主体给自己授权或自我评审。授权条目的 `by` 等于 `intent.actor` 且该 actor 是模型或 worker 时，对该意图视为 open。经过鉴权的用户为自己的意图授权是有效的，不需要第二个人。
- **验收问题**：impact 都是 delivery，所以没有争议的目标可以在验收之前开始。可选准则不会产生交付阻塞。

- `clear.guard` 只记录检查时的修订、权限、观察序号和规则版本，供审计使用，不作为复检依据。只比较已知引用会漏掉之后新注册的全局阻塞或迟到的冲突。
- B11 必须在派发的同一原子事务中，对最新提交的状态重新完整调用 `startCheck`，覆盖全部 hold、相关传递权限、所有分支工作的强制绑定和新注册问题。以下禁止不受 `startCheck` 结果影响：Ticket 处于 needs_human 暂停时，在被真正恢复（有经过鉴权的恢复记录）之前禁止任何派发；Ticket 被 cancelled 后为终态，永不派发；副作用未知时，在副作用完成对账之前禁止任何派发。`startCheck` 通过也不能解除这些禁止，没有任何豁免。同一事务中 B11 还要确认对抗评审者经过鉴权，并且既不是快照作者，也不是共同作者或其中任何人的别名身份。任一项不通过都不派发。
- 撤销或升版使运行中工作依赖的引用失效时，B11 必须让该工作及其产出的结论失效，不能据此关闭问题。其他目标或无关权限的变化不触发任何失效。
- guard 不等于验收。`deliveryGaps` 列出全部强制交付缺口，包括未 pass 的必需验收问题和尚未满足、impact 为 delivery 的已注册问题。缺口为空只是必要条件，最终就绪只由 B14 判定。

**意图相互隔离**：如果意图 X 依赖一个被拒绝、作用范围只有 X 的授权问题，X 会被阻塞，无关的意图 Y 照常进行。

## 8 授权、hold 与撤销

授权只从当前经过验证的 `Authority` 派生。

| 权限记录 | 授权问题的状态 | actionable |
|---|---|---|
| 没有该权限的条目 | open | 是，向用户请求授权 |
| granted，但在 holds 中 | held | 否 |
| granted | granted | 不适用（已满足） |
| denied | refused | 否 |
| revoked | revoked | 否 |

- **授予和拒绝**：用户在外部权限库中操作，由适配器发出 `authority_changed`。用户的自由文本、tradeoff 选择或模型说法都不会被转换成授权。
- **hold 期间授予**：状态显示为 held。hold 解除（新的权限版本）后直接变为 granted，不需要重新批准。
- **立即撤销**：即使该权限当时处于 hold，撤销也立即生效，状态为 revoked。要恢复，只能由更高版本授予新的 granted 条目，此时 `since` 会更新。
- **hold 只阻挡使用权限**：带 `permission` 的问题，其输入在权限未生效时拒绝为 authority_held_or_revoked；需要该权限的意图会得到不可推进的 held 阻塞。
- **hold 从不阻挡系统事件**：权限事件、快照、目标修订、规则变化、撤回、证据撤回、reopen 等失效类事件都不受 hold 影响，照常执行。

## 9 输入处理顺序与重放

`applyInput` 按下面的顺序检查。任何一步失败都直接拒绝，状态不变，被拒绝的输入不写入 `seen`。

1. `goalId` 不一致时拒绝为 cross_goal。
2. 在 `seen` 中查找 inputId：
   - 找到且摘要相同：经过认证的精确重放，原样返回 `duplicate` 和已存的结果，不产生任何副作用。即使此后已经发生修订或升版也是如此。
   - 找到但摘要不同：拒绝为 conflicting_duplicate。
   - 这一步排在版本检查之前，使重放语义与修订检查不冲突。原子去重由 B11 在存储层实现，B10 只定义语义。
3. 问题已撤回时拒绝为 withdrawn。信封的 goalRevision 或目标版本不是当前值时拒绝为 stale_version。
4. deps 尚未全部满足时拒绝为 dependency_open。
5. 问题带 `permission` 且该权限未生效时，拒绝为 authority_held_or_revoked。
6. 来源与种类不符，或不满足 §5 的证明要求时，拒绝为 kind_proof_mismatch、check_not_required、option_not_bound、rule_not_applicable、not_designated、self_approval、unresolved_conflict 或 already_closed。already_closed 只用于想覆盖已有结论、却没有合格相反证据的输入（包括对 tradeoff、subjective 的改判）。拒绝时不写证据，不改状态，不记 `seen`，不做部分写入。带合格相反证据的 fact 或 hypothesis 观察不在这一步拒绝，继续执行第 7 步，全部通过后按第 8 步受理，并按 §5 派生 conflict。finding 与自身证据不符的无效输入整条拒绝，不记录证据。
7. 涉及快照的问题，在没有候选时拒绝为 snapshot_absent，快照或测量条件不一致时拒绝为 snapshot_mismatch。
8. 全部通过后，写入问题，并把 `{ inputId, digest, bumped }` 记入 `seen`。

事件同样带 eventId 和 digest，与输入共用 `seen`。校验 goalId 之后先查 `seen`，精确重放返回 duplicate，摘要不同为 conflicting_duplicate。之后才检查 goalRevision、单调字段和 CAS。唯一的例外是经过认证、version 更新的完整权威 `authority_changed` 快照，它不检查 goalRevision（§6）；任何 applyInput 都没有这个例外。所以即使事件本身不升版（例如同一快照的观察），重放也不会重复生效。

## 10 同一视图服务两个策略

E01 与 C01 读取同一份 `sharedView`。

- **当前验收状态**：当前候选为 snap-17，测量条件为 meas-4。`q-acc-refund` 只有一条 row_count 的 pass 证据，所以状态是 open，缺口是 amount_reconcile，并给出具体的下一项检查。
- **E01**：P1 依赖已被拒绝的 q-auth-prod，不可行。P2 依赖已授权的 q-auth-replica，成本 25 不超过扣除预留后的剩余预算 40，可行。
- **C01**：m-a 是 snap-17 的作者，所以被排除出对该快照的 adversarial_review。m-b 仍有资格。

两个策略都只给出建议。迁移、权限检查和启动检查仍由引擎执行。本设计不定义策略的输出类型。estCost 由 B11 提供。

## 11 测试矩阵

| ID | 场景 | 预期 |
|---|---|---|
| P1 | 创建时有两条必需准则和一条可选准则 | 生成三个验收问题，可选准则不产生交付缺口 |
| P2 | 只有验收问题未回答 | startCheck 返回 clear |
| P3 | 规则在规则表中，选项匹配 | tradeoff 状态为 closed |
| P4 | X 依赖的定向授权被拒绝 | X 被阻塞，阻塞项为 refused、targeted、不可推进；Y 返回 clear |
| P5 | fail 之后出现新的候选快照，再收集齐两项 pass | 升版后状态为 pass |
| P6 | Y 和 Z 各自依赖 X，W 同时依赖 Y 和 Z（四节点菱形）；X 升版 | Y、Z、W 各升版一次，W 的依赖引用指向 Y、Z 的最终版本，无关问题不变 |
| P7 | 已接受的输入在修订之后被精确重放 | 返回 duplicate 和已存结果，状态不变 |
| P8 | 只修改陈述；准则未变的验收原为 pass | 验收升版为 open，旧 pass 不放行，新版本上重新提交证据后才 pass；无关 fact 答案保留 |
| P9 | 注册 fact、tradeoff 和 authorization | 依赖解析为当前版本，问题处于 open 时依赖保留 |
| P10 | 在 hold 期间授予权限，之后解除 hold | 先为 held，后为 granted |
| P11 | 产生冲突证据的适配器撤回那次执行 | conflict 解除，按剩余证据派生状态 |
| P12 | 被撤回的父问题恢复 | 子问题依赖引用被刷新并升版，可以回答 |
| N1 | 跨目标的输入或事件、旧版本输入 | cross_goal、stale_version |
| N2 | 只有 row_count | 状态为 open，产生 amount_reconcile 缺口 |
| N3 | 已经 pass 后，同一快照上出现矛盾的合格证据 | 立即变为 conflict，不需要 reopen |
| N4 | 用没有证据的假设关闭问题 | kind_proof_mismatch |
| N5 | 规则的 optionId 不是批准选项，规则不在规则表中，或规则绑定旧问题版本 | option_not_bound 或 rule_not_applicable |
| N6 | hold 期间撤销权限 | 事件被接受，状态立即变为 revoked；随后的用户输入被拒绝 |
| N7 | 当前没有候选时提交验收证据 | snapshot_absent |
| N8 | 迟到的旧 observation 快照事件 | stale_event，当前快照不变 |
| N9 | 删除准则后再加回 | 版本号不复用，旧证据不沿用 |
| N10 | 测量摘要相同而快照 id 不同 | 验收问题升版 |
| N11 | 注册时依赖缺失或成环 | missing_dependency 或 cyclic_dependency |
| N12 | 同一 inputId 但摘要不同 | conflicting_duplicate |
| N13 | 意图的版本、分支、快照或相关权限的 since 已过期 | 返回 stale_intent 和全部原因，不计算阻塞 |
| N14 | 主观准则由非指定用户确认 | not_designated |
| N15 | 向授权问题提交输入，或 reopen 授权问题 | kind_proof_mismatch |
| N16 | fail 之后在同一版本上追加 pass | 状态为 conflict，不是 pass |
| N17 | 准则版本不变而内容改变 | 整个 goal_revised 拒绝为 stale_event |
| N18 | 把 ModelClaim 传给 applyInput | 编译期类型错误 |
| N19 | 重复 criterionId、客观准则 checks 为空、准则版本降低 | invalid_criteria |
| N20 | 注册与验收同 id 的问题；规划适配器撤回 delivery 阻塞 | id_collision、not_authorized |
| N21 | clear 之后注册新的全局 start 阻塞 | 派发事务内重新 startCheck 返回 blocked |
| N22 | 模型或 worker actor 给自己授予权限；root 带未授予的权限 | 均为阻塞，不得派发 |
| N23 | 已关闭的 tradeoff 或主观确认被另一个非重放输入覆盖 | already_closed |
| N24 | 父问题证据撤回后再次 pass | 子问题已升版，旧答案不复活 |
| N25 | 不升版的事件被精确重放 | duplicate，状态不变 |
| N26 | 撤销后重新授予 | 带该权限的已回答问题升版，旧意图 stale_intent，无关目标不变 |
| N27 | 修订后旧意图或分支未重新绑定 | stale_intent，原因含 goal_revision |
| N28 | fact 结论与自身证据不符；同一提交内同一 check 冲突；已关闭 fact 收到合格相反证据（通过含 §9.7 在内的全部检查）并原样重放；已关闭 fact 只收到覆盖结论的请求，没有合格证据；关键证据被撤回；requires 中的 fact 为 holds=false | kind_proof_mismatch，状态不变；unresolved_conflict；applied：证据写入，state 中变为 conflict，bumped 列出失效下游，digest 记入 seen，重放返回 duplicate，不再升版；already_closed，不写入任何内容，状态不变；回到 open，须重新证明才能关闭；意图被阻塞 |

## 12 权衡与未决边界

- **选择逐问题记录依赖和派生状态，而不是一个全局摘要**：好处是失效精确，新出现的冲突会立即反映出来，无关工作不受影响。代价是每次读取都要重新派生，并且每类问题都要声明 usesStatement 和 usesSnapshot。
- **带 `sourceSnapshotId` 的意图在出现新候选后一律失效**：这样更保守，代价是需要重新绑定，重新绑定很便宜。不依赖候选的意图省略这个字段。分支基线由 binding 单独记录，不受候选变化影响。
- **仍然交给 B11 的事项**：主观确认的交互形态、estCost 的来源、重试策略和预算。

## 13 第六版变更摘要

- 只有经过认证、version 更新的完整权威权限快照可以跨越修订，普通用户输入不能。重新注册不能降低已有的 start 或 delivery 阻塞。用户可以批准自己注册的问题的规则，只禁止模型或 worker 自我授予和自我评审。digest 不包含自身。
- 无效 finding 整条拒绝。合格的相反证据即使不升版也会写入，派生 conflict 并让下游失效。撤回证据后必须重新证明才能关闭。否定结论不满足要求结论为真的依赖，也不授权工作。见 §5、§9、N28。
- 模式与分支相互独立，所有分支工作都必须绑定。分支基线与对最终候选的依赖分开，初期探索不需要候选。全局问题的解决工作不被这个问题本身阻塞，权限检查照常适用。不论 startCheck 结果如何：needs_human 暂停的 Ticket 在真正恢复前、副作用未知的 Ticket 在对账前一律禁止派发，cancelled 的 Ticket 永不派发。对抗评审者不能是快照作者、共同作者或其别名。P6 改为四节点菱形。见 §7。
- 准则高水位取自保留在状态中的已撤回问题。只有获授权的用户才能修订义务。重新判定不自动重跑。见 §6。
