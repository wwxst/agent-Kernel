# 专题三 · 上下文工程第十一单元：Prompt Cache 缓存优化

- 日期：2026-12-02
- 状态：源码研究与实施裁决，未实现或验收。
- 固定基线：fb76103e279279808021112da6899c52c028cbb7，PR #75 open、mergeable=false。
- 上位设计：JSONL 会话、动态组装、窗口预算、四类压缩、主动恢复、双重熔断、附件生命周期。保持统一 Context Engine，不重开系统提示词内容、SQLite、GenericAgent、多客户端共享会话专题。
- 本轮直接读取资料库 01-cli-source-only.zip 内 CLI 2.1.304 发布模块 chunk-4b60tdnk.js 的下列函数定义及调用。行号为实际混淆 JS 物理行号，非官方稳定 API。未运行 Claude，未验证服务端实际折扣、延迟或所有 feature flag。

## 1. Claude 实际源码证据

| 定位 | 实际行为 |
| --- | --- |
| :2671 bie | 支持全局及不同模型族禁用 Prompt Cache；不是所有调用无条件开启 |
| :2671 z6 | 生成 type=ephemeral 的 cache_control，可带 ttl 和特定 global scope |
| :2671 Xbe/WU | 按账户、overage、querySource allowlist、覆盖配置等选择 5m/1h TTL；不能说所有请求默认1小时 |
| :2671 DT=npr(...)；:2673 npr | 系统提示词经 Kbo 切分并按 cacheScope 条件设置标记；本轮确认调用与返回值，未遍历 Kbo 全部切分条件 |
| :952 工具定义编码 | 条件性加入工具 cache_control；代理兼容路径过滤部分厂商私有字段 |
| :2668 OQe/ifn/afn | 从消息尾部找可标记位置；避开 request-scoped ephemeral user、不可标记 assistant 尾块等；skipCacheWrite 时后退一个合格位置；特定条件固定分叉点或父回复之前的断点 |
| :2668 rur | 对 marker 后的尾部按重复发送、只发一次、不可标记、skipCacheWrite 等原因做估算审计 |
| :2671 wfr/vfr；:2673 epr | 按 afn 的 markerIndices 将标记编码到合适内容块；依 provider/proxy、beta、临时内容、fork 等条件分流；并记录 marker 数量与审计信息 |
| :2661 aA/alr | 辅助 fork 继承 cacheSafeParams 的 systemPrompt/userContext/systemContext/model 与 forkContextMessages，追加新任务；未声明 ownPrefix 不允许替换父任务工具集合（特定仅改变 call 路由的替换受约束） |
| :2664 aXe/cun | 摘要缓存复用路径：tengu_compact_cache_prefix 默认 true 且非 stripNonEssential 时尝试 fork，maxTurns=1，skipTranscript/skipCacheWrite=true，拒绝实际工具调用；无合格文本/特定异常再走独立摘要，后者显式 enablePromptCaching=false |
| :2597 Yir | reactive 摘要也通过 cacheSafeParams 与受限 fork，部分路径缩减输入或 skipMessageCacheMarkers；不保证每次命中 |
| :675 i5e | 独立统计 input/output/cacheRead/cacheCreation 与费用 |
| :1801 n8e 等 | 基于上下文和缓存有效期产生估算诊断；不是所有 provider 的服务端缓存状态证明 |
| :2673 Pgt 及 cacheCoverage | 根据实际 usage 观察自定义端点持续缺少缓存计费证据，记录警告；不把缺少 usage 等同确定没有缓存 |
| :964 GYt/IVo | prefix delta 诊断/通知路径存在，但当前 IVo() 返回 off；不将其列为必然启用的优化能力 |

结论：Claude 保持可复用的请求前缀，通过 provider 特定的断点和 TTL 策略管理服务端缓存；辅助请求尽量继承父前缀；观察真实命中/写入而非仅看客户端标记。cache_control 是请求协议能力，不是本地持久化 KV 缓存。本轮没有验证服务端内部实现，也不将 cacheSafeParams 名称当成必然命中证明。

## 2. Agent-Kernel 实际基线

- src/model/llm.ts:117–127 发送 OpenAI-compatible chat/completions，messages、encodeToolDefinitions(tools)、tool_choice、max_tokens 等；未见 Anthropic 内容块 cache_control 编码。
- :568–584 读取 prompt_tokens、completion_tokens、total_tokens、prompt_tokens_details.cached_tokens，并兼容 prompt_cache_hit_tokens、cached_tokens；拒绝 cached > prompt；未知不补零。
- src/protocol/types.ts:129–134 已有 TokenUsage.cached_prompt_tokens；src/core/agent.ts:431–435 区分缓存 usage 未知并累计真实 cachedPromptTokens。保留现有统计，不再建设平行账单。
- src/core/session-context.ts:372–376 每次将 pendingTransient 插在 system 后、历史之前；:472–475/584 刷新 system；:485 composeSystemPrompt 以及 :720、823 归档时更新 system 内容。动态记忆或归档索引改变早期前缀，会缩短相邻请求可复用的公共前缀。实际损失取决于 provider，未做真实命中率测试。
- src/cli.ts:511–519 每次生成 system 时重读项目规则/技能目录。已有第二单元缓存快照与失效裁决；不能为提高缓存命中而延迟必要规则变化。
- src/core/agent.ts:261 摘要以 chatAndRecord(messages,[],{}) 发送；src/core/session-context.ts:891、902 buildSummaryMessages 构造独立的摘要请求。其提示与工具定义不同于正常请求，不能假定复用主历史前缀；独立摘要是可用且安全的 fallback。
- 已有工具集变化、真实模型切换、压缩、来源更新、过期等都会影响前缀；不将所有 cache miss 归咎于内核。

## 3. 实施裁决

### 3.1 稳定前缀（先实现，适用现有协议）

复用第2/10单元 Context Assembly 与 Attachment Lifecycle，不增加缓存服务。
- 在当前模型、权限、规则及工具集合不变时，保持系统规则文本、项目规则快照、工具定义内容和顺序稳定。工具顺序应确定，勿为命中改变已有优先级、实际可用权限或工具定义语义。规则或工具确实变化则立即反映。
- 正常业务消息按既定 JSONL 有效链追加，不为每次请求重写旧消息；已加载且仍有效的附件在其合法位置保留。新动态信息尽量追加在最新完整消息组的边界处，靠近需要使用该信息的位置，避免每次把变化的记忆、当前任务状态或日期插入旧历史前面。临时附件应标明数据来源，不能冒充真实用户授权，不能破坏 assistant/tool 连续配对。可信规则保留原优先级，不为了前缀而降级或挪到不合适角色。
- 具体采用：稳定 system+工具定义+当前有效历史，变化的可选附件按语义在合法边界增量加入；同版本无需重复；可替换的旧动态附件过时即从有效视图移除或按明确语义替换，不为了保持前缀而持续发送旧/已删除内容。压缩摘要与必要恢复附件依据最新边界组装。前缀变化属于真实上下文变化，允许缓存失效。
- 同一 Step 普通网络重试使用同一冻结快照；明确窗口错误才按 Reactive Compact 减量重组。压缩仅在达到触发/收益线或手动要求时执行，不频繁改写前缀。缓存收益不能阻止必要压缩或恢复，窗口预算仍计全部输入 Token。
- 不需本地保存远端 KV、额外 Redis/SQLite、对话全量响应缓存，不使用跨用户/跨工作区的宿主缓存键。前缀比较仅用于诊断，优先利用已有请求快照的版本/身份和必要的摘要标识，避免重复复制长历史；摘要哈希不能替代真实命中证据。

### 3.2 Provider 边界（不提前开发新协议）

当前只对 OpenAI-compatible 已有接口做稳定前缀优化，保留现有 request body，不发送 Anthropic cache_control、ttl、scope 或未证实支持的 cache key。不同端点可能自动前缀缓存、显式缓存或根本不支持；缺少真实使用量时显示未知，不猜测命中、价格和 TTL。
当产品实际接入原生 Anthropic 等明确支持标记的 provider 时，在其适配器内实现该协议的标记/TTL/断点规则，遵照当时已核实的协议约束；可参考 Claude afn/epr/npr 与 skipCacheWrite。Core 只表达稳定/临时信息、父快照及用途等已有事实，不预设大型 provider 能力矩阵、通用缓存 DSL、标记数量/TTL 固定值或多个未使用的 adapter。此处的 Claude 5m/1h 是观察到的客户端策略，不作为所有接口默认值。
不更换已选模型或把请求发给其他服务商来强求缓存；不因缓存不支持造成业务错误。明确的供应商能力或适配器错误按正常错误路径处理。

### 3.3 摘要复用（条件优化，共用压缩引擎）

依据 :2661 alr 与 :2664 cun，在已知兼容且前缀确实能共享时，可以冻结父业务请求的 model、system、tools schema 与有效消息前缀，追加本次受限摘要指令，作为辅助请求。仅当摘要范围、输入预算和角色语义兼容时采用，不把所有 partial/reactive 请求强行扩大为全量前缀。
- 保持同模型/同协议/同权限上下文，摘要模型调用与业务 Agent Loop 分离；独立摘要执行入口绝不进入真实工具执行器，不允许工具副作用。若保留工具定义可能产生 tool_calls，则拒绝该摘要候选并走既有有界 fallback；不自动执行或补造工具结果；能否利用 provider 的禁止工具选项且保持前缀要按真实协议验证。
- 现有九节摘要及保护真实用户要求的语义继续使用；辅助指令通过安全角色表达。若无法保证摘要指令优先级、禁止工具、结构正确、范围、窗口预算或真实缓存证据，沿用已有 tools=[] 独立摘要请求。首版独立摘要是默认可靠路径，稳定前缀改造完成后以真实 A/B 证明兼容和净收益再启用复用优化，不能用预期折扣代替证据。
- 特定 provider 若支持避免写入辅助尾部，则在适配器处理；当前通用协议不声称支持 skipCacheWrite。复用尝试和 fallback 共享前章初始+最多3次辅助请求总额度，计入真实 usage、Run 预算、双重熔断；取消立即停止。不在主 transcript 加入辅助摘要任务或其回复；仅有效边界按既定 JSONL 提交。没有缓存优化也必须能正常压缩。

### 3.4 真实统计与诊断

保留已存在的 TokenUsage 与费用统计：OpenAI-compatible cached_prompt_tokens 是 prompt_tokens 子集，不与 prompt_tokens 相加；若今后接入 Anthropic 原生接口，则按其 input+cache_creation+cache_read 口径归一化总输入，分别保留实际读/写数值（如有）。未知字段不当成零；有缓存字段且为0才表示该口径观测为0。缓存命中率用已报告缓存字段的真实请求聚合，分母为对应请求总输入，单独标明 coverage/未知数；辅助摘要和普通业务请求分别诊断，累计账本不得重复计费。费用需真实价格/用量或 provider 费用数据，不假定90%折扣。
尽量利用现有观察者和统计：记录缓存命中/写入（可未知）、相邻请求前缀变化原因（规则、工具、动态附件、压缩、模型、未知）、普通/辅助请求、估算与真实用量。可选诊断只记录版本、长度和必要原因，不默认保存新的全量请求副本或秘密。对低命中提示“未观察到缓存证据”，不武断归责中转端点，不自动反复试探。
真实评测对照相同模型、端点、任务与输出预算，记录任务成功率、请求数、输入/输出/缓存 Token、实际费用（如可知）、端到端及首 Token 延迟，区分冷缓存/连续请求/压缩后缓存失效。缓存命中不保证任务质量或费用下降，摘要复用的额外失败/重试成本也计入。

## 4. 验收和下一步

- 用现有 harness 做请求快照/序列化测试：同规则工具集合顺序稳定；新增附件不无谓改写稳定历史；规则/权限/文件/记忆真实变化立即生效；被删除附件不重新注入；工具配对不被打断；同 Step 普通重试内容一致；微压缩/语义压缩正确切边界；未知缓存字段与明确0分开；缓存用量不重复计入窗口或账单。
- OpenAI-compatible 不发送未支持字段；无 cache usage 仍完成任务；有真实用量字段正确归一化；缓存诊断异常不改变业务成功。对可选摘要复用验证父前缀匹配、独立执行路径不调用工具、工具请求/无文本/结构失败走有界 fallback、取消/预算约束与主历史隔离。测试 mock 只能证明请求行为，不证明远端命中。
- npm run check、npm run architecture:check、三平台 CI；真实 CLI 长任务与缓存 A/B 在上下文工程整体实施完成后按授权评测。
本轮实际读取指定 Claude 发布模块及 Agent-Kernel 固定基线，只完成研究与设计，未修改 src/test、未运行产品/模型、未合并 PR。稳定前缀先行、provider 特定缓存标记待实际适配、摘要复用条件启用、沿用已有计费是本项目裁决。没有核实全部 Kbo 切分细节、beta/proxy 分支或远端缓存行为。下一单元：完整上下文工程设计整合与验收，统一十一项实施顺序、契约、冲突裁决及测试矩阵；设计收口不等于已经实现或通过验收。
