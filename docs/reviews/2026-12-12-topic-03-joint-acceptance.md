# 专题三联合验收（K）：上下文工程 + 记忆工程

> 记录时间：2026-12-12 · 类型：本地可复现验收记录（不是规格，也不冒充真实模型效果）·
> 验收对象：PR #80 `refactor/context-memory-integration`，提交 `796190f` 之后的本轮收口与缺口补齐。

## 1. 结论

| 项目 | 结果 |
| --- | --- |
| 硬可靠性断言 | **全部通过**（下表逐项对应真实测试） |
| 全量确定性测试 | 1299 个测试 / 1281 通过 / 0 失败 / 18 跳过 |
| 类型检查 | `tsc --noEmit`（strict）通过 |
| 架构边界 | `npm run architecture:check` 通过：51 个源文件、184 条内部依赖 |
| 评测自检 | `npm run eval:check` 22/22 通过（不调用模型） |
| 三平台 CI | Windows / Linux / macOS 的 Typecheck and Tests 全绿（含本轮之前的基线提交） |
| 真实模型专项 | **未执行**（需付费模型与显式授权）；本记录不宣称真实质量或成本结论 |

真实模型对照、长会话真实压缩效果、记忆选择准确率与费用，仍属于待授权专项；下文所有结论都只覆盖脚本化 ChatClient、真实临时文件、真实 Session JSONL 与真实子进程。

## 2. 验收矩阵逐项证据

### 2.1 上下文工程（总体 Spec §6）

| 验收面 | 证据（测试文件与用例） |
| --- | --- |
| 历史与恢复 | `test/session-jsonl.test.mjs`（新建/多 Run/跨进程 resume/尾行损坏/不可恢复边界/原文可读/子 Agent 隔离）、`test/manualcompact.test.mjs`（两向部分压缩 + 跨进程恢复一致）、`test/autocompact.test.mjs`（多次压缩取最后有效边界） |
| 执行可靠性 | `test/tool-executor.test.mjs`（乱序完成原序回灌、每下标最多结算一次、取消补 not run、清理未确认优先）、`test/tool-cancellation.test.mjs`（Run 级取消不污染 Session、调用级信号停进程树）、`test/tool-hooks.test.mjs`（前置 fail-closed、后置 fail-open、等待上限） |
| 组装与附件 | `test/context-engine.test.mjs`（sourceKey+revision 去重/替换/失效、四阶段生命周期按逻辑请求结算、迟到/取消不交付、附件追加末尾不改前缀）、`test/transient-context.test.mjs`（记忆注入位置、预算丢弃、重试复用） |
| Token 与缓存 | `test/context-engine.test.mjs`（UTF-8 字节口径、同前缀真实用量锚点、附件差额、模型/规则/工具/压缩失效、未知窗口字符路径、中英代码 emoji） |
| 微压缩 | `test/microcompact.test.mjs`（未消费/近期 5 个受保护、净收益门槛、原文引用、重复恢复幂等、无额外模型请求、两刀从完整原文生成） |
| 三种摘要压缩 | `test/autocompact.test.mjs`（不到线不压、covered 必须真送进摘要输入、失败不折叠冒充、fsync 未确认停止写入）、`test/manualcompact.test.mjs`（不伪造 Run、自定义要求、双向范围、from 锚点组边界、独立计费、取消分层）、`test/context-compact.test.mjs`（Reactive：明确输入超限才恢复、一次 Step 一次重发、压不动就明确失败） |
| 压缩后恢复（运行态） | `test/cli.test.mjs`「压缩后恢复：真实 Todo 与后台任务快照在压缩后的请求里，且不消耗输出游标」+「没有发生压缩时不重复注入运行态」 |
| 压缩后恢复（可选） | `test/context-recovery.test.mjs`（共享预算 min(50K, usable×20%)、未知窗口字符路径、UTF-8 单项裁剪、最近优先/超预算跳过原因、恢复块只读声明）+ `test/cli.test.mjs`「最近读取文件与已读技能正文在压缩后按预算重新注入」+「压缩之后才读取的内容不重复恢复」+「子 Agent 结果按只读快照恢复且不重跑」 |
| 三种压缩共用恢复 | `src/core/session-context.ts` 统一 `compactHistory()` 之后的请求由 `runtimeAttachments()` 按 `compactionStats.compactions` 注入（Auto/Manual/Reactive 同路径），只恢复压缩前证据、不重跑工具 |
| 主动熔断与可靠性 | `test/context-compact.test.mjs`（连续失败三次熔断、快速回填第三次在摘要前拦截）、`test/autocompact.test.mjs`（快速回填按业务批次清零） |
| 完整装配 | `test/cli.test.mjs`（真实子进程 + 假 HTTP 端点：`/compact`、`/compact up_to`、`Ctrl+S` 锚点解析、`/dream`、`/forget-session`、`--resume`、退出 flush、`/reset`）、`test/tui.test.mjs`（`Ctrl+T`、`Ctrl+S` 选择流、主视图只追加） |
| 回归与 CI | `npm run check`、`npm run architecture:check`、`npm run eval:check`，以及 GitHub Actions 的 Windows/Linux/macOS 三平台作业 |

### 2.2 记忆工程（第二阶段 Spec §7）

| 验收域 | 证据 |
| --- | --- |
| 文件及分类 | `test/memory-store.test.mjs`（索引排序/截断/双向重建、主题读写、frontmatter、有界 I/O、`.dirty`）、`test/memory-security.test.mjs`（路径逃逸、符号链接、秘密/控制字符、大小上限）、`test/memory-generation.test.mjs`（代数推进与旧代数拒绝） |
| 召回 | `test/memory-context.test.mjs`（无候选不调用、manifest 校验、≤5、超时/非法输出降级、词法兜底、8KB/33KB 预算、外部更新/删除立即生效、32KB 额度只在 consumed 扣） |
| 预取 | `test/memory-context.test.mjs`「预取」5 条：普通任务不等待、显式依赖最多 2 秒、5 秒总期限后不交付、取消不交付也不触发兜底、上一轮迟到结果不串轮；另有附件 revision 不变 |
| 证据及游标 | `test/memory-context.test.mjs`「审阅游标」2 条（skip 推进 skipped-no-evidence、真正成功才推进 reviewed）+ `test/memory-outbox.test.mjs`（指纹门禁、A 崩溃 B 恢复只写一次、损坏隔离、终态清正文） |
| 并发与删除 | `test/memory-store.test.mjs`（来源元数据、会话删除准入、损坏删除记录整体失效）、`test/memory-context.test.mjs`（用户 forget 后排队 job 不复活、删除后不能作为来源复活）、`test/memory-generation.test.mjs`（跨 Store 并发线性顺序） |
| Dream | `test/memory-context.test.mjs` 自动 Dream 5 条（默认关闭、完整门槛与不重跑、少于 5 个会话不运行、10 分钟扫描节流、失败冷却与连续失败暂停）+ 锁回收 3 条 + 历史来源许可（已删除会话不进 `history_search`/`history_read`）+ `test/memory-outbox.test.mjs` Dream 4 条 + `test/cli.test.mjs`（`/dream` 不进任务路径） |
| 后台记忆写入的版本保护与去重 | `test/memory-tools.test.mjs`「主模式覆盖/删除已有主题也必须真实读过；精确重复只是 no-op」+ Extractor 读后写/删除后不复活 + `test/memory-generation.test.mjs`（跨 Store 并发线性顺序） + `test/memory-outbox.test.mjs`（SIGKILL 恢复不重放） |
| GC | `test/memory-context.test.mjs` 安全 GC 2 条（只删已授权或过期，跳过当前/被引用/活锁/未授权；未配置保留期不删任何会话）+ 显式删除 2 条（引用拒绝、当前会话/活锁拒绝） |
| 整体装配 | `test/memory-lifecycle.test.mjs`（CLI/TUI 开关、初始化失败、注入位置、`/reset`、退出 flush、真实子进程 SIGKILL 恢复）、`test/cli.test.mjs`（`/forget-session`、记忆关闭时明确说明） |

## 3. 本轮补齐的缺陷与缺口

| 问题 | 处置 | 证据 |
| --- | --- | --- |
| D3 `from` 压缩锚点落在完整可移除组中间时，会写出恢复扫描整条拒绝的边界（内存视图切换、磁盘视图不切） | 在花摘要请求之前拒绝，要求选择合法边界 | `test/manualcompact.test.mjs`「from 锚点落在组中间」 |
| 压缩后运行态恢复只有单元级快照测试，没有真实装配证据 | 新增两条端到端用例：压缩后附件真实进入请求、不消耗输出游标；没压缩时不注入 | `test/cli.test.mjs`「压缩后恢复」2 条 |
| Post-Compact Recovery Spec §2.1/2.2/2.4 可选恢复缺失（最近文件 / 已用技能 / 子 Agent 结果） | 以成功 `read` / 完成的 `run_subagent` 为证据，共享 `min(50K, usable×20%)` 字节预算；三类只在压缩前证据、按最近优先，子 Agent 不重跑 | `src/core/context-recovery.ts` + `src/cli.ts runtimeAttachments()` + `test/context-recovery.test.mjs` + `test/cli.test.mjs` 5 条 |
| `.dream-lock` 崩溃后永不回收，永久挡住后续 Dream | 仅同主机 PID 证明 ESRCH 才回收并重试一次；活锁/损坏锁保留现场并如实报忙；回收前复核 token | `src/memory/dream.ts acquireDreamLock()` + `test/memory-context.test.mjs` Dream 锁 3 条 |
| 自动 Dream 缺少原定的「至少 5 个其他真实变动会话 + 10 分钟扫描节流」，且完成时间被误用成扫描上界 | 有界扫描只数冻结上界之后有真实 `run-started` 的其他会话；扫描节流 10 分钟、超限跳过；`scannedThrough` 记冻结上界并与完成时间分离 | `src/memory/session.ts` + `src/memory/dream.ts` + `test/memory-context.test.mjs` 自动 Dream 5 条 |
| Dream 历史工具可读回已被显式删除的会话 | `history_search` / `history_read` 用 Store 的删除登记过滤来源；清单读不出时整次 Dream 明确失败（fail-closed），不按无来源处理 | `src/memory/dream.ts createDreamHistoryTools()` + `test/memory-context.test.mjs` 删除来源用例 |
| Spec §3.1「读过目标 revision 才能覆盖/删除，main 也不例外」未落实；完全一致重复仍刷新时间/代数 | Store 在精确重复时返回 `unchanged` no-op；覆盖/删除已有主题统一要求 `expectedRevision`；工具层把 ok/false 折入 `effective` 统计 | `src/memory/store.ts` + `src/memory/tools.ts` + `test/memory-tools.test.mjs`「主模式也要读后写」 |
| 文档仍把 TUI 历史选取、自动 Dream、GC 写成未实现 | 更新 README、architecture、auto-memory、ADR-0038、configuration、AGENTS 与行为契约索引 | 本仓库文档 diff |

## 4. 已知边界（未覆盖，明确列出）

- **真实模型专项未执行**：没有付费 A/B、没有长会话真实压缩成功率、没有记忆选择/抽取准确率与长期误写率、没有真实费用对照。本记录只证明代码与本地可靠性。
- **压缩后的可选恢复只恢复压缩前捕获、且不在保留消息里的证据**：最近文件、已用技能正文与子 Agent 完成报告按共享预算裁剪；压缩后重新读取/委派的内容已在保留消息中，不再重复注入。文件只在会话内跟踪（不跨进程重建已读证据），需要旧原文时仍由模型用 `read` / `glob` / `grep` 重取；这不等于用户新指令，恢复块显式标注只读。
- eval 直接装配 Agent，不接记忆层；`eval:check` 只验证任务初始断言会失败，不证明记忆能力。
- Outbox 没有跨模型/磁盘的绝对 exactly-once；扫描不完整、外部写入、损坏主题会让恢复放弃（`uncertain`/`baselineInvalid`）。
- 锁与 revision 只保护愿意走 Store 的写者；4KB 之后的 revision 变化检测不到。
- Windows 目录 fsync 不可用：进程崩溃恢复不受影响，断电持久性弱于 POSIX。
- 60 秒 Extractor 仍可能被 15 秒退出截断；每个 job 最多 3 次有成本启动，之后 `exhausted`。
- 语义摘要与记忆合并的正确性无法由格式校验证明；原文与原始历史始终可查，效果需要真实任务评测裁决。
- 真机终端验收（Windows CLI `--details`、主视图原生鼠标滚轮/文本选中）另行执行，不用假终端测试冒充。

## 5. 复现命令

~~~bash
npm run check
npm run architecture:check
npm run eval:check
~~~

三平台 CI 由 GitHub Actions 在 push 后自动运行，不需要 API Key。
