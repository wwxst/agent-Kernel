# 专题三 · 记忆工程第四单元：Memory Prefetch 异步记忆预取

- 日期：2026-12-02
- 状态：源码研究及实施裁决，尚未修改产品代码、测试或验收。
- 固定基线：7ba1767bf13773bc5bf00c7bd3b36a40cae787f3，PR #75 open、mergeable=false。
- 上位设计：[上下文工程总体实施](topic-03-context-engine-implementation-spec.md)、[附件生命周期](topic-03-attachment-lifecycle-spec.md)、[Memory Recall](topic-03-memory-recall-spec.md)。
- 本轮实际重新打开 /mnt/data/claude-research/01-cli-source-only.zip 内 CLI 2.1.304 发布模块，核对 chunk-4b60tdnk.js、chunk-smbjjyps.js、chunk-ypk19ctb.js 的实际定义和调用；行号是发布版压缩 JS 的物理行号，未运行 Claude，不推断功能开关实际启用率。

## 1. Claude 实际预取链路

- chunk-4b60tdnk.js:3341 MEs(e,n,r,s)：检查 memorySelector、主 Agent、记忆开关、最近真实非 meta 用户消息、输入及有效附件预算。mDr 排除 extract_memories、auto_dream、prompt_suggestion、compact 等辅助来源。无资格不创建任务。调用 cDr (:3339) 异步选择并读取实际主题（有条件的账户召回路径另行处理），Cg 创建关联取消控制器，异常转空结果。
- MEs 返回一次 query 所有的句柄 Ee，包含 promise、settledAt=null、consumedOnIteration=-1、consumedBlocking=false、earlierReadsMayBeCleared、screen 与 Symbol.dispose。promise finally 设置 settledAt；dispose 调 _e.abort()，若未消费则在 promise 完成后执行清理回调，另记录延迟、阻塞/非阻塞消费、缓存用量等。不是跨会话持久任务队列。
- :3341 DEs() = A_t() && !UOo() && !(Nje() && kb().state==="undecided")；A_t 在 chunk-ypk19ctb.js:17 读取 tengu_mill_orange（代码默认 false）。因此首轮阻塞受条件控制，不是所有任务必等2秒，也不是源码明确识别“用户显式回忆”才等待。未逐一核实 UOo/Nje/kb 的所有产品分支。
- :3341 LEs 与 gDr=2000：对 promise 做期限等待，与取消信号竞争，finally 移除取消监听器。记录 consumed/deadline/aborted 与真实等待时间，取消返回 undefined。2秒是这次等待期限，不是 cDr 或所有网络请求的硬超时；超出等待期限仍可在后续使用结果。
- chunk-smbjjyps.js:50 在 query 准备过程中 using At=MEs(...)。At 且 DEs 为真才调用 LEs；有结果则 Kho 再过滤，At.consumedOnIteration=0、consumedBlocking=true，将 en 生成的附件加到有效历史并 yield。其他独立 memory context 准备路径（po）另行等待，不能把其时间算作全部预取阻塞。
- 同行工具完成后的附件收集位置：若 At.settledAt!==null 且 consumedOnIteration===-1，调用 screen(await At.promise,[...q,...J,...Je]) 与 Kho，再生成附件加入 Je，记录 Go-1；未完成则不等待。普通网络重试和单个工具完成不是该消费位置。主任务没有后续继续请求时，结果可以不消费，using 退出时 dispose 取消/清理；不应为了预取强制新增一次业务请求。
- :3341 Kho 过滤已经存在 readFileState 的路径（gnt，根据 earlierReadsMayBeCleared 处理部分读取），把候选写进已读状态并 recordSurfaced。这里的“消费”发生在生成附件时，并不证明 HTTP 已发或成功返回；本项目继续采用附件生命周期对 prepared/attempted/consumed 的严格区分。:3339 fDr 按有效附件统计，压缩可改变可见性。

结论：一轮主任务拥有一次独立预取句柄，允许有条件地短等待，在工具后完整消息组边界尝试消费一次，正常结束/取消时清理。不能把 Claude 源码的选择器内部状态和“已生成附件”等同真实模型消费或证明所有删除竞态已覆盖。

## 2. Agent-Kernel 当前直接证据

- src/cli.ts:630–671 runTurn 与 :887–943 TUI runTask：均 await memory.prepareRun(task,signal)，之后 memory.beginRun(task)，最后才 await agent.run(task)。选择器完全阻塞主 Run 开始，而非与主任务并行；其后 afterRun 已为异步抽取，抽取不等于预取。
- src/memory/session.ts:558–580 prepareRun await store.list() 与 selectMemories，结束后直接写 selectedFilenames 并标记 surfaced；未预读正文。:413–495 contextMessage 同步重新读取实际主题与索引，删除/变化时按当前磁盘状态读取的优点应保留。
- src/memory/context.ts:177–274 单次 selector 请求，默认5000ms 超时与 Promise.race，失败词法 fallback；主动取消与普通失败目前没有完全区分（catch 可能产生 fallback）。5秒仅是选择器请求期限，不包括外部扫描、同步正文读取等所有成本。客户端忽略 signal 时 race 能停止宿主等待，不保证真正停止远端工作。
- src/core/agent.ts:490–505 Run 内生成 runId，设置 running，finally 退出；:523–576 真实请求边界 prepareRequest、普通网络重试和明确超限恢复。src/core/session-context.ts:141 的同步 transientContext 提供者及 :583–648 prepareRequest 是现有组装入口。
- src/memory/session.ts:719–809 flush/resetSession 针对抽取 inflight/任务与选择去重状态；当前并无独立的预取句柄。若仅删除 CLI 的 await，旧 prepareRun 完成时可能把结果覆盖到新 Run/reset 后的 selectedFilenames，属于可构造的未来竞态，不能称当前同步宿主已实测串会话。

## 3. 正式实施裁决

### 3.1 最小任务所有权与启动时机

复用 MemorySession、既有 Selector/Store 与统一 Context Assembly；不新增常驻服务、调度器、预取 Agent 或持久化预取队列。
以已整合 main 的分层取消及 Session JSONL 为基础：主业务 Run 取得互斥、真实 runId 和 Run 信号、真实用户记录后，启动一次预取，与后续请求准备并行。由 CLI 装配的有限生命周期/附件提供方接入，core 不 import memory。不得在真正进入 Run 互斥之前启动一个无所有权的请求。显式已知路径读取可直接完成，不必发 selector；记忆关闭、无真实任务、无可用候选、用户要求忽略记忆、辅助摘要/抽取/Dream 及普通子 Agent 默认不启动。
任务只需保存所属 sessionId/agentId/runId（或同等稳定的 Run 身份）、启动时项目/来源版本、取消控制器、promise、就绪结果/终态与已交付标志；使用已有 ContextAttachment sourceKey/revision。初版同一 Run 最多一次自动 selector 模型请求，预取返回至多5条；不每 Step 重启，也不为预取引入长期 selector 对话。必要时用同一 Recall 管道在消费阶段重新核实文件，不额外启动模型选择。任务身份校验是防串会话的硬约束，不依赖时间戳或单个全局 selectedFilenames。

### 3.2 两种期限和首轮等待策略

保留 selector 的单次5秒硬等待上限；取消或到期后非合作客户端的真实请求可能仍在远端，宿主不继续等待，禁止迟到数据注入。扫描与正文读取使用现有有界 I/O，受 Run 取消和本次预取总期限约束；首版预取从启动起最多5秒允许交付候选（selector 在剩余时间内执行，超时词法 fallback 仅在期限内可完成时交付；不得为每个阶段再加一个5秒）。这是为本项目选择的总期限，不是 Claude 的已核实常量。
普通任务先准备上下文及业务请求：首个冻结请求前有就绪且有效的结果就消费；否则不无条件 await，立即执行。明确依赖历史决定/用户明确要求回忆等首轮必要场景，最多等待2秒或剩余预取期限（取小），有可用结果则纳入首轮。2秒到期仍可继续预取，不取消主任务，也不宣称无记忆。若明确回忆尚未获取可靠依据，通过既有 memory_list/read 的业务工具路径在最终回答前查询，必要时说明读取失败/扫描不完整；不能用普通任务的非阻塞策略跳过明确回忆。对短指代使用上一单元的有界真实背景；不把普通“继续”一律等同显式回忆。
不强制普通任务等待5秒、不把2秒作为模型终止时间、不新增额外业务 Step 来等结果。不通过新提示词大型分类器判断是否等待；利用已有明确用户输入/已知主题匹配及业务工具路径，不能准确识别时仍保留正常显式查询能力。

### 3.3 安全消费与压缩协作

预取 promise 完成只产出候选，不直接修改有效历史、已读集合、surfaced 或正在发送的 Request Snapshot。唯一接入点为 Context Assembly 的正常请求边界：首轮准备、完整业务 assistant/tool 批次收敛后的下一 Step；正在发请求、工具并行尚未结算、普通网络重试不插入。一次预取结果只交付一次，之后有效附件按前章生命周期保留/失效，区别任务交付与实际请求消费。
消费时核实 Run/Session/Agent/项目身份与取消、记忆是否仍启用、当前边界及预算、主题 revision/删除和已有效内容。压缩边界发生变化并非必须丢弃同 Run 全部候选：在新有效视图上重新验证去重和预算、从 Store 读取仍需要的当前版本。源主题已删除/变更不注入过期正文；更新后可重新确认相关性，不能证明时跳过或让显式查询直接读取。预算不足的主题记为省略，不能永久排除。当前任务/规则/工具配对优先。
候选交付后由 Context Engine 创建独立派生附件；prepared、实际 HTTP attempted、成功业务响应 consumed 各自回执。即使预取成功、候选全部被预算省略，也不计真实注入。普通重试复用既有冻结快照；Reactive Compact 的新快照只按既定减量/恢复规则处理，不为已经开始的请求中途插入新召回。历史重启恢复依靠实际有效附件和当前来源，不恢复旧预取 promise，不自动重放辅助请求。

### 3.4 取消、结算和真实费用

Run 结束（成功、失败、取消）、reset/resume、Session 关闭或任务期限到达时关闭本次句柄并触发 abort，立即禁止结果写入视图；监听器/计时器在明确出口释放。新 Run 不等待旧非合作请求，也不能被其回调覆盖。已确认的读取/选择结果若未用到，记录 unused，不强制使用。预取不写主题、不执行真实工具，不沿用抽取 flush 的15秒/5秒等待来阻塞普通任务结束；抽取与预取生命周期分别处理。
复用现有 MemoryUsage 与请求计数，区分 started、settled、timedOut、cancelled、unused、attached 以及实际 consumed，记录首轮阻塞等待、选择/读取耗时和交付轮次。每次实际请求只计一次，返回 usage 就如实入所属 Session/Run 的账；截止仍无 usage 为 unknown，迟到的实际 usage 可以在尚可安全归属时补正原请求，不能重复记账或写到新 Run；已输出快照不能假称结算完全。取消不是普通 fallback 的触发条件，非取消失败使用上章词法兜底且不超预算。主 Agent 与辅助请求总成本有界，沿用已定预算；并行请求按已发/已知使用量统计，不能保证供应商未返回的真实费用上限。不以 Promise.race 表示远端请求已被强制停止。

## 4. 验收

- 无记忆/关闭/全有效候选不发 selector；主 Run 互斥前不发无归属请求；普通任务不等未完成选择器、就绪结果可首轮使用；明确回忆最多等待2秒且仍有实际查询路径；总期限5秒，普通失败 fallback 不重复发请求。
- 选择在首轮请求期间完成，不改在途快照；工具批次完全收敛后下一请求才纳入；并行批次一次交付；任务首轮结束时未用结果取消，不新增业务请求；网络重试快照一致。
- 取消、非合作客户端晚返回、reset/resume、新 Run、子 Agent、来源删除/更新、压缩边界变化、预算省略、候选去重；旧结果不能串任务、不丢新任务有效记忆；只确认真正发送/消费；无未处理 rejection、无重复计费、无伪造未知 usage。
- 保留当前 CLI/TUI、memory extractor 退出/重置和真实 Run 取消测试；npm run check、npm run architecture:check、三平台 CI。使用可控 deferred promise/时钟测试先后关系和等待上界，避免仅靠不稳定墙钟断言；真实模型专项（待授权）对比首 Token/总耗时、额外 selector 请求/Token、预取使用率/浪费率、明确回忆成功率和普通任务质量，分别统计等待与无等待路径。

本轮仅源码静态研究和设计，未修改 src/test、未执行测试或真实模型、未合并 PR。2秒条件等待取自 Claude 实际源码；普通任务不强制等待、明确回忆保证查询机会、5秒预取总期限、Run 身份与消费前版本复核是本项目裁决，不是 Claude 全部默认行为。下一单元：Auto Memory 自动记忆提取，重点研究真实触发门槛、受限辅助 Agent、提取范围与直接记忆写入去重。