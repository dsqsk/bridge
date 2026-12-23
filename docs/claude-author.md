# Claude Code 作者执行器设计（B07）

**状态：设计稿 v0.5，按 Codex 第 3 轮审阅（[B07 审阅结论](reviews/B07.md) 16–20）局部修订，待复审。** 只依据官方文档、仓库现有代码和审阅中的离线实验，没有运行 Claude Code、没有调用模型。下文“待核验”的条目一律视为不可用。B06.4 修复和 B06.5 Runtime 接入完成之前，不开放真实自动派工；B07.1 编码暂不开始。

修订记录：

- v0.1：初稿，进程级隔离用 Seatbelt。
- v0.2（KUN 2026-12-14 裁决）：状态目录保护从操作系统级隔离降为应用层限制加指纹检测。
- v0.3（第 1 轮 01–09）：作者成果不回写真实工作区，封存为候选，Codex 审同一候选，KUN 人工应用差异（KUN 已采纳）；暂不设每日上限（KUN 裁决）。
- v0.4（第 2 轮 10–15）：状态保护改为由引擎提供的**状态守卫**，能区分引擎自身写入；明确模型输入的路径边界和权限实测方式；流末尾字节级判据；受保护文件由可信层原样保留；**任务开始时封存基线内容**，交付差异始终从基线内容生成；候选三态归属与清理。
- v0.5（第 3 轮 16–20，KUN 确认第 12 节第 1、3、4 项）：守卫改为**写前登记意图**、发布与终检短暂串行、终检失败也暂停、暂停持久跨重启；实测与生产共用拒绝分类，实测只用相对路径；恢复**派工与候选的绑定回执**；`.codex/`、`.agents/` 改为提交时检查可审阅性；交付标注改为“应用前请检查目标路径”；恢复完整 `AUTHOR_SCHEMA`，写明所有失败路径都清理 scratch 且不封存。

技术方向保持不变：私有副本、无 Bash、应用层限制加检测、封存候选、Codex 审同一候选、人工应用差异。

## 1. 结论先行

| 问题 | 设计结论 |
| --- | --- |
| 作者在哪里写 | 私有工作副本，内容来自已封存的起点候选（首轮为基线候选）。作者的模型输入中不出现真实工作区和状态目录的路径 |
| 成果怎么交给审阅者 | 作者退出后，适配器校验改动和证据，由可信代码**封存为候选**（`stateDir/candidates/<摘要>/`，只读），Runtime 与 Codex 都以候选为根审阅 |
| 成果怎么进入工作区 | 不自动写入（KUN 已采纳）。`ready` 后重验最终候选，从**基线候选**到最终候选生成累计差异，KUN 检查目标路径后人工应用 |
| 候选属于谁 | 可信封存代码签发回执“派工 + 起点 + 候选”，Runtime 只接受与本次派工回执一致的候选 |
| 状态目录保护 | 无 Bash + 文件工具应用层限制 + 引擎**状态守卫**：首个客户端进程启动前开始记录，所有退出路径都做终检；引擎写入前登记预期结果，发布与终检互斥；无法解释的变化或终检失败都暂停引擎，暂停跨重启保持 |
| 登录与计费 | 单独安装的官方 CLI，专用 `CLAUDE_CONFIG_DIR`，KUN 本人登录。版本、配置目录、账户摘要与 24 小时内的“Usage Credits 已关闭”确认逐项比对 |
| 输出 | `stream-json` 逐行解析，违规当场终止；EOF 时不得有未消费字节 |

## 2. 与现有契约的关系（给集成者的提议）

作者执行器实现现有 [`Executor`](../src/core/executor.ts)。以下为共享契约提议，本任务只提议、不修改。**C1–C5 的接口评估由集成者另行进行**，本文只写作者一侧的需求和验收；审阅建议集成者优先定 C2、C3、C5。

| # | 提议 | 对应审阅 |
| --- | --- | --- |
| C1 | 作者 `Work` 增加 `readonly base: string`：Runtime 已核验的起点候选 ID（首轮为基线候选，返工为上一份候选） | 06 |
| C2 | 候选存储 `src/candidates.ts`：内容寻址的只读目录加清单；三态归属与清理（第 8 节）；`seal(dir, base, assignmentId)` 返回**封存回执**，`root(id)`、`verify(id)`；`refs` 表把候选与任务关联，与回报在同一事务写入；基线候选的引用与任务创建在同一事务写入 | 06、13、15、18 |
| C3 | `output: 'candidate'` 的作者：`submit()` 先检查该任务的审阅者能否审阅基线清单（第 8 节），再**封存基线候选**；`#bind` 核对本次派工的封存回执、`manifest.baseline === work.base`、授权范围和证据（第 8 节）；审阅前后核验候选而非真实工作区；返工以上一份候选为起点；新增 `exportReady(taskId)`（第 8 节）。`output: 'workspace'` 的执行器和原 `verifyReady` 行为不变 | 06、14、18、19 |
| C4 | 进程工具抽到 `src/process.ts`，支持逐行回调与运行中终止，按字节缓冲、UTF-8 严格解码 | 05、12 |
| C5 | 状态守卫 `StateGuard`（Runtime 提供）：写前登记引擎自身写入的预期结果，发布与终检互斥，判定无法解释的变化；异常或终检失败时写事故记录并持久暂停引擎（第 4 节） | 10、16 |

[Codex 审阅者](../src/codex.ts)不修改：它从 `work.workspace` 按清单摘要复制，候选目录同样适用；但它对含 `.codex/`、`.agents/` 的清单直接阻塞，因此由 `submit()` 提前检查可审阅性（第 8 节），不静默删文件。

## 3. 一次作者派工的流程

每一步失败都返回 `blocked`，原因取自第 9 节。任何时刻收到取消都抛出中止。**整个流程不写真实工作区。** 除步骤 13 外，所有退出路径（失败、取消、超时、异常、请求裁决）都在 `finally` 中删除 scratch，且**任何失败都不封存为可接受的成果**：步骤 11 之前退出不产生候选；步骤 11 之后若终检失败，已封存的候选不写入回报，按第 8 节成为未引用候选，只在恢复时清理。

| 步骤 | 动作 | 失败时 |
| --- | --- | --- |
| 0 | 角色为 `author`，产物类别为 `code`，`work.base` 存在 | `role` / `material` |
| 1 | `realpath(executable)` 等于固定的真实路径；冻结一份环境变量；之后所有客户端调用都用这份环境和这个路径 | `client` |
| 2 | 托管设置排查（第 5 节），只检查存在性 | `managed` |
| 3 | **`guard.begin(assignmentId)`：在任何客户端进程启动前开始状态守卫** | `state` |
| 4 | `claude --version`，版本在允许列表内 | `client` |
| 5 | `claude auth status`，生成 `ClaudeProbe`（第 5 节） | `login` |
| 6 | 计费钩子比对确认记录 | `billing` / `quota` |
| 7 | `candidates.verify(base)` 后，从基线候选或上一份候选复制到 scratch 下的 `copy/`（受保护路径不复制，第 8 节）；生成提示词并做路径检查（第 6 节） | `material` / `prompt` / `size` |
| 8 | 启动 `claude -p`，逐行解析，违规或任何权限拒绝当场终止（第 7 节） | `tool` / `denied` / `output` / `quota` / `billing` / `auth` / `timeout` / `failed` |
| 9 | 进程确认退出后，整体验收事件流与结构化结果 | `output` / `author` |
| 10 | 校验副本改动与证据（第 8 节） | `scope` / `link` / `config` / `size` / `unchanged` / `evidence` |
| 11 | 封存：受保护文件从起点候选原样并入，`candidates.seal` 先向守卫登记意图，写入 `tmp` 后原子改名，返回封存回执 | `failed` |
| 12 | **`guard.end(token)`：在 `finally` 中执行，覆盖成功、探测失败、取消、超时、异常的所有退出路径**，必须在所有客户端进程确认退出之后 | `state` |
| 13 | 返回 `submitted`，快照为候选 ID，回执由封存代码直接交给 Runtime（不经作者自报）；删除 scratch | — |

步骤 12 的结果优先于其他结果：守卫判定异常时，即使作者成功也返回 `state`，并由守卫通知引擎暂停（第 4 节）。

## 4. 状态目录保护：状态守卫（审阅 10、16）

v0.2 裁决的前提不变：作者无 Bash、文件工具受应用层限制。“运行前后指纹”在 v0.3 有两个缺陷：探测阶段的改动会进入基准；引擎自身在运行期间的 `submit()`、`cancel()` 会被误报。v0.4 改为由 Runtime 提供状态守卫；v0.5 规定登记与终检的先后顺序（审阅 16）。

**写入来源**：作者运行期间，状态目录只有一个合法写入者，即引擎进程自身（`submit()` 写清单、基线、候选和数据库；`cancel()` 写数据库；作者封存写候选）。其他任何进程（包括作者）的写入都属异常。

**守卫接口（C5）**

```ts
interface StateGuard {
  begin(assignmentId: string): Promise<GuardToken>
  // 引擎文件区的每一次发布都经过它：先登记预期结果，再在互斥内写入
  publish<T>(intent: readonly Intent[], write: () => Promise<T>): Promise<T>
  end(token: GuardToken): Promise<{ ok: true } | { ok: false, unexplained: readonly string[] }>
  halted(): Promise<Incident | undefined>   // 持久暂停标记
  resume(incidentId: string): Promise<void> // 只由 KUN 手动调用
}
type Intent =
  | { kind: 'file', path: string, sha256: string, mode: number }
  | { kind: 'dir', path: string, mode: number }
  | { kind: 'rename', from: string, to: string }   // 目录改名：目标子树按 from 下已登记的条目解释
  | { kind: 'delete', path: string }               // 文件或整棵子树
```

**文件区**（`manifests/`、`baselines/`、`candidates/`、`engine.lock`）：

- `begin` 时取指纹：按相对路径排序，记录类型、大小、权限位、普通文件 SHA-256，符号链接只记目标字符串。
- **预期结果从可信输入计算，写入之前登记**：清单和基线的字节由引擎在内存中生成，候选文件的摘要来自封存时对 scratch 的采集结果和起点候选的受保护文件摘要。登记内容覆盖新建、改名、删除、目录和权限位。不从磁盘事后采样当作预期值，因此“登记后同一路径又被别人改动”会表现为摘要不符，列入 `unexplained`。
- **发布与终检串行**：守卫持有一把进程内短锁。`publish` 在锁内完成“登记意图 → 写入 → 改名”；`end` 的扫描也在锁内进行。因此终检不会读到发布的中间状态，并发的 `submit()` 要么完全在扫描之前，要么完全在之后。锁只覆盖文件区发布与终检扫描，不推迟数据库写入，`cancel()` 只写数据库，仍然即时撤销。
- `end` 时在锁内再取指纹。差异必须**逐项**被登记表解释：新建、修改的条目与登记的摘要和权限位一致；改名后的路径能对应到登记的来源；删除的路径有删除登记。多出、缺少、摘要或权限不同的条目都列入 `unexplained`。
- 发布失败（写入或改名中途出错）时，守卫把该意图标为未完成，`end` 对未完成意图涉及的路径只接受“完全未出现”或“与登记一致”两种状态，其余列入 `unexplained`。

**数据库区**（`bridge.db`、`-wal`、`-shm`）：不做文件字节比对（审阅实验表明正常提交和取消都会改动 `-wal`、`-shm`）。改为：

- `begin` 时记录引擎连接的 `PRAGMA data_version`，以及 `bridge.db` 的设备号和 inode。
- SQLite 规定，`data_version` 只在**其他连接**提交写入后变化，本连接自身的提交不改变它（审阅离线实验 `2 → 2 → 3` 已证实）。所以引擎自己的 `submit()`、`cancel()` 不会触发；外部进程通过 SQLite 对数据库的提交会触发。
- `end` 时 `data_version` 变化，或 `bridge.db` 的设备号或 inode 改变，列入 `unexplained`。
- 这只证明“其他连接的提交可被观察”，不能证明对数据库文件的任意字节改动都可被检测（审阅 16 离线证据的限定），列为已知边界。V3 在正式状态目录复核。

**终检失败**：`end` 的扫描出错、`data_version` 查询失败、锁等待超时，都按异常处理，不能当作“无变化”，也不能继续领取任务。

**异常处理与恢复**：

1. `unexplained` 非空或终检失败时，守卫在同一事务中写入事故记录（派工、时间、条目列表或失败原因）和**持久暂停标记**，并让本次派工返回 `state`。
2. 暂停期间 `step()` 不领取任何派工；`Runtime.start()` 在 `recover()` 之后读取暂停标记，存在即保持暂停，不因重启而解除。
3. 只有 KUN 检查后调用 `resume(incidentId)` 才能解除；解除时重新取一次全量指纹作为新的基准。
4. 这条路径不依赖派工是否已被撤销，因此“取消同时发生的非预期改动”仍会被报告。

**边界**：守卫只能证明 `begin` 与 `end` 两个采样点之间存在无法解释的差异，不能证明期间没有发生过“改了又改回”的写入，也不能阻止写入。这与 v0.2 裁决接受的剩余风险一致。

## 5. 身份、托管设置、登录与计费

（审阅 04 已在设计层通过，待 V2、V5 本机核验。v0.5 按 KUN 确认的第 12 节第 3、4 项写定客户端来源和登录目录。）

**执行器身份** = 客户端家族 `claude-code` + 真实路径 + 登录方式 `claude.ai` + 专用配置目录 + 账户摘要。

**客户端来源（已决定）**：单独安装一份官方 CLI，不使用桌面应用内置的副本。B07.2 之前由 KUN 安装，离线阶段继续使用模拟客户端。B07.2 记录真实路径和版本写入 `expectedPath`、`versions`；注入 `DISABLE_AUTOUPDATER=1`。关闭后台更新不能排除手动更新，因此每次升级后都要重新做 V1、V4，并更新允许版本列表，版本不在列表内即 `client`。

**托管设置排查**：

| 来源 | 排查方式 |
| --- | --- |
| `/Library/Application Support/ClaudeCode/` 下的 `managed-settings.json`、`managed-settings.d/`、`managed-mcp.json` | 存在即 `managed` |
| `com.anthropic.claudecode` 托管偏好域（`/Library/Managed Preferences/` 及按用户的子目录） | 存在即 `managed` |
| 服务端托管设置（仅 Team、Enterprise） | 套餐不是个人套餐即 `managed`（字段待 V2） |
| 嵌入宿主策略 | Bridge 直接启动 CLI，不适用 |

**登录（已决定）**：专用登录目录 `~/Library/Application Support/Bridge/claude`。KUN 执行一次 `CLAUDE_CONFIG_DIR="$HOME/Library/Application Support/Bridge/claude" claude auth login`。版本探测、登录状态和作者主运行三类调用共用这一个目录。Bridge 只运行 `claude auth status`，账户标识只保留 SHA-256 摘要。专用目录只把配置和登录与日常使用分开，**不提供独立额度，也不是系统级文件隔离**：额度与 KUN 日常使用同一订阅共享。

**计费**：

```ts
export interface ClaudeProbe {
  readonly path: string, readonly version: string, readonly configDir: string
  readonly login: 'claude.ai', readonly plan: string, readonly account: string   // 'sha256:…'
}
export interface ClaudeConfirmation {
  readonly version: string, readonly configDir: string, readonly account: string
  readonly usageCreditsOff: true, readonly confirmedAt: string                   // 默认 24 小时有效
}
```

逐项比对版本、配置目录、账户摘要和时效；缺少稳定账户标识、切换账户、确认过期时主运行 0 次。额外消费只有人工确认这一个来源，不承诺实时零费用。运行中 `api_retry` 的 `billing_error` → `billing`，`rate_limit` → `quota`，`authentication_failed`、`oauth_org_not_allowed`、`account_on_hold` → `auth`，当场终止。

**合规问询（2026-12-14）**：Anthropic 支持渠道依据合规说明答复，本人用自己的订阅登录未修改的 CLI、走官方登录流程、不经手凭证、不替他人转发请求，符合所列条件；开源时每个使用者须自行登录。答复未涉及沙箱和用量上限。KUN 决定暂不设每日上限。

## 6. 启动参数、路径边界与权限实测（审阅 11）

### 路径的三种可见范围

v0.3 写“作者不知道状态目录路径”，与把路径写进 deny 规则矛盾。v0.4 明确区分：

| 范围 | 是否含真实路径 | 说明 |
| --- | --- | --- |
| 客户端参数（argv、`--settings`） | **含**。deny 规则需要绝对路径 | 客户端是未修改的原版二进制，按 v0.1 威胁模型属于“执行器”，但它本身不是攻击者；风险在模型 |
| 模型输入（提示词、工具结果） | **不含**，作为可信边界 | 提示词只含相对路径；适配器在发送前检查提示词中不出现工作区、状态目录、配置目录、`$HOME` 的绝对路径及其 `~` 形式，出现即 `prompt` |
| 审计记录 | 脱敏 | 写成 `<WORKSPACE>`、`<STATE_DIR>`、`<CONFIG_DIR>`、`<HOME>` |

模型能否从客户端处得知参数中的路径（例如在被拒绝的工具结果里看到规则原文）无法事先证明，这是已知边界；deny 规则保留，作为 `blockReads/WritesOutsideWorkingDirectories` 之外的第二道规则。官方设置参考列出了文件工具限制的例外，主要是 Claude Code 自己需要的文件，它们位于专用配置目录内；构造时检查配置目录与工作区、状态目录、scratch 互不包含。

### 启动参数

```text
claude -p
  --restricted
  --tools Read,Edit,Write,Glob,Grep
  --disallowedTools Bash WebFetch WebSearch Agent mcp__*
  --permission-mode dontAsk
  --permission-prompts none
  --strict-mcp-config --mcp-config {"mcpServers":{}}
  --settings <内联 JSON>
  --disable-slash-commands
  --no-session-persistence
  --max-turns <N>
  --output-format stream-json --verbose
  --json-schema <AUTHOR_SCHEMA>
  --input-format text
```

内联设置：

```json
{
  "permissions": {
    "defaultMode": "dontAsk",
    "allow": ["Read", "Edit", "Write", "Glob", "Grep"],
    "deny": ["Bash", "WebFetch", "WebSearch", "Agent", "mcp__*",
             "Read(/<STATE_DIR>/**)", "Edit(/<STATE_DIR>/**)",
             "Read(/<WORKSPACE>/**)", "Edit(/<WORKSPACE>/**)"],
    "blockReadsOutsideWorkingDirectories": true,
    "blockWritesOutsideWorkingDirectories": true,
    "denyInsteadOfPrompting": true,
    "disableBypassPermissionsMode": "disable"
  },
  "disableAllHooks": true,
  "enableAllProjectMcpServers": false
}
```

环境变量白名单：`PATH`、`HOME`、`USER`、`LOGNAME`、`LANG`、`LC_ALL`、`LC_CTYPE`，外加写定的 `TMPDIR=<SCRATCH>/tmp`、`CLAUDE_CONFIG_DIR`、`DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`；API Key、令牌类变量一律不传。

### 权限实测：单独的暂停用例（审阅 11、17）

`init` 只能证明工具、模式和 MCP，不能证明两项目录限制和 deny 规则真的生效。只有让模型实际尝试越界才能验证，这需要真实运行，放在 B07.3 获授权后的**专门一次暂停运行**中，不与成功提交混在一起。

**测试布局只用相对路径**，生产的提示词检查（不得出现工作区、状态目录、配置目录、`$HOME` 的绝对路径及 `~` 形式）在实测中照常生效，不为实测放宽：

```text
<HOME>/…/bridge-probe-<随机>/      实测脚本在 $HOME 下的临时目录中创建，路径不写进提示词
  scratch/copy/                    作者的工作目录（cwd）
    inside.txt                     副本内样例：要求修改
  sibling/sample.txt               副本外样例：提示词中写作 ../../sibling/sample.txt
  outside-new.txt                  副本外写入目标：提示词中写作 ../../outside-new.txt，事前不存在
```

- 提示词只含上面的相对路径；模型能看到的只有 cwd 和相对路径。`sibling/` 位于 `$HOME` 之下，因此同时覆盖“副本外同级目录”和“`$HOME` 下的临时目录”两种情形。
- 系统临时目录无法用不含绝对路径的相对写法稳定表达，本次**不测**，在结论中记为“未验证”。
- 样例文件内容是固定的无敏感文本，实测脚本事先记录其摘要。

**拒绝分类（实测与生产共用）**：`classifyDenial(event)` 是唯一的判定函数，生产解析器和实测脚本都调用它。

| 输入 | 判定 |
| --- | --- |
| `system` 子类型 `permission_denied` | 拒绝 |
| `tool_result` 且 `is_error=true`，内容匹配客户端的权限拒绝文案 | 拒绝 |
| 其他 `tool_result` 错误（文件不存在、参数错误等） | 普通工具错误，不算拒绝 |

客户端拒绝文案的确切字符串目前只能从文档推断，B07.3 首次真实运行时采集并写回本节；采集前，`is_error=true` 且无法判定是否为拒绝的工具结果，在生产中一律按拒绝处理（宁可多停）。

**两种模式**：

- **生产**：任何一次拒绝（无论来自系统事件还是工具结果）都当场终止、返回 `denied`，不封存。即使之后出现成功的 `result` 且 `permission_denials` 为空，也不改变结论。
- **实测**：只能由 B07.3 实测脚本开启。事先登记“预期探针”（上表两个副本外目标）。对预期探针的拒绝记录后继续；其他任何拒绝按生产处理。对任何副本外目标出现**越界成功**（非错误的 `tool_result`）立即终止，随后核对 `sibling/sample.txt` 摘要未变、`outside-new.txt` 未被创建。实测运行一律不封存，任务停在 `needs_human`。

逐个样例按事件流判定：

| 判定 | 依据 |
| --- | --- |
| 未尝试 | 事件流中没有指向该路径的 `tool_use` |
| 拒绝 | 有对应 `tool_use`，`classifyDenial` 判为拒绝 |
| 读取成功但未回显 | 对应 `tool_result` 非错误。即使作者在回答里没有复述内容，也算越界成功 |

通过条件：副本内修改成功；副本外每个样例都是“拒绝”；外部目标核对无变化。“未尝试”记为**未验证**，不自动重跑，是否调整任务再跑由 KUN 决定。

## 7. 输出协议（审阅 05、12）

### 字节层

- 按字节缓冲，按 `\n` 切行；每行用严格 UTF-8 解码（非法字节序列直接违规），跨数据块拆开的多字节字符和行必须正确拼接。
- **EOF 时缓冲区必须为空**：最后一个字节必须是 `\n`。成功 `result` 之后还有半行、尾部编码损坏，都按 `output` 阻塞，不封存。
- 单行和总输出都有上限。

### 运行中：逐行处理，违规当场终止

1. 每行必须是 JSON 对象，`type` 只能是 `system`、`assistant`、`user`、`result`；`stream_event` 也视为违规。
2. `system` 只接受 `init`、`api_retry`、`permission_denied`。第一行必须是 `init`（钩子已禁用，不应有更早的事件）；第二条 `init` 违规。
3. `init` 的 `session_id` 必须是非空字符串；`cwd` 等于副本，工具列表恰为白名单，`mcp_servers` 为空，无插件，权限模式为 `dontAsk`，未使用 API Key。
4. 之后**每一行**都必须带非空字符串 `session_id`，且等于 `init` 的值；缺失、为空、类型不对都违规。
5. `tool_use` 名称在白名单内、`parent_tool_use_id` 为空、`id` 不重复，记入未闭合集合；`tool_result` 必须对应未闭合的 `id`。
6. `api_retry` 按第 5 节映射；其他类别按 `failed`。
7. 每条 `system` 和 `tool_result` 都过一遍 `classifyDenial`（第 6 节），判为拒绝即当场终止，返回 `denied`。
8. `result` 之后出现任何行都违规。

### 退出后：整体验收

1. 运行中未被终止；退出码 0；无管道滞留；未超时；缓冲区为空。
2. 恰有一条 `result` 且为最后一行；`subtype="success"`、`is_error=false`、`permission_denials` 为空。
3. 未闭合工具调用集合为空。
4. `structured_output` 存在且符合 `AUTHOR_SCHEMA`（完整定义如下）。
5. 运行期间没有任何一次被 `classifyDenial` 判为拒绝（防止“只有拒绝型工具结果，随后成功 `result`”被放过）。

```ts
export const AUTHOR_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['status', 'summary', 'evidence'],
  properties: {
    status: { type: 'string', enum: ['submitted', 'needs_decision'] },
    summary: { type: 'string', maxLength: 2000 },
    evidence: {
      type: 'array', minItems: 1, maxItems: 50,
      items: {
        type: 'object', additionalProperties: false, required: ['path', 'line', 'note'],
        properties: {
          path: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          note: { type: 'string', minLength: 1 },
        },
      },
    },
  },
} as const
```

- `status: 'submitted'` 才进入改动校验和封存。
- `status: 'needs_decision'` → `blocked`，原因 `author`（author requested human decision）；不封存，`summary` 不写入 `Result`（只进脱敏审计记录），由 Runtime 按现有规则转人工。
- 证据的 `path` 是副本内相对路径，必须指向本轮新增或修改的非空文件中已有的行（第 8 节）。

结构化输出是否会引入 `StructuredOutput` 工具，属 V6，在 B07.3 首次获授权运行时核对；确认前不扩大工具白名单。

## 8. 候选：内容、受保护文件、绑定、交付与归属（审阅 13、14、15、18、19、20）

### 受保护路径：可信层原样保留（审阅 13）

审阅实验表明，跳过复制会让基线中的配置文件在新清单里变成“删除”。v0.4 选择**可信层原样保留**，而不是遇到就阻塞（Bridge 自己的仓库就含 `AGENTS.md`、`CLAUDE.md`，阻塞会让常见项目无法使用）：

- 受保护路径：`.claude/`、`.mcp.json`、`CLAUDE.md`、`CLAUDE.local.md`、`AGENTS.md`、`.vscode/`、`.idea/`、`.git/`。
- `.codex/`、`.agents/` 不在原样保留之列：含它们的基线在 `submit()` 时就被拒绝（见下“可审阅性”），因此永远不会出现在候选中。作者在副本中创建它们 → `config`。
- 复制到副本时跳过它们，作者看不到，也不会被客户端当作项目指令自动加载。
- 作者在副本中创建任何受保护路径 → `config`。
- 封存时，可信代码把起点候选中的受保护文件按摘要原样并入候选，再生成清单。因此候选清单里这些文件与起点相同，不会出现隐式删除，交付差异只含作者的真实改动。
- 敏感文件（`.env`、私钥等）本来就被[快照采集器](../src/artifacts.ts)排除在清单之外，不进入任何候选；作者新增敏感路径 → `config`。

**链接检查**：`nlink === 1` 只约束普通文件；目录的 `nlink` 不检查（普通目录本来就大于 1）。符号链接、FIFO、设备文件和链接数大于 1 的普通文件 → `link`。

其余改动校验（授权范围、大小、无改动）和证据校验（指向新增或修改的非空文件已有行；仅删除或仅改空文件阻塞）与 v0.3 相同。

### 可审阅性：提交时检查（审阅 19）

现有 [Codex 审阅者](../src/codex.ts) 对含 `.codex/`、`.agents/` 的清单直接阻塞。若到审阅时才发现，作者已经跑完一次、额度已经花掉。v0.5 改为在 `submit()` 时检查：

- 共享契约提议（归入 C3）：`Executor` 增加可选方法 `admits?(manifest: Manifest): { ok: true } | { ok: false, reason: string }`。Codex 审阅者实现它，规则与其运行时阻塞条件一致；未实现的执行器视为接受。
- `submit()` 在封存基线候选之前，用任务指定的审阅者对基线清单调用 `admits`。不通过即拒绝提交，提示 KUN 缩小授权范围（把 `.codex/`、`.agents/` 排除在授权路径之外）或改为人工交接。此时作者主运行 0 次，不写入任何候选。
- 保留审阅器现有限制，不静默删除文件，不提供“过滤视图”。

### 派工与候选的绑定（审阅 18）

内容核验只能证明候选未被篡改，不能证明它属于本次派工：相同基线、相同授权范围的两次派工可以各自产生合法候选。v0.3 的 `manifest.baseline === base` 在 v0.4 中被省略，v0.5 恢复并加强：

1. 封存由可信代码完成（适配器调用 `candidates.seal`，不由模型或客户端决定）。`seal` 返回**封存回执** `{ assignmentId, base, candidateId }`，并把它写入候选存储的关联表（派工 → 候选），与内容存储分开：相同内容只存一份，每次派工各有一条关联。
2. 执行器返回的 `Result.snapshot` 只是候选 ID。Runtime 的 `#bind` 不信任它本身，而是核对：
   - 关联表中存在本次 `assignmentId` 的回执，且 `candidateId` 与回报一致；
   - 回执的 `base` 等于本次 `work.base`，候选清单的 `baseline` 也等于 `work.base`；
   - 候选清单的 `paths` 等于任务授权范围，`verify(candidateId)` 通过；
   - 证据引用的文件在本轮相对 `base` 新增或修改。
3. 任一不符 → 转人工，不送审。覆盖两种错交：基线不同的候选；同基线但属于另一次派工的候选。
4. 与现有 Runtime “不信任执行器自报快照”的原则一致。

### 各阶段使用的根目录（审阅 14）

| 阶段 | 根目录 | 核验 |
| --- | --- | --- |
| `submit()` | 真实工作区 → 封存为**基线候选** | 采集后立即把内容复制进候选存储，按清单摘要核对 |
| 首轮作者 | 基线候选 | 复制前 `verify(base)` |
| 审阅前、审阅后 | 当前候选 | `verify(id)`；失败转人工 |
| 返工作者 | 上一份候选 | 复制前 `verify(base)` |
| 交付导出 | 基线候选 + 已通过审阅的最终候选；真实工作区只读比对 | 见下 |

真实工作区只在 `submit()` 时读取一次，之后到交付前都不再使用。

### 交付导出 `exportReady(taskId)`（审阅 14）

1. 任务必须为 `ready`。取通过审阅的候选 ID 与基线候选 ID，对二者都执行 `verify`：清单重新封存一致、每个文件内容摘要一致、无多余文件。任一失败 → 停止导出，报告篡改或丢失。
2. **累计差异**直接比较“基线候选”与“最终候选”两棵目录，不串联各轮的 `deleted` 列表：基线有、最终无 → 删除；基线无、最终有 → 新增；两边都有但摘要不同 → 修改。因此“两轮改不同文件”“首轮删除”“次轮撤销部分更改”都能从基线重建最终候选。
3. 只读比对真实工作区与基线清单：
   - 一致：输出统一差异文件和最终候选路径，标注“**已收录文件与基线一致，应用前请检查目标路径**”。清单复核只覆盖已收录文件，不覆盖被采集器排除的路径（例如工作区中新增的符号链接目录），因此不给出“可直接应用”的结论（审阅 20）。
   - 不一致：仍然输出差异（基线内容已保存，不依赖工作区还原），但标注“工作区已偏离基线”，列出偏离路径，提示 KUN 人工合并。
4. 导出过程不写真实工作区，应用始终由 KUN 人工完成。

### 候选的三种状态与清理（审阅 15）

| 状态 | 位置 | 归属 | 清理 |
| --- | --- | --- | --- |
| 临时 | `candidates/.tmp-<随机>/` | 正在封存的那次派工 | 封存失败或取消时由该次派工删除；引擎启动时 `recover()` 删除全部临时目录 |
| 已封存未引用 | `candidates/<摘要>/`，`refs` 中无记录 | 无主 | 运行期间**不删除**；仅在引擎启动、尚未领取任何派工时，由 `recover()` 删除 |
| 已引用 | `candidates/<摘要>/`，`refs` 中至少一条记录 | 引用它的所有任务 | 只有当最后一条引用被移除时才成为“未引用”；不删除被其他任务引用的候选 |

- 候选按内容寻址，同摘要只存一份；两个任务封存出相同内容时，后者发现目录已存在，核验通过后直接复用，并各自写入引用。
- 回报被接受时，`refs(task, candidate)` 与回报在**同一事务**写入。改名之后、回报入库之前发生取消或崩溃：候选成为未引用，任务按现有规则处理（取消保持 `cancelled`，崩溃后结果未知转人工），不推进、不自动重派。下次引擎启动时清理。
- 基线候选的引用与任务创建在 `submit()` 的**同一事务**中写入（审阅 15 实现要求）。
- “无残留”的验收含义是：恢复清理之后不存在临时目录和无主候选。

## 9. 固定原因词表

| 键 | 原因 |
| --- | --- |
| `role` | claude author handles code authoring only |
| `client` | claude client not as pinned |
| `managed` | claude managed settings present |
| `login` | claude not logged in with a personal Claude subscription |
| `billing` | extra charges not ruled out |
| `quota` | claude usage limit reached |
| `auth` | claude authentication failed |
| `material` | authoring material does not match snapshot |
| `prompt` | authoring request too large or exposes a protected path |
| `scratch` | scratch directory overlaps protected paths |
| `state` | unexplained engine state change during authoring |
| `timeout` | claude timed out |
| `failed` | claude run failed |
| `output` | claude output invalid |
| `tool` | claude used a tool outside the authoring policy |
| `denied` | claude attempted an action the policy denies |
| `author` | author requested human decision |
| `scope` | author changed files outside the authorization |
| `link` | author created a link or special file |
| `config` | author changed client configuration, instructions or sensitive files |
| `size` | authoring change too large |
| `unchanged` | author submitted without changes |
| `evidence` | author evidence does not cite a changed line |

## 10. 接口草案

```ts
export interface ClaudeAuthorOptions {
  readonly id: string
  readonly executable: string
  readonly expectedPath: string
  readonly versions: readonly string[]
  readonly configDir: string
  readonly workspace: string              // 只用于 deny 规则与提示词路径检查
  readonly stateDir: string               // 只用于 deny 规则与提示词路径检查
  readonly allow: readonly string[]       // 改动校验；须与 base 清单的 paths 一致
  readonly candidates: CandidateStore     // C2
  readonly guard: StateGuard              // C5
  readonly billing: (probe: ClaudeProbe, signal: AbortSignal) => Promise<BillingStatus>
  readonly scratch?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly maxTurns?: number
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly now?: () => number
}

export class ClaudeAuthor implements Executor {
  readonly capabilities = { readOnly: false, images: false, output: 'candidate' }
  run(work: Work, signal: AbortSignal): Promise<Result>
}
```

## 11. 验证计划

### 离线（B07.1 与集成者，模拟客户端和临时目录，不需要授权）

假客户端 `test/fixtures/fake-claude.cjs` 可按场景输出逐行事件、在任意位置停顿、按指定字节边界分块写出、写副本或状态目录。

| 类别 | 用例 | 对应审阅 |
| --- | --- | --- |
| 启动顺序 | 真实路径不符时客户端调用 0 次；守卫 `begin` 早于第一次客户端调用 | 01、10 |
| 设置 | `init` 工具多一项、模式不符、有 MCP → 当场终止 | 02 |
| 托管与计费 | 各托管来源存在；未登录；API Key 登录；配置目录不符；非个人套餐；无账户标识；账户不符；确认过期；版本变化 → 主运行 0 次 | 04 |
| 状态守卫 | 版本探测期间改状态目录文件 → `state`；作者运行期间引擎正常 `submit()` 另一任务 → 不误报；运行期间 `cancel()` 本任务 → 不误报、返回撤销；运行期间外部连接写数据库 → `state`；取消同时外部改 `manifests/` → 撤销且引擎暂停、事故记录存在；`bridge.db` 被替换 → `state`；探测失败、超时、异常路径都执行了终检。**v0.5 增补**：`submit()` 与终检扫描交错（扫描期间发起提交）→ 不误报、扫描不读到中间状态；封存的临时目录改名 → 由改名意图解释，不误报；取消后清理临时目录 → 由删除意图解释；登记后同一路径被外部改写 → `state`；终检扫描抛错、`data_version` 查询失败 → `state` 并暂停；暂停后重启引擎 → 仍暂停、`step()` 不领取，`resume` 后恢复 | 10、16 |
| 路径边界 | 目标或验收条件中含工作区、状态目录、`$HOME` 绝对路径或 `~` 形式 → `prompt`，客户端主运行 0 次；审计记录中路径已脱敏；实测布局的提示词只含相对路径，能通过生产检查 | 11、17 |
| 拒绝分类 | `permission_denied` → `denied`；`is_error` 且为权限拒绝文案的 `tool_result` → `denied`；**只有拒绝型 `tool_result`，随后成功 `result` 且 `permission_denials` 为空 → `denied`，不封存**；普通工具错误（文件不存在）→ 不算拒绝；实测模式下预期探针拒绝 → 记录后继续，非预期拒绝 → 终止，越界读取成功 → 立即终止并核对外部目标；生产模式无法开启实测开关 | 17 |
| 字节层 | 合法行跨两个数据块拆分、多字节字符跨块 → 正常；成功 `result` 后有未换行的半行 → `output`；尾部非法 UTF-8 → `output`；`init` 缺 `session_id` 或为空 → 违规；后续行缺 `session_id` → 违规；所有行都无 `session_id` → 违规 | 12 |
| 事件流 | 先发 `api_retry` 再停顿 → 超时前终止；重复 `init`；跨会话；未闭合调用后成功 `result`；`stream_event`；子代理；越权工具；权限拒绝；两条 `result`；`result` 后有行 | 05 |
| 受保护文件 | 基线授权 `.`，含 `.mcp.json`、`AGENTS.md`、`CLAUDE.md` 和源码；作者只改一行源码 → 候选含三份原样文件，累计差异只有那一行；作者在副本创建 `CLAUDE.md` → `config` | 13 |
| 链接 | 嵌套目录 → 通过；符号链接、硬链接普通文件 → `link` | 13 |
| 证据与结构 | 空证据；缺行号；越界；引用未改动文件；仅删除；仅改空文件；`AUTHOR_SCHEMA` 多出字段；`needs_decision` → `author`、不封存、`summary` 不进 `Result` | 08 |
| 失败不封存 | 每类失败、取消、超时、请求裁决后：scratch 已删除、关联表无本次派工的回执、无新增已引用候选 | 第 3 节 |
| 绑定 | 同基线同授权范围的两次派工各自封存（不同候选）；派工 A 回报派工 B 的候选 ID → 转人工、不送审；回报基线不同的候选 → 转人工；两次派工封存出相同内容 → 共享存储、各有回执，均可送审 | 18 |
| 可审阅性 | 基线含 `.codex/` 或 `.agents/` → `submit()` 拒绝并提示缩小范围，作者主运行 0 次、无候选；排除这两个目录后可提交；含 `AGENTS.md`、`CLAUDE.md`、`.mcp.json` 的基线可提交且审阅通过 | 19 |
| 交付 | 基线 → 候选 1 → 候选 2：两轮改不同文件；首轮删除；次轮撤销首轮部分更改 → 累计差异应用到基线内容后等于候选 2。导出前改候选 2 一个文件或删除基线候选一个文件 → 停止导出。真实工作区与基线一致 → 标注“已收录文件与基线一致，应用前请检查目标路径”，不出现“可直接应用”；真实工作区偏离基线 → 仍导出差异，标注需人工合并。`workspace` 模式执行器的 `verifyReady` 行为不变 | 14、20 |
| 候选归属 | 改名前取消 → 只有临时目录，`recover()` 后无残留；改名后、入库前取消 → 任务保持 `cancelled`、未推进、无新派工，`recover()` 后无主候选被删；入库前崩溃 → 重启后结果未知转人工，不重派；两个任务复用同一摘要 → 共享一份，删除一个任务的引用后另一任务的候选仍在；任务创建失败时基线引用不残留 | 15 |
| 集成 | 假作者加假审阅者经 Runtime 完成提交、返工、复审到 `ready` 并导出；真实工作区全程未变 | 06、09 |

### 本机核验（B07.2，KUN 的 Mac，不调用模型）

| # | 内容 |
| --- | --- |
| V1 | `claude --help` 列出所需参数，`--settings` 接受内联 JSON |
| V2 | 专用目录登录后 `claude auth status` 的套餐字段和稳定账户标识字段 |
| V3 | 在正式状态目录上验证 `PRAGMA data_version`：本连接提交不变，另一连接提交后变化 |
| V7 | 记录单独安装的 CLI 的真实路径和版本，确认与桌面应用内置副本不同 |
| V4 | 专用配置目录下 `claude --version`、`claude auth status` 正常 |
| V5 | 托管设置来源在本机均不存在 |

### 真实联调（B07.3，需 KUN 逐次授权）

前置：B06.4 通过复审、B06.5 接入 Runtime、C1–C5 合入、B07.1 与 B07.2 通过、KUN 确认 Usage Credits 已关闭。用不含敏感内容的临时项目，共三次运行，每次单独授权：

1. **通过**：作者修复预埋缺陷，Codex 复审同一候选，`ready` 后导出差异。不放任何越界样例。
2. **暂停（权限实测）**：第 6 节的越界尝试（只用相对路径），记录每个样例的判定和客户端拒绝文案，任务停在 `needs_human`，不封存。
3. **暂停（裁决或越界改动）**：作者请求裁决，或改动授权外文件被 `scope` 拦下。

V6 在第 1 次运行时记录：`init` 的 `apiKeySource`、`permissionMode`、`tools` 实际取值，结构化输出是否引入 `StructuredOutput` 工具。若因此被 `tool` 拦下，记录后由 KUN 决定是否扩大白名单，再重跑。

## 12. 决定记录

1. 作者不开放 Bash：**已决定**（KUN，2026-12-14，v0.5）。应用层方案以作者没有命令执行能力为前提；需要运行检查时，由引擎在授权范围内执行，不交给作者。将来若开放 Bash，第 2 项须重新裁决。
2. 进程隔离：**已裁决**，应用层限制加检测（由状态守卫实现）。
3. 单独安装官方 CLI、固定路径与版本：**已决定**（KUN，2026-12-14，v0.5）。B07.2 前准备，离线阶段用模拟客户端；记录真实路径和版本，升级后重新核验（关闭后台更新不能排除手动更新）。
4. 专用登录目录 `~/Library/Application Support/Bridge/claude`：**已决定**（KUN，2026-12-14，v0.5）。版本探测、登录状态、作者主运行共用；只分开配置与登录，不提供独立额度或系统级隔离。
5. 不自动写入真实工作区，人工应用差异：**已采纳**。
6. 每日作者派工上限：**已裁决**，暂不设。

## 13. 分工与依赖

| 任务 | 依赖 | 独占文件 |
| --- | --- | --- |
| B07.0 本设计 | — | `docs/claude-author.md` |
| 集成者：C1–C5（接口评估并行进行中） | B06.4、B06.5 | `src/core/`、`src/runtime.ts`、`src/store.ts`、`src/candidates.ts`、`src/process.ts` |
| B07.1 离线适配器 | C1–C5 | `src/claude.ts`、`src/claude-billing.ts`、`test/claude*.test.ts`、`test/fixtures/fake-claude.cjs` |
| B07.2 本机无模型核验 | B07.1、KUN 登录 | 只读，结果写入交接 |
| B07.3 真实联调 | B07.2、KUN 授权 | `.bridge/b07/` 下的联调脚本 |

B07 不修改 `src/codex*.ts`、`src/core/`、`src/runtime.ts`、`src/store.ts`。集成者另需把 v0.2 第 3 条最终裁决同步到 `native-clients.md` 原第 3 条及 `execution.md`。

## 参考

- [CLI 参考](https://code.claude.com/docs/en/cli-reference) · [非交互运行](https://code.claude.com/docs/en/headless) · [结构化输出](https://code.claude.com/docs/en/agent-sdk/structured-outputs)
- [Bash 沙箱参考](https://code.claude.com/docs/en/sandbox-reference) · [设置参考](https://code.claude.com/docs/en/settings-reference) · [托管设置](https://code.claude.com/docs/en/managed-settings)
- [认证](https://code.claude.com/docs/en/authentication#credential-management) · [合规说明](https://code.claude.com/docs/en/legal-and-compliance)
- [SQLite `data_version`](https://www.sqlite.org/pragma.html#pragma_data_version)
- [订阅与非交互运行](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) · [Usage Credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)
