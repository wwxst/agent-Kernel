# 专题三 · 第十二单元：Claude 风格上下文工程总体实施 Spec

- 日期：2026-12-02
- 状态：第一阶段研究与总体实施设计收口；尚未实施、测试或通过验收。
- 研究分支基线：1086256dbdf0248145ec401c5ab3ae76b76eb010。
- 实施对照 main：268fa64d104911df1fcf58c0e18c316b1c5c25a3；共同祖先 9cdb3c176cb6a0c069d447f5d322ce76868b0d50。GitHub compare 确认研究分支独有41个提交、main 独有14个提交，PR #75 open、mergeable=false。
- 上位目标：[专题三目标](topic-03-context-memory-skill-evolution-goals.md)。本文件是第一阶段唯一总体实施入口；十一份专章保留为详细设计和源码依据。有明确冲突时以本文最新裁决为准，不重开已决定选型。
- 本轮重新读取仓库十一份专章的目录、裁决及相关详细章节，读取 AGENTS.md、CODING_STANDARDS.md、main ADR-0034 与 ToolExecutor/Agent 实际源码并比较分支。Claude CLI 2.1.304 的源码研究依据见各专章；本轮不宣称重新逐个核验所有 Claude 发布模块或服务端实现。

## 1. 范围与详细依据

| 单元 | 正式详细设计 | 统一实施归属 |
| --- | --- | --- |
| 01 | [JSONL 会话](topic-03-session-jsonl-spec.md) | Session、Transcript |
| 02 | [动态组装](topic-03-context-assembly-spec.md) | SessionContext/Context Assembly |
| 03 | [窗口预算](topic-03-context-budget-spec.md) | Context Engine、protocol/model |
| 04 | [Microcompact](topic-03-microcompact-spec.md) | 现有 Snip 重构为微压缩 |
| 05 | [Auto Compact](topic-03-autocompact-spec.md) | 统一 Compaction |
| 06 | [Manual Compact](topic-03-manualcompact-spec.md) | 同一 Compaction + TUI |
| 07 | [Reactive Compact](topic-03-reactivecompact-spec.md) | 同一 Compaction + requestStep |
| 08 | [压缩后恢复](topic-03-postcompact-recovery-spec.md) | 同一附件收集与恢复 |
| 09 | [双重熔断](topic-03-compaction-breakers-spec.md) | Run 内压缩控制状态 |
| 10 | [附件生命周期](topic-03-attachment-lifecycle-spec.md) | 同一 Context Assembly |
| 11 | [Prompt Cache](topic-03-prompt-cache-spec.md) | 稳定请求前缀、model 适配 |

保留 Agent Loop、Tool Registry、ToolExecutor、Hook、现有模型协议、Skills、AGENTS.md、Todo、后台 Shell、同步子 Agent 和 Auto Memory 现有功能。允许重构内部接口，不以重写全项目为目标。JSONL+Markdown 已确认，废弃 SQLite 方案。当前只做自己的 Agent，不做多客户端共享 Session、远程持久层、通用调度平台、插件总线、GenericAgent 技能进化、Morphling、Goal Mode。系统主提示词文本和语义冻结；摘要提示词继续用现有九节设计。

## 2. 模块责任（不建设十二个系统）

- protocol：已有 Message、ToolExecutionResult、TokenUsage、错误类型及请求编码；模型窗口事实/结构化超限错误按必要补充，不承载运行状态。
- session：新增最小本地路径、JSONL Transcript reader/writer、会话生命周期及恢复。推荐 session/paths.ts、transcript.ts、session.ts，按实际职责适当合并。Session 只依赖 protocol/Node，不能 import core/model/tools/ui/memory。项目路径身份复用已存在的规则，将真正共享的路径计算放在共同可依赖处，避免 session→memory 或重复实现。
- core/agent.ts：保留业务 Run/Step、实际请求、统一预算及费用、取消与工具协调；不持有第二份权威历史。ToolExecutor 继续独占批次执行协调。
- core/session-context.ts：保留此类/入口，重构其内部为有效 Context View、Context Assembly、预算、Compaction 协调与回执；不再把原始历史、system、摘要、瞬态记忆混为一个可变数组。core/context-compact.ts 复用纯算法；确有独立职责才拆少量文件，不预设 ContextEngine 服务、类继承、ProviderFactory 或附件注册中心。
- tools：Workspace、TodoManager、subagent 等仍是实际运行状态的提供方；暴露必要只读快照与读取能力，不反向 import Context Engine。core 不 import tools 或 memory。
- model：现有请求适配器与 usage 解析；当前 OpenAI-compatible 保持协议兼容，稳定前缀优先，不提前加入 Anthropic 专用字段或新供应商适配器。
- cli：唯一装配入口；接入 Session、上下文提供方与现有 CLI/TUI，保留主/子 Agent 隔离。ui 只消费已有状态与操作接口，不直接实现压缩或写日志。
- memory：继续使用现有项目级 Markdown 存储、必要选择/注入/抽取能力；第一阶段只调整实际附件有效性、回执与历史接入所需接口并保留现有行为回归，完整 Recall/Extractor/Auto Dream、删除与历史 GC 留第二阶段。不得因本次重构丢弃已保存记忆。
实施代码时同步更新 AGENTS.md、CODING_STANDARDS.md 相关依赖规定、architecture check 规则及测试清单；遵守 strict TS、零运行时第三方依赖、既有中文注释/英文运行时文案规范。设计文档不冒充现行代码地图。

## 3. 十一份设计的冲突收口（本节优先）

### 3.1 原始档案、有效视图和请求快照

唯一原始会话权威为 JSONL；业务消息与工具原始协议字段保留，派生摘要/附件/微压缩是独立记录。工具此前按 ADR-0034 封顶的预览必须指向已保存的完整原文（保留 ContextArchive、sha256 与现有可读路径），不称预览即完整原始结果。不要因新 Transcript 删除已经存在的归档或重复保存原文。
Context View 由最新有效边界、后续实际消息及 microcompact 记录重建；Request Snapshot 由 Context View、当前可信规则、工具、实际有效附件与 provider 编码生成。三者用途不同，但不构造三份持久化权威。Snapshot 是单次请求的短生命周期值；普通网络重试复用，窗口错误才允许重组。历史 UI/记忆抽取始终区分真实用户消息与派生内容。

### 3.2 多次部分压缩与摘要顺序

第01/05单元的单 summary + preservedUuids 足以表达全量压缩，但第06单元 from/up_to 可能保留上一份摘要，单 summaryPosition 无法表示所有组合；例如旧摘要 S0 + 原始 A/B/C，from B 得到 S0 + A + 新摘要 S1，后续 up_to 还要正确重建。
最终 compact_boundary 每条仍只保存本次新生成的一份摘要及覆盖范围，追加一份有序 viewRefs（原始消息 UUID、此前有效边界的摘要 UUID、本边界新摘要 UUID）；保留的稳定附件引用可另随同记录，重新验证当前来源。摘要身份直接用所属 boundary UUID（与原始消息引用类型区分），不得制造任意分叉图。前序简单设计中的 preservedUuids/summaryPosition 由该有序引用表达或派生，不维护两个独立权威列表。新摘要覆盖的旧摘要不再进入有效视图；保留段中的旧摘要按原顺序保留；full/auto 默认合并所有可替换旧摘要为一份新摘要，保护当前真实任务与必要完整工具组。
边界验证所有引用均来自已有合法有效视图或本次新摘要、不得重复、不能形成前向引用或循环；校验组边界及实际消息配对；之后的新业务记录按宿主逻辑消息顺序接续。原始记录的 parentUuid 不改写，logicalParentUuid/sourceLeafUuid/previousBoundaryUuid 负责审计与候选一致性，不靠时间戳猜关系。没有用户 fork/rewind 功能，不实现通用 DAG。物理 GC 在记忆工程完成覆盖与引用规则前不启用。

### 3.3 并发执行与持久化

以 main ADR-0034 为准：默认4的已验证安全池、独占屏障、按原始顺序提交、分层取消、整批预算和不完整结果补齐不变。日志中工具开始和真实结算的物理顺序可以不同于模型调用顺序；每项使用 assistantUuid + callIndex 与执行器 invocationId 关联（invocationId 不能单独充当跨进程持久身份）。真实 tool-result 记录含 outcome、executed、cleanup 信息及必要归档引用；从批次按 callIndex 生成协议结果，不按日志行或完成时间回灌。
当前 main src/core/tool-executor.ts:337–390 的 beforeCall 是故障隔离观察者，不能在它里面偷偷添加必须成功的异步持久化。实施时在真正进入 Registry 前增加最小必经写入确认（带取消检查）；已有副作用工具启动前确认关键 tool-started；实际结算后保存结果，按序收敛完成且记录确认后才继续请求。写入故障是核心失败而非 UI 观察者异常：停止新增调用，已启动的真实等待收敛，保留已知状态并明确未知，不能吞掉失败、不能自动重跑。不是跨外部副作用的 exactly-once。
另已直接复核 main src/core/tool-executor.ts:392–436：halted 仅在启动循环内看到取消才设置；所有调用启动后、最终等待中取消可走 complete（无 cleanupSeen 时）。src/core/agent.ts:695–702 依赖 batch.status 判断是否参与无进展统计。这是代码路径上的已知边界错误；本次不修改代码，整合第一步补回归并修正取消状态。cleanup-unverified 优先，不能把未确认清理误记为正常取消。取消后实际完成的单项结果仍要保存，不伪造所有结果未执行。

### 3.4 一套压缩、一个窗口预算、一个附件生命周期

- Microcompact 是现有 Snip 重构，非第四套摘要模型。Auto/Manual/Reactive 共用一个语义压缩流程，按 trigger 与 scope 差异选择输入、预算及回填目标。
- 第03单元预算是统一依据，已知窗口使用本次真实 maxOutputTokens 预留；旧固定字符比例与 60K 摘要输入上限不作为已知大窗口硬限制。未知窗口保留兼容字符路径，真实用量锚点与缓存子集口径按第03/11单元。
- 正常准入先做完整快照预算检查；可选附件不应独自逼迫合理基础历史产生无谓摘要。到压缩线先考虑可选减量及足量收益的 Microcompact，仍不足才语义压缩；明确服务端超限沿第07单元逐级恢复。所有候选以完整实际请求（含恢复附件）复核；每级够用即停。
- 第09单元双重 guard 只限制语义压缩：连续失败3、连续快速回填3（自成功语义压缩后继续轮次严格<3），Run 内共享 Auto/Reactive。一次逻辑压缩初始+最多3次辅助请求（包括缓存复用、纠正、辅助网络实际重试），单一额度，不叠加。取消/未尝试不计语义失败，成功提交才清失败。业务 Step 明确超限仅允许一次恢复重发。Manual 仅空闲执行，独立操作预算，不伪造业务 Run。
- 第08/10单元是同一附件收集机制的恢复与有效性规则。sourceKey/revision、当前视图实际保留、prepared/attempted/consumed 分开；来源变化立即失效，压缩重新识别实际缺失项。旧 surfaced 或历史出现不再作为永久排除条件。所有可选恢复共用窗口剩余额度（第08单元首版公式）；必要规则/任务/未消费组优先。Todo/后台状态只读，恢复不调用消耗 cursor 的 shell-output、不重跑子 Agent。
- Prompt Cache 不是另一个上下文预算；保持实际可缓存前缀，不能阻止真实规则或附件更新。第11单元：现有 OpenAI-compatible 不增加未支持字段，稳定前缀先实现。摘要同前缀复用为条件优化；未验证收益和语义兼容时独立无工具摘要为默认。原生供应商标记/TTL 在实际接入时做，不列为第一阶段缺失的必要功能。

### 3.5 提交与取消的清晰边界

压缩先在旧视图快照上生成候选、恢复必要附件、验证配对/净收益/窗口/边界/取消，后由同一 writer 追加完整记录并确认。未提交不切换视图；确认后即使取消也保留已提交边界，不发送后续模型请求。写入已发起而状态不明时，不宣称“未提交”：等待 writer 确认；若无法确认，停止该会话继续写入并以恢复扫描的真实有效记录为准。普通取消不删除原始记录，不回滚已执行外部副作用。尾部半行隔离、完整边界校验及旧边界回退遵循第01单元。正常退出先写终态再 drain/flush；不保证断电或外部副作用精确一次。

## 4. 统一业务链路

1. CLI 建新会话或 --resume 指定会话，读取可用历史及当前工作区规则；恢复最新真实状态，不重放未知工具。
2. Run 获取互斥、取消与预算，先保存真实用户输入，读取有效 Context View。
3. 每个 Step 冻结模型及工具集合，收集实际必要附件和已就绪预取，验证版本/去重，组装 Request Snapshot，进行窗口准入。需要压缩则执行上节统一流程，重新组装并核验。
4. 发送真实业务请求，区分 prepared/attempted/consumed 和实际 usage；普通可重试网络错误复用快照，明确窗口错误走一次 Reactive Compact。
5. 完整有效 assistant 响应落盘。若含工具调用，保留 Agent 整批准入、ToolExecutor 的执行/取消/收敛语义。持久化实际开始与完成，按原始调用顺序生成 tool 消息，未执行项明确补齐；结果全部收敛/确认后才允许下一 Step。
6. 按实际状态增加一次继续轮次，更新附件有效性与用量锚点；返回步骤3。若已完成、预算耗尽、取消、熔断或清理未确认，按真实终态记录结束。用户可在空闲时 /compact、选择部分历史、resume、reset；reset 新建会话，不删除原日志。
7. 继续保留已有记忆旁路回调；完整 Auto Memory 增量游标、Auto Dream 与 GC 在下一阶段实施。第一阶段不新增记忆进化流程。

## 5. 开发顺序（按依赖分六批，不按十二个研究专题拆十二套实现）

| 批次 | 实施内容 | 当批可验证成果 |
| --- | --- | --- |
| A | 对齐 main 与研究分支；保护现有记忆实现及 ADR-0034；修复已确认的批次取消边界；合并测试入口 | 既有业务与记忆回归、并发/取消/归档/Hook 测试正常 |
| B | Session JSONL、writer/reader、稳定 UUID、真实 Run/Tool 记录、resume/reset/退出、子 Agent 隔离 | 原始历史可恢复；乱序结算/中断状态准确；未知副作用不重跑 |
| C | Context View 与统一 Attachment、规则/技能快照、实际请求生命周期、Token 锚点/窗口预算、稳定前缀 | 可重建有效请求；真实附件去重、更新/删除、缓存统计、模型重试不污染历史 |
| D | Microcompact + 统一 Auto/Manual/Reactive、部分压缩引用、共享辅助请求预算、双重熔断 | 无额外摘要的清理、三种语义入口、失败不破坏原始记录、一次超限业务重发 |
| E | 压缩后主动恢复、Todo/文件/技能/后台/子任务快照、TUI 压缩命令与历史选取、现有 Memory 接入兼容 | 压缩后继续任务、恢复预算、真实状态不改变、重启一致 |
| F | 统一文档与验收、完整 CLI/TUI 路径回放、三平台 CI；获得授权后真实模型对照 | 可审计测试、实际效果和已知边界；根据真实证据处理问题，不继续堆功能 |

A 在实施开始时核对实际最新 main（以上是本轮固定证据）；采用可审阅的整合分支保留双方成果，不在本次设计提交中执行 rebase/merge，不擅自合并 main。每批代码修改遵守仓库规范，按实际需求确定最终文件切分。无需每批重复向用户申请已确认的普通内部重构方向；外部付费评测与 main 合并仍需明确授权。研究顺序不等于开发顺序：例如第10/11单元的基础契约在 C 落地，D/E 复用。

## 6. 独立验收矩阵

必须以可复现证据证明以下行为，而不只以测试数、格式合格或代码行数宣称完成。

| 验收面 | 必须通过的真实行为/断言 |
| --- | --- |
| 历史与恢复 | 新会话、多 Run、跨进程 resume、多次及两向部分压缩、尾行损坏、不可用边界回退、原文/归档可读、工作区/子 Agent 隔离 |
| 执行可靠性 | 并发乱序完成但原序回灌、开始/结果写故障、全启动后取消、清理未确认优先、未知副作用不重跑、整批准入与 Hook/输出限制不退化 |
| 组装与附件 | 来源版本变化、预算未纳入后仍可重新选择、准备后取消、HTTP拒绝/网络重试、迟到预取、真实用户与派生内容分离、删除不恢复旧版本 |
| Token 与缓存 | 中文/代码/工具 Schema、输入/输出预算、增量锚点、前缀变化重新估算、小窗口、未知 usage、缓存子集不扣窗口/重复计费、兼容 API 不发送未支持字段 |
| 微压缩 | 正常保护未消费/近期结果、净收益、原文引用、已读状态失效、重复恢复幂等、无额外模型请求 |
| 三种摘要压缩 | 不到线不自动压、manual 自定义与两向范围、完整组配对、九节摘要/旧摘要合并、真实任务与必要约束保护、完整候选预算、失败/取消/写入边界、真实服务端溢出一次业务重发 |
| 主动恢复与熔断 | 文件/技能有界恢复、真实 Todo、后台 cursor 不变、子 Agent 不重跑、共享预算、连续失败3与快速回填3、取消不误计、正常长任务不误拦 |
| 完整装配 | 真实 CLI/TUI、所有实际已有工具与记忆接入、退出 flush、/reset、/compact、--resume；不是仅测试简化 Agent 构造 |
| 回归与 CI | npm run check（包含类型检查和全部测试）、npm run architecture:check、Windows/macOS/Linux CI；npm run eval:check 自检，不花费模型；保留 main 与 memory 两边的实质测试 |

真实模型专项（待授权）：选择固定端点/模型/配置与可复现任务，覆盖长会话、多轮多次自动压缩、手动压缩、强制窗口不足、重新启动后继续任务。基线使用整合前功能可比版本，实验版本使用完整 CLI 装配，固定任务/模型/预算，记录真实成功率、关键约束保留、工具副作用、压缩次数、失败/熔断、额外请求、输入/输出/cache usage、时间与实际费用（可知时）。区别脚本化可控故障注入与真实模型效果；明确有效样本数、失败与未知值，不声称未触发的机制已验证。硬可靠性断言必须全过，真实效果与成本用数据裁决；不预设未经实测的固定提升百分比。对摘要缓存复用仅在具备协议兼容、可靠性不下降且真实净收益证据时启用。

## 7. 本阶段交付与状态

本文件、十一份专章和上位目标构成已收口的第一阶段设计。正式实施入口为本文；源码细节查对应专章，不反复复制研究内容。第二阶段继续按 Claude 完成四类记忆、MEMORY.md、Recall、Auto Memory 增量抽取、Auto Dream、可靠删除和历史保留/GC；GenericAgent 扩展仍冻结。第一阶段设计完成不等于功能完成，也不等于验收完成。
本轮实际已对照 main 与研究分支、完成总体设计及冲突裁决；未修改 src/test、未整合代码分支、未运行产品测试、未执行付费评测或合并 PR。发现的全启动后取消状态错误尚未修复；必须在 A 中验证并处理。新增的有序 viewRefs、真实工具结算写入边界、提交未知状态处理及六批实施顺序属于本项目自主设计，不是 Claude 原始数据格式。完整上下文工程以实际实现及独立验收为完成标准。
