# 用订阅额度让 Bridge 掌控 Agent Loop

2026-12-25 · 个人本地项目调研 · 基线 `dev@bbd2321` · [架构第八章](architecture.md#8-执行资源与可替换的-harness) · [现行执行协议](execution.md) · [客户端核验](native-clients.md)

**可以。首选验证 ChatGPT 套餐授权直连 Responses API。** 对符合条件的本地个人项目，OpenAI 把调用接口和费用来源分开了。Bridge 可以自己选择上下文、接收工具请求、批准或拒绝执行、记录观察，再决定是否发起下一次请求。无需个人 API Key，也无需启动 Codex。这个结论来自官方接口文档，未验证本机账号。下文的试验建议不改变 R03 范围，也不授予调用权限。

## 先看一次调用结束时，谁有权继续

| 渠道 | Bridge 能控制到哪一步 | 费用和边界 |
| --- | --- | --- |
| [ChatGPT 套餐 OAuth](#chatgpt-套餐直连) | 每次请求都由 Bridge 发起。只提供本地函数，工具由 Bridge 执行 | 需独立同意共享套餐额度。禁用额外点数，到限暂停 |
| [Claude Code 个人订阅](#claude-code) | 可让原版客户端交回一项建议。内部工具和重试要另验 | 按委托计数。另有部分套餐赠送的独立 API 额度 |
| [Antigravity 个人订阅](#google-antigravity) | 可交付一项独立审阅，让 Bridge 判断下一步 | 原版客户端仅作工具或子 Agent。不得充当外部循环的模型代理 |

判断标准是能否在每次本地动作前拒绝、在每次模型请求前停止，并从已核验的记录重建下一步。这里的“一步”指一次外部请求或一次本地动作，不声称能控制模型服务内部的计算。

## ChatGPT 套餐直连

**适用范围。** OpenAI 的 [接入示例](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) 明列本机运行的个人项目和开源应用。[快速入门](https://developers.openai.com/siwc/quickstart) 明列符合资格的 Plus 和 Pro 用户。按 Bridge 当前的个人本地用法可以试验，具体以所选账号、工作区、实际授权及返回的模型目录为准。付费产品或远程托管服务需另行核实准入条件。不能从 Codex 已登录推断 Bridge 已获权。

1. **单独授权。** 按 [注册和登录流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) 让用户在浏览器授权 Bridge，使用回环回调和 PKCE。核对身份、工作区及实际获授的权限，尤其是 `chatgpt.tokens.use.direct`。只有登录身份时禁止发推理请求。由隔离的凭证组件保管本应用的令牌，项目账本只存不含密钥的授权引用。绝不读取或复用 Codex 的登录文件。
2. **限定支出。** 按 [套餐共享设置](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) 核实个人账户禁止应用在套餐用完后使用点数，并设置 Bridge 每周可用比例。该比例限制应用可消耗的共享额度，不会为 Bridge 预留额度。点数开关可影响其他应用，不能替用户修改。无法确认费用边界时不启动。界面按 [官方要求](https://developers.openai.com/siwc/ui-ux-guidelines) 展示当前用量来源和管理入口。
3. **请求一次推理。** 依照 [模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) 用已授权账户的模型目录和公开的 `POST /v1/responses`。HTTP 请求设置 `store: false`、`stream: true`，每轮在 `input` 数组显式带上必需历史，不依赖 `previous_response_id`。按 [预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) 把本地函数放在命名空间内或通过 `additional_tools` 提供。首测关闭所有服务端工具，只暴露一个固定检查。
4. **由 Bridge 执行。** 收到 `response.completed` 后再解析完整的工具请求。按 [函数调用协议](https://developers.openai.com/api/docs/guides/function-calling) 核对调用 ID 和参数，检查当前授权、版本、次数和取消状态。仅在全部通过后运行登记的本地检查。保存真实结果，按需把相应调用和结果交回模型。完成事件只表示该次请求成功，不能据此验收目标。
5. **到限就停。** [预览接口](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) 不接受 `max_output_tokens` 和 `max_tool_calls`。Bridge 自行限制请求和实际执行次数，关闭自动重试，不承诺精确金额。按 [错误处理](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery) 区分中途额度错误、撤权、未完成和断流。拒绝部分参数，结果未知时先核对，不自动重发或切到付费渠道。平台目前不会主动通知应用断开连接，不能承诺即时感知远端撤销。Bridge 本地撤权须立即阻止下一步，远端失效一经确认就停用对应凭证。

**为什么不直接复用 Codex？** [官方集成说明](https://developers.openai.com/blog/codex-as-a-platform) 把 `codex exec`、SDK 和 app-server 定位为操作 Codex 自身工作流的接口。现有 [Codex 启动参数](../src/codex.ts#L265) 和 [参与者解析](../src/participants.ts) 可约束一次委托并拒绝异常事件。事后拒收无法撤销已发生的工具动作。想让 Bridge 在每步前作决定，直接走上述推理接口更容易验证。

## Claude Code

**个人订阅可以试做“每次只提一条建议”。** Anthropic 说明，用 Claude 套餐登录的 `claude -p` 和 Agent SDK 消耗订阅额度。个人试点限定为本人登录原版客户端，关闭 Usage Credits 并核对生效账户。第三方应用不可自行接入 Claude.ai 登录、代管凭证或代用户路由个人订阅请求。若对外提供产品，须另核商业条款。[订阅计费](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) · [额外用量](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) · [集成与认证](https://code.claude.com/docs/en/legal-and-compliance)

[现有适配器](../src/participants.ts)已请求结构化输出、禁用内置工具并关闭会话保存。仍须单独验证 MCP 和托管配置。`--tools ""` 不影响 MCP，`--strict-mcp-config` 仍可能保留内置服务。可测试追加 `--disallowedTools "mcp__*"`，检查实际可用工具及越权诱饵。即使设置 `--max-turns`，也只能约束客户端回合。结构化输出校验失败时 SDK 可能重新请求，不能把一次提案计作一次推理。[CLI 参数](https://code.claude.com/docs/en/cli-reference) · [结构化输出](https://code.claude.com/docs/en/agent-sdk/structured-outputs)

**若可接受单独配置 API Key，部分套餐有另一条路。** Claude Max、Ultra 每月分别含 100、200 美元 API 额度，Team 按席汇总，Pro 不含。符合资格后可关联 Console 组织领取，无需绑卡。组织没有其他余额且未开自动充值时，额度用完请求会停止。Bridge 可用 Messages API 只提供客户端工具，逐次检查工具请求、自行执行并决定是否返回观察。此通道须单独授权并核验组织计费，不能从 CLI 自动切入。[套餐所含 API 额度](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans) · [客户端工具](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview)

## Google Antigravity

**保留原生子任务，排除通用推理代理。** Google 允许其他 Harness 通过 `agy -p` 等受支持的接口调用原版 Antigravity 作为工具或子 Agent，明确禁止将其改作外部 Agent Loop 的原始模型代理。Bridge 可委托它审阅一份冻结方案并返回反例。不要循环发送通用工具列表和观察，要求它充当 Bridge 每步推理的模型后端。即便使用原版 CLI 并返回 JSON，这条限制仍适用。[附加条款第 6 条](https://antigravity.google/terms/) · [第三方工具与非交互模式问答](https://antigravity.google/docs/faq/)

[现有适配器](../src/participants.ts)设置了 `useG1Credits: false`，联调前仍需确认使用个人套餐、关闭超额扣点、核验有效权限。退出码 0 只说明客户端成功给出回答，检查是否完成仍需核对证据。[CLI 点数设置](https://antigravity.google/docs/cli/credits/) · [套餐与超额用量](https://antigravity.google/docs/plans/) · [非交互权限](https://antigravity.google/docs/cli/headless/)

Google AI Ultra 另有第三方推理试点，官方列出的期限截至 2027-01-09。名单包括 Pi，未包括 Bridge。不能以接入 Pi 为由转用其资格。Google AI Pro、Ultra 的月度云抵扣额需关联付费 API key，可能继续消耗付费余额，不纳入默认的无额外收费路径。[试点名单与限制](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) · [云抵扣额与计费](https://aistudio.google.com/docs/google-ai-plans)

## 对 Bridge 的最小改动建议

[架构第八章](architecture.md#四种资源和两种执行模式) 已区分 Model 和 Agent。把“谁控制循环”和“使用哪个额度”分别登记即可。建议给 [执行协议](execution.md) 补一个经用户直接授权的订阅推理通道，和原生客户端登录、按量 API Key 分开检查与撤销。授权给 Bridge 的 OAuth 凭证只用于对应账户和项目获准的请求。保留禁止提取原生凭证的规则。此处仅提议，未变更协议。

现有 [Executor.run](../src/core/executor.ts) 交回的是整项 [Result](../src/core/review.ts)。建议先单独验证一次推理请求与一次工具请求的边界，避免把工具建议当成审阅通过。若要接入运行时，再提交契约差异和恢复用例。已有 [B09 审阅记录](reviews/B09.md) 显示预检与实际启动可能不一致，取消后也可能采纳迟到结果。新通道须把账户、权限、预算和取消检查绑定到实际请求，在执行工具和写入观察前再检查一次。

### 最小验证方案

以 [退款样例](../examples/probe.ts) 为例，限定最多两次模型请求、一次本地只读检查。先用模拟流验证，另获同意并确认账户费用设置后，才用合成数据做真实试验。固定规则能直接查出的事实仍由程序直接检查。这里增加模型请求只为验证控制权。

1. 首轮只提供 `refunds` 检查，模型只能请求已登记的检查或说明缺口。Bridge 核对已冻结的样例、候选版本和授权，不接受模型传入路径或命令。
2. Bridge 用 [可信检查](../src/probe.ts) 对比 R2 的导出金额 25 与账本金额 20，保存差异。此时主动重启，再从已提交的观察重建上下文，不能重复查账。
3. 第二轮让模型解释差异。假如它声称“通过”，引擎仍要以检查失败为准，禁止交付。保留请求次数、实际执行次数、授权引用和证据版本，排除令牌和私人会话。

| 另行注入的失败 | 验收条件 |
| --- | --- |
| 只有身份登录、账号变更、费用状态不明 | 新推理请求为零 |
| 越权工具、同轮请求多个动作、流中断或中途到限 | 本轮不执行工具。额度不足时暂停，结果未知时按协议核对 |
| 已撤权、取消后回报、重复调用 ID、版本已变 | 不执行新动作，不用迟到结论推进目标 |
| 检查完成前崩溃，执行结果未确认 | 按 [恢复协议](execution.md#接回答复与恢复) 停止并核对，禁止假定成功或自动重试 |

**证据边界。** 本次只核对公开资料、源码与离线基线。现有演示能展示程序纠正模拟参与者的错误判断，尚未验证上述 OAuth 登录、订阅扣量、工具往返、断流或跨重启续接。真实试验需单独记录账号资格、模型目录、权限和套餐用量变化。不会据此把 R03 标记为通过。
