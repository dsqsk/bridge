# 原生客户端接入核验（B05）

## 当前核验 · 2026-12-26（基线 1db7533）

> 第三轮更正（2026-12-26），按 [B05 第二轮复审](reviews/B05.md#第二轮--codex-独立复审--2026-12-26)的 B05-01 至 04 修改。首版写在提交 `707c27a` 里。首版中以下说法已被本节更正，不再作为当前结论：“确认无效不会启动客户端”“只读一次”“工作树受限”“书面授权”“试点当天重签”“固定不同家族”“Claude 没有免费的查询命令”“CodexReviewer 的目标级审阅没测过”“接入缺口只是推断”。每条的更正理由见 [B05 第三轮](reviews/B05.md#第三轮--按-b05-01-至-04-更正--2026-12-26)。

**结论分三件事，互不代替。**

| 事项 | 当前结论 |
| --- | --- |
| 计费核验 | **Codex：**19:24 用 dev 工作树的记录跑 `check`，结果成功，计费为 `no-extra-charges`。这份记录到 2026-12-27T08:34:35Z 失效。主工作树的记录已过期，结果为未确认。**Claude、agy：**讨论配置里的声明缺 `path` 和 `account`，结果为 `unknown`。这里只说明计费检查当时的结果，不等于可以派工 |
| B05 本次核验任务 | 第三轮已更正，**待集成者复审**。还没有通过 |
| R03 项目准入 | **没有准入。**KUN 还没有明确授权项目、副本和接收方。已核对的“交互作者 + 审阅”组合在交接中都会被拒，见[接入缺口](#接入缺口已有临时实测)。B05 不授权 R03 |

本节取代下方 2026-12-25 的结论。旧记录保留，只供追溯。交接记录见 [B05 审阅记录](reviews/B05.md)。

### 证据来源与边界

- **实测 A（集成者摘要）。** 2026-12-26T11:22:28.515Z（上海时间 19:22）采集，脱敏摘要在 `.bridge/b05/summary.json`。环境：Node v22.17.0，`os` 为 27.2.1，代码 `1db7533`。作者这一轮读到了这个文件（首轮读取被拒）。文件里没有账户编号、邮箱或凭证。
- **实测 B（集成者独立复验）。** 上海时间 19:24 至 19:32（UTC 11:24 至 11:32），同一台机器、同一套代码，分四组，逐项写在[复审第二轮](reviews/B05.md#独立复验证据供作者引用)。作者只引用集成者给出的结果，没有看到原始输出。
- **作者没有做的事。**没有启动任何真实客户端，没有读取其他 `.bridge` 文件，没有联网。
- **两个工作树。**“主工作树”是仓库的原始检出，“dev 工作树”是 `.bridge/worktrees/dev`。两边各有一份 `.bridge/b06/confirmation.json`。B05 修订分支自己的记录不参与。

### 预检实际运行了什么

[`NativeParticipant.check`](../src/participants.ts#L237) 会启动客户端进程，但不调用模型：

1. 解析真实路径，运行一次 `--version`（[L247–L250](../src/participants.ts#L247)）。
2. 运行登录状态命令（[L270](../src/participants.ts#L270)）。Claude 和 agy 从输出里取账户摘要。Codex 登录时不给出账户（[L278–L289](../src/participants.ts#L278)）。
3. 调用计费回调（[L294](../src/participants.ts#L294)）。
   - Codex 用 `recordedBilling`：先读确认记录。记录不合格，或记录里的路径与本次真实路径不同，就直接返回 `unknown`，不启动额度查询（[participants.ts L397–L399](../src/participants.ts#L397)、[codex-billing.ts L56](../src/codex-billing.ts#L56)）。记录有效时，启动一次 `codex app-server` 读取 `account/rateLimits/read`（[L60](../src/codex-billing.ts#L60)、[L127](../src/codex-billing.ts#L127)）。这一步会联网，但不调用模型。
   - Claude、agy 用 `statedBilling`，只核对声明，不启动进程（[L377–L385](../src/participants.ts#L377)）。
4. 计费为 `unknown` 时抛出 `Unconfirmed`，第 2、3 步合起来重试，最多 3 次（[L155](../src/participants.ts#L155)、[L255–L261](../src/participants.ts#L255)）。`exhausted`、`may-charge`、版本不符或账户不符会立即停止，不重试（[L298–L305](../src/participants.ts#L298)）。
5. 成功后只在进程内存里留下一个放行，10 分钟内有效。`ask` 使用放行时会把它作废，并把上面几步全部重查一遍（[L243](../src/participants.ts#L243)、[L311–L318](../src/participants.ts#L311)）。

所以：

- 确认无效时，检查停在额度查询之前，但版本和登录进程已经运行过。“不启动”只适用于 `app-server` 额度查询。
- 实测 A 的计费回调被刻意设成返回 `unknown`，因此触发了重试，登录状态命令最多运行了 3 次，而不是只读了一次。
- 实测 A 和 B 都没有执行 `ask`，模型调用为 0。实测 B 中 dev 记录的 `check` 成功，只说明计费检查当时放行，不是项目授权。

### Codex 计费的判定条件

按 [codex-billing.ts L53–L115](../src/codex-billing.ts#L53)：

| 结果 | 条件 |
| --- | --- |
| `unknown` | 出现以下任一情况：没有记录；`autoTopUpOff` 不是 `true`；版本不符；账户摘要格式不对；确认时间无法解析、在未来或超过 24 小时（[L72–L78](../src/codex-billing.ts#L72)）；记录路径与真实路径不同（[participants.ts L399](../src/participants.ts#L399)）；额度读取失败或超时（[L61–L65](../src/codex-billing.ts#L61)）；`accountId` 缺失或摘要不符；响应、桶表或任一快照不是对象，或缺少 `credits`；`hasCredits` 或 `unlimited` 不是明确的 `false`（[L83–L102](../src/codex-billing.ts#L83)） |
| `may-charge` | 总视图或 `rateLimitsByLimitId` 中任一快照的 `hasCredits` 或 `unlimited` 为 `true`；或者 `balance` 不是 null，也不是零（[L101–L106](../src/codex-billing.ts#L101)） |
| `exhausted` | `ordinaryUsageAllowed === false`；或任一快照 `spendControlReached === true`；或 `rateLimitReachedType` 不为空；或 `primary`、`secondary` 的 `usedPercent ≥ 100`（[L95](../src/codex-billing.ts#L95)、[L107–L111](../src/codex-billing.ts#L107)）。要等所有快照都看完才判定，前两类结果优先 |
| `no-extra-charges` | 以上都不成立 |

这里的 24 小时期限由代码在每次检查和每次派工时判断（[codex.ts L219](../src/codex.ts#L219)），不是另外加的一条“当天重签”规则。“自动充值已关闭”是 KUN 的声明，代码把它当作授权，而不是技术保证（[L11–L15](../src/codex-billing.ts#L11)）。

### 记录文件、启动目录与准入范围

- **记录文件。**确认记录绑定真实路径、版本、账户摘要和确认时间（[readConfirmation](../src/codex-billing.ts#L218)），不绑定工作树。首版说“只能在 dev 工作树用”，这个说法不准确。实际起作用的是调用者指向哪一份记录文件。
- **启动目录。**讨论配置里 `confirmationFile` 写相对路径时，按 `base` 解析，`base` 默认是命令的启动目录（[discuss-config.ts L21–L22](../src/discuss-config.ts#L21)、[L34](../src/discuss-config.ts#L34)）。同一份配置在不同目录启动，会读到不同的记录。
- **自动审阅。**[`liveCodexReviewer`](../src/reviewers.ts#L31) 要求 `stateDir`、`confirmationFile` 和 `executable` 都是绝对路径（[L33–L35](../src/reviewers.ts#L33)）。用哪份记录由调用者显式指定，与启动目录无关。
- **准入范围。**可以用哪个项目、副本和接收方，只由 KUN 的明确授权决定。计费确认和 `check` 成功都不会扩大这个范围。

### 本机实测

| 项目 | Codex | Claude Code | agy |
| --- | --- | --- | --- |
| 真实路径（A） | `~/.local/lib/node_modules/@openai/codex/bin/codex.js` | `/opt/homebrew/Caskroom/claude-code/2.1.352/claude` | `/opt/homebrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/.homebrew-command-wrappers/agy` |
| 版本（A） | `codex-cli 0.163.0` | `2.1.352 (Claude Code)` | `1.6.1` |
| 配置路径与真实路径一致，登录被接受，账户字段存在（A） | 是（账户来自额度接口） | 是 | 是 |
| 计费（B 19:24） | 见下表 | 未确认 | 未确认 |
| 容量 A · 19:22 | 已用 68%、12%，摘要没有注明窗口 | 摘要里没有 | `agy usage` 退出 0，四个值 97%、97%、100%、100%，没有标签 |
| 容量 B | 19:32:02 `readRateLimits`：`ordinaryUsageAllowed=true`，主快照 primary 已用 95%、secondary 已用 16%，窗口分别为 300 和 10080 分钟 | 本轮没有核实有没有不调用模型的查询命令 | 19:24:42 按标签复核：Gemini 周额度和小时额度的 Remaining 各为 98%。19:25:11 `agy models` 退出 0，列表中有讨论配置指定的 `gemini-4-neon-high` |

- A 和 B 是不同时间的观察，不能拼在一起解读。Codex 的 primary 在 10 分钟内从 68% 变为 95%，本轮没有查明原因，可能不是同一个桶。agy 在 A 中的四个值没有标签，与 B 的两项 Remaining 对不上号。
- 用量百分比和窗口时长都不能换算成能保证的调用次数。Bridge 只把 `≥100%` 判为用尽，代码不解析 `agy usage`。
- 系统临时目录不在 `/tmp` 下（`tmpOutsideSlashTmp=true`），满足 [CodexReviewer 对副本位置的要求](../src/codex.ts#L241)。三个客户端的路径和版本都与 2026-12-25 相同。

### 计费：逐份记录（实测 B 19:24，计费来源见实测 A）

| 记录或声明 | 内容（A） | 19:24 `check` 结果（B） |
| --- | --- | --- |
| Codex · dev 工作树记录，用 `recordedBilling` 显式指定 | 确认于 2026-12-26T08:34:35.305Z。路径、版本、账户都一致 | 成功，`no-extra-charges`。没有执行 `ask`。这份记录到 2026-12-27T08:34:35Z 失效 |
| Codex · 主工作树记录，同样显式指定 | 确认于 2026-12-22T08:02:08.325Z，已超过 24 小时 | 未确认计费。停在额度查询之前 |
| Claude、agy · 主工作树讨论配置里的 `statedBilling` | 版本相符，缺 `path` 和 `account` | 未确认计费（[L381](../src/participants.ts#L381)） |

实测 A 的同一次额度读取显示：没有点数，不是无限额度，余额为零，普通额度可用。

### 环境变量与隔离（实测 B）

- **环境变量（19:31:58）。**在集成者这次的探测进程里，以及 [`environment`](../src/codex.ts#L317) 白名单的输出里，都没有发现以下变量：`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL`、`GEMINI_API_KEY`、`CODEX_API_KEY`、`AZURE_OPENAI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`。这只说明当时 Bridge 子进程的环境。交互客户端不经过这个白名单，以后交互会话实际连到哪个端点，本轮没有检验。
- **Codex 进程隔离（19:24）。**用 [`profileOverrides`](../src/codex.ts#L284) 和真实的 `codex sandbox`，在本地临时样本上测了 10 项，全部符合预期：
  - 副本内容能准确读到；
  - 副本旁边的文件、`/tmp` 里的样例、仓库的 `package.json` 都被拒绝读取；
  - 在副本和 `/tmp` 里新建文件被拒，文件没有生成；
  - 覆盖副本被拒，内容没有变；
  - 未定义的配置被拒；
  - 集成者自建一个 127.0.0.1 端口，`nc` 依次在沙箱外、沙箱内、沙箱外运行，退出码为 0、1、0。

  这只证明 `sandbox` 这一层和这一个端口的对照，没有重新做 `exec` 联调。工具开关只核对了 [`codexArgs`](../src/codex.ts#L291) 的参数，参数不算实证。`exec` 的隔离样例来自更早的另一次运行（[B06 第八轮](reviews/B06.md#第八轮--第三次真实-codex-联调与隔离验证--2026-12-26)）。

### 容量

- **额度。**只记录原始值，见上方本机实测表。Codex 的窗口时长现在已知。agy 只有两项标签已知。Claude 本轮没有核实。代码只在 `exhausted` 时拦截（Codex 见上方判定条件）。交互客户端额度用尽时，按运行失败或失联处理。
- **交接容量（`window`）。**这是另一回事：每个席位一次能收下的字符数。它由宿主声明，代码不测量。必需材料放不下时，交接以 `capacity` 拒绝。真实客户端还没有实测值。

### 数据与能力清单（逐通道）

只按所选通道和任务实际需要的能力核对。控制参数（如 `codexArgs` 和 agy 的工具禁令参数）不算实证。**某项必需能力无法确认时就停止，**不降级，也不换通道。

| 检查项 | Codex 自动只读审阅（CodexReviewer） | Claude Code 或 agy 交互作者 | Claude 或 agy 作为交接审阅席位 |
| --- | --- | --- | --- |
| 材料 | 只拿到引擎封存快照的私有副本（[codex.ts L242–L250](../src/codex.ts#L242)）。副本以外的读取被拒（实测 B 隔离） | 交接清单里的材料由 Bridge 决定。客户端自己还能读到什么，取决于客户端和宿主环境 | 同左 |
| 预期接收方与实际端点 | 预期是 OpenAI。子进程环境经过白名单（[L317](../src/codex.ts#L317)），19:31:58 没有发现改端点的变量。没有核验实际端点 | 预期是 Anthropic 或 Google。agy 选用非 Gemini 模型时，接收方是谁没有核实。交互环境不继承 Bridge 白名单的保证，端点没有检验 | — |
| 计费 | 每次派工都重新检查（[L219](../src/codex.ts#L219)、[L326](../src/codex.ts#L326)），条件见上 | 交接席位只有 `billing.capProvable` 和一个说明字段（[handoff.ts L70](../src/handoff.ts#L70)），Bridge 不核对计费。KUN 须确认所选通道不会额外收费（[plan.md L11](plan.md#L11)） | 同左 |
| 项目隔离 | 权限配置拒绝根目录、`/tmp` 和网络，每次派工前在本机自检（[L257](../src/codex.ts#L257)） | 没有证明。席位必须声明 `projects: 'isolated'`，否则被 `cross_project` 拒绝（[L529](../src/handoff.ts#L529)）。这项声明须由宿主如实给出，没有证据就不能写 `isolated` | 同左 |
| 只读与记忆 | 进程级写入被拒（实测 B）。`--ephemeral` 只是参数 | 作者不需要 | 没有强制只读的证据，`readOnly` 不能写 `enforced`。作者因此以 `no_independent_reviewer` 被拒（[L533–L551](../src/handoff.ts#L533)） |
| 容量依据 | 见上方本机实测表，不能换算成调用次数 | agy 部分已知，Claude 未核实。`window` 没有实测值 | — |
| 中断后核对 | 用 `AbortSignal` 终止进程组。真实取消没有测过 | 交出后只能等客户端回答。撤回、停止或超时都按失联处理，工作区保持占用，等人工核对（[执行协议](execution.md#跨客户端交接)）。Bridge 停不了交互客户端 | — |
| 别名与独立性 | 交接按席位的 `principal` 和贡献关系判断独立性（[L541–L551](../src/handoff.ts#L541)），`principal` 由宿主声明，`--identity` 由客户端自报 | 同左。agy 固定 `gemini-` 模型的要求只对讨论参与者生效（[participants.ts L223](../src/participants.ts#L223)） | 同左 |

**别名核对。**逐项比对实际主体、真实路径、登录身份、实际使用的模型和贡献关系。席位的 `principal` 只写一个不透明的标签，席位和文档里都不写账户摘要或身份信息。是不是“不同家族”不是代码条件。旧版威胁模型中“必须属于不同家族”的提案是历史记录，不作为新规则。

### 接入缺口（已有临时实测）

1. **“交互作者 + CodexReviewer”这个组合被交接拒绝。**集成者在 2026-12-26 独立复验第 4 组中做了以下对照：
   - **做法。**在 [examples/handoff.ts](../examples/handoff.ts#L66) 的 `config(where())` 上保留策略和作者，去掉 `client-b` 席位，改为在 `runtime.executors` 中放一个同编号的 CodexReviewer（路径指向一个不存在的模拟路径），并在 `project.principals` 中注册它原来的主体。
   - **结果。**作者 `projects` 为 `unknown` 时，先报 `cross_project`。改成 `isolated` 后，报 `no_independent_reviewer`。两种情况在重启前后都没有运行，也没有调用。
   - **正例。**只用原有的两个合格模拟席位时，作者能拿到 `work`。
   - **原因。**[`createPolicy`](../src/policy.ts#L21) 把 `seats.reviewer` 记为策略审阅者，而 [`#reviewerLeft`](../src/handoff.ts#L541) 只在交接席位里找这个审阅者。

   这组对照只覆盖这一个组合，不能推出所有 R03 方案都不可行。项目隔离和主体仍然要靠宿主如实配置。集成者这次合计跑了 21 项临时用例，全部通过：7 种能力不足、11 项计费边界和上面这 3 项组合。这些用例没有进仓库。

   CodexReviewer 作为运行时执行器接收目标级审阅，在模拟环境下已有测试（[codex.test.ts L867–L907](../test/codex.test.ts#L867)，`goalReview` 和 N1，用户的决定能传到客户端）。缺的是“自动审阅执行器 + 交接席位”的接法，需要集成者裁决，因为这涉及共享契约。
2. **交接不核验交互客户端本身。**[`Profile`](../src/handoff.ts#L60) 没有路径、版本或账户字段。实测到的 Claude 和 agy 版本与登录来自讨论检查，和交接席位没有绑定。

### 两个能力不足样例（离线，已在测试中）

| 样例 | 输入 | 实际结果 | 依据 |
| --- | --- | --- | --- |
| A · Codex 的计费确认过期，对应今天主工作树的情况 | 确认记录早于 24 小时，或不存在、来自未来、版本不同、内容不全 | `quotaBilling` 返回 `unknown`，不启动额度查询的 `app-server`（测试名中的 client 指它；在此之前的版本和登录检查不在这项测试里）。CodexReviewer 以 `billing` 阻塞 | [codex-billing.test.ts](../test/codex-billing.test.ts#L129) |
| B · Claude 或 agy 担任独立审阅者 | 审阅席位 `readOnly: 'prompt_only'` | 作者拉取时以 `no_independent_reviewer` 被拒，不领取，不占次数，重启后仍被拒，且只记录一次 | [handoff.test.ts](../test/handoff.test.ts#L230) |

同一个测试还覆盖了交互作者 `projects: 'unknown'` → `cross_project` 的情况（[L228](../test/handoff.test.ts#L228)），也就是上表交互作者那一栏的阻塞原因。集成者另跑的 21 项临时用例见[接入缺口](#接入缺口已有临时实测)，不在仓库测试里。

### 已知与未知

| 已知（2026-12-26 实测或代码） | 未知 |
| --- | --- |
| 三个客户端的路径、版本和登录都被接受，账户字段存在（A） | 各家账户的数据保留和训练设置 |
| Codex：dev 工作树的记录在 19:24 通过计费检查，主工作树的记录已过期（B） | 所选交互通道是否开着超额计费（Bridge 看不到） |
| Codex 两个窗口为 300 和 10080 分钟，19:32 时分别已用 95% 和 16%（B） | A、B 之间 Codex 读数的差异从何而来；agy 在 A 中四个值对应什么；Claude 的容量 |
| `sandbox` 层 10 项隔离和一个端口的对照（B）；探测进程里没有改端点的变量（B） | `exec` 层本轮没有重测；交互会话的实际端点 |
| 已核对的交互作者组合会被交接拒绝（B 第 4 组）；CodexReviewer 的目标级审阅有模拟测试 | 自动审阅执行器怎样接入交接席位；真实运行中的取消、额度用尽、登录失效和输出损坏 |
| — | 交互客户端实际使用的模型和真实的 `window`；R03 选用哪些通道 |

### R03：实际阻塞与风险分开

依据是 [plan.md](plan.md) 的 B05 行（L51）、R03 行（L90）和“进入 R03 前”（L107），以及代码。不新增门槛。

**实际阻塞**

1. **授权。**KUN 还没有明确授权 R03 的项目、副本和接收方（L90）。明确授权即可，形式不限。
2. **通道。**R03 还没有选定通道。B05 只能对选定的通道给出当次结论（L51）。没有选中的客户端不需要齐备。
3. **组合。**已核对的组合都不满足交接条件：
   - 交互作者没有项目隔离的证据，会以 `cross_project` 被拒；
   - 即使隔离成立，配 CodexReviewer 时也会以 `no_independent_reviewer` 被拒；
   - Claude 和 agy 没有强制只读的证据，不能担任审阅席位。

   其他方案由集成者设计并核验，不能因此推断所有方案都不可行。
4. **计费。**所选通道须确认不会额外收费（L11）：
   - Codex 由代码在每次检查和派工时判定；
   - 交互作者的计费不在交接的代码路径里，由 KUN 对所选通道明确确认；
   - 只有 Claude 或 agy 担任讨论参与者时，才需要在 `statedBilling` 里补全 `path` 和 `account`。

**风险与建议（不是阻塞）**

- Codex 的 primary 在 19:32 时已用 95%，派工时可能变成 `exhausted`，届时按停止处理。
- 数据保留和训练设置未知。建议 KUN 授权接收方时参考。
- 真实的取消、额度用尽、登录失效和输出损坏都没有实测。R03 只做正常交接和重启，故障在模拟环境中注入（L107）。
- 交互客户端的主体、路径和版本由宿主声明，交接本身不核验，靠试点当天人工对照。
- 首版阻塞表中的“书面授权”“账户齐备”“当天重签”“固定不同家族”不是 plan 或代码的要求，已撤回。

### 试点当天怎样预检

由集成者在选定的环境里逐项执行。任何一项必需能力无法确认就停止，并记录阻塞。只读检查不能当作授权。

1. **基线。**记录提交号、`git status --short`，以及 R03 使用的工作树、状态目录和确认记录的绝对路径。
2. **授权。**核对 KUN 的明确授权，包括项目、副本、接收方（OpenAI、Anthropic、Google 中实际用到的）、运行次数和时限。没有授权就不启动。
3. **客户端。**对选中的客户端运行 `check`，但不 `ask`。这一步会运行版本和登录命令，Codex 记录有效时还会读一次额度。对照路径、版本和登录。成功只代表 10 分钟内有效的计费放行。
4. **计费。**按上面的判定条件和[计费阻塞](#r03实际阻塞与风险分开)。确认记录在派工时必须仍在 24 小时内。
5. **能力。**按“数据与能力清单”逐项核对所选通道。Codex 版本变化时，重跑 B06 的隔离验证。为每个席位如实声明 `window`、`projects`、`readOnly`、`memory` 和 `principal`。
6. **停止条件。**遇到以下任一情况就停止，不重试、不换执行器、不降级：
   - 路径、版本、登录或账户变化；
   - 计费为 `unknown`、`may-charge` 或 `exhausted`；
   - 出现 `cross_project`、`no_independent_reviewer`、`read_only_unproven`、`capacity`、`cost_cap_unprovable` 或 `external_write`；
   - 运行失联或结果未知（核对前不派写入）；
   - 超出获准的次数或时限；
   - 材料要发往未获授权的接收方。

## 历史核验 · 2026-12-25（已被 2026-12-26 取代）

> 以下为 2026-12-25 的原始记录，保留供追溯。其中的容量、计费原因与通道结论已被上方 2026-12-26 的核验取代，不能当作当前证据。

**结论：环境可用，但现在不能派出任何真实工作。** 三个客户端都已安装并用订阅登录，计费确认全部无效，需要 KUN 重新确认。本节取代下方 2026-12-14 的版本、登录和可用性结论，旧记录只供追溯。

核验者是 Claude Code，在 KUN 的 Mac 上执行（macOS 27.2.1，Node v22.17.0，代码为 `dev` f58615e）。只运行了版本、登录、额度、模型列表和 `codex sandbox` 命令，没有调用模型，没有读取认证文件。额度和登录查询会联网到各家服务。

### 本机实测

| 项目 | Codex | Claude Code | Antigravity（agy） |
| --- | --- | --- | --- |
| 真实路径 | `~/.local/lib/node_modules/@openai/codex/bin/codex.js` | `/opt/homebrew/Caskroom/claude-code/2.1.352/claude` | `/opt/homebrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/.homebrew-command-wrappers/agy` |
| 版本 | 0.163.0，npm 最新为 0.180.0 | 2.1.352，Homebrew 当前版本 | 1.6.1，Homebrew 当前版本 |
| 登录 | ChatGPT，Plus | claude.ai，Pro | Google OAuth |
| 账户字段 | 额度接口返回账户编号 | `email` 字段存在，Bridge 能生成账户摘要 | 状态行格式与代码一致，Bridge 能生成账户摘要 |
| 点数 | 接口返回无点数、非无限、余额 0 | CLI 没有给出，未核验 | `agy usage` 没有给出，未核验 |
| 容量（约 22:56） | 两个窗口已用 86% 和 60% | 未找到免费的查询命令 | Gemini 每周剩 99%，5 小时窗口剩 96% |
| Bridge 免费检查 | 停在计费 | 停在计费 | 停在计费 |

- **环境变量。** 登录 shell 中没有 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`。Claude 桌面应用会给自己的会话注入 `ANTHROPIC_BASE_URL`，指向官方地址，Bridge 的环境白名单不会传下去。
- **agy 的模型。** 同一客户端也提供 Claude 模型，因此必须固定 `gemini-` 开头的模型才能算作另一家的意见。配置里的 `gemini-4-neon-high` 仍在列表中。
- **Codex 进程级隔离。** 用适配器的权限配置跑本机核验脚本，12 项全部通过：副本可读，`$HOME`、仓库、副本旁的文件不可读，副本和 `/tmp` 不可写，子进程不能联网，未定义的配置被拒绝。这一项只证明 `codex sandbox`，`codex exec` 另见 [B06 第八轮](reviews/B06.md#第八轮--第三次真实-codex-联调与隔离验证--2026-12-26)。
- **额外工具。** `codex mcp list` 显示用户环境里有多个 MCP 服务，账户应用和插件默认开启。适配器用参数关闭它们，不能省略。

### 计费确认为什么无效

| 客户端 | 原因 | 需要 KUN 做什么 |
| --- | --- | --- |
| Codex | 记录写于 2026-12-22 16:02（上海时间），有效期 24 小时，已过期 | 在官方设置里确认自动充值关闭，然后本人运行 `confirm.ts` |
| Claude、agy | `.bridge/discuss.json` 里的声明缺少 `path` 和 `account`。当前代码要求两项都有，30 天未到也会拒绝 | 在官方设置里确认不会额外扣费，再补全声明 |

### 官方文档所述，本次没有实测

- [Claude 订阅说明](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)的搜索摘要称，用订阅登录时 `claude -p` 仍消耗订阅额度，此前公布的调整已暂停。Pro 不含每月 API 点数，但可以开启超额使用。
- [Codex 权限说明](https://developers.openai.com/codex/permissions)的搜索摘要称，权限配置仍是测试功能，可能变化，且不能与旧的 `sandbox_mode` 混用。升级 Codex 后必须重跑隔离核验。
- [agy 无界面模式](https://antigravity.google/docs/cli/headless/)的搜索摘要称，需要审批而得不到时会跳过该动作并以 0 退出。不能只凭退出码判断动作已执行。

### 仍未验证，按不可用处理

| 能力 | 缺什么 |
| --- | --- |
| Claude、agy 的强制只读和原生记忆关闭 | 只有命令参数，没有真实运行证据。交接时应登记为未证明，不能承担独立审阅 |
| agy 工具禁令的实际效果 | 需要真实调用 |
| 真实运行中的取消、额度用尽和损坏输出 | 目前只有模拟客户端测试 |
| 各家账户的数据保留与训练设置 | 只有 KUN 能在账户设置中查看。发送的材料会分别到达 OpenAI、Anthropic、Google |

### 各通道结论

| 用途 | 结论 |
| --- | --- |
| Codex 自动只读审阅 | [B06 独立复审通过](reviews/B06.md#第十三轮--codex-独立复审通过--2026-12-26)。仅限 0.163.0 的[真实审阅流程与模拟模型隔离样例](reviews/B06.md#第八轮--第三次真实-codex-联调与隔离验证--2026-12-26)，来自不同运行。引用校验修复只做了离线回归。真实使用前需当次计费确认、能力核验与项目授权 |
| Claude Code 或 agy 由 KUN 交互操作，作为候选作者 | 客户端和登录可用。写权限由客户端自己控制，不能算 Bridge 的隔离。计费与数据去向仍需 KUN 确认 |
| Claude 或 agy 作为独立审阅者 | 不可用，强制只读没有证据 |

R03 还没有选定两个客户端。选定后，应在试点当天重跑本节，版本、登录或账户变化都会使结论失效。

## 历史记录 · 2026-12-14

**修订 2（2026-12-14，复审小修）**：明确私有快照副本不等于读取隔离，读取隔离列为真实项目接入前的独立验收项。

**修订 1（2026-12-14，按 Codex 独立审阅返工）**：更新 Claude 订阅政策结论和 Antigravity 状态；新增额外付费核验（P0）；把沙箱结论拆成命令、工具、数据三层（P0）；状态目录改为要求权限隔离（P1）；写入 v0.2 裁决表。

测试日期 2026-12-14，KUN 的 Mac（macOS，Node v22.17.0），由 Claude Code 通过 Remote Control 在本机执行。只运行了 `--help`、`--version`、登录状态命令和不调用模型的 `codex sandbox`，没有读取认证文件或配置文件，没有发起任何模型请求，没有使用 API Key。按[执行协议](execution.md)，下表中“未验证”的能力一律视为不可用。

## 探测结果

| 项目 | Codex CLI | Claude Code CLI | Antigravity |
| --- | --- | --- | --- |
| 路径 | `~/.local/bin/codex` → `~/.local/lib/node_modules/@openai/codex/bin/codex.js`（在 PATH 上） | 不在 PATH 上。仅在桌面客户端内：`~/Library/Application Support/Claude/claude-code/<版本>/<构建>/claude.app/Contents/MacOS/claude`，另有 `claude-code-fixed/{a,b}` 两份。路径随桌面客户端更新而变 | `/Applications/Antigravity.app`，`Contents/Resources/bin/` 下只有 `agy-desktop-*`、`language_server` 等桌面内部组件，PATH 上没有 `agy` |
| 版本 | `codex-cli 0.163.0` | `2.1.345 (Claude Code)`（同目录还有 2.1.341）；桌面客户端 Claude.app 19.9903.1 | 桌面版 2.39.0 |
| 登录状态 | `codex login status` → `Logged in using ChatGPT` | `claude auth status --json` → `loggedIn=false`、`authMethod=none`、`apiProvider=firstParty`。桌面客户端内嵌会话由客户端自己管理认证，独立调用 CLI 时未登录 | 未探测（无 CLI） |
| API Key 类环境变量 | `OPENAI_API_KEY`、`CODEX_API_KEY`、`CODEX_ACCESS_TOKEN` 均未设置 | `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_USE_BEDROCK/VERTEX` 均未设置 | — |
| 账户级额外付费（点数、Usage Credits、自动充值） | **无法从 CLI 核验**，见“额外付费核验” | **无法从 CLI 核验**，见“额外付费核验” | — |
| 非交互调用 | `codex exec`（另有 `codex review`、`codex exec review`） | `claude -p` | 官方文档提供 `agy -p`，本机未安装 |
| 结构化输出 | `--json`（JSONL 事件）、`--output-schema <file>`、`-o <file>` | `--output-format json|stream-json`、`--json-schema` | 官方文档提供 `--output-format json|stream-json`，未实测 |
| 工作目录 | `-C <dir>`，`--add-dir` 增加可写目录，`--skip-git-repo-check` | 进程 cwd，`--add-dir` | — |
| 配置隔离 | `--ignore-user-config`（认证仍走 `CODEX_HOME`）、`--ignore-rules`、`--strict-config`、`-c web_search="disabled"` | `--setting-sources`、`--strict-mcp-config`、`--restricted` | — |
| 会话落盘 | `--ephemeral` 不写会话文件 | `--no-session-persistence` | — |
| 命令只读 | **进程级已证实**（见下） | 官方有 OS 级 Bash 沙箱，但内置文件编辑工具不受其约束；CLI 帮助中只有工具级参数 | — |
| 图像输入 | `-i <FILE>`（参数存在，未实测） | 仅 stream-json 输入可带图像（未实测） | — |
| 费用上限 | 无 | `--max-budget-usd` 只作用于 API 计费，不约束订阅 | — |
| 取消、额度不足、输出损坏 | 未验证 | 未验证 | 未验证 |

### Codex 命令沙箱实测

用 `codex sandbox -c 'sandbox_mode="…"' -- <命令>` 在临时目录内执行，不调用模型：

| 模式 | 操作 | 结果 |
| --- | --- | --- |
| `read-only` | 写工作区文件 | `Operation not permitted`，文件内容不变 |
| `read-only` | 写 `/tmp`、`$TMPDIR` | `Operation not permitted` |
| `read-only` | 读工作区文件 | 成功 |
| `read-only` | 列出 `~/Code` 下其他项目、读工作区外的仓库文件 | **成功**：只读沙箱不限制读取范围 |
| `read-only` | 子进程 `curl https://example.com` | 连接被拒（经本机代理 127.0.0.1:7897 也被拦） |
| `workspace-write` | 写工作区内新文件 | 成功 |
| `workspace-write` | 写 `$HOME/.bridge-b05-probe` | `Operation not permitted`，文件不存在 |
| `workspace-write` | 写 `/tmp`、`$TMPDIR` | **成功** |

### 沙箱覆盖范围：命令、工具、数据三层分开看

上表只证明了第一层。修订前“网络被拒”的结论过宽，现收窄如下：

| 层 | 含义 | B05 状态 | B06 需证明 |
| --- | --- | --- | --- |
| 命令权限 | 模型生成的 shell 命令能写什么、能否联网 | read-only 下写入和子进程联网被拦，已实测 | `codex exec -s read-only` 下同样生效 |
| 工具权限 | 文件编辑工具、Web Search、MCP、连接器等独立通道 | **未验证**。[官方说明](https://developers.openai.com/codex/agent-approvals-security)指出命令网络限制不覆盖 Web Search、MCP 和连接器，它们各有开关 | 审阅进程无法修改候选文件；Web Search 关闭（`-c web_search="disabled"`）；不加载任何 MCP 和连接器；用 `--ignore-user-config`、`--ignore-rules` 避免加载未授权的用户或项目配置 |
| 数据访问 | 审阅者能读到哪些材料 | **无隔离**。read-only 可读本机账户能读的任何文件 | 私有快照副本只能控制 Bridge 主动提供的材料，不能限制执行器自己去读其他文件，因此不算读取隔离。读取隔离是独立验收项，见下 |

**读取隔离：真实项目接入前的独立验收项。** “Codex 命令沙箱实测”表中“列出 `~/Code` 下其他项目”一行说明，只读沙箱下执行器仍能读取工作区外的文件；命令网络限制也不覆盖模型请求本身和独立工具通道，读到的内容可能随模型请求离开本机。在下面两项之一被实测证明前，真实联调只能使用不含敏感内容、且 KUN 接受被审阅者读取本机其他文件的测试项目：

1. 进程级限制读取范围：审阅进程只能读该版快照副本和运行所需的系统路径，读 `~` 下其他目录失败（例如独立系统账户，或可证明生效的读取白名单沙箱）。
2. 或者 KUN 书面接受“审阅者可读本机账户能读的任何文件”这一风险，并记录在该项目的 Mandate 中。

Claude Code 继续不担任只读审阅者：[官方沙箱文档](https://code.claude.com/docs/en/sandboxing)的 OS 级沙箱只约束 Bash，内置文件编辑工具另走权限规则。

## 额外付费核验（P0）

没有 API Key 不等于不会产生费用。两家订阅都允许在套餐额度用完后继续按量扣费：

- **Codex**：Plus、Pro 的套餐额度用完后，若账户有点数余额，会自动扣点数；开启自动充值后还会按默认支付方式自动购买，余额可能因并发任务变为负数。设置在 ChatGPT 的 Settings > Usage 或 Codex 应用的 Usage & Billing。[OpenAI 说明](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans)
- **Claude Code**：开启 Usage Credits 后，超过套餐限制的请求按 API 价格计费而不是被拒，额度覆盖 Claude Code 终端使用。可设消费上限或关闭。[Anthropic 说明](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)

CLI 不暴露这些账户设置，Bridge 也不读取账户页面，因此这一项无法自动核验。按“无法确认计费来源则停止派工”，真实派工前需满足：

1. KUN 在两家的账户设置中确认：Codex 自动充值关闭、点数余额为零或接受被扣的上限；Claude Usage Credits 关闭，或设置了 KUN 接受的消费上限。
2. Bridge 在任务授权（Mandate）中记录确认日期和上限，不记录账户信息。超过 30 天或客户端版本变化后需重新确认。
3. 额度用尽的报错一律转人工，不重试、不切换执行器。若账户开着点数或 Usage Credits，额度用尽可能不会报错，所以第 1 条是前提而不是可选项。

## 结论：各角色当前可用性

| 角色 | 执行器 | 状态 | 依据 |
| --- | --- | --- | --- |
| 代码审阅（`readOnly=true`） | Codex CLI 0.163.0 | **B06 可离线开发；真实联调等待 KUN 授权和额外付费核验** | 已用 ChatGPT 登录，无 API Key 环境变量；命令层只读已证实；工具层待 B06 证明；读取隔离是真实项目接入前的独立验收项 |
| 作者 | Claude Code CLI 2.1.345 | **不可用**，等待登录和权限隔离 | CLI 独立调用未登录，需 KUN 本人运行 `claude auth login`（Bridge 不提取桌面客户端凭证）；作者进程与状态目录的权限隔离须在 B07 前完成（见复评第 3 条） |
| 审阅（`readOnly=true`） | Claude Code CLI | 不可用 | 文件编辑工具不受 OS 沙箱约束 |
| 任意 | Antigravity | **本机未发现可用 CLI；官方支持非交互调用，待安装核验** | 本机 PATH 无 `agy`，桌面包内无对应命令。[官方 Headless 文档](https://antigravity.google/docs/cli/headless/)提供 `agy -p` 和 JSON 输出。社区报告非 TTY 下输出丢失或挂起（[#76](https://github.com/google-antigravity/antigravity-cli/issues/76)、[#318](https://github.com/google-antigravity/antigravity-cli/issues/318)），B08 安装后需实测子进程调用 |

### 订阅政策（已复核）

- Anthropic [订阅与非交互运行](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)：据审阅核对，2026 年 10 月 7 日的更新确认此前的计费调整已暂停，用 Claude 订阅登录时，Agent SDK 和 `claude -p` 仍消耗订阅额度。
- [Claude Code 合规说明](https://code.claude.com/docs/en/legal-and-compliance)允许用户用自己的订阅登录未经修改的原版 Claude Code，限制第三方代用户路由订阅请求。Bridge 只在 KUN 本机运行、由 KUN 本人登录、直接调用原版 CLI，符合这一方向，现阶段不改用 API Key。具体集成仍需遵守适用条款，每个真实适配器联调时复核一次。
- Codex [非交互模式](https://developers.openai.com/codex/noninteractive/)：`codex exec` 复用已保存的 CLI 登录，默认只读沙箱。

## 威胁模型 v0.2 提案与裁决

v0.1 假设执行器对象和状态目录可信。接入真实客户端后执行器是同一系统账户下的独立进程，以下提案经 Codex 审阅给出裁决建议，最终由 KUN 确认，由集成者写入 [execution.md](execution.md)（共享契约，本任务不改）。

| # | 提案 | 审阅裁决 | 修订后的要求 |
| --- | --- | --- | --- |
| 1 | 作者与审阅者必须属于不同客户端家族，同一家族的两个注册项视为别名 | 采纳 | 执行器身份 = 客户端家族 + 可执行文件真实路径 + 登录方式。CLI 只暴露登录方式不暴露账户，因此按家族而非账户区分 |
| 2 | 每次派工前重新探测客户端路径和版本 | 采纳 | Claude Code 路径随桌面更新变化，版本变化写入审计记录，并触发付费核验重新确认 |
| 3 | 状态目录独立存放并做运行前后指纹 | 采纳，**另加权限隔离** | 指纹只能发现异常，不能保证执行期间状态可信。B07 正式接入前，作者进程必须在无法写入状态目录的权限下运行（OS 沙箱或独立账户），状态目录不在工作区、`--add-dir`、`/tmp`、`$TMPDIR` 内。做不到就保留人工交接 |
| 4 | 子进程环境变量白名单 | 采纳 | 剔除 `ANTHROPIC_*`、`OPENAI_API_KEY`、`CODEX_API_KEY`、`CODEX_ACCESS_TOKEN`、`CLAUDE_CODE_USE_*`；不传 `--bare`（它强制 API Key） |
| 5 | 禁止隐式付费和自动降级 | 采纳，**补充点数检查** | 见“额外付费核验”，账户级点数和 Usage Credits 由 KUN 确认后记录在 Mandate |
| 6 | 禁止非必要会话持久化 | 采纳 | `--ephemeral` / `--no-session-persistence`；“已启动、结果未知”仍按 v0.1 转人工，不自动重跑 |
| 7 | 依靠只读沙箱阻断外发 | **不采纳** | 命令沙箱不覆盖 Web Search、MCP、连接器，也不限制读取范围。改为工具、数据两层分别隔离，见“沙箱覆盖范围” |

仍在范围外：引擎进程内代码、KUN 本人、操作系统语义。

## 复现命令

```sh
command -v codex claude agy
codex --version
codex login status
CC="$HOME/Library/Application Support/Claude/claude-code/2.1.345/e2e7c90ab5e3/claude.app/Contents/MacOS/claude"
"$CC" --version
"$CC" auth status --json   # 只看 loggedIn/authMethod/apiProvider
cd "$(mktemp -d)" && echo orig > f.txt
codex sandbox -c 'sandbox_mode="read-only"' -- /bin/sh -c 'echo x > f.txt'            # 应被拒
codex sandbox -c 'sandbox_mode="read-only"' -- /bin/sh -c 'ls ~/Code >/dev/null && echo readable'  # 会成功：读取不受限
codex sandbox -c 'sandbox_mode="workspace-write"' -- /bin/sh -c 'echo x > "$TMPDIR/p" && rm "$TMPDIR/p" && echo tmp_writable'
```
