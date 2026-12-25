# B12 接回答复与恢复 · 设计第一版

2026-12-24 · 作者 Claude Code · **待审阅，尚未写正式代码** · 任务见 `docs/plan.md` 第一阶段 · 基线 `dev` e67add0 · 前置设计 `docs/reviews/B11-claude-r4.md`（下称 r4）

**结论。** 运行时同时推进两类工作：目标走 B11 账本，旧 Ticket 保留为交叉审阅子流程。两类工作共用一把工作区锁、一次启动恢复和一个人工核对入口，取消“新旧派工二选一”。遇到争议或失败时，引擎自动登记一个有固定选项的问题。用户答复后，下一步在同一事务里登记，提交后立即唤醒，重启后仍只领取一次。

**完成后能看到什么。** 作者交稿，审阅者有异议，Bridge 提出一个问题。用户选一次，中途重启，作者带着这个决定继续改，审阅者复审。同一答复再送一次，不会多出一份工作。全程不用人转述。

**不做什么。** 不接真实客户端，不改网页和讨论，不自动选择协作模式，不判定最终交付。它们分别属于 B13、B14、B15 和 C01。

## 1 现状与缺口

| 编号 | 现状 | 本设计的处理 |
| --- | --- | --- |
| H1 | `Runtime` 只认识 Ticket，账本没有任何调用方 | 第 3 节 |
| H2 | 审阅争议只存成一条 `review` 决定，不产生问题。用户要自己登记问题才能答复，等于人工转述 | 第 4 节 |
| H3 | B10 不允许非用户登记会阻塞的问题（`impact` 不为 `none` 时返回 `not_authorized`） | 引擎登记 `impact: none` 的问题，后续工作用 `requires` 引用它。不改 B10 |
| H4 | Ticket 进入 `needs_human` 后没有恢复操作，停下的原因只是一段文字 | 第 5 节 |
| H5 | 派工编号是“任务号/回报数+1”。没有回报的失败会得到旧编号，入队时被忽略，永远派不出去 | 第 5 节 |
| H6 | 旧派工转为 `void` 后，看不出进程是否结束 | 第 6 节，增加结束时间 |
| H7 | 失联的旧作者不挡别的任务写工作区，与架构“未查清前不释放写入资格”相反。4 项现有测试正是这样断言的 | 按架构改，见第 6 节和第 10 节 |
| H8 | 两个状态目录可以同时打开同一工作区 | 第 6 节，按工作区加锁 |
| H9 | 失败或丢弃的写入会把改动留在工作区。清单只存摘要，Bridge 没有内容可还原 | 第 7 节，核对后等待，不自动改文件 |
| H10 | 读取历史清单只比对编号，不重算摘要（R01 观察项） | `#load` 用 `sealManifest` 重算编号，不符则停 |

**对先前说法的更正。** B11 交接时提醒“第一次启动 Bridge 会升级真实数据库”。核对后，仓库里只有演示和测试会调用 `Runtime.start`，命令行和网页都不打开 `bridge.db`，仓库目录下也没有这个文件。所以目前日常使用不会触发升级。没有检查仓库以外的目录。

## 2 三种做法

| 做法 | 好处 | 代价 |
| --- | --- | --- |
| **A 两类工作，共用一把锁（采用）** | R01 验收过的 Ticket 规则保留，目标直接用 B11 的规则。改动集中在锁、恢复和答复 | 仍有两张执行记录表，需要一个视图统一判断谁占着工作区 |
| B 全部改走账本，Ticket 只读存档 | 只剩一套记录 | 要重写运行时的 Ticket 流程，R01 和 B04 的结论都得重新验收。Ticket 的验收条件是自由文字，换成 B10 准则会改变含义 |
| C 保留二选一，只在账本模式下跑目标 | 改动最小 | 不满足 r4 第 10 节“取消二选一”。一个未了结的旧任务就会挡住所有目标 |

以后若要走向 B，可以在 R03 之后让 Ticket 停止新建，不影响本设计。

## 3 运行时怎样推进

### 3.1 入口

`Runtime.start` 增加可选的 `project`。不传时只处理 Ticket，现有调用方不用改。

```ts
interface ProjectOptions {
  readonly users: readonly string[]
  // 每个执行器的实际主体；checks 只给检查适配器
  readonly principals: Readonly<Record<string, string>>
  readonly checkers?: readonly Checker[]
  // 按 policyVersion 查找。目标用创建时固定的版本，找不到就只等待，不换策略
  readonly policies: Readonly<Record<string, Policy>>
  readonly policyVersion: string
  // 为 true 时，启动、答复和回报之后自动继续
  readonly auto?: boolean
}
interface Policy {
  next(view: View): readonly Proposal[]
  ask(ended: Ended): readonly Ask[]
}
interface Checker { readonly id: string; readonly checks: readonly string[]
  run(claim: Claim, workspace: string, signal: AbortSignal): Promise<CheckRecord> }
```

| 方法 | 作用 |
| --- | --- |
| `createGoal(userId, commandId, …)` | 引擎给工作区生成基线快照，再送 `create` |
| `command(userId, commandId, command)` | 转给账本，提交后终止被作废的运行，再唤醒 |
| `resume(userId, commandId, …)` | 恢复 Ticket，见第 5 节 |
| `reconcile(userId, target, basis)` | 确认一个失联的运行或派工已经结束，见第 6 节 |
| `brief(goalId?)` | 账本的 `brief`，加上工作区不符和旧派工占用这两类等待 |
| `step()`、`drain()` | 保留。`step()` 的结果增加目标运行的几种状态 |

**重投 `createGoal`。** 基线由引擎现场生成，工作区变过以后，同一命令再送会得到不同基线，从而被当成冲突。所以目标已存在时，取账本记录的基线来比对，精确重投仍返回原结果。

### 3.2 一步做什么

1. 有可领取的 Ticket 派工就先做它。Ticket 有修改上限，数量有限，不会长期挡住目标。
2. 否则调用 `ledger.settle()`，再用新增的只读方法 `ready()` 按顺序列出当前可领取的意图。
3. 需要接触工作区的意图，先核对工作区与它的输入快照。不符就跳过，不领取，也不消耗次数，并记为等待 `workspace_changed`，附上有差异的路径。
4. 用 `claim(owner, { intentId })` 领取。它在写锁里重新判断全部条件，第 2、3 步之后情况有变就领不到。
5. 执行，见 3.3。结束后回到第 1 步。

同一时刻仍只执行一项工作。核对与领取之间如果有人改文件，与现在的 Ticket 流程一样无法完全排除，执行后的快照核对会再查一次。

### 3.3 执行一次目标运行

| 用途 | 交给执行者 | 收回后 |
| --- | --- | --- |
| 写候选 | `role: author`，目标、准则、有效决定、上次审阅意见、上一版 | 引擎自己生成快照。没有改动、内容与本目标任一旧候选相同、证据不在快照内，都按失败处理。随后回报 `snapshot` |
| 独立审阅 | `role: reviewer`，目标、准则、有效决定、候选快照。不含作者说明 | 审阅前后各核对一次候选。回报 `verdict` 和文字 |
| 检查 | `Checker` 收到 `Claim` | 执行前后核对工作区，回报 `CheckRecord` |

- 执行器抛错或返回无效内容：`ledger.fail`，原因只留类别，不含路径和提示词。
- 执行器抛出 `Unconfirmed`，表示无法确认进程已结束：`ledger.lost`，等人核对。
- 引擎在执行中关闭：不回报，下次启动标为未知。
- 首版只支持上面三种。策略提出其他用途时，运行时不执行，等待原因为 `unsupported`。

### 3.4 唤醒

答复、回报、恢复和核对提交之后调用 `wake()`。它只设一个标记，已在运行就不重复启动，所以连续多个事件只触发一轮。没有定时器和心跳，没有可做的工作就停下，执行器零调用。

撤权、取消和重开不排队，提交后立即对返回的 `terminate` 发出终止信号。写入资格仍要等执行器返回才释放。

### 3.5 首版策略

新增 `src/policy.ts`，纯函数，固定绑定一位作者、一位审阅者和若干检查器。从上到下取第一条符合的：

| 情况 | 提议 |
| --- | --- |
| 有未解决的事实或假设，且检查器能查全 | 检查。这一条不受其他未完成工作影响，否则阻塞问题和等它的工作会互相等待 |
| 还有未完成的意图，或引擎提的问题没答 | 不提议 |
| 最近一次答复是“停止” | 不提议 |
| 最近一次运行失败，用户选了“再试” | 同时提议带 `retryOf` 的重试和一份普通工作。目标没变时账本只接受前者，变了则只接受后者 |
| 没有候选 | 写候选 |
| 当前候选缺客观检查 | 检查 |
| 检查未通过 | 修改，附检查结果 |
| 当前候选没有审阅 | 独立审阅 |
| 审阅要求修改，或争议答复为“按意见修改” | 修改，附审阅意见 |
| 争议答复为“再审一次” | 再审，`requires` 指向这个答复 |
| 只差用户主观确认 | 不提议，`brief` 列出缺口 |

除重试外，每份工作的 `requires` 都包含当前全部已答的取舍问题。用户改口后问题升版，按旧决定开工的运行随即作废，不会交回过时的结果。重试必须与原工作相同，不能加新的 `requires`，所以保留原来的。

分支编号在全项目唯一，用 `<目标编号>:main`。

## 4 自动提问与答复

运行结束并结算后，账本调用注入的纯函数 `ask`。返回的问题在同一事务里登记，编号为 `ask:<运行编号>.<序号>`，登记者是 `engine`，类型是取舍，`impact` 为 `none`。运行只结束一次，所以重投回报不会重复提问。

| 停下的原因 | 程序怎样判断 | 给用户的选项 | 不允许的捷径 |
| --- | --- | --- | --- |
| 可裁决争议 | 审阅 `verdict` 为 `dispute` | 按意见修改、再审一次、停止 | 不能直接判通过。独立审阅不能由答复代替 |
| 执行者提出取舍 | `blocked` 且附选项 | 执行者列出的选项，加“都不选，停止” | 选项文字标明由执行者提出，不能授予权限 |
| 额度不足 | `blocked`，类别 `quota` | 已恢复再试、停止 | 不换通道，不自动重试 |
| 权限不足 | `blocked`，类别 `permission` | 已处理再试、停止 | 答复不改授权。需要的授权仍要用 `authority` 命令给出 |
| 执行失败 | 执行器报错、快照或证据不合格、回报被拒 | 再试一次、停止 | 重试生成新的运行编号，照常计入总次数 |
| 结果未知 | 失联或重启 | 先确认进程已结束，再出现“再试一次” | 核对之前不提问，也不派工 |
| 次数用完 | 账本的 `limit_reached`、`reserved` | 不提问，`brief` 说明要提高哪项上限 | 普通答复不能增加次数 |

执行者自拟的问题每次最多 3 个，每个 2 到 5 个选项，超出长度或格式不符按无效回报处理。

**答复与登记下一步**完全使用 r4 5.2 的事务。答复后，`next` 看到选择并提出下一步。写入后、登记前失败则整笔回滚。提交后重启，由启动时的唤醒接上。

**决定怎样到达执行者。** `Work` 增加 `decisions`，内容在领取后从账本现取：问题正文、所选项和决定编号。审阅者也能看到，因为它们是约束，不是作者的辩护。

## 5 Ticket 的停止与恢复

### 5.1 停在哪一步

`needs_human` 增加可选字段 `stop`，记录停下时的阶段和类别。旧 Ticket 没有这个字段，阶段用历史回报重放得出，类别一律按最严格的“失败，需确认已结束”处理。

### 5.2 恢复操作

```ts
type Ruling =
  | { readonly act: 'retry', readonly note?: string }          // 同一阶段再做一次
  | { readonly act: 'rework', readonly note?: string, readonly maxRevisions?: number }
  | { readonly act: 'review_again', readonly note?: string }
export function resume(ticket: Ticket, ruling: Ruling): Ticket
```

| 停下的类别 | 可用操作 | 计数 |
| --- | --- | --- |
| 争议 | `rework`、`review_again` | `rework` 计一次修改 |
| 修改次数用完 | `rework`，且必须同时给出更高的 `maxRevisions` | 计一次修改。只能提高，不能清零 |
| 执行者受阻、失败、材料被改动 | `retry` | 不计修改 |
| 未知 | 先 `reconcile`，再 `retry` | 不计修改 |
| 已取消 | 无 | 取消是终态 |

- 命令要带用户看到的 Ticket 版本。版本不同就拒绝，并返回当前内容。
- `note` 以 `ruling` 字段交给下一位执行者，标明来自用户。
- 争议和次数用完时，不提供“直接通过”。
- 恢复 Ticket 不改变目标的授权、次数和其他等待条件。

**新编号。** 每次恢复在 Ticket 里追加一条裁决。派工编号为“任务号/回报数+1”，如果当前回报数下已有 n 次恢复，再加后缀 `.n`，例如 `t/2`、`t/2.1`。没有恢复过的 Ticket 编号不变。最后一个斜线之后只会是数字和点，不同任务不会撞号。

### 5.3 同一事务结算

恢复、取消、转人工、接受回报都会改变 Ticket，关联它的意图要跟着结算。`Database` 新增 `atomic(body)`：外层一个事务，内层 `Store` 和 `Ledger` 各自的 `tx` 变成保存点，任何一处抛错全部回滚。普通 `tx` 仍拒绝嵌套，现有测试不受影响。

运行时在一个 `atomic` 里先写 Ticket，再调用 `ledger.settle()`。提交之后才终止进程和唤醒。

## 6 一把锁、一次恢复

### 6.1 数据库格式 2

```sql
-- 不再区分派工模式。dispatch_log 保留为历史记录，不再写入
DROP TRIGGER dispatch_switch; DROP TRIGGER assignments_gate; DROP TRIGGER runs_gate; DROP VIEW dispatch;
ALTER TABLE assignments ADD COLUMN access TEXT CHECK (access IN ('read','write'));
ALTER TABLE assignments ADD COLUMN ended_at INTEGER;
-- 所有可能还在动工作区的执行，不论来自哪张表
CREATE VIEW occupancy AS
  SELECT 'run' AS source, CAST(id AS TEXT) AS id, access, lost_at IS NULL AS watched
    FROM runs WHERE ended_at IS NULL
  UNION ALL
  SELECT 'assignment', id, COALESCE(access, 'write'), status = 'claimed' FROM assignments
    WHERE claimed_at IS NOT NULL AND ended_at IS NULL AND status IN ('claimed','unknown','void');
CREATE TRIGGER runs_gate BEFORE INSERT ON runs BEGIN
  SELECT RAISE(ABORT, 'workspace busy') WHERE EXISTS (SELECT 1 FROM occupancy
    WHERE (NEW.access <> 'none' AND access = 'write') OR (NEW.access = 'write' AND access = 'read' AND watched));
END;
CREATE TRIGGER assignments_gate BEFORE UPDATE OF status ON assignments
WHEN NEW.status = 'claimed' AND OLD.status <> 'claimed' AND EXISTS (SELECT 1 FROM occupancy
  WHERE (access = 'write' AND (source = 'run' OR NOT watched))
     OR (source = 'run' AND COALESCE(NEW.access, 'write') = 'write' AND watched))
BEGIN SELECT RAISE(IGNORE); END;
-- 用户对 Ticket 的裁决和核对，只追加
CREATE TABLE rulings (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id), ticket_version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('resume','reconcile')), principal TEXT NOT NULL,
  body TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER rulings_no_update BEFORE UPDATE ON rulings BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER rulings_no_delete BEFORE DELETE ON rulings BEGIN SELECT RAISE(ABORT, 'append only'); END;
```

- **谁挡谁。** 目标的运行与任何未结束的写入互斥。Ticket 派工与目标的运行互斥，也被失联的旧作者挡住。两个正常进行的 Ticket 派工之间，仍由运行时一次只做一项来保证，与现在相同，`Store` 单独使用时允许不同执行器并行领取。
- **记录结束。** 执行器返回后，无论结果是接受、转人工还是作废，都写 `ended_at`。
- **迁移。** 沿用 r4 第 7 节的备份、取锁、核对流程。0 可以直接到 2，1 到 2 同样先备份。旧派工没有 `access` 时按写入处理。曾领取、后来作废、又没有结束时间的旧派工，会作为待核对项列出，不会默认已结束。
- **旧程序。** B11 的程序会拒绝打开格式 2。更早的程序不看版本号，但仍受触发器约束，冲突时领不到工作。

账本相应去掉 `switchDispatch`、`dispatchMode`、`legacyUnconfirmed` 和等待原因 `legacy_mode`。`unresolved_run` 和 `workspace_busy` 增加占用者里的旧派工编号，否则账本会以为可以领取，再被触发器拒绝。

### 6.2 启动恢复

取得两把锁之后、首次领取之前，在一个 `atomic` 里依次执行 `store.recoverAndEscalate()`、`ledger.recover()`、`ledger.settle()`。任何一步失败则整体回滚，可以重做。随后唤醒。已就绪的意图按原执行器和原策略版本领取，不重新询问模型。

### 6.3 人工核对

`reconcile(userId, commandId, target, basis)` 用于用户确认进程已经结束：

| 对象 | 结果 |
| --- | --- |
| 未知的目标运行 | 账本 `reconcile`，不附回报，记为失败，随后按第 4 节提问 |
| 已作废、未确认结束的目标运行 | 只写结束时间 |
| 未知的 Ticket 派工 | 记为 `failed` 并写结束时间，Ticket 保持 `needs_human`，之后可以 `retry` |
| 已作废、未确认结束的 Ticket 派工 | 只写结束时间 |

B12 不接收找回的回报。写入运行失联后，工作区可能已被别的改动混入，无法证明内容属于谁。找回的文字回报留给 B15。

### 6.4 按工作区加锁

启动时除 `engine.lock` 外，再在工作区真实路径的上级目录建 `.<目录名>.bridge.lock`，内容和接管规则相同。符号链接指向同一目录时得到同一把锁。放在工作区外，所以不会进入快照。上级目录不可写时拒绝启动，并说明原因。

它不能发现一个工作区嵌在另一个里面的情况，写入已知限制。

## 7 留在工作区的改动

写入失败、被取消或失联后，工作区可能与任何快照都不同。Bridge 不还原、不删除，也不把这些内容算作谁的成果。

- 下一次需要工作区的领取之前核对，不符就等待并列出路径。
- 用户恢复文件后调用 `wake()` 或任一命令，重新核对。
- 想保留这些改动，就以当前工作区为基线新建目标或任务。首版不提供“就地接受”，因为来源说不清，会破坏独立审阅的判断。

## 8 改动范围

计划写的是 `src/core/review.ts`、`src/runtime.ts` 及测试。实际需要多改几个文件，请审阅者重点看是否都有必要。

| 文件 | 改动 | 原因 |
| --- | --- | --- |
| `src/runtime.ts` | 目标运行、唤醒、恢复、核对、工作区锁 | 计划内 |
| `src/core/review.ts` | `stop`、`resume`、新编号 | 计划内 |
| `src/core/executor.ts` | `Work` 增加可选的 `decisions`、`ruling`。新增 `Unconfirmed` 错误 | 共享契约。不加则决定到不了执行者 |
| `src/core/review.ts` 的 `Result` | `blocked` 增加可选的 `cause`、`asks` | 共享契约。不加则分不清额度、权限和取舍 |
| `src/dispatch.ts` | 校验并保留上述可选字段 | 现在会丢弃未知字段 |
| `src/store.ts` | 格式 2、`atomic`、结束时间、裁决 | 取消二选一必须改触发器 |
| `src/ledger.ts` | 去掉派工模式，增加 `ready`、按编号领取和 `ask` | r4 第 10 节 |
| `src/policy.ts` 新增 | 首版策略和提问 | 运行时需要一个真实的 `next` |
| `examples/resume.ts` 新增，`package.json` | 计划第一阶段的样例，加入 `npm run demo` | R02 需要可复现的样例 |

不改 `src/core/goal.ts`、`src/codex.ts`、讨论和网页。新增字段都是可选的，现有执行器照常工作。Codex 适配器暂不给出 `cause`，它的失败按普通“受阻”处理，由 B06 复核时补。

## 9 测试

均离线，用临时目录和模拟执行器。故障表指 `docs/plan.md` 的“必须保留的故障用例”。

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| N1 | 完整样例：交稿、争议、答复、提交后领取前重启、修改、复审通过 | 作者拿到决定。每份意图只运行一次 |
| N2 | 同一答复在重启前后各重投一次，另用新编号重复点击 | 决定、意图、执行器调用次数都不增加 |
| N3 | 答复事务的每个写入点注入失败 | 整体回滚，执行器零调用，重交成功 |
| N4 | 第 4 节每一种停止原因各一次 | 问题、选项与表一致，选“停止”后不再派工 |
| N5 | 答复与修订、改口、撤权、取消按不同顺序提交 | 过期答复拒绝，取消不恢复 |
| N6 | 按旧决定运行时用户改口 | 运行作废并收到终止信号，迟到回报不生效，新工作带新决定 |
| N7 | 作者失联后重启，再试图领取目标的写、读、纯文字工作和另一个 Ticket | 接触工作区的全部等待，核对后继续 |
| N8 | 已取消但未返回的作者，期间重启 | 仍占工作区，核对后释放 |
| N9 | 未知运行先答复再核对，或跳过核对直接 `retry` | 拒绝 |
| N10 | 失败留下改动，再试一次 | 等待并列出路径，不消耗次数。恢复文件后继续 |
| N11 | 目标的候选 A → B → A，跨重启 | 第三次按失败处理，不启动审阅 |
| N12 | 争议后要求“再审一次” | 审阅者独立性和候选版本照常检查，次数照计 |
| N13 | 连续十个事件，随后空闲 | 只触发一轮推进，空闲时执行器零调用 |
| N14 | 重启后换了策略版本或缺少旧策略 | 已登记的意图照常领取，不提出新工作 |
| N15 | 执行者返回伪造的批准、超长或过多的问题、未知类别 | 丢弃或按无效回报处理，不产生授权 |
| N16 | `createGoal` 之后工作区变化，再精确重投 | 返回原结果 |
| N17 | 次数用完后答复“再试” | 仍为 `limit_reached`，提高上限后继续 |
| T1 | Ticket 每一种停止类别乘以每一种恢复操作 | 只有 5.2 表中的组合通过 |
| T2 | 没有回报的失败恢复两次 | 编号为 `t/1`、`t/1.1`、`t/1.2`，各运行一次 |
| T3 | 从旧格式读出的 `needs_human`，覆盖全部可达历史 | 阶段正确，类别取最严格 |
| T4 | 旧版本恢复、重复恢复、同编号换内容 | 拒绝、返回原结果、记为冲突 |
| T5 | 恢复或取消 Ticket 时，关联意图结算的各写入点失败 | 两边一起回滚 |
| T6 | R01 四项的原有回归，再在恢复之后各测一遍 | 全部保持 |
| W1 | 两个状态目录、符号链接、强制结束后残留的锁 | 第二个被拒，残留的可以接管 |
| W2 | 两个进程同时领取 Ticket 和目标的写入 | 恰好一个成功 |
| M6 | 从格式 0、格式 1 迁移，含各种未结束的旧派工；中断后重来 | 逐行保留，有备份，待核对项列全 |
| M7 | 用 B11 和更早的程序打开格式 2 | 前者拒绝，后者冲突时领不到 |
| M8 | 历史清单正文被改、编号没改 | 停止，不使用 |

## 10 受影响的现有测试

350 项里需要改的分三类，其余不改就应通过。

| 类别 | 用例 | 改法 |
| --- | --- | --- |
| 被取消的功能 | `ledger.test.ts` 的 L30（4 项）、L31，L34 中的 `legacy_mode`；`store.test.ts` 的 M3 | 删除或改成格式 2 的等价要求 |
| 格式号 | `store.test.ts` 的 M1、M2、M4 | 断言的版本从 1 改为 2，场景不变 |
| **行为变化** | `runtime.test.ts` 三项：“an authoring run stranded by a crash…”“recovery leaves a cancelled ticket…”“a run in flight when the engine died…”；`store.test.ts` 的“a run claimed before a restart…” | 它们断言旧作者失联后，别的任务立刻继续写同一工作区。改为先等待，核对后继续 |

第三类改变了 B04 阶段接受过的行为。理由是[架构“暂停与恢复”](../architecture.md#暂停与恢复)要求未查清前不把写入资格交给下一位，且旧进程可能真的还在改文件。代价是引擎崩溃后，用户要确认一次，其他任务才会继续。

## 11 已做的验证

在 Mac 上的 Linux 环境（Node.js v22.24.0）用临时副本做了一次性原型，没有改仓库。

| 检查 | 结果 |
| --- | --- |
| 未改动副本的存储、运行时、账本、规则测试 | 215/215 通过 |
| 引擎登记 `impact: none` 的争议问题，答复，关闭重开，重投 | 答复前领不到工作，答复后登记一份修改。重开后重投返回原结果，意图总数不变，重放与当前状态一致 |
| 按答复开工后用户重开问题 | 运行立即变为 `void`，未确认结束前 Ticket 作者领不到工作，结束后可以 |
| Ticket 作者运行时领取目标的写入 | 被数据库拒绝。账本自己没有预先发现，因此第 6.1 节要求等待判断也看旧派工 |
| 外层事务里取消 Ticket 并结算，再抛错；只让内层抛错 | 前者全部回滚，后者只回滚内层 |
| 格式 1 含进行中派工的库升级到 2 | 数据保留，生成备份，该派工被视为占用。B11 程序拒绝打开 |
| 加上格式 2 和 `atomic` 后，跑现有存储、运行时、账本测试 | 142 项通过，16 项失败。失败项全部落在第 10 节的三类里：取消的功能 5 项，格式号 7 项，行为变化 4 项。原有的“拒绝嵌套事务”测试仍通过 |
| 用历史重放推断停止阶段 | 最多两次修改的全部 16 种停止都正确，但没有包含恢复之后再停下的历史 |
| 失败后同时提议重试和普通工作 | 目标未变时只登记重试，修订后只登记普通工作 |

**未验证。** 完整运行时流程、恢复操作与裁决记录、工作区锁、自动唤醒、强制结束引擎、真实客户端与子进程。原型只测了争议这一种自动提问。

## 12 请审阅者重点判断

1. 引擎用 `impact: none` 登记问题，靠 `requires` 和策略停住后续工作，有没有绕过它继续派工的路径。
2. 重试不带新的 `requires`。用户答“再试”后又改口时，已登记的重试不会自动作废，只能取消目标或等它结束。是否需要更严。
3. 两类工作只靠 `occupancy` 互斥，是否有漏掉的写入者。
4. Ticket 优先于目标，是否会造成实际的长期等待。
5. 第 8 节对共享契约的改动是否最小。

## 13 实施顺序与交接

1. `store.ts` 格式 2、`atomic`，`review.ts` 恢复和编号，对应 T、M 组。
2. `ledger.ts` 去掉二选一，增加提问和按编号领取。
3. `runtime.ts`、`policy.ts`、样例，对应 N、W 组。更新 `docs/execution.md`、`docs/plan.md` 和 README。

分支为 `feat/b12-ledger-runtime`，从 `dev` 拉出。每一步都能独立通过检查，优先分三次提交。旧版存储夹具仍引用当前的 `review.ts`，第一步要确认没有恢复过的 Ticket 行为不变，否则一并固定旧版 `review.ts`。

```text
任务编号 / 角色 / 本次基线：B12 / 设计作者 Claude Code / dev e67add0
结论：待审
修改的文件：无，仅本设计稿
验收证据：第 11 节，作者自测，不是独立审阅
未验证项与风险：第 11 节末，第 12 节
下一位接手者及所需动作：KUN 决定是否请 Codex 只读审阅设计
```

基线文件 SHA-256 前 12 位：`src/store.ts` `3ac9eba47f95`，`src/runtime.ts` `0b7846f2c329`，`src/ledger.ts` `0cd14e2ff165`，`src/dispatch.ts` `7865bde862d4`，`src/core/review.ts` `1c5d5431ae29`，`src/core/executor.ts` `1c6f3889200e`，`src/core/goal.ts` `79ce77fddfaa`，`docs/reviews/B11-claude-r4.md` `61ad2524867a`，`docs/plan.md` `798b7a61f904`。
