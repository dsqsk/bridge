# 原生客户端接入核验（B05）

## 当前核验 · 2026-12-26（基线 1db7533）

> **审阅状态以 [B05 审阅记录](reviews/B05.md)的最后一轮为准。**本节不单独写“待审”或“通过”。
>
> 修订经过：首版在 `707c27a`；第三轮（`531ad9a`）按[第二轮复审](reviews/B05.md#第二轮--codex-独立复审--2026-12-26)更正；本版是第五轮，按[第四轮复审](reviews/B05.md#第四轮--codex-独立复审--2026-12-26)更正。以下旧说法已撤回，不再是当前结论：
>
> - **首版：**“确认无效不会启动客户端”“只读一次”“工作树受限”“书面授权”“试点当天重签”“固定不同家族”“Claude 没有免费的查询命令”“CodexReviewer 的目标级审阅没测过”“接入缺口只是推断”。理由见 [B05 第三轮](reviews/B05.md#第三轮--按-b05-01-至-04-更正--2026-12-26)。
> - **第三轮：**“按 `usedPercent ≥ 100` 判用尽”“代码只在 `exhausted` 时拦截”“`exhausted`、`may-charge`、版本不符或账户不符不重试”、无顺序的判定条件表、“CodexReviewer 只拿到副本”“副本以外的读取被拒”“`sandbox` 层 10 项隔离”、把 `check` 和 10 分钟放行套在所有通道上，以及清单里审阅席位一栏的横线。理由见 [B05 第五轮](reviews/B05.md#第五轮--按第四轮复审更正--2026-12-26)。

**结论分三件事，互不代替。**

| 事项 | 当前结论 |
| --- | --- |
| 计费核验 | **Codex：**19:24 用 dev 工作树的记录跑讨论参与者的 `check`，结果成功，计费为 `no-extra-charges`。这份记录到 2026-12-27T08:34:35Z 失效。主工作树的记录已过期，结果为未确认。**Claude、agy：**讨论配置里的声明缺 `path` 和 `account`，结果为 `unknown`。这里只说明当时讨论检查的计费结果，不等于可以派工，也不代表自动审阅或交接席位的结论 |
| B05 本次核验任务 | 正文已按第四轮复审修正。是否通过以 B05.md 最后一轮为准 |
| R03 项目准入 | **没有准入。**KUN 还没有明确授权项目、副本和接收方。已核对的“交互作者 + 审阅”组合在交接中都会被拒，见[接入缺口](#接入缺口已有临时实测)。B05 不授权 R03 |

本节取代下方 2026-12-25 的结论。旧记录保留，只供追溯。交接记录见 [B05 审阅记录](reviews/B05.md)。

### 证据来源与边界

- **实测 A（集成者摘要）。** 2026-12-26T11:22:28.515Z（上海时间 19:22）采集，脱敏摘要在 `.bridge/b05/summary.json`。环境：Node v22.17.0，`os` 为 27.2.1，代码 `1db7533`。作者这一轮读到了这个文件（首轮读取被拒）。文件里没有账户编号、邮箱或凭证。
- **实测 B（集成者独立复验）。** 上海时间 19:24 至 19:32（UTC 11:24 至 11:32），同一台机器、同一套代码，分四组，逐项写在[复审第二轮](reviews/B05.md#独立复验证据供作者引用)。作者只引用集成者给出的结果，没有看到原始输出。
- **实测 C（第四轮复审）。** 集成者直接调用 `assess` 核对的计费边界，以及用模拟命令核对的重试次数，见[复审第四轮](reviews/B05.md#第四轮--codex-独立复审--2026-12-26)。作者引用其结论，没有看到原始输出。
- **作者没有做的事。**没有启动任何真实客户端，没有联网。第三轮只读过 `.bridge/b05/summary.json` 这一个 `.bridge` 文件；第五轮没有再读任何 `.bridge` 路径，实测 A 的内容沿用第三轮的读取，实测 B、C 只用复审原文。
- **两个工作树。**“主工作树”是仓库的原始检出，“dev 工作树”是 `.bridge/worktrees/dev`。两边各有一份 `.bridge/b06/confirmation.json`。B05 修订分支自己的记录不参与。

### 按通道预检：实际运行了什么

三条通道的检查入口不同，不能互相套用。只核对 R03 选中的通道。

#### 讨论参与者：`NativeParticipant.check`

[`check`](../src/participants.ts#L237) 会启动客户端进程，但不调用模型。按顺序：

1. 解析真实路径。失败就停止，什么都不运行。
2. 运行一次 `--version`（[L248](../src/participants.ts#L248)）。失败或无法识别就停止，不进入登录，也不重试。
3. 登录加计费，在同一次 `check` 里最多做 3 次（[L155](../src/participants.ts#L155)、[L255–L261](../src/participants.ts#L255)）。每一次：
   - 运行登录状态命令（[L270](../src/participants.ts#L270)）。未登录或状态读不出，可以重试（L277）。Claude、agy 取不到账户，立即停止（L286）。命令超时或输出溢出，也立即停止。Codex 登录时不给出账户。
   - 调用计费回调（[L294](../src/participants.ts#L294)）。回调抛错或返回 `unknown`，可以重试（L299）。以下情况立即停止：`exhausted`（L298）；`may-charge`；返回了 `no-extra-charges` 但版本不同（L300）；账户摘要与登录不一致或没有绑定（L302–L305）。
4. 循环结束后再解析一次路径，启动器变了就停止（L264）。
5. 成功后在进程内存里留一个放行，默认 10 分钟有效（[L313](../src/participants.ts#L313)）。`ask` 使用时先作废它，再重做第 1 至 4 步。

**实际重试次数。**第四轮复审用模拟命令核对过：版本成功后，连续 `unknown` 共运行 3 次登录（含首次）；`may-charge`、`exhausted`，或计费回调已返回成功对象但版本不合，只运行 1 次。

**不匹配通常先变成 `unknown`，所以会重试。**下面这些情况都不是“立即停止”：

- `statedBilling`：路径、版本、账户不符，缺字段，确认时间无效或超过 30 天，都返回 `unknown`（[L377–L385](../src/participants.ts#L377)）。
- `recordedBilling`：记录路径不符（[L399](../src/participants.ts#L399)）、记录版本不符（[codex-billing.ts L74](../src/codex-billing.ts#L74)）、额度接口的账户摘要不符（L85），都返回 `unknown`。
- Codex 记录无效时，一次也不启动 `app-server`。记录有效但额度结果为 `unknown` 时，每次重试都会再启动一次 `app-server`（[L60](../src/codex-billing.ts#L60)）。这一步会联网，但不调用模型。

这 3 次是一次 `check` 内部的重试。最终仍失败的参与者不发题，讨论不找别的客户端顶替；可用的不足两位，整场讨论失败（[discuss.ts L146–L152](../src/discuss.ts#L146)）。讨论配置里，Codex 写了 `confirmationFile` 才用 `recordedBilling`，没写就固定为 `unknown`（[discuss-config.ts L34](../src/discuss-config.ts#L34)）。Claude、agy 用 `statedBilling`，默认 30 天内有效。

#### Codex 自动审阅：`CodexReviewer`

构造和运行是分开的两步。没有 `check`，也没有 10 分钟放行。

- **构造。**[`liveCodexReviewer`](../src/reviewers.ts#L31) 要求 `allowLive: true`，并要求三个路径都是绝对路径。然后读一次确认记录（[`confirmedReviewer`](../src/codex-billing.ts#L237)），记录格式不合格就不创建审阅者（reviewers.ts L51）。构造只检查格式，确认时间是否过期在每次 `run` 时判定。创建时，记录里的路径和版本被固定下来。构造不启动客户端。
- **每次 `run`**（[codex.ts L188–L263](../src/codex.ts#L188)）。按下列顺序检查，任一步不过就以对应原因阻塞，不重试。例外：取消照常向上传播；额度查询进程可能仍在运行时，`quotaBilling` 抛出 `Unconfirmed`，`run` 继续上抛（[L331](../src/codex.ts#L331)），不当作已结束的普通阻塞：
  1. 真实路径必须等于固定的路径。
  2. 运行 `--version` 和 `login status`（[L343](../src/codex.ts#L343)）。版本须在固定列表内，登录方式须为 ChatGPT。
  3. 检查计费（[L219](../src/codex.ts#L219)、[L326–L339](../src/codex.ts#L326)）。重新读记录，路径、版本仍须与构造时相同（[codex-billing.ts L251–L253](../src/codex-billing.ts#L251)），再按下方判定条件读额度。`exhausted` 以 `quota` 阻塞，其他非 `no-extra-charges` 的结果以 `billing` 阻塞。确认时间默认须在 24 小时内。
  4. 检查材料、提示长度、文件数量与大小，以及临时目录的位置。
  5. 用 `codex sandbox` 在本机自检这次的权限配置（[L257](../src/codex.ts#L257)）。
  6. 以上都通过，才运行 `codex exec`。只有这一步调用模型。
- 自动审阅没有“只检查、不派工”的入口，计费、登录和隔离都在派工那一刻判定。试点前用讨论的 `check`（配 `recordedBilling`）读同一份记录，只能作为当时的参考，不能代替 `run` 里的判定。

#### 交接席位：宿主声明的 `Profile`

- Bridge 不对交接席位运行 `check`，也不查它的真实账单；但工作要求 `costCap` 时，会检查 `billing.capProvable`，不成立就以 `cost_cap_unprovable` 拒绝（[L528](../src/handoff.ts#L528)）。[`Profile`](../src/handoff.ts#L60)（L60–L76）的字段是 `id`、`role`、`principal`、`window`、`readOnly`、`memory`、`projects`、`billing`（`capProvable` 和说明）、`external`、`interactive`、`deadline`，其中没有路径、版本或账户字段。
- 交互客户端的身份、路径、版本、端点和实际计费在席位之外由宿主和 KUN 在试点当天核对；`Profile` 里只有实际存在的字段，按各自类型如实填写。讨论配置里 `statedBilling` 缺 `path`、`account`，只影响讨论参与者，不直接导致交接失败。
- 交接在领取时按 `Profile` 拒绝不合格的席位，见[数据与能力清单](#数据与能力清单逐通道)。

#### 实测 A、B 中的预检

- 确认无效时，检查停在额度查询之前，但版本和登录进程已经运行过。“不启动”只适用于 `app-server` 额度查询。
- 实测 A 的计费回调被刻意设成返回 `unknown`，因此触发了重试。按代码，连续 `unknown` 共运行 3 次登录，而不是只读一次。
- 实测 A 和 B 都只跑了讨论参与者的 `check`，没有执行 `ask`，也没有运行 CodexReviewer，模型调用为 0。实测 B 中 dev 记录的 `check` 成功，只说明讨论检查的计费当时放行，不是项目授权。

### Codex 计费的判定条件（按代码顺序）

[`quotaBilling`](../src/codex-billing.ts#L53) 和 [`assess`](../src/codex-billing.ts#L82) 按下列顺序判断。**遇到第一个 `unknown` 或 `may-charge` 就立即返回，**后面的快照不再看。用尽只做标记，全部看完才返回 `exhausted`。

1. **确认记录**（[L54–L55](../src/codex-billing.ts#L54)、[L72–L78](../src/codex-billing.ts#L72)）。以下任一情况返回 `unknown`，不启动 `app-server`：没有记录；`autoTopUpOff` 不是 `true`；版本不符；账户摘要格式不对；确认时间无法解析、在未来或超过 24 小时。此外，`recordedBilling` 要求记录路径等于真实路径，自动审阅要求路径、版本与构造时相同。
2. **读取额度**（L57–L65）。启动 `app-server`。普通读取错误或超时，且进程清理已确认，才返回 `unknown`。取消向上传播；进程可能仍在运行时抛出 `Unconfirmed`（L62–L64、[L152](../src/codex-billing.ts#L152)），不返回 `unknown`。讨论的计费回调异常另按 [participants.ts L294–L299](../src/participants.ts#L294) 处理。
3. **响应与账户**（L83–L85）。响应不是对象，或 `accountId` 缺失、为空、摘要不符，返回 `unknown`。
4. **快照列表**（L87–L93）。总视图 `rateLimits`，加上 `rateLimitsByLimitId` 里的每个桶。桶表存在但不是对象，返回 `unknown`。
5. **先记下** `ordinaryUsageAllowed === false`，作为用尽标记（L95）。
6. **逐个快照检查**（L96–L112）：
   1. 快照或它的 `credits` 不是对象，返回 `unknown`；
   2. `hasCredits` 或 `unlimited` 任一项严格为 `true`，返回 `may-charge`；
   3. 两项不是都严格为 `false`（例如 `null` 或缺失），返回 `unknown`；
   4. `balance` 只接受两种值：`null`，或去掉首尾空白后形如 `0`、`0.00` 的字符串（`/^0+(\.0+)?$/`）。其他值返回 `may-charge`，包括数字 `0` 和缺失；
   5. `spendControlReached === true`，或 `rateLimitReachedType` 既不是 `null` 也不是缺失，记下用尽；
   6. `primary` 或 `secondary` 的 `usedPercent` 是数字且 ≥ 100，记下用尽。
7. 有用尽标记就返回 `exhausted`，否则返回 `no-extra-charges`（L113–L114）。

实测 C：集成者直接调用 `assess` 验证过以下结果。`hasCredits`、`unlimited` 各自为 `true` 时，都返回 `may-charge`；单项为 `null` 返回 `unknown`；余额为 `null` 或字符串 `" 0.00 "` 时通过；余额为数字 `0` 或缺失时返回 `may-charge`。

因此，用量百分比只是用尽的来源之一，不是唯一条件。`unknown`、`may-charge`、`exhausted` 都会拦截。

24 小时期限是代码条件，讨论检查和每次自动审阅都会判断，不是另加的“当天重签”规则。“自动充值已关闭”是 KUN 的声明，代码把它当作授权，而不是技术保证（[L11–L15](../src/codex-billing.ts#L11)）。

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
| 容量 A · 19:22 | 总视图 `rateLimits` 的 primary、secondary `usedPercent` 依次为 68%、12%（集成者核对采集脚本），缺窗口时长 | 摘要里没有 | `agy usage` 退出 0，四个值 97%、97%、100%、100%，没有标签 |
| 容量 B | 19:32:02 `readRateLimits`：`ordinaryUsageAllowed=true`，主快照 primary 已用 95%、secondary 已用 16%，窗口分别为 300 和 10080 分钟 | 本轮没有核实有没有不调用模型的查询命令 | 19:24:42 按标签复核：Gemini 周额度和小时额度的 Remaining 各为 98%。19:25:11 `agy models` 退出 0，列表中有讨论配置指定的 `gemini-4-neon-high` |

- A 和 B 是不同时间的观察，不能拼在一起解读。Codex 的 primary 在 10 分钟内从 68% 变为 95%，两次都取自总视图，不推断差值原因。agy 在 A 中的四个值没有标签，与 B 的两项 Remaining 对不上号。
- 用量百分比和窗口时长都不能换算成能保证的调用次数。Codex 是否用尽按上面的判定顺序，百分比只是其中一项。代码不解析 `agy usage`，也不预查 Claude 的额度。
- 系统临时目录不在 `/tmp` 下（`tmpOutsideSlashTmp=true`），满足 [CodexReviewer 对副本位置的要求](../src/codex.ts#L241)。三个客户端的路径和版本都与 2026-12-25 相同。

### 计费：逐份记录（实测 B 19:24，计费来源见实测 A）

| 记录或声明 | 内容（A） | 19:24 讨论参与者 `check` 的结果（B） |
| --- | --- | --- |
| Codex · dev 工作树记录，用 `recordedBilling` 显式指定 | 确认于 2026-12-26T08:34:35.305Z。路径、版本、账户都一致 | 成功，`no-extra-charges`。没有执行 `ask`。这份记录到 2026-12-27T08:34:35Z 失效 |
| Codex · 主工作树记录，同样显式指定 | 确认于 2026-12-22T08:02:08.325Z，已超过 24 小时 | 未确认计费。按代码，过期记录返回 `unknown`，会在 `check` 内重试，但每次都停在额度查询之前 |
| Claude、agy · 主工作树讨论配置里的 `statedBilling` | 版本相符，缺 `path` 和 `account` | 未确认计费（[L381](../src/participants.ts#L381)）。缺字段返回 `unknown`，同样会在 `check` 内重试 |

这些只是讨论检查的结果。CodexReviewer 的判定在每次 `run` 里另做；交接席位不读这些声明。

实测 A 的同一次额度读取显示：没有点数，不是无限额度，余额为零，普通额度可用。

### 环境变量与隔离（实测 B）

- **环境变量（19:31:58）。**在集成者这次的探测进程里，以及 [`environment`](../src/codex.ts#L317) 白名单的输出里，都没有发现以下变量：`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL`、`GEMINI_API_KEY`、`CODEX_API_KEY`、`AZURE_OPENAI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`。这只说明当时 Bridge 子进程的环境。交互客户端不经过这个白名单，以后交互会话实际连到哪个端点，本轮没有检验。
- **Codex 进程隔离（19:24）。**用 [`profileOverrides`](../src/codex.ts#L284) 和真实的 `codex sandbox` 共核对 10 项，全部符合预期。10 项分三类：
  - **8 个本地样例：**副本内容能准确读到（1）；副本旁边的文件、`/tmp` 里的样例、仓库的 `package.json` 被拒绝读取（3）；在副本和 `/tmp` 里新建文件被拒，文件没有生成（2）；覆盖副本被拒，内容没有变（1）；未定义的配置被拒（1）。
  - **1 个回环对照：**集成者自建一个 127.0.0.1 端口，`nc` 依次在沙箱外、沙箱内、沙箱外运行，退出码为 0、1、0。只证明这一个端口。
  - **1 个静态参数检查：**工具开关只核对了 [`codexArgs`](../src/codex.ts#L291) 的参数。参数不算实证。

  三个拒读样本不能推广到所有路径：权限配置拒绝根目录和 `/tmp`，但让 `:minimal` 系统路径可读，副本可读，网络关闭（[L286–L287](../src/codex.ts#L286)）。没有重新做 `exec` 联调。`exec` 的隔离样例来自更早的另一次运行（[B06 第八轮](reviews/B06.md#第八轮--第三次真实-codex-联调与隔离验证--2026-12-26)）。

### 容量

- **额度。**只记录原始值，见上方本机实测表。Codex 的窗口时长现在已知。agy 只有两项标签已知。Claude 本轮没有核实。Codex 的 `unknown`、`may-charge`、`exhausted` 都拦截，顺序见上方判定条件。Claude、agy 的额度 Bridge 不预查：讨论中客户端报告额度受限时，按失败处理；交接中交互客户端额度用尽时，按运行失败或失联处理。
- **交接容量（`window`）。**这是另一回事：每个席位一次能收下的字符数。它由宿主声明，代码不测量。必需材料放不下时，交接以 `capacity` 拒绝。真实客户端还没有实测值。

### 数据与能力清单（逐通道）

只按所选通道和任务实际需要的能力核对。控制参数（如 `codexArgs` 和 agy 的工具禁令参数）不算实证。**某项必需能力无法确认时就停止，**不降级，也不换通道。

| 检查项 | Codex 自动只读审阅（CodexReviewer） | Claude Code 或 agy 交互作者 | Claude 或 agy 作为交接审阅席位 |
| --- | --- | --- | --- |
| 发出的材料 | 两部分。提示里有目标、验收标准、用户的决定、任务停止后用户的裁决和文件名列表（[codex.ts L458–L478](../src/codex.ts#L458)）。另有引擎封存快照的私有副本（[L242–L250](../src/codex.ts#L242)）。不含会话和作者解释 | 交接清单里的共同层和作者私有层由 Bridge 决定（[执行协议](execution.md#跨客户端交接)）。客户端自己还能读到什么，取决于客户端和宿主环境 | 共同层和独立层由 Bridge 决定，不含作者说明。客户端自己还能读到什么，同样取决于客户端和宿主环境 |
| 可读范围 | 权限配置拒绝根目录和 `/tmp`，`:minimal` 系统路径可读，副本可读（[L286–L287](../src/codex.ts#L286)）。实测 B 只证明三个拒读样本，不能推广到所有路径 | 没有证明 | 没有证明 |
| 预期接收方与实际路由 | 预期是 OpenAI。子进程环境经过白名单（[L317](../src/codex.ts#L317)），19:31:58 没有发现改端点的变量。没有核验实际端点 | 预期是 Anthropic 或 Google。agy 选用非 Gemini 模型时，接收方是谁没有核实。交互环境不继承 Bridge 白名单的保证，端点没有检验 | 同左。审阅材料也会发往这个接收方，须在授权范围内。无法确认数据去向就停止 |
| 身份与版本 | 每次 `run` 核对真实路径、固定版本和 ChatGPT 登录（[L188–L217](../src/codex.ts#L188)） | `Profile` 没有路径、版本、账户字段，由宿主在试点当天核对。讨论检查看到的版本和登录与席位没有绑定 | 同左 |
| 计费 | 每次 `run` 重新判定（[L219](../src/codex.ts#L219)、[L326](../src/codex.ts#L326)），顺序见上 | 交接席位只有 `billing.capProvable` 和一个说明字段（[handoff.ts L70](../src/handoff.ts#L70)），Bridge 不查真实账单；有 `costCap` 要求时检查 `capProvable`（[L528](../src/handoff.ts#L528)）。KUN 须确认所选通道不会额外收费（[plan.md L11](plan.md#L11)） | 同左 |
| 项目隔离 | 每次派工前用 `codex sandbox` 在本机自检权限配置（[L257](../src/codex.ts#L257)），网络关闭 | 没有证明。席位必须声明 `projects: 'isolated'`，否则被 `cross_project` 拒绝（[L529](../src/handoff.ts#L529)）。这项声明须由宿主如实给出，没有证据就不能写 `isolated` | 同左。审阅席位同样先过这一项（[L526–L531](../src/handoff.ts#L526)） |
| 只读与原生记忆 | 进程级写入被拒（实测 B）。`--ephemeral` 只是参数 | 作者本身不需要。但作者领取时，策略指定的审阅者必须合格，否则作者以 `no_independent_reviewer` 被拒（[L541–L551](../src/handoff.ts#L541)） | 必须同时满足 `readOnly: 'enforced'` 和 `memory: 'off'`（[L533–L535](../src/handoff.ts#L533)）。只读未证明，席位自己以 `read_only_unproven` 被拒；记忆为 `on` 或 `unknown`，以 `native_memory` 被拒；任一项不合格，作者也以 `no_independent_reviewer` 被拒。两项目前都没有证据 |
| 交接容量（`window`） | 不用交接的 `window`。提示长度、文件数量和总大小各有上限，超出就阻塞 | 宿主声明，代码不测量。必需材料放不下就以 `capacity` 拒绝。没有实测值 | 同左 |
| 额度依据 | 见上方本机实测表，不能换算成调用次数 | agy 部分已知，Claude 未核实 | 同左 |
| 中断后核对 | 用 `AbortSignal` 终止进程组。真实取消没有测过 | 交出后只能等客户端回答。撤回、停止或超时都按失联处理，工作区保持占用，等人工核对（[执行协议](execution.md#跨客户端交接)）。Bridge 停不了交互客户端 | 同左。迟到的审阅回答不登记为有效回答，但会尝试写入 `late` 追踪记录，调用计数不增加（[L822–L849](../src/handoff.ts#L822)） |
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
| Codex：dev 工作树的记录在 19:24 通过讨论检查的计费，主工作树的记录已过期（B） | 所选交互通道是否开着超额计费（Bridge 看不到） |
| Codex 两个窗口为 300 和 10080 分钟，19:32 时分别已用 95% 和 16%（B） | A、B 之间 Codex 读数的差异从何而来；agy 在 A 中四个值对应什么；Claude 的容量 |
| `sandbox` 层 8 个本地样例、1 个回环对照、1 个静态参数检查，共 10 项（B）；探测进程里没有改端点的变量（B） | `exec` 层本轮没有重测；三个拒读样本以外的路径；交互会话的实际端点 |
| Codex 计费判定的边界值（C）；讨论检查的重试次数（C，模拟命令） | 交接席位所用客户端的实际计费和身份（由宿主和 KUN 核对） |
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
   - Claude 和 agy 没有强制只读和原生记忆关闭的证据，不能担任审阅席位。

   其他方案由集成者设计并核验，不能因此推断所有方案都不可行。
4. **计费。**所选通道须确认不会额外收费（L11）：
   - Codex 自动审阅由代码在每次 `run` 时判定，讨论参与者由每次 `check` 判定；
   - 交接席位（交互作者或审阅者）不查真实账单，有 `costCap` 要求时只检查 `billing.capProvable`；所选通道的实际计费由 KUN 明确确认；
   - 只有 Claude 或 agy 担任讨论参与者时，才需要在 `statedBilling` 里补全 `path` 和 `account`。

**风险与建议（不是阻塞）**

- Codex 的 primary 在 19:32 时已用 95%，派工时可能变成 `exhausted`，届时按停止处理。
- 数据保留和训练设置未知。建议 KUN 授权接收方时参考。
- 真实的取消、额度用尽、登录失效和输出损坏都没有实测。R03 只做正常交接和重启，故障在模拟环境中注入（L107）。
- 交互客户端的身份、路径、版本和端点不在 `Profile` 里，交接本身不核验，靠试点当天在席位外人工对照；`principal` 由宿主声明。
- 首版阻塞表中的“书面授权”“账户齐备”“当天重签”“固定不同家族”不是 plan 或代码的要求，已撤回。

### 试点当天怎样预检

由集成者在选定的环境里逐项执行，只核对选中的通道。任何一项必需能力、通道或数据去向无法确认，就停止并记录阻塞。只读检查不能当作授权。

1. **基线。**记录提交号、`git status --short`，以及 R03 使用的工作树、状态目录和确认记录的绝对路径。
2. **授权。**核对 KUN 的明确授权，包括项目、副本、接收方（OpenAI、Anthropic、Google 中实际用到的）、运行次数和时限。没有授权就不启动。
3. **按通道核对客户端与计费。**三条通道分开做，不互相代替（见[按通道预检](#按通道预检实际运行了什么)）：
   - **讨论参与者：**运行 `check`，但不 `ask`。这一步会运行版本和登录命令，Codex 记录有效时还会读额度。Claude、agy 的 `statedBilling` 默认 30 天内有效。成功只是进程内 10 分钟的放行。
   - **Codex 自动审阅：**确认 `liveCodexReviewer` 能用绝对路径构造成功，记录的路径、版本与本机一致，确认时间在派工时仍在默认 24 小时内。判定在每次 `run` 里发生，没有 10 分钟放行；试点前的讨论 `check` 只作参考。
   - **交接席位：**Bridge 不运行 `check`，不查真实账单（有 `costCap` 要求时只检查 `billing.capProvable`）。宿主和 KUN 在席位外核对交互客户端的真实路径、版本、登录身份、实际模型、实际计费和接收方，`Profile` 中实际存在的字段按类型如实填写。讨论配置的声明缺失，不直接判交接失败。
4. **能力。**按“数据与能力清单”逐项核对所选通道。Codex 版本变化时，重跑 B06 的隔离验证。为每个席位按类型如实声明 `window`、`projects`、`readOnly`、`memory` 和 `principal`：`unknown` 只用于允许该值的 `projects`、`readOnly`、`memory`，`prompt_only` 只属于 `readOnly`；`window` 必须是正安全整数（[handoff.ts L323](../src/handoff.ts#L323)），`principal` 须对应真实主体，两者无法确认就停止，不得用占位值放行。
5. **停止条件。**遇到以下任一情况就停止，不重试、不换执行器、不降级：
   - 路径、版本、登录或账户变化；
   - 计费最终为 `unknown`、`may-charge` 或 `exhausted`（讨论检查内置的重试之外不再重试）；
   - 出现 `cross_project`、`no_independent_reviewer`、`read_only_unproven`、`native_memory`、`capacity`、`cost_cap_unprovable` 或 `external_write`；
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
