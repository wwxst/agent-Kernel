# 专题三 · 上下文工程第二单元：动态上下文组装

- 日期：2026-12-02
- 状态：源码研究及实施裁决；尚未实现、测试。
- 基线：2a8213ad3f1f49a0f51426f3360745d141217a0c，PR #75 open，mergeable=false。
- 上位设计：[JSONL 会话文件系统](topic-03-session-jsonl-spec.md)。不重开 SQLite 选型；GenericAgent 与系统提示词专项冻结。
- 证据：用户资料库 [claude]/01-cli-source-only.zip 中 CLI 2.1.304 发布模块，直接解读压缩 JavaScript。以下行号为该发布模块物理行号，单行可含多函数，不代表官方可维护源码接口。

## 1. Claude 真实请求入口及结构

chunk-dgqfhca9.js:205：主请求入口并行获取默认 system prompt（wx）、userContext（lA）、systemContext（eK）与相关状态，Yq 渲染 system prompt，再以 Wn = {messages, systemPrompt, promptRenderEpoch, modelFacts, userContext, systemContext, canUseTool, toolUseContext, querySource, ...} 交给 Uht。:31 存在另一处同类组装；chunk-4jpq9jfj.js:11 的辅助组装也 Promise.all 获取各块。
chunk-smbjjyps.js:50 的 su() 接收这些输入，调用 :37 fs() 选择上下文表现方式；Ls() 截取当前有效历史，并启动记忆预取。:37 fs() 存在 inline 和 announced 两种表示，bareFork 走特定路径，部分规则可转换成 instructions、context_sections、session_context 等附件，不能断言所有规则在所有配置下一律用 user 或 system 角色发送。
结论：system prompt、项目/用户上下文、额外系统上下文、消息、工具、动态附件先分职责组织，随后适配请求。不是所有内容拼成单个巨大 system prompt，也不是每类信息都对应固定 API 消息角色。

## 2. 缓存与规则

chunk-4b60tdnk.js:792 Kz() 维护按 session id 的 userContext、instructionFiles、memoryFiles 等缓存；eK() 缓存额外 systemContext；lA() 复用 Promise，按条件重新读取；rzo() 调用 $S() 等读取并渲染 CLAUDE.md、项目关联信息及当前日期；Tx() 使缓存失效。项目读取失败的特定重读路径使用 5s/30s/120s 间隔，失败可恢复此前缓存。不要把该参数照搬为所有 I/O 的统一重试。
我们的证据：src/cli.ts:511–519 每次 systemPrompt 回调调用 readProjectInstructions 与 discoverSkills；src/core/session-context.ts:472–475、583–586 每次 prepareRequest 刷新系统提示和瞬态上下文。
裁决：复用现有 AGENTS.md 规则及优先级，不改变冻结的系统提示词文本/语义。把规则读取和技能发现从请求热路径全量扫描改为会话级快照、按 Run/受控文件变更检测失效。能可靠检测变更才复用；外部修改、工具执行后实际变化、项目切换、reset/resume 均可重新验证。首版使用文件元数据及必要重新读取，不建文件监听服务；缺失/删除不能永久保留旧内容。明确规则读取失败，不将不可信记忆提高为项目规则。

## 3. 统一附件入口

chunk-4b60tdnk.js:3334 kIr() 在 Ls(h??[]) 的有效历史基础上收集附件，包含 @文件、MCP 资源、changed_files、nested_memory、dynamic_skill、skill_listing、plan_mode、todo_reminders、agent_listing_delta、diagnostics、unified_tasks、async_hook_responses、memory_update、token_usage 等。根据主/子 Agent、查询类型、工具及功能开关决定启用，多个任务 Promise.all；局部使用 1000ms AbortController（不是所有附件全局硬超时），$d() 包装失败与耗时；SIr() 去除重复 nested/withheld memory。:3341 Hwe() 把结果变成附件消息。
真实调用：chunk-3s96qz8g.js:21 在输入处理调用 Hwe()，部分仅收集输入 mentions；chunk-smbjjyps.js:50 在工具结果后调用 Hwe(null, ... [...q,...J,...Je] ...)，追加新附件后进入下一轮。不是只有用户每轮开始时收集，也不是每个 provider 每轮强制启用全部类型。
裁决：在 SessionContext 重构后的 Context Engine 内设置一个附件收集函数，宿主按需提供现有能力，不建立独立插件平台或总线。初版职责包含项目规则/技能目录的快照或变化、已读取文件的有效引用/必要恢复、Todo、后台任务和子 Agent 的真实状态、记忆索引/召回附件接入点。无当前产品需求的 IDE/MCP/团队/其他实验性附件不提前实现；已有工具结果不是重复的附件。

## 4. 技能与记忆的按需注入

chunk-4b60tdnk.js:3341 _Dr()/CUn() 对有效历史里的 skill_listing 附件建立 name -> digest 集合，选择尚未出现的名称/摘要版本，并标明 initial/dynamic。技能目录不是所有 SKILL.md 正文；已调用技能正文的恢复另见 :2664 Alr()。现有 src/model/skills.ts:638 discoverSkills、:725 skillsPrompt 支持发现和目录；现有按需 read 保留，不开发 GenericAgent 自动进化。
裁决：先加载精简目录，变化时更新版本；已加载的技能正文作为已用内容追踪，压缩恢复时按需补入。不盲目把每个 Skill 正文塞进 system；不复制 Claude 对应特定 API 的传输形态。当前 provider 对目录增量是否有明确删除/替换语义须处理，最小实现可用更新后的完整精简目录，不保留冲突旧目录。
chunk-4b60tdnk.js:3341 MEs() 检查 selector、querySource、主/子 Agent、输入和总预算，创建独立取消/预取句柄；LEs() 通过 2000ms deadline 和取消等待，Kho() 消费时再次过滤；:3339 fDr() 从当前 attachment 计算 paths、totalBytes，cDr() 按条件过滤并最多选择 5 条。chunk-smbjjyps.js:50 主循环使用 MEs；DEs() 条件为真时先 LEs 等待并加入初始请求历史；否则在工具之后检查 settledAt/consumedOnIteration，准备好后加入下一轮。退出时 dispose；不是所有召回都同步阻塞，也不是一律不等待。
现有 src/memory/session.ts:558–580 清 selectedFilenames、传 alreadySurfaced、标 surfaced；:413–495 仅把本 Run selectedFilenames 渲染成瞬态 user；src/core/session-context.ts:372–376/384–407 每个 prepare 重建瞬态。跨 Run 已 surfaced 内容可能不再真实存在请求却仍被排除，是明确生命周期设计风险，需回归验证。
裁决：使用当前实际有效附件的身份、版本和预算判断已加载，而非曾经出现过的永久集合。记忆详细选择/取消/提取与 Auto Dream 放第二阶段，不提前实现；保留当前不把记忆提升为 system 规则的语义。对显式回忆/首轮必需信息按需等待；普通预取可在后续 Step 消费，短任务可能无需消费。

## 5. 请求规范化、附件持久化与信任

chunk-4b60tdnk.js:3676 jCs() 根据消息位置处理 attachment，:3680 WC() 对消息和工具相关内容进行进一步请求规范化（含 provider/选项条件）；不能把内部 attachment 原封不动送给所有 API。:2664 Uve()/Clr()/Alr() 单独负责压缩后文件/技能等恢复，后续专章核实。
我们沿用现有 protocol Message 与 provider 请求编码，宿主独立 ContextAttachment，按现有四角色协议渲染，不改变真实 user、assistant、tool 调用配对与 reasoning_content。定义最少字段：type、sourceKey、revision、content，外加需要时的 sourceMessageId/locator。type 表示来源与职责，不授权工具、不提升信任。可再生附件（当前日期、目录、状态等）重新生成；确实进入请求且需要跨进程恢复的附件可以在 JSONL 中保存独立 type=attachment 记录或稳定来源引用，记录它不是用户发言。该扩展遵守 Session Spec 单一日志权威，旧记录保持可读，不另建附件数据库。历史 UI/记忆提取要区分真正用户消息、原始工具证据、派生附件与摘要。已发送附件的精确快照/引用仅记录必要部分；删除/更新后的旧内容不再进入当前有效视图。仅“记过/选过”不等于当前可用。
顺序：冻结当前规则与工具集合 -> 从 JSONL/边界读取有效历史 -> 收集必要动态内容与已就绪预取 -> 根据类型/来源/版本去重并渲染 provider 请求 -> 用实际请求形状计入预算 -> 按需 micro/auto compact -> 恢复必要附件 -> 重新预算/校验 -> 发请求。重试同一未改变请求时复用快照，真实工具执行/上下文变化才刷新；溢出恢复允许重新组装。工具定义、system、历史、附件、输出预留都计预算，不能只测消息正文；具体阈值/估算/缓存控制留下一单元。必要用户要求、规则、未消费 tool result 不得为附件让路。

## 6. 我们的实施裁决

保留 Agent Loop、Tool Registry、AGENTS.md 和 Skills 发现/按需读取的语义及现有压缩校验。重构 SessionContext 的单 messages + pendingTransient 特判，形成一个组装入口与类型明确的有效视图；不新增独立 Agent Loop、上下文服务、向量库、通用调度器或数据库。实现时保持现有依赖方向，cli 装配规则/技能/记忆提供方，core 不 import memory；JSONL transcript 负责证据、Context Engine 负责请求。必要时把现有 session-context.ts 内职责拆为少量文件，避免预设大框架。
测试：规则及技能未变不重复扫描、修改/删除后更新、主/子 Agent 隔离、附件版本/压缩恢复/跨 Run、预取迟到/取消不污染后续任务、显式回忆、协议配对与 reasoning_content、历史/请求不混淆、完整预算计量、模型重试不重复执行工具。使用现有 harness、npm run check、architecture:check，完整上下文完成后做真实 CLI 长任务测试。
本次静态研究与设计，没有修改 src/test、运行产品或真实模型、合并 PR。新版实际入口/附件/召回条件已直接定位，但所有 feature flag、WC 的全部 provider 序列化与 cache marker 路径未逐一核实；下一项专研 Token 计算、窗口与预算。上述 ContextAttachment 最小结构、快照刷新、独立附件记录及阶段性采用范围是本项目设计，不是 Claude 原始类型的逐字段复制。
