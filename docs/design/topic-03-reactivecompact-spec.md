# 专题三 · 上下文工程第七单元：Reactive Compact 紧急压缩

- 日期：2026-12-02
- 状态：源码研究及实施裁决，未实现/验收。
- 固定基线：e57d8bbbcc041f122d937fc496cd789e41d324ef，PR #75 open、mergeable=false。
- 上位设计：[会话 JSONL](topic-03-session-jsonl-spec.md)、[动态组装](topic-03-context-assembly-spec.md)、[窗口预算](topic-03-context-budget-spec.md)、[微压缩](topic-03-microcompact-spec.md)、[自动压缩](topic-03-autocompact-spec.md)、[手动压缩](topic-03-manualcompact-spec.md)。
- 证据：本轮实际打开资料库 01-cli-source-only.zip，读取 01-cli-engine/cli-2.1.304/modules/chunk-4b60tdnk.js 与 chunk-smbjjyps.js 中下列定义和调用。行号为发布版混淆 JS 物理行号。未运行 Claude；不推断未检查的 feature flag 的默认启用率。

## 1. Claude 实际恢复机制

| 源码位置 | 行为 |
| --- | --- |
| chunk-4b60tdnk.js:966 pL/fH/kQt | 区分 prompt-too-long / max_tokens_context_overflow 等错误；kQt 从可解析的 actualTokens、limitTokens 计算正差额 |
| :968 错误转换分支 | 特定输入过长错误转成内部 NU 标记，另区分媒体过大、工具协议错误等 |
| :2313 ZK/Qdt/qks | 取最近压缩边界后的有效历史、过滤 progress；按新的 assistant message ID 分组，兼顾 resumedFromIncompleteThinking。少于两组时不可走常规分组压缩 |
| :2597 kho/pUn | 按已尝试状态、querySource、能力/开关、取消状态等检查是否进入恢复；可复用符合条件的预计算结果；否则经 PreCompact Hook 和 Eho 进入实际压缩 |
| :2597 Nve/Yir | 分组压缩阶梯；Yir 通过 maxTurns:1 的辅助 fork 生成摘要，canUseTool:aXe() 拒绝真实工具调用，skipTranscript/skipCacheWrite，不将辅助任务写成主历史；区分摘要成功、取消、超限、媒体过大及普通失败 |
| :2597 Cln/Xir | 已知超限差额时按组估算决定移动多少组；未知差额时步长为一组 |
| :2597 Nve/ear/Eln | 分组阶梯耗尽时存在条件性 last-resort：扩大待摘要范围、保护尾部用户输入，或尝试单独总结开头组；必要时缩减摘要输入的头部 |
| :2661 Dve | 按整组移除较早摘要输入，已知差额优先、未知时约20%的组，至少保留一组；根据消息首部补截断提示 |
| :2598 Eho/Gvr | 执行 Nve，处理失败、取消；成功后恢复必要附件、创建 boundary、记录 preservedMessages 与压缩用量 |
| chunk-smbjjyps.js:42、50 | hasAttemptedReactiveCompact、reactiveCompactDeeperPass 状态；收到特定错误才进入恢复；成功后 jU/Bn 组装新的有效视图，transition=reactive_compact_retry 或 precomputed_compact_swap，再进入同一任务后续请求；失败向用户返回明确错误 |

重要细节：
1. Nve 默认先保留最近一组（J=1），总结前面的组；初次错误差额较大且组数足够时，可预先扩大保留组数，从而让辅助摘要输入更小。如果辅助摘要本身仍过长，J 增长，待摘要的较早组数量减少，保留尾部增加。这里缩小的是辅助摘要输入，不等于直接删除越来越多业务历史，也不保证最终业务请求一定足够小。
2. 常规分组阶梯耗尽后，Claude 的条件性 last-resort 才会尝试其他范围及 head truncation；代码存在 eZ 限制、compactionApiAttemptsLeft 检查，不代表所有路径固定只有三次请求。媒体剥离有独立分支。我们的纯文本协议不照搬多媒体/Anthropic 专属错误恢复。
3. 主循环通常用 hasAttemptedReactiveCompact 阻止反复恢复；源码还存在符合条件的一次 deeper pass（none/available/spent），以及预计算换入不直接消耗同一标志的路径。因此不能将 Claude 描述成严格一次重发。项目沿用自己已经确定的一次业务超限重发契约，不实现预计算和 deeper pass，除非真实评测证明有必要。
4. Claude 某些内部边界使用 trigger=auto 表示紧急压缩，实际通过 compaction kind 和 transition 区分路径；本项目用 trigger=reactive 明确记录。不机械复制它的内部命名。
5. 原始日志保留和候选安全性是项目 Session/Auto Compact 设计要求；不能仅凭 Claude 成功返回摘要就证明其所有路径无语义损失。

## 2. 当前 Agent-Kernel 对照及确定问题

固定基线源码：
- src/protocol/errors.ts isContextOverflowError：ModelHttpError，400/413/422 + context/prompt/input 相关措辞；普通网络故障、输出截断不走此路径。现有分类基础保留，但宽泛的 context length/window/limit 字样本身并不总表示输入超过窗口；以真实 provider 错误码和明确超限语义收紧，保留原错误。
- src/core/agent.ts:523–575 requestStep：单个 Step 中 overflowRetryAt 限定一次超限恢复重发；请求计数与网络重试独立，取消和累计预算检查贯穿循环。工具只在完整业务响应后执行。保留此机制，不重写主循环。
- src/core/session-context.ts:1077–1130 recoverFromOverflow：先丢弃 pendingTransient，禁用本 Run 瞬态；retryTarget 取本地 target 与拒绝基础请求估算的较小值再乘0.6。丢过瞬态时使用保守目标，否则 fitsRetryTarget 使用本地 limit；固定系数并未利用服务端给出的实际超限差额。
- :1103–1116 直接变小且符合目标时可返回；否则依次 await pruneToolResults(...,true) 和 compactHistory(...,0,true)，两者之间没有重新判断是否已足够。即使第一步已足够，仍进入摘要尝试（compactHistory 自身可能拒绝，无证据表明每次必然多发请求）。应增加逐级检查，避免无意义摘要。
- :1031–1035 foldSummary：允许将确定性折叠文本用于紧急兜底；该文本可能截断旧摘要。不能把这种降级表示当成已完整总结的语义摘要。新设计改成明确的原文引用/省略声明，不伪造摘要覆盖。
- 当前恢复只比较字符/本地预算，未统一使用新 Context Assembly、真实 Token 锚点、恢复后完整附件与 provider 的实际限制。新设计复用前三单元。

## 3. 正式实施裁决

### 3.1 错误识别和目标计算

继续在 protocol/errors.ts 处理输入窗口错误，优先识别 provider 结构化 code、明确语义及 400/413/422；普通 400、鉴权、限流、网络故障、无完整响应的流中断、输出长度截断，不直接判为输入超限。413 仅表示 HTTP payload too large 时也不能自动等同 Token 窗口超限。当前 OpenAI-compatible 适配器保留完整错误详情，可选解析 actualTokens/limitTokens 和是否包含输出预留；无法确定单位或口径时不编造数值。

冻结被拒请求的实际快照（模型、工具、有效边界、实际发送附件、输出预算、估算输入）。真实服务端限制优先于本地模型配置；已知差额时，以同口径目标及必要余量计算应释放空间，不重复扣输出或缓存 Token。未知差额时按已定窗口预算、被拒请求及组大小形成保守目标；候选必须确实变小，不以固定 0.6 作为所有模型的唯一规则。必要时在诊断中报告本地估算与服务端事实差异，不自动永久修改全局模型配置。

### 3.2 逐级恢复（统一 Context Engine）

保持当前 Step 和任务不变，恢复不执行任何真实业务工具：
A. 去掉本次可选/重复且可重新获取的附件、重新预算；保护当前用户任务、可信规则、关键工具配对、未消费结果。只对本次拒绝请求及相同内容版本抑制已证实不适用的可选附件，不因一次附件超限永久关闭整个记忆系统。
B. 复用 Microcompact，优先清理已消费且可恢复的大工具结果；每次有效缩减后重新计算完整请求，达到重试目标就停止，不额外调用摘要。
C. 仍不足时进入统一 compact(trigger=reactive)。采用 Nve 的按组选择及差额导向缩减：以完整 assistant/tool 批次和真实 user 轮次形成合法组，初始保护最新必要组，较早历史作为摘要范围；辅助输入超限则向前移动分界、保留更多尾部组。已知差额按组估算移动量，未知时至少移动一组；每轮必须有进展。辅助输入与最终业务请求分别测量，不假定移动组必然使最终请求变小。共享 Auto Compact 已定初始+最多3次辅助重试总额度（包括纠正输出/输入错误及网络重试实际发出次数）；不为每个分支另开额度、不递归触发压缩。累计 Run 预算及取消检查覆盖全过程。
D. 若摘要范围耗尽或无法形成有效候选，允许最后一次在同一辅助预算内改选更适合的完整组范围（保护必要原文、保留上一摘要的关键要求，明确标识未送入摘要模型的范围）。不无限照搬 Claude 多个 last-resort 特殊分支。若只剩一个不可分割的巨大工具结果且完整结果确实装不下，可走已有紧急预览+原文定位；必须明确模型未看到完整结果，不伪造工具已消费。禁止直接丢弃真实当前任务、必要约束，禁止将确定性头尾折叠冒充语义摘要。已无法缩小的固定 system/tools/必要附件或单条用户输入，直接报告原因及可执行建议。该兜底不是第四套摘要引擎。

每级候选使用完整请求视图预算及原始工具配对验证；已知真实上限必须符合对应口径；未知时满足保守缩小目标且比实际被拒快照更小。重发仍被拒则停止当前 Run 并给出诊断；不再进入第二次 Reactive Compact。网络重试按现有规则独立受限，但不得在重试中额外触发压缩或重复工具副作用。失败的模型请求不写成已确认 assistant/tool 消息，已产生的真实费用仍记账。

### 3.3 持久化、恢复与取消

微压缩/完整摘要使用前章已有 JSONL microcompact/compact_boundary 记录与统一提交。保留原始记录，候选先验证再提交；确认完整边界成功落盘后切换有效视图，清理旧估算锚点与附件状态。一次恢复过程允许先提交合法有效的微压缩，再继续尝试摘要；若后续失败，已成功提交的微压缩仍有效，不声称整个恢复事务全部回滚。未提交的摘要候选不改变边界。提交后遇取消则保留已提交历史，不再发送业务请求。
明确记录 trigger=reactive、被拒请求估算/可用真实限制、恢复尝试次数、摘要覆盖与原文保留、候选大小、真实辅助 usage、是否成功重发；保留请求错误及压缩失败原因。无需另建日志系统。下一单元统一处理主动恢复附件，确保不在恢复时把已清理的大量内容原样全部塞回。两类压缩熔断在第九单元统一，不能靠紧急压缩绕过持续失败/快速重新填满保护。

## 4. 验收

复用现有脚本化 ChatClient/harness、CLI 完整装配与原有压缩测试：
- 明确窗口错误触发；普通400/413、429、输出截断、流中断不误触发。
- 附件减量足够、微压缩足够时均不调用摘要模型；实际差额可用/不可用两路；输入与输出口径一致。
- 摘要请求自身超限，分组阶梯缩小且不拆配对，保护当前任务；重试总预算不超限；最后范围调整不伪造摘要覆盖。
- 单组巨大输入、固定前缀超限可诊断；紧急预览能读取完整原文；摘要失败/取消/写入失败与已提交微压缩状态一致。
- 同一业务 Step 只允许一次超限恢复重发；失败请求没有业务工具执行；已执行工具不重复；正常响应与费用统计准确；恢复后的完整请求仍超限不发送/不重复恢复；跨重启只恢复有效边界。
- npm run check、npm run architecture:check、三平台 CI。完整上下文工程收口后做真实模型长任务专项，记录恢复成功率、额外请求、真实 Token、任务完成率，不用估算代替真实效果。

本次只完成静态研究、现有源码对照及实施设计，未修改 src/test、未运行产品/真实模型测试、未合并 PR。一次业务重发、最多四次辅助请求、简化 last-resort 与附件减量顺序为本项目裁决；Claude 的 deeper pass、预计算复用、全部 provider 错误路径/feature flag 未完全研究，不宣称完整逐行为复制。下一项：压缩后主动恢复，重点核实 Uve 及文件、技能、任务、记忆的恢复范围与预算。