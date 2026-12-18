# Agent Kernel 六大 Agent 源码对比与多客户端共享状态架构补充

> 状态：架构提案补充，不是代码实现。  
> 审计基线：`main` @ `9cdb3c176cb6a0c069d447f5d322ce76868b0d50`。  
> 工作分支：`docs/lesson1-9-audit-record`。  
> 本文补充并修正《2026-11-30-lesson1-9-architecture-audit.md》中关于 SessionStore、Task、事件流的条件性判断。未修改 main，未合并 PR #75/#76。

## 1. 本次审查结论

Agent Kernel 不应该复制 Claude Code、Codex、Cline、DeepSeek Harness、Pi、Gemini CLI 中任何一个项目的完整架构。

建议组合：

- **Agent Loop：Pi**。保留单一、清晰的模型—工具—结果循环，支持 Steering 和 Follow-up。
- **Session / Turn / API：Codex**。采用清晰的会话与回合边界，以及统一的命令/事件接口。
- **RuntimeHost：Cline**。借鉴本地与远程运行时的统一宿主接口，让 CLI、IDE、第三方 Agent 使用同一份 Kernel 状态。
- **Session Event Log：DeepSeek Harness**。借鉴事件日志作为会话事实来源的做法，但不采用完整 Cordis 插件框架。
- **会话记录与压缩：Claude Code + Pi**。采用稳定消息身份、追加式记录和压缩边界；Claude 的源码证据必须严格区分版本。
- **Memory：Gemini CLI + Claude Code**。先做显式记忆；自动抽取后置，不引入 Durable Outbox。

核心判断：**Agent Kernel 应该是有状态的共享内核，客户端只是连接者；客户端不能各自维护一份独立的会话/任务真相。**

## 2. 源码对标范围与版本锁定

公开仓库以本次审查读取到的 commit 为准，避免引用浮动的 main 作为永久证据。

| 项目 | 源码版本 | 重点文件/范围 |
|---|---|---|
| OpenAI Codex | `39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c` | `codex-rs/app-server`、`app-server-protocol` 的 Thread/Turn |
| Cline | `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87` | `RuntimeHost`、`HubSessionClient`、Session Persistence |
| DeepSeek Harness | `841f76d3c51966375ebed9b25512ebce4ac02079` | Core Architecture、Session、Agent Loop、Batch Scheduler |
| Pi Agent | `b724007e7fd44d6daee0571443ebded8224b042a` | `packages/agent/src/agent-loop.ts`、`session-manager.ts` |
| Gemini CLI | `60f8082b14ffa7f10b608270232f3f57b5abbec8` | `chatRecordingService.ts`、`memoryService.ts` |
| Claude Code | CLI 2.1.304 / Desktop 3.1623.1 发布版材料；另有 2.1.88 可读参考源码 | Session JSONL、message identity、compact boundary、Memory；旧版实现不得直接推断新版内部行为 |

源码入口：

- Codex: https://github.com/openai/codex/tree/main/codex-rs/app-server
- Cline: https://github.com/cline/cline/tree/main/sdk/packages/core/src/runtime/host
- DeepSeek Harness: https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/core/session
- Pi: https://github.com/earendil-works/pi/tree/main/packages/agent/src
- Gemini CLI: https://github.com/google-gemini/gemini-cli/tree/main/packages/core/src/services

## 3. 六个项目的采用与拒绝

### 3.1 Claude Code

采用：

- 会话记录与 Agent 对象生命周期分离。
- 消息具有稳定 ID 和父消息关系。
- 压缩通过 boundary 表达，不把压缩后的上下文误当成完整历史。
- Memory 与 Session Transcript 是不同数据。

拒绝：

- 不把闭源实现当作可直接依赖的库。
- 不把 2.1.88 的实现细节说成 2.1.304 的事实。
- 不在第一版实现完整 Hooks、Plugins、后台任务、Subagent 产品体系。

### 3.2 Codex

采用：

- Thread 表达长期会话，Turn 表达一次交互，Step 表达一次执行阶段。
- App Server 通过统一协议向客户端暴露命令和通知。
- Thread 的创建、读取、恢复与 Turn 的启动、取消、Steer 分开。
- Step 执行环境应有稳定快照，避免工具配置在执行途中漂移。

拒绝：

- 不复制 Codex 的 Rust 模块树和全部依赖。
- 不在第一版实现完整的远程执行、工作区快照、复杂审批系统。

### 3.3 Cline

采用：

- RuntimeHost 是运行时与客户端/传输方式之间的边界。
- Local Runtime 和 Hub Runtime 可以实现同一套宿主接口。
- 宿主接口覆盖 startSession、runTurn、restoreSession、abort、stopSession、get/listSession、readMessages、subscribe。
- Hub 客户端按 sessionId 接收会话事件。

拒绝：

- 不复制完整 Cline Hub、Team、Agenda、Automation 和大量服务。
- 不让客户端直接访问会话文件或绕过 Kernel 写状态。

### 3.4 DeepSeek Harness

采用：

- Session Event Log 作为会话事实来源。
- 工具执行有明确的生命周期和结果提交顺序。
- 批次调度可以采用有界并发和独占屏障。
- Scope/生命周期注册思想可以用于组织工具和运行时资源。

拒绝：

- 不把 Agent Loop、权限根、事件提交和恢复规则全部变成可替换插件。
- 不引入完整 Cordis 插件树作为 Kernel 的前置依赖。
- 不把工具并发分类当成完整的安全授权机制。

### 3.5 Pi Agent

采用：

- 单一 Agent Loop。
- Outer Loop 处理 Follow-up，Inner Loop 处理工具调用与 Steering。
- prepareRequest、prepareNextTurn、finishTurn 作为少量明确扩展点。
- 结构化 AgentEvent 输出。
- JSONL Session 记录、稳定 entry ID、parentId、compact entry。

拒绝：

- 第一版不需要完整消息树分支和复杂扩展状态。
- 消息数组不能成为唯一持久化事实来源。

### 3.6 Gemini CLI

采用：

- 会话记录与内存窗口分离。
- 自动记忆抽取有明确触发门槛、节流和跨进程锁。
- 记忆候选有独立的 patch/inbox 与校验过程。
- 记忆抽取失败不能影响主任务结果。

拒绝：

- 不把自动记忆抽取作为 Kernel 启动时的必需功能。
- 不复制完整 Skill Extraction Agent 和自动技能生成流程。
- 没有真实任务收益证据前，不持续增加后台抽取、队列和状态机。

## 4. 对上一版审计报告的三项重要修正

### 4.1 SessionStore 不再是可选能力

此前审计把 SessionStore 设为“批准 resume 或保留自动抽取后才做”的条件性能力。

这需要修正。

用户此前已经明确要求：外部 Agent 客户端（例如 Claude Code、IDE、第三方 Agent）必须能够连接同一份 conversation/task state。这个要求本身就需要 Kernel 提供：

- 稳定的 sessionId、taskId、turnId。
- Kernel 唯一拥有的共享状态。
- 可追加的消息/事件记录。
- 客户端断开后重新连接的能力。
- 按事件序号补发遗漏事件。
- 同一 Session 内的写入顺序与并发冲突控制。

因此，**共享 Session/Task 状态与事件订阅属于基础内核能力，不应该再等待 Memory 或 CLI Resume 批准。**

但要区分：

- **共享状态与重连**：基础能力，必须做。
- **进程崩溃后的完整恢复**：由同一持久化日志提供基础，逐步完善。
- **CLI 的 `--resume` / `--continue` 用户体验**：可以后置。

### 4.2 需要事件流，但不需要通用事件总线

上一版报告建议“不建事件总线，一个 AgentEvent 回调足够”。

对于单进程 TUI，这个建议基本成立；对于多个外部客户端，不够。

新方案应当提供一个**最小 Session Event Stream**：

- 事件先进入 Session Event Log。
- 事件有单调递增的 seq。
- Kernel 再向订阅者广播。
- 客户端可用 afterSeq 补发断线期间遗漏的事件。
- Agent Loop 不直接依赖 HTTP、WebSocket 或 MCP。

这不是 Redis、Kafka 或通用消息中间件，也不是大型事件总线，而是持久化日志上的订阅接口。

### 4.3 Task 实体是基础，但 Task Scheduler 不是

上一版报告建议暂不建 Task System。

需要区分：

- Task 记录：描述目标、状态、所属 Session、执行结果。共享任务状态需要它，属于基础能力。
- Task Scheduler：任务依赖图、队列、Cron、分布式调度、重试编排。第一版不需要。

因此第一版只实现最小 Task 实体和状态变化，不建通用调度平台。

## 5. 推荐目标架构

```text
CLI / TUI / IDE / Claude Code / Third-party Agents
SDK / MCP Adapter
              |
              v
       Kernel API / Host
       Commands + Queries
       Event Subscription
              |
              v
        Session Manager
      Session / Task / Turn
       Per-session ordering
              |
       +------+------+
       |             |
       v             v
   Agent Runtime   Session Event Log
   Pi-style Loop   Append-only JSONL
   Context         seq / eventId
   Tool Registry   durable records
       |
       v
 Model Adapter / Tool Executor / Workspace
```

### 5.1 最小数据模型

| 对象 | 职责 |
|---|---|
| Session | 一段长期存在的会话及其共享状态 |
| Task | 一项具体工作及其状态 |
| Turn | 一次用户/Agent 交互回合 |
| Step | 一次模型请求或执行阶段 |
| Message | 用户、模型、工具消息 |
| Event | Session/Task/Turn/Tool 状态变化记录 |

第一版不实现完整消息分支树；保留稳定 ID、seq 和必要的 parentId 扩展位置。

### 5.2 最小命令接口

建议统一领域接口：

- `createSession`
- `attachSession(sessionId)`
- `getSession(sessionId)`
- `createTask(sessionId, input)`
- `getTask(taskId)`
- `submitTurn(sessionId, taskId, prompt)`
- `steer(taskId, message)`
- `cancel(taskId)`
- `subscribe(sessionId, afterSeq)`

SDK、CLI、HTTP/SSE、MCP 都只是这套接口的不同适配器。MCP 不应成为 Kernel 内部的核心协议。

### 5.3 多客户端并发规则

- 多个客户端可以同时 attach 和订阅同一 Session。
- 所有写入必须经过 Kernel API。
- 一个 Task 同一时刻只有一个执行控制者；其他客户端可以观察或提交排队/Steering 指令。
- 命令带 commandId，避免重试导致重复提交。
- 需要时使用 expectedSeq 检测并发写冲突。
- Kernel 按 Session 串行化状态修改；第一版不做多节点分布式锁。

### 5.4 持久化选择

第一版建议每个 Session 使用一份追加式 JSONL Event Log：

- 每条事件有 seq、eventId、sessionId、type、payload、createdAt。
- 原始消息和工具结果可寻址。
- Compact 追加 boundary/summary 事件，不删除原始历史。
- 只有 Kernel 是写者，客户端不直接写文件。
- 采用用户目录下独立存储、目录 0700、文件 0600、路径校验、单写者锁。
- flush 失败必须可见，不能静默丢失。
- 不引入 SQLite、Redis、向量数据库或多节点存储，除非单 Kernel 服务的真实负载证明需要。

## 6. 第一版不做什么

- 不做完整 JobRunner、Cron、Workflow、Agent Teams。
- 不做分布式多 Kernel 集群。
- 不做第二套 Agent Loop。
- 不做通用事件总线或消息中间件。
- 不把 Memory 自动抽取作为主循环依赖。
- 不引入完整 Cordis 插件框架。
- 不复制 Codex/Cline 的整个服务端架构。

## 7. 重构阶段建议

### P0：现有执行链可靠性

- Workspace.close() / Agent.dispose()。
- abort 必须传递到后台 shell 和进程树。
- 进程清理未确认时，Run 必须失败，不能假装成功。
- CLI/TUI 使用 finally 统一释放资源。
- assembleAgent(profile) 统一 CLI、TUI、Subagent、Eval 的装配入口。
- 保留现有 Agent Loop、ChatClient、ToolRegistry 的有效实现。

### P1：共享 Session/Task 基础层

- 新增 Session、Task、Turn 的稳定身份。
- 新增 Session Event Log 和 SessionManager。
- 增加 seq、eventId、append/flush/read/replay。
- 增加最小 Kernel API 与事件订阅。
- CLI/TUI 改为 Kernel API 的客户端。
- 提供 SDK；HTTP/SSE 与 MCP 作为适配器。
- 实现单 Task 执行者规则、Steering 和断线补事件。

### P2：执行内核收敛

- 保留 Pi 式单一 Agent Loop。
- 把重复的 Run Gate 判定集中管理，但 step/tool/token 预算仍然分别计算。
- SessionContext 拆分为清晰的 Transcript/ContextBudget/Compactor 责任。
- 工具执行采用明确的并发分类；默认安全串行，允许声明 parallel-safe 的工具有界并发。
- AgentEvent 作为内部执行事件，Session Event Stream 负责持久化和外部订阅。

### P3：显式 Memory

- 显式 list/read/save/forget。
- 默认关闭。
- 保留 revision、短锁、原子写、路径 containment、秘密拒绝。
- Memory 故障不得影响主任务。

### P4：自动 Memory 与后台任务

- 自动抽取先补充非合成任务评测和延迟数据。
- 不合并 Durable Outbox。
- 如保留自动抽取，采用 transcript cursor + 项目级 lease + 有界 attempts/backoff。
- 后台任务和 Subagent 复用同一 Session/Task 记录，不各自再造一套状态系统。

## 8. PR 处置建议

| PR | 当前结论 | 后续动作 |
|---|---|---|
| #75 Auto Memory | 不按现状合并 | 当前 head 已比原 Codex Review commit 前进多个提交；部分问题已有修正，必须对最新 head 重新审查。当前 stale-lock reclaim 仍有循环风险 |
| #76 Durable Outbox | 不合并 | 代码仍存在 PEM 私钥脱敏不完整等问题；Outbox 本身没有足够收益证据 |
| #77 Architecture Audit | 保留文档 PR | 本补充用于修正多客户端共享状态要求及六项目源码取舍；不合并 main，等待完整方案确认 |

## 9. 当前验证边界

审计记录显示：

- TypeScript 检查通过。
- 架构依赖检查通过（29 文件 / 74 条规则）。
- 自动化测试 775 pass / 1 fail / 16 skipped；唯一失败被认为与本地 .worktrees 文件索引污染有关，但仍需干净 checkout 实测。
- 本轮没有执行付费模型评测。
- 旧评测 63/66 来自旧提交，不作为当前 main 的验收成绩。

CI 通过不能代替架构正确性，也不能代替当前 head 的代码 Review。

## 10. 需要用户确认的关键产品边界

本提案建议默认采用：

1. 一个 Kernel 服务进程拥有状态，多个客户端连接；第一版不做多节点集群。
2. 外部 Agent 可以作为 Task 的执行控制者，但同一 Task 同时只有一个 Driver。
3. Session/Task/事件日志是第一版基础能力；CLI Resume 命令可以后置。
4. Session Event Log 使用 JSONL；所有客户端只通过 Kernel API 读写。
5. 显式 Memory 后置，自动 Memory 不作为第一阶段前置条件。
6. PR #75/#76 暂不合并。

**本文是架构提案，不是代码实现。确认架构与产品边界后，再另开重构实施分支。**
