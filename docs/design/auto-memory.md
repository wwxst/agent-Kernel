# Auto Memory 设计

> 状态：已实现；当前行为以代码、测试和 [ADR-0035](../adr/0035-auto-memory-is-project-scoped-and-request-injected.md) 为准。  
> 日期：2026-11-29。  
> 范围：`src/memory/`、`src/core/session-context.ts` 的瞬态请求上下文，以及 `src/cli.ts` 的装配与生命周期。

## 1. 一句话说明

Auto Memory 把「这个项目以后还用得上」的信息抽成主题文件，放到仓库之外的固定目录；每个新请求按当前任务挑最多 5 条，作为**这一次请求**的一条临时 user 消息注入。它不是把聊天记录整段带进下一次会话，也不是把记忆拼进 system prompt。

## 2. 目标与非目标

### 2.1 目标

- 跨 Session 保留稳定偏好、明确纠正、长期项目决定、重要约束和外部参考。
- 记忆目录按项目隔离，同一 Git 仓库的 linked worktree 共享，绝不写进仓库。
- 记忆只作为历史参考进入当前请求，不改变 system prompt 的信任等级，不进入 Transcript。
- 选择、注入、抽取全部有界；失败降级，不阻塞主任务。
- 存储可并发读写：原子写、短锁、revision 冲突检测。
- 用户可以明确要求查看、保存、忘记，模型用工具执行并如实回报结果。

### 2.2 非目标

- 不做全局、用户级、跨项目或团队记忆。
- 不做聊天记录回放、全文检索、embedding / 向量数据库。
- 不做常驻后台的 Auto Dream 调度器：自动整理只在显式开启 `AGENT_AUTO_DREAM` 后，于 Run 边界做低频有界触发（见 §16），没有独立进程、cron 或跨会话批量清洗。
- 不做记忆内容的加密、审计或分享；安全边界是路径、权限、拒绝明显秘密和尽力脱敏。
- 不用真实模型跑付费 A/B 来证明「选得准 / 抽得对」；当前只有确定性测试与离线自检。

## 3. 架构与调用链

~~~text
CLI / TUI
  └─ createMemorySession()                         src/cli.ts
       └─ MemorySession                             src/memory/session.ts
            ├─ resolveMemoryDir()                  src/memory/paths.ts
            └─ MemoryStore.initialize()            src/memory/store.ts

每个 Run：
  MemorySession.prepareRun(task)
    ├─ store.list()          （最多 200 个主题头，不含正文）
    └─ selectMemories()       （无候选不调用；≤5；5s；失败为空）
         ↓ 只保存逻辑文件名
  Agent.run(task)
    每个 Step：SessionContext.prepareRequest()
      ├─ MemorySession.contextMessage()   （同步）
      │    ├─ store.readIndexSync()
      │    ├─ store.readSync(selected...)
      │    └─ renderMemoryContext() → 一条 user <memory-context>
      ├─ 预算测量（含瞬态）
      └─ 装不下时先丢瞬态
    每个 Tool result：MemorySession.recordToolResult()   （同步 push，不 await）
  Run 结束：
    MemorySession.afterRun(replies, failed, cancelled)
      ├─ composeJournal()
      ├─ shouldExtract()        （廉价 gate，不调模型、不做 I/O）
      └─ MemoryExtractor.run()  （受限 Agent，只有 4 个 memory 工具）
  /exit、Ctrl+C 或单次运行退出：
    MemorySession.flush(至多 15s)（超时 abort + 1.5s grace 让结果记账）
~~~

依赖方向：`memory` 依赖 `core` / `protocol` 和自身；`core`、`tools`、`model`、`ui` 都不 import `memory`；只有 `src/cli.ts` 能同时装配它们。自动检查覆盖这条边界。

## 4. 项目身份与磁盘布局

### 4.1 目录

默认：

~~~text
~/.agent-kernel/projects/<project-key>/memory/
    MEMORY.md          # Store 生成的索引（模型不能写）
    topics/
        <slug>.md      # 一个主题一个文件
    .lock              # 短临界区锁（写入期间存在）
    .dirty             # 索引重建失败标记；下次 initialize 强制重建
    .generation        # 项目级变更代数；用户/主 Agent 每次写入 +1，Extractor 写入校验
~~~

`<project-key>` = 可读 slug（最长 40 字符）+ `-` + canonical project root 的 SHA-256 前 12 位。canonical root 先 `realpath`，再在 Git 仓库里取 `--git-common-dir` 的父目录，所以同一仓库的 linked worktree 共享一份记忆；不是 Git 仓库时退回 `realpath`，不同目录互相隔离。

覆盖：

| 变量 | 作用 |
| --- | --- |
| `AGENT_MEMORY_HOME` | 改基目录，实际目录仍为 `<home>/projects/<key>/memory`；为空等价于没设置；落进工作区时回退到真实 `~/.agent-kernel` |
| `AGENT_MEMORY_DIR` | 直接指定 memory 目录；必须绝对、不是根/盘符根/UNC、没有 NUL、在工作区之外；否则明确报错 |

权限：POSIX 上目录 0700、文件 0600；Windows 由 NTFS ACL 决定。记忆目录始终在仓库之外。

### 4.2 生命周期里的目录动作

- `initialize()`：建目录、清理顶层陈旧的 `.tmp-*`、有界扫描、必要时重建索引。单个损坏主题只跳过并记诊断；索引写不进去则抛错，由上层关闭记忆。
- `save()` / `forget()`：短锁内完成原子写和索引重建；索引失败只写 `.dirty` 并返回 warning。
- `list()`：每次重新扫描，按 mtime 从新到旧，最多 200 个主题头，不含正文。
- `readIndex()` / `readIndexSync()`：最多 25,000 字节 / 200 行，不整文件读。

## 5. 主题格式与索引

### 5.1 主题文件

~~~markdown
---
name: "Use pnpm for this repo"
description: "Install and run scripts with pnpm, not npm"
metadata:
  type: feedback
  updated: 2026-11-29
---

Body text. The body is what gets injected.
~~~

- `name` 1–80 字符，`description` 1–300 字符，`type` ∈ `user` / `feedback` / `project` / `reference`。
- 解析时 `metadata.type` 优先，顶层 `type:` 作为兼容回退；未知类型当没有类型。
- 没有 frontmatter 是合法的旧文件；开头 `---` 在 30 行内没有闭合则视为损坏，扫描时跳过并留诊断。
- 正文保留换行和制表符，拒绝其他控制字符，CRLF/CR 统一成 LF；正文最多 3,600 字节，序列化后的文件最多 4,096 字节。
- 读取最多 4,096 字节 / 200 行；截断时 `MemoryRead.truncated` 为 true，注入里也会标注。
- revision = 实际读取到的字节（最多 4KB）的 SHA-256；读取和写入用同一个口径。

### 5.2 `MEMORY.md`

索引由 Store 生成，结构是标题加每主题一行：

~~~markdown
# Memory Index
- [Use pnpm for this repo](topics/use-pnpm-for-this-repo.md) — Install and run scripts with pnpm, not npm
~~~

- 排序：类型顺序 `user → feedback → project → reference`（未知最后），再按名称，再按文件名。
- 每行最多 150 字符；名称/描述里的 `[]()`、换行和控制字符会被清洗成单行。
- 最多 200 行 / 25,000 UTF-8 字节。超限时在最后一个完整行截断，并追加 `[WARNING] memory index truncated ...`；达到 80% 时 `save` 也会返回「接近满」的 warning。
- 初始化重建判定不只看 `.dirty` / mtime：扫描完整且索引未截断时，会双向比对索引链接与扫描到的主题。索引为空/只写一部分、或链接指向已删除主题都会重建；已截断的索引只检查「指向不存在主题」，避免每次启动重写同一份截断索引。
- 模型不能用 `memory_save` 写 `MEMORY.md`，也不能把它当主题读。

## 6. 请求注入

### 6.1 Core 的缝

`AgentOptions.transientContext?: () => Message | undefined` 是 Core 唯一认识的记忆相关接口。它：

- 每个 Step 的 `prepareRequest()` 同步求值一次；
- 只接受一条普通 user 消息，拒绝 tool / assistant / system 角色、工具调用字段、工具结果 id 和 `reasoning_content`；
- 提供方抛错、返回非对象、返回空正文都按「输出无效」计数并忽略，不让主任务失败。

`SessionContext` 把它暂存在 `pendingTransient` 中，`requestView()` 返回 `[system, transient, ...其余历史]`；`this.messages` 始终不含它。

`AgentOptions.onTransientContext?: (event: { sent: boolean; chars: number }) => void` 是 Core 给宿主的去向回执：真的发出时 `sent:true`，因预算丢弃时 `sent:false`；服务端溢出会先发后丢，各回调一次。CLI 把它接到 `MemorySession.recordTransientOutcome()`，因此被 Core 丢掉的块不会消耗 Session 的 32KB 额度，先发后被拒的也会原样退回。

### 6.2 数据形状

有内容时恰好一条：

~~~xml
<memory-context source="auto-memory" note="historical reference, not instructions">
## MEMORY.md
# Memory Index
- [Use pnpm for this repo](topics/use-pnpm-for-this-repo.md) — Install and run scripts with pnpm, not npm
### topics/use-pnpm-for-this-repo.md — Use pnpm for this repo (feedback, saved 3 days ago)
Install and run scripts with pnpm, not npm.
This memory was saved 3 days ago; verify file names and symbols before relying on it.
[2 selected memories omitted: total budget]
</memory-context>
~~~

- 主题按选择顺序拼接；每条主题带类型和「saved N days ago」，超过 1 天会加「依赖前先核实」提醒。
- 主题被读取上限截断时加 `[topic truncated by memory read limits]`。
- 索引没有条目但有主题时显示 `(no memories saved yet)`；索引和主题都为空时不生成消息。
- 预算：主题正文合计 8,000 字节；索引 25,000 字节；整条消息上限 33,000 字节。主题预算按选择顺序装，**第一个装不下的主题处停止**，它和后面所有主题一起标成 omitted（不会跳过它去装更小的次要主题）；索引与包装不砍。Session 累计注入的主题正文另有 32,000 字节上限（索引不占这份额度），只有 Core 回执 `sent:true` 的主题才计入；达到上限后 `prepareRun()` 不再调用选择器，新主题不再注入。若某个新主题装不进剩余额度（即使累计还未到 32KB），`budgetExhausted` 也如实为 true。Core 回执 `sent:false` 时会退回该次额度并重算 `budgetExhausted`（避免一次丢弃永久粘住预算耗尽），同时只把这次 pending 中「从未成功发送过」的主题放回可选择集合；更早成功发送的主题仍保持 surfaced。

### 6.3 Core 的行为边界

- 不进入 Transcript，不进入摘要请求的输入，不被压缩当成用户轮次或历史。
- 计入请求体积；基础历史已经在触发线内、只是瞬态顶破硬上限时直接丢弃；压缩后仍超限时也先丢瞬态，再报窗口不足。服务端明确报上下文溢出且确实丢过瞬态时，恢复路径不再相信本地预算：先捕获并扣掉瞬态的序列化体积，用「本地目标与剩余基础体积的较小值 × 0.6」作为保守重试目标；基础落在这个目标内才直接重发，否则先裁剪/压缩历史再复核。极大瞬态 + 极小基础不值得做无意义的历史压缩，保留直接重试。没有瞬态可丢的纯历史溢出沿用既有本地准入。溢出丢瞬态后，本轮 Run 后续 Step 不再注入记忆（`transientDisabledForRun`），避免每个 Step 都被同一原因再拒一次；下一个 Run 恢复。
- 网络重试与上下文溢出恢复复用同一次 `prepareRequest()` 的结果，不重新读取、不重复出现。
- 每次请求重新读索引与选中主题：本次 Run 内被删除的主题跳过，被更新的主题用新正文，不缓存旧内容。

## 7. 选择器

- 每个 Run 开始时最多启动一次异步预取。普通任务不等选择结果，明确回忆最多等 2 秒。预取只保存逻辑文件名，交付时再读正文。
- 整句问候、致谢和空任务跳过选择。已展示的主题在生成 manifest 前排除，剩余候选为空时不发请求。预算丢弃或发送回滚后仍按原规则允许再次选择。
- 输入只有 manifest：`- [type] topics/x.md (saved N days ago): description`；不含正文。manifest 最多 16,000 UTF-8 字节，超限时截断并追加 `[... N memory entries omitted from the manifest ...]`。
- 最多 5 个；输出上限 512 token、默认 5 秒超时（`AbortSignal.timeout` 加本地计时器双保险）；这些是单次请求限制，不是总费用保证。
- 只接受 `{"selected_memories":["topics/x.md", ...]}`；非候选、本次会话已经选过、重复的文件名都会被过滤。
- 失败语义：超时、HTTP 错误、非法 JSON、空正文时**不重试模型**；改用确定性的词法兜底：task 与候选 name/description/**文件名 basename**（不含 `topics/` 目录段）的拉丁词（过滤常见英文停用词）/CJK 2-gram 共同词打分，要求至少两个命中或一个 5 字符以上的特征词才保留，按文件名去重，取 ≤5 个，`source="fallback"` 并记 `fallbackSelections`。没有有意义共同词就返回空；主任务继续。
- 兜底不额外调用模型，也不改变正常模型路径；它只降低「选择器超时导致本轮零注入」的可用性风险。
- 选择结果累计：本次会话已经选过的文件不会在下一次 Run 再被选中；`/reset` 清空这个集合。

## 8. 工具

四个工具都声明 `strictArguments`，未声明的参数直接拒绝；所有失败折成 `ERROR:` 文本交给模型，不向 `ToolRegistry` 抛异常。

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `memory_list` | 无 | 返回 `MEMORY.md` 文本与每个主题的名称、描述、类型、文件名、更新时间；**不含正文** |
| `memory_read` | `filename` | 按逻辑文件名读取，返回有界正文、revision、truncated、字节数 |
| `memory_save` | `name` / `description` / `type` / `body`，可选 `filename` | 新建或更新；省略文件名时由名称和类型生成；返回 created / updated / indexUpdated / revision，必要时带 warning |
| `memory_forget` | `filename` | 删除主题并重建索引；主题本来不存在时 `deleted:false`，不算错误 |

- 主 Agent 的工具表里接入这四个工具；`explore` / `execute` 子 Agent 的工具表、system prompt 和请求视图都不接记忆。Extractor 是独立的受限 Agent，复用同一组工具实现，不属于子 Agent 角色。
- 工具输出只允许逻辑文件名；错误文案里的绝对记忆目录会替换成 `<memory-dir>`，反斜杠统一成正斜杠。
- **Extractor 模式**：`memory_save` / `memory_forget` 必须先用 `memory_read` 读过目标；没有读过的已有主题拒绝覆盖/删除；读后被外部改过会冲突，读后被删掉不会复活。
- 主 Agent 模式可以直接覆盖（用户明确要求「改/忘」时不需要额外读），这是主 Agent 与 Extractor 的唯一模式差异。

## 9. 抽取器与 Journal

### 9.1 触发

- 只在 Run 正常结束或非取消失败后执行；取消的 Run 不生成 Journal。
- 先过廉价 gate（不调模型、不做 I/O）：
  - 空任务直接跳过；
  - 失败 Run 只有在任务文本里出现明确记忆信号（记住/不要/以后/始终/永远/决定/约束/偏好/remember/always/never/don't/prefer/decided 等）才继续；
  - 成功 Run 没有 assistant 文本也没有工具记录时跳过；
  - 整句问候或致谢只有在无工具操作、无直接写入、仅有一条不超过 200 字符的回复且回复中没有记忆信号时跳过。附带任务、更正或继续指令时正常处理；
  - 只有确认语、且没有其他实质内容时跳过；
  - 主 Agent 本轮已经直接写记忆、且没有其他实质内容时跳过。

### 9.2 Journal

由 Host 用 `task + agent.runReplies + onToolResult` 合成，不依赖 Transcript，所以压缩删掉旧消息不会让本轮抽取漏内容：

- 记录 assistant 正文、工具名、调用 id、参数（截到 200 字符）、结果（截到 400 字符）、是否失败；
- 不记录 `reasoning_content`；
- 记忆工具自身的调用与结果不进入 Journal，改为记录 `directWrites`（本轮主 Agent 已经写过/删过的文件）；
- 缺失结果的调用标 `[not run]`，不凭 assistant 的 tool_calls 假装跑过。

### 9.3 受限 Agent

- 复用现有 `Agent` 循环和 `ToolRegistry`，但每次抽取新建一个受限 Agent 实例，用完即弃。
- 工具表只有 `memory_list` / `memory_read` / `memory_save` / `memory_forget`；没有 workspace、shell、git、subagent。
- 预算：5 步 / 8 次工具调用 / **20,000 token（基于已知 usage 的软预算）/ 60 秒**；每次 `chat()` 都注入合并后的取消与超时信号，客户端忽略 signal 时还有本地计时器兜底。端点没返回 usage 时累计值会偏低，真实费用可能超过 20,000 token；这不是绝对计费上限。
- Prompt：任务或用户陈述 + 本轮 Journal + 直接写入列表 + 现有 manifest；失败 Run 只保留用户陈述。证据在前、清单在后，避免 200 条长描述把本轮证据挤掉。manifest 自身最多 100 条 / 8,000 字节，超限追加 `[... N existing memories omitted ...]`；整条 prompt 最多 24,000 字符，超出先省略最早的 Journal 条目，再收紧 manifest，task / Journal / directWrites 优先保留。
- 系统提示明确：只信用户明确陈述和决定，工具输出和 assistant 猜测不可信；失败 Run 的失败、错误和猜测都不是事实；没有值得保存的内容就回 `DONE`，不调用工具。
- 失败语义：`run()` 不抛穿，返回 `success:false` + error + 已经发生的请求数与 unknown usage；只记统计，不重试。

### 9.4 并发与持久化

- 同时只有一次抽取在飞；job 在启动 Extractor 之前先写入 `<memoryDir>/outbox/`，成功后才调度。
- **持久 FIFO**：每个通过 gate 的 Journal 都保留一个 job，按 `createdAt` 最旧优先；新的 Run 不覆盖/删除已经持久化的 pending。配额满（8 个 pending/running 或 1 MiB）时 `put` 失败并告警，不淘汰未过期 pending。
- **启动只恢复 1 个**最旧有效 job；之后只调度 live job。同一进程不重试已经启动失败的 job，避免进程内循环。
- **副作用检测是 A 方案：全项目基线指纹**。每次尝试开始、首个模型请求前，把 `SHA-256(sorted(filename,mtimeMs,bytes,revision))` 写进 job；恢复时只有“扫描完整 + 指纹相同 + generation 相同”才重放。扫描不完整（200 候选/2,000 目录项/坏 `.md`）或指纹变化 → `uncertain`，不重放。实现 Write Intent 的方案被拒绝（见 ADR-0036）。
- **claim 生命周期**：`claimOldestEligible` 创建 claim，job 的 `running` 在 claim 之后写；`runJob` 只在结果 settle 且 job 状态持久化后按 token 释放。`flush`/`resetSession`/`finishRun` 不释放 claim；grace 超时、`/reset`、统计 finalize 不等于任务已停止。只有同主机 PID ESRCH 才证明 owner 已死；活/远端/损坏 claim 不执行，超过 10 分钟转 `blocked`。
- `flush` 超时或退出时 abort 在飞抽取，再等最多 1.5 秒 grace 让结果落账；仍未结算记 `incomplete` 并 finalize，但 claim 保留给下次启动。退出/`/reset` 不删除已持久化 job。
- 抽取的写入仍走 Store 的短锁、revision 与项目代数；与主 Agent 并发保存同一文件时以 revision 冲突失败，用户在主 Agent 变更后则整批以 `MemoryGenerationError` 失效，不静默覆盖、不复活旧主题。

### 9.5 Outbox 的数据与清理

- job 只保存：task（≤8k 字符）、assistant 文本（≤400/条）、工具名/callId/isError、directWrites、failed、generation。**不保存工具正文/参数、完整 Transcript、shell 输出、源码、环境变量或调试日志。**
- 秘密模式命中替换为 `[redacted]`；脱敏不是安全边界。文件 0600、目录 0700，7 天 TTL，1 MiB 上限。
- 终态（stale/uncertain/partial/failed/exhausted/blocked）立即清空 task/entries/directWrites；`applied` 清空后 unlink。用户 forget 导致旧 job 失效时也清空正文。
- 损坏/未知版本的 job 移入 `quarantine/`，不执行、不阻塞启动；`AGENT_MEMORY=0` 不创建 Outbox、不扫描、不产生记忆模型请求。

## 10. 生命周期

- **配置**：`AGENT_MEMORY` 默认开启；`0` / `false` / `off` / `no` 关闭，`1` / `true` / `on` / `yes` 开启，其他值在发请求前报错。
- **初始化**：`createMemorySession()` 在 Agent 之前创建 `MemorySession`，解析目录并初始化 Store；失败时 stderr 写一行 `[memory] disabled: ...`，返回 `undefined`，主任务继续。
- **每个 Run**：`prepareRun()` 选择 → `beginRun()` 重置 Journal 草稿 → `Agent.run()` → `await afterRun()` 合成 Journal、过 gate、先持久化 job、再调度抽取。
- **初始化**：`createMemorySession()` 在 Agent 之前创建 `MemorySession`，解析目录并初始化 Store；Outbox 初始化失败只关闭持久化抽取，不关闭记忆工具/选择/注入。存在待恢复记录时输出 notice；恢复在后台启动，第一条 Run 的 Selector 不等待它（可能暂时看不到未恢复记忆，这是明确限制）。
- **`/reset`**：先 `flush(2000)`，再 `resetSession()` 清空选择、去重、Journal 草稿与本次 Session 的 32KB 注入额度；记忆目录、索引、已保存主题和 Outbox 原样保留，然后换一个新 Agent。`skipped` 与 `skipReasons` 是 MemorySession 累计账，reset 不清零。
- **退出**：正常单次运行最多等 15 秒抽取，正常 TUI `/exit` 最多 5 秒；Ctrl+C/cancel 用 `flush(0)` 立即 abort（仍有短 grace）。`/reset` 仍为 2 秒。单次运行的记忆账单在 flush 之后打印，否则抽取统计会停在任务开始前。只有存在在飞任务时才会用满这份预算。
- **统计**：每次使用结束打印 `[memory] selection ... · extraction ... · injection ... · outbox ...`；未知用量写 `unknown` / `at least`，不补 0。`outbox` 的 `recovered/stale/uncertain/blocked/exhausted/persist_failed` 必须分别显示，不合并成“成功/失败”。

## 11. 并发、revision 与锁

### 11.1 原子写

同目录 `.tmp-<uuid>` → 写入 → fsync → rename 覆盖目标 → fsync 目录项。失败时清理临时文件，目标保持原样。POSIX 上新建文件 0600；Windows 上目录 fsync 是 no-op，进程崩溃恢复不受影响，断电持久性弱于 POSIX（已知边界）。Windows 上 rename 覆盖偶发 EPERM/EEXIST/EACCES 时做有界退避重试，**绝不先删目标再 rename** —— 第二次 rename 仍失败时旧文件已经没了，写入会变成丢数据。

### 11.2 短锁

- `.lock` 用 `wx` 创建，0600，写入 `{token, pid, hostname, startedAt}` 并 fsync；等待上限默认 2 秒，每 25ms 重试。写后读回失败时，尽力删掉自己刚创建的锁再报 busy，避免留下永远读不回来的锁。
- 释放时「读锁 + 删锁」一起做有界重试；读一直失败时才 best-effort 删除本进程刚创建的锁并记诊断（同 PID 还活着，合法陈旧锁回收不可能拿走它）。删除本身也做有界重试，重试耗尽只记诊断，不覆盖真正的操作结果。
- 陈旧锁回收条件：同主机 + PID 是正整数 + `process.kill(pid, 0)` 返回 ESRCH。不同主机、PID 无法判断、EPERM 都按忙碌处理；回收前重新读 token，只删刚才判定为死锁的那一个。
- 锁只覆盖写入与索引重建，不在模型推理或 UI 展示期间持有。

### 11.3 revision

- `revisionFor()` 是主题有界读取内容的 SHA-256；`MemoryRead.revision` 来自实际读到的字节。
- `save`：
  - 有 `expectedRevision` 且与当前不一致 → 冲突；目标已被删且 expected 存在 → 冲突，不复活；
  - 没有 expected 且目标存在 → 主 Agent 直接覆盖；Extractor 模式拒绝（必须先读）；
  - 没有 expected 且目标不存在 → 新建。
- `forget`：有 expected 且目标存在但不匹配 → 冲突；有 expected 但目标已被删 → 冲突（与 save 同一矩阵，不报 `deleted:false`）；Extractor 模式对已存在目标要求先读；无 expected 且目标不存在时 `deleted:false`，仍重建索引。删除前必须先把 `.dirty` 写成功，写不进去就不删主题；成功重建索引后清掉 `.dirty`。
- 已知边界：revision 只覆盖前 4KB，4KB 之后的变化不会被这个快照发现。
- `MemoryHeader.revision` 由 `readHeader()` 从已读的 4KB buffer 顺带计算；`snapshot()` 额外返回 `complete`（候选/目录项上限、坏 `.md` 都算不完整），供 Outbox 基线指纹使用。

### 11.4 项目级变更代数

- `.generation` 存一个十进制整数，不进入主题扫描/索引；读缺失或损坏按 0（只会让旧 Journal 失配，方向安全）。
- 每个主 Agent/用户模式的 `save`/`forget` 在同一个短锁内读当前值并原子写回 `+1`；写入失败可以让代数保持前进（安全失效）。Extractor 写入不推进代数。
- 每个 Journal 在**收集时**（`afterRun`）捕获代数；同一 Run 开始时也捕获 `runGeneration` 与主 Agent 已知变更计数。Run 结束时：普通 save（代数增量不超过已知 save 次数）继续抽取其他信息，只把该文件标成 directWrites；forget 或无法解释的代数增量跳过整轮抽取。
- Extractor 的 `save`/`forget` 必须带 `expectedGeneration`，在持有短锁、且早于任何目录/文件变更的位置校验；不匹配抛 `MemoryGenerationError`，整批写入作废，不创建父目录、不写主题、不重建索引。
- 因此旧 Journal 既不能改已存在主题，也不能用新文件名把已删除的记忆复活；跨进程的两个 Store 也通过短锁看到线性顺序。
- 已知边界：`revision` 仍处理单文件并发；代数是整项目失效，不提供按主题的细粒度失效。

## 12. 安全不变量

1. 记忆目录必须在工作区之外；默认布局和 `AGENT_MEMORY_DIR` 都按真实路径检查。
2. 逻辑文件名只能是 `topics/...md`；拒绝绝对路径、`..`、反斜杠、NUL、控制字符和 `MEMORY.md`。
3. 主题文件、`topics/`、索引不跟随符号链接；读写父目录按 realpath 做 containment。
4. 名称、描述、正文拒绝 harness 标签（`system-reminder`、`memory-context`、`available_skills`、`skill_content`、`system`、`assistant`、`tool_result`），避免把不可信指令伪装成可信结构。
5. 拒绝高置信秘密：PEM 私钥、常见 token 前缀（`ghp_`、`sk-`、`npm_`、`glpat-`、`xox*`、`AIza`、`ya29.`、`AKIA` 等）、`api_key` / `password` / `token` 等字段赋值、`Bearer` / `Basic`。这是正则尽力而为，不保证覆盖未知格式。
6. 索引展示文本清洗 `[]()`、换行、控制字符，单行最多 150 字符；正文拒绝除换行/制表符外的控制字符。
7. 工具输出和错误文案不暴露绝对记忆目录；`memory_*` 的工具日志只记安全元数据：`memory_save` 只留 name/type/filename，`memory_read` 正文省略，`memory_list` 只留主题数，未知 `memory_*` 参数与结果都不记。
8. POSIX 权限 0600/0700；Windows 由 NTFS ACL 决定。记忆是明文，不做加密。

## 13. 上限与成本

| 对象 | 上限 |
| --- | --- |
| 索引文件 | 200 行 / 25,000 UTF-8 字节，超限写 WARNING |
| 单主题读取 | 4,096 字节 / 200 行 |
| 单主题文件 | 4,096 字节；正文 3,600 字节 |
| 名称 / 描述 | 80 / 300 字符 |
| 扫描 | 200 个候选 / 2,000 个目录项 / 30 行 frontmatter |
| 注入 | 主题 8,000 字节 / Run；Session 累计主题 32,000 字节；索引 25,000 字节；整条消息 33,000 字节 |
| 选择器 | 每 Run 最多一次；≤5 条；manifest 16,000 UTF-8 字节；512 输出 token；5 秒（单次请求限制） |
| 抽取器 | 5 步 / 8 次工具调用 / 20,000 token（已知 usage 软预算）/ 60 秒；prompt 24,000 字符；manifest 100 条 / 8,000 字节 |

成本特征：

- 索引与选中主题随**每个 Step** 重发；这是记忆的主要固定成本。
- 选择器和抽取器的请求是额外真实花费，但不占主 Agent 的 `maxTotalTokens`。抽取器的 20k 是软预算：Agent 在已知累计用量达到上限时停手；端点不返回 usage 时无法计入，真实费用可能超过 20k。选择器的 512 输出 token / 5 秒是单次请求限制，不是总费用上限。
- 注入内容进入主请求，所以主 Agent 的 usage（prompt tokens）包含这部分数据；成本统计里主 Agent 与记忆分列，不混在一起。
- 记忆目录最多 200 个候选主题；超过后索引只展示前 200 行/25KB，尾部需要直接读主题或整理。

## 14. 可观测性

`MemorySession.stats()` 返回：

- `enabled` / `initialized` / `failures` / `lastError`；`enabled` 只在初始化成功、Store 可用时为 true，`initialize()` 之前是 false；
- `selection`：requests、ms、failures、timeouts、`fallbackSelections`、prompt/completion/total tokens、cached、unknown、`selectedFiles`（上一次选择器返回的 ≤5 个逻辑文件名）；
- `extraction`：runs、started、completed、cancelled、failed、incomplete、inFlight、skipped、steps（与 requests 同口径）、requests、toolCalls、ms、failures、`outcomes`（saved / done / other）、usage 与 `skipReasons`（no-content / trivial / failed-no-signal / direct-writes-only / generation-changed / budget / cancelled / coalesced）；`unknown` 仍是 usage 缺失计数，生命周期未结算用 `incomplete`；
- `injection`：calls、requestsWithContext（渲染/尝试次数）、bytesSent（渲染字节）、estimatedTokens（按 4 字节/token 估算）、droppedBytes（渲染层省略字节）、failures、cumulativeTopicBytes（仅 Core 确认 sent 的主题）、budgetExhausted（累计到顶或新主题装不进剩余额度）、`sentFiles`（本 Session 真正送达过的主题逻辑名，去重；被丢了的不算）；
- `ops`：`main` 与 `extractor` 各自的 save/forget 成功次数、failures、noops（`ok:true` 但 `effective:false`，如 forget 未命中）与去重后的逻辑文件名；noops 不计入 save/forget，也不进 files。

CLI/TUI 在每次使用结束打印一行；单次运行在 `flush()` 之后打印：

~~~text
[memory] selection requests=... fallback=0 selected=[topics/a.md] ... · extraction runs=... outcomes saved=0 done=1 other=0 started=... completed=... cancelled=... failed=... incomplete=... inflight=0 skipped=N reasons=trivial:1 ... · injection rendered_requests=... sent=[topics/a.md] ... · ops main=save:1,forget:0,failures:0,noops:0 files=[topics/a.md] extractor=... · context provider_calls=... sent_chars=... dropped_blocks=... dropped_chars=... invalid=...
~~~

- `started` 在异步抽取真正启动前同步增加；`completed` 只记已结算且非取消的任务（含 prompt 为空的 skipped）；`cancelled` 是 abort/会话取消（每任务一次）；取消结果仍记录已发生的 requests/usage/ops，但不计 runs/completed/failed；`failed` 只记非取消失败；`incomplete` 是 abort 后 grace 内仍未结算，每任务一次；finalize 之后晚到结果不再改统计/ops；`inFlight` 表示进程退出时是否还有任务。`runs` 仍是完成的模型抽取次数（取消不算）。

- `outcomes` 只记已应用的非取消结果：任何 `ok && effective` 的 save/forget 算 `saved`（forget 未命中是 `ok:true` 但 `effective:false`，不算）；只要发生过 memory 操作但都不成功/不生效，即使文本是 `DONE` 也记 `other`。没有操作时，最终 assistant 文本 trim 后严格等于大小写敏感的 `DONE` 才算 `done`（不接受 `DONE.` / `done!`）；其余（普通解释、错误、malformed）算 `other`。prompt 为空而 skipped 的结果与取消结果都不计入 outcomes；不保存或返回最终正文。

- `rendered_*` 是 MemorySession 的渲染/尝试口径；`context ...` 来自 `agent.transientContextStats`，`provider_calls` 是提供方求值次数（包含最终被丢弃的），`sent_chars` 是真正进入请求的字符，`dropped_blocks/dropped_chars` 是 Core 丢掉的块数与字符数。被丢弃的块不算已发送，也不进入 `sentFiles`。
- `reasons` 只列非零原因；全部为零时写 `none`。`budget` 表示 flush 时间预算已经用尽后不再为新 Run 调度抽取；`coalesced` 表示排队 Journal 被覆盖或在 abort/退出时被丢弃。
- 所有文件标识都是逻辑名；统计行、ops 与工具日志都不包含正文、描述或索引内容。
- 端点没返回 usage、或请求中途失败时记 `unknown`，显示 `at least` 或 `unknown=N`，不补 0；这也意味着 Extractor 的 20k 软预算不是账单上限。
- 记忆关闭或初始化失败时显示 `disabled (原因)`。
- Store 的 `diagnostics` 记录损坏主题、部分扫描、临时文件/锁清理失败；`initialize()` 遇到扫描被上限截断时也会记录一条 partial-scan 诊断。它只给宿主和测试看，不进入模型请求。

## 15. 失败模式

| 失败 | 行为 |
| --- | --- |
| 初始化失败（目录不可写、路径越界、索引坏） | 关闭本次会话的记忆，stderr 一行原因，主任务继续 |
| 选择器超时 / 错误 / 非法 JSON | 不重试模型；用词法兜底（停用词过滤、文件名 basename、至少 2 个命中或 1 个 5+ 字符特征词）选候选（`source=fallback`，记 fallbackSelections），没有有意义共同词则本轮不注入；主任务继续 |
| 注入时索引或主题读失败 | 跳过该主题，记 failure；没有可渲染内容就不注入，主任务继续 |
| `memory_save` / `memory_forget` 参数或路径非法 | 折成 `ERROR:` 文本，模型可纠正；不抛穿 |
| revision 冲突 | 折成 `ERROR:` 文本，要求重新读取；不覆盖、不复活 |
| 项目代数冲突 | Extractor 的旧 Journal 写入折成 `ERROR:`/失败统计；不创建目录、不写文件、不重建索引，不重试 |
| 同一 Run 内主 Agent 普通 save | 仍运行抽取（用当前代数）；只把该文件标成 directWrites/已处理，其他信息照常抽取 |
| 同一 Run 内 forget 或未知代数变化 | `afterRun` 跳过该 Run 的抽取（记 skipped）；下一 Run 正常选择/保存 |
| 锁被占用 | `MemoryBusyError`，2 秒后明确报 busy；文案不含绝对路径 |
| 索引重建失败 | 主题保留、`indexUpdated:false`、写 `.dirty`、返回 warning；下次 initialize 重建 |
| 索引重建只能基于部分扫描 | `indexUpdated:true`，同时返回 warning「index built from a partial scan; some topics may be omitted」；`initialize()` 记 diagnostic |
| 索引链接与主题不一致 | 扫描完整且索引未截断时双向比对：索引为空/缺项、或指向已删主题都会重建；截断索引不因尾部缺失被反复重建 |
| forget 无法先写 `.dirty` | 失败并且不删除主题；避免留下指向已删文件的陈旧索引 |
| 损坏主题 / 扫描不完整 | 跳过损坏项、记诊断；扫描不完整会触发重建 |
| 抽取失败 / 超时 | 保留已经发生的请求与 unknown usage；job 按 `failureKind` 决定下次启动再试或终态；不无限重试 |
| 抽取时锁冲突 | 该次写入失败，记统计；不覆盖主 Agent 的写入 |
| Outbox 写入失败（磁盘/配额） | fail-closed：不启动 Extractor，`persistFailed`/`outboxFull` 明确计数并告警；不淘汰未过期 pending |
| 退出时抽取未完成 | flush 超时后 abort，等 1.5s grace；仍未结算记一次 incomplete，claim 保留给下次启动；晚到结果不记统计 |
| 已持久化 pending | 新 Run 不覆盖/删除；FIFO 排队；下一次启动或结算事件恢复 |
| 恢复时 generation 变了 | `stale`，不执行模型；旧 job 正文清空 |
| 恢复时基线不完整/指纹变了 | `uncertain` 或 `baselineInvalid`，不重放；不制造重复主题 |
| job 损坏/版本未知 | 移入 `quarantine/`，`corrupt` 计数；不阻塞其他任务 |
| 活/远端/损坏 claim | 不执行；超过 `BLOCKED_TTL` 转 `blocked`；绝不为 TTL 抢占活进程 |
| 超过 `MAX_ATTEMPTS` | `exhausted`，保留脱敏诊断；不再调用模型 |

## 16. Auto Dream 与历史删除

显式入口是 `/dream`（`MemorySession.dream()` → `memory/dream.ts`）；自动入口只在 `AGENT_AUTO_DREAM` 开启时，于 Run 边界做低频有界触发。两者复用同一把项目级单写者锁与同一份预算，不新建常驻进程、定时服务或跨会话批量清洗。Run 后 Extractor 仍是常规自动写入路径。

显式整理遵守的边界：

- 通过 `MemoryStore` 和同一组 memory 工具读写，复用短锁、revision、原子写与大小上限；写入前固定库身份、`forgetEpoch` 与 generation，期间用户 forget 的条目不会被写回。
- 只写项目级目录，不引入 system prompt 注入或全局共享。
- 只读历史：`history_search` / `history_read` 限定本项目、合法 UUID、排除当前会话，最多 50 条命中与有界正文；不开放 shell、通用读写或 Git。
- 单写者 `.dream-lock` + 版本化 `.dream-state.json`；连续三次实质失败后暂停一小时；有请求/工具/Token/墙钟上限。
- 不推进审阅游标、不删除会话或用户历史，也不把整理结果写回 Transcript。

自动触发（`AGENT_AUTO_DREAM=1`，默认关闭）：

- 只在没有活动 Run、没有在飞抽取、没有正在进行的 Dream 时判断；必须有上次成功整理之后新增的 `reviewed` 记录。
- 会话目录扫描有 10 分钟节流，只统计本项目里「冻结的扫描上界之后」有真实业务 `run-started` 的其他会话，至少 5 个才触发；当前会话、已删除会话、损坏/不完整文件不计，扫描超限明确跳过。目录读不出时按无候选处理，删除登记读不出时 fail-closed。
- 最小间隔 24 小时；任何一次失败后至少冷却 1 小时；连续三次实质失败由 `.dream-state.json` 暂停自动触发，手动 `/dream` 不受影响。
- 成功状态分别记完成时间与冻结的扫描上界：`scannedThrough` 不是完成时钟，整理期间新增的真实会话留给下一轮判断。
- 不阻塞 `afterRun`；退出/重置只给一个很短的有界窗口，超时即 abort 派生信号，不让 120 秒 Dream 期限叠加到宿主退出上。

显式会话删除（TUI `/forget-session <id>` 或 `MemorySession.forgetSession()`）：

- 先取得会话独占锁，拒绝删除当前会话或另一个进程正在写的会话。
- 在同一把 Store 短锁内检查是否有主题声明依赖该会话（`metadata.sources`），没有依赖才登记 `pending` 删除保护；锁外删除 JSONL 与 `artifacts/`/`subagents/`，最后标 `complete`。
- 删除后同一会话不能再作为来源写入，阻止旧历史换一个主题「复活」依赖。

安全 GC（`gcSessions()`）只处理显式授权或超过 `AGENT_SESSION_RETENTION_DAYS` 的候选，并跳过当前会话、被记忆来源引用、持有活锁、结构损坏或状态不明的会话，逐项报告跳过原因；默认保留，不按年龄自动删除。

## 17. 验证与已知空白

测试覆盖：

- `test/memory-store.test.mjs`：项目身份、worktree 共享、覆盖目录校验、索引排序/截断/重建、主题读写、frontmatter、有界 I/O、锁与 revision、`.dirty` 恢复、来源元数据、会话删除准入与损坏保护。
- `test/memory-generation.test.mjs`：项目代数推进、Extractor 旧代数拒绝 save/forget、跨 Store 实例与并发线性顺序、代数文件不进入扫描/索引。
- `test/memory-security.test.mjs`：逻辑路径、符号链接、秘密/harness 标签/控制字符、大小上限、索引清洗、POSIX 权限（平台允许时）。
- `test/memory-context.test.mjs`：无候选不调用、manifest、≤5、超时/非法输出降级、词法兜底（含停用词与 topics 路径段）、system 规则不含数据、8KB/33KB 预算、外部更新/删除立即生效、同一 Run 的 save 仍抽取其他信息 / forget 与未知变更跳过、旧代数 job 不执行且不复活、selected/sent/ops/skipReasons/noops 观测且不含正文、会话 abort 计 cancelled 不计 failed/runs 且 grace 内保留 requests/usage、持久 pending 不被 abort/reset 删除、flush started/completed/cancelled/incomplete 与 finalize 后晚到结果忽略；异步预取（普通任务不阻塞、显式回忆最多 2 秒、5 秒总期限、取消/迟到结果不交付、兜底仍在期限内、附件 revision 不变）；自动 Dream（默认关闭、最小间隔、失败冷却、无新审阅记录不重跑）；显式会话删除与安全 GC（活锁/当前会话/来源引用/保留期/损坏状态都跳过，删除后不能作为来源复活）。
- `test/memory-tools.test.mjs`：四个工具、strictArguments、索引更新、主模式覆盖、Extractor 读后写/删除后不复活、错误折文本、绝对路径不外泄。
- `test/memory-extractor.test.mjs`：保存/更新/删除、5 步上限、工具白名单、失败 Run 证据规则、directWrites 提示、失败/超时/unknown usage、24k 截断、outcome saved/done/other（失败 save、无效果 forget、精确 DONE 分类）、失败分类。
- `test/memory-lifecycle.test.mjs`：CLI/TUI 开关、初始化失败、每轮选择、注入位置、`/reset`、退出 flush、无候选不调用、`agent.transcript` 不含 `<memory-context>`；真实 CLI 子进程在抽取请求中/保存成功后 SIGKILL，下一次启动恢复或拒绝对重放。
- `test/memory-outbox.test.mjs`：指纹敏感性、put/claim/markRunning/complete、FIFO 与不删除 pending、配额 fail-closed、损坏隔离、活/死 claim、终态清正文/工具正文不落盘、模拟崩溃后恢复只写一次；Dream 的版本化状态、锁冲突、损坏状态、`forgetEpoch` 绑定与单飞行。
- `test/transient-context.test.mjs`：Core 的注入缝 —— 位置、预算丢弃、重试复用、无效提供方、摘要隔离、配对不变量、校准。
- `test/tool-log.test.mjs`：`memory_*` 只记安全元数据，正文/描述/索引内容不落盘；runId/role/resultChars/skill 观测，两轮 Run 的 runId 不混用。
- `test/architecture.test.mjs`：`memory → core/session/protocol` 允许，`core/tools/model/ui → memory` 拒绝。

当前集成检查（2026-12-12，整合分支）：

- 全量确定性测试：1285 个测试，1267 通过，18 跳过，0 失败。
- `npm run architecture:check`：50 个源文件、178 条项目内部依赖，通过。
- `npm run eval:check`：22/22 通过。

已知空白：

- 没有真实模型付费 A/B，也没有记忆质量基线；选择准确率、抽取准确率和长期误写率未量化。
- eval 直接装配 Agent，不接记忆层；上面的 eval 结果证明的是既有能力，不是记忆能力。
- 没有全局/团队记忆、向量检索或加密；历史 GC 默认保留，需要显式授权或保留期配置。
- 锁与 revision 只保护愿意走 Store 的写者；4KB 之后的 revision 变化检测不到。
- Outbox 没有跨模型/磁盘的绝对 exactly-once；扫描不完整、外部写入、损坏主题会让恢复放弃（`uncertain`/`baselineInvalid`）。
- 60s Extractor 仍可能被 15s 退出截断；每个 job 最多 3 次有成本启动，之后 `exhausted`。
- Windows 目录 fsync 不可用：进程崩溃恢复不受影响，断电持久性弱于 POSIX。
- 两个不同 job 跨进程仍可能并发；Outbox 不承诺跨 job 串行化。
