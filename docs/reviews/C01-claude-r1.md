# C01 模式选择与回报校验设计（v1）

> 这份设计只约束将来的 `src/core/collaboration.ts` 与 `test/collaboration.test.ts`，不改动 B10，也不实现 B11、B12、B14 或 E01。文中没有运行任何测试，矩阵都是待实现的预期。

## 1. 范围与权威边界

- **两个纯函数**
  - `selectCollaboration`：针对“一个问题的一个版本”给出唯一建议，并列出依据。
  - `validateReport`：严格校验来源不可信的 `unknown` 回报。
  - 两者都不调用模型，不读时钟，不做 IO，不排队，也不派工。同样的输入必然得到同样的输出。
- **权威分工**
  - C01 只提出建议。写入、裁决、绑定执行者和派工都由引擎完成。
  - B11 负责认证、去重和原子提交，并在领取时再核一次。
  - B12 负责恢复，B14 负责就绪判断。
  - C01 不打开探索路径，不计重开次数，不扣预算，只输出 `countsAsReopen`，由引擎按 `basis.key` 记一次。
- **与 E01 的关系**
  - 两者互不导入。E01 需要协作时，只交给引擎一个问题和版本、路径范围、未满足的需要（unmetNeed）和理由。
  - 引擎把这些转成 `ExplorationRequest`，与 E01 读的是同一份 `PolicyView`，再交给 C01。
- **PolicyView 只读，不扩字段**
  - 额外状态一律放在 `C01Input` 的显式字段里，并由 `ViewBinding` 绑到同一个 viewVersion、goalRevision、authorityVersion、observation、rulesVersion 和 C01 策略版本。
  - 任一项不一致，整份输入作废。
- **缺失就是否定**
  - 字段缺失、身份映射缺失、谱系缺失，都按“没有许可”处理。
  - 视图里的 `state` 不能单独作为许可：`closed` 可能表示否定事实，`refused` 不能重开来问。
  - 能执行的直接工作必须同时满足：B10 对**这份确切的 WorkIntent** 给出 `startCheck.r === "clear"`，guard 与 binding 完全一致，视图里依赖的授权问题为 `granted`。
- **没有候选时也能用**
  - `candidateSnapshotId` 为 `null` 时，`frozen` 也必须是 `null`，此时不会产生审阅或带候选的综合归纳。探索、共创、检查和询问照常可用。

## 2. 输入来源

| 字段 | 来源 | 说明 |
|---|---|---|
| `view` | 引擎投影 | 稀疏且只读 |
| `binding` | 引擎 | 与 view 同版本，外加 observation、rulesVersion、策略版本 |
| `checks` / `executions` | 引擎生成的预制意图，加上 B10 startCheck 结果 | 每条对应一份确切的 WorkIntent |
| `halt`、`decisionsNeeded`、`limits` | 引擎账本 | 布尔字段必填，不能省略 |
| `exploration` | E01 输出经引擎转写 | `alreadyHandled` 和 `reopen` 由账本推导 |
| `reviewOutcomes` | 引擎核对证据后的分类 | 不是模型原话 |
| `draft` / `frozen` / `synthesisNeed` | 引擎 | `missingChecks` 由判据推导 |
| `people` | B11 身份记录和贡献账本 | 别名与共创者分开记录 |
| `userPurpose` | B11 认证过的用户输入 | 表示用户想要的协作目的，不是预选开关 |

## 3. 选择规则

按以下顺序判定，命中第一条即返回。

- **R0 绑定校验**：以下任一不符就返回 `wait: stale_input`。
  - binding 与 view 的 viewVersion、goal、authorityVersion 一致，策略版本与 view 中 C01 的版本一致。
  - 目标问题在 view 中且版本相同，状态不是 `withdrawn`。
  - 每份 probe 的 goal、修订和授权版本与 binding 一致。
  - `frozen.snapshotId` 等于 `view.candidateSnapshotId`。
  - E01 请求的问题与 viewVersion 和输入一致。
- **R1 暂停类**
  - `cancelled` 返回 `stop: cancelled`。
  - 其余依次检查：`revokedForTarget`、`unknownRuns` 非空、`pausedSubflows` 非空，分别返回对应的 `wait`。换模式不能绕过暂停。
- **R2 需要用户决定**：找出 `decisionsNeeded` 中 `blocksTarget` 的项，按 questionId 排序取第一条。
  - 没问过：返回 `ask`，附选项。
  - 已问过：返回 `wait: decision_pending`，同一件事只问一次。
  - 已经 `refused` 的问题不在这里出现。
- **R3 直接检查**：候选检查必须同时满足：
  - gap 与 `view.gaps` 中某项的 question 和 missing 完全一致；
  - root 等于目标；
  - requires 中每项在 view 中为 `granted`；
  - startCheck 为 clear 且 guard 相符；
  - `0 ≤ estCost ≤ remainingNetOfReserve`，且是有限数。
  - 按 estCost 升序、再按 checkId 的 UTF-16 码元升序排序，取第一条。
  - 前提失效时，能补的证据走这里，先补证。
- **R4 直接执行**：条件与 R3 相同，适用于要求明确的改动，排序规则也相同。
- **R5 用户目的**：有 `userPurpose` 且对应模式在 R6 中的前置条件成立，就选该模式；不成立则记下 `user_purpose_unmet`，继续往下走。
- **R6 模式表**：依次检查 a 到 d。凡是需要花额度的模式，都要先满足 `remainingNetOfReserve > 0` 且 `reviewReserveHeld`。
  - **a. Exploration**，满足其一即可：
    - E01 请求未处理过，unmetNeed 为 explanation、discriminating_check 或 direction_suspect；
    - 当前候选有 `premise_invalid` 回报，且 R3 没有可用检查。
    - 若属于重开，还要求 `reopenCount < reopenLimit`，否则记 `reopen_limit` 并继续往下。
  - **b. Co-design**，满足其一即可：有 `local_defect` 但修法未知；unmetNeed 为 refinement；草案未就绪且仍有 openIssues 或 conflicts。
    - 先预留独立审阅者，参与者为“合格的共创执行者减去预留者”。
    - 参与者为空时返回 `wait: codesign_would_consume_reviewer`。
  - **c. Adversarial Review**：frozen 存在、`missingChecks` 为空、尚未审阅，且有独立审阅者。
    - 没有独立审阅者时记 `no_independent_reviewer`，继续往下。
  - **d. Synthesis**：有 `synthesisNeed` 时选它。
    - 只有一份候选、全部已核实、且不存在未解释的异议时，`byProgram: true`，由程序直接汇总。
    - 只要还有必需项未完成或缺少审阅，就设 `releaseBlocked: true`，可以出阶段稿，但禁止放行。
- **R7 收尾**：依次判断。
  - frozen 已审阅、没有缺失检查、没有 gap：返回 `stop: ready_for_acceptance`，交给 B14 判断，C01 不判通过。
  - 额度不足：返回 `stop: budget_exhausted`。
  - 已达重开上限：返回 `stop: reopen_limit`。
  - 草案已就绪待冻结：返回 `wait: awaiting_freeze`。
  - 其余：返回 `wait: no_compliant_step`，原样带上 gaps，如实说明还不确定什么。

### 补充规则

- `preference_only` 和 `unverified` 只记 `preference_ignored`，不触发返工。
- `affectsCurrent: "unknown"` 而又没有补查手段时，返回 `wait: impact_unverified`，不把旧版结论写到新版上。
- **平局与重叠**
  - 所有集合先排序：问题按 `(questionId, version)`，人员按 id，均用码元序。
  - 探索排在审阅前：前提已被质疑时审阅会白做；审阅的预留额度不受影响，到 R6c 照样可以使用。
  - 简单任务只要 R3 或 R4 命中就结束，不会被迫走完四种模式。

## 4. 独立性：别名与共创者

快照 S 的作者集合由以下几部分合并而成：

- view 中 `authored` 包含 S 或 S 的任一祖先（lineage）的贡献者；
- `coauthorship` 中 S 及其祖先登记的贡献者；
- 以 S 为基线的草案的贡献者。

两种关系分开处理：

- **别名**：同一 principal 的多个 contributorId 视为同一人。作者的别名就是作者（`alias_of_author`）。
- **共创者**：不同的人共同贡献同一版本或其祖先，记为 `coauthor_lineage`。

审阅候选人还必须满足：在 executors 中；未撤销；`allowlistVersion` 等于 binding.authorityVersion；有 `adversarial_review` 资格；身份映射存在。

S 没有 coauthorship 记录时，任何人都不算独立（`identity_unknown`）。审阅者展望写在 `basis.reviewer` 中：

- `usableNow` 只有在前置检查全部通过时才为真；
- 否则 `blockedBy` 列出缺失的检查。

## 5. 回报校验

`validateReport` 按以下顺序检查，遇到第一个失败就返回：

1. 收件人已失效：`recipient_revoked`。
2. 不是普通对象：`not_object`。
3. 任意层级出现 `pass`、`accepted`、`approved`、`verdict`、`ticket` 等键：`self_acceptance`。
4. 有未知字段、缺字段或类型不符：分别返回对应原因。
5. intentId、runId、actor、goal、target 与实际派发的工作不一致：`binding_mismatch`。
6. 模式不符：`mode_mismatch`。
7. body.kind 不属于该模式，例如共创交来 findings、审阅交来改动：`kind_mode_mismatch`。
8. 审阅模式下执行者是基线版本的作者：`self_review`。
9. 共创或审阅的基线快照不符：`base_version_mismatch`。
10. 引用在撤销名单中：`cite_revoked`；引用不在许可名单中：`cite_not_allowed`。
11. 空报告：`empty_report`。去掉首尾空白后重复的条目：`duplicate_item`。

以下回报合法：

- 探索：`no_new_hypothesis`（没有新的可检验解释）。
- 审阅：findings 为空但 coverage 非空（检查范围内未发现问题）。
- 共创：只报风险、暂无修法。

通过后，`trust` 固定为 `"model_claim"`，模型的说法永远不会被提升为证据或验收。`relevance` 根据基线与当前候选是否相同，标为 `current` 或 `historical`。迟到的旧版回报只归属原版本，是否影响新版由引擎另行核查。

## 6. 去重、恢复、失效与终止

- **去重**
  - `basis.key = C01:{viewVersion}:{goalId}:{goalRevision}:{questionId}@{version}:{observation}:{action|mode}:{subjectId}`，引擎以它作为意图去重键。
  - 同一事件重放得到同一个 key，不会多派一次工。
  - `exploration.alreadyHandled` 由引擎按 needDigest 推导，同一缺口只唤醒一次。
- **恢复（B12）**：从账本重建输入后重新计算。已登记过的 key 不重复派工。存在未知运行时由 R1 挡住。
- **失效**：binding 中任一字段变化，旧建议即作废。引擎在 B11 领取时再核一次，C01 自己不缓存。
- **终止**：`stop` 只表示这个问题不再新增协作，不等于目标取消，也不降低验收标准。

## 7. 声明与最小示例

```ts
import type { CollaborationMode, Gap, GoalRef, PolicyView, QuestionRef, StartCheck, WorkIntent } from './goal.ts';
import { sharedView } from './goal.ts';

export interface ViewBinding {
  readonly viewVersion: number; readonly goal: GoalRef; readonly authorityVersion: number;
  readonly observation: number; readonly rulesVersion: number; readonly policyVersion: number;
}
/** 引擎对这份确切 WorkIntent 调用 B10 startCheck 的结果 */
export interface WorkProbe { readonly intent: WorkIntent; readonly startCheck: StartCheck }
export interface HaltState {
  readonly cancelled: boolean; readonly revokedForTarget: boolean;
  readonly unknownRuns: readonly string[]; readonly pausedSubflows: readonly string[];
}
export interface DecisionNeed {
  readonly question: QuestionRef; readonly kind: "authorization" | "tradeoff";
  readonly options: readonly string[]; readonly blocksTarget: boolean; readonly askedBefore: boolean;
}
export interface CheckPlan {
  readonly checkId: string; readonly gap: { readonly question: QuestionRef; readonly missing: string };
  readonly pathId: string | null; readonly estCost: number; readonly probe: WorkProbe;
}
export interface ExecutionPlan { readonly executionId: string; readonly specDigest: string; readonly estCost: number; readonly probe: WorkProbe }
export type UnmetNeed = "explanation" | "discriminating_check" | "direction_suspect" | "refinement";
export interface ExplorationRequest {
  readonly question: QuestionRef; readonly viewVersion: number; readonly pathScope: readonly string[];
  readonly unmetNeed: UnmetNeed; readonly reasons: readonly string[]; readonly needDigest: string;
  readonly alreadyHandled: boolean; readonly reopen: boolean;
}
export interface ReviewOutcome {
  readonly reportInputId: string; readonly snapshotId: string;
  readonly verdict: "local_defect" | "premise_invalid" | "preference_only" | "unverified";
  readonly affectsCurrent: "yes" | "no" | "unknown"; readonly fixKnown: boolean;
}
export interface DraftState {
  readonly draftId: string; readonly version: number; readonly baseSnapshotId: string | null;
  readonly openIssues: number; readonly conflicts: number; readonly ready: boolean; readonly contributors: readonly string[];
}
export interface FrozenCandidate { readonly snapshotId: string; readonly missingChecks: readonly string[]; readonly reviewDone: boolean }
export interface SynthesisNeed {
  readonly reason: "multiple_candidates" | "unresolved_dissent" | "user_summary" | "stage_report";
  readonly candidateIds: readonly string[]; readonly allVerified: boolean;
}
export interface Executor { readonly id: string; readonly modes: readonly CollaborationMode[]; readonly allowlistVersion: number; readonly revoked: boolean }
export interface PeopleState {
  readonly executors: readonly Executor[];
  readonly identities: readonly { readonly contributorId: string; readonly principal: string }[];
  readonly coauthorship: readonly { readonly snapshotId: string; readonly contributorIds: readonly string[]; readonly lineage: readonly string[] }[];
}
export interface Limits { readonly reopenCount: number; readonly reopenLimit: number; readonly reviewReserveHeld: boolean }
export interface UserPurpose { readonly inputId: string; readonly question: QuestionRef; readonly purpose: CollaborationMode }
export interface C01Input {
  readonly view: PolicyView; readonly binding: ViewBinding; readonly target: QuestionRef; readonly halt: HaltState;
  readonly decisionsNeeded: readonly DecisionNeed[]; readonly checks: readonly CheckPlan[]; readonly executions: readonly ExecutionPlan[];
  readonly exploration: ExplorationRequest | null; readonly reviewOutcomes: readonly ReviewOutcome[];
  readonly draft: DraftState | null; readonly frozen: FrozenCandidate | null; readonly synthesisNeed: SynthesisNeed | null;
  readonly people: PeopleState; readonly limits: Limits; readonly userPurpose: UserPurpose | null;
}
export type WaitReason = "stale_input" | "revoked" | "unknown_side_effect" | "subflow_paused" | "decision_pending"
  | "codesign_would_consume_reviewer" | "no_independent_reviewer" | "impact_unverified" | "awaiting_freeze" | "no_compliant_step";
export type StopReason = "cancelled" | "budget_exhausted" | "reopen_limit" | "ready_for_acceptance";
export type Reason = WaitReason | StopReason | "decision_required" | "direct_check_available" | "direct_execution_available"
  | "explanation_missing" | "direction_suspect" | "premise_invalid_no_check" | "local_defect_needs_design" | "draft_incomplete"
  | "frozen_ready_for_review" | "review_prerequisite_missing" | "reviewer_reserved" | "synthesis_needed"
  | "user_purpose_applied" | "user_purpose_unmet" | "preference_ignored" | "need_already_handled" | "reserve_not_held";
export type Exclusion = "author" | "alias_of_author" | "coauthor_lineage" | "codesign_participant"
  | "identity_unknown" | "not_allowlisted" | "revoked" | "mode_not_eligible";
export interface ReviewerOutlook {
  readonly snapshotId: string | null; readonly possible: readonly string[];
  readonly excluded: readonly { readonly id: string; readonly why: Exclusion }[];
  readonly usableNow: boolean; readonly blockedBy: readonly string[];
}
export interface Basis {
  readonly key: string; readonly binding: ViewBinding; readonly target: QuestionRef; readonly reasons: readonly Reason[];
  readonly evidenceRefs: readonly string[]; readonly gaps: readonly Gap[]; readonly reviewer: ReviewerOutlook; readonly countsAsReopen: boolean;
}
export type Suggestion = { readonly basis: Basis } & (
  | { readonly kind: "direct"; readonly action: "check"; readonly checkId: string; readonly intentId: string; readonly estCost: number }
  | { readonly kind: "direct"; readonly action: "execute"; readonly executionId: string; readonly intentId: string; readonly estCost: number }
  | { readonly kind: "direct"; readonly action: "ask"; readonly decision: QuestionRef; readonly options: readonly string[] }
  | { readonly kind: "direct"; readonly action: "wait"; readonly until: WaitReason }
  | { readonly kind: "direct"; readonly action: "stop"; readonly why: StopReason }
  | { readonly kind: "mode"; readonly mode: CollaborationMode; readonly participants: readonly string[];
      readonly reservedReviewer: string | null; readonly baseRef: string | null; readonly byProgram: boolean; readonly releaseBlocked: boolean });
export declare function selectCollaboration(input: C01Input): Suggestion;

export interface AssignedWork {
  readonly intentId: string; readonly runId: string; readonly actor: string; readonly mode: CollaborationMode;
  readonly goal: GoalRef; readonly target: QuestionRef; readonly baseSnapshotId: string | null; readonly currentSnapshotId: string | null;
  readonly allowedCites: readonly string[]; readonly revokedCites: readonly string[];
  readonly recipientActive: boolean; readonly actorIsAuthorOfBase: boolean;
}
export interface Hypothesis { readonly statement: string; readonly conditions: readonly string[]; readonly predictions: readonly string[];
  readonly falsifier: string; readonly minimalCheck: string; readonly estCost: number }
export interface Change { readonly rule: string; readonly rationale: string; readonly newPremises: readonly string[];
  readonly affectedCriteria: readonly string[]; readonly verification: string }
export interface Risk { readonly statement: string; readonly reproduction: string | null }
export interface ReviewFinding { readonly criterionId: string; readonly trigger: string; readonly reproduction: string;
  readonly impact: string; readonly cites: readonly string[] }
export interface SynthItem { readonly claim: string; readonly cites: readonly string[];
  readonly disposition: "adopted" | "rejected" | "open"; readonly reason: string }
export type ValidReport = {
  readonly intentId: string; readonly runId: string; readonly actor: string; readonly goal: GoalRef;
  readonly target: QuestionRef; readonly cites: readonly string[]; readonly trust: "model_claim";
} & (
  | { readonly mode: "exploration"; readonly body: { readonly kind: "hypotheses"; readonly items: readonly Hypothesis[] }
      | { readonly kind: "no_new_hypothesis"; readonly reason: string } }
  | { readonly mode: "co_design"; readonly body: { readonly kind: "proposal"; readonly baseSnapshotId: string;
      readonly changes: readonly Change[]; readonly risks: readonly Risk[] } }
  | { readonly mode: "adversarial_review"; readonly body: { readonly kind: "findings"; readonly snapshotId: string;
      readonly findings: readonly ReviewFinding[]; readonly coverage: readonly string[]; readonly uncovered: readonly string[] } }
  | { readonly mode: "synthesis"; readonly body: { readonly kind: "synthesis"; readonly items: readonly SynthItem[];
      readonly residualGaps: readonly string[]; readonly humanChoices: readonly string[] } });
export type ReportRejection = "recipient_revoked" | "not_object" | "self_acceptance" | "unknown_field" | "missing_field"
  | "type_mismatch" | "binding_mismatch" | "mode_mismatch" | "kind_mode_mismatch" | "self_review"
  | "base_version_mismatch" | "cite_revoked" | "cite_not_allowed" | "empty_report" | "duplicate_item";
export type ReportVerdict =
  | { readonly ok: true; readonly report: ValidReport; readonly relevance: "current" | "historical" }
  | { readonly ok: false; readonly reason: ReportRejection; readonly path: string };
export declare function validateReport(raw: unknown, work: AssignedWork): ReportVerdict;

// ---- 最小示例：消费 sharedView ----
const target: QuestionRef = { questionId: "q-acc-refund", version: 2 };
const binding: ViewBinding = { viewVersion: sharedView.viewVersion, goal: sharedView.goal,
  authorityVersion: sharedView.authorityVersion, observation: 31, rulesVersion: 4, policyVersion: 1 };
export const exampleInput: C01Input = {
  view: sharedView, binding, target,
  halt: { cancelled: false, revokedForTarget: false, unknownRuns: [], pausedSubflows: [] },
  decisionsNeeded: [],
  checks: [{ checkId: "chk-amount-reconcile", gap: { question: target, missing: "amount_reconcile" }, pathId: "P2", estCost: 25,
    probe: { intent: { intentId: "i-chk-amount", goalId: "g-refund", goalRevision: 2, actor: "runner-sql", root: target,
        requires: [{ questionId: "q-auth-replica", version: 1 }], authorityVersion: 5, sourceSnapshotId: "snap-17" },
      startCheck: { r: "clear", guard: { goalRevision: 2, authorityVersion: 5, observation: 31, rulesVersion: 4 } } } }],
  executions: [], exploration: null, reviewOutcomes: [], draft: null,
  frozen: { snapshotId: "snap-17", missingChecks: ["amount_reconcile"], reviewDone: false },
  synthesisNeed: null,
  people: {
    executors: [
      { id: "m-a", modes: ["exploration", "co_design", "adversarial_review", "synthesis"], allowlistVersion: 5, revoked: false },
      { id: "m-b", modes: ["adversarial_review", "synthesis"], allowlistVersion: 5, revoked: false }],
    identities: [{ contributorId: "m-a", principal: "p-a" }, { contributorId: "m-b", principal: "p-b" }],
    coauthorship: [{ snapshotId: "snap-17", contributorIds: ["m-a"], lineage: [] }] },
  limits: { reopenCount: 0, reopenLimit: 2, reviewReserveHeld: true },
  userPurpose: null,
};
export const exampleSuggestion: Suggestion = selectCollaboration(exampleInput);
export const exampleCheckId: string | null =
  exampleSuggestion.kind === "direct" && exampleSuggestion.action === "check" ? exampleSuggestion.checkId : null;
export const exampleReviewers: readonly string[] = exampleSuggestion.basis.reviewer.possible;

export const exampleWork: AssignedWork = { intentId: "i-rev-17", runId: "run-12", actor: "m-b", mode: "adversarial_review",
  goal: sharedView.goal, target, baseSnapshotId: "snap-17", currentSnapshotId: "snap-17",
  allowedCites: ["ev-17-rows"], revokedCites: [], recipientActive: true, actorIsAuthorOfBase: false };
const rawReport: unknown = { intentId: "i-rev-17", runId: "run-12", actor: "m-b", verdict: "pass" };
export const exampleVerdict: ReportVerdict = validateReport(rawReport, exampleWork);
export const exampleRejected: ReportRejection | null = exampleVerdict.ok ? null : exampleVerdict.reason;
```

## 8. sharedView 推演

1. **R0 通过**：版本 3、5、1 一致，`snap-17` 与 frozen 相符。**R1、R2 未命中**：`q-auth-prod` 为 `refused`，属于已有的否定决定，不再询问。
2. **R3 命中**：
   - `chk-amount-reconcile` 的 gap 与 `view.gaps` 一致。
   - 依赖的 `q-auth-replica` 为 `granted`，startCheck 为 clear 且 guard 相符。
   - 25 ≤ 40。
   - 结果为 `direct/check`，reasons 为 `[direct_check_available, review_prerequisite_missing]`，evidenceRefs 为 `[ev-17-rows]`。
   - 依赖 `q-auth-prod` 的 P1 路径不能用来生成检查。
3. **审阅者展望**：
   - m-a 作为 `snap-17` 的作者被排除（`author`）。
   - m-b 只列为“可能的独立审阅者”，`usableNow: false`，`blockedBy: [amount_reconcile]`。
   - 此时不派审阅，也不允许让 m-b 参与共创。
4. 预期 `exampleCheckId` 为 `"chk-amount-reconcile"`，`exampleReviewers` 为 `["m-b"]`。`exampleRejected` 为 `"self_acceptance"`。

## 9. 测试矩阵（test/collaboration.test.ts）

### 应得到的结果

| # | 场景 | 预期 |
|---|---|---|
| P1 | 上面的 sharedView 示例 | 返回 check，m-b 只作为后续可能的审阅者 |
| P2 | 简单改动：只有一份执行计划且 clear | 返回 execute，不经过任何模式 |
| P3 | 低峰命中率被当成高峰证据：E01 请求 need 为 direction_suspect，有获准的峰值检查 | 先返回 check；同一 needDigest 重放时 `alreadyHandled` 为真，只补查一次 |
| P4 | 没有可用检查，E01 请求 need 为 explanation | 返回 exploration，`countsAsReopen` 与 `reopen` 一致 |
| P5 | 方向已有，草案未处理失效窗口，有两位执行者 | 返回 co_design，预留 m-b，参与者为 m-a |
| P6 | 冻结后检查齐全，m-b 独立 | 返回 adversarial_review，参与者为 m-b |
| P7 | local_defect 且有执行计划 | 返回 execute；修法未知时返回 co_design |
| P8 | premise_invalid | 有补查手段时先 check；没有才 exploration |
| P9 | Synthesis 期间收到旧版反例，唯一审阅者参与过新版共创 | 回报 relevance 为 historical；返回 synthesis，`releaseBlocked: true` |
| P10 | 合法的空回报 | `no_new_hypothesis`、审阅 findings 为空但 coverage 非空、共创只报风险，都 ok |
| P11 | 没有候选（快照为 null） | 可选择 exploration 或 check，审阅者展望的 snapshotId 为 null |
| P12 | 已审阅、没有缺失检查、没有 gap | 返回 `stop: ready_for_acceptance` |

### 应被拒绝或改道

| # | 场景 | 预期 |
|---|---|---|
| N1 | binding 中 observation 不一致 | 返回 `wait: stale_input` |
| N2 | 目标在视图中为 `closed`，但 startCheck 被 blocked | 不得返回 check，也不得返回 stop |
| N3 | 检查依赖 `q-auth-prod`（refused），即使 startCheck 为 clear | 被排除 |
| N4 | estCost 为 41 | 被排除；需要花额度的模式在 `reviewReserveHeld` 为假时不选 |
| N5 | m-b 是 m-a 的别名（同一 principal） | 被排除（alias_of_author），返回 `wait: no_independent_reviewer` |
| N6 | 只有 m-a 能共创 | 返回 `wait: codesign_would_consume_reviewer` |
| N7 | 缺少 coauthorship 记录 | 无人独立（identity_unknown） |
| N8 | 达到重开上限 | 不再探索，独立复核仍可继续 |
| N9 | 用户目的为 review，但检查未齐 | 记下 `user_purpose_unmet`，不选审阅 |
| N10 | 回报含 `verdict:"pass"` | self_acceptance |
| N11 | 共创交来 findings | kind_mode_mismatch |
| N12 | runId 或 actor 不符 | binding_mismatch |
| N13 | 引用已撤销的材料或未许可的材料 | cite_revoked / cite_not_allowed |
| N14 | 收件人已撤权 | 首先返回 recipient_revoked |
| N15 | 作者提交审阅回报 | self_review |
| N16 | cancelled、unknownRuns 或子流程暂停 | stop 或 wait，换模式也无效 |
| N17 | 同一输入重复计算 | key 相同、结果相同，不产生新意图 |

## 10. 备选方案与理由

- **让 E01 直接调用 C01**：不采用。这会让两个模块耦合，重开次数和预算也有被重复计数的风险。改由引擎转写一份请求。
- **用预选标志或用户开关直接指定模式**：不采用。用户目的只作为一项要校验前置条件的输入。
- **加权打分选模式**：不采用。结果不可复核，平局也难以确定。改用固定优先级加码元序。
- **扩大 PolicyView**：B10 禁止。改用一份按版本绑定的 sidecar 输入。
- **一次返回多条建议**：不采用。引擎一次只登记一个决定，其余工作在下一轮重新计算。
