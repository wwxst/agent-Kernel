# 行为承诺与回归验证契约

设计注释是“为何如此”，测试证明“是否如此”。不要用注释行数代替验证覆盖率。

| 行为承诺 | 权威来源 | 验证入口 |
| --- | --- | --- |
| CLI 把 Windows CRLF 当作换行处理，孤立 CR 仍安全转义 | src/ui/cli-presenter.ts | test/cli-presenter.test.mjs |
| grep 不从文件末尾的 LF 造出不存在的一行，内部空行保留 | src/tools/grep-worker.ts | test/workspace.test.mjs |
| 字符数截断不切断 UTF-16 代理对 | src/protocol/text-boundaries.ts | test/project-instructions.test.mjs、test/workspace.test.mjs |
| 文件句柄短读不能损坏 BOM 或丢失剩余内容 | fillBuffer + readTextUpToHandle | test/workspace.test.mjs |
| 模型使用本次请求实际提供的工具定义，不信静态提示列举 | ToolRegistry.definitions | test/agent.test.mjs |
| 模型错误显示标题与修复建议不维护两套标题 | modelFailure | test/model-errors.test.mjs |
| TUI 不主动启用鼠标跟踪，但会过滤意外到达的 SGR 鼠标报告 | Tui 输入层 | test/tui.test.mjs + test/cli-pty.test.mjs |
| Shell 前台非零退出 / 超时 / 取消 = isError:true，内容原文不变；后台启动不是失败 | src/tools/workspace.ts | test/tool-registry.test.mjs + test/tool-hooks.test.mjs + test/tool-cancellation.test.mjs |
| 工具执行按模型原始调用顺序收敛；乱序完成不改变提交顺序；每个调用最多结算一次；批次没收敛不发下一次请求 | src/core/tool-executor.ts | test/tool-executor.test.mjs + test/tool-streaming-gate.test.mjs |
| 只有声明 `concurrencySafe` 的工具且 Hook 声明耐受时才并发；独占调用是屏障 | src/core/tool-executor.ts + src/core/tool-registry.ts + src/core/tool-hooks.ts | test/tool-executor.test.mjs |
| 取消后不启动新工具；已启动的等它结算；没启动的补 `not run`；Run 级取消不污染 Session | src/core/tool-executor.ts + src/core/agent.ts | test/tool-cancellation.test.mjs |
| 只有取消发生在批次还有活时，批次才标 `cancelled`；全部结算后取消仍是 `complete`；`cleanup-unverified` 优先 | src/core/tool-executor.ts + src/core/agent.ts | test/tool-executor.test.mjs + test/tool-cancellation.test.mjs |
| Hook 等待有上限：整链共用绝对截止时间、超时后不启动同链后续 Hook；前置 fail-closed、后置 fail-open；超时 ≠ 已停止 | src/core/tool-hooks.ts | test/tool-hooks.test.mjs |
| 取消后默认不跑观察 Hook；同步审计 Hook 可显式声明取消后仍记录已经执行过的调用 | src/core/tool-hooks.ts + src/cli.ts | test/tool-hooks.test.mjs + test/tool-log.test.mjs |
| 没实现的 Schema 关键字在注册期拒绝；参数有大小/深度上限；结果截断时给出存档路径与摘要 | src/core/tool-registry.ts | test/tool-registry.test.mjs |
| 批次二次封顶只认 Registry 的结构化截断标记，正文恰好包含同样文字时仍存档原文 | src/core/tool-executor.ts + src/core/tool-registry.ts | test/tool-executor.test.mjs |
| `shell-kill` 只有在系统接受停止请求且观察到进程退出后才报 `stopped` | src/tools/workspace.ts | test/workspace.test.mjs |
| 子 Agent 的 token 额度先扣父任务本 Run 已用与已派出的用量；没有余额时不启动 | src/cli.ts + src/tools/subagent.ts | test/cli.test.mjs |
| 端点不返回 usage 的成功请求按序列化体积估算并计入预算，估算与报告值分开 | src/core/agent.ts + src/core/run-state.ts | test/agent.test.mjs |
| 评测并发配置真的传给 Agent，且汇总不混合不同工具并发上限的轮次 | eval/run.mjs + eval/summary.mjs | test/eval.test.mjs |
| 图片预览与文件差异按调用身份关联，不依赖串行执行 | src/tools/workspace.ts + src/cli.ts | test/tool-executor.test.mjs |
| 恢复历史真正进入模型请求：`--resume` 后第一次请求带旧对话 | src/core/session-context.ts + src/cli.ts | test/session-jsonl.test.mjs |
| 真实工具结果按实际结算立即持久化；执行器 await 全部写入后才结束批次；补的 not-run 同样持久化且每调用一次 | src/core/tool-executor.ts + src/core/agent.ts | test/session-jsonl.test.mjs |
| 恢复区分物理日志顺序与模型消息顺序：按 assistantUuid + callIndex 重建工具消息顺序 | src/session/transcript.ts | test/session-jsonl.test.mjs |
| 子 Agent 使用独立会话（`<parent>/subagents/`），父子历史不混；子会话建不出来时委派失败 | src/cli.ts | test/session-jsonl.test.mjs |
| 会话 JSONL 按实际结算顺序落盘；tool-started 写失败时工具不执行，未启动的补 not-run | src/session/transcript.ts + src/session/session.ts + src/core/tool-executor.ts | test/session-jsonl.test.mjs |
| 工具身份是 assistantUuid + callIndex；provider id 跨批重复、多批工具、部分结算都按真实身份恢复 | src/session/transcript.ts | test/session-jsonl.test.mjs |
| 已 started 无结果恢复为 unknown，未 started 为 not-run；合成结果带 recoveryState，重复 resume 不重复补记也不误标 completed | src/session/transcript.ts + src/session/session.ts | test/session-jsonl.test.mjs |
| UTF-8 尾行按字节截断：完整中文记录保留，合法无换行记录只补分隔 | src/session/transcript.ts | test/session-jsonl.test.mjs |
| 尾行半截只丢弃最后一行并在 resume 时截掉；中间损坏、重复 UUID、缺失父级、sessionId/版本/工作区/工具引用不匹配明确报不可恢复 | src/session/transcript.ts + src/session/session.ts | test/session-jsonl.test.mjs |
| flush/close 等待在飞 drain；短写循环补齐；close 排空失败不释放锁 | src/session/transcript.ts + src/session/session.ts | test/session-jsonl.test.mjs |
| 同一会话只允许一个写入进程：`wx` 原子创建、先拿锁再读历史、锁已存在一律拒绝不自动回收 | src/session/lock.ts + src/session/session.ts | test/session-jsonl.test.mjs |
| 记录形状、Run/Step、父链、工具引用校验；`executed=false` 永不标 completed | src/session/transcript.ts | test/session-jsonl.test.mjs |
| 窗口预算由统一公式计算 warn/compact/hard 三条线，小窗口缓冲随窗口缩小，输出预留先扣 | src/core/context-budget.ts | test/context-engine.test.mjs |
| 附件按 sourceKey+revision 去重、替换、失效；渲染为数据消息，阶段 prepared→attempted→consumed | src/core/context-attachments.ts + src/core/session-context.ts | test/context-engine.test.mjs |
| 规则与技能目录走会话级快照：未变复用、变化立即刷新 | src/model/context-snapshot.ts + src/cli.ts | test/context-engine.test.mjs |
| 同一 Step 的普通网络重试复用冻结请求快照，不重新求值附件 | src/core/session-context.ts + src/core/agent.ts | test/context-engine.test.mjs |
| 请求体积按 UTF-8 字节计量；同前缀只追加时用真实用量锚点，前缀变化（模型/规则/工具/压缩）立即失效 | src/core/context-compact.ts + src/core/context-anchor.ts | test/context-engine.test.mjs |
| 附件生命周期 prepared→attempted→consumed/dropped；只有 consumed 才扣记忆额度，失败与取消回滚 | src/core/session-context.ts + src/core/agent.ts + src/memory/session.ts | test/context-engine.test.mjs + test/transient-context.test.mjs |
| 动态附件追加在请求末尾，system 与已有历史逐字节不变，且不打断 assistant/tool 配对 | src/core/session-context.ts | test/context-engine.test.mjs |
| 生命周期按逻辑请求结算：普通网络重试不提前 dropped，重试成功只报一次 consumed，耗尽/取消只报一次 dropped，溢出重组结束旧生命周期 | src/core/agent.ts + src/core/session-context.ts | test/context-engine.test.mjs |
| 锚点前缀只覆盖持久 Transcript；请求级附件按「本次 − 上次」的差额计入估算（相同/变大/变小/移除都不重复计旧附件，新附件仍完整计入），多轮带附件仍命中，模型/规则/工具/压缩/等长改写仍失效 | src/core/context-anchor.ts + src/core/session-context.ts | test/context-engine.test.mjs |
| 未知窗口按字符预算、配置窗口按 UTF-8 字节估 Token；中文/英文/代码/emoji 四类内容各守一处 | src/core/context-budget.ts + src/core/context-compact.ts + src/core/session-context.ts | test/context-engine.test.mjs |
| Microcompact 只清已完成、已消费、可重读的旧工具结果；保护最近 5 个合格调用与未消费批次，未到门槛不清理 | src/core/session-context.ts + src/core/context-compact.ts + src/core/context-budget.ts | test/microcompact.test.mjs |
| 普通候选排除 `shell` 与仍在等待、清理未确认、状态不明的结果；应急路径也不碰后三类 | src/core/session-context.ts + src/core/context-compact.ts | test/microcompact.test.mjs |
| 未消费保护只由成功业务响应解除：请求失败、连续取消、重复 resume 后仍然保护；`beginRun()` 不重置 | src/core/session-context.ts + src/session/transcript.ts | test/microcompact.test.mjs + test/session-jsonl.test.mjs |
| 清理不改原始 JSONL：`tool-result` 保留完整原文，`microcompact` 记录按结果 UUID 重放，重复恢复幂等（时间戳不同不冲突） | src/session/transcript.ts + src/session/session.ts + src/protocol/session.ts | test/microcompact.test.mjs + test/session-jsonl.test.mjs |
| 原文优先复用会话 JSONL 记录；没有记录才写会话 artifacts 目录；两种引用提交前确认可读，恢复时再验，读不回来整条不重放 | src/core/session-context.ts + src/session/session.ts | test/microcompact.test.mjs |
| 非法派生记录（`sourceLeafUuid` 不是写下时真实末端、`activeBoundaryUuid` 不符、引用不存在/重复/晚于记录、`sourceRef` 路径不在本会话文件或长度不符）整条不生效，不部分应用 | src/session/transcript.ts | test/session-jsonl.test.mjs |
| 记录写入失败或取消时内存视图不变，新写的存档全部回滚 | src/core/session-context.ts + src/session/session.ts | test/microcompact.test.mjs |
| 写入已发起但 fsync 失败（提交状态未知）时不删除引用存档、停止继续写入，交由恢复扫描；同一 Agent 后续 `run()` 在写记录与发请求前被拒绝 | src/session/transcript.ts + src/core/session-context.ts + src/core/agent.ts + src/protocol/errors.ts | test/microcompact.test.mjs + test/session-jsonl.test.mjs |
| 补写尾行后的视图重建与首次恢复共用同一个校验入口，失效的外部原文引用不会重新生效 | src/session/session.ts + src/session/transcript.ts | test/session-jsonl.test.mjs |
| 净收益按整份请求序列化体积比较；Token 路径用锚点基准、字符路径按字符数；第二刀从完整原文重新生成（应急路径按引用读回旧预览的原文） | src/core/session-context.ts + src/core/context-compact.ts | test/microcompact.test.mjs |
| 清理后 assistant/tool 配对与 `reasoning_content` 完整，允许重新 `read` 同一文件 | src/core/session-context.ts | test/microcompact.test.mjs |
| 未到压缩线或 Microcompact 已把请求压回线内时不发摘要请求，也不写 `compact_boundary` | src/core/session-context.ts + src/core/context-budget.ts | test/autocompact.test.mjs |
| Auto Compact 摘要请求不带真实工具、无副作用，usage 独立记账且失败不提交边界 | src/core/session-context.ts + src/core/agent.ts | test/autocompact.test.mjs |
| 已知窗口按完整有效历史生成摘要输入；只有装不下才按完整消息组有界收缩，不用逐角色固定字符上限；未知窗口走同一套整组算法并使用兼容上限 | src/core/context-compact.ts + src/core/session-context.ts | test/context-compact.test.mjs + test/autocompact.test.mjs |
| 摘要输出上限真正作用于请求：提示词的长度上限以 `max_tokens` 交给模型（字符路径不发 `max_tokens`） | src/core/session-context.ts + src/core/agent.ts | test/autocompact.test.mjs |
| 未进入摘要输入的完整旧组在边界里标为 `omitted`，原始记录仍可读；`covered` 必须真的送进了摘要输入，禁止虚假覆盖 | src/core/session-context.ts + src/session/session.ts | test/autocompact.test.mjs |
| 输入溢出与输出过长/截断共用「首发 + 最多三次重试」，省略数只增不减 | src/core/session-context.ts | test/autocompact.test.mjs + test/context-compact.test.mjs |
| 持久化会话里确定性折叠不冒充语义边界：模型摘要失败时不写 `compact_boundary`，也不把折叠写进会话历史 | src/core/session-context.ts | test/autocompact.test.mjs |
| 候选按完整实际请求（system、保留消息、摘要、瞬态、附件、工具）复核配对、当前任务、净缩小与硬上限；仍超限不宣称压缩成功 | src/core/session-context.ts | test/autocompact.test.mjs + test/context-compact.test.mjs |
| 压缩先写完整 `compact_boundary` 并等待确认，再切内存视图；追加前取消、确认未写入、源视图变化不切换；确认后取消保留边界，写入未知时由重开扫描裁决 | src/core/session-context.ts + src/session/session.ts | test/autocompact.test.mjs |
| 原始 JSONL 永不改写；恢复以最后一条完整有效边界为准，引用重复/前向/缺失、覆盖计数或工具配对非法时整条跳过 | src/session/transcript.ts | test/autocompact.test.mjs + test/session-jsonl.test.mjs |
| 多次压缩时新边界显式覆盖上一份摘要；跨进程 resume 后只有一份摘要且继续原任务 | src/session/session.ts + src/core/session-context.ts + src/cli.ts | test/autocompact.test.mjs |
| 三种语义压缩共用一个引擎：Auto/Manual/Reactive 只在触发方式、可压范围与计费口径上不同 | src/core/session-context.ts + src/core/agent.ts | test/autocompact.test.mjs + test/manualcompact.test.mjs + test/context-compact.test.mjs |
| 手动压缩不伪造业务 Run：不写 run-started、不增 runs/requests/toolCalls，只单独累计 `manualCompactions` 与 `summaryRequests` | src/core/agent.ts + src/core/session-context.ts + src/cli.ts | test/manualcompact.test.mjs + test/cli.test.mjs |
| 部分压缩锚点是稳定 UUID：非法/过期锚点与 `from` 落在组中间都拒绝，不花摘要请求 | src/core/session-context.ts + src/cli.ts + src/ui/tui.ts | test/manualcompact.test.mjs + test/cli.test.mjs |
| TUI 历史选取只把真实消息交给解析器，由 CLI 解析成会话 UUID；没有会话历史或无法唯一对应时明确提示、不发请求 | src/ui/tui.ts + src/cli.ts | test/tui.test.mjs + test/cli.test.mjs |
| Reactive Compact 只处理明确的输入窗口超限；一次 Step 只重发一次，重发不带新工具，摘要写不出合格结果时明确失败 | src/protocol/errors.ts + src/core/session-context.ts + src/core/agent.ts | test/context-compact.test.mjs |
| 双重熔断只限制语义压缩：连续失败三次、成功压缩后严格少于三个业务批次又快速回填，第三次在摘要前拦截；手动/Microcompact/取消不计 | src/core/session-context.ts + src/core/agent.ts | test/context-compact.test.mjs + test/autocompact.test.mjs |
| 压缩后恢复取真实证据：Todo 与后台任务作为只读附件重新进入请求，不读输出游标；最近读取文件、已用技能与子 Agent 结果只恢复压缩前捕获且不在保留消息里的证据，共享一条按窗口收缩的字节预算，不重跑工具/Agent，且没压缩时不注入 | src/cli.ts + src/core/context-recovery.ts + src/tools/todo.ts + src/tools/workspace.ts | test/cli.test.mjs + test/context-recovery.test.mjs + test/todo.test.mjs + test/workspace.test.mjs |
| 记忆预取异步且不阻塞主任务：普通任务不等待、显式依赖最多 2 秒、整次 5 秒截止，取消/迟到结果不交付 | src/memory/session.ts | test/memory-context.test.mjs |
| 自动 Dream 默认关闭；开启后只在无活动 Run/抽取/在飞 Dream 时判断，至少 5 个其他真实业务会话、会话扫描 10 分钟节流、24 小时最小间隔、失败冷却与连续失败暂停，无新审阅记录不重跑；本机已死进程留下的锁可安全回收，活锁/损坏锁保留现场；显式删除过的会话不能作为历史来源；完成时间与冻结扫描上界分开记录 | src/memory/session.ts + src/memory/dream.ts | test/memory-context.test.mjs + test/memory-outbox.test.mjs |
| 覆盖/删除已有记忆主题必须先读后写（main 同样适用），精确重复的 save 是 `unchanged` no-op：不写盘、不刷新时间、不推进普通代数，后台写入也不重复记账 | src/memory/store.ts + src/memory/tools.ts | test/memory-tools.test.mjs + test/memory-store.test.mjs + test/memory-generation.test.mjs |
| 显式会话删除与安全 GC：先取会话锁、再在同一 Store 短锁内核实来源依赖并登记删除保护，删除后不能作为来源复活 | src/memory/session.ts + src/memory/store.ts | test/memory-context.test.mjs + test/memory-store.test.mjs |

## 修改规则

1. 重要注释凡含“必须”“不得”“始终”“支持”之类行为承诺，优先关联行为测试；纯解释不必强制测试。
2. 注册表、权限、错误文案等同一事实只维护一个权威来源，避免第二份手写列表。
3. 不只测试内部解析；对真实用户入口，额外验证功能是否可达。
4. 重要边界优先安排回归用例（EOF、CRLF、Unicode、短读、空文件、并发、取消）。
5. 本文是契约与测试索引，不代表未经执行的跨平台测试或真人终端验收已通过。

## 大文件结构审查（本次不做大规模拆分）

src/ui/tui.ts 同时负责输入、状态、渲染，src/tools/workspace.ts 同时负责文件 I/O、搜索、后台进程。
行数本身不是缺陷；拆分前必须先明确模块边界、跨模块契约和端到端测试。
本次保留 SGR 输入过滤：即使 TUI 不主动启用鼠标跟踪，PTY 或上游输入仍可能送来 SGR 报告，必须阻止坐标混入任务文本。
主视图不主动接管鼠标滚轮和文本选中；输入安全过滤与鼠标交互功能不是一回事。
后续如需拆分，优先通过稳定的纯函数和独立测试逐步迁移。

## 验证命令

npm run check
npm run eval:check

真实终端另行验收 Windows CLI --details 与主视图原生鼠标滚轮/文本选中；不得用假的输入输出测试冒充实机验证。
