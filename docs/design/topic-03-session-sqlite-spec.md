# 专题三 · 上下文工程第一单元：SQLite 完整会话系统 Spec

- 日期：2026-12-02
- 状态：**已废弃，仅保留历史研究记录，不得作为实施依据。**
- 2026-12-02 用户确认采用 Claude 风格 JSONL 文件架构；新实施依据：[完整会话文件系统 Spec](topic-03-session-jsonl-spec.md)。下文所有 SQLite 实施裁决均被替代，未产生产品数据库或数据迁移需求。
- 研究基线：记忆分支 251e486e8fae933e14610b3e736d65d400de7be4，PR #75 open、mergeable=false。PR 报告 base SHA 9cdb3c176cb6a0c069d447f5d322ce76868b0d50；不是本次独立核实的最新 main。
- 上位裁决：[专题三目标](topic-03-context-memory-skill-evolution-goals.md) 的 2026-12-02 更新：SQLite 已确定；先完成 Claude 风格上下文与记忆工程；GenericAgent 扩展冻结。允许破坏性重构，不授权合并 main 或丢失用户数据。
- 本文只冻结会话系统第一单元，不把后续 Context/Memory 详细设计提前定死。

## 1. 源码证据与独立裁决

Claude Code CLI 2.1.304 发布版提取资料，实际读取用户资料库 01-cli-source-only.zip 内 01-cli-engine/cli-2.1.304/modules/chunk-4b60tdnk.js：
- 第 69 行 xo/b$e/Ls：识别 compact_boundary、查找最近边界、从边界截取视图。
- 第 201–202 行：100ms 批量写入调度、drainWriteQueue/drainQueuesOnce、torn tail 处理入口。
- 第 213 行 insertMessageChain：持久化消息关系。
- 第 232 行 RMt：沿 parentUuid 重建历史，循环时返回部分记录。
- 第 192 行 preservedSegment/preservedMessages：压缩后保留原文相关元数据。
这些是本轮直接复查的定位，不意味着全部 Claude 功能开关和存储路径均已复核。Claude 的本地 JSONL 路径确实存在；SQLite 是我们已确定的技术选型，不宣称其全部存储使用 SQLite。

Agent-Kernel 固定基线：
- src/core/session-context.ts:357–376：transcript、append、requestView 基于同一 messages 数组；瞬态记忆不进基础历史。
- 同文件 :761–855：按完整单元选取压缩内容，先 archive，再生成/验证摘要，:843 替换 messages。
- src/core/agent.ts:490–506：同一 Agent 禁止同时运行两次 Run；:528–583 请求准入及有界重试；:628–666 工具执行及结果追加；:675–680 用户、模型消息追加；:382 等 skip 路径同样需要持久化。
- src/protocol/types.ts:50–65：Message 包含 content、tool_calls、tool_call_id、reasoning_content。必须保存原协议字段，宿主状态不混入模型协议。
- src/cli.ts:433、498、595、861、963–976、1049–1057：主/子 Agent 装配、TUI reset 和退出入口；现有 reset 更换 Agent，记忆目录保留。
- src/memory/paths.ts：已有项目 key（git common dir / realpath）、工作区外存储原则，复用路径计算而非新造身份系统。会话同时记录实际 workspace 根，linked worktree 不因共享项目 key 自动混用会话。
- package.json:33：Node >=22.18；优先使用内置 node:sqlite DatabaseSync，不增加 ORM 或数据库服务。

裁决：复用 Claude 的“原始历史与有效上下文分离、稳定 ID、压缩边界和恢复”思想；使用 SQLite 事务代替文件队列、尾部修复和多文件原子协调。本期单线会话，以 session_id + seq 排序和 UUID 定位，不复制 Claude 的分叉图、推测父级、批量 writer 或物理 transcript GC。保留 Agent Loop/Tool Registry/Hook 及现有上下文可靠性行为；重构存储与视图。

## 2. 模块与边界

只新增 src/session/：
- paths.ts：复用/提取项目身份计算，解析 DB 位置；保留现有记忆路径及 override 语义。
- store.ts：打开/迁移 SQLite、预编译 SQL、事务、按会话查询。
- session.ts：会话生命周期、Run、消息、工具调用状态、恢复及压缩提交。可按代码体量合并文件，不为三文件而拆分。
现有 core/session-context.ts 重构为 Context View 所有者；core/context-compact.ts 继续承担纯计算。core/agent.ts 使用 Session 的同步语义提交入口，不直接写 SQL。cli.ts 负责装配、关闭和恢复命令。core 不 import memory，session 不 import core/model/tools/ui；memory 第二阶段从已确认历史读取。更新架构检查及 AGENTS.md/CODING_STANDARDS.md 约束，不破坏 protocol 叶子依赖。
Session 不是第二个 Agent Loop，不是独立服务、事件总线或全量事件溯源框架。

## 3. 数据库与最小数据模型

默认 ~/.agent-kernel/projects/<project-key>/kernel.sqlite；现有 memory/ 目录及技能目录保留。项目数据库中会话按实际 workspace root 隔离，显式指定匹配工作区的会话才恢复。AGENT_MEMORY_DIR 只影响原记忆目录，不移动 DB；存储根复用已有安全路径规则。测试可用 :memory: 或临时目录。新 schema 通过 PRAGMA user_version 与事务化迁移管理，不引入迁移框架。开启 foreign_keys、WAL、synchronous=FULL、短 busy_timeout；事务内不 await 网络/工具。DB 写失败明确报错，不能默默切成内存模式。

五张业务表（字段为逻辑定义，实现时使用参数化 SQL、必要 FK、CHECK 和索引）：
| 表 | 最小字段与约束 |
| --- | --- |
| sessions | id UUID PK, workspace_root, parent_session_id nullable（仅子 Agent 归属，不实现分叉）, created_at, updated_at, owner_token/pid nullable, active_compaction_id nullable |
| runs | id UUID PK, session_id FK, status running/completed/failed/cancelled/interrupted, started_at, ended_at, usage_json nullable, error nullable |
| messages | id UUID PK, session_id FK, seq INTEGER, run_id FK, step nullable, kind original/recovery, message_json（完整 Message）, created_at；UNIQUE(session_id,seq) |
| tool_calls | assistant_message_id FK + call_index 联合 PK, provider_call_id, status pending/running/succeeded/failed/not_run/cancelled/cleanup_unverified/unknown, result_message_id nullable FK；每条 assistant 内 provider_call_id 唯一 |
| compactions | id UUID PK, session_id FK, previous_id nullable, through_seq（已摘要覆盖的连续历史前缀）, source_head_seq, summary_text, created_at |

messages 保留完整用户、模型、工具原始消息，recovery 仅表示内核生成的修复记录，不是假装真实工具执行结果。system/project rules 每次请求重新组装，不作为用户历史；瞬态记忆、技能附件与工具描述不进原始历史。工具结果的宿主 isError 等状态存 tool_calls，原始 Message 不增添 API 字段。完整 reasoning_content 原样存取并按 provider 现有要求发送。通过 seq 排序，不依赖毫秒时间推测关系。tool_calls 的主键避免 provider ID 在不同模型回复中复用造成冲突。用 active_compaction_id 与 compactions 的 session 归属校验避免跨会话边界。session_id + seq 的索引用于分页历史和增量读取；runs、tool_calls 通过 FK 及实际查询需要建立索引。不提前创建 memory/skills/evolution 表。

## 4. 写入和执行契约

使用同步 SQLite 短事务按有意义的边界提交，而非按 token 或流式 delta 写。当前 Node 版本已满足内置 SQLite 的基础要求；实现需测正常三平台性能，不再重做技术选型。
- 开启 Run 与用户消息同事务提交。完成响应才写 assistant，且同时登记该条 assistant 的全部 pending 工具调用。提交成功后再更新内存视图/通知相应确认状态。
- 真正进入 ToolRegistry 执行前把对应调用置 running 并提交；若 DB 写入失败则不启动。工具返回后，原始结果消息和结构化状态同事务提交，之后再向模型/界面确认。现有未运行、取消、预算、Hook 和清理未确认等出口同样登记，不把错误文本当结构化事实。
- 普通最终回复与 Run 完成状态尽可能同事务提交；空回复/错误/取消走相应终结状态。流式 UI 可先显示未确认增量，不作为持久化完成。
- 并发模型请求、等待工具期间不持有 DB 事务。本基线工具执行是串行；接入当前 main 的并行执行器时在真实工具启动/结束点提交，回灌顺序仍按 assistant call_index，不依赖完成时刻。Session 不重新实现执行器。
- 一个 Session 只允许一个活跃写入者：复用 Agent 内运行互斥；CLI 通过 owner_token + pid 的短事务认领/释放，同 session 的并发 resume 明确拒绝。正常退出释放；确认旧本地进程已退出后按事务认领并恢复；活进程不得被自动抢占。更新需校验 owner_token；不做跨机器共享或自动抢占。不同 Session 可共用本地数据库。
- 正常退出等待现有工具/辅助工作生命周期后关闭 DB；Ctrl+C 保留已提交结果。无新的队列/Flush 框架。若关键结果提交失败，在内核仍存活时报告错误、停止新副作用；重启按 unknown 处理，不补造成功记录。

## 5. 压缩边界与 Context View

第一单元改变历史存储方式，不重写已验证的摘要算法：
1. 读取有效边界及后续消息，按当前可信规则组装 system、最新摘要、保留原文后缀；后续再纳入统一附件恢复。
2. 保留原始 messages。Microcompact/Snip 仅修改请求视图，不删除或覆盖历史；如需用户读原文，用稳定 message id 查询。现有按绝对路径 read 的归档契约过渡期保留或提供等价可读取引用，不能直接删除用户可用的功能。
3. 压缩优先选连续、完整、可移除的前缀；不得切开 assistant+tool 配对、未消费工具结果及当前必要信息。已存在摘要参与下次总结，最近完整后缀保留。若不能满足连续边界，不强制移动边界，沿用安全有界降级；后续 Context 专项再裁决是否需要稀疏保留机制。
4. 在事务外调用摘要模型，构造候选，继续使用现有取消、配对、实际缩小、预算及有界重试检查。
5. 校验 source_head_seq 与旧 active_compaction_id 未变化，在一个事务插入 compactions 并更新 sessions.active_compaction_id。取消/失败/旧候选均不提交。提交后刷新内存视图；崩溃后数据库指针决定有效摘要。
6. 压缩不清理磁盘原始历史；原始记录用于历史查找、未来 Auto Memory/Dream。物理历史 GC 之后按实际空间需求和记忆处理状态设计，不现在开发另一套日志清理器。
原始历史 API 与有效视图 API 命名区分；现有 Agent.transcript 调用者逐一迁移（UI、诊断、测试、记忆），不静默改变其原语义。

## 6. 恢复及 CLI

- CLI 启动默认创建新会话，提供 --resume <session-id> 恢复；TUI /reset 关闭当前会话并创建新 ID，不清除旧历史或项目记忆；提供 /resume 或已有 UI 的等价会话选择入口，优先最小可用流程。新会话与历史查询不自动开启 GenericAgent、自动跨客户端同步。
- 恢复读取 sessions、runs、有效 compaction、原始历史后缀，并检查工具配对；原 running Run 标 interrupted。已完成结果原样保留。pending 未进入执行，标 not_run；running 未有已提交结果，标 unknown；cleanup_unverified 保持清理未确认，不当成正常完成。为协议需要的缺失结果生成明确标记的 recovery 消息，与状态同事务提交。恢复过程幂等，不重复生成。
- 不自动重新运行未知副作用的工具，不把旧 PID、后台任务或子 Agent 当仍可控制的任务；涉及清理未确认按现有安全契约阻止新工具，直到真实状态处理。用户继续任务时根据实际环境检查并决定下一步。无需伪造完整任务续跑。
- 子 Agent 具备独立 session id 和 parent_session_id；不共享父消息数组，不进入父模型上下文，仅通过现有工具结果交付。记录的 workspace root 对应实际执行工作区。
- 历史按序分页读取；不把全量 DB 内容装进模型上下文。初版历史检索用受限 SQL 查询与 ID 读取，不增加向量库、搜索服务、复杂索引。
- 旧内存会话原本没有完整档案，不能声称可恢复已丢失历史；已有压缩归档和记忆 Markdown 保留，不静默删除。新 DB 从新会话开始；必要的旧数据导入按可识别来源处理，不伪造成完整 transcript。

## 7. 实施顺序及验收

A. SQLite store + schema + 项目路径 + Session 基础；B. 接入 Agent 真实消息与工具边界、Run 状态；C. Context View 与原子压缩提交；D. CLI/TUI 恢复、reset、退出及子 Agent 隔离；E. 回归。优先复用现有测试 harness 与真实 CLI 装配，新增单元测试不另建测试框架。
验收覆盖：多 Run 跨进程恢复；压缩前后原文不变；连续两次压缩只启用最新边界；旧候选/失败/取消不移动边界；完整协议含 reasoning_content；预算 skip 与部分工具执行；提交前失败不启动工具；进程中断后 unknown 不自动重跑；不同 worktree/Session 不混用；reset 保留历史；数据库迁移失败不丢旧数据；同 session 并发 resume 拒绝；现有工具/Hook/取消/压缩可靠性回归。运行 npm run check、npm run architecture:check 和三平台 CI；真实长任务专项在完整 Context Engine 完成后进行，不用模拟测试冒充真实效果。
先整合实际 main 与 PR #75 差异，保留较新的执行器可靠性修复；当前 PR mergeable=false，不能直接覆盖 main。后续专题为动态上下文组装、Token 预算、完整压缩与恢复，最终进入记忆工程。系统提示词专项与 GenericAgent 仍冻结。

本次只提交设计。尚未修改 src/test、运行产品测试或执行付费评测。设计中 SQLite 同步短事务、单线 seq、五张业务表、连续压缩边界、显式恢复与单写者均为基于当前需求的本项目裁决，不是 Claude 原始 schema。实现可在不破坏上述语义和简洁性原则下调整字段/文件切分。
