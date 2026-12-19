# 专题三 · 上下文工程第五单元：Auto Compact 自动压缩

- 日期：2026-12-02
- 状态：源码研究及实施裁决，尚未实现/验收。
- Agent-Kernel 固定基线：47ccf944ec339732e5d014fd0530670252ca8ca8，PR #75 open、mergeable=false。
- 上位设计：[JSONL 会话](topic-03-session-jsonl-spec.md)、[上下文组装](topic-03-context-assembly-spec.md)、[窗口预算](topic-03-context-budget-spec.md)、[微压缩](topic-03-microcompact-spec.md)。保留 JSONL + Markdown，不重开存储选型；GenericAgent、主系统提示词专项及多客户端共享会话冻结。
- 证据：本轮重新从资料库实际归档 01-cli-source-only.zip 读取 01-cli-engine/cli-2.1.304/modules/chunk-4b60tdnk.js 与 chunk-smbjjyps.js。行号是发布版混淆 JS 的物理行号；未运行 Claude，不将可选 feature flag 当作普遍默认路径。

## 1. Claude 的真实主链路

| 位置 | 源码机制 |
| --- | --- |
| chunk-smbjjyps.js:50 | 每个模型 Step 的准备过程中调用 I.autocompact，处理 compacted/failed/not_needed/rapid_refill_breaker_tripped 等结果；成功时重新组装有效消息 q=Bn(jU(S),fe)，更新上下文状态并向上游 yield 压缩记录及相关附件 |
| chunk-4b60tdnk.js:2664 Blr | 过滤不适用 querySource、禁用/特定路径条件，按真实用量锚点、Snip 与服务端清理修正判断 compact/blocked |
| 同文件 :2664 rkr | 检查已预计算结果、模型选择、DISABLE_COMPACT、连续失败与 rapid refill 熔断等；满足条件走 tkr，部分条件转 pUn reactive 路径 |
| :2663–2664 tkr | 全量压缩：统计压缩前用量，PreCompact Hook，生成摘要请求，cun，处理无正文/API 错误，快照并清空 readFileState，重置 memorySelector，调用 Uve 恢复附件，创建 compact_boundary 与摘要，PostCompact Hook，返回结果 |
| :2661 jU | 按 boundaryMarker、summaryMessages、replacement、messagesToKeep、attachments、hookResults 顺序组装 |
| :4041 n2 | compact_boundary 含 UUID、logicalParentUuid、trigger、preTokens、userContext、messagesSummarized |
| :966 eVe/Lf | 遇 compact boundary 不再沿用之前的真实用量锚点 |

tkr 返回 messagesToKeep:[]；常规全量路径总结整个有效会话，再恢复必要信息，而不是固定保留最近 N 个 Step。oEs (:2664) 另有方向性部分压缩，preservedSegment/preservedMessages 由 fXe (:2661) 维护；pUn (:2597) 等也有条件性 reactive/预计算路径。这些不等价于 tkr，也不能声称 Claude 永远全量压缩。
tkr 的 PreCompact 通过 kPe/lun 可补充 customInstructions 或阻止压缩，PostCompact VIt 可产生通知；既有 hook 机制不是对工具执行权限的额外授权。本项目暂不扩展完整压缩 Hook 插件体系，保留内部可观测生命周期，之后如有实际扩展需求复用现有 Hook 思想。

## 2. 摘要请求及失败处理

### 2.1 提示词与交接语义

chunk-4b60tdnk.js:2359–2375 vve() 给出九节结构：Primary Request and Intent、Key Technical Concepts、Files and Code Sections、Errors and fixes、Problem Solving、All user messages、Pending Tasks、Current Work、Optional Next Step。保留真实用户要求、安全相关约束、准确技术细节及最近工作方向。若选 keepEarlierAsks，前次摘要中的用户要求保留并增补新内容；不能把历史工具数据或助手模拟文字当作新的用户授权。
:2437–2451 $ir() 另一个变体强调下一窗口会恢复 system/项目规则/记忆、最近文件、计划、技能、后台状态与 transcript 路径（按条件），摘要主要承担不可从外部恢复的理解和下一步。:2459 pln 有 control/no_scratchpad/capped 等提示词变体；:2597 xve 选择变体；:2582 Tve 组装提示。
:2588 XJ/jir 清理 analysis 包装、提取 summary 表示、添加原会话路径及继续工作指引，保留外部 Artifact 来源提示和已使用工具信息。
裁决：我们已有的九节交接提示词实际来源一致，继续使用，不重开 ADR-0032 主提示词专题，不增加新摘要格式变体。保留上一份摘要合并、准确用户要求、已执行/未验证、错误/修复、路径与下一步。摘要是宿主生成的派生数据，不伪装成用户原话或 system 规则。

### 2.2 缓存复用与无副作用摘要

:2664 cun() 在 tengu_compact_cache_prefix（代码默认 true）且非 stripNonEssential 路径先尝试 aA fork，maxTurns:1，skipCacheWrite:true，skipTranscript:true，aXe() 对工具使用返回 deny。成功获取摘要后使用；无文本/异常走专用摘要请求（有独立 system prompt 和禁用 prompt caching 选项），相关模型策略、工具定义及 fallback 条件复杂，不能说所有路径 API 一定 tools=[]。
Fve (:2661) 在专用请求中把部分 image/document 替换为文字标记；按 stripNonEssential 条件还有其他裁剪。该路径是减少摘要输入体积，不删除原始会话。
裁决：沿用现有受限独立摘要请求，不让摘要运行真实工具、产生副作用或修改主 transcript；真实 usage 独立记账。只有 provider 能可靠复用前缀且不放开执行权限时才采用同前缀摘要优化（Prompt Cache 专章）；不复制内部模型切换级联、beta、advisor 或预计算调度。

### 2.3 超限重试

:2663 tkr 发现摘要返回 NU（prompt-too-long 文本标记）后 Gt++，在 eZ=3 和 compactionApiAttemptsLeft 条件下通过 aun/Dve 缩减摘要输入；:2661 Dve 通过 ZK 按消息组移除旧组，有已知超出量时按估算移除、否则约 20% 组，至少保留一组；必要时加较早历史被截断的标记。
:2663 tkr 检查无摘要文本、API error 等，不等价于九节格式、净缩小或语义保真检查；:2663–2664 分别记录 postCompactTokenCount、truePostCompactTokenCount、compactionUsage 等不同口径，willRetriggerNextTurn 用于观测，不应据此声称它拒绝所有不够小的候选。
裁决：保留我们已有的有限纠正重试和候选结构检查。正常摘要输入优先完整，不在每次压缩前固定截断。明确输入超限时才按完整消息组缩小辅助请求，已知差额优先；最多 3 次缩小重试作为上限，和纠正输出过长/截断的一次重试共享本次压缩请求总上限（初始请求+最多3个重试，不再叠加各自次数）。缩减不准删除当前真实任务、上一摘要的必要约束或未消费结果；被省略部分必须明确标记并给原文定位，不能宣称总结过模型没看到的内容。无法形成安全且有效的输入则失败，不引入递归压缩器。取消立即停止，辅助请求不递归 Auto Compact；两个熔断专项继续收口。

## 3. Agent-Kernel 的真实基础与问题

- src/core/session-context.ts:583–624 先测有效请求，按需 pruneToolResults、compactHistory，再应急裁剪。保留微压缩优先、未消费结果保护及有界超限恢复。
- :761–855 compactHistory 按 removable units 选择旧历史、保留近期 Step，先 archive、生成候选、校验后替换数组；取消/失败回滚刚创建归档。保留可靠性，使用已定 JSONL 原始日志代替重复复制旧历史。
- :856–984 prepareSummaryRequest/summarizeRemoved/requestSummary：窗口拟合、摘要结构验证、独立辅助请求统计、超长/输出截断的单次纠正重试，空或缺节等不提交。已有有效可靠性机制，继续复用并统一总请求预算。
- src/core/context-compact.ts:321–409 九节摘要及 previousSummary 合并，用户角色与真实授权区分，禁止工具执行。
- :61/416–442/467–500 目前 SUMMARY_INPUT_MAX_CHARS=60000，formatSummaryHistory 对 user 3000、tool 1500、assistant 2000、工具参数400字符进行逐条头尾裁剪，再对整段头尾裁剪。即便已知模型窗口有余量也受 60000 固定上限限制。比如历史中一个长于3000字符的旧用户要求，其位于中间的约束可能不进入摘要请求；这是从代码确认的可构造信息丢失风险，非实测失败率。
- :506–550 validateSummary 检查九节完整及上下长度，不能证明事实完整。
- src/core/session-context.ts:1039–1060 verifyCandidate 检查 system、配对、最新消息、当前用户任务及缩小；当前检查基础 transcript 字符体积，并不涵盖完整恢复后请求的 Token 预算。新附件和实际请求视图必须一起校验。

## 4. 正式实施设计

### 4.1 单一压缩流程

Context Engine 保留一个 compact 操作，trigger=auto/manual/reactive，输入为当前稳定有效视图、边界与 sourceLeafUuid、本次模型预算、保护消息和取消信号。三个触发入口复用准备、摘要、验证、恢复和提交；手动/紧急的专属范围与失败策略在下一两单元细化。
Auto：当前实际请求达到 compactAt，先执行已有 Microcompact 取得实际收益；仍达到压缩线才运行摘要。达到硬上限时优先修正可减少项；仅固定规则/工具前缀已耗尽窗口时直接报告不可通过历史压缩解决，不反复请求摘要。无窗口时保留原有字符预算兼容语义，累计 Run 预算仍独立。
采用 Claude 全量压缩思路：总结当前有效历史（包括最新一份旧摘要），默认不机械保留 N 个旧 Step；保留当前用户真实任务与未消费的完整 assistant/tool 批次、其他仍必须原样出现的消息。选取保留范围时工具配对不可跨边界断开；按已定 preservedUuids 记录有序原始消息，并对保留内容与摘要的覆盖范围明确区分。可将当前任务作为摘要背景但不以摘要替代真实任务。常规任务一次摘要解决；不先设计多层摘要或并行摘要。

### 4.2 摘要输入与输出

基于当前模型有效窗口与辅助请求的实际 maxOutputTokens 计算输入预算，正常允许完整有效历史和上一摘要进入；仅去掉明显不必要、可重新获取的重复大工具输出/附件（使用已定微压缩及稳定原文引用），不按角色固定3000/1500/2000/400字符削弱输入，不以60000字符作为已知大窗口的固定限制。未知窗口保留合理兼容上限。独立摘要请求序列化后重新测量，保留真实角色、调用与结果关系；传输表示适配现有 provider，不把待总结数据升级为可信指令。预算不足时按2.3 有界缩小，记录未覆盖范围。
输出：现有九节格式与长度校验保留；用实际 Token 预算决定输出上限，兼容必要结构最低长度，不直接把 Claude 提示变体的2000 words复制为所有模型硬上限。不允许空摘要、API error、截断、结构不合格、没有实际缩小的候选提交。完整摘要不追加成越来越长的旧摘要链；每次合并成一份新摘要。

### 4.3 恢复、提交及继续

1. 快照旧视图/边界/源消息末端及需要恢复的真实状态，确认原始 JSONL 可读。
2. 生成摘要候选，不提前替换旧视图、不提前清空唯一运行状态。
3. 生成必要恢复附件（文件、已用技能、当前计划与真实任务、子 Agent/后台任务状态等）；具体选择及预算由第八单元定义。仅恢复真正需要的内容，不复制全部历史。
4. 组装新候选：现行规则+最新摘要+保留原文+必要附件+工具定义；重新测量完整实际 provider 请求、检查配对和当前任务、取消、边界/末端一致性、净减少与足够运行空间。正常 Auto 候选应降到 compactAt 以下并留下运行空间；不得只满足摘要字符变短却仍然超限。无法满足则失败或按后续紧急策略处理，不称压缩成功。
5. 按 Session Spec 追加一个完整 compact_boundary 逻辑记录，包含摘要、trigger、pre/post 估算、sourceLeafUuid、logicalParentUuid、previousBoundaryUuid、有序 preservedUuids、真实摘要覆盖范围以及必要附件稳定引用/快照。确认写入成功后切换内存视图、更新有效附件/已读状态、重置真实用量锚点。崩溃恢复以最后完整有效边界为准；失败、取消、过期候选不改变旧有效边界。记录已持久化的边界不是原始用户消息。GC 不在 Auto Compact 内删除历史。
6. 返回同一个 Agent Loop 当前 Step，重新组装并发送正常业务请求，不创建新任务或重放已经执行的工具。生命周期事件/费用纳入现有统计，不增加调度器。

## 5. 验收与后续

测试：未达线无摘要请求；微压缩足够不摘要；固定前缀过大明确失败；九节与上一摘要合并；长中文用户约束/工具参数/中段事实不因固定字符阈值被静默裁掉；大窗口完整输入、小窗口按组拟合；明确超限/输出截断共享有界重试；取消/写失败/源视图变化不提交；保护当前任务及未消费完整批次；附件恢复后仍超限不得宣称成功；原始 JSONL 不变、多次压缩恢复最新边界、usage 独立记账且未知不补零。用现有 harness、npm run check、npm run architecture:check 与三平台 CI；真实完整 CLI 长任务测试在上下文工程收口后进行，不能用格式合格率替代实际任务成功率。
本次直接核对指定发布模块和现有固定基线，未修改 src/test、未运行产品/付费模型测试、未合并 PR。全量为主但保护任务及未消费批次、共享四次请求上限、完整候选再测量、单条 JSONL 提交，是本项目的实施裁决；不是 Claude 各 feature flag 的默认参数。下一单元 Manual Compact：研究 /compact、用户自定义压缩要求及部分压缩的实际入口。
