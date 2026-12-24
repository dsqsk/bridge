# B11 项目账本与运行身份 · 设计第二版

2026-12-24 · 作者 Claude Code · **待独立复审，尚无实现** · [任务](../plan.md#第一阶段--用户答复后能继续) · [架构基线](../architecture.md#3-六个领域对象) · [B10 契约](B10-claude-r6.md) · [现有存储](../../src/store.ts) · [第一轮审阅](B11.md) · [第一版](B11-claude-r1.md)

**结论。** 在现有 `bridge.db` 里新增 14 张表，与旧的任务和派工表共用一个文件。旧表的列和数据不变，只加触发器，让新旧两套派工互相等待。新增一个写入入口 `Ledger`，把“答复、失效传播、登记下一步”放进同一事务，执行器回报也走同一流程。运行编号由账本单独分配，不再由回报数推算。本任务不接真实执行器，也不改 `runtime.ts` 和 `review.ts`，那是 B12 的范围。

**完成后能看到什么。** 用户答复一次后，无论在提交前还是提交后崩溃，重开账本都只有两种结果：答复没生效，可以重交；或答复已生效，并且下一步已登记，或已写明在等什么。同一答复再送一次，得到原来的处理结果。

本文是完整设计，不需要对照第一版阅读。

## 对第一轮意见的答复

14 条均对照代码核实过。接受 11 条，部分接受 3 条，没有整条不接受的。“用例”指[第 8 节](#8-测试)的编号。

| 意见 | 答复 | 理由与改动 | 位置 | 用例 |
| --- | --- | --- | --- | --- |
| 01 可信输入 | 部分接受 | [威胁模型](../execution.md#威胁模型-v01)把引擎进程内的代码视为可信，因此不加进程内密码学鉴权。第一版确实没写清入口，现在规定登记表、两个入口、证据只能来自检查运行，以及检查必须齐全 | [5.1](#51-可信入口) | L19、L21、L22 |
| 02 领取后出现的阻塞 | 接受 | 影响该意图的撤权会改变 `since`，`startCheck` 本来就返回 `stale_intent`。漏洞在领取后才出现的 `blocked`，例如新登记的全局阻塞或暂停。现在回报时重新检查，未解除前结果只保存、不生效 | [6.2](#62-回报) | L8、L23、L24 |
| 03 回报事务 | 接受 | 第一版只写了顺序，没写同一事务和去重 | [6.2](#62-回报) | L25 |
| 04 `void` 重启后没有出路 | 接受 | 恢复时列出所有未结束的运行，`void` 也能核对。另发现第一版的唯一索引会让“取消”本身失败，一并修正 | [6.3](#63-运行状态与恢复) | L26、L27 |
| 05 去重键 | 接受 | 键改为描述工作本身，证据只取相关问题的 | [5.3](#53-去重键) | L28、L29 |
| 06 新旧派工互斥 | 接受 | 已在第一版表结构上复现。改由数据库触发器约束两个方向，旧程序同样受约束 | [6.4](#64-新旧派工互斥) | L30、L31 |
| 07 观察与引用 | 部分接受 | 拆成原始观察和引用两张表。保留“一个观察不转给另一个问题”，理由见 5.4 | [5.4](#54-观察与引用) | L14、L32 |
| 08 贡献者继承 | 接受 | 支持多个来源，并由引擎记录推导贡献者。来源不明则拒绝独立复审 | [5.5](#55-贡献者) | L12、L33 |
| 09 有意图不等于可领取 | 接受 | 保证改为“已登记意图，或已持久化等待决定”。具体等待原因现算 | [5.2](#52-接受一次输入)、[6.5](#65-等待原因与重启后的说明) | L5、L34 |
| 10 计数与预留 | 接受 | 给出上限结构、计数来源和领取时的判定式 | [5.6](#56-上限与计数) | L15、L16、L35 |
| 11 备份与回退 | 接受 | 规定在同一连接上比较，写明会丢什么和恢复步骤 | [第 7 节](#7-迁移备份与回退) | M2、M5 |
| 12 事件顺序与重放 | 接受 | 规定落库顺序和事件内容。隔离记录不再回滚后另写 | [5.2](#52-接受一次输入) | L3、L18 |
| 13 阈值情形 | 接受 | 分三种情形写清 | [5.4](#54-观察与引用) | L13 |
| 14 收缩范围 | 部分接受 | 策略、真实探针和授权执行本来就不在 B11。计划行点名要求的字段保留。去掉分支的暂挂状态和运行表里的旧派工编号 | [第 4 节](#4-数据结构) | 无 |

对 G1–G7 的条件意见已并入第 1 节。

## 1 需要先确认的矛盾和缺口

| 编号 | 现状 | 本设计的处理 |
| --- | --- | --- |
| G1 文件范围 | [计划](../plan.md#第一阶段--用户答复后能继续)只列 `src/store.ts` 和 `test/store.test.ts`。账本是另一套状态，全塞进去会让一个文件承担两套职责 | 申请新增 `src/ledger.ts`、`test/ledger.test.ts`。**需 KUN 同意扩大范围**。共享封装的差异、受影响用例和回退方案见第 3 节 |
| G2 目标取消 | 架构规定取消是终态，但 B10 的 `GoalState` 和事件里没有取消 | 取消状态存在 `goals.status`，由取消事件写入，重放时一并还原。不改 B10 |
| G3 可读文字 | B10 只存陈述摘要、问题编号和选项编号，没有问题正文 | 登记目标和问题时必须附正文和选项说明。正文随命令原文存进事件，并计入摘要，因此与问题版本绑定 |
| G4 重试编号 | 旧派工编号是“任务号/回报数+1”。没有回报的失败不增加回报数，恢复后仍得到旧编号，而入队遇到旧编号会忽略，所以永远派不出去 | 新运行有独立编号。旧 Ticket 怎样恢复由 B12 改。意图可以关联旧 Ticket，`needs_human` 和 `cancelled` 一律不派 |
| G5 分支跨修订 | 架构要求父分支属于同一目标修订，B10 又要求修订后旧分支显式重新绑定 | 分支身份不变，每次绑定另记一行，写明目标修订、问题版本和基准快照。父分支必须属于同一目标，并在当前修订下有绑定。允许多个父分支 |
| G6 额度单位 | `PolicyView.budget` 只有美元，目前使用的是看不到美元用量的订阅 | 账本按运行次数计数和预留。**次数上限不等于费用上限**。美元用量可空，未知不记为 0。`PolicyView` 是否增加次数单位，随 E01、C01 返工一起定，本任务不生成该视图 |
| G7 授权细节 | B10 的授权只有权限名和状态，架构的 `Mandate` 还包括路径、接收方、时限 | 授权正文随授权事件保存并可查。逐项执行这些限制属于 B12、B14、B15，本任务不声称已强制执行。撤权后的资格检查属于 B11，见 6.2 |

## 2 三种做法

| 做法 | 好处 | 代价 |
| --- | --- | --- |
| A 全部写进 `Store` | 严格符合计划的文件范围 | 两套状态机混在一起，旧 Ticket 测试和新规则互相牵连 |
| **B 同库，新增 `Ledger`（采用）** | 一个事务能同时看到旧 Ticket 和新目标。数据库能让新旧派工互斥 | 多一个文件，需要放宽计划范围 |
| C 另建一个账本文件 | 旧库完全不碰，不需要迁移 | 两个文件无法可靠地一起提交，违反“一项目一库”。触发器不能跨文件，新旧派工无法互斥 |

也考虑过只存事件、状态全部重算。它会让每次领取都依赖重放，首版没有必要。事件仍完整保存，用测试证明重放后与当前状态一致。

## 3 改动范围

| 文件 | 改动 |
| --- | --- |
| `src/store.ts` | 导出共享的数据库封装和 `canonical`。`Store` 构造函数除路径外也接受这个封装。方法和返回值不变 |
| `src/ledger.ts` 新增 | `Ledger`：唯一写入新表的入口，也是唯一能产生 B10 `Verified` 标记的地方，标记函数不导出 |
| `test/store.test.ts` | 现有 11 项原样保留，追加迁移、备份、回退用例 |
| `test/ledger.test.ts` 新增 | 第 8 节的用例 |

**不改**：`src/core/*`、`src/runtime.ts`、`src/dispatch.ts`、执行器、讨论和网页。B12 会让运行时使用 `Ledger`，在此之前没有任何真实工作经过新表。

**共享封装的最小差异**，只有签名：

```ts
export interface Database {
  readonly path: string
  readonly sql: DatabaseSync
  /** BEGIN IMMEDIATE；抛错则回滚；拒绝嵌套 */
  tx<T>(body: () => T): T
  close(): void
}
/** 打开、设置 PRAGMA、按第 7 节迁移 */
export function openDatabase(path: string, options?: { readonly busyTimeoutMs?: number }): Database
export function canonical(value: unknown): string
export class Store {
  constructor(source: string | Database, options?: StoreOptions) // 传入封装时，Store.close() 不关闭它
}
```

**受影响的用例**：`test/store.test.ts` 11 项和 `test/runtime.test.ts` 46 项都会经过 `openDatabase`，必须不改就通过。`Store(path)` 也会触发迁移，所以新程序第一次启动运行时就会备份并迁移旧库。

**回退方案**：代码上撤回这两次提交即可，旧 `Store` 不读版本号。数据库可以保留，旧程序仍受触发器约束；也可以按第 7 节还原备份。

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
  measurement TEXT NOT NULL,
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
  kind TEXT NOT NULL CHECK (kind IN ('create','answer','goal','authority','rules','question','measurement','limits',
    'branch','bind','intent','wait','retry','reopen','revision','review','reconcile','retract','discard','cancel')),
  goal_revision INTEGER NOT NULL,
  question_id TEXT, question_version INTEGER,
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  supersedes TEXT REFERENCES decisions(id)
) STRICT;
CREATE INDEX decisions_count ON decisions(goal_id, kind, question_id);
CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL,
  parents TEXT NOT NULL,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  status TEXT NOT NULL CHECK (status IN ('open','closed'))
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
  definition TEXT NOT NULL,
  context TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  retry_of INTEGER REFERENCES runs(id),
  ticket_id TEXT REFERENCES tickets(id),
  reason TEXT,
  CHECK (purpose <> 'review' OR mode IS 'adversarial_review'),
  CHECK (writes = 0 OR (purpose = 'work' AND mode IS NOT 'adversarial_review'))
) STRICT;
CREATE INDEX intents_open ON intents(status, seq);
CREATE UNIQUE INDEX intents_once ON intents(goal_id, dedupe_key) WHERE status IN ('open','claimed','done');
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL UNIQUE REFERENCES intents(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  executor TEXT NOT NULL,
  principal TEXT NOT NULL,
  model TEXT,
  writes INTEGER NOT NULL CHECK (writes IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('claimed','reported','failed','unknown','void')),
  applied TEXT CHECK (applied IN ('none','applied','pending','discarded','rejected')),
  owner TEXT NOT NULL,
  authority_version INTEGER NOT NULL,
  input_snapshot TEXT,
  claimed_at INTEGER NOT NULL,
  lost_at INTEGER,
  ended_at INTEGER,
  report TEXT, usage TEXT, reason TEXT,
  CHECK (CASE status WHEN 'claimed' THEN ended_at IS NULL AND lost_at IS NULL
                     WHEN 'unknown' THEN ended_at IS NULL AND lost_at IS NOT NULL
                     WHEN 'void' THEN 1 ELSE ended_at IS NOT NULL END),
  CHECK ((status = 'reported') = (applied IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX runs_one_writer ON runs(writes) WHERE writes = 1 AND ended_at IS NULL;
CREATE UNIQUE INDEX runs_one_slot ON runs(executor) WHERE ended_at IS NULL AND lost_at IS NULL;
CREATE INDEX runs_goal ON runs(goal_id, applied);
CREATE TABLE snapshots (
  goal_id TEXT NOT NULL REFERENCES goals(id),
  id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('baseline','run','external')),
  lineage_complete INTEGER NOT NULL CHECK (lineage_complete IN (0,1)),
  PRIMARY KEY (goal_id, id)
) STRICT;
CREATE TABLE snapshot_sources (
  goal_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, source_id TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  PRIMARY KEY (goal_id, snapshot_id, source_id, run_id),
  FOREIGN KEY (goal_id, snapshot_id) REFERENCES snapshots(goal_id, id),
  FOREIGN KEY (goal_id, source_id) REFERENCES snapshots(goal_id, id)
) STRICT;
CREATE TABLE contributions (
  goal_id TEXT NOT NULL, snapshot_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  PRIMARY KEY (goal_id, snapshot_id, principal),
  FOREIGN KEY (goal_id, snapshot_id) REFERENCES snapshots(goal_id, id)
) STRICT;
CREATE TABLE observations (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  ordinal INTEGER NOT NULL,
  check_name TEXT NOT NULL,
  spec TEXT NOT NULL,
  snapshot_id TEXT,
  measurement TEXT NOT NULL, measurement_digest TEXT NOT NULL,
  material TEXT NOT NULL, material_digest TEXT NOT NULL,
  visibility TEXT NOT NULL,
  retracted_seq INTEGER REFERENCES events(seq),
  UNIQUE (run_id, ordinal),
  UNIQUE (id, question_id)
) STRICT;
CREATE TABLE citations (
  ref TEXT PRIMARY KEY,
  observation_id TEXT NOT NULL,
  question_id TEXT NOT NULL, question_version INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('pass','fail')),
  adapter TEXT NOT NULL,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  UNIQUE (observation_id, question_version),
  FOREIGN KEY (observation_id, question_id) REFERENCES observations(id, question_id)
) STRICT;
CREATE TABLE quarantine (
  id INTEGER PRIMARY KEY,
  goal_id TEXT NOT NULL, event_id TEXT NOT NULL,
  digest TEXT NOT NULL, body TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE (goal_id, event_id, digest)
) STRICT;

-- 只追加的记录
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER citations_no_update BEFORE UPDATE ON citations BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER citations_no_delete BEFORE DELETE ON citations BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER contributions_no_update BEFORE UPDATE ON contributions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER contributions_no_delete BEFORE DELETE ON contributions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER observations_no_delete BEFORE DELETE ON observations BEGIN SELECT RAISE(ABORT, 'append only'); END;
-- 观察只能改一处：撤回标记，且只能从空改为非空
CREATE TRIGGER observations_fixed BEFORE UPDATE ON observations
WHEN OLD.retracted_seq IS NOT NULL OR NEW.retracted_seq IS NULL
  OR (NEW.id, NEW.goal_id, NEW.question_id, NEW.run_id, NEW.ordinal, NEW.check_name, NEW.spec, NEW.snapshot_id,
      NEW.measurement, NEW.measurement_digest, NEW.material, NEW.material_digest, NEW.visibility)
  IS NOT (OLD.id, OLD.goal_id, OLD.question_id, OLD.run_id, OLD.ordinal, OLD.check_name, OLD.spec, OLD.snapshot_id,
      OLD.measurement, OLD.measurement_digest, OLD.material, OLD.material_digest, OLD.visibility)
BEGIN SELECT RAISE(ABORT, 'observation is immutable'); END;
CREATE TRIGGER citations_live BEFORE INSERT ON citations
WHEN (SELECT retracted_seq FROM observations WHERE id = NEW.observation_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'observation retracted'); END;
-- 运行的身份不可改，收回的资格不可恢复，已确认的结束不可撤销
CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER runs_fixed BEFORE UPDATE ON runs
WHEN (NEW.id, NEW.intent_id, NEW.goal_id, NEW.executor, NEW.principal, NEW.writes, NEW.claimed_at)
    IS NOT (OLD.id, OLD.intent_id, OLD.goal_id, OLD.executor, OLD.principal, OLD.writes, OLD.claimed_at)
  OR (OLD.status = 'void' AND NEW.status <> 'void')
  OR (OLD.ended_at IS NOT NULL AND (NEW.ended_at IS NOT OLD.ended_at OR NEW.status <> OLD.status))
BEGIN SELECT RAISE(ABORT, 'run is immutable'); END;
-- 新旧派工互斥，两个方向都由数据库检查，旧版 Store 代码同样受约束
CREATE TRIGGER assignments_wait BEFORE UPDATE OF status ON assignments
WHEN OLD.status = 'queued' AND NEW.status = 'claimed' AND EXISTS (
  SELECT 1 FROM runs WHERE ended_at IS NULL AND (writes = 1 OR (executor = NEW.executor AND lost_at IS NULL)))
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER runs_wait BEFORE INSERT ON runs BEGIN
  SELECT RAISE(ABORT, 'legacy assignment active') WHERE EXISTS (
    SELECT 1 FROM assignments WHERE status = 'claimed' AND (NEW.writes = 1 OR executor = NEW.executor));
  SELECT RAISE(ABORT, 'legacy writer unresolved') WHERE NEW.writes = 1 AND EXISTS (
    SELECT 1 FROM assignments a JOIN tickets t ON t.id = a.task_id
    WHERE a.status = 'unknown' AND a.executor IS NOT json_extract(t.body, '$.task.reviewer'));
END;
```

**为什么是这些表。** 目标、问题、授权和规则的当前状态整体存为 B10 的 `GoalState`（`goals.body`），不再拆表，避免同一事实有两份。其余各表保存 B10 不管的内容。

| 表 | 用途与约束 |
| --- | --- |
| `project` | 只有一行，绑定工作区真实路径。用另一个工作区打开时拒绝 |
| `goals` | 当前状态、存储版本、取消状态、当前测量条件、次数上限和固定的策略版本 |
| `events` | 只追加。每个被接受的输入一行，`outcome` 是当时返回的结果，重投直接返回它。目标内编号唯一，承担 B10 要求的原子去重 |
| `decisions` | 只追加。记录谁依据什么作了什么判断。改口用 `supersedes` 指向旧决定 |
| `branches`、`branch_bindings` | 分支来源，以及它在哪个目标修订、问题版本和基准快照上有效 |
| `intents` | 工作意图。`definition` 写明要跑的检查或操作、目标候选和测量条件。`context` 是引擎装配的材料清单。`mode` 为空表示直接执行 |
| `runs` | 实际运行。一个意图最多一次运行，编号永不复用。`applied` 说明回报是否已进入目标状态 |
| `snapshots`、`snapshot_sources`、`contributions` | 快照的全部来源和全部贡献者，用来排除共同作者自审 |
| `observations` | 不可变的原始观察。只有撤回标记可以改，且只能改一次 |
| `citations` | 观察对某个问题版本的一次引用，含判定结果。`ref` 就是 B10 的证据引用 |
| `quarantine` | 内容冲突的重复提交。只供查看，不影响状态 |

**旧数据。** 旧任务和派工原样保留，不补建目标、分支或模式，也不自动派工。

## 5 写入规则

### 5.1 可信入口

打开 `Ledger` 时，由引擎的可信配置传入一份**登记表**：

| 登记项 | 内容 |
| --- | --- |
| 用户 | 允许发命令的用户编号 |
| 执行器 | 编号对应的实际主体。别名解析到同一主体 |
| 适配器 | 哪些执行器是检查适配器，各自能执行哪些检查 |

登记表里的主体或执行器编号以 `user:` 开头时，拒绝打开。账本只有两个写入入口：

| 入口 | 身份从哪里来 | 能做什么 |
| --- | --- | --- |
| 用户命令 `command(userId, …)` | 登记表里的用户，由账本生成 `user:<id>` | 答复、修订、授权、登记问题、改上限、取消、核对运行 |
| 执行器回报 `report(runId, …)`、`fail(runId, …)`，适配器另有 `retract(runId, …)`、`recite(runId, …)` | 从 `runs` 行取执行器和主体。载荷里的身份、批准和“已验证”字段一律丢弃 | 结束这次运行，交回快照、观察或文字；适配器可撤回自己的观察，或按新阈值重判 |

**证据只能来自检查。** 必须同时满足：意图的 `purpose` 是 `check` 或 `acceptance`，执行器是登记的适配器，检查名在它的登记范围内。其他运行即使自称测过，也只作为文字存档。

**检查必须齐全。** 登记意图时写明要跑的检查。事实和假设必须包含该问题的全部 `expectedChecks`，因为 B10 要求一次交齐。回报缺任何一项或多出一项，整批都不作证据，观察照存。同批里相反的结果全部送交 B10，不能只挑通过的。

**单调字段由账本填写。** `goalId`、摘要、`observation`、问题版本和修订号都不接受外部传入。摘要覆盖目标、命令种类、主体和全部内容，所以同一编号换目标、换人或换内容都会被识别。用户命令的编号统一加 `cmd:` 前缀，不能抢占运行的 `run:<id>`。

CLI 和网页怎样确认是本人操作，由 B13 落实。B11 只保证未登记的用户编号被拒绝。

### 5.2 接受一次输入

以下步骤在一个 `BEGIN IMMEDIATE` 事务里完成，任何一步抛错则全部回滚。

1. 按目标和事件编号查 `events`。内容相同，返回原 `outcome`，不写任何内容。内容不同，在本事务里写一行 `quarantine` 并提交。此时还没有其他写入，所以不会出现“拒绝了却没留记录”。
2. 目标已取消则拒绝用户命令。这一步在去重之后，所以取消前已接受的答复仍能查回原结果。结束运行和核对运行不受此限，否则写入资格永远收不回来。
3. 调用 B10 的 `applyInput` 或 `applyEvent`。被拒绝则状态不变，返回原因。
4. **失效传播。** 用新状态对所有 `open` 和 `claimed` 的意图重跑 `startCheck`。返回 `stale_intent` 的改为 `stale`，已领取的还要把运行改为 `void`，编号放进返回值供调用方终止进程。只是 `blocked` 的保持原样。
5. **补送待定结果。** 对 `applied='pending'` 的运行重跑 `startCheck`，见 6.2。补送会改变状态，所以第 4、5 步重复到没有变化为止。每个待定结果只处理一次，循环必然结束。
6. **登记下一步。** 调用注入的同步纯函数 `next(view)`，得到零到多个意图建议。账本逐条检查后登记。本次没有新登记任何意图时，写一条 `wait` 决定，列出缺口、已有意图和被拒绝的建议及原因。
7. 落库并提交，然后才通知调度方。

第 1–6 步先读库并在内存里算好，第 7 步才写入。**落库顺序**为 `goals`、`events`、`decisions`，再到其余各表，满足所有外键。创建目标也按这个顺序，不需要特例。

**事件内容。** `events.body` 保存命令原文、实际送入 B10 的完整输入列表 `applied`（含第 5 步补送的），以及本次决定和意图登记的编号与摘要。重放就是从创建事件执行 `createGoal`，再依次重放 `applied`。比较范围包括 `goals.body`、取消状态、陈述、测量条件、上限、决定和意图登记。B10 拒绝的输入不进 `applied`。

**保证。** 每个被接受的答复，结果里要么有已登记的意图，要么有已持久化的等待决定。这不等于马上能领取，具体在等什么见 6.5。E01、C01 以后就是 `next` 的实现，它们只能提建议。

双击若产生两个不同的编号，第二个会被 B10 以 `already_closed` 拒绝，返回值附上已有决定的编号，不产生第二份工作。

### 5.3 去重键

`dedupe_key` 描述“这份工作是什么”，不含时间、措辞、视图序号和执行器编号。

| 工作 | 键的组成 |
| --- | --- |
| 检查（`check`、`acceptance`） | 根问题及版本、检查清单、目标候选、测量条件、策略版本、`retry_of` |
| 其他 | 目标修订、根问题及版本、所依赖的问题、分支、用途、模式、席位、操作说明、目标候选、材料清单、策略版本、相关证据、`retry_of` |

- **相关证据**只取根问题、所依赖问题及其传递依赖上的，无关证据变化不会产生新工作。
- **检查的键不含证据、分支和席位。** 同一检查、同一问题版本、同一候选只做一次，换分支也不能重做。两份清单部分重叠时，后一份被拒绝并指向已有意图，只能登记尚未覆盖的检查。
- **重做必须有依据。** 只有三种运行可以重试：已失败、观察被 B10 拒绝或不齐全、观察已撤回。重试写一条 `retry` 决定，`retry_of` 指向原运行，每个原运行只能重试一次。`reopen` 会使问题升版，键随之改变。
- **多人独立探索**时每人一个席位，各有自己的意图。

唯一约束只覆盖 `open`、`claimed`、`done`。`stale` 和 `void` 不占键，否则撤权后重新授予时，问题版本没变，同一工作会永远登记不上。

### 5.4 观察与引用

**观察**是一次测量的原始记录：运行、序号、检查名和规格、快照、测量条件、原始数据的位置和摘要、可见范围。它不含通过与否。**引用**说明这条观察对某个问题版本意味着什么：判定结果、适配器和问题版本。

- 同一运行可以有多条同名观察，用序号区分，因此同批的通过与失败、不同测量条件都能保存。
- 同一观察对同一问题版本只能引用一次。
- 撤回以一次运行为单位，标记它的全部观察。之后任何新引用都被数据库拒绝，换 `ref` 也不行。已有引用按 B10 的 `evidence_retracted` 移除。
- **观察不转给另一个问题**，由外键保证。这延续 [B10 的 I05](B10.md#实现第一轮)。架构允许分支共享观察，两者不冲突：B10 的证据属于问题，不属于分支。分支在意图的材料清单里引用观察编号即可，不增加证据权重。

**阈值或条件变化时：**

| 情形 | 处理 |
| --- | --- |
| 目标没有修订，再次提交同一观察 | 不新建引用，返回已有引用。观察已撤回则拒绝 |
| 目标修订改了阈值，问题升版，候选和测量条件不变 | 由原适配器按新阈值重判，对原观察新建引用。仍只有一次测量，不算两份独立证据 |
| 测量条件变化，例如冷启动改为暖启动 | B10 以 `snapshot_mismatch` 拒绝旧观察，需要新运行 |

任何目标修订都会让全部验收问题升版。阈值没变的那些，同样由适配器按第二种情形重新提交，不必重跑。

### 5.5 贡献者

新快照的贡献者全部由引擎记录推导，不接受自报：

1. 所有来源快照的贡献者。来源包括本次运行的基准快照和材料清单里的快照，可以有多个。
2. 本次运行的实际主体。
3. 材料清单里共创或归纳回报的主体，并沿这些回报自己的材料继续追溯。归纳报告也算，因为它的建议被写进候选后，归纳者再来审就是审自己。

审阅意见和探索结论不计入，否则审阅者提过意见就不能复审修改稿，与现有 Ticket 流程不符。

`lineage_complete` 说明来源是否查得清。任一来源为 0，新快照也为 0，独立复审会被拒绝。范围只限本目标内的贡献，目标开始前的基线作者不追溯。

安排共创前，账本提供只读查询：假设某些执行器参与这版，还剩哪些独立审阅人选。选谁由 C01 决定。

### 5.6 上限与计数

```ts
interface Limits {
  readonly runs: number                                            // 目标的运行总次数
  readonly reserve: { readonly review: number, readonly acceptance: number } // 预留给独立复审和最终验收
  readonly reopen: number      // 每个问题
  readonly revisions: number   // 每个问题
  readonly branches: number    // 目标的分支总数
}
```

- **运行次数**从 `runs` 数出，按意图的 `purpose` 分类。领取一次即占用一次，失败、未知、取消都算。
- **领取条件**：领取后的剩余次数，不得少于其他用途尚未用掉的预留之和。即 `runs − 已用 − 1 ≥ Σ max(0, reserve[p] − 已用[p])`，`p` 取本次用途以外的预留类别。检查与插入在同一写事务里，两个连接不会同时拿到最后一次。
- **`acceptance` 用途**只能用于验收问题，且必须已有候选。平时的检查用 `check`，走普通额度。
- **修改次数**由账本判定，不靠建议自报。登记写入意图时，若同一问题此前已有写入运行回报过，就记一条 `revision` 决定。重试失败的运行不算。
- **重开次数**记为 `reopen` 决定，包括用户重开和策略建议重新投入旧路径。

修改和重开都按问题编号累计，不看版本、分支或模式。计数从表里数出，重投事件不新增行，所以不会重复计。上限只能由用户事件修改。

### 5.7 取消与撤权

取消写入终态，未领取的意图和未结束的运行全部改为 `void`，待定结果改为 `discarded`。撤权走 `authority_changed`，由失效传播使相关意图失效。两者都立即收回回报资格，但**不释放写入资格**，要等确认进程结束。

## 6 领取、回报与恢复

### 6.1 领取

在一个事务里从最早的 `open` 意图开始检查，通过第一个就写入 `runs`。

1. 目标未取消，关联的旧 Ticket 没有暂停或取消。
2. 执行器已登记，且编号没有换过主体。同一编号先后指向不同的人时，无法判断历史贡献，不派。
3. 执行器空闲，旧派工表里的占用也算。需要写工作区时，没有其他写入者，见 6.4。
4. 没有相关的未核对运行，即结果未知，或已 `void` 但未确认结束：
   - 它有写入权限时，全项目停止新的写入，并停止该目标的所有派工。
   - 它是只读时，停止同一问题及依赖它的问题，换分支也不能绕过。无关问题继续。
5. 需要写工作区时，该目标没有待定的写入结果。
6. 分支在当前目标修订和问题版本下有绑定。对最新状态完整重跑 `startCheck`，不使用之前的检查结果。
7. 对抗审阅者的实际主体不在候选的贡献者中，且候选的 `lineage_complete` 为 1。
8. 次数满足 5.6 的领取条件。

没通过的意图保持 `open`。数据库另有约束兜底：一个意图一次运行，全项目一个写入者，一个执行器一个进行中的运行，以及新旧派工互斥。

### 6.2 回报

**每次运行只有一个结束事件**，编号为 `run:<id>`，可以是回报、失败或人工核对。结束运行、保存快照与贡献者、送入 B10、失效传播、登记下一步和结果都在 5.2 的同一事务里。提交前，其他连接看到的写入资格仍被占用。同内容重投返回原结果，不同内容进 `quarantine`。

`report` 和 `fail` 的前提是适配器已确认进程结束。超时但不能确认时，改用 `lost(runId)` 标为 `unknown`。

处理顺序：

1. 运行已 `void`：回报原文存进事件，只写 `ended_at`，不保存快照和观察，不改变目标状态。
2. 保存快照、贡献者和观察，结束本次运行。
3. 用最新状态重跑 `startCheck`，按结果决定这次回报是否生效。

| 检查结果 | `runs.applied` | 去向 |
| --- | --- | --- |
| 通过 | `applied`，没有内容要送则为 `none` | 送入 B10 |
| 通过，但 B10 拒绝或检查不齐全 | `rejected`，记原因 | 快照和观察照存，不进入目标状态 |
| `blocked` | `pending` | 快照和观察照存，不送 B10。以后每个事件的第 5 步都会再查一次，解除后自动补送 |
| `stale_intent` | `discarded` | 只存档，意图改为 `stale`，同一工作可以重新登记 |

**先结束运行，再送 B10，顺序不能反。** 作者交出新候选会让验收问题升版，若先更新状态，作者自己的运行会被判为过期。

**待定期间**，该目标不再领取新的写入工作，避免旧候选补送时盖住新候选。用户可以用 `discard` 命令放弃待定结果，去向与上表 `discarded` 相同。有一种情形只能这样解开：新登记的全局阻塞问题需要在新候选上检查，而新候选正因它待定。

作者的 `snapshot_observed` 只在意图声明产出最终候选时才送入 B10。分支快照只存账本。审阅回报存为 `review` 决定，不会让验收通过，是否满足交付由 B14 判定。

### 6.3 运行状态与恢复

| 状态 | 含义 | 是否占用写入资格 | 是否占用执行器 |
| --- | --- | --- | --- |
| `claimed` | 正在运行 | 是 | 是 |
| `reported`、`failed` | 已确认结束 | 否 | 否 |
| `void` | 已收回回报资格 | 是，直到写入 `ended_at` | 是，直到结束或失联 |
| `unknown` | 失联，结果未知 | 是，直到人工核对 | 否 |

`lost_at` 表示引擎已无法观察该进程，与“是否有回报资格”是两件事，所以单独成列。第一版用 `status <> 'unknown'` 判断执行器占用。那样，执行器失联后又领了别的工作时，取消目标会把两次运行都改为 `void`，违反唯一索引，取消本身失败。

启动时，在首次领取前调用 `recover()`：

- `claimed` 改为 `unknown`，`void` 保持不变，两者都写 `lost_at`，都不重派。
- 返回**所有** `ended_at` 为空的运行，包括以前遗留的。

`reconcile(userId, runId, 依据)` 处理 `unknown` 和 `void`，每次留下决定和依据：

- `unknown`：确认进程结束后改为 `failed`。若附上找回的原回报，按 6.2 的规则判断是否生效。
- `void`：只写 `ended_at`。附带的回报只存档，不恢复资格。

失联的运行不接受直接 `report`，必须经过核对。

**重试。** 需要一条明确的 `retry` 决定，并新建意图。因此新运行必有新编号，原记录不变，重复投递同一意图也不会多跑一次。

### 6.4 新旧派工互斥

旧 `Store.claim()` 只看 `assignments`，不知道 `runs`。迁移后旧程序仍能打开这个库，所以约束必须放在数据库里。

| 方向 | 触发器的行为 |
| --- | --- |
| 旧派工从 `queued` 变为 `claimed` | 有未结束的新写入，或同一执行器有进行中的新运行时，忽略这次更新。旧 `claim()` 返回 `undefined`，与“暂时没有可领的”相同，不抛错 |
| 新写入 | 旧表有任何 `claimed`，或有未核对的作者 `unknown` 时，拒绝插入 |
| 新的只读运行 | 同一执行器在旧表里有 `claimed` 时，拒绝插入 |

**为什么新写入也要等旧审阅。** 旧审阅直接读工作区。[运行时](../../src/runtime.ts)在审阅前后都会核对快照，期间工作区被改，旧任务会转为 `needs_human`。同时放行不会误判通过，但会让正常的旧任务停下。

判断旧 `unknown` 是否为作者时，只有执行器等于任务登记的审阅者才算只读，其余都按作者处理。

**代价。**

- 有新写入时，整个旧队列都要等它结束。旧程序不会被唤醒，需要再次推进。
- 旧程序不认识新表。降级使用时，若有未核对的新写入，旧队列会一直等，必须先用新程序核对。
- 旧作者的 `unknown` 会一直挡住新写入，直到人工核对后调用现有的 `Store.fail()`。目前运行时没有暴露这个操作，由 B12 接入。
- **没有覆盖的情形**：旧作者被取消后变为 `void`，旧表没有“进程是否结束”的记录，新写入看不出它可能还在跑。B12 统一两套派工前，不得让真实执行器同时使用两套入口。

### 6.5 等待原因与重启后的说明

`brief(goalId)` 只读返回：目标正文、最近的有效决定及依据、未解决的问题和正文、证据出处、待定结果、待核对的运行，以及每个 `open` 意图的等待原因。R02 用它检查“重启后能说清楚”。

等待原因每次现算，与领取用同一段代码，不缓存“已就绪”标记。

| 原因 | 恢复条件 |
| --- | --- |
| `ready` | 没有等待，可以领取 |
| `ticket_paused` | 关联的旧 Ticket 恢复 |
| `executor_unregistered`、`identity_changed` | 修正登记表 |
| `executor_busy`、`writer_busy` | 当前运行结束 |
| `legacy_active`、`legacy_unknown` | 旧派工结束；人工核对旧派工 |
| `unresolved_run` | 核对指定的运行 |
| `pending_result` | 阻塞解除后自动补送，或用户放弃 |
| `unbound_branch` | 分支重新绑定 |
| `blocked` | 列出的阻塞问题得到解决 |
| `not_independent`、`lineage_unknown` | 换审阅者；换来源清楚的候选 |
| `reserved`、`limit_reached` | 用户提高上限 |

## 7 迁移、备份与回退

用 `PRAGMA user_version` 标记格式，当前库为 0，新格式为 1。版本高于程序认识的，拒绝打开。版本为 0 且已有旧表时，**以下步骤全部在执行迁移的同一连接上**：

1. 读 `PRAGMA data_version`，记下数值。这个值只能在同一连接内前后比较，不同连接的数值没有可比性。
2. 用 `VACUUM INTO` 在同目录生成带时间的备份并落盘。它包含 WAL 里已提交的内容。
3. `BEGIN IMMEDIATE`，取得写锁。
4. 再查一次格式版本，若另一个进程已迁移完则回滚退出。再读 `data_version`，与第 1 步不同，说明期间有别的连接提交过。回滚，删除这份过时备份，从头重做，最多三次，仍不行则保持旧格式并报错。
5. 重新打开备份，做完整性检查，与当前库核对各旧表的行数。
6. 建表、建触发器、改版本号，一起提交。中断后仍是旧格式，可以重来。

持有写锁后没有人能再写入，所以第 4 步相等就证明备份覆盖了锁之前的全部提交。备份失败则不迁移。全新的库没有旧数据，不做备份。

**回退有两种。**

- **继续用旧程序打开新库。** 旧任务可以继续，旧程序看不到目标，触发器仍然生效。限制见 6.4。
- **还原备份。** 备份之后的**所有**写入都会丢失，包括迁移后旧任务的新进展，不只是账本。步骤：
  1. 停掉所有使用该库的进程，确认 `engine.lock` 已释放。
  2. 把 `bridge.db`、`bridge.db-wal`、`bridge.db-shm` 一起移到带日期的文件夹，不要删除。遗留的 `-wal` 可能损坏还原后的库。
  3. **复制**备份为 `bridge.db`，保留原备份。
  4. 打开后运行 `integrity_check` 和 `foreign_key_check`，确认 `user_version` 为 0，旧表行数与备份一致。
  5. 再启动旧程序。状态目录里的清单和基线文件不随之还原，备份后新建过的任务编号不能再用。工作区若比还原的任务更新，运行时会发现不符并转人工。

备份不自动删除。

## 8 测试

现有 11 项存储测试和 46 项运行时测试必须不改就通过。新增用例如下，均用临时目录和模拟数据。“意见”指它验证哪条审阅意见。

| 编号 | 意见 | 场景 | 预期 |
| --- | --- | --- | --- |
| L1 | | 答复事务的每个写入点分别注入失败 | 所有表与之前逐行相同，重交成功 |
| L2 | | 提交后关闭重开，再送同一答复 | 返回原结果，决定和意图各一份，计数不变 |
| L3 | 12 | 同编号不同内容，送两次；不同编号重复点击 | 前者隔离且只留一行，后者 `already_closed` 并指向原决定 |
| L4 | | 两个进程同时答复、同时领取 | 各只有一个成功 |
| L5 | 09 | 答复后没有可做的工作；所有建议都被拒绝 | 有等待决定，写明缺口和拒绝原因 |
| L6 | | 领取后重开，分只读和写入两种 | 都标为 `unknown` 且不重派。只读时同一问题及其下游停止，换分支不能绕过，无关问题继续。写入时该目标停止派工，全项目停止新的写入 |
| L7 | | 已确认失败后获准重试，回报数未变 | 新编号，原行不变，重投同一意图不新增运行 |
| L8 | 02 | 答复、修订、改口、撤权、取消与回报按各种顺序提交 | 按提交顺序裁决，过期答复不关闭新问题，不合资格的结果不改变状态，取消后不恢复 |
| L9 | 02 | 撤权或取消时写入者仍在运行 | 立即失去回报资格，确认结束前别人不能写 |
| L10 | | 领取前新登记全局阻塞 | 领取被拦下 |
| L11 | | 作者提交新候选 | 本次运行正常结束，其他依赖旧候选的意图失效 |
| L12 | 08 | 作者、共创者、归纳者、别名、登记表换过主体的执行器去审阅 | 全部拒绝 |
| L13 | 13 | 未修订时重交；只改阈值；冷启动改为暖启动 | 返回已有引用；新引用指向原观察，观察仍是一条；要求新运行 |
| L14 | 07 | 撤回的观察换 `ref`、换问题版本再引用，或在原版本重交；转给另一问题 | 全部拒绝 |
| L15 | 10 | 换分支、换模式、重投事件 | 重开和修改次数不清零、不重复计 |
| L16 | 10 | 普通工作用尽次数，含失败、未知和取消 | 停止并显示 `reserved`，预留的复审和验收仍可领取 |
| L17 | | 目标修订后使用旧分支；跨修订的父分支 | 未重新绑定则拒绝 |
| L18 | 12 | 从头重放含创建、修订、补送、核对和取消的事件 | 与 `goals` 各列、决定和意图登记完全一致 |
| L19 | 01 | 未登记的用户；主体伪装成 `user:`；回报自带身份和批准字段 | 拒绝或丢弃，不产生授权 |
| L20 | | 用另一个工作区打开 | 拒绝 |
| L21 | 01 | 普通运行自称测过；未登记的适配器；只交通过的结果，漏掉一项检查 | 不产生证据，整批拒绝，观察照存 |
| L22 | 01 | 同一编号换目标重投；用户编号写成 `run:5` | 各目标独立处理，真实回报不受影响 |
| L23 | 02 | 领取后出现全局阻塞或暂停，再回报 | 状态不变，结果待定。解除后自动补送一次 |
| L24 | 02 | 待定期间撤权、取消、用户放弃；待定期间领取新写入 | 改为 `discarded`；领取被拦下 |
| L25 | 03 | 回报事务的每个写入点分别注入失败，同时从另一连接观察；相同和冲突的回报重投 | 全部回滚，外部看不到写入资格释放。重投返回原结果，冲突隔离 |
| L26 | 04 | 撤权或取消后崩溃，重启，核对 | 列出该 `void`，核对后写入恢复，附带的回报不生效 |
| L27 | 04 | 执行器失联后又领了别的工作，再取消目标 | 取消成功，两次运行都为 `void` |
| L28 | 05 | 两个不同检查；无关证据变化；检查清单重叠；换分支、席位或执行器 | 前者并存，其余不产生重复工作 |
| L29 | 05 | 没有失败就重试；同一运行重试两次；撤权后重新授予 | 前两者拒绝，最后一种可以重新登记 |
| L30 | 06 | 新写入先领取；旧派工先领取；旧作者未知；旧审阅与新写入 | 后来者等待。旧 `claim()` 返回 `undefined`，对方结束后恢复 |
| L31 | 06 | 两个连接同时从新旧入口领取 | 恰好一个成功 |
| L32 | 07 | 同批同名检查一条通过、一条失败；同名检查两种测量条件 | 都能保存。前者派生冲突，后者由 B10 拒绝作证据 |
| L33 | 08 | 两个共创者合并；共创建议引用另一份共创建议；来源不明的快照并入 | 贡献者齐全；拒绝独立复审。安排共创前能查到剩余人选 |
| L34 | 09 | 每种等待原因各构造一次 | `brief()` 给出对应原因和恢复条件，领取结果与之一致 |
| L35 | 10 | 两个连接争最后一次普通额度 | 恰好一个成功，另一个显示 `reserved` |
| M1 | | 旧库迁移 | 旧任务和派工逐字段不变，新表为空，生成可打开的备份 |
| M2 | 11 | 备份后、取锁前由另一连接写入；一直有人写；迁移中断；备份失败 | 重做备份并包含新写入；三次后放弃；其余仍为旧格式，数据不变，可重试 |
| M3 | 06 | 迁移后用提交 `b7c3cf1` 的 `store.ts` 打开 | 旧任务能继续，并受触发器约束 |
| M4 | | 版本号高于程序 | 拒绝打开，不写入 |
| M5 | 11 | 迁移后继续写旧任务，再按第 7 节还原 | 备份后的写入丢失，其余检查通过，旧程序能继续 |

## 9 已做的验证

作者写了一个一次性原型，未放入仓库。它从本文第 4 节直接提取建表语句，配合当前的 `store.ts`、`goal.ts` 和 `review.ts`，在临时目录运行。环境为 macOS，Node.js v22.17.0（项目要求的最低版本），SQLite 3.50.0。原型包含一个简化的 `Ledger`。**27 组检查全部通过。**

| 验证内容 | 结果 |
| --- | --- |
| 意见 06 复现 | 在第一版表结构上，新写入进行中，旧 `Store.claim()` 仍领到作者派工，意见成立 |
| 新旧互斥 | 两个方向都拦住，旧 `claim()` 返回 `undefined`，对方结束后旧队列恢复。绕过 `Ledger` 直接插入也被数据库拒绝。两个连接各争 20 轮，每轮恰好一个成功 |
| `void` 重启 | 能列出、核对并恢复写入，附带的回报不生效。在第一版索引上复现了取消失败，第二版不再出现 |
| 领取后的阻塞 | 新登记的全局阻塞和暂停都使结果待定，解除后自动补送。撤权、放弃、取消都使其作废 |
| 逐点注入失败 | 答复 10 个写入点，作者回报 20 个，检查回报 15 个（计数含提交前一点）。每次都逐表回滚，外部连接看不到写入资格提前释放，重投返回原结果 |
| 观察与引用 | 撤回后换引用、改回撤回标记、转给另一问题都被数据库拒绝。同批通过与失败、不同测量条件都能保存。阈值三种情形符合 5.4 |
| 去重与重试 | 不同检查并存，无关证据、换分支和席位不重复。撤权后重新授予可以重新登记 |
| 贡献者 | 嵌套共创、归纳、别名、多来源和来源不明的情形符合 5.5 |
| 额度 | 两个连接争最后一次普通额度，20 轮每轮恰好一个成功，预留仍可用 |
| 备份 | 同一连接在 `BEGIN IMMEDIATE` 内能发现备份期间的外部写入，并重做备份。两个连接对同一个库读到的 `data_version` 不同，证实不可跨连接比较。中断可回滚。还原后备份之后的旧任务写入确实丢失 |
| 重放 | 含修订、补送、核对和取消的事件，重放后与存储一致 |
| 现有测试 | 在临时副本里让 `Store` 打开时一并建立第 4 节的表和触发器，`test/store.test.ts` 11/11、`test/runtime.test.ts` 46/46 通过，测试文件未改 |

原型和自查发现两处初稿漏洞，已改正并补了断言：撤回后在原版本重交观察，会返回已撤回的引用，5.4 因此规定先查撤回；用户放弃待定结果后，意图仍占着去重键，工作无法重新登记，6.2 因此规定意图同时改为 `stale`。

**未验证：**

- 正式的 `Ledger` 尚未编写，原型不是它的实现，没有做类型检查和代码审阅。
- L4 的两个进程同时答复、L20、M4，以及关联旧 Ticket、登记表换主体、`lost()` 这几条规则没有运行。L34 只覆盖了部分原因。
- 并发用同一进程的两个工作线程和两个数据库连接模拟，没有用两个独立进程。
- 没有验证断电时的落盘效果、大库的迁移耗时，以及备份文件损坏或磁盘写满。
- 还原步骤只验证了复制备份后能打开并通过完整性检查，没有演练停写和移动 `-wal`、`-shm`。
- 没有运行 `npm run check` 和 `npm run demo`，因为仓库代码没有改动。

## 10 交给后续任务

| 任务 | 需要处理 |
| --- | --- |
| B12 | 运行时改用 `Ledger`，合并两套派工和恢复，补上 6.4 列出的旧 `void` 和旧 `unknown` 缺口；旧 Ticket 恢复后的编号；丢弃的写入会在工作区留下改动，下一次写入前须核对工作区与候选；R01 观察到两个状态目录可同时打开同一工作区，`project` 表防不住，需要按工作区真实路径加锁；读取历史清单时复核摘要 |
| B13 | 确认本人操作；每次显示问题时生成答复编号；讨论进度写入账本 |
| B14、B15 | 真实检查和最终就绪判定；执行授权里的路径、接收方和时限；验证材料隔离 |
| E01、C01 | 实现 `next`；选择审阅人选；与 B10 一起确定次数单位和费用估计的来源 |

## 11 实施顺序与交接

批准后从 `dev` 拉 `feat/b11-project-ledger`，分两次提交，各自可独立审阅：

1. 数据库封装、迁移、备份和新旧互斥，以及目标、事件、决定、意图的答复事务（L1–L5、L17–L20、L22、L28、L30、M1–M5）。
2. 运行、领取、回报、恢复、观察、贡献者和额度（其余用例）。

```text
任务编号 / 角色 / 本次基线：B11 / 设计作者 Claude Code / dev b7c3cf1，关键文件摘要见下
结论：待审
修改的文件：仅新增 docs/reviews/B11.md、docs/reviews/B11-claude-r2.md
验收证据：第 9 节原型 27 组通过；现有存储与运行时测试在临时副本的新表结构上 57 项通过
未验证项与风险：第 9 节末；6.4 的旧 void 缺口；第 1 节 G1 需要 KUN 同意扩大文件范围
下一位接手者及所需动作：独立审阅者（建议 Codex）逐条复核第一轮 14 条，重点审 5.3、5.5、6.2、6.4
```

基线文件 SHA-256 前 12 位：`docs/architecture.md` `8e89a48173d8`，`docs/plan.md` `9bfb7e56e2b7`，`docs/reviews/B10-claude-r6.md` `51e042c33365`，`src/store.ts` `c00668f1a5c6`，`src/runtime.ts` `0b7846f2c329`，`src/core/goal.ts` `79ce77fddfaa`，第一版设计 `1fbe5a50910a`。
