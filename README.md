# Bridge

Bridge 协调同一项目中的多个 Agent。目标是让你只交代一次需求。程序能查清的事实先验证，需要你取舍或授权时才提问。你回答后，下一位执行者应能带着决定和证据继续工作。

**当前处于开发阶段。** 2026-12-23 确定了[正式架构基线 v2.2](docs/architecture.md)。[四种协作模式](docs/collaboration.md)与[非线性探索](docs/architecture.md#非线性探索)已纳入设计，自动切换和分支探索尚未实现。首个产品里程碑是[一次跨客户端、可重启、无需人工转述的交接](docs/plan.md#产品验收)。目前还不能自动完成这条流程。

| 现在能做什么 | 验证边界 |
| --- | --- |
| [派工](src/dispatch.ts)、[快照](src/artifacts.ts)、[SQLite](src/store.ts)与[交叉审阅](src/runtime.ts) | [B04 修复通过离线复验](docs/reviews/B04.md#修订快照与交接)。重启时原子处理未知派工和转人工。[R01 独立验收通过](docs/reviews/R01.md#第二轮--r01-01-独立复验)：不能自审、旧版不能过审、阻塞不重试、取消后无新派工 |
| [目标与问题规则](src/core/goal.ts) | [B10 离线复审通过](docs/reviews/B10.md#实现第四轮与交接)。可区分开工阻塞与交付缺口，按证据和版本使过期结论失效。已由 B12 接入运行时 |
| [项目账本](src/ledger.ts)与[数据库升级](src/store.ts) | [B11 代码复查通过](docs/reviews/B11.md#修复复查)，350 项离线测试通过。答复、失效传播和登记下一步在同一事务里完成。B12 已把账本接入运行时，配置项目后可用，否则只处理原有审阅任务。**升级前必须先停掉旧程序**，步骤见[格式 2](docs/execution.md#升级到数据库格式-2)和[格式 3 升级说明](docs/execution.md#升级到数据库格式-3) |
| [可信检查](src/probe.ts)与[交付判定](src/readiness.ts) | [B14 已实现，代码审阅意见已处理](docs/reviews/B14.md#审阅后的交接)。Bridge 自己的程序读冻结样例，按登记的规格判断通过、不通过或得不出结论，不运行项目代码。交付判定只读地列出还差什么，不代替用户验收。只有离线证据，用法见[执行协议](docs/execution.md#可信检查与交付判定) |
| [多方讨论](src/discuss.ts)、[盲评](src/experiment.ts)和[本机网页](src/ui.ts) | 2026-12-22 曾以三个真实客户端完成一次讨论。B13 将讨论的进度、决定、确认和下一步写入[讨论账本](src/discussion-ledger.ts)（数据库格式 3），网页与终端读同一版本。[B13 独立离线复审通过](docs/reviews/B13.md#第八轮--codex-独立复审通过)，新入口尚未用真实客户端联调 |
| [跨客户端交接](src/handoff.ts)和[终端入口](src/handoff-cli.ts) | [B15 独立离线复审通过](docs/reviews/B15.md#第十轮--codex-独立复审通过)。模拟作者拉取任务、提问、提交候选，可信检查后由独立席位盲审。作者失联时，核对完成前不再派发写入任务。真实试点尚未启动 |
| [只读审阅](src/reviewers.ts)与[作者设计](docs/claude-author.md) | [B06 独立复审通过](docs/reviews/B06.md#第二十轮--codex-独立复审通过--2026-12-27)。已修复行号误认、截断行和目录清单误放行。真实审阅和隔离样例来自两次运行。真实自动作者、目标级验收与人工答复恢复尚未跑通，不默认使用付费 API |

**下一步**　[R02 离线验收通过](docs/reviews/R02.md)，[B14](docs/reviews/B14.md#审阅后的交接) 已实现并合入，[B09 独立复审通过](docs/reviews/B09.md#第四轮--codex-独立复审通过)，[B13 独立离线复审通过](docs/reviews/B13.md#第八轮--codex-独立复审通过)，B15 已完成[试点前联合验证](docs/plan.md#试点前联合验证)，B06 引用核验已通过独立复审，仓库 670 项离线测试通过。[B05 本轮核验报告通过独立复审](docs/reviews/B05.md#第八轮--codex-独立复审通过--2026-12-26)。已测的交互作者与自动审阅组合仍无法交接。进入 R03 前还需确定合格组合，取得 KUN 对项目、副本和接收方的明确授权，并复核所选通道的当次环境。路径选择 E01 与协作模式选择 C01 的正式实现排在 R03 之后。详见[开发顺序](docs/plan.md#开发顺序)。

## 先看一次交接

使用 Node.js 22.17 或更高版本。演示和测试只用 Node 内置功能，不读取账户、不调用模型。Node 22 可能提示 TypeScript 和 SQLite 支持仍处于实验阶段。

```sh
npm run demo
npm test
```

样例中，首版会员首页的按钮在窄屏上被截断。审阅者要求修改，作者提交第二版，复审后任务停在 `ready`，等待你验收。截图名称和判断都是测试数据。完整类型检查需先用 `npm ci --ignore-scripts` 安装开发依赖，再运行 `npm run check`。

## 让几个 Agent 讨论一个问题

`npm run demo` 包含模拟讨论，最后一段是[模拟跨客户端交接](examples/handoff.ts)。要用真实客户端，复制 [配置样例](examples/discuss.config.json) 到 `.bridge/discuss.json`，填入本机路径和费用确认，再按下面的命令操作。

```sh
npm run discuss -- "要不要加缓存？"          # 只预检，不调用模型
npm run discuss -- --live "要不要加缓存？"   # 真实调用，消耗订阅额度
```

费用确认绑定客户端的真实路径、版本和账户摘要。预检不可用时会显示本次检查到的这三项，只含账户摘要。核对官方账户设置后，把它们与确认时间写入 Claude、agy 的 `billing`。Codex 的确认记录也必须写同一真实路径。每次提问只能使用紧邻的那次检查，客户端在检查后变化就不发题。

加 `--review 材料文件` 时是审阅。审阅完成后不打印报告，先在网页或 `npm run experiment -- sheet <记录目录>` 打分。意见中含身份线索的审阅不能作为盲样，不生成打分表。

讨论记在 `.bridge/discussions.db`，`.bridge/discussions/` 下是导出的记录和报告。B13 之前的记录按原样只读。首次真实讨论已在 2026-12-22 完成。客户端原始输出另存于 `.bridge/raw/`，只用于本机排查，可能含账户信息。

在项目里讨论时，先用 `--project` 启动本机网页（见下一节），再让终端连到它显示的地址。讨论、决定与目标的问题都在项目的 `bridge.db` 里，引擎只启动一次，不自动派工：

```sh
npm run discuss -- --connect http://127.0.0.1:4870 --inbox                 # 等你回答的问题
npm run discuss -- --connect http://127.0.0.1:4870 --answer g@1/q@1 --choice cold
npm run discuss -- --connect http://127.0.0.1:4870 --live --goal g@1 "冷启动怎么量？"
```

## 本机查看与审阅

在当前工作区运行以下命令启动本机网页，终端会显示访问地址。查看已有结果不调用模型。真实讨论需要额外确认，会消耗订阅额度。

```sh
node --experimental-strip-types src/ui-cli.ts --no-open
node --experimental-strip-types src/ui-cli.ts --project examples/desk.ts   # 离线样例项目，见执行协议的“讨论接入账本”
```

| 要核对的内容 | 入口 |
| --- | --- |
| 现在按什么架构开发 | [正式基线](docs/architecture.md) · [现有执行协议](docs/execution.md) |
| 为什么这样选 | [协作模式裁决](docs/decisions.md#协作模式裁决) · [早期决定](docs/decisions.md#基线裁决) · [非线性探索讨论](docs/reviews/nonlinear-exploration.md) · [Claude 与 Gemini 的审阅及定向问答](docs/reviews/architecture-v2-dialogue.md) |
| 什么时候探索、共创、审阅或归纳 | [协作模式与切换规则](docs/collaboration.md) · [三方讨论与英文原文](docs/reviews/collaboration-modes.md) · 尚未实现自动切换 |
| 哪些任务可以领 | [任务依赖与文件范围](docs/plan.md) · [协作规则](AGENTS.md) |
| 怎样复核实现 | [运行时演示](examples/runtime.ts) · [运行时测试](test/runtime.test.ts) · [存储测试](test/store.test.ts) · [网页测试](test/ui.test.ts) |
| 研究方向与历史背景 | [原始愿景](docs/vision.md) · [研究假设](docs/research.md) · [五项盲评](docs/experiment-baseline.md) · [原架构](docs/architecture-v0.1.md) |
