# B11 项目账本与运行身份 · 设计第四版

2026-12-24 · 作者 Claude Code · **第三版已通过复审。实现的首次代码审阅结论为返工，C1–C3 修复后复查通过** · [任务](../plan.md#第一阶段--用户答复后能继续) · [架构基线](../architecture.md#3-六个领域对象) · [B10 契约](B10-claude-r6.md) · [现有存储](../../src/store.ts) · [审阅记录](B11.md) · [第二版](B11-claude-r2.md) · [第三版](B11-claude-r3.md)

**结论。** 在现有 `bridge.db` 里新增 16 张表，与旧的任务和派工表共用一个文件。新增一个写入入口 `Ledger`，把“答复、失效传播、登记下一步”放进同一事务，执行器回报也走同一流程。新旧两套派工**二选一**，由数据库强制，默认仍用旧的，切换需要用户确认。本任务不接真实执行器，也不改 `runtime.ts` 和 `review.ts`，那是 B12 的范围。

**完成后能看到什么。** 用户答复一次后，无论在提交前还是提交后崩溃，重开账本都只有两种结果：答复没生效，可以重交；或答复已生效，并且下一步已登记，或已写明在等什么。同一答复再送一次，得到原来的处理结果。

本文是完整设计，不需要对照前几版阅读。

## 与第三版的差异

规则只改下面四处。前三条来自[第三轮审阅](B11.md#第三轮)，第四条是作者核实时发现的。

| 来源 | 改动 | 位置 | 用例 |
| --- | --- | --- | --- |
| 25 漏交测试 | 分成两类：账本能发现的留在 B11，适配器自己少报条数的留给 B14 | [5.1](#51-可信入口)、[8](#8-测试) | L21、L21b |
| 26 引用的版本 | 由 `Ledger` 核对引用指向当前问题版本。数据库只保证从观察版本到所引用版本之间可以沿用 | [4](#4-数据结构)、[5.5](#55-观察与引用) | L14 |
| 27 不可改的列 | 写明 `runs`、`intents`、`snapshots` 写入后哪些列不可改，用触发器保护 | [4](#4-数据结构) | L41 |
| 待定结果被撤回 | 资格判断增加“观察已撤回则作废”，写明待定和旧版本的观察怎样撤回 | [5.3](#53-结果的资格)、[5.4](#54-去重与重试)、[5.5](#55-观察与引用) | L40 |

实现时另外定下了一些第三版没有写明的细节，都已写进对应章节：

| 细节 | 位置 |
| --- | --- |
| 创建目标必须带基线快照编号 | [5.1](#51-可信入口) |
| 授权的批准人和生效版本由账本填写，漏写已有权限则拒绝；规则的批准人同样由账本填写 | [5.1](#51-可信入口) |
| 答复里没有有效选择时拒绝，不当作否定 | [5.1](#51-可信入口) |
| 准则版本不变时，正文也不能变 | [5.1](#51-可信入口) |
| 切换派工的冲突重投进隔离表时，目标编号留空 | [6.4](#64-新旧派工二选一) |
| 建议可以新开分支或重新绑定分支；建议的五个附加字段 | [5.2](#52-接受一次输入) |
| 连带送入 B10 的输入使用独立编号 | [5.2](#52-接受一次输入) |
| 重试怎样比对原来的工作，拒绝的原因 | [5.4](#54-去重与重试) |
| 重判旧观察的前提和拒绝原因 | [5.5](#55-观察与引用) |
| 来源快照的取法，未见过的基准，内容没有变化的快照，来源信息事后变化 | [5.6](#56-贡献者) |
| 回报的字段，快照只收自 `work` | [6.2](#62-回报) |
| 等待原因的判断顺序 | [6.5](#65-等待原因与重启后的说明) |

## 对第二轮意见的答复（第三版）

第二轮有 6 条未关闭、10 条新增，均对照代码核实过。接受 14 条，部分接受 2 条（16、20）。“用例”指[第 8 节](#8-测试)的编号。

| 意见 | 答复 | 理由与改动 | 位置 | 用例 |
| --- | --- | --- | --- | --- |
| 01 可信输入 | 接受 | 由 15、16 解决 | [5.1](#51-可信入口) | L19、L21、L36 |
| 02 领取后出现的阻塞 | 接受 | 由 17 解决 | [5.3](#53-结果的资格) | L23、L24 |
| 05 去重与重试 | 接受 | 由 20 解决 | [5.4](#54-去重与重试) | L28、L29 |
| 06 新旧派工互斥 | 接受 | 由 19 解决 | [6.4](#64-新旧派工二选一) | L30、L31 |
| 10 计数 | 接受 | 由 21 解决 | [5.7](#57-上限与计数) | L15、L38 |
| 12 重放 | 接受 | 由 22 解决 | [5.2](#52-接受一次输入) | L18 |
| 15 旧页面答复 | 接受 | 命令必须带用户看到的目标修订、问题版本和选项。账本只核对，不代填 | [5.1](#51-可信入口) | L36 |
| 16 完整执行记录 | 部分接受 | B10 [§3](B10-claude-r6.md#3-可信输入verified-对外保证什么)把“结果全部提交”列为可信适配器的保证，威胁模型也视其为可信，账本无法自证。补上执行记录的格式和核对，能发现漏交，发现不了适配器说谎。真实性由 B14 验收 | [5.1](#51-可信入口) | L21 |
| 17 待定结果的资格 | 接受 | 回报、补送、放弃和失效传播共用一个资格函数，包含 Ticket 状态。连锁解除时反复重查 | [5.3](#53-结果的资格) | L23、L24、L37 |
| 18 核对 `unknown` | 接受 | 一次原子转换，没有中间状态 | [6.3](#63-运行状态与恢复) | L26 |
| 19 新旧入口与工作区 | 接受 | 改为二选一，不再让两套交错等待。账本内部另加读写互斥 | [6.1](#61-领取)、[6.4](#64-新旧派工二选一) | L30、L31、L39 |
| 20 检查重叠 | 部分接受 | 第一例成立：失败的运行不再算“已覆盖”。第二例不会出现：fact 和 hypothesis 登记时就必须包含全部检查，`{A}` 登记不上；规格从 `{A}` 改为 `{A,B}` 时问题升版，旧意图失效 | [5.4](#54-去重与重试) | L28、L29 |
| 21 修改次数 | 接受 | 不在登记时计数，领取时从 `runs` 数 | [5.7](#57-上限与计数) | L38 |
| 22 重放范围 | 接受 | 缩小承诺：只重建 `goals` 各列。其余表自身就是记录 | [5.2](#52-接受一次输入) | L18 |
| 23 准则删除后重加 | 接受 | 并扩大到其他升版原因：只有保留该准则的目标修订才能沿用旧观察 | [5.5](#55-观察与引用) | L13 |
| 24 同批相反结果 | 接受 | 按问题种类分别写明 | [5.5](#55-观察与引用) | L32 |

第一轮已关闭的 8 条，对应规则保留。

## 1 需要先确认的矛盾和缺口

| 编号 | 现状 | 本设计的处理 |
| --- | --- | --- |
| G1 文件范围 | [计划](../plan.md#第一阶段--用户答复后能继续)只列 `src/store.ts` 和 `test/store.test.ts`。账本是另一套状态，全塞进去会让一个文件承担两套职责 | 申请新增 `src/ledger.ts`、`test/ledger.test.ts`。KUN 已在 2026-12-24 的决定中同意。差异、受影响用例和回退方案见第 3 节。代码审阅后，项目协调者又要求新增第三个文件 `test/fixtures/store-b7c3cf1.ts.txt`，处理 C3 |
| G2 目标取消 | 架构规定取消是终态，但 B10 的 `GoalState` 和事件里没有取消 | 取消状态存在 `goals.status`，由取消事件写入，重放时一并还原。不改 B10 |
| G3 可读文字 | B10 只存陈述摘要、问题编号和选项编号，没有问题正文。规格不变时重新注册不升版 | 登记目标和问题时必须附正文和选项说明，随命令原文存进事件。规格不变、只改正文时拒绝，否则同一版本会有两种说法。确需改字，先撤回再登记，问题随之升版 |
| G4 重试编号 | 旧派工编号是“任务号/回报数+1”。没有回报的失败不增加回报数，恢复后仍得到旧编号，而入队遇到旧编号会忽略，所以永远派不出去 | 新运行有独立编号。旧 Ticket 怎样恢复由 B12 改。意图可以关联旧 Ticket，`needs_human` 和 `cancelled` 一律不派 |
| G5 分支跨修订 | 架构要求父分支属于同一目标修订，B10 又要求修订后旧分支显式重新绑定 | 分支身份不变，每次绑定另记一行，写明目标修订、问题版本和基准快照。父分支必须属于同一目标，并在当前修订下有绑定。允许多个父分支 |
| G6 额度单位 | `PolicyView.budget` 只有美元，目前使用的是看不到美元用量的订阅 | 账本按运行次数计数和预留。**次数上限不等于费用上限**。美元用量可空，未知不记为 0。`PolicyView` 是否增加次数单位，随 E01、C01 一起定，本任务不生成该视图 |
| G7 授权细节 | B10 的授权只有权限名和状态，架构的 `Mandate` 还包括路径、接收方、时限 | 授权正文随授权事件保存并可查。逐项执行这些限制属于 B12、B14、B15。撤权后的资格检查属于 B11，见 5.3 |

## 2 三种做法

| 做法 | 好处 | 代价 |
| --- | --- | --- |
| A 全部写进 `Store` | 严格符合计划的文件范围 | 两套状态机混在一起，旧 Ticket 测试和新规则互相牵连 |
| **B 同库，新增 `Ledger`（采用）** | 一个事务能同时看到旧 Ticket 和新目标。数据库能强制两套派工二选一 | 多一个文件，需要放宽计划范围 |
| C 另建一个账本文件 | 旧库完全不碰，不需要迁移 | 两个文件无法可靠地一起提交，违反“一项目一库”。触发器不能跨文件，无法约束旧程序 |

也考虑过只存事件、状态全部重算。它会让每次领取都依赖重放，还要把运行、贡献者等都编码进事件，首版没有必要。

## 3 改动范围

| 文件 | 改动 |
| --- | --- |
| `src/store.ts` | 导出共享的数据库封装和 `canonical`。`Store` 构造函数除路径外也接受这个封装。方法和返回值不变 |
| `src/ledger.ts` 新增 | `Ledger`：唯一写入新表的入口，也是唯一能产生 B10 `Verified` 标记的地方，标记函数不导出 |
| `test/store.test.ts` | 现有 11 项原样保留，追加迁移、备份、回退用例 |
| `test/ledger.test.ts` 新增 | 第 8 节的用例 |
| `test/fixtures/store-b7c3cf1.ts.txt` 新增 | 提交 `b7c3cf1` 的 `src/store.ts` 原文，供 M 组用例充当旧程序。测试会核对 SHA-256，改动会报错。用 `.txt` 是为了不参与类型检查 |

**不改**：`src/core/*`、`src/runtime.ts`、`src/dispatch.ts`、执行器、讨论和网页。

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

**受影响的用例**：`test/store.test.ts` 11 项和 `test/runtime.test.ts` 46 项都会经过 `openDatabase`，必须不改就通过。`Store(path)` 也会触发迁移，所以新程序第一次启动运行时就会备份并迁移旧库。迁移后默认仍用旧派工，旧任务的行为不变。

**回退方案**：代码上撤回这次提交即可，旧 `Store` 不读版本号。数据库可以保留，也可以按第 7 节还原备份。

## 4 数据结构

```sql
CREATE TABLE project (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  id TEXT NOT NULL, workspace TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE dispatch_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('legacy','ledger')),
  principal TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE VIEW dispatch AS
  SELECT COALESCE((SELECT mode FROM dispatch_log ORDER BY seq DESC LIMIT 1), 'legacy') AS mode;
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
    'branch','bind','intent','wait','retry','reopen','review','reconcile','retract','discard','cancel')),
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
  access TEXT NOT NULL CHECK (access IN ('none','read','write')),
  body TEXT NOT NULL,
  definition TEXT NOT NULL,
  context TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  retry_of INTEGER REFERENCES runs(id),
  ticket_id TEXT REFERENCES tickets(id),
  reason TEXT,
  CHECK (purpose <> 'review' OR mode IS 'adversarial_review'),
  CHECK (access <> 'write' OR (purpose = 'work' AND mode IS NOT 'adversarial_review'))
) STRICT;
CREATE INDEX intents_open ON intents(status, seq);
CREATE UNIQUE INDEX intents_once ON intents(goal_id, dedupe_key) WHERE status IN ('open','claimed','done');
CREATE UNIQUE INDEX intents_one_retry ON intents(retry_of) WHERE status IN ('open','claimed','done');
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL UNIQUE REFERENCES intents(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  executor TEXT NOT NULL,
  principal TEXT NOT NULL,
  model TEXT,
  access TEXT NOT NULL CHECK (access IN ('none','read','write')),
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
  CHECK ((status = 'reported') = (applied IS NOT NULL)),
  CHECK (ended_at IS NOT NULL OR (report IS NULL AND usage IS NULL))
) STRICT;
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
  question_id TEXT NOT NULL, question_version INTEGER NOT NULL,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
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
CREATE TABLE carried_versions (
  goal_id TEXT NOT NULL REFERENCES goals(id),
  question_id TEXT NOT NULL, version INTEGER NOT NULL,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  PRIMARY KEY (goal_id, question_id, version)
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
CREATE TRIGGER dispatch_log_no_update BEFORE UPDATE ON dispatch_log BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER dispatch_log_no_delete BEFORE DELETE ON dispatch_log BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER citations_no_update BEFORE UPDATE ON citations BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER citations_no_delete BEFORE DELETE ON citations BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER contributions_no_update BEFORE UPDATE ON contributions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER contributions_no_delete BEFORE DELETE ON contributions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER carried_versions_no_update BEFORE UPDATE ON carried_versions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER carried_versions_no_delete BEFORE DELETE ON carried_versions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER observations_no_delete BEFORE DELETE ON observations BEGIN SELECT RAISE(ABORT, 'append only'); END;
-- 观察只能改一处：撤回标记，且只能从空改为非空
CREATE TRIGGER observations_fixed BEFORE UPDATE ON observations
WHEN OLD.retracted_seq IS NOT NULL OR NEW.retracted_seq IS NULL
  OR (NEW.id, NEW.goal_id, NEW.question_id, NEW.question_version, NEW.run_id, NEW.ordinal, NEW.check_name, NEW.spec, NEW.snapshot_id,
      NEW.measurement, NEW.measurement_digest, NEW.material, NEW.material_digest, NEW.visibility)
  IS NOT (OLD.id, OLD.goal_id, OLD.question_id, OLD.question_version, OLD.run_id, OLD.ordinal, OLD.check_name, OLD.spec, OLD.snapshot_id,
      OLD.measurement, OLD.measurement_digest, OLD.material, OLD.material_digest, OLD.visibility)
BEGIN SELECT RAISE(ABORT, 'observation is immutable'); END;
-- 引用的三个前提：没有撤回；所属运行已生效；从观察时的版本到所引用的版本，每次升版都允许沿用
-- 所引用的版本是不是当前版本，由 Ledger 核对
CREATE TRIGGER citations_allowed BEFORE INSERT ON citations BEGIN
  SELECT RAISE(ABORT, 'observation retracted') FROM observations
    WHERE id = NEW.observation_id AND retracted_seq IS NOT NULL;
  SELECT RAISE(ABORT, 'run not applied') FROM observations o JOIN runs r ON r.id = o.run_id
    WHERE o.id = NEW.observation_id AND r.applied IS NOT 'applied';
  SELECT RAISE(ABORT, 'evidence must be collected again') FROM observations o
    WHERE o.id = NEW.observation_id AND NEW.question_version - o.question_version <> (
      SELECT count(*) FROM carried_versions c WHERE c.goal_id = o.goal_id AND c.question_id = o.question_id
        AND c.version > o.question_version AND c.version <= NEW.question_version);
END;
-- 运行的身份不可改，收回的资格不可恢复，失联和已确认的结束不可撤销，结果最多处理一次
CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER runs_fixed BEFORE UPDATE ON runs
WHEN (NEW.id, NEW.intent_id, NEW.goal_id, NEW.executor, NEW.principal, NEW.access, NEW.owner, NEW.authority_version, NEW.input_snapshot, NEW.claimed_at)
    IS NOT (OLD.id, OLD.intent_id, OLD.goal_id, OLD.executor, OLD.principal, OLD.access, OLD.owner, OLD.authority_version, OLD.input_snapshot, OLD.claimed_at)
  OR (OLD.model IS NOT NULL AND NEW.model IS NOT OLD.model)
  OR (OLD.status = 'void' AND NEW.status <> 'void')
  OR (OLD.lost_at IS NOT NULL AND NEW.lost_at IS NOT OLD.lost_at)
  OR (OLD.ended_at IS NOT NULL AND (NEW.status, NEW.ended_at, NEW.lost_at, NEW.report, NEW.usage, NEW.model)
    IS NOT (OLD.status, OLD.ended_at, OLD.lost_at, OLD.report, OLD.usage, OLD.model))
  OR (OLD.ended_at IS NOT NULL AND OLD.applied IS NOT 'pending' AND (NEW.applied, NEW.reason) IS NOT (OLD.applied, OLD.reason))
BEGIN SELECT RAISE(ABORT, 'run is immutable'); END;
-- 意图登记后只有状态和原因会变，且状态不能倒退
CREATE TRIGGER intents_no_delete BEFORE DELETE ON intents BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER intents_fixed BEFORE UPDATE ON intents
WHEN (NEW.seq, NEW.id, NEW.goal_id, NEW.branch_id, NEW.decision_id, NEW.dedupe_key, NEW.purpose, NEW.mode, NEW.executor, NEW.access,
      NEW.body, NEW.definition, NEW.context, NEW.policy_version, NEW.retry_of, NEW.ticket_id)
  IS NOT (OLD.seq, OLD.id, OLD.goal_id, OLD.branch_id, OLD.decision_id, OLD.dedupe_key, OLD.purpose, OLD.mode, OLD.executor, OLD.access,
      OLD.body, OLD.definition, OLD.context, OLD.policy_version, OLD.retry_of, OLD.ticket_id)
  OR (OLD.status IN ('stale','void') AND NEW.status <> OLD.status)
  OR (OLD.status <> 'open' AND NEW.status = 'open')
  OR (OLD.status = 'done' AND NEW.status = 'claimed')
BEGIN SELECT RAISE(ABORT, 'intent is immutable'); END;
-- 快照只有一处能改：发现来源不明时，把 lineage_complete 从 1 降为 0
CREATE TRIGGER snapshots_no_delete BEFORE DELETE ON snapshots BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER snapshots_fixed BEFORE UPDATE ON snapshots
WHEN (NEW.goal_id, NEW.id, NEW.origin) IS NOT (OLD.goal_id, OLD.id, OLD.origin) OR NEW.lineage_complete > OLD.lineage_complete
BEGIN SELECT RAISE(ABORT, 'snapshot is immutable'); END;
-- 新旧派工二选一，旧版 Store 代码同样受约束
CREATE TRIGGER dispatch_switch BEFORE INSERT ON dispatch_log BEGIN
  SELECT RAISE(ABORT, 'already in this mode') FROM dispatch WHERE mode = NEW.mode;
  SELECT RAISE(ABORT, 'legacy assignments unresolved') WHERE NEW.mode = 'ledger' AND EXISTS (
    SELECT 1 FROM assignments WHERE status IN ('queued','claimed','unknown'));
  SELECT RAISE(ABORT, 'runs unresolved') WHERE NEW.mode = 'legacy' AND EXISTS (
    SELECT 1 FROM runs WHERE ended_at IS NULL);
END;
CREATE TRIGGER assignments_gate BEFORE UPDATE OF status ON assignments
WHEN NEW.status = 'claimed' AND OLD.status <> 'claimed' AND (SELECT mode FROM dispatch) = 'ledger'
BEGIN SELECT RAISE(IGNORE); END;
-- 写入与其他读写互斥；失联的只读运行不挡写入，未核对的写入一直挡住读写
CREATE TRIGGER runs_gate BEFORE INSERT ON runs BEGIN
  SELECT RAISE(ABORT, 'legacy dispatch active') FROM dispatch WHERE mode <> 'ledger';
  SELECT RAISE(ABORT, 'workspace busy') WHERE EXISTS (
    SELECT 1 FROM runs WHERE ended_at IS NULL AND (
      (NEW.access <> 'none' AND access = 'write')
      OR (NEW.access = 'write' AND access = 'read' AND lost_at IS NULL)));
END;
```

**为什么是这些表。** 目标、问题、授权和规则的当前状态整体存为 B10 的 `GoalState`（`goals.body`），不再拆表，避免同一事实有两份。其余各表保存 B10 不管的内容。

| 表 | 用途与约束 |
| --- | --- |
| `project` | 只有一行，绑定工作区真实路径。用另一个工作区打开时拒绝 |
| `dispatch_log`、视图 `dispatch` | 只追加。每次切换派工模式一行，含操作人和依据。当前模式就是最后一行，没有记录时为 `legacy`，所以不可能切换了却没留记录 |
| `goals` | 当前状态、存储版本、取消状态、当前测量条件、次数上限和固定的策略版本 |
| `events` | 只追加。每个被接受的输入一行，`outcome` 是当时返回的结果，重投直接返回它。目标内编号唯一，承担 B10 要求的原子去重 |
| `decisions` | 只追加。记录谁依据什么作了什么判断。改口用 `supersedes` 指向旧决定 |
| `branches`、`branch_bindings` | 分支来源，以及它在哪个目标修订、问题版本和基准快照上有效 |
| `intents` | 工作意图。`access` 写明怎样接触工作区：`none` 只用冻结副本，`read` 直接读，`write` 写入。`definition` 写明要跑的检查或操作、目标候选和测量条件。`context` 是引擎装配的材料清单。`mode` 为空表示直接执行 |
| `runs` | 实际运行。一个意图最多一次运行，编号永不复用。`applied` 说明回报是否已进入目标状态 |
| `snapshots`、`snapshot_sources`、`contributions` | 快照的全部来源和全部贡献者，用来排除共同作者自审 |
| `observations` | 不可变的原始观察，记下观察时的问题版本。只有撤回标记可以改，且只能改一次 |
| `carried_versions` | 只追加。哪些问题版本允许沿用上一版本的观察，见 5.5 |
| `citations` | 观察对某个问题版本的一次引用，含判定结果。`ref` 就是 B10 的证据引用 |
| `quarantine` | 内容冲突的重复提交，以及失联运行直接送来的回报。只供查看，不影响状态 |

**写入后不可改的列**，由触发器保护，三张表都不能删行：

| 表 | 始终不可改 | 可以改的列和时机 |
| --- | --- | --- |
| `runs` | 编号、意图、目标、执行器、主体、`access`、`owner`、`authority_version`、`input_snapshot`、`claimed_at` | `model` 只能从空补一次。`status`、`report`、`usage`、`ended_at` 在结束时写定，之后不变。其中 `report` 和 `usage` 在 `ended_at` 为空时必须为空，由 `CHECK` 保证。`lost_at` 只能在结束前写一次。`applied` 和 `reason` 在待定期间还可以改，处理完就固定 |
| `intents` | 除 `status`、`reason` 以外的全部列 | `status` 不能回到 `open`，`done` 不能回到 `claimed`，`stale` 和 `void` 是终态 |
| `snapshots` | 目标、编号、来源类别 | `lineage_complete` 只能从 1 降为 0。同一内容再次出现而来源不明时用得上，只会让独立复审更严 |

领取之后的合法更新都在允许范围内：`report`、`fail` 写入结束字段；`lost`、`recover` 写 `lost_at` 和 `unknown`；`reconcile` 从 `unknown` 转为 `reported` 或 `failed`，或给 `void` 写 `ended_at`；`settle`、`discard` 处理待定结果；取消和撤权把未结束的运行改为 `void`。

**旧数据。** 旧任务和派工原样保留，不补建目标、分支或模式，也不自动派工。

## 5 写入规则

### 5.1 可信入口

打开 `Ledger` 时，由引擎的可信配置传入一份**登记表**：

| 登记项 | 内容 |
| --- | --- |
| 用户 | 允许发命令的用户编号 |
| 执行器 | 编号对应的实际主体。别名解析到同一主体 |
| 适配器 | 哪些执行器是检查适配器，各自能执行哪些检查 |

登记表里的主体或执行器编号以 `user:` 开头时，拒绝打开。账本的写入入口：

| 入口 | 身份从哪里来 | 能做什么 |
| --- | --- | --- |
| 用户命令 `command(userId, …)`、`switchDispatch(userId, …)`、`reconcile(userId, runId, …)` | 登记表里的用户，由账本生成 `user:<id>` | 答复、修订、授权、登记问题、改上限、取消、放弃待定结果；切换派工模式；核对运行 |
| 执行器回报 `report(runId, …)`、`fail(runId, …)`，适配器另有 `retract(runId, …)`、`recite(runId, …)` | 从 `runs` 行取执行器和主体。载荷里的身份、批准和“已验证”字段一律丢弃 | 结束这次运行，交回快照、执行记录或文字；适配器可撤回自己的观察，或按新阈值重判 |
| 引擎 `claim`、`lost`、`recover`、`settle` | 引擎自身 | 领取、标记失联、启动恢复、重查待定结果 |

**用户看到什么，就提交什么。** 除创建、取消和授权外，`command` 必须带上展示时的目标修订。涉及某个问题的，再带问题版本，答复还要带所选项。这些是待核对的声明：

- 事务内与当前值不同，或者缺少，一律以 B10 的 `stale_version` 拒绝，并返回当前修订、版本和选项，供页面重新展示。账本绝不代填。
- 精确重投先于版本核对，所以已接受的答复在目标修订之后重投，仍返回原结果。
- 取消不需要版本。授权是完整快照，自带单调版本，B10 允许它跨修订。核对运行和切换派工针对具体的运行编号和派工清单，见 6.3、6.4。

账本只填写 `goalId` 归属、`observation` 和摘要。摘要覆盖目标、命令种类、主体和全部内容，因此同一编号换目标、换人或换内容都会被识别。用户命令的编号统一加 `cmd:` 前缀，不能抢占运行的 `run:<id>`。

**账本补齐的内容。** 下面这些不接受自报，或必须说清楚：

- 创建目标时必须给出基线快照编号，第一批分支从它开始。
- 授权命令只写权限名和状态。批准人和 `since` 由账本填写，状态没变就保留原值。漏写已有的权限以 `permission_omitted` 拒绝，因为条目消失不会改变 `since`，依赖它的工作只会被挡住，不会作废。
- 规则的 `approvedBy` 由账本填写，内容没变就保留原批准人。
- 答复里没有有效的选项或确认，以 `invalid_command` 拒绝，不能当作“否”。
- 准则或问题的版本不变时，正文也不能变，否则以 `text_is_fixed` 拒绝。

**证据只能来自检查。** 必须同时满足：意图的 `purpose` 是 `check` 或 `acceptance`，执行器是登记的适配器，检查名在它的登记范围内。其他运行即使自称测过，也只作为文字存档。

**执行记录必须完整。** 适配器自己执行检查，并把一次执行的全部输出封装成一份记录：

```ts
interface CheckRecord {
  readonly runId: number
  readonly definition: string      // 意图 definition 的摘要，领取时给出
  readonly count: number           // 本次执行产生的观察条数
  readonly observations: readonly {
    readonly seq: number           // 从 1 连续
    readonly check: string; readonly result: 'pass' | 'fail'
    readonly measurement: unknown; readonly material: string; readonly materialDigest: string
  }[]
}
```

- 运行编号或定义不符、条数不等、序号不连续：整批不作证据，记为 `record_invalid`，原文留在 `runs.report`。
- 记录完整，但缺少或多出检查：整批不作证据，记为 `incomplete`，观察照存。事实和假设的意图必须包含该问题的全部 `expectedChecks`，因为 B10 要求一次交齐。
- 模型或外部进程的输出不能直接当作记录，只能由适配器解析、核实后封装。直接读工作区的适配器，要在执行前后核对工作区与目标快照一致，否则按失败回报。

这能发现封装之后的截断和篡改，以及整项检查的缺失。适配器封装时就漏掉一条结果，并按剩下的条数填写，记录仍然自洽，账本发现不了。那是可信适配器的责任，由 B14 验收。CLI 和网页怎样确认是本人操作，由 B13 落实。

### 5.2 接受一次输入

以下步骤在一个 `BEGIN IMMEDIATE` 事务里完成，任何一步抛错则全部回滚。

1. 按目标和事件编号查 `events`。内容相同，返回原 `outcome`，不写任何内容。内容不同，在本事务里写一行 `quarantine` 并提交。此时还没有其他写入，所以不会出现“拒绝了却没留记录”。
2. 目标已取消则拒绝用户命令。这一步在去重之后，所以取消前已接受的答复仍能查回原结果。结束运行和核对运行不受此限，否则写入资格永远收不回来。
3. 核对 5.1 的声明，再调用 B10 的 `applyInput` 或 `applyEvent`。被拒绝则状态不变，返回原因。
4. **结算。** 按 5.3 处理失效的意图和待定的结果，直到没有变化。
5. **登记下一步。** 调用注入的同步纯函数 `next(view)`，得到零到多个意图建议。账本逐条检查后登记。本次没有新登记任何意图时，写一条 `wait` 决定，列出缺口、已有意图和被拒绝的建议及原因。
   建议除了工作内容，还可以带五个附加字段：`produces`（产出最终候选）、`reports`（交给执行器看的回报）、`reentry`（重新投入旧路径）、`retryOf`（重试哪次运行）、`ticketId`。分支不存在时，带上基准快照就会新开分支；分支在当前版本下没有绑定时，带上基准快照才会重新绑定。引用的回报必须已生效且没有撤回，否则以 `report_unknown` 拒绝。
6. 落库并提交，然后才通知调度方。返回值里列出需要终止的运行。

第 1–5 步先读库并在内存里算好，第 6 步才写入。**落库顺序**为 `goals`、`events`、`decisions`，再到其余各表，满足所有外键。创建目标也按这个顺序，不需要特例。

**事件与重放。** `events.body` 保存命令原文和实际送入 B10 的完整输入列表 `fed`（含第 4 步补送的）。一个事件的第一条输入沿用事件编号，其余编号为 `feed:<序号>.<n>`，用户命令都以 `cmd:` 开头，不会与它相撞。从创建事件执行 `createGoal`，再依次重放 `fed`，能重建 `goals` 的每一列：B10 状态、取消、陈述、测量条件、上限、策略版本和存储版本。它用来核对当前状态，**不承诺重建其他表**。决定、意图、运行、观察等表自身就是持久记录，靠事务、约束和备份保证。

**保证。** 每个被接受的答复，结果里要么有已登记的意图，要么有已持久化的等待决定。这不等于马上能领取，具体在等什么见 6.5。E01、C01 以后就是 `next` 的实现，它们只能提建议。

双击若产生两个不同的编号，第二个会被 B10 以 `already_closed` 拒绝，返回值附上已有决定的编号，不产生第二份工作。

### 5.3 结果的资格

一个函数决定一份意图及其结果现在能不能用。首次回报、每次补送、用户放弃、失效传播和领取都调用它，从上到下取第一个符合的：

| 条件 | 判定 |
| --- | --- |
| 目标已取消，关联 Ticket 已取消，或 `startCheck` 返回 `stale_intent` | **作废** |
| 这次运行的观察已撤回 | **作废** |
| 关联 Ticket 为 `needs_human`，或 `startCheck` 返回 `blocked` | **待定** |
| 其余 | **生效** |

撤权会改变 `since`，因此落在 `stale_intent`。

**别的运行结果未知，不影响本次结果。** B10 §7 因未知副作用禁止的是**派发**，领取时会检查（6.1）。已结束的运行，结果绑定冻结快照，读工作区的运行与写入互斥，所以别处的未知写入改变不了它看到的内容。

**结算**重复执行下面两步，直到没有变化：

1. 未领取和进行中的意图，判定为作废的改为 `stale`，运行改为 `void`。待定的保持原样。
2. 按运行编号检查所有待定结果和本次回报。遇到第一个能生效或应作废的，处理它，然后回到第 1 步。

一个结果生效可能解除另一个的阻塞，也可能使另一个作废，所以每次都从头查。每个结果最多处理一次，由触发器保证，因此必然结束。

**Ticket 的变化不是账本事件。** 旧 `Store` 改了 Ticket，账本不会被通知。`settle()` 对每个进行中的目标做一次结算，有变化才写一条 `settle` 事件并登记下一步，没有变化就不写。启动恢复后、Ticket 变化后和每次领取前都调用它。

**撤回待定结果。** `retract` 与结算在同一事务里，所以撤回时待定结果立即变为 `discarded`，原因记为 `retracted`。它不会留到阻塞解除之后再送 B10，也就不会因为数据库拒绝引用而让结算反复回滚、卡住派工。

**放弃。** 用户可以用 `discard` 放弃一个待定结果，按作废处理。此时若资格函数已判定生效，则拒绝，因为用户看到的“待定”已经过时。

### 5.4 去重与重试

`dedupe_key` 描述“这份工作是什么”，不含时间、措辞、视图序号和执行器编号。

| 工作 | 键的组成 |
| --- | --- |
| 检查（`check`、`acceptance`） | 根问题及版本、检查清单、目标候选、测量条件、策略版本、`retry_of` |
| 其他 | 目标修订、根问题及版本、所依赖的问题、分支、用途、模式、席位、操作说明、目标候选、材料清单、策略版本、相关证据、`retry_of` |

- **相关证据**只取根问题、所依赖问题及其传递依赖上的，无关证据变化不会产生新工作。
- **检查的键不含证据、分支和席位。** 同一检查、同一问题版本、同一候选只做一次，换分支也不能重做。
- **多人独立探索**时每人一个席位，各有自己的意图。

**检查清单部分重叠时**，看原来那份的状态：

| 原来的意图或证据 | 新的重叠检查 |
| --- | --- |
| 未领取、进行中、已生效、待定，或当前版本已有未撤回的引用 | 已覆盖，拒绝并指向它。只能登记尚未覆盖的检查 |
| 失败、被拒绝、观察已撤回 | 不算覆盖，但必须作为重试登记 |
| 已作废（`stale`、`void`、`discarded`） | 不影响，可以直接登记 |

从上到下取第一个符合的。待定期间撤回的结果属于第二行：`applied` 是 `discarded`，意图保持 `done`，与生效后撤回一样，要再做就得登记重试。

**重试。** 写一条 `retry` 决定，新意图的 `retry_of` 指向原运行，检查清单与原运行相同。只有上表第二行的三种情形可以重试。不允许改小清单或省略 `retry_of`，否则失败后换个清单就能绕过“获准再试”。每个原运行同时只能有一份有效的重试。重试又失败时，下一次指向最近那次运行。重试本身因撤权等原因作废的，不占名额。

检查按“根问题及版本、检查清单”比对原来的工作，其他工作按去重键比对，都不含 `retry_of`。拒绝的原因如下，返回值尽量附上相关意图：

| 原因 | 含义 |
| --- | --- |
| `retry_required` | 以前失败过，要带 `retryOf` |
| `retry_unknown` | 没有这次运行 |
| `retry_not_allowed` | 那次运行不属于上表第二行 |
| `retry_mismatch` | 与原来的工作不同 |
| `already_retried` | 已有一份有效的重试 |

唯一约束只覆盖 `open`、`claimed`、`done`。`stale` 和 `void` 不占键，否则撤权后重新授予时，问题版本没变，同一工作会永远登记不上。

### 5.5 观察与引用

**观察**是一次测量的原始记录：运行、序号、检查名和规格、问题版本、快照、测量条件、原始数据的位置和摘要、可见范围。它不含通过与否。**引用**说明这条观察对某个问题版本意味着什么：判定结果、适配器和问题版本。

- 同一运行可以有多条同名观察，用序号区分，因此同批的通过与失败、不同测量条件都能保存。
- 同一观察对同一问题版本只能引用一次。
- **观察不转给另一个问题**，由外键保证。这延续 [B10 的 I05](B10.md#实现第一轮)。架构允许分支共享观察，两者不冲突：B10 的证据属于问题，不属于分支。分支在意图的材料清单里引用观察编号即可，不增加证据权重。

**数据库在写入引用时检查三件事**，任何一条不满足都拒绝：

1. 观察没有撤回。撤回以一次运行为单位，标记它的全部观察，永久有效，换 `ref` 或换版本都不能绕过。
2. 所属运行已生效。被拒绝或作废的结果不能事后引用。
3. 从观察时的版本到所引用的版本，**每一次升版都允许沿用**。

**所引用的必须是当前问题版本，这一条由 `Ledger` 核对**，不符时以 `stale_version` 拒绝。当前版本存在 `goals.body` 里，触发器不去解析它。绕过 `Ledger` 直接插入指向旧版本的引用，数据库不会拦，但 B10 不接收旧版本的输入，所以不会改变目标状态。

**撤回怎样执行。** `retract(runId)` 对一次运行只生效一次，事件编号为 `retract:<id>`，重投返回原结果。先标记这次运行的全部观察，再按运行当时的情况处理。标记不取决于 B10 是否接受：

| 运行的情况 | 除标记外还做什么 |
| --- | --- |
| 已生效，且引用的是当前问题版本 | 逐条送 `evidence_retracted`，由 B10 重新派生状态 |
| 已生效，但引用的是旧版本 | 不送 B10。升版时证据已经清除，送了会被判 `stale_event`。标记保证它以后不能沿用 |
| 待定 | 不送 B10，因为证据从未进入。结算按 5.3 作废 |
| 被拒绝、已作废，或目标已取消 | 只标记 |
| 未结束，或没有观察 | 拒绝，没有可撤回的内容 |

第 1 条说的是“这次测量本身不可信”，第 3 条说的是“测量没问题，但这个版本要求重新收集”，两者独立。

**哪些升版允许沿用。** 只有一种：`goal_revised`，且修订前后都保留该准则。账本在接受这种修订时，为每个保留的验收问题写一行 `carried_versions`。其余原因都不写，因此中间只要隔了一次，旧观察就不能再用：

| 升版原因（B10 的全部情形） | 能否沿用 |
| --- | --- |
| 目标修订，准则保留（含只改阈值或陈述） | **能**，由原适配器用 `recite` 按新标准重判 |
| 准则删除后重新加入 | 不能，B10 §6.2 规定旧证据不复用 |
| 用户 `reopen` | 不能，B10 §5 要求证据全部重新收集 |
| 候选快照或测量条件变化，包括变回原值 | 不能 |
| 已注册问题：规格变化、撤回后恢复、失去授权、父问题变化、陈述变化 | 不能 |

依据规则关闭的取舍问题也会因规则变化升版，但它没有观察。

**沿用时**仍只有一次测量，不算两份独立证据。对同一版本再次提交同一观察，返回已有引用，不新建。阈值没变的验收问题也会随修订升版，同样用 `recite` 重新提交，不必重跑。

`recite` 要求目标未取消、运行已生效且未撤回，所引用的是当前版本。它必须一次交齐该运行里当前仍要求的全部检查，少一条就以 `incomplete` 拒绝，否则可以只挑通过的重判。中间隔了不允许沿用的升版，以 `collect_again` 拒绝。同一版本的第一次重判有效，之后换了判定再交，仍返回第一次的结果。

**同一检查出现相反结果**，按问题种类处理：

| 情形 | 处理 |
| --- | --- |
| fact、hypothesis，同一批 | B10 返回 `unresolved_conflict`，整条拒绝。运行记 `rejected`，观察照存，没有引用，可以重试 |
| acceptance，同一批 | 全部入账，B10 派生 `conflict` |
| 已有结论后，另一次运行的合格相反证据 | 入账，B10 派生 `conflict`，不覆盖原结论 |

第三种在验收问题上可以出现：修订后先跑了新检查，再沿用旧观察，两次测量结果相反。在 fact 和 hypothesis 上，首版的正常派工**不会**产生它，因为 5.4 不允许重复已覆盖的检查。以后 B14 若加入复测，按这一行处理。

### 5.6 贡献者

新快照的贡献者全部由引擎记录推导，不接受自报：

1. 所有来源快照的贡献者。来源包括本次运行领取时的输入快照、适配器观察到的基准快照、材料清单里的快照，以及第 3 条所含回报的材料快照，可以有多个。
2. 本次运行的实际主体。
3. 材料清单里共创或归纳回报的主体，并沿这些回报自己的材料继续追溯。归纳报告也算，因为它的建议被写进候选后，归纳者再来审就是审自己。

审阅意见和探索结论不计入，否则审阅者提过意见就不能复审修改稿，与现有 Ticket 流程不符。

没有标明模式的 `work` 回报按共创处理。新快照与它的基准相同，说明没有改动，不增加贡献者。

`lineage_complete` 说明来源是否查得清。账本没见过的基准记为 `external`，值为 0。同一快照再次出现时，只会由 1 降为 0，不会回升。

判断独立审阅时，每次沿 `snapshot_sources` 追到所有上游，合并各级的贡献者，任一级来源不明就算不明。这样，来源快照后来增加了贡献者，或后来发现来源不明，已有的后代也会受影响。任一来源为 0，新快照也为 0，独立复审会被拒绝。范围只限本目标内的贡献，目标开始前的基线作者不追溯。

安排共创前，账本提供只读查询：假设某些执行器参与这版，还剩哪些独立审阅人选。选谁由 C01 决定。

### 5.7 上限与计数

```ts
interface Limits {
  readonly runs: number                                            // 目标的运行总次数
  readonly reserve: { readonly review: number, readonly acceptance: number } // 预留给独立复审和最终验收
  readonly reopen: number      // 每个问题
  readonly revisions: number   // 每个问题
  readonly branches: number    // 目标的分支总数
}
```

除分支数在登记时检查外，其余都在**领取事务**里从已有记录数出并判定。仅登记、未领取的意图不计，领取后失败、未知或作废的都计。

| 计数 | 来源 |
| --- | --- |
| 运行次数 | `runs` 的行数，按意图的 `purpose` 分类 |
| 修改次数 | 同一问题上已领取的写入运行数减一，重试不计 |
| 重开次数 | 同一问题上用户的 `reopen` 决定数，加上已领取的、标为“重新投入旧路径”的运行数，重试不计 |

- **运行的领取条件**：领取后的剩余次数，不得少于其他用途尚未用掉的预留之和。即 `runs − 已用 − 1 ≥ Σ max(0, reserve[p] − 已用[p])`，`p` 取本次用途以外的预留类别。
- **修改和重开**按问题编号累计，不看版本、分支或模式。超过上限的意图保持 `open`，显示 `limit_reached`，不会被删掉。用户的 `reopen` 达到上限时直接拒绝。重试虽不计修改，仍占运行次数。
- **`acceptance` 用途**只能用于验收问题，且必须已有候选。平时的检查用 `check`，走普通额度。

检查与插入在同一写事务里，两个连接不会同时拿到最后一次。重投事件不新增运行，所以不会重复计。上限只能由用户命令修改。

### 5.8 取消与撤权

取消写入终态，未领取的意图和未结束的运行全部改为 `void`，待定结果改为 `discarded`。撤权走 `authority_changed`，由结算使相关意图失效。两者都立即收回回报资格，但**不释放写入资格**，要等确认进程结束。

## 6 领取、回报与恢复

### 6.1 领取

先调用 `settle()`。然后在一个事务里从最早的 `open` 意图开始检查，通过第一个就写入 `runs`。

1. 当前派工模式是 `ledger`。
2. 资格函数对最新状态判定为生效，不使用之前的检查结果。分支在当前目标修订和问题版本下有绑定。
3. 执行器已登记、空闲，且编号没有换过主体。同一编号先后指向不同的人时，无法判断历史贡献，不派。
4. 没有相关的未核对运行，即结果未知，或已 `void` 但未确认结束：
   - 它有写入权限时，全项目停止新的工作区读写，并停止该目标的所有派工。
   - 它没有写入权限时，停止同一问题及依赖它的问题，换分支也不能绕过。无关问题继续。
5. 工作区没有冲突，见下表。需要写入时，该目标还不能有待定的写入结果。
6. 对抗审阅者的实际主体不在候选的贡献者中，且候选的 `lineage_complete` 为 1。
7. 次数满足 5.7 的条件。

| 要领取的 | 已有未结束的写入 | 已有进行中的读取 | 已有失联的读取 |
| --- | --- | --- | --- |
| 写入 | 等 | 等 | 可以 |
| 读取 | 等 | 可以 | 可以 |
| 只用冻结副本 | 可以 | 可以 | 可以 |

未结束的写入包括失联和已 `void` 未确认的，它可能还在改文件。失联的读取改不了文件，所以不挡写入，但它看到的内容可能已被后来的写入打乱：核对时即使找回回报，只要期间领取过写入，就记为 `rejected`，原因 `workspace_changed`。

没通过的意图保持 `open`。数据库另有约束兜底：派工模式、工作区互斥、一个意图一次运行、一个执行器一个进行中的运行。

### 6.2 回报

**每次运行只有一个结束事件**，编号为 `run:<id>`，可以是回报、失败或人工核对。结束运行、保存快照与贡献者、送入 B10、结算、登记下一步和结果都在 5.2 的同一事务里。提交前，其他连接看到的写入资格仍被占用。同内容重投返回原结果，不同内容进 `quarantine`。

`report` 和 `fail` 的前提是适配器已确认进程结束。超时但不能确认时，改用 `lost(runId)` 标为 `unknown`。

回报只有这些字段：`snapshot`（新快照和观察到的基准）、`record`（执行记录）、`text`、`verdict`、`model`、`usage`，其他一律丢弃。只有用途为 `work` 的运行可以交快照。

处理顺序：

1. 运行已 `void`：回报原文存进事件，只写 `ended_at`，不保存快照和观察，不改变目标状态。
2. 保存快照、贡献者和观察，结束本次运行。
3. 结算，用资格函数决定这次回报的去向。

| 判定 | `runs.applied` | 去向 |
| --- | --- | --- |
| 生效 | `applied`，没有内容要送则为 `none` | 送入 B10 |
| 生效，但 B10 拒绝 | `rejected`，记原因 | 快照和观察照存，不进入目标状态 |
| 执行记录不合格，且未作废 | `rejected`，记原因 | 不等阻塞解除，直接拒绝 |
| 待定 | `pending` | 快照和观察照存，不送 B10。以后每次结算都会再查 |
| 作废 | `discarded` | 只存档，意图改为 `stale`，同一工作可以重新登记 |

**先结束运行，再送 B10，顺序不能反。** 作者交出新候选会让验收问题升版，若先更新状态，作者自己的运行会被判为过期。

**待定期间**，该目标不再领取新的写入工作，避免旧候选补送时盖住新候选。有一种情形只能由用户放弃来解开：新登记的全局阻塞问题需要在新候选上检查，而新候选正因它待定。

作者的 `snapshot_observed` 只在意图声明产出最终候选时才送入 B10。分支快照只存账本。审阅回报存为 `review` 决定，不会让验收通过，是否满足交付由 B14 判定。

### 6.3 运行状态与恢复

| 状态 | 含义 | 写入运行是否仍占工作区 | 是否占用执行器 |
| --- | --- | --- | --- |
| `claimed` | 正在运行 | 是 | 是 |
| `reported`、`failed` | 已确认结束 | 否 | 否 |
| `void` | 已收回回报资格 | 是，直到写入 `ended_at` | 是，直到结束或失联 |
| `unknown` | 失联，结果未知 | 是，直到人工核对 | 否 |

`lost_at` 表示引擎已无法观察该进程，与“是否有回报资格”是两件事，所以单独成列。否则执行器失联后又领了别的工作时，取消目标会把两次运行都改为 `void`，违反执行器占用的唯一索引，取消本身失败。

启动时，在首次领取前调用 `recover()`：

- `claimed` 改为 `unknown`，`void` 保持不变，两者都写 `lost_at`，都不重派。
- 返回**所有** `ended_at` 为空的运行，包括以前遗留的。

`reconcile(userId, runId, 依据, 找回的回报?)` 在用户确认进程结束后处理失联的运行，每次留下决定和依据。**它是一次原子转换，没有中间状态**：

| 原状态 | 是否附回报 | 结果 |
| --- | --- | --- |
| `unknown` | 否 | `failed` |
| `unknown` | 是 | `reported`，`applied` 按 6.2 的表决定 |
| `void` | 都一样 | 仍为 `void`，只写 `ended_at`。回报存档，不恢复资格 |

核对与正常回报共用编号 `run:<id>`：重复核对返回原结果，内容不同则隔离，核对之后迟到的回报也会被隔离，不会再改状态。失联期间直接送来的 `report` 不处理，返回 `needs_reconcile`，原文存入 `quarantine`，核对时可以取用。

**重试**需要一条明确的 `retry` 决定，并新建意图。因此新运行必有新编号，原记录不变，重复投递同一意图也不会多跑一次。

### 6.4 新旧派工二选一

旧 `Store.claim()` 只看 `assignments`，不知道 `runs`。第二版让两套互相等待，仍漏掉“旧作者已取消但进程没结束”和“一边读、一边写”。现在同一时刻只允许一套派工，由触发器强制，旧程序同样受约束。

| 模式 | 旧派工 | 新运行 |
| --- | --- | --- |
| `legacy`（默认） | 与现在完全相同 | 插入 `runs` 一律报错，意图显示 `legacy_mode` |
| `ledger` | 变为 `claimed` 的更新被忽略，旧 `claim()` 返回 `undefined`，与“暂时没有可领的”相同。新建的旧任务留在队列里 | 按 6.1 领取 |

两种模式下都可以创建目标、答复和登记意图，只有领取受限。

**切换**是用户命令，带编号，可重投：

- **切到 `ledger`**：旧表没有 `queued`、`claimed`、`unknown` 的派工。用户确认旧引擎已停、旧进程已结束，并写明依据。旧表里状态为 `void` 且曾被领取的派工，没有“进程是否结束”的记录，所以逐个列给用户，确认的清单必须与当前一致。这份清单也会包含执行器报错后转人工的派工，因为现有运行时同样把它们改为 `void`。
- **切回 `legacy`**：没有未结束的运行。未领取的意图保留，等下次切换。

用户、依据和确认的清单都写入 `dispatch_log`。同一编号换了内容再送，存入 `quarantine`，因为切换属于整个项目，目标编号留空。触发器再查一遍两边的未结束记录，用户的确认则由 `Ledger` 核对。切换和两种领取都在 `BEGIN IMMEDIATE` 里，因此只有先后，没有交错。

**代价。** B12 合并两套之前，要用新账本派工，必须先清空旧队列。`ledger` 模式下，旧程序看起来只是空闲，不会说明原因。旧派工的 `unknown` 要在人工核对后调用现有的 `Store.fail()`，目前运行时没有暴露这个操作。B12 合并后取消这项限制。

### 6.5 等待原因与重启后的说明

`brief(goalId)` 只读返回：目标正文、最近的有效决定及依据、未解决的问题和正文、证据出处、待定结果、待核对的运行，以及每个 `open` 意图的等待原因。R02 用它检查“重启后能说清楚”。

等待原因每次现算，与领取用同一段代码，不缓存“已就绪”标记。同时有几个原因时只显示一个，判断顺序为：`legacy_mode`、`stale`、`ticket_paused`、`blocked`、`executor_unregistered`、`identity_changed`、`executor_busy`、`unresolved_run`、`workspace_busy`、`pending_result`、`not_independent`、`lineage_unknown`、`limit_reached`、`reserved`。每个意图单独判断，所以几个意图可能都显示 `ready`，但只有一个能拿到最后一次额度。

| 原因 | 恢复条件 |
| --- | --- |
| `ready` | 没有等待，可以领取 |
| `legacy_mode` | 切换到 `ledger` |
| `ticket_paused` | 关联的旧 Ticket 恢复 |
| `blocked` | 列出的阻塞问题得到解决 |
| `executor_unregistered`、`identity_changed` | 修正登记表 |
| `executor_busy`、`workspace_busy` | 指定的运行结束 |
| `unresolved_run` | 核对指定的运行 |
| `pending_result` | 阻塞解除后自动补送，或用户放弃 |
| `not_independent`、`lineage_unknown` | 换审阅者；换来源清楚的候选 |
| `reserved`、`limit_reached` | 用户提高上限 |
| `stale` | 不会恢复。例如 Ticket 刚取消、账本还没结算，下次结算时作废 |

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

- **继续用旧程序打开新库。** 旧程序看不到目标。`legacy` 模式下旧任务照常继续。`ledger` 模式下旧程序领不到工作，要先用新程序切回。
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
| L6 | | 领取后重开，分只读和写入两种 | 都标为 `unknown` 且不重派。只读时同一问题及其下游停止，换分支不能绕过，无关问题继续。写入时该目标停止派工，全项目停止工作区读写 |
| L7 | | 已确认失败后获准重试，回报数未变 | 新编号，原行不变，重投同一意图不新增运行 |
| L8 | 02 | 答复、修订、改口、撤权、取消与回报按各种顺序提交 | 按提交顺序裁决，过期答复不关闭新问题，不合资格的结果不改变状态，取消后不恢复 |
| L9 | 02 | 撤权或取消时写入者仍在运行 | 立即失去回报资格，确认结束前别人不能写 |
| L10 | | 领取前新登记全局阻塞 | 领取被拦下 |
| L11 | | 作者提交新候选 | 本次运行正常结束，其他依赖旧候选的意图失效 |
| L12 | 08 | 作者、共创者、归纳者、别名、登记表换过主体的执行器去审阅 | 全部拒绝 |
| L13 | 13、23 | 未修订时重交；只改阈值；连续修订两次；准则删除后重加；`reopen`；`reopen` 后再修订；候选或测量条件变化后变回；已注册问题的五种升版 | 第一种返回已有引用。第二、三种沿用原观察，观察仍是一条。其余拒绝，绕过 `Ledger` 直接插入也拒绝，新运行可以登记 |
| L14 | 07 | 撤回的观察换 `ref`、换问题版本再引用，或在原版本重交；转给另一问题；引用被拒绝的运行；问题升版后仍引用旧版本 | 全部拒绝。最后一种由 `Ledger` 拒绝，其余绕过 `Ledger` 也拒绝 |
| L15 | 10 | 换分支、换模式、重投事件 | 重开和修改次数不清零、不重复计 |
| L16 | 10 | 普通工作用尽次数，含失败、未知和取消 | 停止并显示 `reserved`，预留的复审和验收仍可领取 |
| L17 | | 目标修订后使用旧分支；跨修订的父分支 | 未重新绑定则拒绝 |
| L18 | 12、22 | 从头重放含创建、修订、测量、上限、补送、核对和取消的事件；逐列改动 `goals` 作对照 | 与 `goals` 每一列一致；任何一列被改动都能发现 |
| L19 | 01 | 未登记的用户；主体伪装成 `user:`；回报自带身份和批准字段 | 拒绝或丢弃，不产生授权 |
| L20 | | 用另一个工作区打开；经符号链接打开同一工作区 | 前者拒绝，后者可以 |
| L21 | 01、16 | 普通运行自称测过；未登记的适配器；同名检查一过一败，封装后被删掉失败项（条数或序号对不上）；序号有缺；运行或定义不符；没有记录；缺检查或多检查 | 不产生证据，整批拒绝；完整记录作对照，正常入账 |
| L21b | 16、25 | 适配器封装时只写通过项，条数也填 1，记录自洽 | **不在 B11 验收**，账本会接受。由 B14 用真实适配器核对完整输出 |
| L22 | 01 | 同一编号换目标重投；用户编号写成 `run:5` | 各目标独立处理，真实回报不受影响 |
| L23 | 02、17 | 领取后出现全局阻塞、持有或 Ticket 暂停，再回报。Ticket 暂停时 `startCheck` 仍为 `clear` | 状态不变，结果待定。解除后自动补送一次，再结算不写入 |
| L24 | 02、17 | 待定期间撤权、目标取消、Ticket 取消、用户放弃；已可生效时放弃；待定期间领取新写入 | 前四种改为 `discarded`；第五种拒绝；领取被拦下 |
| L25 | 03 | 回报事务的每个写入点分别注入失败，同时从另一连接观察；相同和冲突的回报重投 | 全部回滚，外部看不到写入资格释放。重投返回原结果，冲突隔离 |
| L26 | 04、18 | 失联后核对：无回报；找回回报；找回时有阻塞；撤权、修订或取消后找回。每条路径逐点注入失败，再重复核对、换内容核对、迟到回报 | 各一次转换落库，状态符合 6.3 的表。重复返回原结果，其余隔离，写入恢复 |
| L27 | 04 | 执行器失联后又领了别的工作，再取消目标 | 取消成功，两次运行都为 `void` |
| L28 | 05、20 | 两个不同检查；无关证据变化；清单重叠；换分支、席位或执行器；事实只登记部分检查；规格由 `{A}` 改为 `{A,B}` | 前者并存，中间几种不产生重复工作；部分检查登记不上，规格变化使问题升版 |
| L29 | 05、20 | `{A,B}` 失败、不齐或撤回后：不带重试、改小清单、原样重试、同一运行重试两次、重试再失败、重试因撤权作废 | 只有原样重试通过；第二次重试指向最近那次运行；作废的重试不占名额 |
| L30 | 06、19 | `legacy` 模式领取新运行；`ledger` 模式领取旧派工；带着各种未结束记录切换；`void` 未确认；重投和冲突的切换命令 | 两个方向都由数据库拦住；条件不足则拒绝并列出原因；记录含依据和清单 |
| L31 | 06、19 | 两个进程同时切换与领取，两个方向 | 恰好一个成功 |
| L32 | 07、24 | 同批同名检查一过一败，分 fact、hypothesis、acceptance；关闭后的相反证据；同名检查两种测量条件 | 前两种 `rejected`，验收为 `conflict`；相反证据派生 `conflict`；最后一种由 B10 拒绝作证据，观察都保存 |
| L33 | 08 | 两个共创者合并；共创建议引用另一份共创建议；来源不明的快照并入 | 贡献者齐全；拒绝独立复审。安排共创前能查到剩余人选 |
| L34 | 09 | 每种等待原因各构造一次 | `brief()` 给出对应原因和恢复条件，领取结果与之一致 |
| L35 | 10 | 两个连接争最后一次普通额度 | 恰好一个成功，另一个显示 `reserved` |
| L36 | 01、15 | 旧页面答复：修订先提交、答复先提交、只更新了修订号、缺少版本、规格变化但选项同名；接受后修订再精确重投；规格不变只改正文 | 过期和缺少的都拒绝并返回当前版本；精确重投返回原结果；只改正文拒绝 |
| L37 | 17 | 编号靠前的待定结果，要等靠后的生效才解除；新候选补送后，旧候选的检查待定。连锁的每个写入点注入失败 | 同一事件里都处理完，各一次；旧候选的检查不影响新状态；全部回滚 |
| L38 | 10、21 | 登记两个修改后都作废；首次回报前登记三个写入；领取后失败、作废；重试；跨版本；重新投入旧路径 | 未领取的不计，已领取的都计，重试不计，达到上限显示 `limit_reached` |
| L39 | 19 | 写入与读取的两种先后；只用冻结副本；失联的读取和写入；失联读取期间有过写入，再找回回报 | 符合 6.1 的表，绕过 `Ledger` 也被拒绝；最后一种为 `workspace_changed` |
| L40 | | 检查结果因 Ticket 暂停而待定，适配器撤回，Ticket 恢复，再领取其他工作。另测：旧版本观察撤回后再 `recite`；重复撤回 | 撤回时就变为 `discarded`，恢复后结算没有变化，其他工作照常领取；同一检查只能作为重试登记；`recite` 被拒绝；重复撤回返回原结果 |
| L41 | 27 | 绕过 `Ledger` 逐列改 `runs`、`intents`、`snapshots`，再走一遍全部合法更新 | 不可改的列全部拒绝，合法更新全部通过 |
| M1 | | 旧库迁移 | 旧任务和派工逐字段不变，新表为空，模式为 `legacy`，生成可打开的备份 |
| M2 | 11 | 备份后、取锁前由另一连接写入；一直有人写；迁移中断；备份失败 | 重做备份并包含新写入；三次后放弃；其余仍为旧格式，数据不变，可重试 |
| M3 | 06 | 迁移后用提交 `b7c3cf1` 的 `store.ts` 打开 | `legacy` 模式下旧任务照常，`ledger` 模式下领不到 |
| M4 | | 版本号高于程序 | 拒绝打开，不写入 |
| M5 | 11 | 迁移后继续写旧任务，再按第 7 节还原 | 备份后的写入丢失，其余检查通过，旧程序能继续 |

## 9 已做的验证

### 第四版的正式实现

两部分都已写完，在 `feat/b11-project-ledger` 分支。以下是作者自己的检查，**不是独立审阅**。独立审阅见[代码审阅](B11.md#代码审阅)，结论为返工，C1–C3 修复后[复查通过](B11.md#修复复查)；下表是修复之后的结果。环境同下，全程离线，只用临时目录和模拟数据。

| 检查 | 结果 |
| --- | --- |
| `npm run check` | 退出码 0，350 项通过，0 失败，0 跳过 |
| `npm run demo` | 退出码 0 |
| 其中 `test/ledger.test.ts` | 90 项 |
| 其中 `test/store.test.ts` | 22 项，原有 11 项未改 |
| 其中 `test/runtime.test.ts` | 46 项，文件未改 |

第 8 节的用例除 L21b 归 B14 外都有对应测试。两处的覆盖方式要说明：

- L4、L31、L35 用两个真实的独立进程，每种情形 5 轮，每轮恰好一个成功。没有要求双方都赢过。
- L32 “关闭后的相反证据”只在验收问题上测。fact 和 hypothesis 正常派工产生不了，见 5.5。

**改坏代码看测试能否发现。** 在临时副本里先后逐条改坏第二部分的约 70 处判断。第一轮近一半没被发现，说明测试有空缺，因此补了 13 项测试和若干断言，代码行为没有因此改动。补完后剩下没被发现的是两处等价或只在并发取消时才有区别的改动。

### 第三版的原型

作者写了一个一次性原型，未放入仓库。它从本文第 4 节直接提取建表语句，配合当前的 `store.ts`、`goal.ts` 和 `review.ts`，在临时目录运行。环境为 macOS，Node.js v22.17.0（项目要求的最低版本），SQLite 3.50.0。原型包含一个简化的 `Ledger`。**40 组检查全部通过**：第二版仍适用的 22 组，改用新接口后重跑，另加 18 组。

| 意见 | 反例 | 对照 | 结果 |
| --- | --- | --- | --- |
| 15 | 修订后旧页面提交、只改修订号、缺版本、规格变化但选项同名 | 新版本的答复；修订后精确重投 | 反例都以 `stale_version` 拒绝并返回当前版本，对照成立 |
| 16 | 漏交失败项等 5 种不合格记录，缺检查、多检查 | 同一批完整提交 | 反例没有任何引用，对照两条都入账 |
| 17 | Ticket 暂停而 `startCheck` 为 `clear`；两个待定结果连锁 | 恢复、取消两种走向；按编号只查一遍时，前一个仍被挡住 | 结果待定，恢复后只补送一次，取消后作废。连锁在同一事件里完成，9 个写入点逐点回滚 |
| 18 | 5 条核对路径，各自逐点注入失败 | 重复核对、换内容核对、迟到回报 | 都能落库，重复返回原结果，其余隔离 |
| 19 派工 | 旧派工 `queued`、`claimed`、`unknown`、`void` 四种情况下切换；绕过 `Ledger` 直接写 | 条件满足后切换、切回 | 触发器拦住前三种，`void` 必须确认。两个独立进程同时切换与领取，两个方向各 10 轮，从未同时成功，且双方都赢过 |
| 19 工作区 | 读写两种先后，直接插入 | 冻结副本；失联的读取 | 符合 6.1 的表 |
| 20 | `{A,B}` 失败、不齐、撤回后重试 | 已生效的重叠；部分检查 | 符合 5.4 |
| 21 | 两个作废的建议；首次回报前登记三个写入 | 重试不计；提高上限后恢复 | 前者不耗次数，后者第三个被拦下 |
| 22 | 逐列改动 `goals` | 含修订、测量、上限、连锁补送、核对、取消的历史 | 7 种改动都能发现，未改动时每一列一致 |
| 23 | 删除后重加、`reopen`、`reopen` 后修订、测量变回、候选变回，已注册问题 5 种升版 | 阈值修订一次、两次 | 反例都被 `Ledger` 和数据库分别拒绝，对照沿用同一条观察 |
| 24 | fact、hypothesis 同批相反 | acceptance 同批相反；沿用旧观察产生的相反证据 | 前者 `rejected`，后者 `conflict`。fact 关闭后的相反证据只用 B10 直接验证，因为正常派工产生不了 |

**第二版未验证、这次补上的**：两个独立进程同时答复和同时领取，10 轮每轮恰好一个成功；换工作区打开和版本号过高时拒绝，后者没有写入；关联旧 Ticket、登记表换主体、`lost()`；全部 15 种等待原因；带着 `-wal` 文件移动三个文件并还原。

**沿用第二版重跑的**：第一版表结构上的意见 06 复现；答复 10 个、作者回报 20 个、检查回报 15 个写入点逐点回滚；撤回、贡献者、预留额度、备份竞态、取消与失联等。

**现有测试**：在临时副本里让 `Store` 打开时一并建立第 4 节的表和触发器，保持默认的 `legacy` 模式，`test/store.test.ts` 11/11、`test/runtime.test.ts` 46/46 通过，测试文件未改。

**未验证：**

- 修复复查之后又给 L33 补了一行断言，没有再经独立审阅。
- C3 的夹具只固定旧版 `store.ts`；它引用的 `src/core/review.ts` 仍取当前文件，目前与 `b7c3cf1` 相同。以后若改 `review.ts`，要重新判断是否也需固定。
- `next` 只用测试里的固定建议，没有真实策略。运行时还没有接入 `Ledger`。
- Ticket 恢复用直接改写旧 Ticket 模拟，因为现有代码还没有恢复操作。
- 适配器是模拟数据，执行记录的真实性、执行前后核对工作区都没有验证。
- 没有验证断电时的落盘效果、大库的迁移耗时，以及备份文件损坏或磁盘写满。
- 还原演练在单进程里关闭连接后进行，没有演练停掉真实引擎和确认 `engine.lock`。
- 没有测量大量目标和事件下的耗时。每次领取都会先对所有进行中的目标做一次结算。

## 10 交给后续任务

| 任务 | 需要处理 |
| --- | --- |
| B12 | 运行时改用 `Ledger`，合并两套派工和恢复，取消 6.4 的二选一；旧 Ticket 恢复的操作和恢复后的编号，并在同一事务结算；丢弃的写入会在工作区留下改动，下一次写入前须核对工作区与候选，切换派工模式后也一样；R01 观察到两个状态目录可同时打开同一工作区，`project` 表防不住，需要按工作区真实路径加锁；读取历史清单时复核摘要 |
| B13 | 确认本人操作；每次显示问题时生成答复编号，并记下当时的修订、版本和选项；讨论进度写入账本 |
| B14、B15 | 真实检查、执行记录的真实性和最终就绪判定；是否需要复测已有结论；执行授权里的路径、接收方和时限；验证材料隔离 |
| E01、C01 | 实现 `next`；按已批准的规则自动回答取舍问题，账本目前没有这个写入入口；选择审阅人选；与 B10 一起确定次数单位和费用估计的来源 |

## 11 实施顺序与交接

两部分都已在 `feat/b11-project-ledger` 实现。原计划分两次提交：

1. 数据库封装、迁移、备份和派工模式，以及目标、事件、决定、意图的答复事务（L1–L3、L5、L17–L20、L22、L28、L30、L36、L41、M1–M5）。
2. 运行、领取、回报、恢复、观察、贡献者和额度（其余用例）。

实际合成一次提交。两部分交织在 `src/ledger.ts` 的同一批函数里，拆开会产生一个没有审阅过、也没有测试过的中间版本。

```text
任务编号 / 角色 / 本次基线：B11 / 设计作者 Claude Code / dev b7c3cf1，关键文件摘要见下
结论：第三版通过复审。代码审阅结论为返工，C1–C3 修复后复查通过
修改的文件：新增 src/ledger.ts、test/ledger.test.ts、test/fixtures/store-b7c3cf1.ts.txt、docs/reviews/B11-claude-r4.md；修改 src/store.ts、test/store.test.ts；docs/reviews/B11.md 追加第三轮审阅、代码审阅和修复复查
验收证据：见第 9 节
未验证项与风险：第 9 节末；6.4 的代价
下一位接手者及所需动作：KUN 决定何时合回 dev；之后由 B12 接入运行时
```

基线文件 SHA-256 前 12 位：`docs/architecture.md` `8e89a48173d8`，`docs/plan.md` `9bfb7e56e2b7`，`docs/reviews/B10-claude-r6.md` `51e042c33365`，`src/store.ts` `c00668f1a5c6`，`src/runtime.ts` `0b7846f2c329`，`src/core/goal.ts` `79ce77fddfaa`，第三版设计 `703680fd9c89`。
