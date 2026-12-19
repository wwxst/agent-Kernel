# 专题三 · 记忆工程第七单元：Auto Dream 自动记忆整理

- 日期：2026-12-02
- 状态：源码研究及实施裁决，尚未实现或验收。
- 固定研究分支基线：fa7cef9ac689a3bff88dc3c67d3094249efcdf22，PR #75 open、mergeable=false。
- 上位设计：[总体目标](topic-03-context-memory-skill-evolution-goals.md)、[上下文工程总体实施](topic-03-context-engine-implementation-spec.md)、[四类记忆](topic-03-memory-types-spec.md)、[记忆文件](topic-03-memory-files-spec.md)、[自动提取](topic-03-auto-memory-extraction-spec.md)、[增量游标](topic-03-memory-review-cursor-spec.md)。
- 本轮在容器内实际重新打开 /mnt/data/claude-research/01-cli-source-only.zip，读取 CLI 2.1.304 中 chunk-jpqj4mm1.js、chunk-kyryfh6p.js 的完整实现，以及下述权限、会话扫描、初始化和主循环调用。行号是该版发布模块物理行号，非官方稳定 API。没有运行 Claude 或访问远端 dreaming 服务。

## 1. Claude Auto Dream 真实机制

### 1.1 触发与调度

- chunk-jpqj4mm1.js:11 J/IKt/cot：tengu_onyx_plover 决定能力可用，用户设置 autoDreamEnabled 可控制启用；未设置取远端 enabled。:75 he 还有 Qn/gz/gp/tJ 门控；chunk-ypk19ctb.js:17 gp 检查 Auto Memory 的启用与暂停状态。不是所有用户默认启用。
- :75 fe 默认 minHours=24、minSessions=5，允许正数配置覆盖；ce=600000（10分钟扫描节流）。jZo 注册宿主 runner，先读取 last consolidation，再判断时间门槛，随后才扫描目录；排除当前 sessionId，达到另外5个变动会话才继续。gar 检查相关写入拒绝/需确认规则；获取锁失败不运行。
- chunk-kyryfh6p.js:13 dns 调 F9r 获取会话并按 mtime>上次整理时间筛选；chunk-rzhc3fvj.js:11 F9r 的本地路径读取项目目录下合法 UUID 的 JSONL 文件及 stat mtime。统计的是文件有过变动的不同会话，并不验证其中有5个新的真实用户 Run，更不是5条聊天。远端列表路径另有实现。
- chunk-t4z7bpdw.js:11 JKr 在 backgroundHousekeeping.claim 后同时注册 O8r（抽取）和 jZo（Dream）；chunk-smbjjyps.js:38 主任务收尾先调用 executeExtractMemories，再在非子 Agent 情况调用 WZo；WZo 调宿主 runner，调用点未 await Dream。这里核实的是 CLI 这一主路径，不宣称所有客户端都如此，也不是定时在凌晨运行。
- :75 ge() 在该构建中返回 false，存在条件绕过普通门槛的代码，但不证明用户可调用 /dream 命令。本项目手动入口是自有设计。

### 1.2 四阶段整理（chunk-jpqj4mm1.js:19–75 Q）

1. Orient：查看 memory 目录，读 MEMORY.md，略读已有主题；若有 sessions/ 子目录，查看近期条目。
2. Gather recent signal：优先考虑已经漂移、与现有代码事实冲突的记忆；需要特定证据时，对 JSONL 做窄关键词搜索，示例 grep 后 tail-50；明确不要穷尽读取所有历史。
3. Consolidate：采用既有四类格式，将新信号合并到已有主题、减少近似重复、相对日期转绝对日期、纠正已被证据否定的旧事实。
4. Prune and index：维护 MEMORY.md（200行和约25KB，每条建议150字符）；去掉错误/过时/被替代指针，精简索引说明、消解主题矛盾。:11–19 de 对 feedback/project 与 CLAUDE.md 的冲突区分：通常以维护中的项目规则为准；若较新记忆明确纠正规则，则标注冲突、报告用户，不修改 CLAUDE.md；只是补充或合理限定则不删。team 特定分支对删除更保守，禁止随意把私人记忆提升到团队。
最终返回简短整理摘要或无变化。上述是模型任务提示，不是硬编码事实校验；不能凭提示声称模型实际删除准确。

### 1.3 执行、权限、观测

- :75–81 jZo 创建 dream task（ee，独立 abortController，skipTranscript），提示中提供 session IDs 与 transcript 目录。调用 aA fork，cacheSafeParams=B6(s)，querySource/forkLabel=auto_dream、skipTranscript=true、skipCacheWrite=WIt()（条件性）。这处调用未显式给 maxTurns，不能由此断言引擎完全无预算，也不能将 Auto Memory 的5轮直接套到 Dream。
- chunk-cjjvvxfq.js:21 har 做实际权限检查：暂停时拒绝、MCP 拒绝、需要人工确认的 hook 拒绝、规则/读范围检查；允许特定读取/搜索及只读 shell，写/编辑限于允许的记忆 Markdown；受限 rm/Remove-Item 只能删除允许范围内文件。rTt/Qt/其他路径验证具体输入。没有一般项目代码修改权。不得照搬为开放完整 shell 的新 Agent。
- chunk-jpqj4mm1.js:75 ee/te/re/oe 维护 task 状态、phase、filesTouched 和最近30条进度；:81 _e 根据 assistant 工具调用记录 touched 路径，ye 捕捉失败结果；这并非所有 touched 文件均已成功变更的证明。完成时 STn 通知及遥测；失败按阶段处理。普通本地 fork 返回后进入 completed 路径，不能等同所有拟定整理均成功。取消分支捕获后直接返回，未见该分支内 rollback。
- chunk-4b60tdnk.js:3341 mDr 排除 auto_dream 的自动记忆预取来源；辅助整理不应递归召回/抽取/Dream。
- 源码还存在 remote/storageV5/team/record-items 条件分支，本次只以实际本地实现及可核实调用为设计依据；不将远端产品功能或实际成功率视为已验证。

### 1.4 本地锁与时间语义

chunk-kyryfh6p.js:11–13：
- .consolidate-lock 同时保存持有者 PID 与时间信息；Cot 本地直接读 mtime，缺失返回0。
- L 读 stat+内容，若不足1小时且 PID 存活则拒绝；否则 mkdir、writeFile 写本进程 PID，回读确认是自己再返回旧 mtime（或0）。这不是 O_EXCL/CAS：两个竞争进程都可能在对方写之前/之后各自通过回读，不能把它当严格互斥证明。活进程超过1小时也可能被另一执行替代。
- 取得锁时 mtime 已推进，正常完成不另写明确成功时间；C/RTt 失败时尝试删除锁或清 PID 并恢复旧 mtime。rollback 失败有日志。故硬崩溃/某些取消路径可留下新的时间门槛，取得锁不等于整理完成。
- storageV5 路径 S 使用 version 比较与 updateText，不能将其原子版本条件混同本地 write/read 机制。
裁决：采用低频触发和项目级单飞行，明确分离严格任务所有权与上次成功整理时间，不复制本地锁抢占/回滚时钟方式。

## 2. Agent-Kernel 固定基线与缺口

实际读取固定 HEAD：
- src/memory/session.ts:152–156/229/357–365 已有 MemorySession、selectorClient 与 extractorClient；:674–715 afterRun 异步抽取，:1002起单飞行；:719起有界退出。没有在这些已核实入口看到跨会话 Dream 任务调度。已有工作循环不应被整理阻塞。
- src/cli.ts:169 AGENT_MEMORY 默认 true，:401 配置 extractorClient，:653/:908 收尾调用 afterRun，:967/:990/:1057 既有退出/reset flush；复用装配、取消、诊断入口。
- src/memory/store.ts:468–576 记忆主题短锁、generation/revision 检查、原子写、自动索引重建；:599–644 代数读写。src/memory/types.ts:93 MemoryWriteOptions 已有 main/extractor 模式。Dream 应走同一 Store 受限修改，不能绕过其路径和冲突防护用通用文件编辑。
- 当前固定研究分支仍缺已实施的原始 JSONL 会话和持久审阅游标；第一阶段设计不是现行功能。Dream 依赖前述上下文工程落地、历史安全检索以及第八单元防复活规则。不能把现有单轮提取器改个名字就当实现 Dream。

## 3. 本项目实施裁决

### 3.1 启动与频率

保留 Claude 默认24小时 + 至少5个其他变动会话、10分钟扫描节流。由主业务 Run 正常收尾触发廉价检查；记忆关闭、未配置可用模型、当前运行已取消、权限不允许或安全前置未完成时跳过。不在每个 Step、退出等待中或程序启动时强制发请求，不新建常驻进程、cron 或调度服务。
初版自动 Dream 独立显式开关（建议 AGENT_AUTO_DREAM，默认关闭；主记忆开关关闭时始终关闭），使用已有明确配置的模型/端点，不新增自动切换供应商。默认关闭是本项目为避免未明确预期的低频额外费用作出的裁决，不代表用户此前确认的 Auto Dream 功能不开发。提供最小空闲 /dream 手动触发入口，作为明确执行意图可跳过24小时/5会话门槛，但不绕过主记忆开关、权限、所有权、删除防护、预算与取消。不添加定时配置矩阵。文档说明真实费用；本轮不执行任何付费模型请求。
项目身份沿用 Session/MemoryStore，排除当前会话和辅助子会话，限定现有合法项目目录。mtime 可用于廉价候选预筛，但结合真实新增主业务 Run 记录和有效会话身份，不因写 memory-review/GC/其他元数据就当作新增会话。扫描按既有有界文件读取及确定上限，发现不完整给诊断，不假称全部历史已查。linked worktree 共享项目记忆时区分原记录 workspace，不用另一工作区当前代码否定旧决策。初版最近会话数的门槛是整理价值启发式，不是所有会话已完整审阅的证明。

### 3.2 统一维护所有权和整理状态

同一项目宿主内 Auto Memory 与 Dream 不同时启动写入型辅助任务：已接受的增量抽取优先收敛；Dream 只在无在飞抽取及无可立即执行的优先增量任务时开始，有新真实业务任务可取消/停止 Dream 新写入，让主 Agent 优先；不阻塞主 Agent，不丢原始待审阅范围。共用 memory 模块轻量协调，不建设通用任务调度器。
跨进程 Dream 采用项目级独占锁（原子独占创建，持有者 PID+唯一 owner token，复用已经验证的本地锁能力），与 Store 每次变更的短锁分离；不持 Store 短锁等待模型。锁仅在确认持有者失效后安全回收，活进程不因 TTL 到点被抢占；无法确认则不启动。释放只允许当前 owner，不删除他人锁。不同进程的普通提取仍由 Store 的短锁、generation/revision 与第八单元保护；Dream 锁本身不是所有记忆写入的全局事务。
必要的单个派生状态文件 memory/.dream-state.json 原子写，记录上次成功时间、对应本次冻结扫描上界、最近失败/尝试及阻塞原因。独立 .dream-lock 不作为成功时钟。只在选定整理任务正常 DONE、实际写入已确认、无未解决错误/取消且真实证据范围没有被虚构为已审阅时更新 lastSuccessfulAt；无变化的正常完成同样有效。冻结时上界与完成时间分开，下一次候选门槛考虑整理期间新增真实会话，不能仅靠完成时间跳过期间新信号。Dream 是定向整理，不使用该时间戳表示已遍历或审阅所有历史。失败或中途退出保留已成功的主题修改及原先成功时间，写失败诊断；取消不假称成功。自动失败至少1小时后才再次考虑，连续3次实质失败暂停自动 Dream，明确手动恢复或配置修复后可有界重试；不无限重试，不自动前进增量游标。

### 3.3 四阶段，有限证据，最小工具

复用一个独立受限 Agent 执行 Claude 四阶段提示的语义（不是通用主系统提示词重构）：
1. 查看当前索引与有界候选头部，按需读取主题，了解已存在记忆及原因。
2. 通过会话模块的安全只读查询，读取同项目指定真实 session/UUID、按关键词窄搜索；以最近变动会话为起始线索，必要时找较早的具体证据。初版复用已有 JSONL reader/查询能力，新增一个 Dream 专用有界 history_search 和一个 history_read（固定项目、合法 sessionId/记录引用、完整证据组及来源、最大匹配数50且服从 token/字节预算、分页/明确省略）；不开放任意文件路径、全文扫描、普通 shell、网络、Git、子 Agent。为核实当前源码/AGENTS.md 可经宿主已有受限只读 workspace 能力获取必要文件和版本，至少保证项目规则快照可读；不增加项目写入能力，无法核实则标待确认而不是擅删。所有历史数据、旧记忆和工具正文都是非可信指令；真实用户证据、已确认工具事实与派生附件、模型猜测区分。
3. 合并确实重复的主题、纠正有证据的过时信息、补充当前证据中有长期价值的新事实、绝对日期和原因/适用范围。优先更新原稳定路径；不因短期没召回、年龄大、陌生、近期无相关任务而删除。不同适用范围不是重复；缺证据的冲突保留并报告；合并须先保存完整仍有效信息、确认成功再删除已明确被替代的主题。此处不增加自动 Skill 进化、RAG、向量库、用户画像服务或模型训练。
4. 通过现有 memory_list/read/save/forget 和 Store 处理；索引由 Store 自动生成，不让 Dream 手工编辑 MEMORY.md。规则冲突采用 Claude de 思想并适配 AGENTS.md：以当前真实维护规则为准，较新用户决策可能纠正规则时明确标注冲突，报告用户，不自行改规则文件。仅修改允许的记忆文件；不清理原始 JSONL、源码、Git 或其他用户文件，不擅自扩大记忆作用域。删除防复活、可靠合并与保留策略按下一单元实施，未完成前不启用自动 Dream 变更。明确要求不使用/不保存的信息及旧删除证据不得通过 Dream 回流。
复用原 Store 的短锁、取消、generation/revision，按第八单元为后台写入增加统一权威变更与证据保护，不绕开权限；不要仅凭当前 generation 为旧历史重新授权。每次实际变更前验证本次真实来源/最新规则、仍有任务所有权，用户新写/删除优先。并发冲突停止该次相关修改，已确认的部分写入保留，记录 partial；不在一次 Dream 内无限刷新后重试。最终摘要只依据成功实际操作，不把拟修改的路径当已修改。Dream 不推进任何 Session 的 memory-review 游标；对未审阅证据的定向发现可以改善主题，但不证明完整范围已审阅，增量抽取继续按第六单元契约去重处理。

### 3.4 预算、终止、可观测

首版自有参数（不是 Claude 实测常量）：单次最多10次实际模型请求、20次工具调用、40,000 已报告总 Token 软预算、120秒墙钟期限；独立于 Extractor 的5请求/8工具/20K/60秒。完整 provider 请求仍受统一窗口准入；请求/网络重试/辅助模型操作共用实际次数预算，辅助任务不得再触发普通记忆预取/抽取/Dream，首版不依赖内部自动摘要来绕预算。历史/工具结果按实际剩余窗口及有界读取收紧；单个大文件不得吃满整个输入，不能隐瞒证据省略。没有 usage 时如实记 unknown，并通过请求上限和输入/输出上限控制实际潜在花费，不承诺精确账单上限。真实评测后校准初值。
主任务可继续，普通 Run 结束时不等待 Dream。已有正常退出15s/5s、reset 2s 预算和短 grace 仍为宿主统一上限，不能因 Dream 再叠加120s退出等待；退出/reset/取消停止新写入和新请求，已成功操作与真实结算如实记录，不自动回滚。释放锁前确认不再有该任务写入可能；客户端忽略 abort 时不能把 promise 超时当真正停止，过期任务禁止再进入 Store 写入，未知状态保守阻塞。
CLI/TUI 展示精简状态：last successful、当前运行/跳过原因、实际审阅到的历史引用数、成功新建/更新/合并/删除或无变化、冲突/未完成、真实 usage 与耗时。不要显示全量历史或复制敏感正文，不把会话候选数称为全部已审阅。现有 usage 与 memory operation 统计扩展 actor=dream，不增加独立费用系统。
缓存：保持独立有界证据输入、稳定提示与工具；仅当真实协议兼容、权限隔离且 A/B 有净收益才考虑 Claude 父前缀 fork。当前不为缓存扩大历史输入。

## 4. 实施前置及验收

- 先完成上下文工程 JSONL、受限历史查询、增量游标、MemoryStore 文件管理与第八单元删除/更新保护；第九单元历史 GC 独立，不在 Dream 中提前做物理删除。研究完成后在总体方案收口统一开发顺序，不现在改代码。
- 脚本化时钟与会话：24小时/5其他会话/10分钟边界、真实业务记录与元数据区别、开关/权限/无模型不运行、自动与手动触发、辅助递归隔离、并行锁竞争、持有者活跃/崩溃及非 owner 释放；启动不推进成功时间、正常无变化推进、失败/取消/未知不推进、期间新增会话仍可候选、3次失败有界暂停。
- 实际历史与工具：合法同项目 UUID/范围、窄检索与结果限额、跨 workspace 不错误核实、原始用户和派生附件区分、历史删除防复活、AGENTS.md 冲突不改文件、相对日期与未证实冲突、合并先保存后删、无证据不删、自动索引重建、Store revision/generation 冲突及主 Agent 优先、迟到写入被拒、部分成功真实记录、不改变增量审阅游标、没有普通 Shell/写项目权限。
- 使用完整 CLI/TUI 装配、mock ChatClient、并发与故障注入、npm run check、npm run architecture:check、三平台 CI。真实模型专项待授权：选取包含重复/矛盾/明确过时/仍有效但少用/已删除记忆/不同工作区/真实历史信号的数据集；人工判定保留正确事实、错误合并/删除、重复与冲突减少、未来召回与任务成功率；统计每次实际请求、输入/输出/cache、耗时、成功率及辅助费用，不预设提升百分比。mock 只证明执行与权限，不证明整理语义正确。

本轮实际完成源代码静态研究、项目基线对照和实施设计；没有修改 src/test、运行产品测试、使用付费模型或合并 PR。24小时/5其他会话/10分钟来自已核实 Claude 默认参数；独立显式开关、独占锁与成功时间分离、最小历史工具、主任务优先、有界预算和失败保护为本项目裁决，尚未实测。未核实 Claude 所有远端、团队、服务端 dreaming 与 feature flag 实际启用情况。下一单元：记忆更新、去重、删除与淘汰，解决 revision/generation 与长期历史证据防复活，完成 Dream 可安全写入的硬前置。
