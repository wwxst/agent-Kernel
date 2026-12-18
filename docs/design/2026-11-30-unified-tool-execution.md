# 专题二：统一工具执行机制（Tool System）

- 日期：2026-11-30
- 研究基线：`9cdb3c176cb6a0c069d447f5d322ce76868b0d50`
- 状态：已实施并验收（2026-11-30）。实施结果与取舍见 [ADR-0034](../../docs/adr/0034-tool-execution-is-bounded-and-ordered.md)，
  并发上限的实测数据见 [评测记录](../../eval/experiments/2026-11-30-tool-concurrency/README.md)。
  真实流式提前执行仍按第 5 节的硬门槛保持禁用。
- 目标：先完成自己的 Agent；在现有内核基础上提高速度、稳定性和可靠性。统一设计、按依赖分阶段实现，不分别重构。
- 非目标：重写 Agent Loop、增加复杂 Scheduler/事件总线、重新引入审批或沙箱、第三方运行时依赖、修改提示词及 ADR-0032、并行运行多个可写子 Agent、承诺跨崩溃的 exactly-once。

## 1. 研究证据与裁决

| 项目/基线 | 证据及做法 | 取舍 |
|---|---|---|
| Claude Code CLI 2.1.304（用户提供发布版提取资料，非官方开发仓库） | chunk-smbjjyps.js，class vs、getCompletedResults、getRemainingResults、discardAndAbortInFlight；nl 交错处理模型流和工具。单调用完成后调度；安全分类；取消宽限期。 | 吸收流式调度和状态管理；不照搬放弃等待即停止的语义，也不照搬可能乱序的交付。 |
| Codex CLI 39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c | [turn.rs](https://github.com/openai/codex/blob/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c/codex-rs/core/src/session/turn.rs)：OutputItemDone、FuturesOrdered；[parallel.rs](https://github.com/openai/codex/blob/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c/codex-rs/core/src/tools/parallel.rs)：读写锁、CancellationToken、finishes_on_cancellation。 | 有序收敛、取消清理；不复制完整 StepContext。 |
| DeepSeek Harness 841f76d | [batch.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d/packages/core/tools/src/batch.ts)：有界滚动池（默认 10）、独占屏障、取消后 drain、按序提交；[schema.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d/packages/core/tools/src/schema.ts)：不支持的约束明确拒绝。 | 采用屏障和有界并发、严格契约；不搬整个工具框架。 |
| Pi Agent a9ee7a3 | [agent-loop.ts](https://github.com/earendil-works/pi/blob/a9ee7a3/packages/agent/src/agent-loop.ts)：prepare/execute/finalize、Hook 后再检查取消、按序结果；[types.ts](https://github.com/earendil-works/pi/blob/a9ee7a3/packages/agent/src/types.ts)：signal、onUpdate。 | 采用轻量执行上下文；后置 Hook 不可改写真实结果。 |
| Gemini CLI 60f8082 | [scheduler.ts](https://github.com/google-gemini/gemini-cli/blob/60f8082/packages/core/src/scheduler/scheduler.ts)：状态机、连续可并发调用；[tools.ts](https://github.com/google-gemini/gemini-cli/blob/60f8082/packages/core/src/tools/tools.ts)：调用校验和取消。 | 采用必要状态，不引入审批和完整 Scheduler。 |

自己的代码：src/model/llm.ts:168-250,310-415（SSE 拼装和响应确认）；src/core/agent.ts:489-664（预算、重试、串行执行、配对）；src/core/run-state.ts:90-162（重复批次）；src/core/tool-registry.ts:70-205,268-319（Schema 子集、Hook、执行）；src/core/tool-hooks.ts:125-209（无超时）；src/cli.ts:630-680（单一 pendingImageId 等）；src/tools/workspace.ts:463-505,1273-1335（读图、进程取消）；src/core/tool-log.ts（同步日志 Hook）。以上为基线位置，后续行号会变化。

## 2. 不变量和旧决策

ADR-0002 错误折为明确结果、0004 零运行时依赖、0019 full-access、0020 Hook 位于 Registry、0027 后台任务生命周期、0029 上下文存档压缩、0030 整批重复检测、0031 工具准入、0033 结构化失败继续有效。ADR-0003 原串行策略在并发验收通过并启用后由新 ADR 替代；ADR-0012 流式只显示在当前 Chat Completions 路径继续有效。不能提前宣告 ADR 已替代。ADR-0032 冻结。

- 最后一个 Step 不提供或执行工具；整批超工具额度时全部 not run。已知 Token 预算达到上限时不执行；usage 缺失仍未知，不声称精确硬 Token 上限。
- 完整重复批次保护、有效等待豁免、计数按 Run 重置。只有完整执行批次参与重复判定。
- 已确认 assistant/tool_call_id 一对一；结果可以乱序完成，按原始顺序提交，所有未执行调用补 not run；禁止在批次尚未收敛时开始下一次模型请求。
- 模型和工具重试不得自动重放已经发生的副作用；不承诺跨进程崩溃 exactly-once。取消不撤回已经发生的修改。
- 工具清理未确认是 Session 安全故障：禁止再次启动工具，不用超时伪装停止。
- 并发仅保障本执行器内顺序，不能阻止其他程序或已启动的后台进程修改工作区。

## 3. 架构与职责

只新增一个核心协调模块 src/core/tool-executor.ts。Agent 仍拥有请求、完整批次准入、预算、重复检测、循环和结果提交；LLM 仍拥有协议解析；ToolExecutor 管理已准入调用的顺序、有界并发、取消、收敛；ToolRegistry 仍是单次执行权威入口（注册、校验、Hook、调用）；ToolHooks 保留三类事件；RunState 是唯一预算权威；SessionContext 是唯一模型历史写入路径，由 Agent 提交。界面只观察，不影响执行。无需另造预算系统、复杂依赖图、全局锁或事件总线。

工具接口方向：run(args, context)，context 包含 callId、signal，可选 reportProgress。安全分类是宿主可信元数据，不由模型提供；未知工具默认独占。concurrencySafe 与 earlyExecutionSafe 独立，后者默认 false。并发许可必须覆盖前置 Hook、工具、后置 Hook 及观察回调，不能仅判断工具名。内部调用身份需含 Run/Step/request attempt/原始位置或等价唯一标识；模型 wire callId 不要求跨请求全局唯一。

## 4. 统一生命周期（12 项）

1. 流式：当前 Chat Completions 只拼装/显示、完整确认才执行；标准和未来提前执行共用同一执行器，不引入两套系统。
2. 安全并发：连续的已验证安全调用组成有界池；遇到独占调用先 drain，再独占，再启动后续组。默认候选 4（测试 1/2/4/8 决定，未测不宣称最优）。read/grep/glob/ls 是候选，不是无条件授权；图片预览、Hook、共享状态需审计。write/edit/shell/shell-output/shell-kill/todo_write/run_subagent/未知工具独占。
3. 取消与超时：Session 退出信号、每次 Run 独立信号、工具级取消/超时；父信号向子传播，监听器和定时器必须释放。停止准入、通知已启动调用、等待清理、结算后才能开始新 Run；已有 Session 后台任务按 ADR-0027 的归属策略处理。
4. 参数校验：注册期拒绝未知校验关键字和非法 Schema；现有 type/required/嵌套对象数组保留，按需求增加 integer、enum、minimum/maximum、长度、数组项数、additionalProperties。描述等注释不当作校验。限制输入深度和大小，禁止默默忽略已声明的约束。strictArguments 兼容现有 Shell 子 Agent 包装（需同步改造而非全局硬改）。
5. Hook：前置失败/超时 fail-closed；后置失败/超时 fail-open，保留真实业务结果；前置返回后再检查取消。超时不等于任意 JS 被终止。同步阻塞无法靠定时器中断；对不合作且有副作用的 Hook 停止后续执行或隔离，不做无约束后台 Promise。保持 F-001 故障隔离。
6. 执行上下文：按调用传递信号、身份、进度，避免 Session 级 signal 被误当 Run 级。传递到 Workspace、子 Agent、Shell 和 Hook；不允许通过绕过 Registry 的路径运行。
7. 依赖：保留原始顺序的独占屏障；不引入推测性依赖图。
8. 结果：按原始 index 收敛；记录 started、settled、skipped 等内部状态，保持 isError/isWaiting 的原口径；结果确认后才写入历史。
9. 失败和清理：普通工具错误允许模型纠正；ProcessCleanupError 或清理未确认关闭准入；并发已启动任务需收敛，未启动补齐 not run；不能将已成功修改伪装为未执行。
10. 进度：通过调用身份发送有界、可丢弃的观察事件，不改变工具结果或历史；不能伪造百分比。TUI 图片、diff、结果必须按调用身份关联，不能继续只依赖单个 pendingImageId。
11. 大结果：工具源头限制输出、预览加归档/分页；复用 ContextArchive。避免截断后把不同真实结果误判为相同；未截断比较或可靠摘要。归档失败显式报告，内存和累计批次输出也需限额。
12. 预算及重复：整批准入保持；每个真正进入 Registry 的调用按现有计数口径计一次，not run 不计；失败请求 usage 按现有规则记账。收敛前不重发已执行调用。

## 5. 流式提前执行硬门槛（B-002）

Claude Messages 有 content_block_stop，Responses 有 output_item.done，而当前 Chat Completions 兼容流仅有增量与整轮结束语义。JSON 可解析、看到下一个 index 均不能证明调用已经最终确认。整批预算拒绝和真实提前执行存在根本冲突（剩 3 次额度、最终出现 5 个调用）。因此当前不启用真实提前执行，即使是只读；不冒充流式执行已交付。将来必须同时满足：
- 协议有明确单调用完成保证、校验 ID/index、最终响应与提前项一致；未知协议自动回标准模式。
- 明确批准独立的提前预算语义（预留、失败计费、重复批次、最终拒绝如何处理）；不能声称保留整批零执行又已启动只读工具。
- 仅无业务副作用、无未受控费用、Hook 安全、可取消和可丢弃结果的工具；不可跳过之前的独占屏障。
- 中断/截断/冲突时停止准入、收敛并记录真实消耗；不提交伪造 assistant 消息，不自动重放。
- 完成协议与故障测试后才启用；当前无满足这些条件的新协议，不为占位提前构建复杂适配层。

## 6. 阻塞项裁决

B-001：研究证据为用户资料库 CLI 2.1.304 提取代码及清单，非官方源码。研究可使用该证据，但不复制或提交其源代码。具体行为以独立实现和测试为准。
B-002：设计关闭（采用标准模式）；真实提前执行启用仍为硬门槛，不列入当前默认交付。
B-003：转入实现验收。没有真实测试或性能数据前不得称关闭。
新增风险：同步 Hook 无法强制停止、并发 UI 关联、后台 Shell/外部程序、调用身份跨 Step、结果截断导致重复误判；均纳入验收。

## 7. 实施顺序与验收

按同一设计逐步提交，禁止未测试的并发直接默认启用。先抽取执行协调基础，保持现有串行可观察行为；再统一调用上下文和 Run 取消、Schema/Hook；再迁移内置工具和 UI、启用经过审计的安全并发；再进度、输出治理；标准模式完整回归。提前执行另过第 5 节门槛。

测试（均待执行，不能把清单当作通过报告）：
- 单元：连续安全组并发、限额、独占屏障、顺序提交、未知工具默认独占；调用成功/失败/跳过/清理失败每个结果至多一次；observer 异常不改变真实结果。
- 取消：队列、前置 Hook、启动瞬间、运行中、后置 Hook、模型流、重试退避、子 Agent、Shell 进程树、Session 退出；未确认清理禁止继续；清理后同 Session 新 Run 可用；无悬挂监听器/定时器。
- Schema：嵌套、数值、整数、枚举、长度、未知约束、极深/大参数，合法原工具兼容；拒绝的调用不执行，保留错误结果。
- 流式：交错增量、可解析但未完成 JSON、重复 ID、截断、流错误、usage-only、重试；标准模式在完整确认之前零次调用；最后 Step、整批超限、重复第四批均零启动。
- 并发集成：图片预览及 diff 归属正确，后台任务不被误当普通读，父子 Agent 保持同步，Hook 安全分类、清理故障、结果顺序、错误配对。
- 结果：大输出内存上限、归档失败、截断提示、重复判定、Token 记账不伪造。
- 验收：npm 项目现有检查与全量回归；Linux/Windows/macOS CI；真实评测按仓库既有场景/配置对比同基线多轮，不能只用 mock 宣布质量达标。并发数 1/2/4/8 对比 p50/p95 耗时、CPU/内存峰值、实际 Token/成功率；默认数值由数据决定，质量下降或资源不可接受则回退串行。记录具体命令、环境、SHA、通过/失败/跳过与原始报告，不编造数值。
- 分支经 PR 和检查，不绕过主分支保护；ADR、行为契约、架构说明与实际实现同步更新（不是先宣告未来功能已上线）。

## 8. 交付边界

本文件记录获批方向与验收，不等于实现完成。若仅交付执行器基础或未跑完测试，PR 保持 draft 并明确未完成项；不能合并后宣布专题完成。当前重点是自有 Agent，不扩展其他客户端、MCP、提示词或下一专题。
