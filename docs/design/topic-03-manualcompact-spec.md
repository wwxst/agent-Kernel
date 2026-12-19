# 专题三 · 上下文工程第六单元：Manual Compact 手动压缩

- 日期：2026-12-02
- 状态：源码研究与实施裁决，尚未实现或验收。
- 固定基线：b788f95eb7414246ef60023bc9320523ff5bfb0b，PR #75 open、mergeable=false。
- 上位设计：[JSONL 会话](topic-03-session-jsonl-spec.md)、[动态组装](topic-03-context-assembly-spec.md)、[窗口预算](topic-03-context-budget-spec.md)、[微压缩](topic-03-microcompact-spec.md)、[自动压缩](topic-03-autocompact-spec.md)。
- 直接源码证据：用户资料库 [claude]/01-cli-source-only.zip 的 CLI 2.1.304 发布模块。本轮静态读取 chunk-4b60tdnk.js、chunk-4tncaavq.js、chunk-dgqfhca9.js，以下为实际物理行号；未运行 Claude，不把所有可选路径视为默认行为。

## 1. Claude 的真实手动压缩入口

### 1.1 /compact 命令

chunk-4b60tdnk.js:269 Bxo：注册 local 类型 compact 命令，描述为总结当前对话以释放上下文；argumentHint 接收可选自定义摘要指令；supportsNonInteractive=true；DISABLE_COMPACT 控制是否启用。load 指向 chunk-4tncaavq.js。它是宿主命令，而非普通模型 tool，也不是把命令文本当成新的用户开发任务发送给模型。

chunk-4tncaavq.js:11：
- se(r,e) 调用 v(e,{customInstructions:r})；v（导出 compactManually）检查会话是否已被模型结束，Ls(a) 截取有效历史，空历史拒绝，trim 用户自定义指令，进入 O。
- O 将非 auto 触发映射为 manual，发出 compact_progress/sdk_status，P 中并行执行 PreCompact Hook 与 cache-safe 参数准备；Hook 可阻止或补充摘要要求，ect 合并要求。
- P 调 b 尝试复用预计算结果。存在用户自定义指令或 Hook 新指令时直接 miss；即使没有，也需验证已准备摘要覆盖当前消息及后续尾部，xho 可拒绝不再适配的结果。
- 未复用时实际调用 Eho，成功后 jU 组装有效视图并返回 compactionResult；如 session.compact hook 给出替换结果则走 Tho。cfo（chunk-4b60tdnk.js:966）为会话压缩 hook 包装入口，无 hook 时直接调用核心。这里的真实 /compact 命令不是简单直接调用前章的全量 tkr。
- Eho（chunk-4b60tdnk.js:2598）调用 Nve，再调用 Gvr 完成恢复附件、边界和后续处理；这与 reactive 路径复用基础压缩能力。Gvr 计算真实消息范围并保留 messagesToPreserve。详细 Nve 策略归下一单元。
- O 成功后 Mwe、WHt、Tx 处理压缩后状态与缓存失效；异常或取消走对应错误出口，finally 结束状态事件，PWe 记录 pre/post Token、耗时、成功/失败、预计算复用等。返回 displayText 供界面显示，并不额外执行普通任务。
- 独立宿主 compactConversation（chunk-dgqfhca9.js:58）检查外部/远程会话与活动 turn，使用 turn.guard.tryStart()，压缩结束前检查更新一轮是否已开始，再替换有效 transcript、更新界面和通知，finally 释放 guard。该宿主调用中 trigger 还可能是 auto/plugin，不混同普通 slash 命令的默认 manual。

结论：主动压缩与自动/紧急压缩共享核心能力，但有独立触发、用户要求、并发互斥及 UI 反馈。采用这一思路，而不是机械复制 Claude 各版本存在的多个内部压缩入口。

### 1.2 部分历史压缩

chunk-dgqfhca9.js:58 handleSummarize(h,A,D="from")：
- 使用 Ls(N.getSnapshot()) 获取有效历史，EBe 根据消息/UUID 找目标。选中消息不再位于有效上下文时返回提示，不按已变化的下标盲目压缩。
- 构建 toolUseContext 和 cache-safe 参数，调用 oEs(He,Ge,nt,st,{userFeedback:A,direction:D,...})，再由 Jks 组装。from 路径还可能把选中的用户消息恢复到输入草稿，并不是自动重跑原任务。
chunk-4b60tdnk.js:2664 oEs(e,n,r,s,h)：
- up_to：待摘要 e.slice(0,n)，保留 e.slice(n)，保留段中过滤 progress、已有 compact boundary/compact summary 等不适用消息。
- from：待摘要 e.slice(n)，保留 e.slice(0,n)，过滤 progress。该模式实际摘要模型输入可包含整个 e，以前缀提供理解背景，而不是声称它只收到后缀。
- 空待摘要范围报错；PreCompact Hook 与 userFeedback 合并；hln（:2579）按 up_to/from 选择专用摘要要求并禁止工具操作；cun 生成摘要，明确输入超限时有界缩小，拒绝无正文或 API 错误。
- Uve 恢复附件，n2 创建 manual 边界，fXe（:2661）记录 preservedSegment/preservedMessages。Jks（:2598）实际按方向组装：up_to 为 boundary + summary + kept；from 为 boundary + kept + summary；之后统一附上 attachments/hookResults。
- 调用会更新 readFileState、memorySelector、上下文状态和统计。这里研究的是压缩有效视图，原始历史的物理保留还受实际存储和 GC 配置影响；不要把部分压缩理解为撤销文件修改、回滚工作区或重放命令。

## 2. 与 Agent-Kernel 当前代码对比

- src/cli.ts:763–769 的 SessionCommand/parseSessionCommand 只处理 exit/help/reset/task；:946–990 的 TUI 循环在分发这些命令后调用 runTask(input)。因此现有 /compact 会落入普通任务路径，未有本地手动压缩命令。
- src/ui/tui.ts:109–110、1154–1155 的命令清单/help 无 /compact；:757–845 已有 transcript 查看、展开与选择相关操作，可作为部分压缩的最小 UI 基础。
- src/core/agent.ts:259–261 已有受限 summarize 回调（tools=[]）及 canSummarize；:490 起的 run 互斥保护业务任务；当前没有独立手动压缩入口。
- src/core/session-context.ts:761–855 的 compactHistory 是私有历史压缩实现；:344–346 beginRun 会重置单 Run 摘要失败计数。手动压缩不能通过伪造一个新 Run 或调用 beginRun 来重置既有业务统计、预算和记忆生命周期。
裁决：复用现有 Agent、SessionContext/Context Engine、摘要和计费；不新建第二套压缩器。新增宿主命令入口、有限的范围选取、空闲执行语义和手动统计。

## 3. 正式实施设计

### 3.1 用户入口

支持 TUI 的 /compact 与 /compact <自定义摘要要求>。命令匹配精确 /compact 或其后空白分隔的参数，不把 /compactFoo 误认成本地命令；trim 指令但保留正文内容。更新现有 help 和命令补全。该命令由 CLI 解析后调用 Agent 的 compact(...)，不进入 runTask，不触发记忆选择/抽取，不追加伪造 user task，不调用真实工具。
部分压缩支持从当前有效 transcript 中选择真实消息/完整轮次边界，提供“总结之前”“从此处总结”两个操作；沿用现有 transcript UI，内核以稳定 UUID 识别，不依赖可变下标，不另建消息编辑器、rewind/fork 或额外 slash 命令语法。不存在可用选择或范围为空时给出明确提示，不花模型请求。首版 UI 与内核接口一起验收，非交互恢复后的调用可由宿主接口复用，不新增非交互命令体系。

### 3.2 共用压缩引擎

内核暴露 compact({trigger:"manual",instructions?,scope?})；scope 默认 all，或 {direction:"up_to"|"from",anchorUuid}。用户入口与 UI 不接触摘要内部算法。Auto/Manual/Reactive 共用准备、摘要、候选校验、附件恢复、JSONL 边界提交与实际 Token 计量。手动不要求达到 compactAt，历史有足量内容即可压缩；不强行清理所有工具输出再摘要，除非输入确需缩小。空历史、无可压缩内容、无净收益直接返回 not_compacted/明确原因。保持前章统一的有界摘要请求总数，正常手动只调用一次模型生成摘要。
自定义要求仅用于本次摘要聚焦；可以保留用户指定的架构决策、文件、错误或下一步，不将命令文本永久注入 system 或长期记忆，不因此扩大工具权限。继续保留九节摘要和真实用户指令/当前任务、工具配对、未消费结果、reasoning_content 等保护契约。普通用户明确要求无需保留某项历史细节可影响摘要选择，但不静默删除原始会话记录，不将旧已执行操作说成未执行。

### 3.3 选取范围与 JSONL 边界

all：沿 Auto Compact 的全量为主思路，保留当前必要真实任务及仍需完整存在的原始消息。
up_to：总结目标锚点之前的有效历史，保留锚点及之后的完整消息；输出摘要在保留段之前。
from：总结目标锚点及之后的有效历史，保留前面的完整消息；输出摘要在保留段之后。允许以保留前缀作为摘要背景，但统计清楚哪些记录确实被总结/替换。
范围必须落在合法完整消息组边界，不拆开 assistant tool_calls 与 tool-result 配对。UI 只提供合法锚点，内核再验证；非法/过期锚点拒绝或明确提示选择合法位置，不静默挪动用户指定范围。前次摘要若已在保留段，保持其有效范围；若在被总结段，合并为新摘要；不重复引入已摘要的历史。禁止把上一份已被替换的摘要自动重新加载。
补充第一单元 JSONL compact_boundary 记录：在已有 trigger、logicalParentUuid、sourceLeafUuid、previousBoundaryUuid、summary、preservedUuids、messagesSummarized 基础上增加可选 userContext 与 scope/direction/anchorUuid、summaryPosition（before/after；旧记录默认 before），以及明确覆盖范围。通常只需要有序保留 UUID 与摘要插入位置，不增加一张表或任意消息图。恢复按边界记录确定摘要位置，保留真实消息顺序，稳定 sourceLeaf 和下一条消息链关系。部分压缩不改写原始 JSONL，也不物理删除被总结消息；GC 仍与记忆工程协调。

### 3.4 生命周期、取消、费用

手动在业务 Run 之间执行，和现有 Agent 任务共用一个执行互斥；活动任务中拒绝并提示任务结束后再执行，不另建队列，不后台预计算，不与 Auto Compact 同时修改同一会话。压缩使用独立本次操作的取消信号，Ctrl+C 取消压缩后回到可用会话；按 TUI 现有退出语义整会话取消时正常收尾。摘要前冻结有效视图和源边界；提交前验证来源一致，恢复必要附件后再计量完整请求，确认净收益与可用运行空间，确认写入完整边界后更新内存视图。已成功提交的边界不能被迟到的取消回滚成旧视图。失败/提交前取消保持原有效边界，不重跑已执行工具。
手动是显式维护操作，不受上一轮已结束 Run 的累计预算耗尽状态阻塞；使用现有配置的预算口径及独立本次辅助请求上限，计入 Session 累计 usage/summaryRequests/manualCompactions，不增加业务 runs、steps、toolCalls，不清零业务账单或永久解除自动熔断。自动连续失败/快速重新填满的计数恢复规则在第九单元确定；不得因自动熔断拒绝所有用户显式手动尝试，也不能用手动方式无限绕过本次辅助预算。
返回统一的 compact result（compacted/not_compacted/cancelled/failed、原因、pre/post 估算、真实摘要 usage 或 unknown、boundaryId）；UI 显示压缩状态、实际节省估算和失败原因，历史仍可查。压缩生命周期的内部事件复用现有观察者，不先实现通用 PreCompact/PostCompact 插件平台。预计算复用、外部插件替换、后台空闲压缩均有源码参考但本期不实现。

## 4. 验收与后续

用现有 harness 与 TUI/CLI 测试：精确命令识别、自定义要求进入摘要请求、低于 auto 线也可手动、空/极短历史无额外模型请求、选中消息失效、两种范围/摘要位置及恢复、当前任务和完整工具组保护、历史不被改写、无业务 Run/记忆抽取副作用、真实 usage 独立累计、上一轮预算耗尽后合法手动操作、任务活动时互斥、取消和写失败不提交、重复恢复、摘要及附件重组后实际净减少。执行 npm run check、npm run architecture:check 和三平台 CI；真实 CLI 评测在整个上下文工程收口后进行。
本次直接读取 Claude 发布模块和固定 Agent-Kernel 基线，仅完成设计，未修改 src/test、未运行产品或模型测试、未合并 PR。部分压缩接口、summaryPosition、独立维护计费和本地 UI 是本项目裁决；并非 Claude 原始 API。下一单元 Reactive Compact：研究服务端明确输入超限后的请求恢复、Nve/Eho 分组压缩及最后兜底策略。
