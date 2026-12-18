# 当前架构

> 本文描述当前 `main` 的真实实现，不描述未来计划，也不把课程里的概念当成已经实现的模块。

## 1. 先看最简单的图

~~~text
                         ┌─────────────┐
                         │    用户      │
                         └──────┬──────┘
                                ↓
                         ┌─────────────┐
                         │    Agent    │
                         │  Agent Loop │
                         └──────┬──────┘
                                ↓
                         ┌─────────────┐
                         │ ChatClient  │
                         │    Model    │
                         └──────┬──────┘
                                ↓
                           tool_calls
                                ↓
                       ┌────────────────┐
                       │  ToolRegistry  │
                       └───────┬────────┘
                               ↓
                            Tool.run
                               ↓
                         Tool Result
                               ↓
                          Transcript
                               │
                               └──────→ Model
~~~

外面还有 CLI / TUI / eval，它们负责组装、展示和验证，不应该把第二套 Agent Loop 塞进去。

## 2. Core：Agent Loop

核心在 `src/core/agent.ts` 的 `Agent.run()`。

一次 Run 的主流程：

1. 检查取消状态和预算。
2. 把用户任务放进 Transcript。
3. 每个 Step 开始时刷新 system prompt，确定本步可执行的工具。最后一步、工具额度用尽或进程树清理未确认时，发出只允许文本回答的请求。
4. 请求 `ChatClient`。
5. 先把 assistant Message 放进 Transcript。
6. 没有 `tool_calls` 就结束，返回最终消息。
7. 有 Tool call 就交给 `ToolExecutor` 按原始顺序启动、按原始顺序收敛（见第 5 节）。
8. 每个结果变成 `tool` Message 放回 Transcript。
9. 再进入下一 Step。

代码里用 `for` 加 `maxSteps`，而不是裸 `while (true)`。这样核心循环仍然简单，但不会无限请求。

`Agent` 独占执行控制：主循环、Session 生命周期、预算准入、取消、观察者、Session 累计统计和 transcript 快照。一次 Run 的计数器（请求 / 重试 / 溢出重发 / 工具调用）、用量、回复列表和最近工具批次的无进展状态归 `src/core/run-state.ts` 的 `RunState`；它只保存和判断一次 Run 的状态，不调用模型、工具或 UI。

### 三个预算不是一个东西

| 预算 | 数什么 |
| --- | --- |
| Step limit | 本次 Run 允许的业务 Step 数，重发和辅助摘要单独计数 |
| Tool call budget | 真正执行了多少次 Tool |
| Token budget | 已收到 usage 的累计；缺 usage 的**成功**请求按序列化体积保守估算后也计入准入 |

一次模型回复可以同时要求多个 Tool，所以 Step 和 Tool call 必须分开统计。

端点不返回 usage 时，预算不能因此失效：成功响应按 `requestChars`（工具定义 + 消息序列化体积）与回复正文体积估算一笔保守 token，记在 `usage.estimatedTokens`，并计入预算准入；它与 `totalTokens` 分开展示，不冒充实际账单。请求失败时只记 `unknown`，不猜费用 —— 失败可能根本没有计费。所以 `stats.usage.unknown > 0` 时，报告的合计仍是下限，估算只是让预算继续有刹车。

### 无进展不等于步数用完

`maxSteps` 是通用刹车：它只会说「步数用完了」，说不清模型是在推进还是在原地打转。所以循环里另有一道判定 —— 连续三批工具调用**调用与结果都相同**（参数按键排序后比较，调用顺序保留）时，不执行下一批，给被跳过的调用补上 `not run` 结果，再以明确错误结束。工具可以在宿主侧结果里标记 `isWaiting`，表示这是一次**有效等待**：真的等过、没有新输出、任务仍在运行。只有整批都是有效等待，重复轮询才不触发无进展熔断，且仍受 `maxSteps` 约束。

只看调用会误伤轮询工具（同一个调用、结果在变），所以结果必须一起比。等待中的暂态由工具通过宿主侧状态明确标记，不从结果文本解析 —— `wait: 0` 的立即返回、拿到新输出、任务已结束都不算等待；一批里混进任何一个普通工具，这一批也照普通规则处理。未标记的稳定结果仍按普通规则处理。计数按 Run 重算，批次不完整（进程树清理未确认、取消）时不参与判定。取舍见 [ADR-0030](./adr/0030-stop-repeated-identical-tool-batches.md)。

## 3. Session、Run、Step、Transcript

这几个词以后统一这么理解：

- **Session**：一个 `Agent` 实例从创建到销毁的整段会话。
- **Run**：一次具体任务，从用户任务开始到最终回复、失败或取消。
- **Step**：一次模型请求加上它要求的那一批 Tool call。
- **Transcript**：当前保留下来的 Message 序列，是模型下一次请求看到的上下文。

一个 Session 可以顺序执行多个 Run，但同一时刻只允许一个 Run。

预算按 Run 重算；Session 统计跨 Run 累积。

## 4. Transcript 和上下文压缩

当前内核已经实现 Session 内的有界上下文压缩。它维护下一次模型请求需要的 Transcript，不负责跨会话记忆；后者是第 7 节的 Auto Memory。压缩不是聊天记录的删除，也不是长期记忆系统。

Agent 负责请求和工具预算。SessionContext 持有当前 Transcript、未消费的工具结果和存档索引，在每个 Step 的业务请求前准备上下文。

1. 测量整份请求：system prompt（包括动态项目指令、Skill 目录和存档清单）、摘要消息、工具定义，以及每条消息和工具参数。
2. 没有达到触发线就不做额外工作；超过后，先做 **Microcompact**（不花模型钱）：把最早、已经被模型读过的只读 Tool Result 换成「头尾预览 + 可读原文引用」。模型尚未消费的最新一批结果、最近 5 个合格已消费调用、失败诊断、仍在等待/清理未确认的结果与非只读工具（含 `shell`）的结果都受保护。
3. 仍达到压缩线时，运行 Auto Compact。摘要请求没有工具，单独计费用；原文使用会话 JSONL，不再复制一份历史。提交前按完整业务请求复核是否真能让当前 Step 继续。
4. 如果仍超过已知窗口，才允许触发 Microcompact 的**应急契约**：未消费结果也可以换预览，且不受最近 5 个与最低净收益限制 —— 否则请求根本发不出去。随后经过最后一道请求准入检查；压缩后仍装不下就明确报错，不发送已知超限的请求。
5. 如果上游明确返回上下文窗口溢出，执行一次更强压缩，目标同时参考被拒请求和本地预算。上游已经拒绝请求时，本地目标只能用于估算。唯一一次重发前，先裁剪工具结果，再检查是否有值得折叠的旧轮次。一次 Step 最多恢复一次，后续网络故障仍可使用网络重试配额。

### Microcompact：有效视图的清理

Microcompact 不是第四套压缩系统，而是把原有 Snip 收口成一条有身份的清理路径。它只改 Context View 里 `tool.content` 的正文，**不改原始 JSONL**：`tool-result` 记录仍是完整原文，清理写进独立的 `microcompact` 记录。

- **候选按结构化事实选，不从正文猜**：工具名来自 assistant 的 `tool_calls`，完成状态、失败标记与「有效等待」来自 `tool-result` 的结构化 `outcome`。普通候选只含 `read` / `grep` / `glob` / `ls` 的已完成、未失败、已被成功响应消费的结果。`shell` 输出不进入普通候选 —— 一条命令输出还要不要继续验证，无法从工具身份或退出码确认，只留给应急路径。`shell-output`（后台游标）、写、改、Todo、记忆、子 Agent 结果同样不进；仍在等待、清理未确认、状态不明的结果两条路径都不碰。
- **身份是结果记录的稳定 UUID**，不是 `providerCallId`：协议只保证一次响应内 id 唯一，跨响应复用是合法的，按 id 记录会在恢复时清错另一条结果。
- **原文优先复用会话 JSONL**：`tool-result` 记录本身就是完整原文，清理只引用那条记录（`sourceRef.recordUuid` + 会话文件路径），不再复制第二份存档。只有没有持久记录的结果才另写外部存档，放在会话自己的 `<sessions>/<session-id>/artifacts/` 下。提交前引用必须自洽：外部存档重新读回并与原文逐字比对，记录引用核对长度；复用上一次的引用时也要重验。恢复时再验一遍：外部存档丢失或长度不符时，整条记录不重放，视图退回原始正文。
- **净收益按整份请求的序列化体积算**：比较「当前完整请求」与「如果提交会发出的完整请求」——system（含存档清单）、全部消息、工具定义都在里面，预览标记与引用开销自然计入。Token 路径用同前缀锚点作绝对基准，字符兼容路径按字符数；低于 `min(20000, max(256, floor(usable × 0.10)))`（单位跟随预算尺子）就不清理，交给摘要流程。
- **两刀都从完整原文生成**：第一刀 800 字符，不够再切到 240；第二刀仍然从**完整原文**重新拼，不在上一份预览上再剪一刀 —— 预览套预览会把「省略了多少」写乱，实际省下的空间也远小于两个标记之和。应急路径重新裁剪一条**以前就清理过**的结果时，内存里只有预览，这时按引用把完整原文读回来再切；读不回来就不动它。
- **提交顺序固定**：规划 → 确认原文引用可读 → 校验工具配对 → 写 `microcompact` 记录并等待确认 → 切换内存视图。记录写入前再检查一次取消与历史版本。取消、配对不完整、没有净收益都不提交，这次新写的存档全部回滚。
- **提交状态未知不等于未提交**：`write` 成功而 `fsync` 失败时，记录可能已经在文件里，这时**不删除**它引用的存档、也不继续写这个会话，由下一次恢复扫描按磁盘上的真实记录决定。只有确定没写进去的失败才回滚存档。这个状态会**锁住整个 Agent**：此后任何 `run()` 在写入 `run-started`、发出模型请求之前就被拒绝（`SessionCommitUncertainError`），必须重新打开会话恢复；否则只会在两份可能不一致的历史上继续叠加。
- **恢复即重放，且整条生效**：`buildSessionView()` 先重建原始消息链，再逐条校验 `microcompact` 记录 —— `sourceLeafUuid` 必须是**写下这条记录时消息链的真实末端**（按文件顺序还原，不是「某条更早的消息」）、`activeBoundaryUuid` 必须与当前一致、每个结果引用必须真实存在且不晚于记录、同批不得重复引用；引用会话记录时路径必须指向**本会话文件**、`recordUuid` 必须就是被清理的那条结果、声明长度必须等于该记录正文长度。任何一条不成立就整条跳过并记诊断，不做部分应用。重复恢复幂等：记录 UUID 由 sessionId + 结果 UUID + 替换正文派生，时间戳不同不算重复冲突。
- **两条恢复路径共用同一个校验入口**：首次 resume 与 `openRecovered()` 补写尾行后的重建都走 `buildValidatedView()`，外部存档可读性检查不会只在其中一条路径上生效 —— 否则补写恰好发生在恢复之后时，一条本该被跳过的清理会悄悄重新应用。
- **未消费保护只有成功响应能解除**：判定标准是「这条结果之后有没有 assistant 记录」，不是「尾部是不是全是 tool 消息」—— 崩溃可能停在「结果已落盘、下一轮 `run-started` 已写入、请求还没成功」，按角色判断会误标成已消费。`beginRun()` 不重置保护；请求失败与连续取消都不解除它。
- **清理后允许重新读取**：清理只让模型不再持有该文件的内容，不会禁止它再次 `read`；没有「读过就不能再读」的永久缓存。
- 已知边界：当前实现不含 Claude 的 Context Hint 422/424 回退协议，也不实现其空闲服务端 `context_management` 调度（3900 秒、保留 12 次等）—— 那是供应商特定 Beta，本项目只采用本地清理思想。

### Auto Compact：持久化压缩边界

Auto Compact 在普通 Microcompact 仍无法把历史压回线内时触发。如果固定规则与工具定义已经用尽已知窗口，直接给出窗口不足诊断，不再请求摘要。

- **选有效历史，不动原文**：默认会话会将可安全移除的历史和上一份摘要合并，不固定保留 N 个旧 Step；当前真实任务和未消费的完整批次原样保留。已知窗口先尝试完整消息，按序列化的摘要请求测量；不足时从最旧端移除完整组，保留上一份摘要及必需背景，并明确标出省略组和 JSONL 路径。持久化路径只送完整组（覆盖记录必须诚实），未知窗口与内存兼容路径走同一套整组算法、沿用合理兼容上限；只有没有边界记录的兼容路径才允许对最后一组做带标记的头尾截断。上游明确拒绝输入过长时按组/差额收缩。
- **统一的有界重试**：输入溢出、输出过长与端点截断共享「首发 + 最多三次重试」；省略数只增不减，纠正输出时不撤回已做的输入减量。摘要输出上限真正作用于请求——提示词里的字符上限按当前密度折成 `max_tokens` 交给模型，而不是只写在提示词里；字符预算路径没有 token 承诺，不发 `max_tokens`。
- **不虚假覆盖**：边界里标为 `covered` 的消息必须真的出现在这次摘要输入里；标为 `omitted` 的组只保存在原始记录中。持久化会话里模型摘要失败时宁可这次重发失败，也不能靠确定性折叠提交 —— 折叠是只给无持久会话的降级表示，绝不冒充成一条正式语义边界写进会话历史。
- **先验证再提交**：用当前规则、保留消息、摘要、工具定义与实际瞬态/附件组装业务候选。净体积必须缩小，已知窗口下还要降到压缩线以下；改写历史后不能沿用原前缀的真实 token 锚点。持久化前检查取消并复核物理末端、有效边界、消息数与 Microcompact 版本；先确认一条完整 `compact_boundary` 已写入并同步，再切换 Context View，返回当前 Step。
- **一条记录完整描述一次压缩**：边界包含摘要、trigger、前后体积（已知窗口为估算 token，兼容路径为字符）、真实记录末端、逻辑父级、旧边界、覆盖范围和附件稳定引用。`viewRefs` 按模型消息顺序区分 `kept`（原样保留）、`covered`（进入摘要输入）和 `omitted`（未进入摘要输入，但原始记录仍可查）。摘要由协议统一包装成一条 user 数据消息，不是用户新授权，也不进入 system 规则。已有的有界溢出恢复如做了语义替换，也沿用同一提交记录。
- **恢复最后一条有效边界**：物理末端按文件顺序判断，工具批次按原调用顺序恢复。校验边界链、视图引用顺序/类型、范围、任务保护、工具配对和净缩小；非法边界整条跳过。新消息继续接续，下一次压缩合并并替换旧摘要。`--resume` 重新提供本会话的原文路径，动态附件由当前来源按现有规则组装，不从边界恢复旧正文。
- **取消不回滚已确认的记录**：取消在追加前发生则不写边界；追加确认后发生则保留边界、不发后续请求。无法确认写入结果时停止会话写入，由重开时的恢复扫描裁决。

### Manual Compact：空闲时的主动压缩

`/compact` 是宿主命令，不是把命令文本当成新任务发给模型。它和 Auto/Reactive **共用同一套**语义压缩引擎（`SessionContext.compact()` → `compactHistory()`），只是触发方式、可调范围与计费口径不同。

- **入口与解析**：`/compact`、`/compact <自定义要求>`，以及 `/compact up_to <uuid>` / `/compact from <uuid>` 部分范围。匹配精确，`/compactFoo` 与非法方向按普通任务处理，不会劫持用户真实意图。命令不进 `runTask`，不追加伪造的 user 任务，不触发记忆选择/抽取，不调用真实工具。
- **自定义要求只作用于这一次摘要**：被标成「摘要取捨偏好」夹在摘要系统提示与历史之间，明确不能覆盖安全约束、不能改变已发生的事实；不进入 system 消息、不写长期记忆、不残留到下一次压缩。
- **双向部分历史**：`scope: {direction: "up_to"|"from", anchorUuid}`。锚点是会话记录里的稳定 UUID，不是可变下标；找不到或已不在有效视图时拒绝并说明原因，不静默挪动范围。`up_to` 总结锚点之前、保留锚点及其后；`from` 保留锚点及其之前、总结锚点及其后。摘要落在**被替换段的起点**（`up_to` 紧跟 system，`from` 在前缀之后），新有效视图里不再出现第二份描述同一段历史的摘要。边界记录用 `scope` 与 `summaryPosition` 标注方向；恢复顺序的权威始终是有序 `viewRefs`，`summaryPosition` 只用于审计与一致性校验。
- **沿用现有保护**：当前真实任务、完整工具组（assistant 与其 tool 结果同进同出）、未消费结果都不进候选；被总结一侧的旧摘要合并进新摘要，保留一侧的旧摘要原地保留。
- **不伪造业务 Run**：不写 `run-started`、不增加 `runs`/`requests`/`toolCalls`、不清零业务账单或失败配额；只单独累计 `manualCompactions` 与 `summaryRequests`，摘要真实 usage 照常进会话总账。
- **不要求达到压缩线**：显式维护操作，历史有足量内容即可压；仍受「净缩小」「已知窗口降到压缩线以下」「最少 2,500 字符收益」这些候选验证约束。
- **生命周期**：和业务 Run 共用一个执行互斥（任务进行中拒绝压缩，压缩进行中拒绝 Run）；使用**独立**的取消信号，取消只停这一次压缩、不污染 Session 信号，之后会话仍可继续跑。提交前取消不写边界；边界确认后取消保留已确认边界。不受上一轮已结束 Run 的预算耗尽阻塞，但仍受「一次逻辑压缩最多四次辅助请求」的有界上限约束。

### 预算与恢复边界

- 配置了 `CONTEXT_WINDOW_TOKENS` 时，按 Token 估算窗口，先扣除本次实际输出预留（`MAX_OUTPUT_TOKENS`）。阈值由 `core/context-budget.ts` 的 `computeWindowBudget()` 统一计算：`usable = 窗口 − 输出预留`，压缩缓冲 `min(13000, usable×0.10)`、提醒缓冲 `min(20000, usable×0.10)`、硬上限余量 `min(3000, usable×0.02)`；得到 `warnAt ≤ compactAt ≤ hardLimit` 三条线和更小的 `target`。小窗口的缓冲随窗口缩小。
- 未配置窗口时，退回默认 120,000 **字符**预算（或 `maxTranscriptChars` 配置的值）。这条路径只是字符软预算，不把字符数冒充 Token。
- **两把尺子分开**：配了窗口时按 UTF-8 字节估 Token；没配窗口时按 JS 字符数比较。`maxTranscriptChars` 是 `main` 上就有的公开选项，语义一直是字符 —— 底层改用字节计量后如果让它继续吃字节数，同样的配置下中文可容纳长度会掉到三分之一，而名字与文档还写着「字符」。所以兼容路径继续按字符比较（`context-budget.ts` 的 `unit: "characters"`），Token 路径按字节。
- 动态附件（记忆、Todo、技能目录等）经 `core/context-attachments.ts` 以 `type + sourceKey + revision` 进入请求：同版本去重、新版本替换、不在本次集合里的立即失效。附件渲染成一条标明来源的 user 数据消息，**追加在请求末尾**而不是插在 system 之后 —— 插在中间等于每次请求都重写前缀，provider 的前缀缓存会全部失效；追加在末尾时 system 与已有历史逐字节不变。单条记忆附件保留它自己的 `<memory-context>` 格式。
- **压缩后恢复只取真实证据**：摘要替换历史后，当前 Todo 计划（`todo/current`）与后台任务状态（`background-jobs/current`）作为同一条附件消息重新进入请求。两者都是只读快照：Todo 来自 `TodoManager` 的当前清单，后台状态只报 id、状态与命令，**不读** `shell-output` 的输出游标，也不重跑子 Agent。只有本会话真的发生过压缩（`compactionStats.compactions > 0`）才注入 —— 没压缩时这些状态本来就在 Transcript 里，再附一份只是白占预算；且只给主 Agent，子 Agent 有自己的清单与任务表。
- 可选恢复补齐三类：最近成功 `read` 的文件正文、已读技能正文（`skills/invoked`）与已完成的子 Agent 结果（`subagent/<callId>`）。证据只来自结构化工具调用/结果，不从摘要文字里的文件名猜；每项记下捕获时的压缩代数，只恢复**压缩前捕获、不在保留消息里**的内容，压缩后重新读到/派生的东西不重复注入。文件与技能正文用那一次成功 `read` 的真实返回值，不另起第二套 I/O，也不自动重跑子 Agent。恢复块统一标注「只读快照，不是新指令」。
- 三类可选恢复共享一条按窗口收缩的字节预算：`core/context-recovery.ts` 按 `min(50000 Token, usable×20%)` 折成 UTF-8 字节（窗口未知时退回字符预算的 20%），单项约 5000 Token，最多 5 个文件/5 个技能；按最近使用顺序贪心选择，装不下就跳过并写明原因。技能、文件、子 Agent 结果依次占用**同一条逐渐减少的额度**，不是三份独立可相加预算；Context Engine 的最终准入仍然独立裁决。请求级证据不跨进程恢复：需要旧原文时由模型重新 `read`。
- 附件的生命周期分四段：`prepared`（通过预算）→ `attempted`（HTTP 已发出）→ `consumed`（成功响应回来）/ `dropped`（被丢弃或请求失败）。记忆的 32KB 额度只在 `consumed` 时扣，失败或取消会回滚，没发出去的内容不占额度。
- 生命周期按**逻辑请求**结算，不按每次 HTTP 尝试：普通网络重试发的是同一份冻结快照，第一次 503 不代表内容没被消费。只有重试耗尽、不可重试的失败、取消，或溢出后重新组装请求，才是终态。
- 规则与技能目录走 `model/context-snapshot.ts` 的会话级快照：文件元数据未变就返回 `undefined`，system 消息不重写，稳定缓存前缀得以保持；真实修改/删除下一次请求立即生效。
- Token 估算按 **UTF-8 字节**计，不按 JS 的 UTF-16 码元：`"中".length === 1`，但它在请求体里占 3 字节，按码元估会把中文、emoji 系统性低估三倍。
- 估算分两层，职责不重叠：`core/context-anchor.ts` 保存上一次成功请求的前缀指纹与真实 `prompt_tokens`，同前缀且只追加时用「真实用量 + 新增字节估算」，其中新增字节 = 历史增量 + (本次附件 − 上次附件)；前缀变了（模型、规则、工具表、压缩边界、消息被删改）锚点立即失效，退回整段估算。密度（字节/token）只用来估新增那一段，不再拿整段历史乘最近一次比例。
- 锚点的前缀只覆盖**持久 Transcript**：请求级动态附件下一轮就不存在了，把它们算进前缀会让正常多轮对话每轮都失效。附件字节单独记账，但锚点真实用量**已含上次附件**，所以估算只补「附件变化量」——同样附件每轮重发不会重复计入，附件变大补差额、变小扣差额、移除则扣掉整份；它不参与前缀判定，也绝不忽略新附件实际占用的 Token。
- 所有有损裁剪都先确认原文可恢复。优先使用本会话记录；缺少持久原文时才另写存档。确定未提交时回滚新写的存档；压缩后的 system prompt 提供可读原文路径。
- Microcompact 与历史摘要是**两条独立记录**：前者只改有效视图里的工具结果正文（`microcompact` 记录），后者用一条 `compact_boundary` 描述摘要、覆盖范围与有序视图引用。两者都提交成功才分别计数，诊断分别暴露为 `microcompactStats` 与 `compactionStats`。
- 双重熔断按 Run 生效：语义压缩连续失败三次后不再发摘要请求；成功压缩后严格少于三个已完成业务批次又需要压缩时，第三次快速回填在摘要前拦截。手动压缩、Microcompact 与附件减量不计数，取消与未提交不算失败，新 Run 重算。
- Reactive Compact 只处理明确的输入窗口超限；逐级减量够用即停，`trigger=reactive` 写入边界；摘要写不出合格结果时明确失败，不把确定性折叠冒充语义摘要。同一业务 Step 只重发一次，重发不带新工具。
- 历史摘要以 **system 之后的一条 user 消息**承载，不拼进 system：它替换的是历史，指令等级必须留在数据那一档，不能让工具输出借压缩升成系统规则（见 `docs/design/s08-context-compact.md` §8.4）。这条消息不参与折叠，也不会被当成一轮用户发言交给摘要模型。
- 存档默认位于会话自己的 `<sessions>/<session-id>/artifacts/` 下，随会话一起定位；`AGENT_CONTEXT_ARCHIVE` 可以覆盖根目录，没有会话目录的宿主退回系统临时目录。当前不自动清理，存档可能包含密钥或源代码。

这里的目标是让长任务能在有限窗口里继续执行，同时保留原文恢复路径；跨会话记忆由第 7 节的 Auto Memory 负责，压缩只负责当前上下文。

## 5. ToolExecutor

`src/core/tool-executor.ts` 是「一批已准入调用怎么跑」的唯一协调点。批次准入仍归 Agent：
预算、最后一步、重复批次、结果写回 Transcript 都不在这里。

~~~text
        Agent（准入通过的一整批调用）
                    ↓
        ToolExecutor.executeBatch()
                    ↓
   ┌────────────────┴─────────────────┐
   │  连续的安全调用 → 有界池（默认 4） │
   │  独占调用       → 先 drain，再独跑  │
   └────────────────┬─────────────────┘
                    ↓
        ToolRegistry.executeWithStatus()   ← 单次调用的唯一执行入口
                    ↓
        按原始调用顺序提交结果（完成顺序可以乱）
~~~

规矩：

- **安全分类是宿主元数据**：`Tool.concurrencySafe`（默认 false = 独占），并且要求
  已登记的 Hook 声明过耐受并发。未知工具、写工具、`shell`、`shell-output`、`shell-kill`、
  `todo_write`、`run_subagent` 一律独占。模型无法给自己「批并发」——
  这个字段不在发给模型的说明书里。
- **独占屏障**：独占调用之前的必须全部结算，它才启动；它没结算，后面一个都不许启动。
  所以「先写后读」不依赖工具名分类的准确性。
- **按序收敛**：结果乱序完成、按模型给的原始顺序提交；每个下标最多结算一次；
  没启动的调用补一条 `ERROR: not run: ...`。`executed=false` 让统计和展示都能区分
  「跑过」与「没跑」，`not run` 不占工具额度。
- **取消分层**：Session 信号 → Run 信号（`Agent.cancelRun()` 只取消这一轮）→ 单次调用子信号；
  结算时摘掉父信号监听器。取消后不再启动新调用，已启动的等它结算，不伪装「已经停了」。
- **取消状态看的是批次还有没有活**：只有取消发生在「还有调用没启动 / 还没结算」时，批次才标
  `cancelled`；全部结算之后才按停止键，结果已经完整，批次仍是 `complete`。
  `cleanup-unverified` 优先于 `cancelled`；两种不完整批次都不进入无进展判定。
- **输出有界**：单次结果与整批累计输出都有上限；截断说明写明丢了多少、完整原文存到哪个路径、
  以及原文的 sha256。判断「上游已经截断过」看 Registry 给出的结构化 `dedupeKey`，不靠扫描正文里的
  说明文字 —— 工具输出本身可能恰好包含同样的字串，按文本猜会跳过存档并丢掉原文。
  摘要保证「两段不同的超长结果」截断后仍然不同，不把 ADR-0030 的无进展检测骗成「同一批」。
- **进度是旁路**：工具通过 `reportProgress` 上报真实计数（例如 `grep` 已扫描的文件数），
  执行器限频、裁剪、隔离观察者异常；进度不进入 Transcript，也不伪造百分比。

取舍与边界见 [ADR-0034](./adr/0034-tool-execution-is-bounded-and-ordered.md)。
## 6. Session（JSONL 原始历史）

`src/session/` 是会话原始历史的唯一持久化权威：一次会话一个 JSONL 文件，记录 Run、用户消息、assistant、tool-started、tool-result 与 Run 终态。`src/project/paths.ts` 只算项目身份，被会话与记忆共用；会话不依赖 core / memory / tools / model / ui。

Core 只依赖 `protocol/session.ts` 的 `SessionRecorder` 窄缝：Run 开始、assistant、tool-started、tool-result、Run 结束。`tool-started` 是异步前置关口 —— `ToolExecutor.beforeExecute` 等它 fsync 成功才进入 `ToolRegistry`，返回后还会重新检查取消/清理/持久化状态；写失败时调用被拦下、批次停止启动，错误抛给宿主。真实结果走 `onSettled`，一产生就持久化，不等待原序收敛；执行器把每个持久化 Promise 记进批次，**批次结束前 await 全部写入**，失败真实传播。批次末尾补齐的 not-run 结果同样持久化、每个调用只记一次。模型侧 `onResult` 仍按原始顺序回灌。它不复用 `onToolCall`：后者是同步展示观察者，异常只计数。恢复的历史通过 `ContextOptions.restoredHistory` 接在 system 之后，真正进入后续模型请求；子 Agent 的会话落在 `<sessions>/<parent-id>/subagents/`，建不出来时委派失败而不是无记录执行。

Writer 按文件 FIFO 串行 drain，普通记录 100ms 批量，关键记录立即写并 fsync 后才 resolve；`flush`/`close` 等待**正在进行的** drain，而不是只看一个布尔标志；短写会循环补齐；`close` 排空失败时不释放锁。独占锁阻止两个进程同时写同一会话：用 `wx` 原子创建，先拿锁再读历史；锁已存在时一律拒绝、不做自动回收（回收存在无法关闭的竞态，残留锁由用户确认后手工删除）。

尾行半截只隔离最后一行，并在 resume 时按字节截掉（合法但无结尾换行的记录只补分隔，不截断）；中间损坏、重复 UUID 冲突、缺失父级、分叉与环、`sessionId` 混入、`schemaVersion` 不匹配、工作区不匹配、工具引用非法（assistant 不存在 / callIndex 越界 / provider id 不符）都会让会话「不可恢复」。恢复时按 `assistantUuid + callIndex` 判定工具状态：有真实结果照原记录恢复，已 started 无结果是 unknown，没 started 是 not-run；两者补写的合成结果带 `recoveryState`，重复 resume 不会重复补记，也不会被误标成 completed。恢复视图区分物理记录顺序与模型消息顺序：原始日志不变，模型侧按 assistant 的 callIndex 重建工具消息顺序，部分结算与合成结果同样归位。绝不自动重跑副作用。子 Agent 使用独立 JSONL，只在 `session-created` 里记录父会话 ID。

现有 `ContextArchive` 不变：大结果原文仍由它保存，会话只记录可读路径与结果文本，不迁移、不删除旧归档。

## 7. Memory 子系统（Auto Memory）

`src/memory/` 是项目级的跨会话记忆。它只在 CLI / TUI 装配，由主 Agent 及其 Extractor 使用；`explore` / `execute` 子 Agent 不接记忆。Core 只提供一条「瞬态请求上下文」的缝，不认识任何记忆实现。

### 7.1 层与依赖

`memory` 可以依赖 `core`、`protocol` 和自身（Extractor 复用 `Agent` 与 `ToolRegistry`）；`core`、`tools`、`model`、`ui` 都不 import `memory`；只有 `src/cli.ts` 能同时装配它们。自动边界检查覆盖这条方向。

| 文件 | 职责 |
| --- | --- |
| `src/memory/types.ts` | 四类主题、索引/读取/写入结果、选择与抽取的用量、Run Journal 的数据形状 |
| `src/memory/paths.ts` | canonical project root、project key、默认目录、`AGENT_MEMORY_HOME` / `AGENT_MEMORY_DIR` 覆盖与「目录在工作区外」校验 |
| `src/memory/store.ts` | 主题与 `MEMORY.md` 的读写、frontmatter、索引生成与截断、原子写、短锁、revision、`snapshot()`、`.dirty` 恢复 |
| `src/memory/redact.ts` | 高置信秘密模式：主题校验与 Outbox 落盘共用 |
| `src/memory/outbox.ts` | 持久化待抽取 job/claim、FIFO 领取、配额、基线指纹比较、损坏隔离与终态正文清理 |
| `src/memory/context.ts` | 选择器提示与调用、`MEMORY_SYSTEM_RULES`、注入消息渲染与 8KB / 33KB 预算 |
| `src/memory/tools.ts` | `memory_list` / `memory_read` / `memory_save` / `memory_forget`，主 Agent 与 Extractor 两种模式 |
| `src/memory/extractor.ts` | Run 后的受限 Agent：Journal → prompt → 只有四个记忆工具的抽取，失败分类 |
| `src/memory/session.ts` | 生命周期协调：初始化、每 Run 选择、同步注入、Journal、廉价 gate、先落盘再单飞行抽取、恢复、flush、统计 |

### 7.2 存储与索引

默认目录是 `~/.agent-kernel/projects/<project-key>/memory/`，`<project-key>` 由 canonical project root 的可读 slug 加 12 位哈希组成；canonical root 在 Git 仓库里取 common dir 的父目录，所以同一仓库的 linked worktree 共享一份记忆。`AGENT_MEMORY_HOME` 改基目录，`AGENT_MEMORY_DIR` 直接覆盖目录；两者都必须让记忆留在工作区之外。

目录里是 Store 生成的 `MEMORY.md` 索引和 `topics/*.md` 主题。索引按类型（user → feedback → project → reference，未知最后）、名称、文件名排序，最多 200 行 / 25,000 字节，超限截断并写 WARNING；主题文件最多 4,096 字节，读取最多 4,096 字节 / 200 行。扫描最多 200 个候选 / 2,000 个目录项，frontmatter 只看 30 行。所有写入都是临时文件 + fsync + rename 的原子替换；POSIX 上目录 0700、文件 0600。

### 7.3 装配与主 Agent 边界

`src/cli.ts` 用 `createMemorySession()` 在 Agent 之前创建 `MemorySession`，解析目录并初始化 Store；初始化失败只把记忆关掉（stderr 一行原因），主任务继续。记忆开关 `AGENT_MEMORY` 默认打开，`0` / `false` / `off` / `no` 关闭，非法值在发请求前报错。

记忆不进入子 Agent：

- 四个 `memory_*` 工具只加进 `role === "main"` 的工具表；`explore` / `execute` 子 Agent 的工具、提示和请求视图都不接记忆。
- system prompt 中记忆只贡献 `MEMORY_SYSTEM_RULES`（何时保存/忘记、什么值得保存、记忆是历史参考）；索引、文件名和主题正文绝不进 system。
- 只有主 Agent 的 `AgentOptions.transientContext` 与 `onTransientContext` 被设置；子 Agent 创建时不传这两个选项。
- Extractor 是独立的受限 Agent，只拿四个记忆工具，不是子 Agent 角色。

### 7.4 请求视图注入

除空任务和整句寒暄外，每个 Run 开始时，`MemorySession.prepareRun()` 启动一次异步预取：后台扫描主题，在生成候选目录前过滤已展示文件。没有剩余候选就不调用模型，最多选 5 个，输出 512 token。CLI 与 TUI 通过 `prepareTurnMemory()` 统一判断。普通任务不等待，显式依赖记忆时最多等 2 秒，整次候选任务 5 秒截止。模型选择失败/超时时不再重试模型，而是用 task 与候选词的重合度做确定性词法兜底（`source=fallback`），没有共同词就空结果；兜底从同一份 5 秒预算里预留时间，不额外追加期限。它只保存逻辑文件名，不预读正文。预取结果只属于启动它的 Run，只在首轮或完整工具批次后的请求边界交付一次；取消、超期、Run 结束或下一轮开始后的迟到结果都不交付。已经发起的选择请求在取消时仍计入账单，用量缺报按未知处理。

每个 Step 的 `SessionContext.prepareRequest()` 同步求值一次 `contextMessage()`：重新读 `MEMORY.md` 与选中主题，渲染成一条 `<memory-context source="auto-memory" ...>` 的 user 消息。`requestView()` 把它插在 system 之后，只存在于这一次请求：不 append 进 Transcript，不进入摘要请求，也不参与压缩。网络重试和上下文溢出重发复用同一条，不重新求值。

注入计入请求预算。基础历史在触发线内、只是瞬态把请求顶过硬上限时，直接丢瞬态；压缩后仍超限时也先丢瞬态，再按原有逻辑报窗口不足；服务端报溢出后同一 Run 的后续 Step 不再注入可选记忆。压缩后仍需保留待办和后台任务状态，重试时沿用已核实的快照，按保留后的完整请求重新计量。下一步从当前运行状态刷新快照。主题正文合计 8,000 字节，整条消息上限 33,000 字节；装不下时从第一个超限主题开始停止并注明省略了几条。被 8KB/33KB 渲染预算省略、且从未成功发送过的主题不算「已加载」，会重新进入可选集合；已经发送过的主题不会再注入。Session 累计主题 32,000 字节，只有 Core 回执 `sent:true` 的注入才消耗额度；`sent:false` 回滚额度与 `budgetExhausted`，并让本次未送达的主题重新可选（已成功发送过的主题仍保持 surfaced）。

### 7.5 四个工具与 Extractor

主 Agent 直接使用四个工具：

| 工具 | 行为 |
| --- | --- |
| `memory_list` | 返回索引和每个主题的元数据，不含正文 |
| `memory_read` | 按 `topics/...md` 读取有界正文、revision 与截断状态 |
| `memory_save` | 新建或更新主题；省略文件名时由名称和类型生成；索引失败如实报告 |
| `memory_forget` | 删除主题并重建索引；主题本来不存在时 `deleted:false`，但带 expected revision 时目标已被删会冲突 |

所有失败折成 `ERROR:` 文本交给模型，不向 `ToolRegistry` 抛异常；输出里不出现绝对记忆目录。Extractor 模式下 `save` / `forget` 必须先 `memory_read`，读后被改会冲突、读后被删不会复活。

Run 正常结束或非取消失败后，`afterRun()` 先用廉价 gate 跳过空任务、寒暄、只有确认语或没有实质内容的 Run；失败 Run 只有在任务文本出现明确记忆信号时才继续，并且 prompt 只保留用户陈述。通过 gate 后，先把最小 Journal 写入 `<memoryDir>/outbox/`，成功后才启动 Extractor（失败则 fail-closed 并告警）；Extractor 用 `Agent` 和四个记忆工具跑一次受限抽取：5 步 / 8 次工具调用 / 20,000 token（基于已知 usage 的软预算，不是绝对账单上限）/ 60 秒。主 Agent 本轮已经直接保存的文件会标注「已处理」，但仍会抽取其他信息；同一 Run 内发生 forget 或来路不明的代数变化时才跳过整轮抽取。同时只有一次抽取在飞；每个 job 持久 FIFO 排队，新 Run 不删除旧 pending；启动最多恢复 1 个最旧有效 job，之后只按结算事件调度 live job，不在进程内循环重试失败任务。

### 7.6 并发与失败

`MemoryStore` 用短锁（`.lock`，默认最多等 2 秒）覆盖「写入 + 索引重建」，陈旧锁只在同主机且 PID 已死时回收；释放时读锁与删锁都有有界重试，读一直失败才 best-effort 删除自己刚创建的锁并记诊断。revision 是主题有界读取内容的 SHA-256：读后写、读后删都带 expected revision，冲突就拒绝；覆盖/删除已有主题必须有真实读过的 revision，模型可触达的主模式与 Extractor 一样受这道保护，主题被删后不复活。规范化后与磁盘完全一致的 save 是 `unchanged` no-op：不写盘、不刷新 `updated`、不推进普通代数（索引缺失/脏时仍可独立修复），工具层的 `effective:false` 让它只计入 noops 而不冒充 save 成功。项目级 `.generation` 计数器由主 Agent/用户写入在同一个短锁内推进，Extractor 的每次写入都带捕获时的代数并在锁内校验，旧 Journal 整批以 `MemoryGenerationError` 失效，无法用新文件名复活已删除记忆；同一 Run 内的普通 save 只抑制对应文件的重复并继续抽取其他信息，forget 或无法解释的代数变化才跳过整轮抽取。索引重建失败时主题保留、写 `.dirty`、返回 `indexUpdated:false` 和 warning，下次初始化重建；`forget` 在 unlink 前先写 `.dirty`，写不进去就不删。initialize 除了看 `.dirty` 与 mtime，还会双向比对索引链接和实际扫描结果（截断索引只查失效链接），外部删除主题、索引为空或缺项都能重建；扫描被上限截断时 initialize 记诊断、save/forget 返回 partial-scan warning。原子替换在 Windows 上只做有界 rename 重试，绝不为重试先删旧目标。

会话归属由创建记录中的项目和真实工作区共同确定。手动删除与过期清理在会话锁内复用恢复时的身份校验，通过后才登记删除并清理附件、审阅进度和历史。主循环等待助手消息落盘成功后才更新内存历史并允许启动工具。

`/reset` 切换会话后，直接保存使用新会话的 ID。Outbox 在入队时固定原会话和 Run 的 ID，回放先核对历史中的原始 Run 和删除状态。明确关闭历史的任务以空来源运行。缺少来源字段的旧任务保留至正常过期，不自动写入主题，也不阻塞后续任务。

审阅进度按会话 ID 分文件保存，关闭历史时使用单独的进度文件。结算只更新对应来源，落盘前在 Store 短锁内核对连续性和重复项。旧版共用的 `.memory-review.json` 使用进程随机标识，无法可靠对应真实会话，原文件保留，首次使用新版本时单独建立进度。

记忆的失败不会改变主任务：初始化失败关闭记忆；选择、注入、抽取失败只记账；`/reset` 保留记忆目录、索引与 Outbox；正常单次退出最多等 15 秒抽取、TUI `/exit` 5 秒、`/reset` 2 秒，Ctrl+C/cancel 立即 abort 但保留短 grace 让统计落账。进程在抽取完成前退出时，已持久化的 job 由下一次启动按“generation + 完整基线指纹”判断：能证明没写过才重放，否则 `stale`/`uncertain`，不制造重复记忆。细节、上限、安全不变量和已知边界见 [Auto Memory 设计](./design/auto-memory.md)、[ADR-0035](./adr/0035-auto-memory-is-project-scoped-and-request-injected.md) 与 [ADR-0036](./adr/0036-auto-memory-extraction-has-a-durable-outbox.md)。

### 7.7 自动整理与历史删除

自动 Dream 默认关闭（`AGENT_AUTO_DREAM`）；开启后只在没有活动 Run、没有在飞抽取、没有正在进行的 Dream 时判断，且必须有上次成功整理之后新增的 `reviewed` 记录。会话目录扫描每 10 分钟最多做一次，只数本项目冻结上界之后有真实业务 `run-started` 的其他会话，至少 5 个才触发；扫描超限或删除登记读不出时明确跳过。最小间隔 24 小时，任何一次失败后至少冷却 1 小时，连续三次实质失败由 `.dream-state.json` 暂停；它复用显式 `/dream` 的项目级独占锁和预算，不新建常驻进程，也不阻塞 `afterRun`。成功状态把完成时间与冻结扫描上界（`scannedThrough`）分开记录，整理期间新增的会话不会被完成时间吞掉。`.dream-lock` 只在同主机 PID 能证明已死（ESRCH）且回收前 token 复核一致时才安全回收，活锁/跨主机/损坏锁一律保留现场并如实报忙；历史搜索与读取会按 Store 的会话删除登记排除已删来源，避免 Dream 读回或复活已删会话。退出/重置只给一个很短的有界窗口，超时就 abort 派生信号，不让 120 秒 Dream 期限叠加到宿主退出上。

显式会话删除（TUI `/forget-session <id>` 或 `MemorySession.forgetSession()`）先取得会话独占锁，拒绝删除当前会话或另一个进程正在写的会话；然后在同一把 Store 短锁内检查是否有主题声明依赖该会话（来源写在主题 frontmatter 的 `metadata.sources`），没有依赖才登记 `pending` 删除保护。锁外只删除该会话的 JSONL 与 `artifacts/`/`subagents/` 子目录，最后把记录标成 `complete`；中途失败保持 `pending` 并报告真实原因。安全 GC（`gcSessions()`）只处理显式授权或超过 `AGENT_SESSION_RETENTION_DAYS` 的候选，并跳过当前会话、被记忆来源引用、持有活锁、结构损坏或状态不明的会话，逐项报告跳过原因。删除后同一会话不能再作为来源写入，阻止旧历史换一个主题“复活”依赖。

## 8. ToolRegistry

`src/core/tool-registry.ts` 是所有 Tool call 的统一执行入口。权威入口是 `executeWithStatus()`，返回 `{ content, isError }`；`execute()` 只是只返回 `content`、丢掉 `isError` 的兼容包装。

它负责：

- 根据名字找到 Tool。
- 校验 JSON Schema。
- 解析参数。
- 执行 Tool。
- 把普通失败折成 `ERROR: ...` 文本。
- 产出宿主侧唯一的失败信号 `isError`；它不进入发给模型的 Message。
- 在执行前后触发 Hook。
- 回答「这个工具能不能和同批其他调用并发」（`isConcurrencySafe()`：工具元数据 + Hook 声明）。

Schema 校验的口径：支持 `string` / `number` / `integer` / `boolean` / `array` / `object`、
`required`、`properties`、`items`、`enum`、`minimum` / `maximum`、`minLength` / `maxLength`、
`minItems` / `maxItems`、`additionalProperties`。**没实现的关键字在注册期直接拒绝**，
用错类型的关键字也拒绝 —— 说明书里写了、代码却没查，比一条报错危险得多。

边界：参数 JSON 文本有大小上限、嵌套有深度上限；单个结果有长度上限，超出时截断并附上
「丢了多少 / 完整原文存到哪 / 原文 sha256」。存档由宿主注入（CLI 用 `ContextArchive`），
没有存档或存档失败都会在结果里明说。

`isError` 的口径：

- 工具正常返回字符串 = 成功。
- 工具返回 `{ content, isError:true }` = 结构化失败。当前只有前台 `shell` 用它：非零退出、超时、取消都算失败，`content` 仍是状态行 + 输出原文。`background:true` 的启动成功不是失败。
- 工具抛出错误 = 失败，折成 `ERROR:` 文本；`ProcessCleanupError` 在通知 Hook 之前就定性，通知之后按同类型、同消息重新抛出。Hook 拿到的是原始错误对象，可以改原型或消息，但改不了「进程树是否确认清理」这个宿主侧判断。

它不负责：

- 具体文件操作。
- Shell 实现。
- 模型请求。
- TUI 展示。

这条边界很重要：以后新增 Tool，尽量只改 `tools/` 和装配，不去改 Agent Loop。

## 9. Tool Hooks

Hook 挂在 `ToolRegistry.executeWithStatus()` 上：

~~~text
PreToolUse
    ↓
Tool.run()
    ├─ isError:false → PostToolUse
    ├─ isError:true  → PostToolUseFailure(new Error(content), thrown:false)
    └─ 抛错          → PostToolUseFailure(原始错误, thrown:true)
~~~

`PreToolUse` 可以阻止一次调用；后两个只观察结果。失败事件有两条来源：结构化失败用结果原文合成 `Error(content)`，以 `thrown:false` 通知；工具抛出的错误把原始错误对象交给 Hook，以 `thrown:true` 通知。`thrown` 是必填字段，Hook 不必靠 `error.stack` 或 `instanceof` 猜来源。

Hook 自己出错不会把 Tool 变成失败，也不会修改 Transcript，只增加诊断计数；上下文复制失败同样只计数（F-001）。

两段链各有等待上限（默认各 5 秒），且是**整链共用的绝对截止时间**：前一条用掉的时间会从后一条扣掉。
前置超时 fail-closed（拦下调用），后置超时 fail-open（不改结果）；同一条链里一旦超时，后面的 Hook
不再启动，避免它们越过仍在跑的前一条。同步阻塞的 Hook 让定时器没机会触发，所以返回后还要比墙钟时间，
迟到的答复同样不采信。超时只说明「我们不等了」：`timeoutCount` 与 `abandonedCount` 分开记，
不冒充「Hook 已停止」。被放弃的 Hook 仍可能在后台继续跑，并和下一条工具调用重叠 —— 这是 JavaScript
无法强制中断不合作代码的已知边界。

取消发生后，默认不再启动观察 Hook。工具日志这类同步审计 Hook 可以在组装时声明
`runPostHooksWhenCancelled: true`：工具确实执行过，取消不该把审计记录一起抹掉。
执行器放行并发还要求 `ToolHooks` 声明过 `concurrencySafe` —— 并发许可必须覆盖 Hook，不只看工具名。

当前还有一个真实 Hook 用户：`AGENT_TOOL_LOG` 对应的工具调用日志。
当前还有一个真实 Hook 用户：`AGENT_TOOL_LOG` 对应的工具调用日志。每行额外记录当前 Run 的 `runId`、Agent 角色、`resultChars`（只记长度）；读取 `.agents/skills/<name>/SKILL.md` 时只额外记技能名，不记正文。元数据在追加时读取，所以 TUI 多轮和子 Agent 各自拿到正确的 Run/角色。

## 10. Tools

`src/tools/workspace.ts` 提供文件和 Shell 能力，包括：

- `read` / `write` / `edit`
- `glob` / `grep` / `ls`
- `shell`
- `shell-output` / `shell-kill`

`shell-kill` 的「stopped」需要两个事实同时成立：系统接受了停止请求（Windows `taskkill /T /F` 成功，
或 POSIX 进程组信号发送成功），并且真的观察到进程退出。只发出信号、等不到 exit 时会报
`ProcessCleanupError` 并把任务标成 `unverified` —— 不能让模型以为端口和目录已经释放。

另外还有：

- `todo_write`：Session 内任务计划。
- `run_subagent`：临时子 Agent。

并发分类（宿主元数据，模型看不到）：

| 工具 | 并发 | 原因 |
| --- | --- | --- |
| `read` / `grep` / `glob` / `ls` | 允许 | 只读；图片预览已改为按调用身份关联 |
| `write` / `edit` | 独占 | 改文件 |
| `shell` / `shell-output` / `shell-kill` | 独占 | 进程与共享的任务游标 |
| `todo_write` / `run_subagent` | 独占 | 会话内共享状态 / 子 Agent 同步执行 |

所有工具都真的使用传入的执行上下文：取消信号传进 `Workspace`、`shell`、子 Agent，
`grep` 上报真实扫描进度，`read` / `edit` / `write` 把调用身份交回观察者。

Tool 的定义通过 `ToolRegistry` 统一提供给模型。

## 11. Workspace 和 Full Access

`Workspace` 的 `root` 是相对路径的默认基准，不是安全边界。

当前 Full Access 设计意味着：

- 绝对路径可以访问。
- `../` 可以离开默认目录。
- Shell 可以在默认 cwd 下执行，也可以在命令里 `cd`。
- 能否访问某个位置，最终取决于启动进程的操作系统账户权限。

所以 `Workspace` 是“默认从哪里开始找”，不是 Sandbox。

## 12. Model 层

`src/model/llm.ts` 实现 `ChatClient`。

它只负责：

- 发送 OpenAI 兼容的 `chat/completions` 请求。
- 解析普通 JSON 或 SSE。
- 校验响应结构。
- 提取 `usage`。
- 处理超时和取消。

取消信号分两层：客户端构造时的 Session 信号，以及每次 `chat()` 通过 `ChatOptions.signal`
传入的 Run 级信号（`Agent` 会把当前 Run 的子信号交下来）。所以 `cancelRun()` 能断开
正在接收的 HTTP 响应，而不只是停止之后启动的工具。

重试、预算和循环控制属于 Core，不放进 LLM 层。

## 13. 项目指令和 Skill

每次模型请求前，CLI 会重新读取工作区里的 `AGENTS.md`，这样本轮工具刚改了项目规则，下一轮就能看到。

Skill 也在每次请求前重新扫描：

- 项目级：`<workspace>/.agents/skills/`。
- 用户级：`~/.agents/skills/`。
- 项目级同名 Skill 优先。
- system prompt 只放目录，不放 Skill 正文。
- 模型需要时使用普通 `read` 读取 `SKILL.md`。

因此 Skill 没有第二套执行引擎，也不需要专用 Tool。

## 14. Subagent

主 Agent 通过 `run_subagent` 委派独立任务。

当前有两个角色：

| 角色 | 工具 | 用途 |
| --- | --- | --- |
| `explore` | `read` / `glob` / `grep` / `ls` | 只读调查 |
| `execute` | 文件工具 + 前台 `shell` + Todo | 可写执行 |

子 Agent 使用全新的 Agent 实例、Transcript、Tool registry 和自己的统计；但它的 token 额度不是
「每次都给用户配置的完整上限」：装配层按 **当前 Run 剩余额度**（任务上限 − 父 Agent 本 Run 已用 −
已经派出去的子 Agent 已知用量）给它封顶。父任务没余额时直接返回失败，不启动新上下文。
子 Agent 有 `unknownUsage` 时，这笔账只记录已知用量，无法保证精确；父 Agent 自己的估算用量会先扣掉。

它不会再向下创建 Subagent，完成后只把最终报告交回父 Agent。

## 15. UI

`src/ui/` 只负责展示。

TUI 的 `/reset` 只换 Agent，不换 Workspace：后台任务编号、日志游标都挂在 Workspace 上，
换掉它会让仍在跑的后台进程失去 `shell-output` / `shell-kill` 入口。会话历史、Todo、统计仍然重置。

TUI 通过 Agent 的观察回调得到：

- 请求开始。
- Tool call。
- Tool result。
- Tool progress（真实计数，已限频裁剪）。
- 流式正文。
- 重试等状态。

UI 出错只计观察者失败，不应该改变 Agent 的执行结果。

图片预览、文件差异和进度都按**调用身份**关联（`read` / `edit` / `write` 把真实 call id
交回观察者），不再依赖「同一时刻只有一个 pending 调用」——并发批次里那个假设不成立。

这也是为什么 Core 不 import TUI。

## 16. CLI：唯一组装入口

`src/cli.ts` 把：

~~~text
环境变量 / 参数
      ↓
Workspace + Tools + ToolRegistry
      +
ChatClient
      +
Agent
      +
TUI / CLI presenter
~~~

装成最终运行实例。

`bin/agent.mjs` 只负责 `npm link` 后的命令入口。

## 17. 依赖方向

~~~text
cli
 ├── core
 ├── tools
 ├── model
 ├── memory
 ├── session
 ├── project
 ├── ui
 └── protocol

memory  ──→ project / core / protocol
session ──→ project / protocol
project ──→ (Node only)
core    ──→ protocol
tools   ──→ protocol
model   ──→ protocol
ui      ──→ core / protocol
~~~

`protocol` 是最底层词汇。Core 不应该反过来认识具体 Tool、UI 或 Memory；`memory` 可以复用 `core` 的 Agent 与 ToolRegistry，但 `core` 不知道它的存在。

### 自动边界检查

运行 `npm run architecture:check` 可以用 TypeScript AST 检查 `src/` 内的静态导入、导出、类型导入、动态导入、`require` 和 `import = require`，包括 `.d.ts` 等声明文件：

- `protocol` 只依赖自身；
- `project` 只依赖自身；
- `session` 可以依赖 `project` 与 `protocol`；
- `core`、`tools`、`model` 只依赖自身和 `protocol`；
- `memory` 可以依赖自身、`project`、`core`、`session`（Dream 只读历史）和 `protocol`；
- `ui` 可以依赖自身、`core` 和 `protocol`；
- `core`、`tools`、`model`、`ui` 不能反向依赖 `memory` 或 `session`；
- 只有 `src/cli.ts` 是唯一组装入口，可以依赖所有模块；不能通过新建 `src/entry/` 等目录增加特权入口。

检查器无法静态判断的动态路径、无法解析的项目内相对路径，以及没有声明边界的新模块，都会让检查失败。该检查已接入 Linux、Windows、macOS 的 GitHub Actions；它只保护 `src/` 的模块依赖，不替代 TypeScript 类型检查和代码 Review。

## 18. 当前刻意没有的层

下面这些不是当前实现的一部分：

- 持久化 Task System。
- Cron Scheduler。
- Agent Teams。
- MCP Runtime。
- Workflow Runtime。
- 独立 Goal Evaluator。
- OS Sandbox。
- 跨项目 / 全局 / 团队记忆；自动 Dream 只有显式开启 `AGENT_AUTO_DREAM` 后的低频有界触发（默认关闭，不新建常驻进程或定时服务）。
- 向量数据库或语义检索。

课程里有这些概念，不等于当前代码有这些模块。研究资料见 [docs/course/](./course/)。

## 19. 看源码从哪里开始

如果第一次看代码，建议顺序：

1. `src/protocol/types.ts`：先看消息和 Tool 的形状。
2. `src/session/transcript.ts`：看真实历史如何落盘和读回。
3. `src/core/agent.ts`：看完整 Agent Loop。
4. `src/core/tool-executor.ts`：看一批调用怎么排队、怎么收敛。
5. `src/core/tool-registry.ts`：看单次 Tool 怎么校验、执行和触发 Hook。
6. `src/tools/workspace.ts`：看真实文件和 Shell 能力。
7. `src/cli.ts`：看这些零件怎么组起来。
8. `src/ui/tui.ts`：最后再看展示层。

如果想知道“为什么这样设计”，再去看对应 ADR。
