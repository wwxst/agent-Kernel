# AGENTS.md

agent-Kernel 的文档分工很简单：`README.md` 讲项目是什么和怎么开始；`docs/` 讲当前实现和设计；`AGENTS.md` 讲 AI / 开发者怎么改；`CODING_STANDARDS.md` 讲代码规范；`docs/adr/` 记录为什么这样设计；`eval/` 记录 Agent 实际能力。

agent-Kernel 是一个最小 coding agent：模型说话，内核把工具调用跑掉，把结果发回去。
给人看的介绍在 [README.md](./README.md)，领域词汇在 [GLOSSARY.md](./GLOSSARY.md)。
**规范本体在 [CODING_STANDARDS.md](./CODING_STANDARDS.md)：写或改 `src/`、`test/` 之前先读它**（注释、模块形状、命名、错误处理、防御性编程、测试、提交）。

## 命令

| 命令 | 用途 |
| --- | --- |
| `npm test` | 全部测试，不需要 API Key、不联网 |
| `npm run typecheck` | `tsc --noEmit`（strict） |
| `npm run check` | 上面两个一起跑：提交前跑这个 |
| `npm run architecture:check` | 检查 `src/` 模块依赖方向，不需要 API Key |
| `npm run worktree -- create <branch> [base]` | 创建独立分支和工作区；默认基于当前 HEAD |
| `npm run worktree -- list` | 查看所有 Worktree |
| `npm run worktree -- remove <branch>` | 删除干净的工作区，保留分支；有本地文件或特殊索引标记时拒绝删除 |
| `npm run agent -- "<task>"` | 真跑一次，需要 `.env` |
| `npm run agent -- --cwd <dir> "<task>"` | 工作区指向别的目录（等于先 `cd` 再启动），项目本身不用复制过去；优先于 `WORKDIR` |
| `npm link` → `agent --tui` | 装一次全局命令（同时注册 `agent` 与 `agent-kernel`），之后在任意目录直接开；工作区 = 当前目录，`.env` 从本仓库读（入口 `bin/agent.mjs`） |
| `npm run agent --` | 不带任务：直接进全屏 TUI（唯一交互界面）；`--repl` 已移除，传入会报错 |
| `npm run agent -- --tui ["<task>"]` | TUI：主视图在主屏就地追加（历史留在 Shell scrollback），`Ctrl+T` 进 transcript 整屏视图回看历史；不捕获鼠标；非 TTY 普通文本输出，`AGENT_TUI_COLOR=mono/full` 控制层次配色，`AGENT_TUI_THEME=dark/light/ansi` 选配色方案；需 `.env` |
| `npm run eval` | 评测集：20 个真实小任务，记录成功率/请求数/工具调用/token/耗时；需要 `.env`，会花钱 |
| `npm run eval:check` | 评测自检：不调用模型，验证每个任务初始状态确实会断言失败 |
| `npm run eval:summary` | 汇总最近 3 轮同一评测套件、模型和 Commit 的完整评测；`-- 5` 指定轮数。只读 `eval/results/`，不花钱 |
| `npm run eval:cross-day -- --date <YYYY-MM-DD>` | 跨天评测：在固定 commit `eac798d`（tag `stability-2026-11-05-prompt-v2`）上跑 3 轮，按日期归档；需要 `.env` |

**任务参数是多行文本时，别走 `npm run`。** Windows 上 npm 经 `cmd.exe` 转发参数，内容会断在第一个换行处，而且不报错 —— 模型只收到第一行，看起来像它没听懂你的要求。多行任务直接跑入口：

```bash
node --env-file-if-exists=.env src/cli.ts "<多行任务>"
```

`cli.ts` 的 `parseArgs` 是按 argv 数组拼接的，本身支持多行；截断只发生在 npm 这一层，绕过它即可。

## 代码地图

`src/` 按职责分八层：`protocol/`（类型与错误，处在依赖图最底层）、`core/`（循环与调度）、`tools/`（给模型的工具：文件与 shell）、`model/`（跟模型打交道：请求与系统提示）、`ui/`（终端展示）、`memory/`（Auto Memory：项目级存储、选择、注入、抽取与生命周期）、`session/`（JSONL 会话日志、writer / reader / 恢复）、`project/`（项目身份路径）。`cli.ts` 留在根目录，是唯一的组装入口 —— 看目录名就知道那堆文件管什么，不用点进去。

**这张表只说「这个文件大概负责什么」，用来找地方。** 某个文件里到底有哪些类、函数、接口、常量、逻辑区域，打开该文件看它开头的文件头 —— 那里是唯一权威。两边不写同一份内容：这里写细了，改一次函数就要改两个地方，忘一个就互相矛盾。

| 文件 | 大概负责什么 |
| --- | --- |
| `src/protocol/types.ts` | 协议词汇：消息、工具、工具调用、token 用量的类型 |
| `src/protocol/chat-request.ts` | 请求发送与窗口测量共用的工具编码和默认输出额度 |
| `src/protocol/errors.ts` | 所有错误的类型，以及「把意外说成一句话」的文案兜底 |
| `src/core/agent.ts` | **Core**：agent loop、消息顺序、请求与工具预算、会话生命周期与用量记账；`compact()` 手动压缩入口（执行互斥、独立取消、独立计费） |
| `src/core/run-state.ts` | 一次 Run 的状态、用量、回复和重复工具批次判定 |
| `src/core/session-context.ts` | 当前 Transcript、请求准入、Microcompact（候选/净收益/存档/独立记录/视图切换）、统一语义压缩（Auto/Manual 共用、自定义要求、up_to/from 部分历史、摘要位置）、摘要提交与上下文超限恢复 |
| `src/core/default-system-prompt.ts` | Agent 的默认系统提示 |
| `src/core/context-compact.ts` | 上下文压缩的纯计算：请求体积与 token 估算、工具结果预览、微压缩保护窗口与工具类别、可移除历史段切分、摘要提示词与合格性检查 |
| `src/core/context-archive.ts` | 有损压缩前保存原文，返回可供 `read` 使用的绝对路径 |
| `src/core/context-budget.ts` | 窗口预算：warn/compact/hard 三条线、字符兼容路径与四级状态 |
| `src/core/context-attachments.ts` | 动态附件：sourceKey+revision 去重/替换/失效、阶段与渲染 |
| `src/core/context-recovery.ts` | 压缩后可选恢复的共享预算与纯选择：最近文件/技能/子 Agent 结果的按窗口裁剪与最近优先 |
| `src/core/context-anchor.ts` | 同前缀真实用量锚点：只覆盖持久 Transcript 的前缀指纹、附件字节单列、失效边界 |
| `src/core/tool-executor.ts` | 一批已准入调用的执行协调：有界并发、独占屏障、按原始顺序收敛、取消信号、进度限频、累计输出上限 |
| `src/core/tool-registry.ts` | 工具注册表：查工具、校验 Schema 与参数边界、执行、把失败折成 `ERROR` 文本、给结果封顶并存档；围着执行触发三个 Hook 事件 |
| `src/core/tool-hooks.ts` | 工具执行的三个扩展事件（`PreToolUse` / `PostToolUse` / `PostToolUseFailure`）：登记顺序、阻止、故障隔离、等待上限与并发声明 |
| `src/core/tool-log.ts` | 第一个真实 Hook 用户：每次调用追加一行 JSON 到 `AGENT_TOOL_LOG` 指定的文件 |
| `src/core/tool-result-status.ts` | 判断一次工具结果算不算失败，给 CLI / TUI 上色用 |
| `src/tools/todo.ts` | TodoWrite：校验和更新会话内任务计划，对模型提供 `todo_write` 工具 |
| `src/tools/subagent.ts` | 委派：两种子 Agent 角色（只读调查 / 可写执行）的工具与系统提示、`run_subagent` 工具、参数校验与结果排版；只依赖 `protocol/`，不 import `Agent` |
| `src/tools/workspace.ts` | 给模型的文件与 shell 工具：读写改、搜索、跑命令（含后台任务） |
| `src/tools/grep-worker.ts` | `grep` 的正则匹配放独立线程跑，好让主线程能超时打断 |
| `src/model/llm.ts` | 跟模型服务说话：发请求、收流式响应、解析用量 |
| `src/model/project-instructions.ts` | 读项目里的 `AGENTS.md`，塞进系统提示 |
| `src/model/skills.ts` | 技能目录：扫两级 `.agents/skills`、解析 `SKILL.md` 元数据、拼出系统提示里那段目录；只给位置，正文由模型自己 `read` |
| `src/model/context-snapshot.ts` | 规则/技能目录的会话级快照：元数据未变返回 undefined，变化才刷新 |
| `src/ui/tui.ts` | 全屏终端界面：主视图、transcript 视图（含 `Ctrl+S` 历史选取）、工具活动的分层展示 |
| `src/ui/tui-image.ts` | 把读到的图片变成终端里看得懂的文字缩略图 |
| `src/ui/tui-mood.ts` | 状态栏那几句中英文角色台词 |
| `src/ui/cli-presenter.ts` | 非 TUI 的纯文本输出：阶段、台词、日志展开 |
| `src/ui/prompt-history.ts` | 输入历史：一行一条落盘，跨进程还在 |
| `src/ui/file-index.ts` | `@` 补全用的工作区文件清单 |
| `src/ui/text.ts` | 把控制字符变成看得见的转义，防止终端被搞乱 |
| `src/protocol/session.ts` | 会话Recorder窄缝：Core 只依赖它，不认识 session 实现 |
| `src/session/transcript.ts` | JSONL 记录、串行批量 writer、读取与视图重建 |
| `src/session/session.ts` | 会话生命周期、恢复、独占锁与 CLI 接线 |
| `src/session/paths.ts` | 会话目录解析 |
| `src/session/lock.ts` | 单写者独占锁 |
| `src/project/paths.ts` | 共享项目身份与路径工具 |
| `src/cli.ts` | 组装入口：命令行参数 / 环境变量 → CLI 或 TUI |
| `bin/agent.mjs` | `npm link` 后的全局命令入口：加载 `.env`，交给 `cli.ts` |

`src/memory/`：Auto Memory 的项目级存储与生命周期（含显式 `/dream` 的有界整理、自动 Dream 的有界触发、显式会话删除与安全 GC）。`types.ts` 数据形状，`paths.ts` 项目身份与目录解析，`store.ts` 主题/索引/锁/revision/snapshot/来源引用/会话删除保护，`redact.ts` 秘密模式，`outbox.ts` 持久化 job/claim 与 FIFO 恢复，`context.ts` 选择与请求注入渲染，`tools.ts` 四个 memory 工具，`extractor.ts` Run 后受限抽取（含失败分类），`dream.ts` 显式整理的锁/状态/只读历史工具，`session.ts` 生命周期、异步预取、审阅游标与单飞行调度。只有 `cli.ts` 装配它，`core/` 不 import `memory/`。

依赖方向：`cli` → `core` / `tools` / `model` / `ui` / `memory` / `session` / `project` / `protocol`；`core`、`tools`、`model` → `protocol`；`memory` → `project` / `core` / `session`（Dream 只读历史）/ `protocol`；`session` → `project` / `protocol`；`project` 只依赖 Node 内置；`ui` → `core`（统计类型与工具失败判断）、`protocol`。`protocol` 是叶子；`core` 不认识 `tools`，也不认识 `ui`，更不认识任何权限策略（只有完全访问，工具直接执行）；`core`/`tools`/`model`/`ui` 都不认识 `memory`。

## 测试放哪

每个外部接口一处缝，重构不该让任何用例变红：

- `Agent.run`（用 `test/support/harness.mjs` 里的脚本化 `ChatClient`）：消息顺序、id 配对、三个预算、无进展循环检测（连续相同批次停止且配对完整、结果变化时继续、按 Run 重算）、最后一步、会话生命周期（多 Run、预算按 Run 重算）、取消、token 统计、system 提示动态刷新、`onRequestStart` / `onToolCall` / `onToolResult` 的顺序，以及压缩发生在工具结果被消费之后而不是之前。
- `test/background-wait.test.mjs`：后台等待这条链的真实装配（真实 Workspace + 真实 shell + 真实 `createWorkspaceTools` / `ToolRegistry` / `Agent`，只有模型是假的）—— `wait: 0` 立即返回不构成等待、重复轮询仍被拦下；真的等到预算用完且没有新输出时才豁免；拿到新输出与任务已结束都不豁免；一批里混进普通工具时整批不豁免；整批都在等待时才继续；有效等待不绕过 `maxSteps`；等待期间取消及时结束且 assistant / tool 配对完整。
- `test/context-recovery.test.mjs`：压缩后可选恢复的纯计算缝 —— 共享预算按窗口收缩/未知窗口字符路径、单项 UTF-8 裁剪不让大文件顶回压缩线、最近优先/超预算跳过并写明原因、恢复块只读声明。端到端证据在 `test/cli.test.mjs`。
- `test/context-compact.test.mjs`：上下文压缩这一层 —— 短对话不压、工具定义计入体积、字符路径与 token 路径分开、最新批次完整、旧结果先裁、两刀之后引用仍指向完整原文、超大结果先存档再预览、存档失败不做有损替换、没省下空间或存档后立刻取消时回滚刚写的存档、提交阶段抛异常时全不提交且清单与磁盘文件一致、旧轮次与单轮多步都能折叠、压缩后 system 里留下可读的存档清单、摘要以 system 之后的一条 user 消息承载（不进 system、不被当成用户轮次）、多次压缩是替换而非追加、摘要为空/不合格/失败/取消都不提交、失败配额按 Run 重算（不会永久关闭压缩）、摘要花掉预算后不再发业务请求、取消时用量只记一次、摘要请求不带工具且单独计数、摘要请求按**序列化后的真实体积**裁剪（转义密集的历史缩短后仍能发出、原文仍可读回）、摘要输出上限以 `max_tokens` 真正作用于请求（字符路径不发 `max_tokens`）、输出预留为 0 时摘要长度下限仍容得下合法摘要结构、连最小合法摘要都装不下时不发请求并明确失败、`reasoning_content` 不被删、溢出只恢复一次且不重跑工具、服务端明确输入超限才恢复且摘要写不出时不折叠冒充、Reactive 写 `trigger=reactive`、连续失败三次熔断、第三次快速回填在摘要前拦截、压缩后仍装不下的请求不再发送、两个 Agent 互不影响、长任务回放后配对完整且目标仍在。摘要请求的假答复由 `test/support/harness.mjs` 的 `CANNED_SUMMARY` 提供，不消耗脚本项。
- `test/autocompact.test.mjs`：D2 Auto Compact 走**真实 Session JSONL + Agent + 假模型链路** —— 不到压缩线或 Microcompact 足够时不发摘要请求；越线后写 `compact_boundary`，摘要请求无工具、usage 独立、原始记录不变；已知窗口的完整长中文约束/工具参数中段进入摘要输入，装不下时按整组省略并标出 JSONL 位置；输入溢出与输出纠正共用四次请求上限、省略数只增不减；`covered` 必须真的送进摘要输入（禁止虚假覆盖）；候选和附件仍顶到压缩线、摘要失败、追加前取消、源视图变化、写失败都不切视图；模型摘要失败时不靠确定性折叠提交（持久化会话里折叠不冒充语义边界）；确认后取消保留边界；fsync 未确认时停止写入并保留锁，由重开扫描裁决；恢复只取最后一条有效边界、重开后还能再压缩且旧摘要被合并；非法或未来引用整条跳过。
- `test/tool-executor.test.mjs`：一批调用怎么一起跑 —— 独占工具串行、并发安全组乱序完成仍按原始顺序提交、
  并发上限 1/2/4 的真实峰值、独占屏障先 drain 再独跑、取消后不再启动且补齐 not run、运行中取消保留真实结果、
  清理未确认立刻停准入并补 not run、每个下标最多结算一次、宿主 `onResult` 抛错不把批次挂死、
  进度限频/裁剪（含代理对安全截断）与观察者异常隔离、累计输出封顶且不同原文摘要不同、
  `invocationId` 跨批次唯一、内置工具把真实 callId 交回观察者。CI 在 Windows/Linux/macOS 都跑。
- `test/tool-cancellation.test.mjs`：取消的分层与后果 —— `cancelRun()` 只取消当前 Run（Session 信号不被污染，
  同一 Agent 还能再跑一轮）、等待队列里的调用不启动、Session 取消仍沿子信号传播、每次 Run 的工具信号都是新的子信号、
  调用级信号能停掉前台 shell 的进程树、`run_subagent` 把调用信号交给子 Agent、观察者在 `onToolCall` 里取消时不计工具额度。
- `test/tool-streaming-gate.test.mjs`：流式与批次边界 —— 增量里已有可解析的完整 `tool_call` 也不提前执行；
  一批没收敛前不发下一次模型请求，且结果按原始顺序进入下一次请求。
- `test/manualcompact.test.mjs`：D3 Manual Compact 走**真实 Session JSONL + Agent + 假模型链路** —— 低于 auto 线也能压且不伪造 Run（不写 run-started、不增 runs/requests）；空/极短历史不发请求并说明原因；自定义要求进入摘要请求但不进 system、不残留到下一次；`up_to` 保留锚点及其后、`from` 保留锚点之前，摘要落在被替换段起点且跨进程恢复一致；非法/过期锚点、`from` 锚点落在组中间、以及「锚点已是最后一条」的 `from` 都拒绝且不花请求；当前任务与完整工具组受保护、原始 JSONL 不改；任务进行中拒绝压缩、结束后可执行；取消（摘要请求返回前/提交前）不提交、提交后取消保留边界、取消后会话仍可用；写失败不提交；整段重压是替换而非追加、恢复只剩最后一份摘要；`from` 之后再用 `up_to` 合并旧摘要成一份；两次 `from` 覆盖互不重叠的段时两份摘要都保留且恢复无诊断；真实摘要 usage 独立累加进会话账单、不增加业务请求数；预算耗尽后仍允许手动压缩。
- `test/cli.test.mjs` 的 `/compact` 用例守着真实装配：命令不进任务路径（不出现 `you: /compact`）、`/compactFoo` 仍是普通任务、自定义要求进入摘要请求、`/compact up_to <uuid>` 把稳定锚点交给 Agent、非法方向按普通任务处理、自上而下的统计行单独列出摘要请求。
- `ToolRegistry`：Schema 注册校验（含拒绝没实现的关键字、用错类型的关键字、不合法约束）、参数类型/整数/枚举/
  范围/长度/条数/`additionalProperties`、参数大小与嵌套深度上限、未知工具、坏 JSON，
  以及每个失败分支都折成文本；声明了 `strictArguments` 的工具会拒绝未声明的参数（默认仍忽略，`shell` 靠这一点让
  Worker 包装层吞掉 `background`）；结果封顶时附原文摘要与存档路径（无存档器/存档失败都明说）；
  进程树清理未确认仍抛 `ProcessCleanupError`。
- `ToolHooks`（`test/tool-hooks.test.mjs`）：三个事件的时机与顺序、前置 Hook 阻止执行且异常时 fail-closed、后置 Hook 抛错不影响工具结果、Hook 拿到副本、九个工作区工具全部经过同一个入口、前置/后置等待超时（含同步阻塞的迟到答复）、超时与失败的计数分开、取消后不再跑后续观察 Hook、并发声明默认关闭。新增工具不需要在这里加用例 —— 它们走的是同一个 `execute`。
- `test/tool-log.test.mjs`：内置的工具调用日志 Hook —— 成功/失败各一行（`shell` 非零退出算失败）、超长截断、写失败只提醒一次、被拦下的调用不留记录。
- `test/memory-store.test.mjs` / `memory-security.test.mjs` / `memory-context.test.mjs` / `memory-tools.test.mjs` / `memory-extractor.test.mjs` / `memory-lifecycle.test.mjs` / `test/memory-outbox.test.mjs`：Auto Memory 这一层的缝 —— 项目身份与 worktree 共享、覆盖目录必须在工作区外、索引与主题上限、frontmatter 与损坏跳过、原子写、锁与 revision、符号链接/路径逃逸/秘密/harness 标签拒绝、选择器与 8KB/33KB 注入预算、四个工具的读后写纪律（main 与 Extractor 一致）、精确重复 save 的 `unchanged` no-op 与 ops.noops 记账、Extractor 的预算与失败 Run 证据规则、CLI/TUI 的开关/注入位置/`/reset`/退出 flush；Outbox 的指纹/FIFO/配额/claim/损坏隔离/终态清正文，以及真实 CLI 子进程在抽取请求中或保存成功后 SIGKILL、下一次启动恢复或拒绝重放。异步预取（普通任务不阻塞、显式回忆最多 2 秒、5 秒总期限、取消/迟到结果不交付、兜底仍在期限内、附件 revision 不变）、自动 Dream（默认关闭、最小间隔、失败冷却、无新审阅记录不重跑、至少 5 个其他真实业务会话与 10 分钟扫描节流、冻结扫描上界与完成时间分离、失效锁安全回收/活锁不抢占/删除会话不作历史来源）、显式会话删除与安全 GC（活锁/当前会话/记忆来源引用/保留期/损坏状态都跳过，删除后不能作为来源复活）都在 `memory-context.test.mjs`；Store 侧的来源元数据、删除准入与损坏保护在 `memory-store.test.mjs`。`test/transient-context.test.mjs` 守 Core 的注入缝（位置、预算丢弃、重试复用、摘要隔离），`test/tool-log.test.mjs` 守 `memory_*` 只记安全元数据。
- `test/subagent.test.mjs`：委派这一层 —— 参数校验（空任务、超长、非法 mode、默认 explore）、结果格式（完成 / 失败 / 取消 / 预算提示 / 超长截断）、两种角色的工具清单、Worker 的 shell 是否真的只能前台、上下文隔离与「只回一条结果」、子 Agent 的两道预算、失败/取消的委派必须标记 `isError`（Hook 走 `PostToolUseFailure`、工具日志记 `ok:false`）、进程树未确认时必须抛 `ProcessCleanupError`。`cli.test.mjs` 的委派用例守着真实装配：子 Agent 的提示与工具表、`MAX_STEPS` 取较小值、execute 真的改到文件。
- `test/skills.test.mjs`：技能目录这一层 —— 两级发现与同名覆盖、换项目只发现目标项目的技能、坏技能逐个跳过并写明原因、长描述裁剪、控制字符不能伪造出目录项、超预算与超扫描上限都要写明（只说「没读完」，不编剩余数量）、两级共享扫描预算、普通文件与隐藏目录不算技能、条目枚举有上限（1023/1024/1025 三档边界，恰好 1024 条算读完）、两种上限同时触发时两种原因都写出来、目录不存在与「读不了」分开（`ENOENT`/`ENOTDIR` 归 absent，其余 errno 归 unreadable；分类表直接压，端到端用真实 ELOOP 链接验证 errno 保留、不连累另一级、提示里那句原因不带路径）、FIFO 不阻塞、符号链接按设计处理、名称规则、frontmatter 支持的子集（引号、行内注释、块标量、非法 YAML 拒绝、中文与 Emoji）。`cli.test.mjs` 的技能用例守着真实装配：目录进系统提示且不带正文、目录里写的路径真能被 `read` 打开、`--cwd` 换项目、长文件读出来报告截断、增删改后下一轮就更新、三种角色都发现技能且子 Agent 不继承父 Agent 读过的正文。
- `Workspace` 的九个方法：工作区外读写（绝对路径、`../`、符号链接）、有界读取、`read` 的 `offset` / `limit` 行窗口（跨块不切行、CRLF 原样、越界明确报错、可取消）、扫描预算、exit code、`edit` 唯一命中、`glob` 模式、`grep` 正则与 `fixed` 模式（含灾难性回溯必须被超时打断）、`grep` 的 `path` 可以是单个文件、工作区外 shell、取消进程树；Windows taskkill 注入错误、非零退出、卡住时有界结束并显式报告未确认。写/改采用临时文件+rename 原子替换，测试取消前提交、权限保留和 grep 链接换向；不保证父目录 TOCTOU 全部消除。后台任务单独覆盖：立即返回编号、增量输出不重复、exit code 状态、单次 8k 上限与「还有」提示、被切断的多字节字符不变成替换字符、`shell-kill` 后进程真的消失、未知编号报错并列出已知项；`readJobOutput` 的结构化结果区分「立即返回 / 有效等待 / 有新输出 / 已结束」，只有真的等过且没有新输出时 `isWaiting` 才为真。
- `Llm.chat`（对着假 HTTP 端点）：合法响应归一化、非法形状必须报错，不能变成「空成功」；usage 与 `max_tokens`；SSE 流式的正文 / tool_calls 拼装与坏 chunk。
- `test/tui.test.mjs` + `test/tui-image.test.mjs`：主视图只追加（历史留在 scrollback）、`Ctrl+T` transcript 视图、`Ctrl+S` 历史选取（↑/↓ 切换、`u`/`f` 方向、Esc 取消、解析不出稳定 UUID 时留在选择器）、折叠层次、真实提交的 Diff、读图缩略图、状态栏固定完全访问、`Shift+Tab` 不再是快捷键、thinking、颜色、resize、中文宽度、复杂输入与关闭清理；假终端覆盖跨平台，`test/cli-pty.test.mjs` 额外在 Linux PTY 验证真实终端输入、不捕获鼠标与不进备用屏。
- `test/cli.test.mjs`：端到端验证组装 —— 环境变量、退出码、stdout、请求体形状、取消、TUI 布局/命令/统计，且占位 Key 不发请求、SSE 未完成友好提示/去重、HTTP 鉴权分类；`/compact`（含自定义要求与 `up_to|from` 锚点）、`/dream`、`/forget-session` 都是本地命令，不进任务路径；压缩后恢复把真实 Todo 与后台任务状态作为附件重新注入，最近读取文件/已读技能/完成的子 Agent 结果只在压缩前证据、共享字节预算下恢复且不重跑工具，没压缩时不重复注入；循环细节留在单元层。
- `test/context-engine.test.mjs`：窗口预算公式与四级状态、UTF-8 字节口径与同前缀锚点（只覆盖持久历史；模型/规则/工具/压缩/等长改写失效；附件按「本次 − 上次」差额计入估算：相同/变大/变小/移除都不重复计旧附件，工具往返与多轮带附件仍贴合真实用量，真实装配断言 `anchorStats.hits > 0` 而非只看快照存在）、未知窗口按字符预算（中英代码 emoji 各一处）、附件去重/替换/失效/渲染/四阶段生命周期按逻辑请求结算（重试成功只 consumed 一次、耗尽/取消只 dropped 一次、溢出重组结束旧生命周期）、附件追加在末尾不改写稳定前缀且不打断工具配对、规则与技能快照的复用与刷新。
- `test/microcompact.test.mjs`：D1 微压缩走**真实 Session JSONL 链路** —— 短对话不清理、大只读结果清理且原文可读、最近 5 个合格调用受保护、未消费批次永不进入普通候选（请求失败后继续、连续取消、重复 resume 都仍受保护）、跨响应复用 `providerCallId` 不串档、清理后配对与 `reasoning_content` 完整、原始 `tool-result` 前后一字不改、`microcompact` 记录字段与幂等 UUID、原文优先复用 JSONL 记录（不重复存档）、外部存档缺失时安全回退、仍在等待与 `shell` 输出不进普通候选、记录写失败/取消时视图不变且存档回滚、写入已发起但 fsync 失败时不删引用存档且该 Agent 后续 Run 被拒绝、记录已提交而视图切换失败时停止继续写入、提交前重新检查取消与历史版本、重启恢复重建同一有效视图且重复恢复不重复清理、恢复后仍保护崩溃时落盘的未消费批次、净收益门槛（按整份请求序列化体积、存档清单开销计入、收益不足不清理）、第二刀从完整原文生成（应急路径遇到旧预览时按引用读回原文）、中英代码 emoji 的字节口径、清理后允许重新读取、旧 Snip 的应急裁剪与未消费保护回归。
- `test/session-jsonl.test.mjs`：JSONL writer/reader、消息链与并发乱序、tool-started 写入失败阻止工具、崩溃恢复 unknown / not-run、重复 UUID（含相同 UUID 不同 timestamp 的派生记录幂等）、派生记录整条生效或整条跳过（`sourceLeafUuid` 必须是写下时的真实末端、`activeBoundaryUuid` / 引用 / 记录顺序 / `sourceRef` 必须指向本会话文件且长度一致）、补写尾行后的重建沿用同一套校验（失效外部引用不重新生效）、未消费按记录顺序判定（失败 Run 后仍保护、成功响应后解除）、写入未知时关闭不释放锁、writer 的 fsync 失败归类为提交状态未知、缺失父级、尾行与中间损坏、独占锁、子 Agent 独立会话、CLI `--resume`（含跨进程恢复压缩边界与原文定位）与 TUI `/reset`。
- `eval/selfcheck.mjs`：初始断言失败、任务无效、基础设施错误必须分开。

这里只记「哪处缝由谁守着」。某个测试文件具体覆盖哪些情况，看那个文件自己的文件头。

写法规范见 [CODING_STANDARDS.md](./CODING_STANDARDS.md) 第 7 节。

## 研发流程

接到任务先按 [docs/development-workflow.md](./docs/development-workflow.md) 判断类型。简单修复可以小步处理；功能开发和架构重构先复制 [Spec 模板](./docs/agents/spec-template.md) 到 `.scratch/<feature>/spec.md`，提交完整方案并得到用户确认后再写功能代码。

**每个核心功能都必须同时设计正常、异常、超时、取消、崩溃、恢复六条路径。** 可以有明确的能力限制，但不能有未说明的静默失败、数据丢失或无限重试；测试全绿不等于可靠，不能等用户丢数据后才补兜底。

并行开发必须使用独立分支或 Git Worktree，不能让多个 Agent 共用一个写入工作目录。仓库提供 `npm run worktree -- create/list/remove` 管理命令；新 Worktree 放在当前调用工作区的 `.worktrees/` 中，默认基于当前 Worktree 的 HEAD；删除只处理干净且没有特殊索引标记的工作区，不会删除分支。Full Access 只说明内核不做运行时权限审批，不代表自动获得 commit、push、merge、rebase、reset、clean 或 stash 的授权；这些操作必须由当前任务明确授权。

PR 使用 [.github/PULL_REQUEST_TEMPLATE.md](./.github/PULL_REQUEST_TEMPLATE.md)，研发流程细节见上面的文档。

## 长期文档

先从 [docs/README.md](./docs/README.md) 找入口。

- [docs/architecture.md](./docs/architecture.md)：当前真实架构，回答“现在到底怎么跑”。
- [docs/configuration.md](./docs/configuration.md)：配置、命令行参数和运行边界。
- [docs/tui.md](./docs/tui.md)：TUI 的当前行为和展示层边界。
- [docs/design/](./docs/design/)：跨模块、可长期复用的设计原则。
- [docs/contracts/](./docs/contracts/)：行为契约和验证口径。
- [docs/adr/](./docs/adr/)：最终架构决定、理由、代价和不变量；被取代的 ADR 必须标明历史状态。
- [ADR-0029](./docs/adr/0029-context-compaction-is-bounded-and-recoverable.md)：上下文压缩的预算、原文存档、摘要提交与溢出恢复边界。
- [ADR-0035](./docs/adr/0035-auto-memory-is-project-scoped-and-request-injected.md)：Auto Memory 的项目级边界、请求注入、受限抽取与并发/失败语义。
- [ADR-0036](./docs/adr/0036-auto-memory-extraction-has-a-durable-outbox.md)：抽取的持久化 Outbox、FIFO、基线指纹、claim 生命周期与恢复边界。
- [docs/course/](./docs/course/)：17 课课程资料，定位是研究路线和设计参考，不代表当前实现。

长期文档不保存调试流水账、阶段计划、单次 PR 验收截图；普通修复由代码、测试和 Git 历史承载。

## 文档规则

### 1. 不要把同一件事写三遍

- README：项目入口，只写用户真正需要知道的内容。
- 当前架构文档：详细解释现在的实现。
- ADR：只记录为什么做这个选择，以及放弃了什么。
- AGENTS：告诉 AI 改代码时应该遵守什么规则。
- eval：记录 Agent 实际跑出来的结果。

### 2. 课程不是实现

`docs/course/` 里的课程内容只能作为研究和设计参考。

课程里讲到一个能力，不代表 agent-Kernel 已经实现这个能力。真正进入当前项目必须经过：

`设计 → ADR（必要时）→ 实现 → 测试 → eval 验证`

当前代码和当前架构文档高于课程资料。

### 3. 代码变了，按影响范围更新文档

- 用户运行方式变了 → README / `docs/configuration.md`
- 架构行为变了 → `docs/architecture.md`
- TUI 行为变了 → `docs/tui.md`
- 设计取舍变了 → 新增或更新 ADR
- 评测口径变了 → `eval/README.md` / `eval/baseline.md`
- 术语发生变化 → `GLOSSARY.md`

不要为了“完整”把源码实现细节重新塞回 README。

## Agent skills

技能装在 `.agents/skills/`（来自 [mattpocock/skills](https://github.com/mattpocock/skills)，MIT）。每次模型请求前扫描这个目录（项目级优先，其次是 `~/.agents/skills`；只看 `--cwd` 指定的工作区根目录，不向上递归），把名字、用途和文件路径放进系统提示；正文由模型自己用 `read` 取，不预先塞进上下文。新增或删除技能下一次请求就生效，不需要重启。取舍见 [ADR-0028](./docs/adr/0028-skills-are-files-read-on-demand.md)。

### Issue tracker

本地 markdown：`.scratch/<feature>/`。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个标准角色，在本地 tracker 里写成工单顶部的 `Status:` 行。见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文：根目录一个 `GLOSSARY.md` 加 `docs/adr/`。见 `docs/agents/domain.md`。
