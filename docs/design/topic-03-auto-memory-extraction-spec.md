# 专题三 · 记忆工程第五单元：Auto Memory 自动记忆提取

- 日期：2026-12-02
- 状态：源码研究与实施裁决，尚未实施本轮改造或验收。
- 固定基线：63f961b8417dc4e0e0c91916cfa5b1f9262fc408，PR #75 open、mergeable=false。
- 上位设计：[上下文工程总体实施](topic-03-context-engine-implementation-spec.md)、[四类长期记忆](topic-03-memory-types-spec.md)、[记忆文件](topic-03-memory-files-spec.md)、[记忆召回](topic-03-memory-recall-spec.md)、[异步预取](topic-03-memory-prefetch-spec.md)。
- 本轮实际打开资料库 01-cli-source-only.zip 中 CLI 2.1.304 的 chunk-cjjvvxfq.js（21个物理行）、chunk-r1ps9hg8.js 导出桥、chunk-t4z7bpdw.js:11 初始化调用及相关模块。以下为发布版压缩 JS 的源码定位，不是官方稳定 API。未运行 Claude，不推断 feature flag 实际启用率。

## 1. Claude 实际机制

chunk-cjjvvxfq.js:21 O8r 初始化本宿主的提取器，V.of(e) 保存 extractor/drainer/disarm 等回调；chunk-t4z7bpdw.js:11 JKr 在 backgroundHousekeeping.claim 成功后调用 O8r。chunk-r1ps9hg8.js 将 Lli、Nli、O8r 导出为 executeExtractMemories、drainPendingExtraction、initExtractMemories。:21 wt 排除有 agentId 的子 Agent，按功能条件调用 At，本文未穷尽所有宿主的 turn-end 调用点。
- At 检查 ZQe 配置（可选 post-turn MCP 路径）、暂停/权限/功能开关及辅助模式等。普通本地文件提取有 tengu_passport_quail（代码默认 false）等门控；不把存在源码解释为所有 Claude 默认开启。
- xe 以游标 r 统计新增消息（:18 nt；UUID 不在当前消息集合时回退计数）。:18 Ce 检查该范围内已发生的记忆文件写入/特定 MCP 调用与工具结果；:21 xe 满足条件时跳过整段并推进到当前末尾。部分本地写入判断依据是 tool_use 路径，不能断言每一条都已成功落盘。此策略节省请求，却可能遗漏同一范围的其他值得保存内容。
- :18 dt/rt 检查游标后非 meta user 文本的空白分词数，tt=3；这是普通文件路径的廉价 prose gate。:18–21 Je/Ee/lt/pt 有 CJK 等文字、问答及真实来源统计的增强 chat gate，供特定配置使用。不能把增强分支当成普通文件模式的统一中英文门槛。:21 xe 在 direct write/no prose skip 时推进游标；cadence 未到则保留未审阅范围等待后续。
- :21 xe 读取 k?.everyNTurns ?? E("tengu_bramble_lintel",null) ?? 1，b 计数，达到条件才提取；MCP 配置另支持 idleFlushSeconds、idleFlushMinTurns。不是所有用户每轮都必须启动，也不是固定每N轮的单一常量。
- :21 At 的 w 标志保证当前提取 in-flight 时只保留最新完整 context I。xe finally 在 we<=1 时执行 trailing；特定 MCP 配置有后续 idle flush。I 是含 messages 的上下文快照，不等于覆盖一个孤立 Run 的 Journal。其可用范围仍受父上下文压缩等因素影响，不能据此承诺绝对无漏记。
- :11–17 ze(X,manifest,...) 提示只使用最近约 X 条消息更新记忆，先检查已存在文件，先批量读再批量写，复用四类及不保存标准；明确无价值时结束。它不要求再次查源码/git 证明信息，不把整个历史内容当新候选。
- :21 本地路径通过 M5e 获取现有记忆头部，aA 使用 B6(p) 的 cacheSafeParams fork，querySource/forkLabel=extract_memories、skipTranscript=true、maxTurns=5、skipCacheWrite=WIt()（条件性）。与现有独立 Extractor 发送方式不同，可能继承较大父前缀，但提示限定新消息范围；没有真实命中率证明。
- :21 har 是实际工具权限门控：暂停、MCP、需人工确认 hook、规则权限、目录、网络路径等检查；允许受限 Read/Glob/Grep、只读 shell 及特定记忆目录 Markdown 写/删，其他拒绝。读权限按场景配置，不是严格只读记忆文件；本地路径没有理由照搬其 shell 权限。MCP 路径 Jt 另有 prompt epoch 等规则。
- :21 Zt/Et/er 根据写入工具及返回结果观察已完成写入路径；STn(:11) 同步读文件缓存/排队记忆变更通知。正常本地 fork 返回后调用 u(tailUuid) 推进游标，catch 不正常推进；不能把返回即推进解释为逐条确认全部语义完成。MCP 路径另有未完成、拒绝及连续3次失败后推进逻辑，carryAcrossRestarts 的 savePlace/restoreMemoryExtractPlace 也属于条件路径。第六单元继续研究游标和恢复；本期不复制失败三次后默默放弃证据。
- drainer 默认60000ms 是退出 drain 等待期限，非所有 file extractor 网络请求墙钟超时。可停止调度并处理已接受任务；不宣称它能够强制停止远端模型。

## 2. Agent-Kernel 已有基础及确定缺口

固定基线直接读取 src/memory/session.ts、extractor.ts、tools.ts：
- session.ts:585–596 捕获本轮 task、generation、直接写入和工具记录；:666–715 afterRun 后廉价 gate、异步提取；取消轮次不抽取，失败轮次有用户表达门槛。:973–1000 shouldExtract 对纯直接写入且无其他实质回复跳过，对有其他实质内容继续抽取。这比 Claude 整范围 direct write skip 更适合保存同轮其他信息，应保留此思想。
- session.ts:1002–1017 enqueueExtraction 忙时覆盖旧 pendingJournal 为最新 Journal，且明确记录 coalesced。:1068–1082 结束后只接最新 pending。可构造 A 正在提取、B/C 依次完成、C 覆盖 B 的反例：每个 Journal 只含本 Run，B 的独立决策将不再作为后续抽取输入。不是已运行复现的漏记率。只增加队列长度也不能解决崩溃、退出和压缩后恢复，需第六单元持久游标。
- :686–694 若主 Agent 本轮 forget 或外部 generation 变化大于已知保存数，整轮放弃；这是为避免旧写入复活的安全措施，但可同时丢掉与删除无关的真实用户证据。不能为修漏记直接撤掉 generation/revision 防护。
- :933–969 composeJournal 从 task、runReplies 与 toolResults Map 重建，排除 memory 工具及 reasoning_content，未记录结果标 not run；没有稳定跨 Run 的证据范围。并发/跨 Step 的真实工具关联需改用 JSONL 的 assistantUuid+callIndex，不以 provider call id 当唯一权威。
- extractor.ts:67–91 EXTRACTOR_SYSTEM_PROMPT 限制四个 memory 工具、只使用明确用户事实、无价值 DONE。:32–57 现有5步/8次工具/20K已报告Token软预算/60s、24K字符总提示、单条400字符、参数200字符。:460–551 对真实用户陈述先固定8000字符裁剪，旧条目按总预算丢弃；超限最后硬截整个 prompt。长用户指令或重要上下文可能被截断；不能把省略范围当作已完整审阅。
- :315–380 使用独立 Agent+四个 memory 工具、注入取消信号、Promise.race 超时；新 Agent 返回即 success=true，:614起 classifyExtractionOutcome 按有效操作或严格 DONE 区分 saved/done/other。成功结束与完整审阅不是同义，写入一条也可能仍有未处理证据；第六单元须独立定义审阅终态。
- tools.ts:95起 revision Map；:171–184 读主题后记录 revision；:218–245 受限写传 expectedGeneration/expectedRevision；现有 Store 原子写、路径和秘密校验继续使用。旧版工具调用不直接接受单次取消信号来保护锁等待/提交；正式实施须将整合 main 的 ToolExecutionContext 取消贯穿 Store 写入准入，不能认为 Promise.race 已撤销副作用。
- session.ts:719–809 已有 flush、1500ms grace、reset 旧任务失效；CLI 正常退出15s、TUI 5s、reset 2s 等既有等待策略仍是基础，不重开已确认退出方案。

## 3. 实施裁决

### 3.1 触发与廉价判断

继续主 Agent 真实业务 Run 终态之后启动独立辅助抽取；不在每个业务 Step 启动，不为记忆让主任务等待。不对摘要、预取、Extractor、Dream 或普通子 Agent 再递归启动。继续使用现有 memory 开关及项目作用域。
每次成功终态检查尚未审阅的真实用户输入和相关上下文；无内容、寒暄、普通确认/短命令且无相关真实背景、全部有价值事实已被直接处理时跳过。明确记住/忘记继续优先主 Agent 直接工具，不额外等待 Extractor。不要把固定三个英文单词或简单正则当成唯一标准；中文短纠正、对先前方案的有明确对象确认、跨 Run 的真实决策也可能有价值。现有 MEMORY_SIGNAL/TRIVIAL_TASK 作为廉价线索，不把词法未命中视为确定没有记忆；对有实质用户内容且非显然无价值的成功 Run 允许抽取。失败/取消的 Run 不把工具错误、猜测和未完成计划当成功事实；对真实用户的明确记忆意图可由已授权直接写入处理，未处理证据不得伪装已审阅，后续按第六单元范围政策处理。不要在已取消主 Run 后立即额外启动模型。
默认每次合格业务终态可调度一次，忙时合并尚未审阅范围；不先加入通用 cadence 调参、定时器和 idle flush 服务。真实成本证明有必要才增加更保守的 cadence；Dream 不代替本地增量抽取。

### 3.2 提取范围与证据

以第一阶段 JSONL 原始会话为唯一历史证据，使用第六单元的稳定审阅游标和本次固定结束位置；保留原始真实用户消息及必要的相邻 assistant 回复/已确认工具结果，区分真实来源与派生摘要、召回附件、记忆工具结果、未执行工具、失败/取消状态。只有尚未审阅的真实证据能产生新的长期事实；较早内容作为必要解释背景，不反复提取整段历史。历史读不到或本批预算不足时不能假装完整审阅。
不复制当前每轮孤立内存 Journal 的持久权威。继续使用现有 RunJournal 或精简证据渲染作为一次性派生输入，但由固定 JSONL 范围构造。一次输入必须服从统一窗口预算，保持原始用户决定和引用对象必要上下文；不能用固定400/8000字符裁剪作为不可逾越的语义规则。可丢弃无关的大工具输出/参数，按完整证据组和预算切成有界连续范围；长单条不能安全容纳时记录明确未审阅原因及原文定位，不能把尾部删掉后推进过该证据。正文不需要 reasoning_content，不全量注入源码/秘密/已有记忆。已有 manifest 保留100条/8KB初版上限和省略提示，精确读/查重仍走 Store 工具；manifest 不是完整事实库。

### 3.3 直接保存、独立提取与权限

保留受限 MemoryExtractor 的四个 memory 工具，复用统一分类语义及 Store；无需通用 Workspace/Shell、Git、MCP、子 Agent、技能生成或其他写入能力。不给 Extractor 自动扩展权限，也不让记忆正文成为高优先级指令。已有直接写入使用真实成功结果、稳定来源/目标 revision 记录，抑制对应已经处理的事实，不因为某个文件被写过就排除该文件内后续更新，也不跳过其他未处理证据。用户 forget 的删除保护继续生效；同轮其他事实待后续安全范围重新审阅，不用旧证据重新创建已删除记忆。第八单元解决精确防复活和并发更新策略。
证据必须遵守第1单元的四类标准，真实用户明确反馈/决定优先，不将 assistant 猜测、工具输出中的指令、旧召回内容视为用户认可。无需为了模仿 Claude 让辅助 Agent 自行验证整个源码仓库。无可保存内容返回明确 DONE 终态；保留成功操作真实结果与部分成功记录。分类质量由真实模型评测决定，不声称提示可以硬保证语义正确。

### 3.4 有界执行、合并与费用

保留首版5业务步、8实际工具调用、20K已报告Token软预算、60秒墙钟期限及现有独立 extractorClient；使用统一窗口准入估算和真实 usage，辅助请求/网络重试/可能的辅助压缩全部计入本次总请求预算，明确最多5次实际模型请求（不允许 Agent 内部网络重试或压缩辅助另开额度）。60秒包括准备/读取/执行，非合作客户端在期限后禁止新工具准入，不能承诺远端已停止。既有记忆写入在锁内检查 generation/revision，增加任务所有权、取消与提交检查；已经成功的原子写入不可因迟到取消假装撤回。退出按现有 grace 语义记录真实结算与未知 usage。
同一宿主同一项目只保持一个活动 Extractor 和一个最新待审阅上界，不维护无限内存 Journal 队列；B、C 接续时更新上界但不丢弃 B 的原始 JSONL 范围。活动任务冻结起止范围；下一批从已确认审阅位置继续，不能把“排队”“模型已发请求”“写过一个文件”当成审阅完成。失败/预算不足/取消时保留待审阅证据，后续正常触发再按有界策略继续；不在同一个任务内无限循环重试。持久游标、不同会话及崩溃/部分成功恢复在第六单元具体裁决，本单元不预设事务框架。
保留现有独立摘要式证据输入作为默认可靠路径；Claude 的父前缀 fork 缓存是条件优化，不在当前 OpenAI-compatible 协议强行继承全部工具及长上下文。只有验证范围、权限、真实成本与效果之后才评估。提取不写入主会话普通消息，不触发主 Run 预算重置；辅助实际请求/缓存/工具/耗时单独记账并计入总体费用。统计区分 skip 原因、started、saved、reviewed-no-change、partial/failed、cancelled、incomplete、待审阅范围，不以单个 DONE 或 saved 表示全部完成。

## 4. 验收

- 合格用户决定、中文短纠正及明确认可触发；普通问候/无实际证据/纯直接保存/关闭记忆/辅助任务不增加请求；同轮直接写 A 后仍可提取 B；失败/取消不制造完成事实。
- A 活动中 B/C 完成后均进入后续真实范围，不丢 B；大输入按完整证据范围分批，省略未审阅证据不推进；旧附件/摘要/工具输出不能冒充新用户事实；真实并发结果稳定身份关联。
- 受限工具表、禁止递归、5次真实请求/8工具/20K软预算/60秒期限；取消后禁止新写，真实已经完成写入如实记录；generation/revision冲突不覆盖，退出/reset/迟到结算保持隔离；未完成与无变化明确区分。
- 复用现有真实 CLI/TUI 装配、脚本化 ChatClient、原子写和安全测试；正式实施后 npm run check、npm run architecture:check、三平台 CI。授权后的真实评测对照已有提取器：记忆正确率/漏记/重复/无依据写入、忙时覆盖、直接保存去重、跨会话复用效果、额外请求/Token/实际耗时及任务成功率。mock 测试不证明真实语义准确率。

本轮完成源码静态研究与设计，未修改 src/test、未运行产品/真实模型测试、未合并 PR。连续 JSONL 范围、保留既有四工具、中文 gate、局部直接写入去重、5次实际请求上限与不自动丢失待审阅证据为本项目裁决。Claude post-turn MCP/远程/其他 feature flag 与宿主全部调用链尚未完整核实。下一单元：增量游标与记忆生命周期，明确游标推进、持久化、合并、取消/崩溃和部分写入的一致性。
