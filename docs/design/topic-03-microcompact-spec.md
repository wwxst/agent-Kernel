# 专题三 · 上下文工程第四单元：Microcompact 微压缩

- 日期：2026-12-02
- 状态：源码研究及实施裁决，未实施。
- Agent-Kernel 基线：469871b6c14ad499fa5dce253744b1ed704cda33，PR #75 open、mergeable=false。
- 上位设计：[JSONL 会话](topic-03-session-jsonl-spec.md)、[动态组装](topic-03-context-assembly-spec.md)、[窗口预算](topic-03-context-budget-spec.md)。系统提示词、GenericAgent 与多客户端共享会话仍冻结。
- 本轮直接读取用户资料库 01-cli-source-only.zip 中 Claude CLI 2.1.304 发布模块，以下行号为对应混淆 JavaScript 的物理行号。未运行 Claude，不将 feature-flag 路径解释为所有用户的默认行为。

## 1. Claude 实际机制

### 1.1 Context Hint 的客户端回退

chunk-xnwgde04.js:294:
- Et 为允许清理的工具名集合，vl() 按 assistant tool_use 枚举匹配的调用 ID。
- WMo(messages,keepRecent) 保留至少一个最近的合格调用，其他进入候选；Al() 识别已经是 cleared marker 或 persisted-output 的结果；El() 按字符串和内容块估算旧结果大小，包含图像/文档/搜索结果的特定估算。uYn=20000 是候选估算总量门槛，不是扣掉所有替换开销后的实测净收益。
- Ajs() 先判断门槛，再按候选调用尝试 persist；失败/没有 persist 结果时使用 Ct（旧结果已清理标记）。iln() 只替换指定 tool_result 的 content，保留调用配对与消息结构；图像或文档块走通用清理标记；对特定内容标记另有保留处理。不能宣称每次清理都保存可读完整原文。
- Rjs() 查找被清理的 Read 调用所读文件路径；清理会影响文件已读缓存状态。
chunk-wa7fj3rd.js:11–13:
- G()/createContextHintController() 仅第一方 beta 且 repl_main_thread 查询，受 tengu_hazel_osprey 默认 false 的 feature gate 控制。_ = 5，作为该回退路径 keepRecent；context_hint 的 target_tokens_saved 默认 75000（另有配置），并非本地必然节省量。
- buildRequestParams() 根据候选估算启用 context_hint。启用后特定 422/424 拒绝进入 P()/S() -> Ajs；特定 stream invalid_request_error 的 fallback 也可进入。H() 通过 _3 保存结果，返回文件路径；明确存在截断标记和失败返回 null 的分支。400 beta 不支持、409、529 路径处理不同，不能把普通 HTTP 错误普遍解释成输入溢出。
chunk-4b60tdnk.js:2671–2673：请求层调用 controller，收到清理结果更新请求消息，uht()/jLe() 发出 hint_clears。
chunk-smbjjyps.js:50：主循环收到 hint_clears 后通过 Rjs() 找 Read 路径、使 readFileState 缓存失效，iln() 更新有效历史、同步状态，再继续请求。证明清理不是只有字符串替换；已读文件可用性需要跟随真实请求视图更新。

### 1.2 空闲后服务端清理

chunk-xnwgde04.js:294:
- Nn={minIdleSeconds:3900,keepToolUses:12,clearAtLeastTokens:20000,triggerToolUsesBelowCount:3,minTriggerToolUses:27}，为这条特定路径配置。
- pr() 根据时间间隔、用户消息、工具调用/结果、允许清理的工具、排除集合和结果估算构造候选；xjs() 检查 mode、模型能力及上下文等条件，产生 clear_tool_uses_20250919 的 trigger/keep/clear_at_least/exclude_tools。
- _r() 支持 off/on/shadow/unknown；hr() 验证 provider/model beta 能力。不是所有模型、每个 Step 均执行。
- chunk-4b60tdnk.js:2671 调用 xjs；:2673 Pjs() 根据返回的 context_management.applied_edits 观察实际清理及缓存 usage。不能把 planned 当成 applied，也不能把客户端估算节省量视为实际账单节省。
- 该版本另有 snipTokensFreed 与服务端清理 Token 修正项参与主动压缩判断（chunk-4b60tdnk.js:2664 Blr）；这并不证明所有旧版本 Microcompact 路径仍默认存在。Prompt Cache 的详细 marker 和后端行为另在缓存专项核实。

## 2. 我们已有 Snip 的正确基础与差距

src/core/session-context.ts:583–624：先测 base/view，超过触发线才调用 pruneToolResults(false)，不足再 compactHistory；若仍超硬上限，允许 includeUnconsumed=true 的应急裁剪。
同文件 :670–744：从最早结果开始，800/240 JS 字符头尾预览；正常保护 unconsumedResults；先 archive，失败不裁；按序列化差量计量（含 archive 索引 system 增量）；重复裁剪复用原引用；成功才提交。
src/core/context-compact.ts:43–52/151–173：800/240/200 字符参数，compactText 包含省略标记及来源路径，保留约 75% 头和 25% 尾、处理 UTF-16；:178–199 hasCompleteToolPairs 以单次 assistant 响应验证 ID 与结果顺序，允许跨响应复用 provider call ID。

独立裁决：现有 Snip 已具备微压缩的核心价值，不另建并行系统。其保护未消费结果、原文先保存、稳定来源、真实净收益检查值得保留，不能为了仿 Claude 删除。缺失的是工具类别选择、最近已消费调用保护、足量收益门槛、原文与有效视图分离后的持久化裁剪记录，以及已读缓存与附件失效。当前直接改写 message.content 及每次另写原文归档的方式由 JSONL 设计替换。

## 3. 正式设计

在 Context Engine 中把现有 pruneToolResults 收口为 Microcompact；继续复用 core/context-compact.ts 的纯计算。不增加 Agent、模型调用、通用调度器、独立存储系统、服务端专用 beta。

### 3.1 触发与候选

- 正常 Step 组装完实际请求，达到 compactAt（第三单元预算）且可节省足量时执行；也可在后续 Reactive Compact 明确输入超限时复用，不把普通网络错误当触发。未到线不主动修改旧缓存前缀，不为小结果频繁清理。
- 以已完成且已被成功业务响应消费的 tool-result 为候选，匹配 assistantUuid+callIndex 或稳定结果 UUID，禁止跨响应 provider ID 串档。
- 首版允许 read、grep、文件列表/查找等大只读结果，以及已消费 shell 输出中不需要继续验证的旧大结果；涉及仍在执行/等待、未确认清理、失败诊断仍需处理、当前任务必要证据、计划/记忆操作的结果不作为普通清理候选。利用已知工具类型和结构化状态，不从输出文本推测副作用。
- 正常保护最近 5 个合格已消费调用（Claude Context Hint 回退参数作为初值），以及未消费的整个最新批次。选最旧候选，优先清理大输出，直到预算目标；保留调用参数、工具身份、原始结果状态、配对、reasoning_content、用户消息及 assistant 正文。
- 收益按实际请求形状估算净减少量，扣除引用/预览及附加元数据开销。默认 minSavings = min(20000, max(256, floor(usableInputTokens*0.10)))，为本项目小窗口适配；未达门槛直接进入后续摘要策略（必要的明确溢出/硬上限恢复可不受普通门槛限制）。初值随真实评测调整，不硬搬 20K 到所有模型。未知窗口保留字符预算的兼容路径。

### 3.2 原文与有效视图

- 原始 JSONL tool-result 已是历史权威。若工具输出此前被外部归档，先确认完整原文引用有效。普通微压缩只替换 Context View 中的 tool.content，不重写 JSONL 原始消息；原文已落盘且可通过现有 read/grep 或受限历史 UUID/行读取方式查回。首版优先利用现有文件读取工具与 artifact 引用，不预设通用数据库查询接口。
- 正常以简短明确的已清理标记/稳定原文引用替换大结果；对仍有价值的头尾信息保留已有 compactText 的预览策略。无需固定每项两刀。未消费结果禁止普通清理；仅在完整结果实际装不下、其他压缩无效时，沿用现有显式应急预览+原文引用契约，不宣称模型看过完整结果。
- 若原文不存在、存档或写入失败、取消、候选没有净收益或配对不合法，不提交。
- 为恢复一致性，在 JSONL 追加独立 microcompact 记录：uuid/sessionId/sourceLeafUuid/activeBoundaryUuid/clearedResults[{resultUuid,replacement,sourceRef}]。这是派生视图记录，不是原始 user/tool 消息；批次作为一个完整逻辑记录写入，确认后切换内存视图。加载恢复按有效边界与记录顺序重放裁剪；已被 Auto Compact 覆盖的结果无需恢复该替换，仍保留原始历史。没有单独索引数据库，不复制整段原文。
- 同一次裁剪在 JSONL 中有稳定 ID，重试或跨进程恢复不重复裁同一结果；二次应急缩短仍使用同一完整来源。Memory/Auto Dream 消费原始证据而不是预览。

### 3.3 文件状态、预算与缓存

- 清理 read 结果之后，该文件此前已加载的内容不再能当作模型当前持有；使对应有效 read/attachment 记录失效，允许重新 read，必要时后续主动恢复。不能因为“曾经读过”阻止模型重新获取。保留实际文件状态，不把上下文失效等同文件删除。
- 按第三单元真实用量锚点原则：修改已发送前缀后重新估算当前有效请求（或用同口径实际差量修正），避免重复扣除清理量。每次提交重新测量工具、附件及完整视图；若低于 compactAt 正常发送，否则进入 Auto Compact。后者不必为了追求固定目标而过度压缩。
- 清理旧前缀可能影响 Prompt Cache 命中；不足收益不动、达到目标即停，保留稳定原始前缀和真实缓存统计。不能承诺微压缩必然省钱，区分释放窗口 Token、估算净减少、真实输入 usage、缓存读写/命中和费用。
- Claude 空闲服务端 context_management 仅记录为供应商特定机制，不实现其 65 分钟/12/27 次整套调度；将来真实适配支持该能力的 provider 时再评估。正常本地微压缩不依赖该功能，也不复制 Context Hint 422/424 回退协议。

## 4. 验收与后续

测试：短任务不清理；长历史大结果清理不增加模型请求；普通路径保护近期 5 个合格调用及未消费结果；工具状态/类别选择；跨响应 provider ID 重复；已清理结果幂等；原始 JSONL 内容不变、重启复现同一有效视图、失败/取消不提交；配对及 reasoning_content；已读文件状态失效后允许重读；应急预览原文可读取；替换开销计入净收益、中文/代码等 Token 估算、小窗口门槛、缓存计量分离、微压缩不足转摘要。使用现有 harness 与 npm run check、npm run architecture:check、三平台 CI；真实 CLI 长任务与缓存收益在上下文工程整体完成后对照评测。
本次实际完成静态源码与固定基线对照及设计。未修改 src/test、未执行产品测试、付费评测或合并 PR。正常压力触发、门槛适配、独立 JSONL microcompact 记录、保留旧 Snip 应急契约都是本项目裁决；不是 Claude 2.1.304 原样默认行为。下一单元 Auto Compact：自动摘要触发、摘要输入、保留范围与提交。