# 专题三 · 上下文工程第九单元：双重压缩熔断

- 日期：2026-12-02
- 状态：源码研究与实施裁决，未实现或验收。
- 固定基线：9055d33ff414f3696fff06c74fc630896798fb4c，PR #75 open、mergeable=false。
- 上位设计：JSONL 会话、动态组装、窗口预算、Microcompact、Auto/Manual/Reactive Compact、Post-Compact Recovery。继续使用统一 Context Engine，不引入另一套压缩系统、数据库、后台预计算服务。
- 本轮实际打开 /mnt/data/claude-research/01-cli-source-only.zip，读取 CLI 2.1.304 的 chunk-4b60tdnk.js 与 chunk-smbjjyps.js 下述物理行号的函数定义、入口初始化与调用。未执行 Claude；不推断未验证 feature flag 的实际启用率。

## 1. Claude 第一重：连续压缩失败

chunk-4b60tdnk.js:2664：
- Sun=3。_un(e,n,r,s) 将 consecutiveFailures 加一，达到3记录 circuit breaker 警告及 telemetry，返回 kind=failed 与累计值。
- async generator rkr 在普通路径判定 y.consecutiveFailures>=Sun 时返回 failure_breaker_open，不再进入常规自动摘要。DISABLE_COMPACT、hook_blocked、not_needed 有不同返回语义。特定 classifier overflow（Oe）、idle 预计算、可选较大摘要模型等路径在 guard 前或绕过常规检查，因此不能说所有压缩入口均被此熔断绝对禁止。正常全量与 auto 路由 reactive 均可能通过 _un 计失败；全量 catch 中 abort 的分支也可能调用 _un，不能宣称 Claude 一律不统计取消。
- :966 kfo(e,n) 在成功压缩时生成 compacted:true、turnCounter:0、consecutiveFailures:0、consecutiveRapidRefills:n。
- chunk-smbjjyps.js:50 主循环接收 failed/not_needed 携带的 consecutiveFailures，合入 st；成功则 st=kfo(...)，替换有效消息。此处是逻辑压缩结果计数，不是每次辅助 HTTP 请求计数。
- chunk-smbjjyps.js:50 query 入口 V 初始化 compactTracking:void 0，后续通过 compactTracking:st 传播。因此 _un 日志中 "this session" 不是证明跨独立 query/进程永久熔断的依据。已核实的是这条主循环中的生命周期，未遍历其他宿主保存/恢复机制。

## 2. Claude 第二重：快速重新填满

chunk-4b60tdnk.js:966：
- H4t=3；XYo(e) 在 e.compacted===true 且 e.turnCounter<3 时计算 consecutiveRapidRefills+1，否则返回0。
- ySr(e) 在该计算结果>=3时返回 action:trip，否则 proceed。kfo 在成功压缩后 turnCounter=0、consecutiveFailures=0，并保留本次连续快速重新填满次数。
- :2664 rkr 在确认需要压缩后、真正执行摘要之前调用 ySr；trip 返回 rapid_refill_breaker_tripped。因此第三次连续快速回填发生时，拦截的是下一次摘要请求，而非先花钱压完再报错。正常有足够执行间隔的新压缩使快速回填链归零。
- chunk-smbjjyps.js:50 在工具执行后仍需要 follow-up 的路径递增 st.turnCounter；完成终态的 return 在该计数之前。它不是用户聊天轮数、工具调用个数、网络请求总数或摘要请求数。
- 同文件 :50 Auto Compact 返回 rapid_refill_breaker_tripped 时，通过 Ws/Hs 生成 apiError=autocompact_thrashing，yield 诊断并结束当前 query。服务端拒绝触发的 reactive 路径也检查 ySr(st)，在 !hasAttemptedReactiveCompact 且 trip 时阻止继续；特定 deeper pass 使用单独 proceed 路径，非通用无限重试许可。
- 原因提示针对文件读取或工具输出过大，建议小块读取或 /clear。源码 :2664 $lr 还能比较固定前缀估算与阈值并记录诊断；此处代码只记录而未直接 return，不能宣称 Claude 已在所有固定前缀超限场景停止压缩。

例：初次成功压缩 C0，随后经过1个工具批次继续请求即到压缩线（快速回填1），C1成功；再经过2个批次即达到线（快速回填2），C2成功；再经过1个批次即达到线（快速回填3），阻止 C3。若 C1 后至少完成3个符合计数的继续轮次才需要压缩，则本次 rapid chain 从0重新开始。条件为严格 <3，不是 <=3。

## 3. Agent-Kernel 固定基线对照

- src/core/session-context.ts:75 MAX_SUMMARY_FAILURES_PER_RUN=2；:216 runSummaryFailures；:344–346 beginRun 清零；:762 canAskModel 检查失败上限与 host.canSummarize；:847 只有候选真正提交才清零；:858–860 累计失败计数。保留成功提交才清零这一优点。
- :831、956、969、997–1022 处理候选拒绝、模型失败、输出纠正等；:1111 紧急恢复调用 compactHistory(...,allowFold=true)，在不能请求摘要时仍可能确定性折叠。第七单元已裁决不把未生成的摘要伪装为语义摘要。
- src/core/agent.ts:497 每 Run 调 beginRun；:531–558 overflowRetryAt 限制同一 Step 仅一次业务超限恢复重发；:576 完整响应后 consumed。现有单 Run 失败限制、累计统计、取消、费用保护已经有基础。
- 未发现与 Claude XYo/ySr 等价的快速重新填满判断。成功压缩后当前 runSummaryFailures 清零，故一系列成功但收益短暂的压缩可持续发生，直到其他预算/停止条件介入。这是可构造的代码路径，非实测发生频率。

裁决：保留统一压缩引擎及现有单 Run 作用域，失败上限从2改为3，新增快速回填判断；保留现有 Run/Step 累计限制和紧急重发上限。无需通用熔断框架或永久锁死会话。

## 4. 正式实施设计

### 4.1 最小运行状态

Context Engine 当前 Run 内维护 consecutiveFailures、lastCompactBoundaryId（或尚无有效压缩的标记）、turnsSinceCompact、consecutiveRapidRefills。两重 guard 可从这些值计算，不另存多份开关；输出明确 failure_breaker_open 或 rapid_refill_breaker_tripped 原因。保留已有独立 Session 累计统计，可在 JSONL 记录终态原因和成功边界元数据，但不持久化运行中的熔断控制状态来阻断新的独立 Run。
- Run 开始重新初始化跟踪；同一 Run 的模型网络重试、工具并发、摘要辅助请求不重置。恢复历史不等于恢复已结束 Run 的活动 guard。
- 计数单位是自成功压缩后完成的一次业务 assistant/tool 批次且确需后续业务请求。一个并行批次只算一次；网络重试、空准备、辅助摘要、单个工具结束、失败候选、取消均不算。初值参考 Claude <3。
- 不为手动压缩伪造业务 Run。手动入口仅在空闲时运行，独立受自身预算与取消约束，不重置已结束 Run 的统计，不允许在活动 Run 内通过手动入口绕开 guard。

### 4.2 失败 guard

一次逻辑语义压缩（auto 或 reactive）在共享辅助请求上限内执行：只有完成有效候选、恢复必要附件、完整请求验证、JSONL 确认提交后才算成功；成功归零 consecutiveFailures。已实际尝试而最终失败的压缩操作记1次（包括摘要无效、辅助请求耗尽、恢复必要信息失败、候选无收益或提交失败）。本次内部初始+最多3次辅助重试仍只算一个逻辑失败；不得因重试次数重新获得额度。取消、未达到压缩线、预算不允许启动、确实无可压缩历史等未启动操作不记失败；固定前缀不可缩小直接说明原因。取消不是压缩失败，这是本项目明确改进，不声称 Claude 所有路径相同。
达到3次后自动/紧急语义摘要共享 guard，当前 Run 不再发起新的语义压缩辅助请求。可选附件减量与无模型 Microcompact 仍可使用，重新测量后若能满足实际请求准入则继续；否则结束当前 Run 并提示问题（含最后失败原因、实际/估算窗口、固定前缀及可选解决方式）。不以硬上限外的试发请求绕开 guard，不禁止后续用户显式独立手动压缩或新 Run。单独普通网络请求重试按既定规则，不算语义压缩失败。

### 4.3 快速回填 guard

在实际需要语义压缩时（可选附件减量、Microcompact 已无法解决）计算 prospectiveRapidRefills：有本 Run 已提交语义压缩且 turnsSinceCompact<3 时为 consecutiveRapidRefills+1，否则为0。若>=3则不再发摘要，返回 rapid_refill_breaker_tripped，终止当前 Run 并提示减少 read 范围、命令输出，或使用明确手动压缩/新会话。此前可满足准入的廉价清理应在 guard 判定前结束流程，不因无模型裁剪而误触发。
未达到3时允许尝试。只有语义压缩成功提交才更新 consecutiveRapidRefills=prospectiveRapidRefills、lastCompactBoundaryId、新 turnsSinceCompact=0；失败仍记第一重的失败，不能把同一次回填的多次失败尝试当成多次成功压缩间隔。快速回填次数不是失败次数。Reactive Compact 与 Auto Compact 共用这份 guard；不照搬 Claude 的 deeper pass/预计算例外。新 Run 重置，非永久禁用；问题未解决时再次启动仍受本 Run 保护。

### 4.4 优先根因修复与观测

遵守第三、四、七、八单元预算：固定 system/tools/必要用户输入已经占满时，直接给出不可通过历史摘要解决的诊断；检查是否恢复附件太多、单个 read 或 shell 输出过大、Token 估算错误。使用既有分页/输出限制和原文引用，不为熔断新增工具。必要时提供当前有效窗口、最近 pre/post、压缩次数、失败及快速回填次数、turnsSinceCompact、最后错误；估算标为估算，真实 usage 缺失为 unknown。熔断只停止当前自动恢复，不删除 JSONL 原始历史，不回滚已完成的工具副作用。
首版默认连续失败3、快速回填3、间隔严格<3；直接采用已验证的 Claude 常量，后续真实评测有依据再调整，不增加用户调参矩阵。

## 5. 验收

用现有脚本化 ChatClient 与真实 CLI 装配测试：
- 连续失败1/2可尝试、3后不再发摘要；失败后成功清零；一次含多次辅助重试只计一次；候选未提交不得重置；取消和未尝试不计失败。
- 初次压缩、间隔1/2/1三次快速回填，第三次在摘要前阻断；0、2、3个继续轮次边界；间隔>=3清快速链；失败尝试不重复累计同一回填；两重 guard 独立计数。
- 并行工具批次只计一次、网络/辅助重试不计轮次；auto/reactive 混合不能绕 guard；Microcompact 或减量已经满足预算则不触发语义熔断；硬前缀超限无额外摘要；Run 结束后新 Run 独立、手动空闲操作独立、旧统计保留、取消不重跑工具、原始历史不变。
- 沿用 npm run check、npm run architecture:check、三平台 CI；真实完整 CLI 长任务评测检查减少的无效摘要请求、实际 Token、正常任务误熔断率与任务完成率。本次没有真实运行结果。

本次仅研究与设计，未改 src/test、未执行产品测试/付费评测、未合并 PR。三次阈值及严格<3来自 Claude；按本项目逻辑压缩成功提交记账、取消排除、auto/reactive 共用 guard、先廉价减量、Run 生命周期和无预计算例外是本项目裁决。Claude 其他宿主/feature flag 的特殊路径未全部覆盖。下一单元：上下文附件生命周期，统一第2/4/8单元的实际有效性、来源版本、持久化及失效规则。
