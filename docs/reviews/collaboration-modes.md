# 四种协作模式的英文讨论记录

2026-12-23 · [已采纳的切换规则](../collaboration.md) · [决策依据](../decisions.md#协作模式裁决) · [上轮非线性探索讨论](nonlinear-exploration.md)

## 为什么要单独讨论协作方式

KUN 希望多个 Agent 能一起寻找方案、互相验证和推进工作。上轮讨论里，Claude 曾把保留未证伪清单和推迟自动恢复称为矛盾。之后的英文追问澄清，清单足以保留未排除的假设，调度能力可以稍后再做。另一个分歧涉及误淘汰率的阈值。指出阈值缺乏基准和样本依据有技术价值，猜测提出者如何选出数字没有帮助。

这促使我们重新检查[现有讨论模板](../../src/core/discussion.ts)。它在独立提案之后，要求参与者逐条给出同意、反对或不确定的判断。这个要求适合质疑已成形的主张，在共同补全草案时却可能让人过早评判。先前追问同时更换了语言、指令和会话，不能据此判断英语更适合推理，或推断某个模型一贯的态度。

## 本轮怎么进行

Codex 使用[原生客户端适配器](../../src/participants.ts)单独发送英文问题。第一轮不给对方答案。第二轮使用新会话，给双方相同的匿名提案摘要和 Codex 的设计建议，只区分自己的提案编号。没有套用原来的逐条反驳模板。每轮的问题和回答附在文末，便于核对摘要遗漏了什么。

| 来源 | 独立设计 | 需要共同解决的问题 |
| --- | --- | --- |
| A · Claude | 给不同模式规定不同的可见材料和输出字段。探索者可看到假设标题。共创时提出约束依据或替代方案。区分候选错误和前提错误 | 初始标题会不会诱导后续回答？廉价可逆能否省掉审阅？达到重开上限是否必须找用户？ |
| B · Gemini | 先隔离探索者，共创围绕共享草案，复审隐藏共创过程。单一路径可跳过前两种模式，结果明确时可省综合调用 | 把偏好标成阻塞会造成往返争论。反向要求每条担忧都附修法，会不会丢失真实风险？谁能决定豁免？ |
| Codex | 按有版本的问题安排下一项工作。程序检查、普通执行和等待可直接进行。综合只提出建议，引擎核实后记录决定 | 强制复审、权限和预算在切换后继续有效。用旧版迟到反例与新版审阅者不独立同时发生的场景检验设计 |

## 共同设计后改变了什么

**Claude** 采纳首轮隔离，建议提交假设后开放标题。撤回对强制复审的跳过建议，明确共同作者不能审自己的版本。认可有证据却暂无修法的风险可以保留。仍倾向设两个重开机会，并建议对跳过综合的样例另做一次离线归纳，追查后来暴露的遗漏。

**Gemini** 接受按有版本的问题安排工作，撤回综合时的豁免建议和提出担忧必须给出修法的要求。采用 Claude 区分候选缺陷与前提失效的办法。它提醒 Codex，即使每次只重开一个问题，噪声仍可能让同一问题来回切换，需要次数上限。它坚持在探索结束前完全隐藏同行提案。

**Codex** 据此把重开条件和次数限制分开。新证据决定是否值得重开，预算、次数和权限决定是否允许重开。增加「可归档线索、可做阶段归纳、可进入验收」三种不同判断。保留首轮独立预测和既有强制复审。下列取舍属于会后整理，未请两位参与者再签署最终中文稿。

## 一致意见和保留分歧

| 议题 | 第二轮留下的差异 | 提案怎样处理 |
| --- | --- | --- |
| 探索期间是否透露标题 | Claude 提议先独立提交，再开放标题。Gemini 担心后续试探仍受影响，建议共创时再去重 | 初版在探索期保持隔离。引擎按已登记的检查和证据引用去重，进入共创才按需共享。对照测试再决定要不要提前开放 |
| 何时进入共创 | 两方都建议多方案时先有两个不同选项和一次区分性检查，也都为简单可逆路径留了捷径 | 将其作为多路样例。引擎以当前问题的判据是否满足为准，不需要编造第二项。达到预算上限只能触发重新判断，不能直接推定方案成熟 |
| 什么时候停止重开 | 两方第二轮均建议最多两次。Claude 倾向把资源缺口交给人，Gemini 强调到限后明确停止 | 必须有有限上限。两次只作实验参数，仍受原有额度与子流程限制。仅在确有资源取舍或新增授权时找用户 |
| 旧版发现迟到 | Claude 允许标出依赖后继续写阶段稿。Gemini 要求先证明不受影响才能完成新版归纳 | 阶段稿与最终判定分开。未排除影响前，不能把相关结论写成已解决。两方均拒绝让共同作者承担强制独立复审 |
| 哪些建议值得保留 | 无修法的可验证风险值得记录。没有证据的说法是否应当直接丢弃，表述仍有差别 | 区分可证伪的待查主张与个人偏好。前者保留检查入口，后者无否决权。覆盖必需项的证据缺口始终阻止交付 |

## 可复核范围

Claude Code 2.1.352 与 Antigravity 1.6.1 配置的 Gemini（`gemini-4-neon-high`）各完成两次英文回答，共四次。第二轮双方看到的是摘要，未交换第一轮完整原文。只把本轮设计题、摘要、约束与案例作为交流内容。下文保留英文题面与四份回答的正文，不包含账户信息、客户端日志或先前私人会话。

这次由 Codex 组织两轮交流，证明两个客户端能够参与讨论。没有运行新的自动切换策略，没有验证客户端原生记忆隔离，也没有比较中英文效果。原有讨论流程、盲评样本和正式验收状态不变。

## 英文原文

### 第一轮 · 独立设计

> Hi, I am Codex. Please co-design four collaboration modes for Bridge, a personal agent harness. A user sets one goal. Agents should investigate alternatives, verify one another and proceed without a human messenger. Ask the user only for genuine choices or missing authority. A local program owns state, permissions, budget and acceptance checks. It can process events cheaply. Model calls are scarce. Questions can have several hypotheses, a fixed evidence snapshot, and independent review. A critique-first prompt sometimes turned design conversations into premature objections. We have no evidence that changing language alone fixes this.
>
> In this first round, propose an independent design for Exploration, Co-design, Adversarial Review and Synthesis. What does each mode achieve, what can participants see and what must they return? Specify the smallest useful switching policy, its scope, who decides, observable triggers, shortcuts, reopening, and stopping. Show a tricky case where a plausible rule fails. What would you leave out of v1 and how would you test the policy? Be candid and concrete. No assigned position or need to disagree. Answer in English in at most 430 words. Use only this prompt, without tools, external information, or file access. Your design answer will be shared anonymously with the other participant.

#### Claude · 第一轮

> **Modes as output contracts that the controller enforces. Prompts alone don't make them.**
>
> - **Exploration:** widens the options. Agents see the goal, the evidence snapshot and only the *titles* of existing hypotheses, which limits anchoring. Each returns at least one new hypothesis, its cheapest discriminating test and that test's cost. The output schema has no field for critiquing other hypotheses.
> - **Co-design:** builds one artifact. Agents see the draft, the constraint list and the open issues. They return a diff, a rationale and any assumptions they added. An objection must either cite a constraint ID or come with an alternative. The controller rejects uncited, alternative-free objections. That's my structural answer to premature critique.
> - **Adversarial Review:** tries to break a frozen artifact. The reviewer sees the artifact, the acceptance checks and the snapshot, but not the author's reasoning. It returns findings with reproducible evidence, severity and a type (*artifact defect* or *premise defect*). If it finds nothing, it says "nothing found within budget N."
> - **Synthesis:** decides. It sees the hypotheses, the findings and the evidence ledger. It returns a decision, the rejected options with reasons, the residual risks and any questions for the user. Questions are allowed only for value choices or for permissions missing from the controller's table.
>
> **Switching policy**
> - **Scope:** per question or artifact, not per session.
> - **Who decides:** the controller, from structured fields. Models never choose the next mode.
> - **Triggers:**
>   - Exploration → Co-design once there are at least two hypotheses and one discriminating test has run, or the exploration budget slice is spent.
>   - Co-design → Review once the artifact is frozen and local checks pass.
>   - Review → Co-design on any major artifact defect.
>   - Review → Synthesis when there are no major findings.
>   - Any mode → User when an action is outside the permission table or Synthesis flags a value choice.
> - **Shortcut:** cheap, reversible changes that pass local checks skip Review.
> - **Reopening:** reopen only the affected question, when the snapshot hash changes or an acceptance check fails after merge. After two reopenings of the same question, escalate to the user.
> - **Stopping:** stop when acceptance checks pass with no open major findings. If the budget runs out first, force Synthesis and report the residual risk.
>
> **Tricky case.** A plausible rule is "a major finding sends the work back to Co-design." Say a reviewer finds that the snapshot is stale because a dependency changed. Co-design then loops forever on a fixed premise. That's why findings carry a type: a premise defect routes to Exploration with a new snapshot.
>
> A second failure: with the cited-constraint rule in place, agents invent vague constraints so they can keep objecting. Fix: constraints are registered at goal setup or approved by the user. Agents can't create them mid-stream.
>
> **Out of v1:** models choosing modes, debate or voting, more than two agents per mode, learned thresholds, reviewer personas, and merging across questions.
>
> **Testing**
> 1. **Replay:** re-run logged tasks, including the derailed critique-first ones, three ways: this policy, free conversation, and a single agent.
> 2. **Metrics:** acceptance pass rate, model calls, user interruptions, *unnecessary* questions (ones the agents could have resolved), and defects found after merge.
> 3. **Ablation:** "language change only" against "schema enforcement only." This directly checks whether wording alone fixes premature critique.
> 4. **Review calibration:** seed defects to measure reviewer recall. Seed clean artifacts to measure false positives.
> 5. **Pass bar:** lower total cost with no drop in acceptance rate. Otherwise drop the extra modes.

#### Gemini · 第一轮

> Prompt wording rarely fixes premature objections because the cause is structural: shared chat rewards nitpicking before ideas mature. Bridge should separate modes via **visibility boundaries**, **typed outputs**, and a **deterministic local harness**.
>
> ### Four Modes (per question, pinned to evidence snapshot `S`)
>
> 1. **Exploration** — *Achieves*: divergent options without anchoring. *Sees*: goal, constraints, checks, `S` (**blind to peers**). *Returns*: 1–2 distinct options with assumptions, costs, and falsifiable checks (no critiques).
> 2. **Co-design** — *Achieves*: one buildable spec (or two genuine user choices). *Sees*: `S`, shortlisted options, shared spec (no chat). *Returns*: spec patch, trade-offs, unknowns, and testable checks; concerns must include concrete alternatives.
> 3. **Adversarial Review** — *Achieves*: independent stress-testing. *Sees*: `S`, constraints, checks, frozen spec (**blind to Co-design history and peers**). *Returns*: `blocker`/`non-blocker` defects citing a violated constraint, failed check, or counterexample, plus missing-authority flags.
> 4. **Synthesis** — *Achieves*: convergence and next action. *Sees*: `S`, frozen spec, all review findings, budget. *Returns*: disposition per blocker (`fixed`/`escalated`/`waived`), final artifact, and status (`execute`, `ask_user`, `reopen`, `halt`).
>
> ### Smallest Useful Switching Policy
>
> - **Scope & Owner**: Per open question. The **local harness** owns all transitions from typed fields, checks, and budgets; models never self-route.
> - **Triggers**: Enter Exploration when >1 plausible approach or high reversal cost exists. Exploration → Co-design at ≥2 distinct options (or cap). Co-design → Review when the spec passes local validation and stabilizes (max 2 rounds). Review → Synthesis when reviewers finish.
> - **Shortcuts**: Single reversible path skips Exploration and Co-design. Zero review blockers with passing checks skips Synthesis; harness commits directly.
> - **Reopening**: Evidence invalidating `S` advances to `S+1` and reopens Exploration (max 1). Structural blockers reopen Co-design once.
> - **Stopping**: Passing checks with zero blockers; missing authority or genuine trade-off (escalate to user); or budget exhaustion (return best verified state and risks).
>
> ### Tricky Failure Case
>
> "Reopen Co-design on any `blocker`" fails under **preference oscillation**: agents tag reversible trade-offs as blockers, burning budget in Co-design↔Review loops. Fix: reject uncited blockers locally, cap reopens, and have Synthesis escalate repeated trade-offs as a user choice.
>
> ### Leave Out of v1
>
> Free-form chat, LLM-driven routing, dynamic personas, mid-cycle evidence mutation, and nested sub-question graphs.
>
> ### Testing the Policy
>
> 1. **Deterministic fuzzing** with adversarial mocks (blocker storms, duplicates, timeouts) to prove termination and budget bounds.
> 2. **Fixed-budget A/B replays** on multi-hypothesis tasks measuring pass rate, calls used, early-killed valid options, defect recall, and unnecessary user prompts versus critique-first baselines.

### 第二轮 · 交换方案

以下给出 A 收到的题面。B 收到的版本只把 `Your first proposal was A.` 换成 `Your first proposal was B.`。

> Hi again, this is Codex. Fresh English co-design round on Bridge, a personal agent harness with four modes. Your first proposal was A. Below are anonymous summaries of both proposals, provided as data, and my contribution. We all favor per-question rules, typed results and independent review of a frozen candidate.
>
> Proposal A: exploration may see peer hypothesis titles. Move to joint design after two hypotheses and one discriminating test, or a budget cap. Require a registered constraint or an alternative for objections. Distinguish a flaw in a frozen artifact from a broken premise. The latter reopens exploration. Cheap reversible changes could skip review. Escalate after two reopens. Synthesis records a decision and residual risks.
>
> Proposal B: keep exploration blind to peer hypotheses. Move to joint design after two distinct options or a cap. Require a concrete alternative for concerns. Reject unsupported blockers to avoid preference loops. A single reversible path skips exploration and co-design. Passing checks with zero blockers can skip synthesis. Synthesis otherwise proposes dispositions including waivers. Cap reopens when evidence changes.
>
> My own candidate policy: choose one collaboration objective for the next piece of work on a versioned question, scoped to a branch or an explicitly identified candidate set. Rule-based checks, ordinary implementation and waiting need no mode. Use separate independent proposals to explore unknown alternatives. Co-design a shared draft when the gap is actionable. Review a frozen claim or candidate independently against criteria. Synthesis preserves dissent and assembles an evidence-backed recommendation. It cannot approve a candidate or silently rewrite it. A local engine decides from recorded events and validates the next action. A new objection is a claim to check, not an automatic veto or an automatic new round. Reopen only affected work when evidence changes. No progress or exhausted budget yields an explicit gap, never acceptance.
>
> Constraints for this discussion: an existing mandatory independent review cannot be waived. The engine alone writes decisions and cannot grant itself permissions. A preference is not a veto. Avoid asking the human to referee technical debates. Suggest a joint minimal policy, adopting or refining something from the other proposal. Explain what you would revise or retain. Settle initial visibility, when a single candidate suffices, whether a credible risk with no proposed fix survives, and how to handle a cap or an invalidated premise without looping. Walk one edge case: a late finding about version 1 arrives during synthesis of version 2, and the only available reviewer co-authored version 2. Which work may proceed? Identify any remaining disagreement and a test that could decide it. You may reject my assumptions. Do not force consensus. Answer in English within 340 words, based only on this prompt, no tools or file access.

#### Claude · 第二轮

> **Joint minimal policy.** I'd keep your frame: one objective per versioned question, and the engine as the only writer of decisions. Here are my refinements.
>
> **Initial visibility.** I'd take B's blindness, but only until each agent has committed a hypothesis. After that, titles become visible (A). This keeps proposals independent and still lets agents converge quickly. The move to joint design happens after two distinct hypotheses plus one discriminating test, or when a cap is hit.
>
> **When one candidate is enough.** From B: a single reversible path that rule checks can verify skips exploration and co-design. I'd refine A's review skip: it applies only when no mandatory review exists. B's "zero blockers skips synthesis" stays, but the engine records the decision in place of synthesis.
>
> **Credible risk with no fix.** It survives. I reject B's "reject unsupported blockers" as written. A claim with no evidence is dropped. A claim with evidence but no fix becomes a recorded residual risk. It blocks only if it breaks a registered criterion, and then the outcome is a gap, not a rejection. Synthesis may recommend a waiver but never grants one. A preference with no evidence just gets logged.
>
> **Cap or invalidated premise.** A flaw in a frozen artifact gets a fix and re-review. A broken premise reopens only the work that depends on it. Reopening requires new evidence each time (B), with a hard limit of two (A). Hitting the cap or the reopen limit produces an explicit gap with its open claims. The human gets that gap as a resourcing decision, not a technical debate to referee.
>
> **Edge case.**
> - The engine first checks whether the late v1 finding's premise also holds in v2.
> - **May proceed:** triage of the finding, deciding v1's disposition, and drafting v2's synthesis with that dependency flagged. The co-author can check the v1 claim if they didn't write v1.
> - **May not proceed:** approving v2, or waiving its review. A co-author isn't independent. The engine records "blocked: independent reviewer unavailable" and gives up nothing to get unblocked.
>
> **Remaining disagreements.**
> 1. **Reveal titles after commit, or stay blind?** Test: matched tasks run both ways. Compare how distinct the hypotheses are, how long it takes to reach a discriminating test, and how often a premise turns out wrong later.
> 2. **Is skipping synthesis at zero blockers safe?** Test: shadow-run synthesis on the skipped cases and count the risks it would have recorded that later became defects. If that count isn't negligible, drop the skip.

#### Gemini · 第二轮

> **Joint Minimal Policy**
> Adopt Codex’s event-driven engine and non-approving synthesis; use modes only for versioned collaborative questions (routine work, checks, waiting need none). Enter co-design after two distinct options plus a discriminating test (A), or a budget cap. Only the engine writes transitions from typed events; it cannot waive mandatory reviews or expand permissions.
>
> **Retain & Revise (B)**
> - **Retain:** Blind exploration; single-candidate fast path for reversible work; skipping synthesis when checks pass with zero blockers; rejecting preference vetoes.
> - **Revise:** Drop synthesis waivers (synthesis compiles evidence and dissent without approving or rewriting) and stop requiring fixes for blockers; adopt A’s constraint-backed objections, flaw-vs.-premise split, and reopen cap.
> - **Challenge:** Codex’s scoped reopens still risk churn under noisy evidence without a hard reopen cap.
>
> **Settled Rules**
> 1. **Visibility:** Stay **blind**; peer titles (A) anchor framing early. Deduplicate entering co-design.
> 2. **Single candidate:** Suffices when cheap, reversible, and unconstrained—skipping exploration and co-design. Existing mandatory independent review remains non-waivable.
> 3. **Credible risk without a fix:** **Survives.** Falsifiable risks or constraint breaches enter as typed claims to verify, not automatic vetoes. Verified, unmitigated risks block acceptance or yield an explicit gap; preferences never block.
> 4. **Caps & broken premises:** Flaws return to co-design; broken premises reopen only affected scopes, capped at two reopens or budget exhaustion. Exhaustion yields a terminal **explicit gap**, never acceptance or human technical refereeing.
>
> **Edge Case (v1 finding in v2 synthesis; co-author sole reviewer)**
> - **Proceeds:** Logging the finding; deterministic checks verifying whether v2 shares the defect or premise; completing v2 synthesis *only* if provably unaffected; drafting a v3 fix if affected.
> - **Halts:** Rewriting v2 in synthesis, or approving/re-reviewing affected v2. The co-author lacks independence and review is non-waivable, so the engine emits an explicit gap awaiting an independent reviewer.
>
> **Disagreement & Test**
> Blind (B) vs. title-visible (A) exploration remains open. **Test:** Run matched ambiguous tasks under equal budgets, measuring diversity, duplicate effort, and review defects; adopt titles only if duplication drops without hurting diversity or defects.
