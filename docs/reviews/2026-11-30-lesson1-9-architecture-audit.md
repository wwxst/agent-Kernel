# Agent Kernel 第一至第九课基础架构重新审计与简化方案（修订版 2）

> 状态：**只读审计与方案设计，未修改产品代码，未合并 PR，未执行付费模型评测，未继续实现 Outbox，未进入第十课。**
> 审计基线：`main` `9cdb3c1`；PR #75 分支 `origin/feat/auto-memory-2026-11-28` @ `6132047`；Outbox 分支 `origin/fix/auto-memory-durable-outbox` @ `0864e98`。
> 本文是修订版 2：已按独立 Reviewer 的 5 条 blocking 意见修正“基础层无条件优先”“S2 证据选择性引用”“删除 Attempts 后无界重试”“SessionStore 无安全契约”“复杂度三套数字”五处问题。Reviewer 原文见 `.scratch/audit/2026-11-30/REVIEW.md`，裁决见 §13。
> 归档说明：本文件是本地审计记录 `.scratch/audit/2026-11-30/REPORT.md` 的发布副本，正文与原记录一致；证据附录仍只存在本地工作区（`.scratch/` 已被 .gitignore 排除，不入库），定稿哈希以本地 `REPORT.md.sha256` 为准。
> 证据分级：**A** 代码/原始字节事实；**B1** 摘录且源模块保留；**B2** 摘录但源模块未保留；**C** 设计声称；**R** 2.1.88 恢复源码；**N** 未证实。`2.1.88` 一律 R，`2.1.304` 一律 A/B1/B2，两者不互相冒充。

---

## 0. 结论摘要（先看这里）

1. **Claude 的基础不是 Outbox，而是“可持久化的会话日志”。** 2.1.88 把每个 session 写成 append-only JSONL，每条消息带 `uuid` / `parentUuid`，压缩用一个持久化的 `compact_boundary` 截断链；resume 靠“读文件 + 走父链 + 读时修复”。自动抽取是 query loop 结束后的 fire-and-forget 副作用，游标在内存里，失败就下一轮重抽。**在会话/记忆路径上，2.1.88 没有 RunJournal、Outbox、Claim、Fingerprint、Write Intent、持久化 Generation/Revision；2.1.304 的抽取编排未证实，不能把 2.1.88 的“没有”写成 2.1.304 的事实。**（`utils/sessionStorage.ts:202-205,1039-1064,1040,1839-1956,2069-2094`；`services/extractMemories/extractMemories.ts:307,415-435,497-502`；`claude-version.md` §5）
2. **Kernel 确实缺 L1 会话基础层，但“缺”不等于“现在就该做”。** 当前 Session 就是一个 `Agent` 实例的生命周期：Transcript 是内存数组，`Message` 没有 id/parent，没有 session 文件、没有 resume、没有事件流、没有资源生命周期 owner（`src/core/session-context.ts:155`；`src/protocol/types.ts:57-72`；`src/cli.ts:192-264`）。`docs/architecture.md:297-309` 把“跨进程 Session 恢复”列为**当前刻意没有的层**——这是产品决定，不是代码缺陷。**只有当我们决定保留“自动抽取”或明确增加“resume”时，它才升级为必须补的基础层。**
3. **Outbox 不是被证明必要，而是被定义为必要。** 它修复的窗口比“窄段”宽（从抽取开始到第一次 save 之间，S2 实测约 15s、3 请求、2 工具），但恢复质量更低：job 只存 assistant 文本与工具元数据，恢复时工具输出是占位符（`journalFromJob` 用 `[tool output not persisted]`）。最关键的 S2 轮次“保存成功、统计未完成”，在 Outbox 下会被基线指纹判 `uncertain` 且不重放（`.scratch/audit/auto-memory-durable-recovery-design.md:38`）。所以 Outbox 的真实收益是“请求前/请求中未写”的恢复，代价是 917 行非空 `outbox.ts` + 528 行 session 改动 + 522 行测试 + 第二份用户文本隐私面。
4. **自动抽取不是“0 价值”，而是“有窄的正面信号、宽的价值未证明”。** 必须区分两组证据：
   - **pre-fix**（`314e2c9`）：12 次真实运行自动抽取 0 次有效保存；
   - **post-fix `s2-retest`**：B 组 **3/3 保存成功、3/3 跨进程召回成功、2/3 完成**；1/3 在保存后被 15s flush 判 cancelled（`s2-retest/RESULT.md:10-18,30-34`）。
   正确的结论是：**合成 S2 证明“能保存、能召回”，但没有证明 broad value；15s/10–15s 延迟和 completion 统计是当前 blocker。** 不应该用 pre-fix 的 0 保存去论证“自动抽取无价值”，也不应该用 2/3 完成去论证“Outbox 必要”。
5. **机制裁决：** 保留 **Revision、短写锁、原子写、`.dirty`/索引重建、有界读、路径/符号链接/秘密校验、0600/0700**；**Generation 在自动抽取启用时必需**（一个计数器 + “任一主写入使旧抽取整批失效”，不是现在的 known-mutation 特判）；**Claim 用“项目级 extraction lease”替代**（不是 per-job claim，也不是完全删除）；**Fingerprint 删除**；**Write Intent 继续不实现**；**Outbox / RunJournal / 11 态 / FIFO/quota/TTL/quarantine / attempts-refund / coalescing / fallback selector 删除**。**Attempts/backoff 不能删，要落到 cursor 上。**
6. **PR #75 不应按现状合并。** 建议顺序改成：
   - **先做无争议修复**（不新增框架）：`Workspace.close()`/`Agent.dispose()`、abort 杀后台任务、cleanup latch 让 Run 失败/退出码非 0、统一工具失败口径、`assembleAgent` 合并；
   - **再做显式记忆**（已有 S1/S3/S4/S5 真实 A/B，不依赖 transcript），默认关闭；
   - **只有用户明确批准 resume 或决定保留自动抽取后，才做 SessionStore**；
   - 自动抽取放在 base 之后，用 transcript cursor + 项目级 lease + 有界 attempts，不用 Outbox。
7. **不要建“大型通用框架”，但要写清 job 不变量。** 现在不建通用 JobRunner/调度器；等 Task/后台任务真正需要跨进程恢复时，在同一份 `SessionRecord` 上增加 `job` 记录类型。P1 的设计里先写一页 **job invariants**（id/owner/lease/attempts/终态/取消传播），只写语义不写调度器；否则下一轮很可能再复制一个 Outbox。
8. **不能为简化牺牲的底线：** 记忆目录在仓库外、逻辑文件名白名单、拒绝符号链接/路径穿越、原子写、短锁、revision 冲突检测、删除语义、秘密拒绝、0600/0700、记忆是“数据”不是 system 指令、`AGENT_MEMORY=0` 时零记忆请求。**SessionStore 同样需要 0600/0700、UUID/路径校验、单写者锁、保留期、秘密面说明、flush 失败可见。**
9. **复杂度必须诚实：本方案不是把 main 变小。** 以非空行计，main 约 12,875 行；Outbox 分支约 19,804 行（Memory 6,220 行）。显式记忆 + base + 可选抽取后，总量约 16,900–18,100 行：**相对 main 净增约 4,000–5,200 行，相对 Outbox 少约 1,700–2,900 行**；如果重写 store、只保留显式记忆，可到约 15,000–15,800 行（相对 Outbox 少约 4,000–4,800 行）。**“避免合并一个 6,220 行的未合并分支”不是“删除 3,000 行 main 代码”。**
10. **最终判断：** 有条件批准。批准“不合并 Outbox、保留 Memory 安全边界、显式记忆先行、自动抽取先修延迟再决定”；不批准“把 SessionStore 当无条件 P1”“删除 Attempts 后 at-least-once 足够”“自动抽取 0 价值”。详见 §13。

---

## 1. 研究范围、方法与证据边界

### 1.1 研究对象

| 对象 | 版本/来源 | 本报告中的用途 | 证据级别 |
| --- | --- | --- | --- |
| Claude Code 2.1.88 恢复源码 | npm `cli.js.map` 的 `sourcesContent`，约 1,900 个源文件 | 主证据：Loop、Session、Transcript、Compact、Memory、Tools、Hooks、Subagent、Todo、Skills、后台任务 | R |
| Claude Code 2.1.304 提取资料 | 保留的 13 个 CLI JS chunk（每块第 10 行 `// Version: 2.1.304`）+ 第二轮摘录 | 交叉确认：transcript `.jsonl`、compact boundary、hooks 事件、memory 选择器、后台 memory 进程 | A/B1/B2 |
| Claude Desktop 3.1623.1 资料 | 只有 `bundled-skills/manifest.json` + 6 个 `.skill` 包 | 只证明“随包 6 个 Skill”；不证明 Desktop 的 session/memory 实现 | A（范围极窄） |
| agent-Kernel | `main` `9cdb3c1` | 当前真实实现与调用链 | 代码事实 |
| PR #75 / Outbox | `6132047` / `0864e98` | Memory 设计与复杂度取证 | 代码事实 + 测试事实（读断言） |
| 历史审计/评测 | `eval/baselines`、`.scratch/audit` | 真实运行证据与已知缺口 | 归档事实 |

### 1.2 方法

1. **先追调用链，再评价设计。** 每条结论要求“入口 → 中间函数 → 状态落点 → 失败路径”的源码位置；没有调用链的“架构评价”不作为证据。
2. **版本隔离。** 2.1.88 的 `microcompact` 与 2.1.304 的同名字符串不是同一机制；2.1.304 的抽取编排未保留，不能把 2.1.88 的 fork/游标写成 2.1.304 事实（`claude-version.md` §5）。
3. **证据分级。** 设计文档、ADR、PR body 只算 C；测试只算 B（读断言，本阶段不新增执行）；真实模型评测只算“旧提交上的行为”，不能当当前 HEAD 成绩。
4. **区分“没有”与“不应该有”。** `docs/architecture.md:297-309` 明确列出的“刻意没有的层”，是产品决定；只有用户批准新增需求，才转为缺陷。
5. **只读。** 本阶段未修改 `src/`、`test/`、`eval/`；只写 `.scratch/audit/2026-11-30/` 下的审计文件。

### 1.3 已知限制

- 2.1.88 恢复树缺 6 个类型/状态模块（`types/message.ts`、`query/transitions.ts`、`state/AppState.ts`、`reactiveCompact.ts`、`contextCollapse/index.ts`、`messageQueueTypes.ts`），因此类型全集、reactive compact 细节列为未证实。
- 2.1.304 只有部分 chunk；主 turn loop、子 Agent 工具名、索引文件名常量、单文件召回上限数值未证实。
- Desktop 资料没有主程序、session、memory、compact、hooks 实现，不能外推。
- 当前 HEAD 没有 v7 真实基线；v6 63/66 来自 `dfcaf8a` 的精简 eval 装配，不代表当前 CLI。
- 本阶段禁止付费模型评测，因此“真实价值”只能引用已有归档，不能新增。
- 本报告的复杂度数字统一用**非空行**口径（见 §11）；`git show` 总行数另列，避免混用。

---

## 2. Claude Code 的真实基础架构及调用链

### 2.1 一个循环，两个入口

Claude 不是“每个功能一个循环”。它只有一条 `query()`：

```
交互式 REPL
  → REPL.tsx: for await (const message of query(...))     (REPL.tsx:2793-2803)
非交互 / SDK
  → QueryEngine.submitMessage() → query(...)              (QueryEngine.ts:209, 1186-1291)

query() 的一次迭代：
  messagesForQuery = getMessagesAfterCompactBoundary(messages)   (query.ts:365)
  → tool result 预算 / snip / microcompact / collapse / autocompact (query.ts:379-468)
  → prepend user context / memory attachments                     (query.ts:660)
  → 请求模型（流式）
  → assistant 消息（一个 content block 一条）                      (claude.ts:2192-2211)
  → 若含 tool_use：执行工具，把 tool_result 作为 user 消息回灌       (services/tools/toolExecution.ts:1456-1473)
  → 否则结束本轮
```

关键点：

- **循环判据不是 `stop_reason`，而是“本轮有没有 tool_use block”**（`query.ts:826-835`）。7 个续跑 reason 只是诊断标签。
- 交互式**不经过** `QueryEngine`；`QueryEngine` 只服务 headless/SDK。两者最终都调同一个 `query()`。
- 工具结果就是一条 `user` 消息里的 `tool_result` block，没有独立事件总线（`claude-features.md` §1.3–1.4）。
- **`is_error` 有两层，不能合并：** Claude 的 `is_error` 是“模型看到的错误”（未知工具、校验失败、权限拒绝、抛错、被打断）；**Bash 非零退出不算 `is_error`**（`BashTool.tsx:621`）。Kernel 的 `ToolExecutionResult.isError` 还承担宿主侧失败可见性（非零退出、进程树未确认），必须保留。正确做法是**显式区分“模型侧错误”与“宿主侧失败”**，而不是把两者合成一个字段。

### 2.2 Session 生命周期：对象只是一个句柄，真相在 JSONL

- **Session id 在启动时生成**，随 query context 流动；会话文件路径是 `~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl`（`sessionStorage.ts:202-205`）。
- **每次用户输入不是新建 session**；REPL 复用同一 session，直到 `/clear`、resume 或退出。
- **transcript 是 append-only JSONL**，每条记录自包含：`uuid`、`parentUuid`、`isSidechain`、`agentId`、`sessionId`、`cwd`、`version`、`gitBranch`、`slug`、`userType`、`entrypoint`，再展开消息字段（`sessionStorage.ts:1039-1064`）。
- **写入不是“每条立即落盘”**：先入进程内队列，100ms 定时批量 append（`sessionStorage.ts:567,618-632,645-686`）。`await recordTranscript()` 只保证“入队”，不保证“落盘”；只有 `flushSessionStorage()` 才真正 flush，且默认只在 eager-flush/cowork 或退出 cleanup 时调用（`QueryEngine.ts:1073-1080`）。
- **失败处理不可照抄**：写失败会静默丢批次（`drainWriteQueue` 先 splice 后写、无 try/catch），transcript 全程无 `fsync`，跨进程无锁（`claude-core.md` §3.3）。这是 Claude 的真实弱点，不是要复制的“成熟方案”。
- **compact boundary 是持久化截断点**：boundary 记录 `parentUuid=null`，保留段用 `compactMetadata.preservedSegment{headUuid,anchorUuid,tailUuid}` 在 load 时重接（`sessionStorage.ts:1026-1041,1839-1956`）。读侧从最后一个 boundary 之后取上下文（`messages.ts:4643-4656`）。

### 2.3 Resume：三件很土的事

Claude 的 resume 算法可以压缩成：

1. **读文件成 Map**：按 uuid 建表；>5MB 先只读 boundary 之后，再补元数据；更大则解析前剪死分支（`sessionStorage.ts:3472-3813`）。
2. **读时修复**：`applyPreservedSegmentRelinks`（tail→head 走通才重接）、`applySnipRemovals`（按 boundary 的 removedUuids 删除并跨缺口重连 parentUuid）、`buildConversationChain`（沿 parentUuid 反向走链，带环检测）、`recoverOrphanedParallelToolResults`（按 `message.id` 找回并行 tool 的兄弟与结果）（`sessionStorage.ts:1839-1956,1982-2039,2069-2094,2118-2206`）。
3. **反序列化清洗**：删“所有 tool_use 都无结果”的 assistant、删 orphan thinking、检测中断并插入 `"Continue from where you left off."`、必要时补 synthetic assistant 保证 API 合法（`conversationRecovery.ts:164-252,272-333`）。

**结论：** resume 成立不靠 Outbox/claim/fencing，而靠（a）每条消息有 uuid/parentUuid 并落盘；（b）有一个持久化截断点；（c）一组读时修复函数。

### 2.4 Context 与 Compact：先裁剪，再摘要，boundary 落盘

单轮 query 内的固定顺序（`query.ts:396-468`）：

```
getMessagesAfterCompactBoundary
  → applyToolResultBudget       (大工具结果落盘/替换)
  → snip                        (删除中间历史，boundary 记录 removedUuids)
  → microcompact                (裁旧工具结果)
  → contextCollapse             (投影，不物理删)
  → autocompact                 (token 超过 有效窗口 − 13k 时全量摘要)
```

- full compact 的摘要提示是 **“TEXT ONLY + 9 节固定结构 + 尾部禁止工具”**，`<analysis>` 草稿入库前剥掉（`services/compact/prompt.ts`）。
- 压缩后重建：≤5 个最近文件、单文件 5k/总 50k token、plan、plan mode、已加载 skill、后台 agent、MCP/工具 delta（`compact.ts:1415-1610`）。
- 压缩结果不是“只改内存”：`buildPostCompactMessages` 产出 `[boundary, summary, messagesToKeep, attachments, hookResults]`，这些消息走**和普通消息同一条** record 路径，所以 boundary + summary 确实落盘（`compact.ts:330-338`；`query.ts:528-535`；`claude-core.md` §6）。
- 连续 3 次自动压缩失败后本会话不再尝试（`autoCompact.ts:70,257-265`）。这是 Claude 唯一的“熔断”，不是通用重试框架。
- **不照抄点：** 2.1.88 的 compaction 有 preservedSegment/snip/reactive/collapse 多级机制，Kernel 不需要全盘复制；只需要“boundary 记录 + 摘要 + 保留段 + 读时从 boundary 起”。

### 2.5 SessionMemory 与文件记忆：两种不同的东西

**SessionMemory（会话内笔记，服务压缩）**

- 每轮模型响应后由 post-sampling hook 触发（`query.ts:1001`；`sessionMemory.ts:272-350`）。
- 阈值：初始化 10k token；更新 5k token 增长 + 3 次工具调用；最后一个 assistant turn 无工具调用时可在自然断点触发（`sessionMemory.ts:134-181`）。
- 用 `runForkedAgent` 起一个受限 fork，只允许 Edit 记忆文件；`sequential()` 串行；15s 等待、1min stale（`sessionMemory.ts:272-350,460-482`；`sessionMemoryUtils.ts:89-105`）。
- **游标 `lastSummarizedMessageId` 只在内存**（`sessionMemoryUtils.ts:44`），不落盘；重启后从头算。

**文件记忆 memdir（跨会话长期记忆）**

- `MEMORY.md` 索引 + `topics/*.md`；索引 200 行/25,000 字节，超限尾部截断（`memdir/memdir.ts:34-38`）。
- 选择：一次 LLM 调用，≤5 个，256 token（2.1.88）/512 token（2.1.304），按名称/描述选，无打分、无 embedding、无时间衰减；失败返回空（`findRelevantMemories.ts:39-141`；`chunk-4b60tdnk.js:3322,3331`）。
- 注入：**不是 system prompt**。MEMORY.md 作为 meta user 上下文/`<system-reminder>`；topic 正文作为附件，单文件 4KB/200 行，会话 60KB 上限（`claudemd.ts:979-1007`；`api.ts:449-474`；`attachments.ts:269-289`）。
- 写入：没有专用 MemoryTool；主 Agent 用 Write/Edit + 提示词两步法；extractor 用 `createAutoMemCanUseTool` 只允许 Read/Grep/Glob、只读 Bash、以及 auto-memory 目录内的 Edit/Write（`extractMemories.ts:171-222`）。

**自动抽取 extractMemories（关键）**

```
query loop 结束（无 tool_use 的最终回复）
  → handleStopHooks: void executeExtractMemories(...)        (stopHooks.ts:149)
  → if inProgress: 只暂存最新 context，跑完再 trailing 一次   (extractMemories.ts:554-564)
  → runExtraction:
       cursor = lastMemoryMessageUuid (闭包内存)              (extractMemories.ts:307)
       if 主 Agent 本轮已写 memory → 推进游标并跳过            (348-360)
       manifest = scanMemoryFiles()                           (398-400)
       runForkedAgent(maxTurns:5, skipTranscript:true)        (415-427)
       成功后才推进 cursor = messages.at(-1).uuid             (429-435)
       失败只 log，不通知；cursor 不推进，下一轮重抽            (497-502)
  → 非交互模式退出前 drainPendingExtraction(≤60s)             (611-615)
```

**四条关键事实：**

1. **游标不落盘**（`extractMemories.ts:307`；`claude-context.md` §5.3）。Claude 允许崩溃后重抽，因为它有 durable transcript 作为真相源。
2. **记忆抽取路径上没有 fingerprint/revision/claim/write intent。** 重复写靠“先查 manifest、能改不新建”的提示词 + 整文件覆盖的收敛性。（Claude 在配置/历史文件与远程桥有锁/租约，但不在本地抽取路径上。）
3. **没有持久队列**。进程内 `inProgress` + 一个覆盖式 `pendingContext`；进程结束就没了。
4. **主 Agent 自己也能写记忆**，后台抽取只是“兜住漏掉的”，两者按轮互斥（`hasMemoryWritesSince`）。

### 2.6 Tools / Hooks / Subagent / Todo / Skills / 后台任务

| 能力 | Claude 的真实做法 | 复用点 | 证据 |
| --- | --- | --- | --- |
| Tool | `Tool.call()`；`buildTool` 默认 fail-closed（非并发安全、非只读）；工具结果作为 user `tool_result` 回灌 | 同一 registry、同一 query loop | `Tool.ts:379,757-783`；`toolExecution.ts:1456-1473` |
| Hooks | 27 个事件（2.1.304 为 33 个）；四路来源合流；并行执行 + 逐条超时；PreToolUse 可 deny/ask/allow，可改 input | 同一条 `executeHooks`，没有第二套事件总线 | `utils/hooks.ts:1492-1566,1952,2744`；`chunk-4b60tdnk.js:3489,3384` |
| Subagent | 复用同一个 `query()`；`createSubagentContext` 隔离 agentId/readFileState/UI 回调/abortController；从子工具表删 AgentTool 来禁止嵌套；可后台、可 resume | 同一个 loop、同一套 transcript 机制（sidechain 文件） | `runAgent.ts:748`；`forkedAgent.ts:345`；`constants/tools.ts:36-46` |
| Todo | 纯内存 `AppState.todos[agentId ?? sessionId]`；resume 靠重放 transcript 最后一条 TodoWrite；提醒是现算 attachment | 普通工具 + session transcript | `TodoWriteTool.ts:67`；`sessionRestore.ts:77-93` |
| Skills | `SkillTool` 展开 `SKILL.md` 正文；清单进 SkillTool prompt（1% 上下文、单条 250 字符）；正文按需 Read | 同一工具/消息通道 | `SkillTool/prompt.ts:20-50`；`loadSkillsDir.ts:346` |
| 后台 shell | `AppState.tasks` + `.output` 文件；完成通知走进程级 `commandQueue`，每轮转成 attachment | 同一条消息队列 | `messageQueueManager.ts:53`；`query.ts:1570-1590` |
| Task V2 | 每任务一个 JSON + lockfile，磁盘持久化；与 AppState.tasks 同名不同物 | 独立文件格式（不是通用事件日志） | `utils/tasks.ts:221-231` |

**这些功能没有为每一项另造基础设施：** 没有独立 query loop、没有独立 transcript 格式、没有独立事件总线、没有独立任务调度器、没有给 Todo 写文件。它们共享“query loop + 消息/附件 + transcript”。

### 2.7 Claude 为什么这样设计（以及为什么不能直接外推）

- **一个循环是能力复用的前提。** Subagent、后台 session、SDK、主 REPL 都调 `query()`；差别只是 context/tools/permissions。
- **transcript 是唯一真相源。** 压缩、resume、Todo 重放、subagent sidechain、记忆抽取都从它派生；所以不需要每个功能各存一份“本轮发生了什么”。
- **把一致性放在读侧。** append-only + uuid 链 + 读时修复，避免写路径上的事务/两阶段提交。
- **把可选能力做成“尽力而为”。** Memory 抽取失败不阻塞主任务，下一轮再抽；这让它不需要 Outbox。

**这是推断（C），不是“Claude 没有 = Kernel 不需要”。** Claude 的条件是：单机单用户、单进程主循环、durable transcript、记忆是 best-effort。Kernel 的现实是：多进程 CLI 可能同开一个项目、没有 transcript、记忆写入是用户可见的长期事实。**条件不同，结论不能直接搬。**

**Claude 也有四个明确弱点，Kernel 不应照抄：**

1. transcript 写失败静默丢条目；
2. 无 `fsync`，断电语义不成立；
3. 跨进程无锁；
4. 某些 resume 场景会加载全量压缩前历史（preservedSegment 断链时）。

Kernel 应该保留 Claude 的结构，但把“写成功”的契约做清楚：`append` 入队、`flush` 落盘、失败必须可见；关键边界（run 结束、退出、压缩）显式 flush。

### 2.8 2.1.304 与 Desktop 的交叉确认（严格分级）

2.1.304 的资料不是完整源码，而是保留的 13 个 CLI JS chunk + 第二轮摘录；它只能确认“某些机制在 2.1.304 存在”，不能确认“完整编排与 2.1.88 相同”。

| 结论 | 2.1.304 证据 | 级别 | 与 2.1.88 的关系 |
| --- | --- | --- | --- |
| transcript 是 `<sessionId>.jsonl` | `chunk-4b60tdnk.js:195`（`Ff(e)`） | A | 与 2.1.88 一致 |
| 压缩边界是 `system/compact_boundary`，从最后一条切历史 | `chunk-4b60tdnk.js:69`（`b$e()`/`Ls()`） | A | 与 2.1.88 一致 |
| 压缩后会附 transcript 路径，截断时提醒“不要猜” | `chunk-4b60tdnk.js:2443,2592` | A | 与 2.1.88 的 `prompt.ts:349-351` 同思路 |
| hooks 有 33 个事件，PreToolUse 支持 allow/deny/ask/defer | `chunk-4b60tdnk.js:3489,3384` | A | 2.1.88 为 27 个事件；数量不同，语义一致 |
| 记忆选择器 ≤5、512 token、JSON schema、失败空 | `chunk-4b60tdnk.js:3322,3331,3332` | A | 2.1.88 为 256 token；数值不同 |
| 会话级召回预算 61,440 字节 | `chunk-4b60tdnk.js:3334` | A | 2.1.88 侧有 60KB 量级；具体常量不同 |
| 索引条目约 150 字符、超限尾部截断、缺索引 backfill | `chunk-4b60tdnk.js:786,787` | A | 与 2.1.88 的 MEMORY.md 机制同思路 |
| 有后台 memory 进程标签 `dream`/`extract` | `chunk-4b60tdnk.js:3668` | A | 说明 2.1.304 有后台抽取/整合；**编排不可见** |
| 私有/团队双目录、单索引、两步保存 | 仅第二轮摘录（源 chunk 未保留） | B2 | 不能当 2.1.304 直接代码事实 |
| 记忆卫生五条 | 仅第二轮摘录；保留 chunk 检索不到 | B2/N | 不能当直接代码事实 |
| Extractor 的 fork、游标、maxTurns | 2.1.304 保留 chunk 未见 | N | **只能用 2.1.88 参考，不能写成 2.1.304** |

**Desktop 3.1623.1 的边界：** 资料只有 `bundled-skills/manifest.json` + 6 个 `.skill` 包（`docx/frontend-design/pdf/pdf-reading/pptx/xlsx`），没有主程序、session、transcript、memory、compact、hooks 实现。因此本报告**不**用 Desktop 证明任何 Memory/Session 行为；Desktop 只作为“Skill 是随包文件、按需读取”的旁证（`claude-version.md` §3）。

**版本陷阱（必须写进结论）：** 2.1.304 的 `microcompact` 只出现在请求错误/流式回退的恢复路径（`chunk-4b60tdnk.js:2671,2673`），与 2.1.88 的“压缩前裁旧工具结果”不是同一机制；不能跨版本套用（`claude-version.md` §5）。

### 2.9 超时、取消、异常退出与恢复矩阵

| 场景 | Claude 的真实行为 | 证据 |
| --- | --- | --- |
| 交互式 Ctrl+C（流式中） | 按键 → `app:interrupt` → `abort('user-cancel')`；为每个 tool_use 补 `Interrupted by user` 结果 | `REPL.tsx:2118,2147-2159`；`query.ts:1015-1051` |
| 交互式真实 SIGINT | `process.on('SIGINT') → process.exit(0)`，**不跑 cleanup**；写队列未 drain 的条目丢失 | `main.tsx:598-606` |
| headless SIGINT | 先 abort，再 `gracefulShutdown(0)`；cleanup → flush → SessionEnd hooks → failsafe 强退 | `print.ts:1024-1034`；`gracefulShutdown.ts:391-523` |
| SIGTERM/SIGHUP | `gracefulShutdown(143/129)`；Windows 无 SIGHUP | `gracefulShutdown.ts:268-276` |
| cleanup 卡住 | `Promise.race([cleanup,2s])`；failsafe `max(5s, hookBudget+3.5s)` → forceExit | `gracefulShutdown.ts:414-467` |
| 模型请求异常 | catch → 补缺失 tool_result → 错误 assistant → `model_error`；不跑 stop hooks | `query.ts:955-996` |
| 工具执行中 abort | 工具侧检查 signal；补 interruption + 可能 max_turns attachment | `query.ts:1484-1515` |
| 进程崩溃/断电 | 无恢复协程；下次启动**不做修复**；丢 ≤100ms 写队列；已 append 的在 page cache | `claude-core.md` §3.3, §4 |
| 崩溃后 resume | 读时修复：preservedSegment relink、snip 重放、并行 TR 救援、孤立 tool_use 过滤、中断检测 | `sessionStorage.ts:3704-3705,2118`；`messages.ts:2795`；`conversationRecovery.ts:272` |

**对 Kernel 的直接启示：** Claude 的取消/恢复是“补配对 + 读时修复”，不是“加一个 Outbox”。Kernel 已经有补 `not run` 结果、进程树清理、取消检查点；缺的是把“会话状态”落盘，让下一次启动能修复，而不是在内存里加更多 latch。

---

## 3. Agent Kernel 当前的真实基础架构及调用链

### 3.1 真实运行链

```
bin/agent.mjs / node src/cli.ts
  → loadConfig（env / cwd / 预算 / 模型）
  → createAgent()                                      (cli.ts:372-485)
      → Workspace + createWorkspaceTools（9 个文件/shell 工具）
      → ToolRegistry（main: workspace + todo + subagent；子 Agent: 角色白名单）
      → Hooks（只有 AGENT_TOOL_LOG 时登记 post hooks）
      → systemPrompt()（DEFAULT + AGENTS.md + skills 目录 + 角色提示 + TUI 提示）
      → new Agent(...)
  → CLI 单次 runTurn / TUI 每行输入 = 一次 Agent.run
  → Agent.run(task)                                    (agent.ts:457-471)
      → SessionContext.beginRun()
      → runLoop: requestStep → llm.chat → executeToolBatch → ToolRegistry
      → 压缩在每次请求前由 SessionContext.prepareRequest 执行
  → CLI/TUI 读 stats / transcript 展示
```

- **Agent 是唯一执行控制**：只有 `agent.ts:644` 调 `requestStep`，`:661` 调 `executeToolBatch`，`:609` 调 `executeWithStatus`。
- **Session 生命周期不是 Agent 的职责**：创建/替换 Agent 的是 CLI/TUI（`cli.ts:421,663,752`）；取消源是 CLI 的 controller（`cli.ts:804-807`）；资源释放没有 owner。

### 3.2 Session / Transcript / Context

- `SessionContext` 持有 `private messages: Message[]`（`session-context.ts:155`）；`append()` 只是 push（`:269`）。
- `Message` 只有 `role/content/tool_calls/tool_call_id/reasoning_content`，没有 id、parent、timestamp、runId（`types.ts:57-72`）。
- 没有 sessionId、没有 transcript 文件、没有 `--resume/--continue`（`cli.ts:192-264`）。
- 压缩会从数组前面删消息、裁工具结果（`session-context.ts:442-616,761-842`）；`ContextArchive` 只存“被删掉的原文”，不是会话存储（`context-archive.ts:31-75`）。
- SessionContext 同时承担 7 件事：存储、system 组装、请求准入、有损压缩、摘要请求/校验、原文存档、消耗/失败计数（`session-context.ts:155-216,289-305,390-841`）。

### 3.3 预算与闸门：一个循环里 9 道判定

Kernel 的最小循环机制是完整的：Step 上限、Tool 调用上限、Token 预算、取消、工具失败隔离、上下文窗口准入（`agent.ts:49-50,152-157,267-271,414-428,643`；`tool-registry.ts:268-320`；`session-context.ts:390-411`）。

但 9 道闸门散落在 `Agent` / `RunState` / `SessionContext`：

1. `toolsForStep` 在最后一步/工具预算耗尽/清理未确认时隐藏工具（`agent.ts:250-253`）；
2. `executeToolBatch` 又重复判断最后一步、工具预算、清理 latch（`:551-576`）；
3. Token 预算在 step 前/工具前各检查一次（`:492,557`）；
4. 无进展熔断 `RunState.shouldStopToolBatch`（`run-state.ts:157-162`）；
5. overflow 只恢复一次（`agent.ts:497,522-525`）；
6. 摘要失败配额 `MAX_SUMMARY_FAILURES_PER_RUN=2`（`session-context.ts:72,523`）；
7. 网络重试（`agent.ts:527-538`）；
8. 窗口准入 `prepareRequest`（`session-context.ts:390-411`）；
9. `recoverFromOverflow` 是第二套缩小流程（`:827-841`）。

后果：错误优先级取决于 `if` 顺序；同一批调用可能同时触发“预算用尽”和“最后一步”；清理 latch 与最后一步互相遮蔽（`kernel-core.md` §3.3）。

### 3.4 Tools / Hooks / Workspace / 后台任务

- `ToolRegistry` 是统一入口：查工具、校验 JSON Schema、执行、把失败折成 `ERROR` 文本、产出 `isError`、触发 hooks（`tool-registry.ts:207-320`）。
- 工具失败有三套判断：`foregroundShellFailed`（`workspace.ts:2150-2152`）、`isToolResultFailure`（`tool-result-status.ts:29-37`）、eval 正则（`eval/run.mjs:374`），口径不完全一致。
- 生产 hooks 只登记 post 事件（`cli.ts:388-389`）；`PreToolUse` 0 注册，`thrown`/`failureCount` 无消费者，hook 无超时（`tool-hooks.ts:59,129-130,147`）。
- 后台 shell 的 `jobs` 是 `Workspace` 内存 Map（`workspace.ts:426`）；`runInBackground` 不监听 abort（`:1042-1128`），还 `unref()`（`:1123`）；`Workspace` 没有 `close()`，`Agent` 没有 `dispose()`。
- 主 Agent 的 `ProcessCleanupError` 只设 latch、折成 tool result，Run 仍可正常返回成功（`agent.ts:610-626,658`）；CLI/TUI 不检查 `toolExecutionDisabled`，只有子 Agent 检查（`cli.ts:517`）。

### 3.5 Compact

- 触发：无窗口时 120k 字符；有窗口时 80% 触发、70% 收手（`session-context.ts:361-379`）。
- 流程：测量整份请求 → 裁最早且已被模型消费的工具结果 → 存档 → 九节摘要 → 提交验证 → 必要时紧急裁剪 → 仍装不下就明确报错（`session-context.ts:390-411,442-505,522-616,626-798`）。
- 安全边界是真实的：工具配对、未消费结果保护、存档失败不做有损替换、提交前验证、溢出只恢复一次、装不下不发请求。
- 但 `ContextArchive` + system 存档清单 + `prunedSources` WeakMap + `foldSummary` 是为了“没有持久 transcript”而造（`context-archive.ts:1-107`；`session-context.ts:197,302-338,793-798`）。如果会话原文在磁盘上可寻址，这些副本与索引可大幅简化。

### 3.6 Subagent / Todo / Skills / AGENTS.md

- Subagent：每次调用新建完整 Agent；角色工具表；独立 transcript/预算；只回最终文本 + 统计；无墙钟超时、无 sidechain transcript、无并行（`subagent.ts`；`cli.ts:494-527`）。
- Todo：`TodoManager.todos` 内存数组；整表替换 + 校验；TUI 没有渲染；真实 0 次调用（`todo.ts:25-108`；`kernel-features.md` §1.1）。
- Skills：每次请求同步全量重扫两级 `.agents/skills`，只生成目录；实测 131,854 B `SKILL.md` + 19,511 B `AGENTS.md`；无缓存/mtime 失效（`skills.ts:592-628`；`cli.ts:434-456`）。
- AGENTS.md：每次请求读取 `<root>/AGENTS.md`，≤32k 字符/8MiB（`project-instructions.ts:48-95`）。

### 3.7 Memory（PR #75 / Outbox）

**模块与规模（非空行）：**

| 文件 | PR #75 | Outbox 分支 |
| --- | ---: | ---: |
| `types.ts` | 161 | 269 |
| `paths.ts` | 250 | 250 |
| `store.ts` | 1,745 | 1,808 |
| `context.ts` | 503 | 503 |
| `tools.ts` | 302 | 302 |
| `extractor.ts` | 597 | 619 |
| `session.ts` | 1,087 | 1,503 |
| `outbox.ts` | — | 917 |
| `redact.ts` | — | 49 |
| **合计** | **4,645** | **6,220** |

**真实调用链（Outbox 分支）：**

```
启动：createMemorySession → initialize
  → resolveMemoryDir（Git common dir 优先、目录必须在工作区外）
  → store.initialize（锁内清理 tmp → 扫描 topics → 重建索引）
  → outbox.open（建目录 + 数 job 文件）
  → 有记录则 scheduleRecovery（只领 1 个最旧 job）

每 Run：
  prepareRun → store.list → selectMemories（独立 Llm，5s；失败走词法兜底）
  beginRun → 捕获 generation、清 Journal
  每个 Step：SessionContext.readTransient → store.readIndexSync + readSync（同步读盘）
              → 渲染 8KB 主题 / 25KB 索引 / 33KB 整条 → 插到 system 之后
  Run 后：afterRun → generation 比较 → 廉价 gate → persistJournal
          → outbox.put → claim → markRunning（基线指纹）→ extractor.run
          → settleJob（complete/release）
退出：flush(15s/5s/2s) → 等待 → abort → 1.5s grace → incomplete
```

**机制清单：** RunJournal、Outbox、Generation、Revision、Claim、Fingerprint、Write Intent（未实现）、coalescing（PR75）/FIFO（Outbox）、attempts/preRequestStarts、11 态 job 状态机、单飞行/flush/grace/finalize、fallback selector、32KB 注入额度、两套锁/两套 PID 存活判定。

**真实价值证据（必须区分 pre/post-fix）：**

- **pre-fix（`314e2c9`）**：12 次真实运行自动抽取 0 次有效保存；同任务 B/A token 1.16–2.71×。
- **post-fix `s2-retest`**：B 组 3/3 保存成功、3/3 跨进程召回成功、2/3 完成；1/3 在保存后被 15s flush 判 cancelled（`s2-retest/RESULT.md:10-18,30-34`）。
- **显式记忆**：S1 3/3、S3 3/3、S4 2/2、S5 2/2（A 组全 0）。
- 结论：**显式记忆有 A/B 价值；自动抽取在合成 S2 有“能保存、能召回”的正面信号，但 broad value 未证明，延迟/completion 是 blocker；Outbox 的价值未被证明。**

### 3.8 真实运行证据边界

| 证据 | 能证明 | 不能证明 |
| --- | --- | --- |
| v6 3 轮 63/66（`dfcaf8a`） | 旧提交上 Agent Loop + 9 个 workspace 工具能完成 22 个小任务 | 当前 HEAD；CLI/TUI 完整装配；Todo/Subagent/Skills/Hooks/Log/Memory |
| RunState A/B 3 轮 | 拆分未造成通过率回归 | 复杂度下降；当前 HEAD |
| compaction 专项 | 压缩链路可被真实模型执行 | 主任务价值；仓库内无归档结果 |
| 后台等待测试 | 真实进程链可跑 | 真实模型；后台任务跨进程恢复 |
| Memory A/B | 显式记忆有效；自动抽取“能保存/召回” | 自动抽取 broad value；Outbox 用户可见收益 |

**最重要的结论：** 当前没有证据证明“功能覆盖广泛”，只有证据证明“核心循环 + workspace 工具”在旧提交上可用。第 5–9 课的大部分功能只有确定性测试，没有真实使用记录。

---

## 4. 第一至第九课逐项对比

| 课 | 课程目标 | 当前实现 | 真实证据 | Claude 对照 | 判定 |
| --- | --- | --- | --- | --- | --- |
| 1 Agent Loop | 一个循环：模型→工具→结果→模型 | `Agent.run/runLoop/requestStep/executeToolBatch`；三类预算；无进展；RunState | v6 旧提交 63/66；当前 HEAD 无 v7 | 同一结构；Claude 用 async generator + 消息流 | **保留核心；补会话持久化（若批准 resume/auto）；简化闸门** |
| 2 Tool Use | 统一分发，加工具不改循环 | ToolRegistry 查找/校验/执行/折错；9 workspace + todo + subagent | v6 只记工具数，不记名；后台任务仅测试 | 同一 registry；Claude 的 Tool 更厚（权限/只读/并发/中断） | **保留；统一模型侧/宿主侧失败语义；补事件/工具名** |
| 3 Permission | deny/ask/allow 规则 | 只有 Full Access；`--permission` 报错；PreToolUse 空 | 无实现、无测试、无真实证据 | Claude 工具层 checkPermissions + canUseTool | **未实现（有意删除）；不要声称 L3；留一个策略缝或明确没有** |
| 4 Hooks | Pre/Post 挂点；日志/策略 | 三事件框架；生产只注册 post tool-log；无超时 | 仅确定性测试 | 27/33 事件、并行、超时、可改 input | **框架空转；要么接一个真实策略，要么删未用字段** |
| 5 TodoWrite | 显式计划 + 进度 | 内存数组 + `todo_write`；TUI 无渲染 | 真实 0 次调用 | AppState 内存 + resume 重放 transcript；有面板 | **保留校验；UI 或删除“帮用户看进度”的承诺** |
| 6 Subagent | 独立上下文，只回最终文本 | 全新 Agent + 角色工具表 + 三预算；无超时/无 transcript | 真实 0 次 | 同一 query + sidechain transcript + 可后台/resume | **保留隔离；补超时/sidechain（base 后）** |
| 7 Skills/AGENTS | 先目录后正文，按需加载 | 每请求重扫；目录进 system；正文 read | 无真实读取记录；实测 131KB | SkillTool + 预算 + 条件技能；正文 Read | **方向正确；加预算/缓存；不要新引擎** |
| 8 Context Compact | 预算 + snip + 摘要 | 80/70 + 两刀 snip + 九节摘要 + 存档 + 提交验证 | v6 0 次触发；专项链路可用 | boundary 落盘 + 多级压缩 | **保留安全边界；base 后删存档副本/清单** |
| 9 Memory | 抽取 + 整合 + 选择 | 显式工具 + 选择注入 + 受限抽取 + Outbox | 显式有效；自动 S2 3/3 保存/召回、2/3 完成；pre-fix 0 保存 | memdir + 内存游标 + fire-and-forget + 无 Outbox | **不按现状合并；显式先行；自动抽取修延迟+补证据后再做** |

---

## 5. 基础架构缺陷及根因

### 5.1 根因（按影响排序）

**R1：Session 是对象生命周期，而不是持久化日志。**
`Agent` 实例就是 Session（`agent.ts:5`）；`SessionContext.messages` 是内存数组（`session-context.ts:155`）；没有 sessionId、没有文件、没有 resume。**但“没有”是当前产品决定（`docs/architecture.md:297-309`），不是自动的缺陷。** 只有当我们保留自动抽取或批准 resume 时，它才升级为必须补的基础层。

**R2：没有消息身份（message envelope）。**
`Message` 没有 `id/parentId/timestamp/runId`（`types.ts:57-72`）。没有身份就无法可靠配对、去重、压缩重接、resume、审计；Memory 只能再造一份 Journal。

**R3：没有“回合之间可插入异步消息”的机制。**
Claude 的 6 类异步来源都收敛到 `commandQueue` + attachment（`claude-features.md` §11）。Kernel 只有三个展示回调；后台任务完成、提醒、子 Agent 结果都无法自然进入下一轮上下文，只能各自改 Core。

**R4：没有资源生命周期 owner。**
`Workspace.jobs` 在内存；没有 `close()`；`Agent` 没有 `dispose()`；CLI 只 abort controller；后台任务不监听 abort。崩溃/退出后进程与日志成孤儿。

**R5：装配不是唯一组合根。**
`createAgent` 是完整装配，但 eval/run、eval/scenarios、eval/compaction、subagent 各自装配；默认值、提示词、工具表长期漂移（`kernel-core.md` §5.1）。

**R6：补丁优先，缺少“先修底层”的决策规则。**
每次失败都加一个机制：没有 transcript → Journal；Journal 会丢 → Outbox；Outbox 窄 → claim/fingerprint；注入重复 → 32KB 额度。每一层都局部合理，整体是指数级复杂度。

### 5.2 缺陷清单

| ID | 类型 | 证据 | 影响 | 建议 |
| --- | --- | --- | --- | --- |
| D-01 | 缺失/产品未批准 | `session-context.ts:155`；`types.ts:57-72`；`cli.ts:192-264`；`architecture.md:297-309` | 无法 resume/崩溃恢复/审计/回放；上层各自造状态 | **条件性重设计：仅在批准 resume 或保留自动抽取时做 SessionStore；显式记忆不需要** |
| D-02 | 缺失/职责 | `workspace.ts:426,1042-1128,1123`；无 `close`；`cli.ts:391-394` | Ctrl-C/退出后后台进程继续；日志孤儿；无法恢复 | **立即修：Agent.dispose/Workspace.close；abort 杀 jobs；最小 job manifest（可见，不自动恢复）** |
| D-03 | 职责/补丁 | `agent.ts:610-626,658`；`cli.ts:534-556,752-756` | 主任务“成功”但进程树未确认；`/reset` 清 latch | **立即修：cleanup latch 必须让 Run 失败/退出码非 0** |
| D-04 | 职责 | `session-context.ts:155-216,289-305,522-785` | 单类 7 职责；测试需假 host；Run 状态跨 3 对象 | **重设计：TranscriptStore / ContextBudget / Compactor / ArchiveIndex** |
| D-05 | 补丁 | `agent.ts:250-253,557-576`；`session-context.ts:72,523` | 同一事实多入口；错误优先级不稳定；整批拒绝浪费额度 | **合并：一个 RunGate 固定顺序；工具表按剩余额度动态裁剪** |
| D-06 | 重复 | `cli.ts:372-485`；`eval/run.mjs:327-391`；`scenarios:60-63`；`compaction:450-456`；`cli.ts:494-527` | 测试/生产分叉；默认值漂移 | **合并：assembleAgent(profile)，eval 复用** |
| D-07 | 重复/职责 | system prompt 9 处来源；`DEFAULT_SYSTEM_PROMPT:85-102,124` vs `subagent.ts:246-268`；Full Access | 提示与工具能力矛盾；模型调用不存在的能力 | **重设计：buildSystemPrompt(role, capabilitySet)** |
| D-08 | 补丁 | `cli.ts:473`（`onRetry` 决定是否重试） | 一次性 CLI/eval/subagent 无重试；策略绑 UI | **简化：显式 retry profile** |
| D-09 | 无调用者 | `cli.ts:388-389`；`tool-hooks.ts:59,129-130,147` | PreToolUse 空转；hook 无超时；字段无消费者 | **保留三事件但接真实策略/超时；否则删字段** |
| D-10 | 重复 | `workspace.ts:2150-2152`；`tool-result-status.ts:29-37`；`eval/run.mjs:374` | 失败口径不一致；`exit 0` 边界重复 | **合并：模型侧 `is_error` 与宿主侧 `isError` 分层，各自一个事实源** |
| D-11 | 无调用者/过度 | `ToolRegistry.execute`；`Agent.transcript/runReplies/retryAttempts`；`failureCount`；`editObserverFailureCount` | 死 API 被测试维持；读者误解 | **先标 `@internal test-only`；接生产出口后再删；不要为删 9 行改几十个测试** |
| D-12 | 缺失/有意 | Full Access（ADR-0019）；`PreToolUse` 空 | 无策略层；安全靠模型/OS | **明确文档；若要恢复只在 PreToolUse 做策略，不做假沙箱** |
| D-13 | 缺失 | `tool-log.ts:44-56`（无 session/run/message） | 工具日志无法与 transcript 对齐 | **事件统一带 sessionId/runId/step/messageId/toolCallId** |
| D-14 | 补丁/过度 | `run-state.ts:118-149`；A/B token +29k | 规则难推理；新增等待工具要改状态机 | **保留判定，简化状态** |
| D-15 | 过度/重复 | `workspace.ts:2154-2431` 9 个字面量工具；3 个 shell 无 strictArguments | 定义层重复；失败语义不一致 | **简化：defineWorkspaceTool + 分文件** |
| D-16 | 缺失 | 后台不监听 abort；CLI 只 abort controller | 取消不彻底；进程残留 | **合并进 D-02** |
| D-17 | 补丁/文档 | `session-context.ts:69-72` 注释/ADR 与 `:695-785` 实际行为不一致 | 成本预期错误；配额语义含糊 | **简化：明确连续失败/请求上限** |
| D-18 | 重复 | `prepareRequest` vs `recoverFromOverflow` | 两套缩小流程；目标/保留步数不同 | **合并：一个 shrinkRequest(target,...)** |
| D-19 | 缺失 | TUI 自造 TurnActivity；eval 自收集工具名；Todo 内存；Subagent 文本统计 | 每个消费者一套状态；无法统一回放 | **重设计：AgentEvent 流** |
| D-20 | 缺失 | `context-archive.ts:52-75`；system 只列 12 条 | 崩溃后存档无法索引；压缩不可审计 | **base 后简化/删除** |

### 5.3 一句话根因

**Kernel 缺的是 L1 会话基础层：会话身份、消息信封、append-only transcript、事件流、resume、资源生命周期。但“补 L1”不是无条件的：显式记忆不需要它；自动抽取/resume 才需要它。** 补上这层，Todo/Subagent/Hooks/Tool Log/Compact/Archive 都能变成消费者；不补，继续加功能只会让“每个功能自己造一份状态”的问题更严重。

---

## 6. 重复机制与补丁式设计清单

| 机制 | 它补偿的是什么 | 证据 | 裁决 |
| --- | --- | --- | --- |
| RunJournal | 没有 durable transcript；压缩会删旧消息 | `session.ts:1085-1115`；`types.ts:154-179` | **删除**（base 后由 transcript range + cursor 替代；显式记忆不需要） |
| Outbox（job/claim/FIFO/quota/TTL/quarantine） | 进程在抽取完成前退出，Journal 丢失 | `outbox.ts:251-582,682-792`；`session.ts:809-829` | **删除**；窗口比“窄段”宽，但恢复质量更低（工具输出占位符），指纹在真实案例上不重放 |
| Claim + PID 存活判定 | 两个进程同时抽同一 job | `outbox.ts:306-382,794-803` vs `store.ts:1085-1255` | **删除/替换为项目级 extraction lease**（同一项目同一时刻一个 extractor，约 30–50 行） |
| Fingerprint（全项目基线哈希） | 判断“上次尝试有没有写过” | `outbox.ts:112-119`；`session.ts:1310-1339` | **删除**（回答的是“项目变没变”，不是“job 写没写”；真实案例直接 uncertain） |
| 11 态 job 状态机 | 终态/晚到结果/诊断 | `outbox.ts:79-103,529-582` | **删除**（最多 4 态） |
| Attempts/preRequestStarts/refund | 无界重试、退出截断 | `outbox.ts:41-47,459-500` | **删除 Outbox 版，必须在 cursor 上补 attempts/backoff**（每个 `[fromId,toId]` 最多 3 次，指数退避，耗尽可见） |
| Coalescing（PR75） | 单飞行时排队 Journal 堆积 | PR75 `session.ts:1002-1016` | **删除**（cursor 天然合并区间） |
| Fallback selector（词法兜底） | 选择器超时/坏 JSON | `context.ts:285-338` | **删除**（失败返回空，与 Claude 一致；无收益证据） |
| 32KB 注入额度 + sent/dropped 回执 | 同一块记忆每 Step 重发 | `session.ts:590-640`；`session-context.ts:372-470` | **删除**（每 Run 注入一次） |
| ContextArchive + system 存档清单 | 没有持久 transcript，压缩丢了找不回 | `context-archive.ts:1-107`；`session-context.ts:302-338` | **base 后删除/简化**（显式记忆不需要） |
| `foldSummary` 确定性降级 | 摘要失败仍要腾空间 | `session-context.ts:793-798` | **简化**（失败即报窗口不足） |
| 摘要失败配额（2 次） | 摘要连续失败烧钱 | `session-context.ts:72,523` | **保留但明确语义**（连续失败段上限，不是 Run 硬上限） |
| 无进展熔断 + allWaiting | 模型原地打转 / 后台等待 | `run-state.ts:118-162`；`agent.ts:631-633` | **保留判定，简化状态** |
| ProcessCleanup latch（3 处检查） | 进程树未确认仍继续执行 | `agent.ts:221,251,551-554,623-626`；`cli.ts:517` | **合并为 Run 失败 + 单一 owner** |
| 四套 Agent 装配 | 没有唯一组合根 | `cli.ts:372-527`；`eval/*` | **合并为 assembleAgent(profile)** |
| 三套工具失败判断 | 没有统一的模型侧/宿主侧口径 | `workspace.ts:2150`；`tool-result-status.ts:29`；`eval/run.mjs:374` | **分层合并** |
| 两套锁 + 两套 PID 判定 | Memory Store 与 Outbox 各一套 | `store.ts:1085-1255`；`outbox.ts:306-382` | **合并为 Store 短锁 + 项目级 extraction lease** |
| sync/async 双份 I/O、两套 frontmatter、三份 addUsage | 实现层面未收敛 | `store.ts:412/432`；`skills.ts:397` vs `store.ts:1511`；`context.ts:522` 等 | **合并** |

---

## 7. 应保留、简化、合并、删除和重新设计的代码

### 7.1 保留（不要动）

| 项 | 理由 |
| --- | --- |
| `Agent` 循环 + 三类预算（step/tool/token） | 语义不同，合并会重新引入“用假数字管另一件事” |
| `ToolRegistry.executeWithStatus` + JSON Schema 校验 | 所有工具的统一入口；`isError` 是宿主侧唯一失败信号 |
| `Workspace` 的 read/write/edit/glob/grep/shell + 进程树清理 | 安全边界（ProcessCleanupError、原子替换、取消）是真实价值 |
| `context-compact` 纯计算 | 可单测、无 IO，是压缩可靠性的基础（ADR-0029） |
| `ChatClient` 接口 | 真有生产/测试两类实现，是测试缝 |
| `tool-result-status` 文本兜底 | 仍有 tool-log 一个生产调用者；删了会把 `exit 3` 记成成功 |
| `SubagentOutcome` 三态 + `isError` 映射 | 父 Agent 必须区分完成/失败/取消 |
| 进程树清理与 `ProcessCleanupError` 传播链 | 安全语义，跨 4 个模块一致 |

### 7.2 简化

| 项 | 现状 | 简化方向 | 预估 |
| --- | --- | --- | --- |
| `SessionContext` | 7 职责、864 行 | 拆 `TranscriptStore`（存储/追加/快照）、`ContextBudget`（测量/准入）、`Compactor`（裁剪/摘要/提交）、`ArchiveIndex`（可选） | 864 → 约 500–600 行（分文件后；import/边界可能抵消部分收益） |
| `RunState` | 计数 + 无进展状态机 | 只做计数；等待语义收敛到 `ToolExecutionResult`；闸门集中到 `RunGate` | 163 → 约 120 行 |
| Hooks | 三事件、无超时、Pre 空转 | 接一个真实策略（危险命令/路径）或删 Pre 字段；加逐条超时 | 211 → 150 或 100 |
| Skills | 801 行、每请求重扫 | 加目录预算（1%/250 字符） + mtime 缓存；复用 bounded-read/scanner | 801 → 约 450–550 |
| Workspace tools | 9 个字面量、3 个 shell 无 strictArguments | `defineWorkspaceTool` + 分文件；统一失败语义 | 2,432 → 约 2,200（结构更清楚） |
| 统计格式化 | src 内 6 份、字段名 3 套 | `formatRunStats/formatSessionStats` 单一实现 | 约 100 行净减 |

### 7.3 合并

| 合并项 | 目标 | 源 |
| --- | --- | --- |
| Agent 装配 | `assembleAgent(profile)`（CLI/eval/subagent 共用） | `cli.ts:372-527`；`eval/run.mjs`；`eval/scenarios`；`eval/compaction` |
| 系统提示 | `buildSystemPrompt(role, capabilitySet)` | 9 处来源 |
| 工具失败 | 模型侧 `is_error` 与宿主侧 `isError` 分层，各自一个事实源 | 3 套判断 |
| 有界读/目录扫描 | `protocol/bounded-read.ts` / `protocol/fs-walk.ts` | workspace/skills/project-instructions/file-index |
| 统计格式化 | `ui/stats-format.ts` | cli/tui/subagent |
| 锁/PID 存活 | `store.withLock` 一套 + 项目级 extraction lease | store + outbox |

### 7.4 删除（分阶段；不要一次性删）

| 项 | 行数 | 前置条件 |
| --- | ---: | --- |
| `src/memory/outbox.ts` 全部 | 917（非空） | base transcript + cursor，或显式放弃自动抽取 |
| Outbox 类型/claim/fingerprint/11 态/attempts/FIFO/quota/TTL/quarantine | 约 700–900（分散） | 同上 |
| `RunJournal` + `composeJournal` + `projectEntries` + `journalFromJob` | 约 150–250 | transcript range + cursor（仅自动抽取） |
| Fallback selector | 约 70 | 选择失败返回空 |
| 32KB 注入额度/回执 | 约 100–150 | 每 Run 注入一次 |
| `ContextArchive` + system 存档清单 + `prunedSources` 记账 + `foldSummary` | 约 220–300 | transcript 落盘 + 可寻址原文（仅自动抽取/resume） |
| `ToolRegistry.execute`（9 行，85 处测试调用） | 9 | **先标 `@internal test-only`；不要现在删**（测试迁移成本远大于 9 行） |
| `Agent.transcript/runReplies/retryAttempts`、`ToolHooks.failureCount`、`Workspace.editObserverFailureCount` | 约 40 | **先标 `@internal`/接生产出口；不要为死代码改几十个测试** |
| `Tui.restorePrompt`、无 turn 兼容分支、`AgentUsage` re-export | 约 30–50 | 无 |
| `PreToolUse` 空挂点（若决定不要策略层） | 约 35 | 先写 ADR；否则保留并补文档/超时 |

### 7.5 重新设计（条件性）

| 项 | 目标 | 说明 |
| --- | --- | --- |
| L1 会话层（条件） | `SessionStore`：sessionId、message envelope、append-only JSONL、run/compact 记录、resume、读时修复 | 仅当批准 resume 或保留自动抽取；约 700–1,000 行（含安全契约/测试辅助） |
| 请求上下文 | `RequestContext`：每 Run 构建一次，替代 per-step transient + 32KB 记账 | 显式记忆可用；不需要 transcript |
| 事件流 | `AgentEvent`：run/step/request/tool/compaction/usage | UI/eval/tool-log 共用；不建通用事件总线 |
| 资源生命周期 | `Agent.dispose()` / `Workspace.close()` | CLI/TUI `finally` 调用；abort 杀 jobs；最小 job manifest |
| Memory | 显式工具 + selector + 每 Run 注入；自动抽取用 transcript cursor + lease + attempts | 显式优先；自动抽取后置 |

---

## 8. 基础修正后上层功能可以减少哪些复杂度

| 课/功能 | 基础层提供的替代 | 可删除/简化 | 预估行数 |
| --- | --- | --- | ---: |
| Todo | transcript 可重放；状态由最后一条 TodoWrite 推导 | `TodoManager` 的持久化/渲染负担；保留整表校验 | 60–90 |
| Subagent | sidechain transcript + 统一事件 | 手工统计搬运、文本排版；保留隔离/角色工具表 | 80–120 |
| Skills/AGENTS | 有界扫描 + mtime 缓存 + 请求上下文 | 每请求全量重扫；重复 frontmatter 解析 | 300–450 |
| Compact | transcript 原文 + boundary 记录 | ContextArchive、system 存档清单、WeakMap 记账、foldSummary | 220–300 |
| Memory | transcript range + cursor + revision/lock/lease | RunJournal、Outbox、claim、fingerprint、11 态、FIFO/quota/TTL/quarantine、coalescing、fallback | 1,700–2,600（保留自动抽取）；3,000–3,400（只保留显式）；4,000–4,400（重写 store） |
| 通用 | 统一锁/原子写/有界读/统计/装配 | 重复实现 | 400–600 |
| **合计** | | | **约 2,800–4,200（保留自动抽取）；约 4,100–5,000（只保留显式）** |

> 注：这些是“相对 Outbox 分支”的可删除/简化估计；基础层新增约 700–1,000 行，显式记忆 salvage 约 2,800–3,200 行。**相对 main 是净增，不是净减**；相对 Outbox 是少增约 1,700–4,800 行（取决于是否重写 store、是否做 base/auto）。详见 §11。

---

## 9. Auto Memory 是否仍然需要独立 Outbox

### 9.1 结论

**不需要独立 Outbox。** 不是“Outbox 实现得不好”，而是**它解决的问题应该由“transcript + cursor + 项目级 lease + 有界 attempts”解决**；如果暂时不做 transcript，也只需一个约 80 行的“单 pending + started 位”，而不是 917 行 Outbox。**但“删 Outbox”不等于“自动抽取 0 价值”，也不等于“base 无条件先做”。**

### 9.2 逐条回答用户的问题

**Q1：为什么 Claude 可以用 Transcript 和消息游标，而我们需要独立 RunJournal 和 Outbox？**

因为 Claude 有 durable transcript，Kernel 没有。Claude 的 transcript 是 `~/.claude/projects/<project>/<sessionId>.jsonl`，每条消息有 `uuid`，抽取游标是“最后处理过的 message uuid”；游标不落盘，但 transcript 在，重启后最多重抽一段。Kernel 的 `Agent.transcript` 是内存数组，压缩会删历史，没有消息 id，也没有文件；所以 PR75 先用 RunJournal 保住“本轮证据”，再用 Outbox 保住“Journal 不丢”。**两层都是基础层缺失的补偿，不是 Memory 的天然需求。** 但反过来说：如果我们只做显式记忆（save/read/forget），并不需要 transcript；RunJournal/Outbox 只服务自动抽取。

**Q2：是否因为我们的 Session、Transcript 或 Context 基础架构设计不完整？**

**对自动抽取：是。** 具体缺口：没有持久 transcript、没有 session 记录、压缩会删历史、没有消息游标、没有通用 job 生命周期。**对显式记忆：不是。** 显式工具不需要历史，只需要存储 + 选择 + 注入；它可以在当前 main 上工作。次要原因是 Extractor 延迟：S2 的 `ms=15005` 是抽取本身慢，不是任务丢失；Outbox 不改变 15s flush，也不改变 5 步/60s 上限。

**Q3：是否应该优先修正对话持久化与恢复能力？**

**条件性：** 如果决定保留自动抽取或增加 resume，是，应先修 transcript/session/cursor；如果只做显式记忆，不需要，先把显式记忆落地即可。顺序应是：

1. 无争议修复（dispose/abort/cleanup/装配/统一失败）；
2. 显式记忆（有 A/B，不依赖 transcript）；
3. 若保留自动抽取/批准 resume → SessionStore；
4. 自动抽取（cursor + lease + attempts）；
5. Task/后台（job 记录 + 不变量）。

把可靠性预算花在 Memory 专用 Outbox 上，而不花在“显式记忆的可用性”和“退出/后台清理”上，是优先级倒置。

**Q4：如果基础能力完善，Memory 可以删除哪些专用机制？**

| 可删 | 替代 |
| --- | --- |
| RunJournal + composeJournal/projectEntries/journalFromJob | transcript range + cursor |
| Outbox + MemoryOutbox + job/claim 类型 + validateJob/validateClaim | 无（afterRun 单飞行；cursor 落后才重抽） |
| Claim + 存活判定 | **项目级 extraction lease + Store 短锁 + revision** |
| Fingerprint + snapshot().complete | cursor 重抽（at-least-once）+ 稳定 slug；重复有界可检测 |
| Attempts/preRequestStarts/refund（Outbox 版） | **cursor 上的 attempts/backoff（最多 3 次，指数退避，耗尽可见）** |
| 11 态状态机 | 单飞行 + `idle/running/failed/exhausted` + `lastError` |
| FIFO/quota/TTL/quarantine/GC | 无队列则无这些 |
| Coalescing | cursor 区间天然合并 |
| Fallback selector | 选择失败返回空 |
| 32KB 注入额度/回执 | 每 Run 注入一次 |
| Generation 的 known-mutation 特判 | **一个 generation 比较 + 整轮跳过；自动抽取启用时 `.generation` 必需** |

保留：项目身份、主题/索引、Revision、简化 Generation、短锁、原子写、`.dirty`、有界读、路径/秘密/符号链接校验、selector、注入预算、Extractor、工具、统计（精简）、**项目级 extraction lease**、**cursor attempts/backoff**。

**Q5：Task、Subagent、后台任务未来是否也会遇到相同问题？**

是，而且是结构性的。Task 一旦“长任务、可暂停、可恢复”就需要 job 状态、取消、恢复；Subagent 若要后台/可恢复，需要 sidechain transcript + job 归属；后台 shell 现在就是内存 Map，进程退出即丢。它们都应该消费同一份 session 记录/游标，**而不是每个功能复制一套 Outbox**。

但**现在不要预建 JobRunner**。需要先写清 **job invariants**（只写语义，不写调度器）：

- 每个 job 有稳定 id、owner（session/run）、类型、状态、createdAt/updatedAt；
- 有 lease（pid/host/token）与 stale 判定；
- 有 attempts/backoff 上限；
- 有终态（done/failed/cancelled/exhausted）与取消传播；
- 有“可重放/不可重放”分类；不可重放的副作用必须显式记录。

等 Task/后台任务真正需要跨进程恢复时，再在同一份 `SessionRecord` 上增加 `job` 类型。共享需求要用真实消费者证明，不能靠“未来可能会用”。

**Q6：Generation、Revision、Claim、Fingerprint、Write Intent 分别是否必要？**

| 机制 | 必要？ | 裁决 | 理由 |
| --- | --- | --- | --- |
| Generation | 自动抽取启用时必要 | **保留（简化）** | 真实问题：用户 forget 后旧抽取可能用新文件名复活；Revision 看不到“被删文件”。但不需要 known-mutation/directWrites 的代数特判；一个计数器 + “任一主写入使旧抽取整批失效”足够。`.generation` 在自动抽取启用时**必需**，不是可选 |
| Revision | 必要 | **保留** | 读后写/读后删的 CAS；没有它会用旧快照覆盖主 Agent 刚改的主题。成本低、边界清楚 |
| Claim | 不必要（per-job） | **替换为项目级 extraction lease** | per-job claim 只保护同一个 job，且与 Store 锁重复；项目级 lease 覆盖“两个 CLI 同时抽同一项目”的真实场景，约 30–50 行。它不保护数据（数据由 Store 短锁 + revision 保护），只避免重复抽取/重复主题 |
| Fingerprint | 不必要 | **删除** | 回答的是“项目有没有变”，不是“这个 job 有没有写”；唯一真实案例（保存后杀）直接 `uncertain` 不重放，收益为零 |
| Write Intent | 当前不必要 | **继续不实现** | 精确回答“本 job 写过”需要把 Outbox 故障耦合进 `memory_save`，并 hook 所有写路径；当前系统不需要 exactly-once。若未来要 exactly-once，应与 base job 一起设计，而不是叠加在 fingerprint 上 |

**Q7：哪些机制应该共享，哪些必须由 Memory 自己负责？**

| 层 | 共享（base） | Memory 自己负责 | 不应共享 |
| --- | --- | --- | --- |
| 会话 | transcript、message id/parent、session 记录、游标 | 记忆目录身份 | — |
| Job | job invariants（未来）；不建调度器 | extraction 的输入区间（fromId/toId）、lease、attempts | 通用队列不应知道“记忆主题” |
| I/O | 原子写、目录 fsync（可选）、文件锁、有界读 | 主题/索引格式、`.dirty`、revision | Store 写路径不应被 Outbox 反向依赖 |
| 安全 | 路径 containment、符号链接、秘密模式 | 记忆主题的 harness 标签拒绝、工具输出逻辑名 | 记忆信任等级规则不应进 core |
| 选择/注入 | 请求上下文接口 | manifest、selector、预算、瞬态消息 | 选择器不应进 core |
| 抽取 | 通用 Agent loop（已有）、取消 | prompt、工具白名单、步数/预算、outcome | 抽取器不应获得 workspace/shell |
| 观测 | runId/sessionId、通用计数 | selection/extraction/injection/ops | 不要把 memory 正文写进日志 |

**Q8：是否存在更简单且具有同等可靠性的实现？**

存在，但要先定义“可靠”：

| 方案 | 代码量 | 语义 | 可靠性 | 代价 |
| --- | ---: | --- | --- | --- |
| 现 Outbox | 917 + 528 + 116 + 522 测试 | 只重放“没写过”的 job；最多 3 次；启动 1 个 | 防重复好；恢复窗口宽但质量低（工具输出占位）；不 exactly-once | 复杂、隐私面、fail-closed、死字段 |
| 单 pending + started 位（无 base） | 约 80 行 | `started:false` 才重放；`started:true` 永不重放 | 比 Outbox 更保守（绝不重复）；恢复窗口更窄（请求前） | 放弃“请求发出但没写”的恢复；对可选记忆足够 |
| Base transcript + cursor + lease + attempts（有 base） | 约 700–1,000 base + 约 250–350 memory | at-least-once：重启后从 cursor 继续抽；每区间最多 3 次；项目级 lease 防并发 | 恢复窗口最大；重复有界可检测；数据由 revision/generation 收敛 | 需要先做 base；重复可能发生（但可检测/可收敛） |

**“同等可靠”取决于定义：**

- 若“可靠”= **绝不重复写**：单 pending + started 位比 Outbox 更可靠；base cursor + 稳定 slug 只能做到“重复会更新同一主题，不新建”（如果 slug 稳定）。
- 若“可靠”= **尽量不丢**：base cursor 最好；Outbox 次之（只恢复 1 个、指纹保守）；单 pending 最差（只恢复请求前）。
- 若“可靠”= **exactly-once**：三者都不是；Outbox 自己也不承诺。要 exactly-once 必须 Write Intent + 幂等写入 + 跨请求事务，成本远高于当前问题。

推荐：**有 base 就用 cursor + 项目级 lease + 有界 attempts；没有 base 又必须保留自动抽取，就用 80 行 pending + started，不要用 917 行 Outbox。** 验收改成“**不丢段；重复有界且可检测**”，不要写“绝不重复 + 不丢段”。

**Q9：当前分支应合并、回退还是拆分？**

**不建议按现状合并。** 建议：
1. PR #75 与 Outbox 拆开；Outbox 分支关闭/归档。
2. PR #75 不整体合并；把 `paths/store/context/tools` 中可复用的显式记忆部分拆成小 PR（默认关闭）。
3. 先做无争议修复 + 显式记忆。
4. 只有批准 resume/保留自动抽取时，才做 base + cursor + lease + attempts。
5. 自动抽取先修延迟（15s→目标 <8s）并补 3–5 个非合成任务，再决定去留。

### 9.3 最小 Memory 设计（如果保留自动抽取）

**组件：**

```
Base（条件性新增）
  SessionStore: append-only JSONL + message id/parent + run/compact 记录 + consumer cursor
                 + session 0600/0700 + 单写者锁 + UUID/路径校验 + 保留期
Memory（保留/重写）
  paths: 项目身份/目录（仓库外）
  store: MEMORY.md + topics/*.md + revision + generation + lock + atomic + .dirty
  selector: 每 Run 一次 LLM 选择（≤5，失败空）
  injector: 每 Run 一次 RequestContext（数据消息，不进 system）
  tools: list/read/save/forget（save 前必读；revision 校验；稳定 slug）
  extractor: afterRun 后单飞行；读 transcript 游标区间；受限 Agent（5 步/8 工具/20k/60s）
  lease: 项目级 `.extract.lock`（pid/host/token/stale 5min）；拿不到就跳过本次
  cursor: {lastMessageId, attempts, lastAttemptAt, backoffUntil, lastError, generation}
```

**数据流：**

```
beginRun: 记录 fromMessageId、generation
afterRun:
  if cancelled/failed 无用户明确信息 → skip
  if generation changed → skip（整轮失效）
  if cursor === lastMessageId → skip
  if now < backoffUntil → skip
  if !acquireExtractionLease() → skip（另一个进程在抽）
  start single-flight extraction:
    extractor reads transcript[fromCursor..toMessageId]（有界渲染）
    tools save/forget（短锁 + revision + generation 校验；稳定 slug）
    success → 原子写 cursor = toMessageId（attempts 清零）
    failure → attempts++；backoff = 1/5/15 min；max 3 次后 exhausted（可见）
    finally → release lease
exit: 有界 flush（不阻塞主任务；不建队列）
```

**代码量估计：**

| 方案 | 源码 | 测试 | 说明 |
| --- | ---: | ---: | --- |
| 显式记忆 salvage（paths/store/context/tools + 接线） | 约 2,800–3,200 | 约 2,500–3,000 | 不依赖 transcript；价值已 A/B |
| 显式 + 自动抽取 salvage（含 extractor/session/lease/cursor） | 约 3,600–4,500 | 约 3,500–4,300 | 不要低估；这是 salvage 而非重写 |
| 重写精简 store（可选，风险高） | 约 1,800–2,200 | 约 2,000–2,500 | 需要重写 store，不是“复活” |

**文件布局：**

```
<memoryDir>/
  MEMORY.md                 # Store 生成，模型不可直接维护
  topics/<slug>.md          # 主题；frontmatter name/description/metadata.type
  .generation               # 自动抽取启用时必需
  .lock                     # 短写锁
  .extract.lock             # 项目级 extraction lease（新增）
  .dirty                    # 索引重建标记
```

**失败语义：** 自动抽取是 best-effort；失败不改变主 Run 成功/失败；每个区间最多 3 次，指数退避；耗尽后可见；下次有新消息或用户显式触发才重置。**不排队、不无限重试、不承诺 exactly-once。**

### 9.4 不能为简化牺牲的底线

1. 记忆目录在仓库外；逻辑名只能是 `topics/<slug>.md`；拒绝 `..`、绝对路径、NUL、符号链接。
2. 所有读取有界（索引 25KB、单文件 4KB/200 行、frontmatter 30 行、候选 200、目录项上限）。
3. 写入原子（tmp + fsync + rename）；短锁 + token 校验；不先删目标。
4. Revision 冲突检测；删除后不复活；Generation 整轮失效（自动抽取启用时必需）。
5. 高置信秘密/私钥不落盘；控制字符/harness 标签清洗；记忆是历史参考数据，不是指令。
6. `AGENT_MEMORY=0` 时零记忆请求、零磁盘写；Memory 故障不影响主 Agent 成功/失败语义/消息配对/预算/退出码。
7. 多进程：短写锁 + revision 保证数据不损坏；项目级 lease + 稳定 slug 让重复抽取有界；不承诺 exactly-once。

**SessionStore 追加底线（条件性 P1）：**

1. session 目录 0700、文件 0600；目录在用户 home 下、不在工作区。
2. `sessionId` 必须是 UUID；`projectKey` 从 canonical cwd 派生（哈希/slug），拒绝 `..`/绝对路径/符号链接。
3. session 级单写者锁（pid/host/token）；第二个 `--resume` 要么等待 ≤2s，要么明确拒绝“该 session 正在被另一个进程写入”。
4. transcript 可能含工具输出/文件正文/秘密：文档写清；默认权限；保留期（默认 30 天或显式配置）；`AGENT_SESSION=0` 关闭；flush 失败可见（stderr/notice + degraded），不静默丢。
5. kill -9 恢复只承诺“恢复到最近一次成功 flush”；未 flush 的尾部最多丢一个队列窗口（例如 100ms 或一次 flush 间隔）。

### 9.5 对 PR #75 的具体处置

| 选项 | 结论 |
| --- | --- |
| A. 按现状合并 PR #75 | **拒绝**：204 文件/+27.7k 行；自动抽取有正面信号但未证明 broad value；Outbox 是补丁 |
| B. 合并 PR #75，删除 Outbox | 可接受但不推荐：仍带着 RunJournal/claim/fingerprint 残留；PR 仍过大 |
| C. 关闭 PR #75；无争议修复 + 显式记忆先行；base/auto 按需求批准 | **推荐** |
| D. 完全放弃 Memory | 可接受（显式记忆有 A/B，但不做也不影响核心）；若资源有限，优先无争议修复，Memory 延后 |

**推荐 C，D 作为后备。** 如果用户坚持保留自动抽取，则执行 9.3 的“base cursor + lease + attempts”或“单 pending + started”，不合并 Outbox。

---

## 10. 最小化架构调整方案

### 10.1 原则

1. **一个通用 Agent Loop**：不新增第二套循环；Subagent/抽取器/后台 session 都复用 `Agent.run` 或同一 `query` 结构。
2. **一个会话日志（条件性）**：只有批准 resume 或保留自动抽取时，才做 `SessionStore`；所有“上次跑到哪、结果是什么”从它派生。
3. **最小必要机制**：先做无争议修复和显式记忆；不预建 JobRunner/事件总线/Task System。
4. **成熟方案优先**：结构照 Claude（append-only + id/parent + boundary + 读时修复），但补上 Claude 的写失败/无 fsync 弱点。
5. **共享需求用真实消费者证明**：显式记忆是当前消费者；SessionStore 的消费者是 resume/自动抽取；Task/后台任务等真正需要时再增加记录类型。

### 10.2 目标分层

```
L0 protocol: Message envelope + SessionRecord + ToolResult 语义（模型侧/宿主侧分层）
L1 session:  SessionStore（append/load/resume/cursor）+ 资源生命周期  [条件性]
L2 core:     Agent Loop + RunState + ToolRegistry + 预算/取消
L3 context:  ContextBudget + Compactor（snip/summary/boundary）
L4 features: Tools / Hooks / Subagent / Todo / Skills / Memory / 后台任务
L5 ui/eval:  消费 AgentEvent / SessionStore，不再自造状态
```

### 10.3 数据模型与安全契约（条件性 P1）

```ts
type SessionRecord =
  | { type: "session"; version: 1; sessionId: string; projectKey: string; cwd: string;
      model: string; createdAt: string; parentSessionId?: string }
  | { type: "message"; version: 1; id: string; parentId: string | null; sessionId: string;
      runId: string; role: "user" | "assistant" | "tool" | "system"; content: string;
      toolCalls?: ToolCall[]; toolCallId?: string; createdAt: string; meta?: boolean }
  | { type: "run"; version: 1; runId: string; sessionId: string; task: string;
      startedAt: string; endedAt?: string; status: "running" | "ok" | "failed" | "cancelled";
      usage?: AgentUsage }
  | { type: "compact"; version: 1; id: string; sessionId: string; runId: string;
      summary: string; keptIds: string[]; removedIds: string[]; createdAt: string }
  | { type: "cursor"; version: 1; sessionId: string; consumer: "memory";
      lastMessageId: string; attempts: number; lastAttemptAt?: string;
      backoffUntil?: string; lastError?: string; generation?: number; updatedAt: string };
```

**写契约：**

- `append(record)`：入队；返回 Promise，但只保证“入队”，不保证落盘；文档写清楚。
- `flush()`：等待队列 drain + `fsync`；在 run 结束、退出、压缩提交、记忆 cursor 提交时调用。
- 写失败：计数 + 可见告警；不得静默丢；会话标记 degraded；CLI/TUI 显示；退出码按产品决定（至少 stderr）。
- 读：`load(sessionId)` 读 JSONL → Map<id, record> → 从最后一个 compact boundary 之后取链 → 读时修复（孤儿 tool_use 补 `not run`、孤儿 tool_result 丢弃、断链重连）。

**安全契约：**

- 目录 `~/.agent-kernel/projects/<projectKey>/sessions/`，0700；文件 0600。
- `sessionId` UUID 正则；`projectKey` 从 canonical cwd 哈希；拒绝 `..`/分隔符/符号链接。
- 单写者 `.lock`（pid/host/token）；第二个 writer 等待 ≤2s 后明确拒绝。
- 保留期默认 30 天（可配置）；`AGENT_SESSION=0` 关闭写入；transcript 敏感面写进文档。
- `flush` 失败：degraded + 告警；resume 遇到 degraded 先告警。

**Resume API：**

```ts
const session = await SessionStore.open({ sessionId?, cwd, model });
const agent = createAgent({ ..., session });
await agent.run(task);        // 新 Run 追加到同一 session
// CLI: --resume <id> / --continue
```

### 10.4 分阶段落地（按 Reviewer 修正）

**P0：冻结 + 无争议修复（不新增框架）**
- 不合并 PR #75/Outbox；不继续编码。
- `Workspace.close()` / `Agent.dispose()`；CLI/TUI `finally` 调用；abort 杀后台 jobs。
- cleanup latch 让 Run 失败/退出码非 0；CLI/TUI 检查 `toolExecutionDisabled`。
- 统一模型侧 `is_error` 与宿主侧 `isError` 的文档/测试；不合并两个字段。
- `assembleAgent(profile)`：CLI/eval/subagent 共用；eval 复用产品装配。
- 最小 job manifest（id/pid/command/log/status）：启动时报告“有 N 个上次未确认的后台任务”，不自动恢复。
- 删除/降级 Outbox 分支（保留分支作参考，不合并）。

**P1：显式记忆（有 A/B，不依赖 transcript）**
- 复活 `paths/store/context/tools` 的显式部分；不复活 `session.ts`/`outbox.ts`/`extractor.ts`。
- `MEMORY.md` + topics + selector + 每 Run 一次 RequestContext。
- 工具：list/read/save/forget；save 前必读（extractor 模式）；revision + 短锁 + 原子写 + generation（简化；自动抽取启用时必需）。
- 默认关闭；`AGENT_MEMORY=1` 开启。
- 验收：显式记忆 A/B 复现；`AGENT_MEMORY=0` 零请求；安全测试通过。

**P2：会话基础层（条件性：用户批准 resume 或保留自动抽取）**
- protocol 增加 `Message.id/parentId/runId/createdAt`（可选字段，保持兼容）。
- 新增 `src/core/session-store.ts`：append/load/flush/list/resume；JSONL 文件 + 安全契约。
- `Agent` 可选 `session`；在 `run` 开始/结束、每个 message append、工具结果 append 时记录。
- compact 提交时写 `compact` 记录（boundary），而不是只改内存。
- CLI 增加 `--resume/--continue`；TUI `/resume`（可选）。
- 验收：kill -9 后恢复到最近一次 flush；配对完整；压缩后 resume 从 boundary 起；不改变无 session 时的行为；ENOSPC/EACCES/半行测试。

**P3：自动抽取（条件性：P2 + 延迟修复 + 证据）**
- `afterRun` 单飞行；读 transcript 游标区间；受限 Agent；项目级 lease；cursor attempts/backoff；成功推进 cursor；失败有界重试。
- 不做 Outbox/claim/fingerprint/11 态。
- 先修延迟（15s→目标 <8s），补 3–5 个非合成任务；再决定是否默认开。
- 验收：不丢段；重复有界且可检测；耗尽可见；崩溃后重抽不产生新 slug（稳定 slug）。

**P4：Task/后台任务（第十课以后）**
- 在 `SessionRecord` 增加 `job` 类型（id/type/status/pid/log/createdAt/updatedAt）；不建通用调度器。
- 后台 shell 先做 `Workspace.close()` + abort 杀进程 + job manifest（最小）。
- 写 job invariants；等真实消费者。

### 10.5 明确不建的东西

- 不建通用 JobRunner/队列/调度器（现在没有真实共享消费者；先写 invariants）。
- 不建事件总线/消息中间件（一个 `AgentEvent` 回调足够）。
- 不建 SQLite/Redis/向量库。
- 不建 Task System/Cron/Teams/Workflow（第十课以后）。
- 不建第二个 Agent Loop/第二个装配入口。
- 不为“未来可能”预建抽象；每增加一个机制，必须有一个真实消费者和失败证据。

### 10.6 文件级修改清单

| 阶段 | 动作 | 文件 | 说明 | 预估 |
| --- | --- | --- | --- | ---: |
| P0 | 修改 | `src/tools/workspace.ts` | `close()`/abort jobs/job manifest | 80–120 |
| P0 | 修改 | `src/core/agent.ts` | `dispose()`/cleanup 失败/事件 | 80–120 |
| P0 | 修改 | `src/cli.ts` | dispose/finally/assembleAgent/退出码 | 100–150 |
| P0 | 暂缓 | `ToolRegistry.execute` 等 | **先标 `@internal test-only`，不现在删** | 0 |
| P1 | 复活 | `src/memory/paths.ts` `store.ts` `context.ts` `tools.ts` | 显式记忆；去掉 outbox/session/extractor | 2,800–3,200 |
| P1 | 修改 | `src/core/session-context.ts` | RequestContext 每 Run 一次 | 100–150 |
| P1 | 修改 | `src/cli.ts` | 记忆接线/默认关闭 | 100–150 |
| P2 | 新增 | `src/core/session-store.ts` | JSONL/安全契约/resume/repair | 500–700 |
| P2 | 新增 | `src/core/session-record.ts` | 类型/校验/迁移 | 100–150 |
| P2 | 修改 | `src/protocol/types.ts` | Message envelope | 30 |
| P2 | 修改 | `src/core/agent.ts` | session 接线/run 记录 | 80–120 |
| P2 | 修改 | `src/cli.ts` | `--resume/--continue` | 80–120 |
| P3 | 新增/改 | `src/memory/extractor.ts`/`session.ts` | cursor/lease/attempts/backoff | 300–500 |
| **合计** | | | | **P0+P1: 3,100–3,700；+P2: 3,900–4,800；+P3: 4,200–5,300** |

> 这些是新增/保留行数，不是净减。相对 Outbox 分支，避免的是 6,220 行 Memory 中的 1,700–2,600 行（保留自动抽取）或 3,000–3,400 行（只保留显式）；相对 main 是净增。

---

## 11. 修改前后复杂度对比（统一口径）

**口径：** 所有 `src/` 行数用**非空行**（`kernel-features.md:226` / `memory-forensic.md` / `code-map.md`）；`git show` 总行数另列。测试行数用现有统计口径，仅作量级参考，不参与“净减”结论。

| 指标 | main `9cdb3c1` | PR #75 `6132047` | Outbox `0864e98` | 本方案 P0+P1 | +P2 | +P3 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/` 非空行 | 12,875 | 18,208 | 19,804 | 15,975–16,575 | 16,875–17,475 | 17,275–18,075 |
| `src/` 总行（git show） | 13,918 | 19,676 | 21,366 | — | — | — |
| Memory 源码 | 0 | 4,645 | 6,220 | 2,800–3,200 | 2,800–3,200 | 3,600–4,500 |
| Memory 专项测试 | 0 | 5,284 | 5,451 | 2,500–3,000 | 2,500–3,000 | 3,500–4,300 |
| 持久化状态文件 | 0 | 5 | 8 | 3 | 4（+session JSONL） | 5（+cursor/lease） |
| 状态机 | 0 | job + selection + injection | +claim + 11 态 | memory 简单 + 选择 | +session 简单状态 | +cursor 4 态 |
| 锁/租约 | 0 | 1 短锁 | 2（短锁 + claim） | 1 短锁 | 2（+session 写锁） | 3（+extraction lease） |
| Agent 装配 | 4 | 4 | 4 | 1 builder + profiles | 同左 | 同左 |
| 相对 main | — | +5,333 | +6,929 | **+3,100–3,700** | **+4,000–4,600** | **+4,400–5,200** |
| 相对 Outbox | — | -1,596 | — | **-3,229～-3,829** | **-2,329～-2,929** | **-1,729～-2,529** |
| 若重写 store（替代 salvage） | — | — | — | **约 15,000–15,800（相对 main +2,100–2,900；相对 Outbox -4,000～-4,800）** | 约 16,000–16,800 | 约 16,400–17,400 |

> **结论必须这样读：**
> 1. **本方案不是把 main 变小**；相对 main 是净增 3,100–5,200 行。
> 2. 相对 Outbox 分支，少增 1,700–3,800 行；如果重写 store，可少增 4,000–4,800 行。
> 3. “避免合并一个 6,220 行的未合并分支”是主要收益；不要把它包装成“删除 3,000 行 main 代码”。
> 4. 测试数不是复杂度指标；Outbox 的 5,451 行测试证明机制自身一致，不证明用户价值。

---

## 12. 迁移、回归测试及真实验证方案

### 12.1 迁移顺序（按 §10.4）

1. **P0 冻结 + 无争议修复**：不合并、不继续 Outbox；dispose/abort/cleanup/装配/失败分层。
2. **P1 显式记忆**：默认关闭；先复现 S1/S3/S4/S5 A/B；再决定是否默认开。
3. **P2 条件性 base**：只有批准 resume 或保留自动抽取时做；安全契约先于代码。
4. **P3 条件性自动抽取**：先修延迟（15s→目标 <8s）+ 补非合成任务；用 cursor + lease + attempts。
5. **P4 Task/后台**：等第十课真实需求；先写 job invariants。

**回滚策略：** 每阶段独立 PR/开关；`AGENT_SESSION=0` 关闭落盘（回到内存行为）；`AGENT_MEMORY=0` 关闭记忆；不删除旧数据格式，只追加新记录类型。

### 12.2 确定性测试矩阵

| 层 | 用例 | 断言 |
| --- | --- | --- |
| SessionStore | append/load/order/duplicate id | 读回顺序、内容、id 稳定 |
| SessionStore | append/flush 之间被杀 | 文件最多短一截；load 不崩；缺失消息可识别 |
| SessionStore | 损坏行/半行/未知版本 | 跳过并告警；不拖垮整个会话 |
| SessionStore | 0600/0700、sessionId 路径、符号链接 | 拒绝越界；权限正确 |
| SessionStore | 两个 writer 同 session | 第二个等待/拒绝；不交错写 |
| SessionStore | ENOSPC/EACCES/只读目录 | 失败可见；degraded；不静默丢 |
| Resume | parent 链/环/断链 | 从最后 boundary 起；断链重连；不加载压缩前全量 |
| Resume | 孤儿 tool_use / tool_result | 补 `not run` 或丢弃；API 配对完整 |
| Compact | boundary 落盘/保留段 | resume 后上下文 = boundary + summary + kept |
| Agent | 多 Run/预算/取消 | 现有测试全绿；transcript 跨 Run |
| Resource | abort/SIGINT/退出 | 后台进程被 kill；无孤儿日志；退出码正确 |
| Memory | 显式 save/read/forget | revision 冲突；删除不复活；`AGENT_MEMORY=0` 零请求 |
| Memory | 并发两进程写 | 短锁串行；不半写；索引一致；extraction lease 只放一个 |
| Memory | cursor 落后/崩溃重抽 | 不丢段；重复有界可检测；attempts 耗尽可见 |
| Memory | 稳定 slug | 同一事实重复保存更新同一主题，不新建 |
| Security | 路径穿越/符号链接/秘密/权限 | 拒绝；0600/0700；不落盘秘密 |

### 12.3 故障注入（必须做）

- 在 `append` 入队后、`flush` 前 `SIGKILL`；重启 load。
- 在 compact boundary 写入前/后 `SIGKILL`。
- 在 memory topic rename 前/后 `SIGKILL`；检查旧文件/新文件至少一个完整。
- 两个 CLI 同时写同一 session（应单写者/拒绝）与同一 memory topic（短锁/revision/lease）。
- 磁盘满（ENOSPC）、只读目录（EACCES）、锁文件损坏。
- 后台 shell 任务运行时 Ctrl-C/退出；检查进程树；kill -9 后启动报告孤儿 job。
- 自动抽取：每次失败注入；验证 attempts=3 后 exhausted，不无限重试。

### 12.4 真实验证（遵守“禁止付费模型评测”）

本阶段**不执行**付费评测。建议后续经用户批准后：

1. **免费/本地模型**：用现有 `.env` 之外的本地 mock/兼容端点跑 3–5 个任务，验证装配、工具名、记忆注入。
2. **已有归档复算**：用 `eval --trace` + `AGENT_TOOL_LOG` 在**不调用付费模型**的确定性场景下验证事件字段；真实模型部分只引用旧归档，不新增。
3. **获批后的最小真实 A/B**（另开任务，不在本阶段）：
   - 3 个任务 × 2 组（无记忆/显式记忆），记录 token、工具名、记忆读写、任务成功；
   - 自动抽取单独 3 轮，记录是否保存、是否重复、token 增量、完成耗时；
   - 先修延迟，再测 broad value；只跑 1 个模型、固定 commit、结果归档。

### 12.5 验收 Gate

- `node --test test/*.test.mjs` 全绿；`tsc --noEmit` 通过；`architecture:check` 通过。
- 新增会话/恢复/记忆测试覆盖上述矩阵；故障注入至少 5 个场景。
- 无 session 时行为不变；有 session 时 resume 正确；退出不残留后台进程。
- 显式记忆 A/B 至少复现历史结果；`AGENT_MEMORY=0` 零记忆请求。
- 自动抽取：不丢段；重复有界可检测；attempts 耗尽可见；延迟目标 <8s（或明确记录未达标）。
- 代码 Review 通过；文档只写当前事实，不把计划写成已实现。

### 12.6 本阶段基线检查（实际结果）

- `node node_modules/typescript/bin/tsc --noEmit`：**通过（exit 0）**。
- `node --test test/*.test.mjs`：**775 pass / 1 fail / 16 skipped**。唯一失败是 `test/tui.test.mjs:2481` 的 `@` 文件补全用例：本地 `.worktrees/`（3 个 worktree，含 `node_modules`）让 `file-index` 的候选被 `.worktrees/...` 占满，未出现根目录 `package.json`。这不是本次审计引入的产品改动；在干净 checkout（无本地 worktree）下预期通过。审计产出的 200MB Claude 源码树已移到 `D:\Develop\research\claude-code-2.1.88`，不再污染工作区文件索引。
- `node scripts/check-architecture.mjs`：通过（29 文件 / 74 条依赖）。
- 本阶段没有执行 `npm run eval` 或任何付费模型请求。

### 12.7 用户 12 项交付 / Memory 9 问映射

| 用户要求 | 本报告位置 | 状态 |
| --- | --- | --- |
| 1. Claude 真实基础架构及调用链 | §2.1–2.3, §2.8–2.9 | 完成 |
| 2. Kernel 当前真实基础架构及调用链 | §3.1–3.7 | 完成 |
| 3. 第 1–9 课逐项对比 | §4 | 完成 |
| 4. 基础架构缺陷及根因 | §5 | 完成（D-01 标为“产品未批准”） |
| 5. 重复机制/补丁清单 | §6 | 完成 |
| 6. 保留/简化/合并/删除/重设计 | §7 | 完成 |
| 7. 基础修正后上层减少的复杂度 | §8 | 完成（估算已修正） |
| 8. Auto Memory 是否仍需 Outbox | §9.1–9.4 | 完成（结论：不需要） |
| 9. 最小化架构调整方案 | §10 | 完成（条件性 P2） |
| 10. 修改前后复杂度对比 | §11 | 完成（统一口径，明确相对 main 净增） |
| 11. 迁移/回归/真实验证 | §12 | 完成（含实际基线） |
| 12. 独立 Reviewer 质疑与裁决 | §13 | 完成（Reviewer 原文 + 裁决） |
| Memory Q1–Q9 | §9.2 | 9/9 已回答 |

---

## 13. 独立 Reviewer 的质疑与最终裁决

### 13.1 审查方式

- 独立 Reviewer 只读本报告（修订前版本，SHA-256 `8BD16FED…`）、8 份证据文件、源码，进行对抗性审查；唯一写入 `.scratch/audit/2026-11-30/REVIEW.md`。
- Reviewer 的 5 条 blocking、8 条 important、12 项/9 问完整性检查、复杂度/证据/安全抽查，均已在本修订版中处理。

### 13.2 Reviewer 的五条 blocking 与处理

| # | Reviewer 质疑 | 本修订版处理 |
| --- | --- | --- |
| B1 | P1 没有当前消费者；把 `docs/architecture.md:308` 的“刻意没有”写成缺陷 | **已改**：P0 无争议修复 → P1 显式记忆（当前消费者）→ P2 SessionStore 仅在批准 resume/保留自动抽取时做；D-01 标为“产品未批准”；§0/§10.4/§12.1 同步 |
| B2 | 复杂度三套数字、Memory 目标与证据差 2,600–3,400 行 | **已改**：统一非空行口径；给出 vs main / vs Outbox / 两种 Memory 方案；明确“相对 main 净增 3,100–5,200 行”；§11 重算 |
| B3 | S2 证据把“Outbox 无价值”偷换成“自动抽取 0 价值” | **已改**：区分 pre-fix 12 次 0 保存与 post-fix 3/3 保存、3/3 召回、2/3 完成；结论改为“有窄正面信号、broad value 未证明、延迟是 blocker”；§0/§3.7/§4/§9.2 同步 |
| B4 | 删除 Attempts 后无界重试；P4 验收不可实现 | **已改**：cursor 加 attempts/lastAttemptAt/backoffUntil/lastError；每区间最多 3 次、指数退避、耗尽可见；验收改为“不丢段；重复有界可检测”；§9.2 Q6/Q8、§9.3、§10.4 P3、§12.2/12.3 同步 |
| B5 | SessionStore 无权限/秘密/路径/单写者/失败可见性 | **已改**：§10.3 增加 0600/0700、UUID/路径校验、单写者锁、保留期、秘密面、flush 失败可见；kill -9 只承诺恢复到最近 flush；§12.2/12.3 增加测试 |

### 13.3 Reviewer 的 important 问题与处理

| # | 问题 | 处理 |
| --- | --- | --- |
| I1 | Outbox 恢复窗口不是“窄段”，且恢复质量被省略 | **已改**：§0/§6 明确窗口更宽但恢复质量更低（工具输出占位符），两件事同时写 |
| I2 | “不预建 JobRunner”与未来共享 job 缺决策规则 | **已改**：§9.2 Q5/§10.5 增加 job invariants（id/owner/lease/attempts/终态/取消/可重放分类），只写语义不写调度器 |
| I3 | 删除 Claim/Fingerprint 后可能产生重复主题 | **已改**：保留项目级 extraction lease + 稳定 slug；`.generation` 自动抽取启用时必需；重复有界可检测 |
| I4 | P1 资源生命周期只覆盖正常退出 | **已改**：P0 加最小 job manifest（id/pid/command/log/status），启动报告孤儿任务；不自动恢复但可见 |
| I5 | SessionStore 失败可见性/ENOSPC 没有落地 | **已改**：§10.3 写失败可见/degraded；§12.2 加 ENOSPC/EACCES/只读目录测试 |
| I6 | 删除 `Agent.transcript`/`ToolRegistry.execute` 的测试迁移成本被低估 | **已改**：§7.4 改为“先标 `@internal test-only`，不现在删”；承认几十个用例成本 |
| I7 | “对齐 Claude 的 is_error”与 Kernel 宿主失败语义冲突 | **已改**：§2.1/§7.3 明确模型侧 `is_error` 与宿主侧 `isError` 分层，不合并 |
| I8 | §13 是空壳；§12.6 悬空；12 项无映射 | **已改**：§13 填入 Reviewer 原文与处理；§12.6 填实际基线；§12.7 加 12 项/9 问映射 |

### 13.4 最终裁决

**有条件批准。**

**批准：**
- 不按现状合并 PR #75/Outbox；Outbox 不作为默认路径。
- 保留 Memory 的 Revision/短锁/原子写/`.dirty`/有界读/路径/符号链接/秘密/0600/0700 底线。
- 显式记忆先行；自动抽取在修延迟、补非合成评测后再决定。
- 保留进程树清理、工具失败可见性、压缩提交验证。
- P0 无争议修复（dispose/abort/cleanup/装配/失败分层）可以立即做。

**不批准/必须满足：**
- **B1**：SessionStore 必须由用户明确批准 resume 或保留自动抽取后才做；不能作为无条件 P1。
- **B2**：复杂度数字必须按 §11 口径复算；不得再声称“相对 main 净减”。
- **B3**：自动抽取结论必须区分 pre/post-fix；不得再写“0 价值”。
- **B4**：cursor 必须有 attempts/backoff；验收必须是“不丢段、重复有界可检测”。
- **B5**：SessionStore 必须先有 0600/0700、UUID/路径校验、单写者锁、保留期、失败可见性，再写代码。

**残余风险：**
1. **安全**：transcript 会存工具输出和文件正文，秘密/隐私面比 Memory 大；0600/0700 + 保留期 + `AGENT_SESSION=0` 必须落实。
2. **一致性**：at-least-once cursor + 稳定 slug 仍可能重复更新；只能承诺“不损坏、重复有界可检测”，不能承诺“绝不重复”。
3. **恢复质量**：Outbox 的恢复本来就缺工具输出；换成 transcript 后应更好，但 P3 的真实模型恢复质量仍未验证。
4. **证据**：S2 是合成场景，3/3 保存/召回不等于 broad value；自动抽取最终去留仍需非合成任务 + 延迟数据。
5. **复杂度**：即使按最保守估算，P0+P1+P2+P3 相对 main 仍是净增；如果用户目标是“让 main 更小”，应先做 §7.2/§7.3 的合并/删除，而不是先加 SessionStore。
6. **版本**：2.1.304 的抽取编排未证实；不能把 2.1.88 的 fork/游标/无队列写成 2.1.304 事实。

---

## 14. 附录

### 14.1 证据索引

| 主题 | 文件 |
| --- | --- |
| Claude 核心/持久化/resume | `.scratch/audit/2026-11-30/claude-core.md` |
| Claude 压缩/SessionMemory/memdir | `.scratch/audit/2026-11-30/claude-context.md` |
| Claude Tools/Hooks/Subagent/Todo/Skills/后台 | `.scratch/audit/2026-11-30/claude-features.md` |
| 2.1.304/Desktop 证据与 spec 引用核查 | `.scratch/audit/2026-11-30/claude-version.md` |
| Kernel 第 1–4 课 | `.scratch/audit/2026-11-30/kernel-core.md` |
| Kernel 第 5–9 课 | `.scratch/audit/2026-11-30/kernel-features.md` |
| Memory/Outbox 取证 | `.scratch/audit/2026-11-30/memory-forensic.md` |
| 死代码/重复/复杂度 | `.scratch/audit/2026-11-30/code-map.md` |
| 独立 Review | `.scratch/audit/2026-11-30/REVIEW.md` |
| 历史运行审计 | `.scratch/audit/lesson1-9-runtime-audit.md` |
| Memory 设计 | `.scratch/memory/spec.md` |
| Outbox 设计 | `.scratch/audit/auto-memory-durable-recovery-design.md` |

> 审计用 Claude 2.1.88 恢复源码原在 `.scratch/research/claude-code-2.1.88`（6,401 文件/201.7MB），已移至 `D:\Develop\research\claude-code-2.1.88`，避免污染工作区文件索引；审计报告中的相对路径为审计时路径，证据本身未变。

### 14.2 版本声明

- 2.1.88 是**恢复源码**，不是官方仓库；用于理解“为什么这样设计”，不作为 2.1.304 的实现证据。
- 2.1.304 只有部分 chunk；`microcompact`、子 Agent 工具名、索引常量、单文件召回上限等标注为未证实。
- Desktop 只证明 6 个随包 Skill；不证明 Desktop 的 session/memory/compact 行为。
- 所有 Kernel 行号以 `main` `9cdb3c1` 为准；PR #75/Outbox 行号以对应分支为准，已在引用处注明。
- 行数口径：非空行（§11）；`git show` 总行另列；不要把两者混用。

### 14.3 需要用户确认的决策

1. 是否接受“P0 无争议修复 + 显式记忆先行；SessionStore 仅在批准 resume/保留自动抽取时做”的路线？
2. 显式记忆是否保留？默认开还是默认关？
3. 是否批准 resume（跨进程会话恢复）作为产品需求？如果不批准，SessionStore 不做。
4. 自动抽取是否保留？如果保留，是否接受“at-least-once + 重复有界可检测 + 每区间最多 3 次”？
5. 是否接受“本阶段不建通用 Job/Task 框架，等第十课真实需求再建；先写 job invariants”？
6. 是否接受“Memory 多进程只保证数据不损坏、重复有界可检测，不承诺 exactly-once”？
7. 是否接受“相对 main 净增，但相对 Outbox 少增 1,700–3,800 行”的复杂度口径？

---

*本报告是方案，不是实现。所有“将改/将删”都需要用户确认后另行编码、测试、Review。*
