# E01 探索纯规则设计 v1

> 适用文件：`src/core/exploration.ts`（将来实现）、`test/exploration.test.ts`。依赖仅限 B10 的 `./goal.ts` 类型与 `sharedView`。本文只给设计，没有运行任何测试。

## 1. 范围与权限边界

- E01 是纯函数 `decideExploration(view, input)`：不调用 LLM，不读时钟，不做 IO、排队或派工。每次调用只产出一个"下一步建议"，外加若干分支动作。它不写状态，也不绑定执行者。
- **引擎**负责写入、决定、绑定执行者和派工：B11 负责认证、去重和原子提交，领取前再复核；B12 负责处理 `unknown` 运行的恢复；B14 负责就绪判定。E01 不实现上述任何一项。
- E01 与 C01 互不导入。E01 需要协作时，只向引擎返回 `CollaborationNeed`，内容为一个问题及其版本、路径范围、未满足需求和理由。由引擎把它投影到同一份 `PolicyView` 上交给 C01。E01 的输出中永远不出现模式、执行者或模型。
- `PolicyView` 刻意保持稀疏，B10 不做修改。E01 需要的其余状态都放在 `ExplorationInput` 中。这些状态由引擎从账本派生，并通过 `ExplorationBinding` 绑定到同一个 `viewVersion`、目标修订、授权版本、E01 策略版本、候选观察号和规则版本。只要绑定不一致，结果就是 `invalid`。
- **权限只来自 B10 `startCheck`。** 一条路径可用，当且仅当引擎针对这条路径的确切 `WorkIntent` 调用 B10 后得到 `clear`，并且满足以下全部条件：intent 的 goal、修订、授权版本与 view 一致；`requires` 与 `view.paths[].requires` 按 (questionId, version) 集合相等；`guard` 与绑定的四个字段一致。问题状态 `granted`、`closed`，以及缺失的字段，都不能推出许可。没有 startCheck 就视为拒绝。
- 假设、预测和停滞信号只是数据。`claimRef` 只引用已存储的 ModelClaim，不赋予任何权力。

## 2. 声明

```ts
import type { GoalRef, PolicyView, QuestionRef, StartCheck, WorkIntent } from "./goal.ts";
import { sharedView } from "./goal.ts";

export type LoadWindow = "peak" | "off_peak" | "pre_fault";
export interface Prediction { readonly check: string; readonly window: LoadWindow; readonly expect: "pass" | "fail" }
export interface Hypothesis {
  readonly hypothesisId: string; readonly question: QuestionRef;
  readonly predictions: readonly Prediction[]; readonly claimRef: string;
}
export type BranchState = "live" | "suspended" | "eliminated" | "stopped";
export interface WakeCondition {
  readonly missing: string; readonly window: LoadWindow;
  readonly on: "observation_committed" | "authority_changed" | "budget_changed"; readonly pathId: string | null;
}
export interface BranchNode {
  readonly branchId: string; readonly hypothesisId: string | null; readonly parents: readonly string[];
  readonly state: BranchState; readonly basis: readonly string[]; readonly wake: WakeCondition | null;
}
export interface Observation {
  readonly ref: string; readonly pathId: string; readonly check: string; readonly window: LoadWindow;
  readonly coversFault: boolean; readonly quality: "clean" | "noise" | "timeout" | "denied" | "missing";
  readonly result: "pass" | "fail" | null; readonly reproduced: boolean; readonly runId: string;
}
export interface RunRecord {
  readonly runId: string; readonly branchId: string;
  readonly outcome: "succeeded" | "failed" | "unknown"; readonly costUsd: number | null;
}
export interface PathCheck {
  readonly pathId: string; readonly check: string; readonly window: LoadWindow;
  readonly coversFault: boolean; readonly needsCandidate: boolean; readonly satisfiesGap: string | null;
}
export interface PathStart { readonly pathId: string; readonly intent: WorkIntent; readonly check: StartCheck }
export interface QuestionLedger {
  readonly questionId: string; readonly branchesCreated: number; readonly reopens: number;
  readonly stallJudgments: number; readonly asks: number; readonly supplemented: readonly string[];
}
export interface ExplorationCaps {
  readonly maxBranches: number; readonly maxLive: number; readonly maxReopens: number;
  readonly maxStallJudgments: 1; readonly maxAsks: number;
}
export declare const E01_CAPS_V1: ExplorationCaps;
export interface ExplorationBinding {
  readonly viewVersion: number; readonly goal: GoalRef; readonly authorityVersion: number;
  readonly policyVersion: number; readonly candidateObservation: number; readonly rulesVersion: number;
}
export interface StallSignal {
  readonly rule: "rework_repeated" | "metric_flat" | "complexity_up_untested"; readonly runIds: readonly string[];
}
export type Trigger =
  | { readonly t: "question_opened"; readonly id: string }
  | { readonly t: "hypotheses_returned"; readonly id: string; readonly hypotheses: readonly Hypothesis[] }
  | { readonly t: "observation_committed"; readonly id: string; readonly ref: string }
  | { readonly t: "stall_signaled"; readonly id: string; readonly signal: StallSignal }
  | { readonly t: "premise_invalidated"; readonly id: string; readonly evidenceRef: string; readonly branchIds: readonly string[] }
  | { readonly t: "local_defect"; readonly id: string; readonly evidenceRef: string };
export interface ExplorationInput {
  readonly binding: ExplorationBinding; readonly target: QuestionRef; readonly trigger: Trigger;
  readonly consumedTriggerIds: readonly string[]; readonly hypotheses: readonly Hypothesis[];
  readonly branches: readonly BranchNode[]; readonly observations: readonly Observation[];
  readonly runs: readonly RunRecord[]; readonly ledger: QuestionLedger;
  readonly starts: readonly PathStart[]; readonly pathChecks: readonly PathCheck[];
}
export type InvalidReason =
  | "view_version" | "goal" | "authority_version" | "policy_version" | "target_absent" | "target_version"
  | "branch_unknown" | "branch_parent_unknown" | "branch_cycle" | "hypothesis_question_mismatch" | "ledger_question_mismatch";
export type PathDenial =
  | "unknown_path" | "start_check_missing" | "start_check_blocked" | "start_check_stale" | "intent_mismatch"
  | "guard_mismatch" | "needs_candidate" | "budget_unknown" | "over_budget" | "no_discrimination";
export type ExplorationReason =
  | "simple_direct_check" | "discriminating_prediction" | "paraphrase_merged" | "resurrection_refused" | "untestable"
  | "shared_check_charged_once" | "falsified_direct" | "weak_noise" | "weak_timeout" | "weak_denied"
  | "missing_observation" | "window_mismatch" | "load_not_covering_fault" | "not_reproduced" | "unverified_provenance"
  | "supplement_once" | "supplement_already_done" | "first_stall_judgment" | "stall_already_judged" | "stall_unsupported"
  | "premise_supplement_first" | "premise_reopen" | "reopen_cap" | "branch_cap_truncated" | "no_discriminating_check"
  | "budget_unknown_freeze" | "path_denied" | "no_candidate" | "explanation_missing" | "ask_cap"
  | "question_satisfied" | "question_inactive" | "evidence_other_version" | "local_defect_outside_exploration"
  | "acceptance_failed_reevaluate";
export type UnmetNeed = "explanation_missing" | "explanation_contradicted" | "stall_unexplained" | "results_unreconciled";
export interface CollaborationNeed {
  readonly question: QuestionRef; readonly viewVersion: number; readonly pathScope: readonly string[];
  readonly unmet: UnmetNeed; readonly reasons: readonly ExplorationReason[];
}
export type BranchAction =
  | { readonly a: "eliminate"; readonly branchId: string; readonly evidenceRefs: readonly string[] }
  | { readonly a: "suspend"; readonly branchId: string; readonly wake: WakeCondition };
export type Next =
  | { readonly n: "continue"; readonly branchIds: readonly string[]; readonly pathId: string; readonly costUsd: number; readonly supplementKey: string | null }
  | { readonly n: "fork"; readonly parentBranchId: string | null; readonly hypothesisIds: readonly string[]; readonly pathId: string; readonly costUsd: number }
  | { readonly n: "suspend"; readonly wake: WakeCondition }
  | { readonly n: "reopen"; readonly fromBranchIds: readonly string[]; readonly premiseRef: string; readonly hypothesisIds: readonly string[] }
  | { readonly n: "stop"; readonly outcome: "satisfied" | "no_affordable_check" | "cap_reached" | "no_new_explanation" | "question_inactive" }
  | { readonly n: "ask"; readonly need: CollaborationNeed };
export interface Affected {
  readonly decisionKey: string; readonly affectedPaths: readonly string[];
  readonly deniedPaths: readonly { readonly pathId: string; readonly why: PathDenial }[];
  readonly openQuestions: readonly QuestionRef[]; readonly reasons: readonly ExplorationReason[];
}
export type ExplorationResult =
  | { readonly r: "invalid"; readonly reasons: readonly InvalidReason[] }
  | { readonly r: "duplicate"; readonly triggerId: string }
  | ({ readonly r: "no_change" } & Affected)
  | ({ readonly r: "decided"; readonly next: Next; readonly actions: readonly BranchAction[] } & Affected);

export declare function decideExploration(view: PolicyView, input: ExplorationInput): ExplorationResult;
export declare function classifyHypothesis(
  h: Hypothesis, known: readonly Hypothesis[], branches: readonly BranchNode[], checks: readonly PathCheck[]
): "new_path" | "paraphrase" | "resurrection" | "untestable";
export declare function eligiblePath(
  view: PolicyView, input: ExplorationInput, pathId: string
): { readonly ok: true; readonly costUsd: number } | { readonly ok: false; readonly why: PathDenial };

// —— 可类型检查的示例（消费 sharedView）——
const target = sharedView.questions[0].ref;
const p1 = sharedView.paths[0];
const p2 = sharedView.paths[1];
const binding: ExplorationBinding = {
  viewVersion: sharedView.viewVersion, goal: sharedView.goal, authorityVersion: sharedView.authorityVersion,
  policyVersion: sharedView.policies[0].version, candidateObservation: 17, rulesVersion: 1,
};
const intentBase = { goalId: sharedView.goal.goalId, goalRevision: sharedView.goal.goalRevision,
  actor: "engine", root: target, authorityVersion: sharedView.authorityVersion } as const;
const starts: readonly PathStart[] = [
  { pathId: p1.pathId, intent: { ...intentBase, intentId: "i-p1", requires: p1.requires },
    check: { r: "blocked", blockers: [{ question: p1.requires[0], status: "refused", targeted: true, actionable: false }] } },
  { pathId: p2.pathId, intent: { ...intentBase, intentId: "i-p2", requires: p2.requires },
    check: { r: "clear", guard: { goalRevision: binding.goal.goalRevision, authorityVersion: binding.authorityVersion,
      observation: binding.candidateObservation, rulesVersion: binding.rulesVersion } } },
];
const amount: Prediction = { check: "amount_reconcile", window: "peak", expect: "fail" };
const hDup: Hypothesis = { hypothesisId: "h-dup", question: target, claimRef: "claim-1",
  predictions: [amount, { check: "dup_refund_id", window: "peak", expect: "fail" }] };
const hLag: Hypothesis = { hypothesisId: "h-lag", question: target, claimRef: "claim-2",
  predictions: [amount, { check: "audit_write_lag", window: "peak", expect: "fail" }] };
const hDupParaphrase: Hypothesis = { ...hDup, hypothesisId: "h-dup-2", claimRef: "claim-3" };
const peak = (pathId: string, check: string, gap: string | null): PathCheck =>
  ({ pathId, check, window: "peak", coversFault: true, needsCandidate: false, satisfiesGap: gap });
export const exampleInput: ExplorationInput = {
  binding, target, trigger: { t: "hypotheses_returned", id: "ev-h1", hypotheses: [hDup, hLag, hDupParaphrase] },
  consumedTriggerIds: [], hypotheses: [], observations: [], runs: [], starts,
  branches: [{ branchId: sharedView.branches[0].branchId, hypothesisId: null, parents: [], state: "live", basis: [], wake: null }],
  ledger: { questionId: target.questionId, branchesCreated: 0, reopens: 0, stallJudgments: 0, asks: 0, supplemented: [] },
  pathChecks: [peak("P1", "dup_refund_id", null), peak("P2", "amount_reconcile", "amount_reconcile"),
    peak("P2", "dup_refund_id", null), peak("P2", "audit_write_lag", null)],
};
export const expectedNext: Next = { n: "fork", parentBranchId: "b-1", hypothesisIds: ["h-dup", "h-lag"], pathId: p2.pathId, costUsd: p2.estCost };
export function runExample(): ExplorationResult { return decideExploration(sharedView, exampleInput); }
```

## 3. 确定性判定顺序

按 R0 到 R9 依次执行。某条规则一旦产生结果，后面的规则不再执行。
- 所有集合先按 ID 的 UTF-16 码元升序排列再处理。
- `decisionKey` 固定为 `${viewVersion}/${questionId}@${version}/${trigger.id}`。
- `reasons` 按规则触发的先后顺序追加，不去重排序。

- **R0 绑定。** 依次检查 binding 与 view 的 viewVersion、goal、authorityVersion，以及 E01 的策略版本；再检查 target 是否存在于 `view.questions` 且版本相同；所有 BranchNode 的 ID 都应在 `view.branches` 中；父节点必须存在且不成环；假设和账本的 questionId 必须属于 target。任何一项失败都返回 `invalid`，并列出全部失败原因。
- **R1 去重。** `trigger.id` 已出现在 `consumedTriggerIds` 中时，返回 `duplicate`，不产生新的工作。
- **R2 问题状态。** 状态为 `pass` 时 stop(satisfied)。状态为 `withdrawn` 时 stop(question_inactive)。状态为 `fail` 时记 `acceptance_failed_reevaluate`，带着所有未淘汰的假设继续往下执行。其余状态（包括 `closed` 和 `refused`）一律不解释为成功或许可。
- **R3 资源冻结。** 只要 `runs` 中有一条 `costUsd === null` 或 `outcome === "unknown"`，所有路径都按 `budget_unknown` 拒绝。未知用量不能当作零。
- **R4 证据归类。** 先处理本次触发带来的观察，规则见 §4.2。
  - 观察所属问题的版本不是当前版本时，记 `evidence_other_version`，返回 `no_change`。旧回报仍归属原版本。
  - 触发为 `local_defect` 时，记 `local_defect_outside_exploration`，返回 `no_change`。只修候选，不改动任何分支。
- **R5 前提失效。** 先确认 `evidenceRef` 是一条干净证据，且不在原分支的 basis 中。
  1. 如果存在尚未补查过的可用路径能检验这个前提，就 continue，并记 `premise_supplement_first`。
  2. 补查过后仍没有存活假设能解释，并且 `reopens` 未达上限，就 reopen：以失效节点为父节点新建子节点，新的 branchId 由引擎分配。
  3. 达到上限时 stop(cap_reached)。
- **R6 停滞。** 停滞信号的 runIds 必须非空，且每个 runId 都在 `runs` 中，所属分支也存在，否则记 `stall_unsupported` 并忽略该信号。
  - `stallJudgments` 为 0 时返回 ask(stall_unexplained)，同时保留所有分支。停滞永远不导致淘汰。
  - `stallJudgments` 已为 1 时记 `stall_already_judged`，转到 R7。改写假设或重复计时都不会重新触发判断。
- **R7 假设归类。** 对返回的每条假设调用 `classifyHypothesis`。只有 `new_path` 能进入候选集，其余各记对应理由。
- **R8 选路径。** 用 `eligiblePath` 筛选。排序依次比较：
  1. 区分的存活假设对数，多者优先；
  2. 覆盖 target 缺口的检查数，多者优先；
  3. `estCost`，低者优先；
  4. pathId，升序。

  被拒的路径全部写入 `deniedPaths`。
- **R9 定下一步。** 记存活与新增的假设集合为 L。
  1. **简单任务。** |L| ≤ 1，且排名第一的路径能覆盖缺口，就 continue（`simple_direct_check`），不分叉。
  2. **有可区分的路径。** |L| ≥ 2 且排名第一的路径至少区分一对假设：有新假设时 fork，否则 continue。fork 受 `maxBranches` 和 `maxLive` 约束。新假设按"对选中路径的区分对数降序、ID 升序"截断，被截断的记 `branch_cap_truncated`。
  3. **没有可区分的路径。** 不盲目扩宽。存在缺失观察时返回 suspend，并给出唤醒条件。
  4. **L 为空。** `asks` 未达上限时返回 ask(explanation_missing)，否则 stop(no_new_explanation)。如果所有路径都因预算被拒，则 stop(no_affordable_check)。

## 4. 关键判别

### 4.1 预测与同义改写

只比较"可检验键"：`(check, window)` 必须出现在 `pathChecks` 中。每条假设在可检验键上形成一个映射，取值为 pass、fail 或沉默。文字内容不参与比较。

| 归类 | 条件 |
| --- | --- |
| 同义改写 | 与某条未淘汰的假设映射完全相同。不新增分支，`claimRef` 只作为数据保留。 |
| 复活 | 与已淘汰的假设映射相同。拒绝。已淘汰的节点永不复活，只能经 R5 新建子节点。 |
| 不可检验 | 可检验键为空。 |
| 新路径 | 不属于以上任何一种。 |

一条路径"区分"两条假设，指这条路径的某个检查键上，两者映射不同，沉默与给出预测也算不同。换一个提出者重复同一预测只算复查。

### 4.2 缺失、证伪与弱观察

一条观察只有同时满足以下全部条件，才能淘汰预测与之相反的那条假设（`falsified_direct`）：
- `quality === "clean"`；
- `reproduced` 为真；
- ref 出现在 `view.evidence` 中，且 check 与 result 一致，否则记 `unverified_provenance`；
- 窗口与预测相同，否则记 `window_mismatch`；
- 对 peak 或 pre_fault 预测，`coversFault` 为真，否则记 `load_not_covering_fault`。

观察质量为 noise、timeout 或 denied 时，只能暂挂或标记未验证；为 missing 时登记缺口。低峰时段通过不能排除高峰故障。

**两种原因可能同时成立。** 支持 A 的证据从不淘汰 B，只有直接矛盾才淘汰。stop(satisfied) 只看问题是否已为 `pass`。

**补查只做一次。** 补查键为 `${hypothesisId}:${check}:${window}`。只有当这个键不在 `ledger.supplemented` 中，且存在可用路径时，才 continue 并携带 `supplementKey`，否则 suspend。同一事件重复投递时由 R1 拦截；内容不同但缺口相同的事件，也只补查一次。

### 4.3 费用与上限

- 一次决定只计入所选路径的 `estCost`。多个分支共享同一次观察时不重复计费（`shared_check_charged_once`），证据权重按不同 ref 的个数计。
- 判定只读取 `remainingNetOfReserve`，因此永远碰不到最终复核预留。
- 上限计数器按 questionId 跨版本累计，并由引擎从已提交的决定按 decisionKey 去重派生。E01 不负责递增，切换模式或升级版本都不会清零。v1 取值：maxBranches 4，maxLive 2，maxReopens 2，maxStallJudgments 1，maxAsks 2。
- E01 只能从 `view.paths` 中选路径。`pathScope` 只包含通过 eligiblePath 的路径，不会请求扩大授权。
- 没有候选时（`candidateSnapshotId === null`），E01 照常工作，只拒绝 `needsCandidate` 的路径，并记 `no_candidate`。

## 5. 去重、恢复、失效与终止

- **去重。** 同一 `trigger.id` 的去重由 B11 负责；E01 的 R1 是第二道防线。
- **恢复。** 引擎从账本重建 input，再次调用会得到相同的输出。
- **失效。** 目标修订、授权版本或规则版本一旦变化，绑定随之失效。引擎必须重新投影，并对每条路径重新调用 B10 startCheck。旧结果不能沿用。
- **终止条件。** 问题已为 pass、上限耗尽、没有可负担的检查、没有新解释，或问题已撤回，都会终止。淘汰分支不等于取消目标。

## 6. 示例

**sharedView。** P1 依赖的 `q-auth-prod` 状态为 refused，B10 返回 blocked，因此 deniedPaths 中记 P1 为 `start_check_blocked`。P2 有确切 intent 的 clear 结果，guard 为 (2, 5, 17, 1)。P2 费用 25 ≤ 40，且能用 `dup_refund_id` 和 `audit_write_lag` 区分 h-dup 与 h-lag；h-dup-2 是同义改写。预期结果为 decided，next 等于上文的 `expectedNext`；affectedPaths 为 ["P2"]；openQuestions 为 [target]；reasons 依次为 paraphrase_merged、discriminating_prediction、shared_check_charged_once。剩余的 15 不会被 P1 动用。

**注入事件：**
1. **低峰命中率被当作高峰证据。** 低峰观察记 `window_mismatch`，不淘汰任何假设，continue 到获准的峰值路径补查一次。同一事件重放时返回 duplicate。
2. **局部缺陷。** 返回 no_change。
3. **前提失效。** 先补证；补证后仍缺解释，才 reopen 依赖它的节点。原证据、已用额度和无关问题的有效判断都保留。
4. **旧版反例迟到。** 记 `evidence_other_version`，返回 no_change，不影响当前版本的分支。

**简单改动。** 只有一条假设，P2 能覆盖缺口，结果是 continue，不分叉也不 ask。

## 7. 测试矩阵

| # | 类型 | 输入 | 期望 |
| --- | --- | --- | --- |
| 1 | 正 | sharedView 示例 | fork h-dup/h-lag 走 P2，费用 25，P1 被拒 |
| 2 | 正 | 单假设，有直接检查 | continue，`simple_direct_check` |
| 3 | 正 | 低峰观察对应高峰预测 | 不淘汰，补查一次 |
| 4 | 负 | 同一 trigger.id 重放 | duplicate |
| 5 | 负 | 新 id 但补查键相同 | 不再补查，suspend |
| 6 | 正 | 干净、复现、覆盖故障的反证 | eliminate 对应分支 |
| 7 | 负 | noise、timeout、denied | 不淘汰 |
| 8 | 负 | ref 不在 `view.evidence` 中 | `unverified_provenance` |
| 9 | 正 | 首次停滞，有运行记录 | ask(stall_unexplained)，不淘汰 |
| 10 | 负 | 第二次停滞 | 不再 ask |
| 11 | 负 | 停滞信号没有运行记录 | `stall_unsupported` |
| 12 | 负 | 改写假设或复活已淘汰假设 | 不新增分支 |
| 13 | 正 | 前提失效且可补查 | 先 continue 补证 |
| 14 | 正 | 补证后仍缺解释 | reopen 新子节点，旧节点仍为 eliminated |
| 15 | 负 | reopens 已达上限 | stop(cap_reached) |
| 16 | 负 | 缺少 startCheck、intent 不一致或 guard 不一致 | 路径被拒 |
| 17 | 负 | 问题状态为 closed 或 granted，但没有 clear | 不予许可 |
| 18 | 负 | 有 costUsd 为 null 的运行 | 冻结所有路径 |
| 19 | 负 | 绑定 viewVersion 不一致 | invalid |
| 20 | 正 | 没有候选 | 只拒绝 needsCandidate 的路径 |
| 21 | 负 | 估算费用超过 40 | over_budget，不动用预留 |
| 22 | 正 | 两个原因同时成立 | 两条分支都保留 |
| 23 | 负 | 旧版证据 | no_change |
| 24 | 负 | local_defect | no_change |
| 25 | 正 | L 为空 | ask(explanation_missing)；asks 用完后 stop(no_new_explanation) |
| 26 | 正 | 两条路径打分相同 | 选择结果由 cost 和 pathId 决定 |

## 8. 备选方案与取舍

- **用文本相似度判断同义改写。** 不采用。结果不确定，而且可以被改写绕过。改用"可检验键上的预测映射"比较。
- **按问题版本计上限。** 不采用。版本一升级计数就清零。改为按 questionId 终身累计。
- **由问题状态 granted 推出许可。** 不采用。B10 的 closed 等状态可能表示否定事实。改为要求针对确切 intent 的 startCheck。
- **E01 直接调用 C01。** 不采用。这会造成两者相互依赖，并让 E01 越权去选择模式。改为返回 `CollaborationNeed`，由引擎投影。
- **一次调用返回多个下一步。** 不采用。这会增加原子提交和恢复的复杂度。改为每次只返回一个 next，外加分支动作。
- **用标志位声明"简单任务"。** 不采用，这等于把路径决策交给了标志位。改为由缺口、可用检查和存活假设数量推导。
