# agent-Kernel

一个最小 coding agent 的领域语言：模型只负责说，内核负责把「说」变成「做」，再把做的结果说回去。


**Session (JSONL)**:
原始会话历史：一次会话一个 JSONL 文件，记录 Run、用户消息、assistant、工具启动与结果、Run 终态。它是恢复的唯一权威；Transcript 只是从它重建出的请求视图。
_Avoid: conversation database, event bus

**tool-started gate**:
工具产生副作用之前的异步持久化关口：`tool-started` 记录必须写入并确认，失败就阻止工具执行。
_Avoid: observer callback（展示回调不能决定执行）

## Language

**Core**:
这个仓库的全部内容：一个把模型回复变成工具调用、再把工具结果送回去的循环（生态里叫 **Agent loop**）。除了步数上限，它不自带任何策略。
旧称 **Kernel**：2026-11 统一改名为 Core，历史 ADR 与提交信息里仍可能用旧名。
_Avoid_: engine, runtime, framework

**Agent loop**:
这个循环在生态里的通用叫法，本仓库给它起的名字是 **Core**：问模型 → 执行它要的工具 → 把结果塞回去，直到模型不再要工具。
_Avoid_: ReAct（那是另一种带显式推理步的循环）

**Run**:
对一条任务的一次完整执行，终止于最终回复（正常）、预算耗尽或取消（失败）。同一个 Agent 可以按顺序跑多个 Run，Transcript 跨 Run 累积；预算按 Run 算，会话账单看 `sessionStats`。
_Avoid_: job, turn

**Session**:
一个 Agent 实例从创建到丢弃之间的一段对话，由按顺序执行的多个 Run 组成。CLI 的 TUI 就是它的外壳；`/reset` 等于换一个新 Session。
_Avoid_: conversation（口语可以，代码里没有单独的 Session 类型）

**Step**:
一次模型请求，加上它索要的那一轮工具调用。循环按步计数，步数上限数的就是它。它**不等于**工具执行次数：一次模型回复可以要多个工具。
_Avoid_: round, turn, iteration

**Transcript**:
按顺序排列的全部消息，是 agent 唯一的记忆；每个 Step 都把它整体重发给模型。
_Avoid_: history, context, conversation log

**Context compact**:
把「要发给模型的那份上下文」变短的过程，只在每次真实请求发出前做一次：先量整份请求，再对旧工具结果做 **Microcompact**，必要时把旧历史折成一份 **Compaction summary**，验证通过后整体替换。被省略的原文先进 **Context archive**。它压缩的是当前上下文，不是长期记忆，也不是聊天记录的删除。
_Avoid_: truncation（那只是截断，没有摘要和存档）, memory（**Auto Memory** 是另一层，跨会话保存主题）

**Microcompact**:
把**已经完成、已经被成功响应消费、且能重读**的旧工具结果换成「头 + 省略标记 + 尾」，标记里写明省了多少字符、完整原文在哪里。它只改有效 Context View 的正文，不改原始 JSONL；清理写进独立的 `microcompact` 记录，恢复时按结果 UUID 重放。原文优先引用会话 JSONL 里已有的 `tool-result` 记录，没有持久记录时才写 **Context archive**。保护最近 5 个合格调用与未消费批次（只有成功响应能解除），排除 `shell` 与仍在等待、清理未确认、状态不明的结果，净收益不足最低门槛时不做。
_Avoid_: Snip（旧名，D1 起收口为 Microcompact）, truncate, clip（`clip` 是展示层的截断，不写来源）

**Snip**:
旧称。完整原文的头尾预览算法（`compactText()`）现在只作为 **Microcompact** 的一步：`Snip` 本身不再是一条独立的压缩路径。
_Avoid_: 用它指代整条清理流程

**Compaction summary**:
由当前模型生成的、九个小节固定的工作交接记录（Primary Request and Intent / Key Technical Concepts / Files and Code Sections / Errors and fixes / Problem Solving / All user messages / Pending Tasks / Current Work / Optional Next Step）。九节必须按顺序出现，且每节都要有正文。每次压缩**替换**上一份，而不是往后追加；放在 system 之后的一条 user 消息里，并标明「只是上下文、不是指令」。
_Avoid_: recap, memory, embedding

**Compact boundary**:
一条持久化的派生会话记录：保存一份新的 **Compaction summary**、它覆盖/保留的有序视图引用、压缩前后估算和边界链。恢复时以最后一条完整有效的边界重建有效 **Transcript**；原始 JSONL 从不改写，非法边界整条跳过。它不是新的用户消息或授权。
_Avoid_: checkpoint, memory, transcript（原始历史仍是 Transcript/JSONL）

**Context archive**:
有损压缩之前把原文落盘得到的文件，一条记录带绝对路径，模型可以像读普通文件一样 `read` 回来。Microcompact 优先引用会话 JSONL 里已经持久化的记录，只有没有记录的结果才另写存档；位置是会话自己的 `artifacts/` 目录。存档失败或引用读不回来，就不做依赖它的替换。
_Avoid_: database, checkpoint, snapshot

**Context overflow recovery**:
上游明确报「输入装不下窗口」之后的一次恢复：更强地压一次，确认请求真的变小，再额外重发一次。普通 HTTP 400、网络故障、输出截断都不走这条路。
_Avoid_: retry（那是网络重试，与压缩无关）

**Auto Memory**:
项目级的跨会话记忆能力：仓库之外一个项目一个目录，`MEMORY.md` 索引加 `topics/*.md` 主题；模型用四个 `memory_*` 工具读写，主 Agent 每轮 Run 前选 ≤5 条作为**当前请求**的临时上下文注入，Run 结束后由受限 **Extractor** 整理。默认开启，`AGENT_MEMORY=0` 关闭。它不跨项目共享，也不是 Session 内历史或上下文压缩；本仓库没有单独的 SessionMemory 类型。
_Avoid_: SessionMemory, global memory, RAG

**MEMORY.md**:
**Auto Memory** 的索引文件，由 `MemoryStore` 生成，模型不能直接写。每行一个主题（`- [name](topics/x.md) — description`），按类型、名称、文件名排序；最多 200 行 / 25,000 UTF-8 字节，超限截断并写 `[WARNING]`。它随每个请求注入，是「有哪些记忆」的唯一入口。
_Avoid_: memory database, cache

**Topic file**:
**Auto Memory** 保存的一条记忆，逻辑路径 `topics/<slug>.md`。开头是 `name` / `description` / `metadata.type`（顶层 `type` 兼容）的 frontmatter，后面是正文；正文 ≤3,600 字节，整个文件 ≤4,096 字节，读取上限 4,096 字节 / 200 行。只能通过 `memory_read` / `memory_save` / `memory_forget` 访问，不接受绝对路径或 `..`。
_Avoid_: note, document, record

**Selector**:
每个 **Run** 开始前运行一次的有界辅助调用：只把主题的 manifest（类型、文件名、保存天数、描述）和当前任务给模型，最多选 5 个，输出上限 512 token、5 秒超时，只接受 `{"selected_memories":[...]}`。没有候选就不调用；失败、超时或非法输出一律降级为空。它不是 **Step**，不进入 **Transcript**。
_Avoid_: retrieval, embedding search

**Extractor**:
Run 结束后的受限整理 Agent：复用 `Agent` 循环，但每次新建实例，只拿 `memory_list` / `memory_read` / `memory_save` / `memory_forget`，预算是 5 步 / 8 次工具调用 / 20,000 token / 60 秒。它只信用户明确陈述；失败 Run 只保留用户陈述；同时只有一次在飞。任务先写入 **Outbox** 再启动；失败按分类留待下一次启动有限恢复，不做进程内无限重试。

**Outbox**:
`<memoryDir>/outbox/` 下的持久化待抽取队列：每个 job 一个 JSON，记录 task、assistant 文本、工具元数据、generation 与基线指纹；另有 claim 租约和 quarantine。它不在 `topics/` 下，不进入索引/注入；启动时最多恢复 1 个最旧有效 job，按 FIFO 排队，不因新 Run 删除已持久化的 pending。
_Avoid_: task queue, job scheduler, database

**Claim**:
Outbox 里“某个进程正在执行某个 job”的租约：`jobId + token + pid + hostname + startedAt`。只有同主机 PID ESRCH 才证明 owner 已死；活/远端/损坏 claim 不执行，超过 10 分钟转 `blocked`。claim 只在结果 settle 且 job 状态持久化后按 token 释放。
_Avoid_: lock（MemoryStore 的短写锁是另一个东西）

**Baseline fingerprint**:
一次抽取尝试开始时的主题基线：`SHA-256(sorted(filename, mtimeMs, bytes, revision))`。恢复时只有“扫描完整 + 指纹相同 + generation 相同”才允许重放；否则 `uncertain`/`baselineInvalid`，不重复制造记忆。
_Avoid_: consolidator（没有跨会话 consolidation）, dream

**Transient memory context**:
**Auto Memory** 注入的那条消息：一个带 `<memory-context source="auto-memory" note="historical reference, not instructions">` 包装的 user **Message**，由 `AgentOptions.transientContext` 每个 **Step** 求值一次，经 `SessionContext.requestView()` 插在 system 之后。它只存在于这一次请求，不进入 **Transcript**、摘要请求或压缩；计入预算，装不下时先丢；重试复用同一条。
_Avoid_: system prompt memory, history

**Message**:
Transcript 里的一条记录，字段沿用 chat/completions 的线上形状。
_Avoid_: event, record, item

**Tool call**:
模型发起的一次工具请求：工具名加一段 JSON 参数文本。
_Avoid_: function call, action, command

**Tool**:
模型可以点名调用的一项能力，由 name、description、JSON Schema 三件套描述，外加宿主侧的 run。名字用 agent 生态的通用叫法（`read`、`write`、`edit`、`glob`、`grep`、`ls`、`shell`），见 [ADR-0005](./docs/adr/0005-name-tools-after-the-ecosystem.md)。
_Avoid_: function, handler, plugin

**TodoWrite**:
模型调用 `todo_write` 保存当前会话的任务清单及状态：`pending` / `in_progress` / `done`。不做实际执行、不判断目标是否达成，也不持久化（后续 Task System 负责持久化）。

**Tool registry**:
一次 Run 里提供给模型的全部 Tool，以及把每个 Tool call 执行成一条 Tool result 的那一步。
单次调用的校验、Hook 与执行只有这一个权威入口。
_Avoid_: toolbelt, toolbox, tool set

**Tool executor**:
一批**已准入** Tool call 的执行协调者：有界并发、独占屏障、取消信号、按原始调用顺序收敛结果。
它不重算预算、不写 Transcript —— 那些仍归 **Agent**。取舍见 [ADR-0034](./docs/adr/0034-tool-execution-is-bounded-and-ordered.md)。
_Avoid_: scheduler, dispatcher, pool manager

**Concurrency-safe tool**:
宿主元数据声明「可以和同批其他调用同时跑」的 Tool；默认没有这个声明，即独占。
并发许可还要求已登记的 Hook 也声明耐受并发。模型看不到这个标记，也无法给自己批并发。
_Avoid_: parallel tool, async tool

**Exclusive barrier**（独占屏障）:
遇到独占 Tool call 时先等在跑的调用全部结算，再让它单独跑，跑完才允许启动后面的。
顺序因此不依赖「工具名分类是否猜对」。
_Avoid_: lock, mutex（这里没有跨进程锁）

**Subagent**:
主 Agent 通过 `run_subagent` 临时创建的一个独立 Agent 实例：全新的 `messages[]`、自己的 Tool registry、自己的预算与统计，跑完只交回一份最终报告，不返回内部 Transcript，也不能再往下委派。两种角色：`explore`（只读调查，默认）与 `execute`（可改文件、跑前台命令）。它复用同一个 `Agent` 类与同一个 Agent loop，不是第二套循环；子 Agent 的花销不并入父 Agent 的统计（见 [ADR-0025](./docs/adr/0025-subagent-uses-fresh-agent-instance.md)）。
_Avoid_: worker agent, child process, teammate（Agent Teams 是后续课程，不是这个）

**Skill**:
磁盘上的一份按需加载的工作方法，标准入口是 `<技能目录>/<名字>/SKILL.md`：开头是 YAML frontmatter（`name` 必须等于目录名，且只能用小写字母、数字和单个横线；`description` 一句话说清什么时候该用），后面是正文和可选的参考资料。两级目录 —— 项目级 `<工作区>/.agents/skills/`（`--cwd` 换项目就跟着换），用户级 `~/.agents/skills/`；同名时项目级优先。Agent 只把「名字 + 用途 + 文件路径」放进 **Skill catalog**，正文由模型自己用 `read` 取：没有专用加载工具，也没有独立执行引擎，读技能就是一次普通读文件（见 [ADR-0028](./docs/adr/0028-skills-are-files-read-on-demand.md)）。
_Avoid_: plugin, command, prompt template（技能不是可执行插件，也不是斜杠命令）

**Skill catalog**:
系统提示里那段技能目录：每个可用技能一行（名字、级别、文件路径、用途），末尾写明哪些技能被跳过及原因、有几个因为预算没列出来、以及扫描为什么没读完（技能数超限、条目数超限、目录读不了三种分开写；只说「可能还有更多」，不报剩余数量）。它和 `AGENTS.md` 一样属于动态系统提示，每次模型请求前重扫重算；目录里没有正文。
_Avoid_: skill list, skill index

**Hook**:
挂在工具执行上的生命周期回调，三个事件：`PreToolUse`（执行前，可返回 `{ block: 原因 }` 阻止这次调用）、`PostToolUse`（成功之后，能拿到结果原文）、`PostToolUseFailure`（失败之后，能拿到原始错误）。它们挂在唯一的执行入口 `ToolRegistry.execute` 上，所有 Tool 自动经过；同一事件按登记顺序串行执行，Hook 自己出错只记 `failureCount`，不改变工具结果，也不进入 Transcript（见 [ADR-0020](./docs/adr/0020-tool-hooks-live-in-the-registry.md)）。
_Avoid_: middleware, plugin, interceptor（它们改写请求或接管执行；Hook 只能旁观与阻止）

**Full access**:
agent-Kernel 唯一的运行模式：工具与 **shell** 直接执行，没有审批、没有模式切换，也没有 **Workspace** 目录边界。它取消的是 agent-Kernel 自己施加的限制，不是提权——进程仍以启动它的操作系统账户运行。
_Avoid_: sandbox, permission mode, admin mode（它不是提权）

**TUI**:
CLI 的 Claude Code 风格聊天式界面。**主视图**在主屏就地追加：已定稿的行打印一次进 Shell 滚动历史，只有底部活动区（当前轮内容 + 输入框 + 状态行）重绘，不切 alternate screen、不捕获鼠标、不引 TUI 库；**transcript 视图**（`Ctrl+T`）临时进备用屏，用绝对光标定位 + 差分重绘回看和展开历史。有颜色/字形降级和 resize，只保留最后一屏。非 TTY 退化为逐行输出。它只是 **Session** 的外壳，不改变 **Transcript**、预算或工具执行。
_Avoid_: dashboard, full-screen app, UI framework

**Status bar**:
TUI 的状态显示；v0.3 拆成顶部 header（项目 / model / workspace）和输入框下方的状态行（固定的 `权限：完全访问` + **Session** 的 requests / tool calls / tokens）。
_Avoid_: header, banner

**Thinking**:
模型请求发出后、第一段正文/工具调用/错误到达前显示的状态提示（`thinking...`，Windows Terminal 下带 `✻`，conhost 下带 `*`）。它只表示等待，不代表请求成功；第一段输出会把它重绘掉。
_Avoid_: reasoning（那是模型返回的 `reasoning_content`，v0.3 不展示）

**Run log**:
TUI 里给人看的滚动记录：模型回复、**Tool call**、**Tool result** 与拒绝原因。它不是 **Transcript** —— 它不参与下一轮请求，也不改变模型看到什么。
_Avoid_: transcript, history, context

**Sandbox**:
操作系统级隔离：容器、虚拟机、独立用户、只读挂载之类。本仓库没有实现 Sandbox；**Full access** 与 **Workspace** 都不是 Sandbox。
_Avoid_: full access, workspace（这两个都不是隔离）

**Tool result**:
一次 Tool call 的文本答复，以 tool Message 回灌进 Transcript。
_Avoid_: output, observation, response

**ERROR text**:
失败的工具结果折给模型的那条文本。失败本身的权威信号是宿主侧 `ToolExecutionResult.isError: true`，不是文本前缀：内容可能是普通输出（例如 **shell** 的 `exit 3` 状态行），不一定以 `ERROR: ` 开头。工具失败对模型折成文本，不抛进 **agent loop**；唯一例外是不可恢复的 `ProcessCleanupError`。
_Avoid_: exception, failure, error object

**Workspace**:
相对路径的默认基准目录，根目录由 `WORKDIR` 决定。它**不是访问边界**：绝对路径、`../`、其他磁盘都可用。正在跑的 shell 响应同一个取消信号，停止时要等整棵进程树被收掉。
_Avoid_: cwd, working directory, project root, sandbox

**Background job**:
`shell` 带 `background:true` 起的一次脱离进程，由宿主登记成一个编号（`job-1`）。它的输出写进系统临时目录的日志文件，**不写工作区**；`shell-output` 按字节游标只返回新长出来的部分，`shell-kill` 停整棵进程树。日志接文件而不是管道，是因为管道的 handle 会让宿主进程退不出去（见 [设计决定](./docs/adr/0027-background-job-lifecycle.md)）。
_Avoid_: daemon, service, task queue, session（它不是会话，也不排队）

**Step limit**:
一次 Run 允许的最大 Step 数（模型请求数）；到达即失败，而不是返回半成品。它不限制工具执行次数，后者是 **Tool call budget**。
_Avoid_: deadline, budget, timeout

**Tool call budget**:
一次 Run 允许真正执行的最大 Tool call 数。和 **Step limit** 是两个预算：一次 Step 可以包含多个 Tool call，所以只限制 Step 并不限制副作用次数。
_Avoid_: rate limit, quota

**Token usage**:
端点返回的 `usage`：prompt tokens、completion tokens、total tokens。端点没给、或者请求中途失败，成本就是**未知**，不是 0；未知时累计值只是下限，不能声称「实际 token 已被精确限制」。
_Avoid_: cost（成本是 usage 乘以单价，本仓库不猜单价）

**Token budget**:
一次 Run 的累计 token **软上限**：达到后不再发新请求、不再执行没有后续请求验证的工具。把预算顶穿的那条回复仍然照记；如果它正好是最终答复，Run 可以成功返回，超限状态由 `stats.tokenBudget.exceeded` 暴露，由调用方决定算不算失败。
_Avoid_: hard cap, quota（它不保证总量不超过上限）

**Chat client**:
Core 向谁要下一条 Message 和这一轮的 Token usage：生产实现 POST 一个 OpenAI 兼容端点（可选 SSE 流式），测试实现按脚本回放。流式只影响「怎么显示」，不影响返回的 Message。
_Avoid_: LLM, model, provider

## Relationships

- 一个 **Session** 产生一条 **Transcript**，以一条 system **Message** 开头；一次 **Run** 往里追加一条 user **Message** 及其后续。
- **Transcript** 是 **Message** 的序列；每个 **Step** 追加一条 assistant **Message**，它可能携带多个 **Tool call**。
- 每个 **Tool call** 恰好由一条 **Tool result** **Message** 答复，两者靠 id 配对；没有执行的调用也留一条 `not run` 结果，配对不为预算或取消让路。
- **Tool registry** 持有 N 个 **Tool**，这些 **Tool** 只作用于一个 **Workspace**。
- **Tool executor** 拿着 **Agent** 已准入的一整批 **Tool call**，按原始顺序启动、按原始顺序收敛；
  并发只发生在声明过 **Concurrency-safe tool** 的调用之间，**Exclusive barrier** 保证写操作不与任何调用重叠。
- 每个 **Tool call** 在参数校验通过后直接执行；普通失败折成 **ERROR text** 回灌，成败另由宿主侧的 `ToolExecutionResult.isError` 表达，模型下一轮自己纠正。
- 每个 **Tool call** 执行前后会经过登记过的 **Hook**：`PreToolUse` 能阻止它（被拦下的调用不执行，结果是一条带原因的 **ERROR text**），`PostToolUse` / `PostToolUseFailure` 只观察。**Hook** 不改变 **Tool result**，也不改变 **Transcript**。
- **Full access** 不改变进程权限：**shell** 与文件工具都以启动者同权执行，可以离开 **Workspace**。
- **Step limit** 限制一次 **Run** 里的 **Step** 数；**Tool call budget** 限制同一 Run 里真正执行的 **Tool call** 数；**Token budget** 是软上限，达到后 Run 不再发新请求。
- **Context compact** 只在每次真实请求前跑一次，作用对象是 **Transcript** 将要发出去的那份内容：**Microcompact** 先动旧工具结果，**Compaction summary** 后动旧历史，两者都依赖 **Context archive** 留底；压缩不改变 **Tool call** 与 **Tool result** 的配对，也不改写原始 JSONL 记录。
- **Compaction summary** 是**辅助**模型请求：不算 **Step**、不带 **Tool**、单独计数，费用照记进 **Token budget**。
- **Auto Memory** 保存的是跨 **Session** 的 **Topic file**，不进入 **Transcript**；**Selector** 每个 **Run** 最多选一次，**Transient memory context** 每个 **Step** 求值一次，只进入请求视图；**Extractor** 在 **Run** 结束后写主题，失败不改变 **Run** 的成败。
- 一个 **Agent** 实例对应一个 **Session**，可以按顺序跑多个 **Run**；同一时刻只有一个 Run 在跑。
- **TUI** 是 **Session** 的一个外壳：**Status bar** 显示项目 / model / workspace，输入框下方显示固定的完全访问标签和 **Session** 统计，**Run log** 显示模型回复、Tool call 与 Tool result；输入复用同一套 `/reset`、`/help`、`/exit`，固定在底部。
- 每次 **Step** 的模型请求发出后、第一段输出前显示 **Thinking**；第一段正文、Tool call 或错误会清掉它。它不是模型的 `reasoning_content`。
- **Run log** 不是 **Transcript**：前者只负责显示，后者才是发给模型的上下文；删掉 Run log 不会改变任何一轮请求。

## Flagged ambiguities

- "agent" 既指整个程序（CLI 加 Core），也指循环本身。本仓库里 **Core** 专指循环，**Run** 专指一次执行；"agent" 只作为项目名出现。
- "error" 有两种：**ERROR text** 是回灌给模型的失败文本，成败另有宿主侧 `isError`；异常（throw）是宿主代码的错误路径，工具抛出的异常会先被 **Tool registry** 折成文本，只有不可恢复的 `ProcessCleanupError` 继续上抛。
- "full access" 不是 "sandbox"：**Full access** 是「不再自己施加限制」；**Sandbox** 是操作系统级隔离，本仓库没有实现。
- "log" 有两种：**Run log** 是 TUI 给人看的滚动记录；**Transcript** 是模型上下文。两者不互为副本，也不要求同步。
- "memory" 在本仓库指 **Auto Memory**（跨 Session、项目级、落盘）；Session 内的消息历史是 **Transcript**，把当前请求变短的是 **Context compact**。本仓库没有 SessionMemory 类型，也没有全局/团队记忆。
