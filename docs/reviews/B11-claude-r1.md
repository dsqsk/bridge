# B11 项目账本与运行身份 · 设计第一版

2026-12-23 · 作者 Claude Code · **待独立审阅，尚无实现** · [任务](../plan.md#第一阶段--用户答复后能继续) · [架构基线](../architecture.md#3-六个领域对象) · [B10 契约](B10-claude-r6.md) · [现有存储](../../src/store.ts)

**结论。** 在现有 `bridge.db` 里新增 11 张表，与旧的任务和派工表共用一个文件，旧表一列不改。新增一个写入入口 `Ledger`，把“答复、失效传播、登记下一步”放进同一事务。运行编号由账本单独分配，不再由回报数推算。本任务不接真实执行器，也不改 `runtime.ts` 和 `review.ts`，那是 B12 的范围。

**完成后能看到什么。** 用户答复一次后，无论在提交前还是提交后崩溃，重开账本都只有两种结果：答复没生效，可以重交；或答复已生效，并且下一步已登记或写明在等什么。同一答复再送一次，得到原来的处理结果。

## 1 需要先确认的矛盾和缺口

以下是对照文档和代码发现的。每项都给出本设计的处理，审阅者可以推翻。

| 编号 | 现状 | 本设计的处理 |
| --- | --- | --- |
| G1 文件范围 | [计划](../plan.md#第一阶段--用户答复后能继续)只列 `src/store.ts` 和 `test/store.test.ts`。账本是另一套状态，全塞进去会让一个文件承担两套职责 | 申请新增 `src/ledger.ts`、`test/ledger.test.ts`。`store.ts` 只增加建库和迁移，`Store` 的方法和行为不变 |
| G2 目标取消 | 架构规定取消是终态，但 B10 的 `GoalState` 和事件里没有取消 | 取消状态存在账本的 `goals.status`，每次写入和领取都先查。不改 B10 |
| G3 可读文字 | B10 只存陈述摘要、问题编号和选项编号，没有问题正文。只存 `GoalState`，重启后说不清“上次问了什么、选了什么” | 登记目标和问题时必须附正文和选项说明，随事件保存，并计入去重摘要 |
| G4 重试编号 | 旧派工编号是“任务号/回报数+1”。没有回报的失败不增加回报数，恢复后仍得到旧编号，而入队遇到旧编号会忽略，所以永远派不出去 | 新运行有独立编号。旧 Ticket 怎样恢复由 B12 改，本任务只留关联字段 |
| G5 分支跨修订 | 架构要求父分支属于同一目标修订，B10 又要求修订后旧分支显式重新绑定 | 分支身份不变，每次绑定另记一行。只有在当前修订下有绑定的分支才能作父分支 |
| G6 额度单位 | `PolicyView.budget` 只有美元，目前使用的是看不到美元用量的订阅 | 账本按运行次数计数和预留，美元可空，未知不记为 0。`PolicyView` 是否增加次数单位，随 E01、C01 返工一起定，本任务不生成该视图 |
| G7 授权细节 | B10 的授权只有权限名和状态，架构的 `Mandate` 还包括路径、接收方、时限 | 授权正文随授权事件保存并可查。逐项执行这些限制属于 B12、B14、B15，本任务不声称已强制执行 |

## 2 三种做法

| 做法 | 好处 | 代价 |
| --- | --- | --- |
| A 全部写进 `Store` | 严格符合计划的文件范围 | 两套状态机混在一起，旧 Ticket 测试和新规则互相牵连 |
| **B 同库，新增 `Ledger`（采用）** | 一个事务能同时看到旧 Ticket 和新目标，旧代码路径不动 | 多一个文件，需要放宽计划范围 |
| C 另建一个账本文件 | 旧库完全不碰，不需要迁移 | 两个文件无法可靠地一起提交，违反“一项目一库”，B12 会重新遇到答复与派工脱节 |

也考虑过只存事件、状态全部重算。它会让每次领取都依赖重放，首版没有必要。事件仍完整保存，用测试证明重放后与当前状态一致。

## 3 改动范围

| 文件 | 改动 |
| --- | --- |
| `src/store.ts` | 导出共享的数据库封装（打开、PRAGMA、事务、迁移）和 `canonical`。`Store` 构造函数除路径外也接受这个封装。其余不变 |
| `src/ledger.ts` 新增 | `Ledger`：唯一写入新表的入口，也是唯一能产生 B10 `Verified` 标记的地方，标记函数不导出 |
| `test/store.test.ts` | 现有 11 项原样保留，追加迁移、备份、回退用例 |
| `test/ledger.test.ts` 新增 | 第 8 节的用例 |

**不改**：`src/core/*`、`src/runtime.ts`、`src/dispatch.ts`、执行器、讨论和网页。B12 会让运行时使用 `Ledger`，在此之前没有任何真实工作经过新表。

## 4 数据结构

```sql
CREATE TABLE project (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  id TEXT NOT NULL, workspace TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('active','cancelled')),
  statement TEXT NOT NULL,
  limits TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  event_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  kind TEXT NOT NULL,
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  outcome TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (goal_id, event_id)
) STRICT;
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  kind TEXT NOT NULL,
  goal_revision INTEGER NOT NULL,
  question_id TEXT, question_version INTEGER,
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  supersedes TEXT REFERENCES decisions(id)
) STRICT;
CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL,
  parents TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  status TEXT NOT NULL CHECK (status IN ('open','suspended','closed'))
) STRICT;
CREATE TABLE branch_bindings (
  branch_id TEXT NOT NULL REFERENCES branches(id),
  goal_revision INTEGER NOT NULL,
  question_version INTEGER NOT NULL,
  source_snapshot TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  PRIMARY KEY (branch_id, goal_revision, question_version)
) STRICT;
CREATE TABLE intents (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','claimed','done','stale','void')),
  purpose TEXT NOT NULL CHECK (purpose IN ('work','check','review','acceptance')),
  mode TEXT CHECK (mode IN ('exploration','co_design','adversarial_review','synthesis')),
  executor TEXT NOT NULL,
  writes INTEGER NOT NULL CHECK (writes IN (0,1)),
  body TEXT NOT NULL,
  context TEXT NOT NULL,
  retry_of INTEGER REFERENCES runs(id),
  ticket_id TEXT REFERENCES tickets(id),
  reason TEXT,
  UNIQUE (goal_id, dedupe_key)
) STRICT;
CREATE INDEX intents_open ON intents(status, seq);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL UNIQUE REFERENCES intents(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  executor TEXT NOT NULL,
  principal TEXT NOT NULL,
  model TEXT,
  writes INTEGER NOT NULL CHECK (writes IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('claimed','reported','failed','unknown','void')),
  owner TEXT NOT NULL,
  authority_version INTEGER NOT NULL,
  input_snapshot TEXT,
  assignment_id TEXT REFERENCES assignments(id),
  claimed_at INTEGER NOT NULL,
  ended_at INTEGER,
  report TEXT, usage TEXT, reason TEXT,
  CHECK (status NOT IN ('reported','failed') OR ended_at IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX runs_one_writer ON runs(writes) WHERE writes = 1 AND ended_at IS NULL;
CREATE UNIQUE INDEX runs_one_slot ON runs(executor) WHERE ended_at IS NULL AND status <> 'unknown';
CREATE TABLE evidence (
  ref TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL, question_version INTEGER NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  check_name TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('pass','fail')),
  snapshot_id TEXT, measurement TEXT NOT NULL,
  adapter TEXT NOT NULL,
  material TEXT NOT NULL,
  retracted_seq INTEGER REFERENCES events(seq),
  UNIQUE (run_id, check_name, question_id, question_version, result)
) STRICT;
CREATE TABLE contributions (
  goal_id TEXT NOT NULL REFERENCES goals(id),
  snapshot_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  run_id INTEGER REFERENCES runs(id),
  PRIMARY KEY (goal_id, snapshot_id, principal)
) STRICT;
CREATE TABLE quarantine (
  id INTEGER PRIMARY KEY,
  goal_id TEXT, event_id TEXT, run_id INTEGER,
  digest TEXT NOT NULL, body TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
```

**为什么是这些表。** 目标、问题、授权和规则的当前状态整体存为 B10 的 `GoalState`（`goals.body`），不再拆表，避免同一事实有两份。其余各表保存 B10 不管的内容。

| 表 | 用途与约束 |
| --- | --- |
| `project` | 只有一行，绑定工作区真实路径。用另一个工作区打开时拒绝 |
| `goals` | 当前状态、存储版本、取消状态、次数上限和固定的策略版本 |
| `events` | 只追加。每个被接受的输入一行，`outcome` 是当时返回的结果，重放直接返回它。目标内编号唯一，承担 B10 要求的原子去重 |
| `decisions` | 只追加。记录谁依据什么作了什么判断，包括用户答复、建分支、登记下一步、等待、重开、取消。改口用 `supersedes` 指向旧决定 |
| `branches`、`branch_bindings` | 分支来源，以及它在哪个目标修订、问题版本和基准快照上有效 |
| `intents` | 工作意图。`dedupe_key` 唯一，同一件事只登记一次。`mode` 为空表示直接执行 |
| `runs` | 实际运行。一个意图最多一次运行，编号永不复用 |
| `evidence` | 证据引用全库唯一，撤回后也不能再用。记录产生它的运行、快照、测量条件、原件位置和摘要 |
| `contributions` | 每个快照的贡献者。新快照继承来源快照的全部贡献者，用来排除共同作者自审 |
| `quarantine` | 内容冲突的重复提交、已失效运行的迟到回报。只供查看，不影响状态 |

**计数不单独存。** 运行次数、修改次数和重开次数都从 `runs`、`decisions` 数出来，重开按问题编号累计，不看版本、分支或模式。重放不会新增行，所以不会重复计数，换分支也不能清零。上限只能由用户事件修改。

**旧数据。** 旧任务和派工原样保留，不补建目标、分支或模式，也不自动派工。

## 5 写入规则

### 5.1 身份与摘要

调用方传入 `{ kind: 'user' | 'adapter' | 'engine', id }`，由账本生成主体字符串。只有 `kind: 'user'` 能得到 `user:<id>`，执行器或适配器的编号若以 `user:` 开头则拒绝。执行器回报里的身份、批准和“已验证”字段一律丢弃。摘要由账本对规范化内容计算，不接受外部传入。CLI 和网页怎样确认是本人操作，由 B13 落实。

### 5.2 接受一次输入

以下步骤在一个 `BEGIN IMMEDIATE` 事务里完成，任何一步抛错则全部回滚。

1. 按目标和输入编号查 `events`。摘要相同，返回原 `outcome`，不写任何内容。摘要不同，拒绝，并在回滚后另写一行 `quarantine`。
2. 目标已取消则拒绝。这一步在重放之后，所以取消前已接受的答复仍能查回原结果。
3. 调用 B10 的 `applyInput` 或 `applyEvent`。被拒绝则状态不变，返回原因。
4. 写入新状态、决定和证据。
5. **失效传播。** 用新状态对所有 `open` 和 `claimed` 的意图重跑 `startCheck`。返回 `stale_intent` 的，未领取的改为 `stale`，已领取的改为 `stale` 且其运行改为 `void`，运行编号放进返回值供调用方终止进程。只是 `blocked` 的保持原样。
6. **登记下一步。** 调用注入的同步纯函数 `next(view)`，得到零到多个意图建议。账本检查后写入。没有建议时，把当前缺口和阻塞项写成一条“等待”决定。
7. 写入事件和结果，提交，然后才通知调度方。

编号和第 3、5、6 步的结果先在内存算好，再按外键顺序落库：事件先于决定，决定先于分支和意图。

**保证。** 每个被接受的答复，结果里要么有可领取的意图，要么有明确的等待原因。E01、C01 以后就是 `next` 的实现，它们只能提建议。

双击若产生两个不同的输入编号，第二个会被 B10 以 `already_closed` 拒绝，返回值附上已有决定的编号，不产生第二份工作。

### 5.3 去重键

`dedupe_key` 由目标修订、根问题及版本、分支、用途、模式、参与者席位、当前有效证据集合的摘要、`retry_of` 组成。不含视图序号、时间和措辞，所以心跳、重复事件和改写都不能制造新工作。多人独立探索时每人一个席位，各有自己的意图。

### 5.4 取消与撤权

取消写入终态，未领取的意图和正在进行的运行全部改为 `void`。撤权走 `authority_changed`，由第 5 步使相关意图失效。两者都立即收回回报资格，但**不释放写入资格**，要等确认进程结束，见第 6 节。

## 6 领取、回报与恢复

### 6.1 领取

在一个事务里从最早的 `open` 意图开始检查，通过第一个就写入 `runs`。

1. 目标未取消，执行器空闲。需要写工作区时，当前没有其他写入者，旧派工表里正在执行的作者也算。
2. 没有相关的未知结果：
   - 有写入权限的运行结果未知时，全项目停止新的写入，并停止该目标的所有派工。
   - 只读运行结果未知时，停止同一问题及依赖它的问题，换分支也不能绕过。无关问题继续。
   - 旧派工表里有未核对的未知作者派工时，停止新的写入。
3. 意图关联了旧 Ticket 时，`needs_human` 和 `cancelled` 一律不派。
4. 对抗审阅者的实际主体必须能由登记表解析，且不在候选的贡献者中。无法解析，或候选没有贡献记录，都按无法证明独立处理，不派。
5. 对最新状态完整重跑 `startCheck`，分支绑定必填。不使用之前的检查结果。
6. 次数未超上限。普通工作不能动用为独立复审和最终验收预留的次数。失败和未知的运行也计入。

没通过的意图保持 `open`，查询时现算原因，不缓存“已就绪”标记，避免过期。数据库另有三道唯一约束兜底：一个意图一次运行，全项目一个写入者，一个执行器一个进行中的运行。

### 6.2 回报

先结束运行、登记新快照和贡献者，再把观察交给 B10，最后做失效传播。**顺序不能反。** 作者交出新候选会让验收问题升版，若先更新状态，作者自己的运行会被判为过期。

模型主张存在运行的回报里，不会变成证据。对已 `void` 的运行，回报只进 `quarantine`。观察被 B10 拒绝时，运行仍算已回报，并记下拒绝原因。

同一次运行的观察可以在问题升版后重新引用，例如只改了性能阈值，此时使用新引用、指向原运行。它不能用于同一版本两次，不能转给另一个问题，也不能在撤回后再用。快照或测量条件不同时由 B10 拒绝。

### 6.3 运行状态

| 状态 | 含义 | 是否占用写入资格 |
| --- | --- | --- |
| `claimed` | 正在运行 | 是 |
| `reported`、`failed` | 已确认结束 | 否 |
| `void` | 已收回回报资格 | 是，直到确认进程结束（写入 `ended_at`） |
| `unknown` | 重启后无法确认结果 | 是，直到人工核对 |

启动时 `recover()` 把遗留的 `claimed` 改为 `unknown`，不重派。`reconcile()` 记录核对依据，再把 `unknown` 改为 `failed`，或接受仍然有效的原回报。

**重试。** 需要一条明确的决定，并新建意图，`retry_of` 指向失败的运行。因此新运行必有新编号，原记录不变，重复投递同一意图也不会多跑一次。

### 6.4 重启后的说明

`brief(goalId)` 只读返回：目标正文、最近的有效决定及依据、未解决的问题和正文、证据出处、下一步或等待原因、待核对的运行。R02 用它检查“重启后能说清楚”。

## 7 迁移、备份与回退

用 `PRAGMA user_version` 标记格式，当前库为 0，新格式为 1。

1. 版本高于程序认识的，拒绝打开。
2. 版本为 0 且已有旧表时，先用 `VACUUM INTO` 在同目录生成带时间的备份，重新打开做完整性检查，核对各表行数并落盘。备份失败则不迁移。
3. 开始迁移事务后，用 `PRAGMA data_version` 确认备份之后没有别的连接写过，否则放弃并重做备份。
4. 建表与改版本号在同一事务。中断后仍是旧格式，可以重来。

**回退有两种。** 只加表不改旧表，所以旧程序能直接打开新库继续处理旧任务，它看不到目标。需要彻底还原时，停掉引擎，把 `bridge.db`、`-wal`、`-shm` 一起移走，再放回备份，新账本的内容会丢失。备份不自动删除。

## 8 测试

现有 11 项存储测试和全部运行时测试必须不改就通过。新增用例如下，均用临时目录和模拟数据。

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| L1 | 写完答复、登记下一步前注入失败 | 所有表与之前逐行相同，重交成功 |
| L2 | 提交后关闭重开，再送同一答复 | 返回原结果，决定和意图各一份，计数不变 |
| L3 | 同编号不同内容；不同编号重复点击 | 前者隔离，后者 `already_closed` 并指向原决定 |
| L4 | 两个进程同时答复、同时领取 | 各只有一个成功 |
| L5 | 答复后没有可做的工作 | 有等待决定，写明缺口 |
| L6 | 领取后重开，分只读和写入两种 | 都标为 `unknown` 且不重派。只读时同一问题停止，换分支不能绕过，无关问题继续。写入时该目标停止派工，全项目停止新的写入 |
| L7 | 已确认失败后获准重试，回报数未变 | 新编号，原行不变，重投同一意图不新增运行 |
| L8 | 答复与修订、改口、撤权、取消交错 | 按提交顺序裁决，过期答复不关闭新问题，取消后不恢复 |
| L9 | 撤权或取消时写入者仍在运行 | 立即失去回报资格，确认结束前别人不能写 |
| L10 | 领取前新登记全局阻塞 | 领取被拦下 |
| L11 | 作者提交新候选 | 本次运行正常结束，其他依赖旧候选的意图失效 |
| L12 | 共同作者、别名、无法解析的主体、继承来的贡献者去审阅 | 全部拒绝 |
| L13 | 只改阈值；冷启动改为暖启动 | 前者可重新引用原运行，后者要求新证据 |
| L14 | 撤回的证据换引用再交；同一运行转给另一问题 | 拒绝 |
| L15 | 换分支、换模式、重放事件 | 重开次数不清零、不重复计 |
| L16 | 普通工作用尽次数 | 停止，预留的复审仍可领取 |
| L17 | 目标修订后使用旧分支；跨修订的父分支 | 未重新绑定则拒绝 |
| L18 | 从头重放事件 | 与 `goals.body` 完全一致 |
| L19 | 执行器编号伪装成 `user:`，回报自带批准字段 | 拒绝或丢弃，不产生授权 |
| L20 | 用另一个工作区打开 | 拒绝 |
| M1 | 旧库迁移 | 旧任务和派工逐字段不变，新表为空，生成可打开的备份 |
| M2 | 迁移中断；备份失败；备份后又有写入 | 仍为旧格式，数据不变，可重试 |
| M3 | 迁移后用提交 `b7c3cf1` 的 `store.ts` 打开 | 旧任务能继续 |
| M4 | 版本号高于程序 | 拒绝打开，不写入 |

## 9 已做的验证

作者写了一个一次性原型，未放入仓库。它取用第 4 节的建表语句，配合当前的 `store.ts` 和 `goal.ts`，在临时目录运行，Node.js v22.24.0，SQLite 3.54.1，15 组检查全部通过。覆盖了：

- 备份含 WAL 内容，能发现备份后的写入；迁移中断可回滚；当前 `Store` 能在迁移后的库上继续工作。
- 答复与下一步之间注入失败后全部回滚，重交成功，重放返回原结果。
- 未知和已撤销的写入者继续占用写入资格；重试得到新编号，原失败行不变。
- 事件重放得到与存储一致的 `GoalState`；撤权使意图失效；作者交出新候选会使自己的意图过期（6.2 的顺序由此而来）。

**未验证**：`Ledger` 尚未编写，领取的六项检查、贡献者继承、次数预留、多进程竞争和 `next` 的接口都只是设计。原型没有在最低版本 v22.17 上运行。

## 10 交给后续任务

| 任务 | 需要处理 |
| --- | --- |
| B12 | 运行时改用 `Ledger`；旧 Ticket 恢复后的编号；两套表的恢复放进同一事务；R01 观察到两个状态目录可同时打开同一工作区，`project` 表只能防止一个库用错工作区，防不住两个库，需要按工作区真实路径加锁；读取历史清单时复核摘要 |
| B13 | 确认本人操作；每次显示问题时生成答复编号；讨论进度写入账本 |
| B14、B15 | 执行授权里的路径、接收方和时限；验证材料隔离 |
| E01、C01 | 实现 `next`；与 B10 一起确定次数单位和费用估计的来源 |

## 11 实施顺序与交接

批准后从 `dev` 拉 `feat/b11-project-ledger`，分两次提交，各自可独立审阅：

1. 数据库封装、迁移、备份，以及目标、事件、决定、意图的答复事务（L1–L3、L5、L8、L18–L20、M1–M4）。
2. 运行、领取、恢复、证据、分支和贡献者（其余用例）。

```text
任务编号 / 角色 / 本次基线：B11 / 设计作者 Claude Code / dev b7c3cf1，关键文件摘要见下
结论：待审
修改的文件：仅新增 docs/reviews/B11-claude-r1.md
验收证据：第 9 节原型 15 组通过；未运行 npm run check，本次没有改代码
未验证项与风险：第 9 节末；第 1 节 G1 需要放宽计划的文件范围
下一位接手者及所需动作：独立审阅者（建议 Codex）重点审 G1–G7、5.2、6.1、6.2
```

基线文件 SHA-256 前 12 位：`docs/architecture.md` `8e89a48173d8`，`docs/plan.md` `9bfb7e56e2b7`，`docs/reviews/B10-claude-r6.md` `51e042c33365`，`src/store.ts` `c00668f1a5c6`，`src/core/goal.ts` `79ce77fddfaa`。
