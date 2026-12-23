# B07 集成者评估：C1–C5 共享契约

**状态：评估稿，待 Codex 审阅、待 KUN 裁决 D1–D4。** 只评估，不改代码。依据设计稿 v0.4、审阅第 3 轮 16–20 和现有源码。没有运行真实客户端，没有调用模型。

**基线**（SHA-256 前 12 位，2026-12-14 本机读取）：`docs/claude-author.md a22cf7500f24`（404 行，v0.4）、`docs/reviews/B07.md 55713776c074`、`src/runtime.ts 226b217ab70a`、`src/store.ts 11f9c8fdd28e`、`src/dispatch.ts 7865bde862d4`、`src/core/executor.ts 1c6f3889200e`、`src/core/review.ts 1c5d5431ae29`、`src/codex.ts 6ad56a3dd26b`、`src/reviewers.ts cd1d04844618`、`src/artifacts.ts 580ea66c3e5a`。设计稿 v0.5 正在并行修订，本文不改它。

已由 KUN 定下、本文作为前提：作者无 Bash；单独安装 CLI；专用 `CLAUDE_CONFIG_DIR`；作者成果以差异交付、KUN 人工应用；不设每日上限；不做 Seatbelt/进程级隔离，作为接受的剩余风险。

## 0. 结论

| # | 可行性 | 结论 |
| --- | --- | --- |
| C1 作者 `Work` 增加起点 | 可行，低风险 | 改为可选的 `candidate` 字段，携带起点 ID、只读根目录和 Runtime 预备好的私有副本路径 |
| C2 候选存储 | 可行，中等工作量 | `src/candidates.ts`；候选 ID 即清单 ID；`candidate_refs` 表与建单、回报同事务；启动时回收 |
| C3 Runtime 候选模式 | 可行，改动最大 | 模式在 `submit()` 时固定；候选模式下审阅前后核验候选而非工作区；`exportReady()` 新增；`workspace` 模式和 `verifyReady` 不变 |
| C4 `src/process.ts` | 可行，独立 | 新文件，逐行回调、严格 UTF-8、EOF 残字节计数。`codex.ts` 本轮不迁移 |
| C5 状态守卫 | 可行，需定边界 | 所有状态目录写入走同一个串行写入器，按可信输入登记预期；终检持同一把锁；暂停持久化到数据库 |

**建议的一处结构调整（D1）**：守卫的 `begin/end`、私有副本的准备、候选封存，都由 Runtime 执行，不由作者适配器调用。适配器只负责探测、启动客户端、解析事件流，把改动留在 Runtime 给的副本里。理由：

1. **单一写入者**（审阅 16）。状态目录的所有写入都出自 Runtime 的写入器，登记和终检才能用同一把锁，不存在“适配器写、Runtime 登记”的交错。
2. **派工绑定天然成立**（审阅 18）。副本目录由 Runtime 为本次 `assignmentId` 创建，候选由 Runtime 从这个目录封存，执行器自报的快照仍然不被采信，与现有 [`#bind`](../../src/runtime.ts#L269) 原则一致。不需要额外的“关联记录”去核对执行器交回的候选 ID。
3. **构造顺序**。`RuntimeOptions.executors` 在 `Runtime.start()` 之前就要构造好，v0.4 的 `ClaudeAuthorOptions.candidates/guard` 却要拿 Runtime 内部对象，只能靠延迟注入。改为 Runtime 调用后，这两个选项可以删除。

适配器为此需要承担一条新的契约：**`run()` 只能在它启动的全部客户端进程确认退出后才返回或抛出**。现有 [`execute`](../../src/codex.ts#L465) 已经在 `close` 后才结束，`src/process.ts` 沿用同一语义。Runtime 无法从外部证明这一点，列入 B07.1 验收用例。

以上方案下，现有 132 项测试在设计上不受影响：所有新增字段可选，`workspace` 模式路径不变，数据库表只增不改。

## 1. 可信步骤的归属（对照设计稿第 3 节）

| 步骤 | v0.4 | 建议 |
| --- | --- | --- |
| 3 守卫 `begin` | 适配器 | Runtime：`dispatch` 之前，此时还没有任何客户端进程 |
| 7 从起点候选复制副本，跳过受保护路径 | 适配器 | Runtime：`candidates.prepare(base, copy)` 之后才派工 |
| 10 改动与证据校验 | 适配器 | 适配器先做一遍给出精确原因；Runtime 在 `#bind` 中独立重做，作为最终判据 |
| 11 封存，受保护文件原样并入 | 适配器 | Runtime：`candidates.seal(copy, base)` |
| 12 守卫 `end` | 适配器 `finally` | Runtime：`dispatch` 结束后的 `finally`，守卫结果优先于回报 |
| 1、2、4–6、8、9 | 适配器 | 不变 |

适配器仍按设计稿第 9 节返回 `scope`、`link`、`config` 等原因；Runtime 重做的校验失败时，按现有规则转 `needs_human`，原因文字用同一词表。

## 2. C1 · 作者 `Work` 的起点

```ts
// src/core/executor.ts
export interface CandidateWork {
  readonly base: string      // Runtime 刚核验过的起点候选 ID（sha256:…）：首轮为基线候选，返工为上一份候选
  readonly baseRoot: string  // 该候选的只读目录，只供读取受保护路径以外的参考
  readonly copy: string      // Runtime 为本次派工准备的私有副本：base 内容去掉受保护路径；作者只在这里写
}

export type Work = { …不变… } & (
  | { readonly role: 'author', readonly feedback: readonly string[], readonly previous?: Artifact,
      readonly candidate?: CandidateWork }
  | { readonly role: 'reviewer', readonly artifact: Artifact }
)

export interface Executor {
  readonly capabilities: {
    readonly readOnly: boolean
    readonly images: boolean
    readonly output?: 'workspace' | 'candidate'   // 缺省 'workspace'
  }
  …
}
```

- `dispatch.ts`：`Dispatch` 增加可选 `candidate`；`requireCapabilities` 要求“作者为 `candidate` 输出 ⇔ 有 `candidate` 字段”，不一致即抛错。`dispatch.ts` 原属 B01，改动由集成者做并补 2 个用例。
- `work.workspace` 对候选模式作者仍是真实工作区，只供 deny 规则和提示词路径检查（设计稿第 6 节），作者不得写入。
- **风险**：`Work` 里出现三个绝对路径。它们只给可信的适配器代码，不能进模型输入；设计稿第 6 节的提示词检查已覆盖，B07.1 加一条“三个路径均不出现在提示词中”的用例。

## 3. C2 · 候选存储 `src/candidates.ts`

```ts
export class CandidateStore {
  constructor(stateDir: string, writer: StateWriter)                 // 写入全部经 C5 的写入器
  sealWorkspace(root: string, allow: readonly string[]): Promise<Manifest>   // submit：封存基线候选
  prepare(id: string, into: string, protect: (path: string) => boolean): Promise<void>
  seal(copy: string, base: Manifest, allow: readonly string[]): Promise<Manifest>
  root(id: string): string
  verify(id: string): Promise<Verification>
  collect(referenced: ReadonlySet<string>): Promise<readonly string[]>  // 仅启动时调用，返回删除项
}
```

- **候选 ID 等于清单 ID**，目录为 `candidates/<hex>/`，清单仍存 `manifests/<hex>.json`，[liveCodexReviewer 的加载器](../../src/reviewers.ts#L59)无需修改。清单 ID 含 `baseline`，所以“同内容共享”只在起点也相同时成立；基线候选的 `baseline` 为 `null`，同一工作区内容的多个任务共享一份基线候选。
- **封存顺序**：先在 Runtime 中按 `lstat` 遍历副本，拒绝链接、特殊文件、链接数大于 1 的普通文件、受保护路径、敏感路径和授权外路径 → 用 `O_NOFOLLOW` 把副本文件复制进 `candidates/.tmp-<随机>/` → 从起点候选按摘要复制受保护文件 → 在临时目录上 `createManifest({ root: tmp, allow, baseline: base })` → 文件 `0444`、目录 `0555` → 改名为 `candidates/<hex>/`。清单从引擎自己写出的临时目录计算，作者副本在复制后再变化也不影响结果。
- **已存在同名目录**：`verify` 通过则删除临时目录并复用；不通过则报错转人工，不覆盖。
- **`verify(id)`**：重封清单得到同一 ID、`verifyManifest(root, manifest)` 通过、目录内没有清单外的条目（`verifyManifest` 已报告 `unexpected`）。
- **引用表**（`store.ts`，只增表）：

```sql
CREATE TABLE IF NOT EXISTS candidate_refs (
  task_id TEXT NOT NULL REFERENCES tickets(id),
  candidate TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('baseline', 'submitted')),
  assignment_id TEXT,
  PRIMARY KEY (task_id, candidate, role)
) STRICT;
```

  `Store.create(ticket, { baseline })` 和 `Store.report(report, { candidate })` 各自在原事务内写入引用；`report` 同时核对 `report.result.artifact.snapshot === candidate`。审阅 15 要求的“基线引用与建单同事务”由此满足。
- **回收**：首版没有删除任务的功能，引用只增不减，“最后一条引用被移除”这条路径暂不存在。`Runtime.start()` 在 `recover()` 之后、返回之前调用 `collect`：删除 `.tmp-*` 和未被引用的候选目录；对应清单文件保留（体积小，且可能被 `workspace` 模式引用）。
- **风险**：每轮一份完整副本，大仓库磁盘占用线性增长。首版沿用 `LIMITS` 的文件数和字节上限，超限在 `submit()` 时拒绝；同内容硬链接去重留到以后。

## 4. C3 · Runtime 候选模式与交付

**模式固定**：`submit()` 时按作者执行器的 `capabilities.output` 决定，并以“存在基线引用”持久化。之后即使重新注册执行器，也不改变已有任务的模式。

**`submit()`（候选模式）**

1. 预检可审阅性（审阅 19，见 D3）：对作者和审阅者调用可选的 `executor.precheck?(manifest)`，返回原因即拒绝建单，提示缩小授权范围或人工交接。作者主运行 0 次。
2. `candidates.sealWorkspace(workspace, allow)` 得到基线候选，不写 `baselines/` 文件。
3. `store.create(ticket, { baseline })`。崩溃在 2、3 之间只留下无主候选，下次启动回收。

**`#run`（候选模式）**

| 阶段 | 起点 | 开工前核验 | 派工 | 之后 |
| --- | --- | --- | --- | --- |
| 作者 | `previous?.snapshot ?? 基线引用` | `candidates.verify(start)` | 建 `copy`、`prepare`；守卫 `begin`；`dispatch({ …, candidate })`；`finally` 守卫 `end`、删除 `copy` | `#bind` 候选分支 |
| 审阅 | `artifact.snapshot` | `candidates.verify` | `dispatch({ workspace: candidates.root(id) })` | 再次 `candidates.verify`，证据须在清单内 |

**`#bind` 候选分支**：`seal(copy, start)` → 断言 `manifest.baseline === start.id`（审阅 18）→ 无改动拒绝 → 证据须指向新增或修改的非空文件 → 回报的快照替换为新候选 ID → `store.report(report, { candidate })`。不同起点、或把另一次派工的副本当成本次成果，在结构上都无法发生：Runtime 只封存自己为本派工创建的 `copy`。

**`exportReady(taskId)`**（审阅 14、20）

```ts
export interface ReadyExport {
  readonly baseline: string
  readonly final: string
  readonly changes: readonly { readonly path: string, readonly change: 'added' | 'modified' | 'deleted', readonly binary: boolean }[]
  readonly patch: string                 // 文本文件的统一差异；二进制文件只列在 changes 中
  readonly workspace: {
    readonly matches: boolean            // 真实工作区与基线清单一致
    readonly drift: readonly string[]    // 偏离基线的路径
    readonly hazards: readonly string[]  // 差异目标或其父目录在工作区里是链接、敏感或特殊条目
  }
}
```

- 任务须为 `ready`；对基线和最终候选都 `verify`，任一失败即抛错。
- 直接比较两棵候选目录得到累计差异，不串联各轮 `deleted`。
- `hazards` 来自对真实工作区重新 `createManifest` 的 `rejected` 列表，与差异路径及其父目录求交。
- 结论文案固定为“已收录文件与基线一致，应用前请检查目标路径”；有 `drift` 或 `hazards` 时改为“需人工合并”并列出路径。不再使用“可直接应用”。
- 只读：返回数据，不写工作区也不写状态目录，由调用脚本写到 KUN 指定的位置。

**`verifyReady`**：`workspace` 模式不变。候选模式任务调用时抛错“use exportReady”（D4），避免它拿工作区去比对候选清单、永远报失败而误导。

## 5. C4 · `src/process.ts`

```ts
export interface StreamOptions {
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly input: string
  readonly timeoutMs: number
  readonly killGraceMs: number
  readonly signal?: AbortSignal
  readonly maxLineBytes: number
  readonly maxStdoutBytes: number
  readonly maxStderrBytes: number
  readonly onLine: (line: string) => void   // 抛错即终止进程组，错误保存在 stopped 中
}

export interface StreamRun {
  readonly code: number | null
  readonly aborted: boolean
  readonly timedOut: boolean
  readonly overflow: boolean
  readonly lingering: boolean
  readonly stopped?: unknown       // onLine 抛出的错误，或非法 UTF-8
  readonly trailing: number        // EOF 时未以 \n 结束的字节数，非 0 由调用方判为 output
  readonly stderr: string
}

export function stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamRun>
```

- 按字节缓冲，只在 `0x0A` 处切行，每行用 `new TextDecoder('utf-8', { fatal: true })` 解码；跨块拆开的行和多字节字符在字节层拼接后才解码。
- 进程组、SIGTERM 后 SIGKILL、退出后清理组内残留、管道被外部持有时标记 `lingering`，全部沿用 `codex.ts` 的现有语义；Promise 只在 `close` 后结束。
- **B06 影响**：`codex.ts` 本轮不迁移，保持已复审的版本。复制一份进程逻辑的重复是可接受的代价；迁移要求 B06 重新审阅，放到 B07.3 之后再议。
- **用例**：行跨块、多字节字符跨块、成功行后半行（`trailing > 0`）、尾部非法 UTF-8、单行超限、`onLine` 抛错后在宽限期内结束、忽略 SIGTERM 的子进程、孙进程持有管道、启动前已取消。

## 6. C5 · 状态守卫（审阅 10、16）

**写入器 `StateWriter`**（Runtime 内部）：状态目录下的全部文件操作，包括 `#save` 清单、`baselines/`、候选的建目录、写文件、改权限、改名、删除，都经过它，由一把异步互斥锁串行执行。守卫开启时，每个操作按**可信输入**登记预期效果：写文件登记写入字节的 SHA-256、大小和权限；改名整体搬移子树的预期；删除登记为“不存在”。预期不从磁盘事后采样。

**指纹**：遍历状态目录，排除 `bridge.db`、`-wal`、`-shm`、`-journal`。每项记录类型、权限、大小、inode、`mtimeNs`、`ctimeNs`，普通文件加 SHA-256。按 `(inode, size, mtimeNs, ctimeNs)` 在内存缓存摘要，元数据未变时不重算，候选增多后终检成本仍随“变化量”而非“总量”增长。`ctime` 不能由用户进程设回，所以“改了又改回”对已有文件也会留下痕迹，这比 v0.4 只比摘要更强。

**终检 `end`**：先拿写入器的锁，再扫描，期间没有可信写入能插进来；比较实际状态与“`begin` 指纹 ⊕ 登记的操作”。以下任一项记为无法解释：多出、缺少、摘要或元数据不符；登记后同一路径又被改（实际摘要≠登记摘要）；扫描或查询本身失败；引擎连接上 `PRAGMA data_version` 变化；`bridge.db` 的设备号或 inode 变化。

**取消和提交**：`cancel()` 只写数据库，走引擎自己的连接，不改 `data_version`，也不需要锁，撤销保持即时。`submit()` 每个文件操作各自短暂持锁，中间状态全部已登记，不需要整段串行。

**数据库接口**（`store.ts`）：

```ts
dataVersion(): number                                   // PRAGMA data_version，引擎连接
openGuard(assignmentId: string): void                   // 引擎自身提交，不影响 data_version
closeGuard(assignmentId: string): void
incident(assignmentId: string | null, kind: string, items: readonly string[]): void
paused(): { readonly id: number, readonly kind: string } | undefined
resume(id: number, note: string): void
```

新增 `guards`、`incidents` 两张表，只增不改。

**暂停**：有未解决事故时，`step()` 不领取派工，返回新增的 `{ status: 'paused', incident }`；`drain()` 遇到 `paused` 立即返回。暂停写在数据库里，重启后依然生效。`Runtime.start()` 发现未关闭的守卫行（守卫期间崩溃）时，记一条“守卫被重启中断”的事故并保持暂停。解除只能由 KUN 运行脚本调用 `Runtime.resume(id, note)`。

**剩余风险**（与已接受的“无 OS 隔离”一致）：不经 SQLite、直接改写 `bridge.db` 字节的进程不会改变 `data_version`，只有替换文件才被 inode 检查发现；守卫只能检测不能阻止；root 权限或改系统时钟不在范围内。V3 仍需在 KUN 的 Mac 上用正式状态目录核验。

**文档同步**：实现 C5 时，把 v0.2 第 3 条的最终裁决（无 Bash + 应用层限制 + 状态守卫，Seatbelt 不做）写入 `execution.md` 威胁模型和 `native-clients.md` 原第 3 条。

## 7. 对现有代码和测试的影响

| 文件 | 改动 | 现有用例 |
| --- | --- | --- |
| `src/core/executor.ts` | C1 可选字段、`output`、可选 `precheck` | 不受影响 |
| `src/dispatch.ts` | 透传 `candidate`，能力一致性检查 | 10 项不变，新增 2 项 |
| `src/store.ts` | 4 张新表、上述方法；`create`、`report` 增加可选参数 | 11 项不变 |
| `src/runtime.ts` | 写入器、守卫、候选分支、`exportReady`、`paused`、`resume`、启动回收 | 29 项不变；`Step` 联合多一个成员，调用方按 `status` 分支 |
| `src/candidates.ts`、`src/process.ts` | 新文件 | — |
| `src/codex*.ts`、`src/reviewers.ts` | 不改（D3 的 `precheck` 若采纳，由 B06 负责人在 `CodexReviewer` 上加一个方法） | 不受影响 |

B06 兼容性：候选模式下审阅派工的 `work.workspace` 是 `candidates/<hex>/`。`CodexReviewer` 只要求 scratch 与它互不包含，`liveCodexReviewer` 已要求 scratch 在状态目录之外，所以成立；`stage()` 以 `O_RDONLY | O_NOFOLLOW` 读 `0444` 文件不受影响；隔离自检的“外部不可读”目标会变成候选路径，含义不变。实现时加一条“`CodexReviewer` + 假 CLI 审阅候选目录”的回归用例确认。

## 8. 顺序

1. **C5 基础**：写入器、`store` 的守卫与事故表、暂停/恢复。`workspace` 模式行为不变，先合入，回归 132 项。
2. **C4**：与 1 并行，没有依赖。
3. **C2**：候选存储、引用表、启动回收，依赖 1 的写入器。
4. **C1 + C3**：类型、`dispatch`、Runtime 候选分支、`exportReady`、`precheck`。
5. **集成用例**：假候选作者 + 假审阅者经 Runtime 提交、返工、复审到 `ready` 并导出，真实工作区全程不变；守卫的 7 个场景（设计稿第 11 节）在 Runtime 层覆盖。

B07.1 适配器在 C1 类型和 C4 合入后即可用假客户端开工，不必等 3–5。

## 9. 需要 KUN 裁决

| # | 问题 | 建议 |
| --- | --- | --- |
| D1 | 守卫、副本准备、封存由 Runtime 执行，适配器只跑客户端 | 采纳。理由见第 0 节 |
| D2 | 差异格式 | 自带的纯 TS 行差异，二进制只列清单，不依赖 `git` |
| D3 | 授权范围含 `.codex/`、`.agents/` 时如何处理 | 建单时经 `precheck` 拒绝，提示缩小范围；不静默删除 |
| D4 | 候选模式下 `verifyReady` | 抛错并指向 `exportReady` |

## 10. 给设计稿 v0.5 的对应修改（由设计线程处理）

- 第 2 节表格：C1 改为 `candidate` 字段；C2、C5 的调用方改为 Runtime；C3 补 `precheck` 和 `verifyReady` 行为。
- 第 3 节：步骤 3、7、11、12 改为“Runtime 已完成/将完成”，步骤 10 标为适配器预检。
- 第 10 节：删除 `ClaudeAuthorOptions.candidates`、`guard`；增加“`run()` 在全部客户端进程退出后才结束”。
- 第 11 节：守卫、候选归属、交付三类用例移到集成者的 Runtime 测试，适配器测试保留其余。
