# 专题三 · 第一单元：Claude 风格完整会话文件系统 Spec

- 日期：2026-12-02
- 状态：正式实施设计；尚未编写产品代码和执行验收。
- 基线：bd5bfa26bd39fe96698d51d6cf279cfb305e074f，PR #75 未合并、mergeable=false。
- 裁决：采用 JSONL 会话日志、Markdown 长期记忆/技能、必要 JSON 辅助文件。替代 topic-03-session-sqlite-spec.md；不同时建设两种存储。先完成 Claude 风格上下文工程与记忆工程，GenericAgent 扩展冻结。
- 参考资料：用户资料库 [claude]/01-cli-source-only.zip 内 01-cli-engine/cli-2.1.304/modules/chunk-4b60tdnk.js，直接静态复核；不复制混淆源码，不声称覆盖远程/全部功能开关。

## 1. 直接源码依据与采用裁决

| Claude 2.1.304 定位 | 实际机制 | Agent-Kernel 裁决 |
| --- | --- | --- |
| :69 xo/b$e/Ls | 识别 compact_boundary 并截取最近边界后的视图 | 采用 |
| :201 enqueueWrite/scheduleDrain | 按目标文件队列追加，本地默认 100ms 批量调度 | 采用异步串行 writer，以 100ms 为初值 |
| :202 appendToFile/drainQueuesOnce | 合并批次，串行 drain，记录写入异常；部分异常路径仍 resolve 队列 | 采用批量写入，修正确认语义：写入失败不得当作成功 |
| :195 qb/nRt | writerHealth、连续故障、降级状态 | 采用轻量健康状态和明确错误，不照搬遥测 |
| :201/208 Pni/flush | 退出清理、等待 pending、排空队列 | 采用正常退出 flush |
| :201–202 torn tail 路径 | 隔离未完成尾行 | 采用，区分尾行损坏和中间损坏 |
| :213–215 insertMessageChain | UUID/parentUuid；边界 parentUuid=null、logicalParentUuid 指向旧链 | 采用 |
| :217 qk/EMt | 追加消息去重、显式 leafUuid 记录 | 采用稳定 ID、确定的活动末端 |
| :232 RMt/hdo/ydo | 重建消息链，重连 preservedMessages 或 preservedSegment | 采用保留关系；初版用显式 UUID 列表 |
| :241 see/J0e | 会话读取、解析与后端选择 | 采用本地读取；不实现远程后端 |
| :4041 n2 | compactMetadata: trigger/preTokens/userContext/messagesSummarized | 采用同类元数据，字段适配自己的模型协议 |
| :192/201/210/215 | 可选物理日志 GC，等待压缩后消息，临时文件重写并检查原文件变化 | 采用独立 GC 职责和安全重写思路；与记忆阶段协调 |

独立裁决：JSONL 能直接由已有 read/grep 等文件能力检索，符合后续 Auto Dream 的历史输入；单客户端、单会话单写者的顺序追加需求不必引入数据库。SQLite 没有产品数据需要迁移（上一份仅设计）。JSONL 的事务边界由单条记录/提交标记和写入确认解决，不引入通用事务框架。

## 2. 文件目录与唯一权威

```text
~/.agent-kernel/projects/<project-key>/
  sessions/
    <session-id>.jsonl
    <session-id>/
      subagents/<child-session-id>.jsonl
      artifacts/...
  memory/
    MEMORY.md
    topics/*.md
```

复用 src/memory/paths.ts 的项目身份与工作区外路径原则；真实 workspace root 记录在 session-created 中，不能因为 Git worktree 共享 project key 就自动恢复别的工作区会话。独立会话互不污染，子 Agent 单独日志，父 Agent 仅接收现有工具结果。现有 AGENT_MEMORY_DIR 仅影响记忆位置；技能沿用 .agents/skills/。会话 JSONL 是会话唯一权威。初版不另建 sessions.json、全量索引、状态快照数据库；标题/最后活动等从日志读取，确有性能需求再增加可重建缓存。文件大结果可沿用现有 ContextArchive 及稳定引用，不能出现日志引用尚未写成的文件。目录及文件采用用户私有权限（POSIX 0700/0600，Windows 使用用户目录及正常 ACL），不自动提交仓库。

## 3. JSONL 记录设计

每行一个 UTF-8 JSON 对象，换行结尾；schemaVersion、type、uuid、sessionId、timestamp 是宿主字段；消息记录额外有 parentUuid、runId、step、message（原始协议 Message）。每个逻辑记录稳定 UUID；重复 UUID 且内容一致视为同一记录，冲突视为损坏。单写者产生顺序，时间戳不用于强行重建关系。

| type | 最小内容与作用 |
| --- | --- |
| session-created | cwd、projectKey、createdAt、schemaVersion、可选 parentSessionId |
| run-started | runId、用户原始消息及其 UUID/parentUuid；一条记录同时登记 Run 与用户输入 |
| assistant | 原始 Message 含 tool_calls/reasoning_content；消息 UUID、parentUuid、runId、step |
| tool-started | assistantUuid、callIndex、providerCallId；执行入口确认 |
| tool-result | assistantUuid、callIndex、providerCallId、原始 tool Message、结构化 outcome、消息 UUID/parentUuid |
| run-finished | runId、status、usage（未返回保持 unknown）、可选 error；最终 assistant 已记录才允许 completed |
| compact_boundary | parentUuid=null、logicalParentUuid、sourceLeafUuid、trigger、preTokens、可选 postTokens、summary、preservedUuids、messagesSummarized、previousBoundaryUuid |
| session-meta | 可选 title/tag/archive 等最新值；只在真正支持功能时增加 |

本项目 compact_boundary 将摘要、保留 UUID 与边界合成一个完整逻辑记录，避免写入“只有边界没有摘要”的中间状态；这是对 Claude 多记录机制的简化，不是原始字段形状。原始消息中的 role/content/tool_calls/tool_call_id/reasoning_content 原样保存，宿主元数据不发给 provider；system 与临时记忆/技能附件按请求重建，不伪装成用户历史。父链用于原始消息关系与压缩后的有效链；恢复时重连的是派生视图，永不就地改写原始记录。tool_call 的稳定身份是 assistantUuid+callIndex，不仅依赖 provider ID。会话末端从最后有效链记录计算；只有日后支持 rewind/fork 才需要额外的显式 leaf 选择记录。

## 4. Writer 与生命周期

src/session/ 下采用 paths.ts、transcript.ts（记录、解析、串行追加与 flush）、session.ts（会话及 Run 生命周期）；可按实际体量合并，不预设存储接口层。复用 core/context-compact.ts 纯算法，重构 core/session-context.ts 负责视图。cli.ts 装配；core 不依赖 memory，session 不 import core/model/tools/ui。更新架构约束。
- 按文件 FIFO 串行 drain，100ms 默认批量调度。整行序列化后合并 append；写入成功才 resolve 对应 promise，失败 reject 并登记 writer health。不得一边追加一边重写同一文件；不复制 Claude 多存储镜像、遥测与复杂 GC 调度。
- 不记录每个 streaming delta，只保存已确认完整模型消息。普通显示增量可先呈现，不冒充已落盘。
- Run 开始/用户消息、assistant 工具调用、tool-started、tool-result、run-finished 与边界都经过同一 writer。真实有副作用的工具启动前 await 相关记录写入，使用关键 flush（文件同步）确认 tool-started；结果提交后再确认完成。失败停止新副作用并显式报告。正常路径可在同一批次合并多条已产生记录，不为每个 delta 同步磁盘。
- 保留现有 ToolRegistry/Hook/取消/预算/未消费结果契约。未来并发工具按真实启动及完成写日志，模型回灌按原 callIndex，不能按完成时间错配。
- 正常退出：停止新追加入口后排空已接受写入并关闭文件；需先完成本次 run 的收尾记录，不能先 seal 再丢记录。Ctrl+C 取消任务、记录已知结果再 flush；硬杀进程只能恢复有效落盘数据。普通文件 append 成功不等于抗断电，关键 sync 与正常退出 sync 语义明确；不承诺外部副作用精确一次。
- 每个会话只有一个活跃写入进程。新会话 UUID 自然隔离；显式 resume 用独占本地锁防止两个进程同时写；进程确实退出后才回收旧锁。无需共享 Session 服务、分布式锁或常驻进程。

## 5. 完整历史与压缩

1. Transcript 提供完整原始记录，Context View 只组装当前有效链。
2. 查找最新完整且有效 compact_boundary；摘要来自该记录，preservedUuids 按指定顺序重连，后续新消息按 parentUuid 连接。原始历史仍可按 UUID/行检索，保留工具配对及 reasoning_content。
3. 选取可移除历史，保护未消费结果及当前任务所需消息；用现有摘要算法在 writer 外生成候选。验证实际请求大小、保留消息存在、工具配对、当前 sourceLeafUuid 未变及未取消。
4. 候选通过才追加完整边界记录并等待确认；成功后切换内存视图。失败保持旧视图。崩溃时最新完整有效边界决定恢复状态；尾部半行忽略，不以失败候选替换历史。
5. Microcompact/Snip 只改变请求视图，原始工具结果可重新读取。必要内容恢复、预算及四类压缩的具体算法在下一专题逐项补齐；此处不重复设计。
6. 区分上下文压缩与物理日志 GC：压缩绝不直接删除原始历史。会话过大时的 GC 仅在可安全保留必要记录且记忆工程处理完毕后启用。初版提供基本会话清理/用户明确删除；物理压缩与长期保留策略在 Auto Memory/Dream 接入时完成。GC 走同一 writer 串行屏障，临时文件验证并同步后原子替换；不能清理未消费记忆证据，也不能与原文件追加竞争。不要为了 GC 提前引入索引服务或复杂引用计数框架。

## 6. 恢复及使用

- CLI 默认新会话；--resume <session-id> 恢复同项目同实际 workspace 的指定会话；TUI /reset 新建会话而不是删除历史，增加最小可用历史列表/恢复入口。
- 流式逐行解析 JSONL，重建 UUID 索引及记录关系。空尾行正常；最后半行隔离（必要时先补换行，解析时保留损坏诊断并跳过该尾行）。中间损坏、重复 UUID 冲突、循环/缺失父级显示完整性问题，不静默宣称完整恢复。不用时间推测工具结果。不可用边界回退到上一可验证边界。
- 根据 run-started/run-finished 与真实工具记录判断状态：已完整结果按原记录恢复，未开始为 not_run，已开始无完成记录为 unknown，cleanup_unverified 继续保持未确认。按协议需要生成带明确来源的恢复消息，不伪造真实结果，不自动重跑未知副作用；重复恢复不能重复补记。旧后台任务 PID 不等于可继续控制的进程。
- 会话搜索用现有文件 read/grep 能力与受限 UUID 查询，路径/项目范围由宿主控制；不把全量历史注入模型。记忆抽取之后使用稳定记录 ID 作为增量游标，Auto Dream 按需找历史；记忆写入与游标如何安全提交留到记忆专项，不能先引入另一套存储。
- 现有未完整持久化的会话无法凭空恢复；保留已有归档、MEMORY.md、topics，不做无意义的 SQLite 迁移。

## 7. 直接实施与验收

A. 文件日志、路径、writer/reader、消息 UUID、回归测试。B. 接入 Agent 的 Run/工具状态和 CLI/TUI 生命周期。C. Context View、压缩边界和原始历史检索。D. resume、尾行恢复、子 Agent 隔离、正常退出；基础清理。之后进入动态组装/预算/完整压缩/恢复，再完成记忆工程及与其协调的 GC。
当前基线证据：src/core/session-context.ts:357–376 同一 messages 数组，:761–855 压缩候选验证及 :843 替换；src/core/agent.ts:490–506 Run，:628–666 工具，:675–680 消息追加；src/protocol/types.ts:50–65 消息协议；src/cli.ts:433/498/595/861/963–976 装配与 reset；src/memory/paths.ts 项目路径。实施需先协调 main 与 PR #75 的差异，不能覆盖新可靠性修复。
验收：原始消息与多次压缩后历史一致、消息链恢复/保留、并发写入顺序、writer 错误明确、半行损坏、无效边界回退、工具未知状态不重跑、同会话重复 resume 拒绝、worktree/子 Agent 隔离、reset 不删除历史、正常退出 flush、现有压缩与取消回归。npm run check、npm run architecture:check、三平台 CI。完整上下文工程完成后做真实 CLI 长任务测试；本设计提交不执行付费模型。
本次只更新设计。没有产品代码、测试结果、main 合并或新增数据库。记录结构、关键 sync、单写者锁、边界与摘要合一、GC 实施时点均为本项目裁决。系统提示词、GenericAgent 和多客户端共享会话仍冻结。
