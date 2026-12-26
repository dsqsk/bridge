# 原生客户端接入核验（B05）

## 当前核验 · 2026-12-25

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
