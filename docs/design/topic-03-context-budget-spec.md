# 专题三 · 上下文工程第三单元：Token 计算与窗口预算

- 日期：2026-12-02
- 状态：源码研究与实施裁决，尚未实现或验收。
- 对照基线：9c29534ca5d2b7ed4f295b74a8c9f463bb9b75e9（PR #75）。
- 依据：[JSONL 会话文件系统](topic-03-session-jsonl-spec.md)、[动态上下文组装](topic-03-context-assembly-spec.md)。不重开存储选型、系统提示词与 GenericAgent 专项。
- 源码：用户资料库 [claude]/01-cli-source-only.zip 中 CLI 2.1.304 发布模块，以下为直接静态读取的混淆 JS 物理行号，不是官方稳定 API。

## 1. Claude 源码机制

| 证据 | 行为 |
| --- | --- |
| chunk-4b60tdnk.js:669 Jd；chunk-ypk19ctb.js:65 bm/Vyt/Ah | 按模型、配置、能力目录取得 contextWindow、maxOutputTokens、bytesPerToken；Ah 对不同模型返回 3 或 4 字节/Token，非精确 tokenizer |
| chunk-4b60tdnk.js:966 Yb/vfo | 依据环境、模型级/会话级设置及模型默认等选有效压缩窗口，不超过模型窗口；部分自动路径及 feature flag 有差异 |
| 同文件 :966 D9/hSr/q7/fVe | 输出预留 min(maxOutputTokens,20000)，常规压缩触发线为有效输入窗口减 13000；启用自动压缩时 warn 比触发线提前 20000；blocking 默认依据物理模型窗口减输出预留、再减 3000。存在测试 override，不能视为所有配置统一行为 |
| 同文件 :966 eVe/Lf/bH | 从尾部找最近可用 assistant usage 作为锚点；同 API 响应的多个片段考虑共同 ID；遇 compact boundary 不沿用旧锚点；估算锚点后的新消息，避免整段历史重新估算 |
| chunk-xnwgde04.js:23 OO/BHt | Anthropic 输入为 input_tokens + cache_creation_input_tokens + cache_read_input_tokens；再加输出得到锚点占用；缓存不是不占窗口。我们的 OpenAI-compatible prompt_tokens 已含缓存子集，不可再加 cached_prompt_tokens |
| chunk-4b60tdnk.js:676 Kg/eNo；chunk-xnwgde04.js:49 KK/U4n | 按消息、附件与内容块估算，新消息不是统一按 JS 字符数换算 |
| chunk-4b60tdnk.js:676 nBe/tNo | 有真实 countTokens API 及部分 provider 路径，失败可返回 null；未证明主循环每 Step 都调用它 |
| 同文件 :2664 Blr | 常规主动压缩检查使用 Lf - 已 Snip 节省的 Token + q$e（服务端清理的工具 Token 修正项）；按 querySource/开关/自动窗口等条件分流。不要机械照搬服务端清理加回逻辑到其他 provider |
| 同文件 :966 cVe/$4t | 有提前计算压缩阈值，使用可配置 buffer fraction（默认值 0.2），条件性启动；不是常规压缩线，不把预计算加入本单元 |
| 同文件 :2664 _un；:966 XYo/ySr | 连续失败 3 次以及连续 3 次快速重新填满（每次 turnCounter <3）的两类熔断；专章实现 |

例如模型物理窗口 200000、最大输出 32000、未配置其他压缩窗口，Claude 上述常规路径有效输入 180000、warn 147000、auto compact 167000、blocked 177000。上述是客户端估算分支，并不保证供应商在任意请求中允许输出 32000 Token；当前输出预留封顶 20000 与请求 max_tokens 的实际关系因模型/接口而异。

## 2. Agent-Kernel 已有能力及明确问题

固定基线源码：
- src/core/context-compact.ts:40/91–140，当前默认 3 JS 字符/Token，并以最近一次 chars/tokens 比例估算整个请求；requestChars 包含消息与已编码工具定义。
- src/core/session-context.ts:455–462，consumed() 用 chars-lastTransientChars 对完整 promptTokens 做校准。分母减去了瞬态附件，分子仍包含附件 Token，口径不同，会在附件较大时放大后续估算。例：基础 30000 字符、附件 15000 字符、完整 promptTokens=15000，在真实密度均为 3 字符/Token 的假设下，旧公式将基础请求估成 15000 而不是 10000 Token；这是代码数学反例，不是实测模型数据。
- 同文件 :546–566，窗口配置减输出预留，再使用比例 trigger/target；无窗口时字符兼容路径。
- 同文件 :583–646，先测基础和请求视图，按需裁旧工具结果、摘要、应急裁剪和瞬态剔除。
- src/model/llm.ts:116–127，真正请求的 messages/tools/max_tokens 等；:568–584，读取 prompt_tokens、completion_tokens 以及缓存子集字段。
- 保留累计预算、未知 usage 不补零、真实序列化测量、辅助请求计费、明确输入超限才重试和不重跑工具等有效成果。

## 3. 最终实施裁决

### 3.1 模型事实与预算分离

在现有配置及 protocol 层定义小型模型事实/请求预算结构，不建设外部模型目录服务：
- contextWindowTokens：已知物理窗口；autoCompactWindowTokens（可选）是软目标，不能放大物理窗口。
- maxOutputTokens：本次实际发给 provider 的输出上限；业务请求和辅助摘要可不同。
- bytesPerToken：初始估算参数，UTF-8 字节而非 JS UTF-16 length；未知模型先用 3，已知模型可配置并通过真实用量校准。只是估算，不宣称精确或保守上界。
- 已知窗口 W：O 为本次实际输出预留，U=W-O；配置的软窗口 Usoft=min(W,autoCompactWindowTokens)-O。采用 Claude 固定缓冲思想：默认 compactBuffer=min(13000,floor(Usoft*0.10))，warnBuffer=min(20000,floor(Usoft*0.10))，hardMargin=min(3000,floor(U*0.02))；hardLimit=U-hardMargin；compactAt=min(Usoft-compactBuffer,hardLimit)，warnAt=max(0,compactAt-warnBuffer)。小窗口缓冲随窗口缩小；验证 U/Usoft 正且阈值有效。具体初始参数属本项目设计，非 Claude 原值。不要额外保留重复的 80%/70% 双阈值作为强制压缩门槛；压缩后目标由后续 compact 专章按实际需要设置。
- 不将 Claude 20000 输出预留上限直接照搬：我们的 max_tokens 由配置控制，使用本次实际输出额度，避免预留比实际请求少。若提供者有独立输入/输出窗口约束则按其真实语义适配。
- 未知物理窗口：保留现有字符预算兼容路径，明确非精确窗口，不伪造剩余百分比；仍处理服务端明确溢出。累计 Run Token/费用独立于单次窗口。

### 3.2 真实用量锚点 + 新增内容估算

每次完整业务响应，以实际发送的请求快照和对应 prompt_tokens 建立锚点（model/provider、有效边界、已发送规则/工具/附件版本、消息末端、完整输入估算）。后续相同前缀且只追加消息时，以上次实际输入用量 + 当前新增 assistant/tool/user/attachment 内容估算为基线。输出 usage 若对应实际保留的全部输出内容且 provider 语义明确，可用其作该 assistant 消息估算，否则使用实际保留内容估算（避免重复计算输出/不可见 reasoning）。不再用整个历史乘以最近单次比例。
规则、工具、附件、历史删改或模型切换使请求前缀发生变化时，优先用当前完整请求重新估算；可保留同模型且同口径的真实校准数据，但不沿用旧请求绝对 Token 锚点。压缩提交后重新建立锚点；不跨模型、子 Agent、不同压缩边界或不兼容请求混用。计量所有实际发送内容，不计未发送归档；不以曾经选择过的附件代替实际快照。usage 缺失则保持估算，并在费用统计为 unknown。
轻量实现：在 Context Engine 保存上一成功业务请求快照的计数与稳定身份，不持久化另一份完整历史、不建复杂 token 缓存系统。按实际 provider 请求形状计量 system/messages/tools/attachments 与必要协议开销，区分 HTTP JSON 字节和模型真实 token；精确 count API 可作为 provider 可选能力用于接近上限/诊断，不强制每 Step 增加网络请求。先采用本地估算和已有 usage，依据实测再优化。

### 3.3 请求准入

统一读取最终组装视图 -> 计算本次输入预算及四级状态 ok/warn/compact/blocked -> 正常直接发，warn 可提示/限大结果，compact 按后续 Microcompact/Auto Compact 专章处理 -> 必要恢复附件 -> 重新测量 -> 硬限制仍超出则按有界恢复策略停止当前超限请求。不得为达到估算目标删除必要用户规则和未消费工具结果。服务端明确输入超限才进入 Reactive Compact；一次逻辑 Step 的有限重试不重跑工具。模型输出截断与上下文溢出分别处理。预计算压缩暂不实现，等基础压缩稳定后独立裁决。

### 3.4 观测与验收

复用现有 stats/usage，增加必要字段：估算输入、真实输入（可未知）、模型物理/有效窗口、输出预留、warn/compact/hardLimit、各类实际附件及压缩前后用量、估算与真实的误差。普通请求不逐类别发计数网络请求，诊断可按需使用。OpenAI-compatible cached_prompt_tokens 是 prompt_tokens 的子集；Anthropic 适配时归一化输入、cache create/read，不重复计费或计窗口。
测试：中文/英文/代码/emoji、巨大工具 schema、记忆附件出现/移除的校准反例；模型切换及压缩边界变化、缺失 usage、缓存命中不扣窗口、输出预留一致、小窗口四级阈值、同前缀增量估算、系统规则或工具变更重新估算、普通请求无额外 API、已有超限恢复/预算/取消回归。沿用 npm run check、npm run architecture:check、三平台 CI；真实 CLI 长任务评测待完整上下文工程收口后执行。

本次只完成源码研究和实施设计。未修改 src/test、未运行产品/真实模型/三平台测试、未合并 PR。锚点快照、小窗口缓冲公式、完整输出预留和 count API 按需使用是本项目裁决，不是 Claude 原样参数。尚未遍历所有 provider/feature flags；不声称估算准确率已经提升。下一单元：Microcompact 微压缩，研究正常裁剪、缓存边界与原始工具结果恢复。
