# 配置与启动

> 这里写当前代码真正支持的配置。README 只保留快速开始。

## 1. 模型配置

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `API_KEY` | 无 | 模型 API Key |
| `OPENAI_API_KEY` | 无 | `API_KEY` 没填时的备用 Key |
| `BASE_URL` | `https://api.openai.com/v1` | OpenAI 兼容端点 |
| `MODEL` | `gpt-4o-mini` | 模型名称 |

仓库提供 `.env.example`，里面用 DeepSeek 的 OpenAI 兼容端点做示例。

## 2. 工作区

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `WORKDIR` | 当前启动目录 | 相对路径的默认基准 |
| `--cwd <dir>` | 无 | 启动时直接指定工作区 |
| `-C <dir>` | 无 | `--cwd` 的短写法 |

`--cwd` 优先级高于 `WORKDIR`，两者都没设置时使用当前目录。

工作区不是权限边界。当前项目是 Full Access。

## 3. 执行预算

| 配置 | 默认值 | 作用 |
| --- | ---: | --- |
| `MAX_STEPS` | `30` | 一次 Run 的业务 Step 上限，最后一步用于收尾。网络重试、溢出重发与辅助摘要单独计数 |
| `MAX_TOOL_CALLS` | `60` | 一次 Run 最多真正执行多少个 Tool call |
| `MAX_TOTAL_TOKENS` | `500000` | 一次 Run 的 token 软预算；含端点报告的 usage 与缺 usage 时的保守估算；`0` 表示不限制 |
| `MAX_OUTPUT_TOKENS` | `8192` | 单次模型响应的最大输出 token；同时从上下文窗口里预留给模型输出 |
| `CONTEXT_WINDOW_TOKENS` | 未设置（或 `0`） | 模型上下文窗口总量，单位 token；设置后才启用 Token 估算。必须大于 `MAX_OUTPUT_TOKENS`，窗口大小由模型服务决定，内核不按模型名称猜 |
| `TOOL_TIMEOUT_MS` | `120000` | 单条 Shell / 工具操作的默认超时 |
| `AGENT_TOOL_CONCURRENCY` | `4` | 一批里同时最多跑几个**已验证并发安全**的只读工具；`1` 等于旧版串行行为。写工具、`shell`、未知工具始终独占 |

Step 和 Tool call 必须分开看：一次模型回复可以要求多个 Tool。

端点不返回 usage 时，成功请求会按实际序列化体积（工具定义 + 消息 + 回复）估算一笔 token 并计入预算；估算单独记在 `stats.usage.estimatedTokens`，不和端点报告值混在一起。失败请求只记 `unknown`，不猜费用。预算仍是软上限：把预算顶穿的那条回复已经产生费用。

`AGENT_TOOL_CONCURRENCY` 只影响并发安全的只读工具（`read` / `grep` / `glob` / `ls`）在一批里的同时执行数量。
它不改变预算、步数，也不改变写操作与其他工具的先后关系：独占调用仍然是屏障。默认值 4 的依据与
对照数据见 [ADR-0034](./adr/0034-tool-execution-is-bounded-and-ordered.md) 与
[并发评测记录](../eval/experiments/2026-11-30-tool-concurrency/README.md)。

未配置上下文窗口时，Core 使用默认 120000 **字符**预算（`maxTranscriptChars` 也是字符口径）。配置窗口后按窗口扣除输出预留，并用最近一次真实 prompt usage 建立锚点校准估算。

两把尺子不能混用：配置了窗口时按 **UTF-8 字节**估 Token（`"中".length === 1` 但占 3 字节）；没有窗口时按 **JS 字符数**比较。估算不是精确 Tokenizer。

### 上下文原文存档

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `AGENT_CONTEXT_ARCHIVE` | 会话自己的 `<sessions>/<session-id>/artifacts/`；没有会话时退回系统临时目录下的 `agent-kernel-context/` | 有损压缩前保存原文的根目录；工具结果被截断时也存到这里。每个 Agent 会话单独建子目录 |

存档可能包含密钥、源代码和工具输出，不要指向项目仓库，也不要随意共享。当前不会自动清理，需由宿主或操作系统管理。

工具结果被截断时，结果末尾会给出完整原文的**绝对路径**；没有配置存档器或存档失败时也会明写原因，
不会静默丢数据。

## 4. 跨会话记忆（Auto Memory）

Auto Memory 默认开启：每个项目有一份仓库之外的记忆目录，模型通过 `memory_*` 工具读写；每轮 Run 结束后还有一个受限 Extractor 整理本轮值得保留的信息。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `AGENT_MEMORY` | 开启 | 总开关。`0` / `false` / `off` / `no` 关闭；`1` / `true` / `on` / `yes` 开启；其他值在发请求前报错 |
| `AGENT_AUTO_DREAM` | 关闭 | 自动记忆整理开关。开启后只在没有 Run、没有在飞抽取时按 24 小时最小间隔 / 失败冷却判断，且必须有上次成功整理之后新增的已审阅内容；手动 `/dream` 不受它影响 |
| `AGENT_MEMORY_HOME` | `~/.agent-kernel` | 记忆基目录，实际路径是 `<home>/projects/<project-key>/memory`；空值等同于未设置；落进工作区时回退到真实 home |
| `AGENT_MEMORY_DIR` | 未设置 | 直接指定 memory 目录。必须绝对、不能是文件系统根/盘符根/UNC、不能含 NUL、必须在工作区之外；否则明确报错 |

CLI 和 TUI 根据中英文措辞判断是否需要等待记忆。例如“上次说的测试规则是什么？”和“Recall our project rules”最多等待 2 秒。普通任务直接开始，预取结果在下一个请求边界交付。单步任务可能在正文到达前结束。预取总期限为 5 秒，取消、超期或本轮结束后都停止交付。纯问候和致谢跳过预取，附带任务或更正时照常处理。

`<memoryDir>/outbox/` 是自动抽取的持久化恢复队列（job/claim/quarantine），不进入 `MEMORY.md` 或 topics 索引；配额 8 个 pending、单 job 96 KiB、目录 1 MiB、7 天 TTL。`AGENT_MEMORY=0` 时不创建、不扫描、不产生恢复请求。`.retention.json` 除了记忆删除栅栏，还保存显式会话删除的最小保护记录（会话 ID、操作 ID、pending/complete），不复制聊天正文。

选择器和 Extractor 的模型调用是额外真实花费。选择器的 512 输出 token / 5 秒是单次请求限制；模型选择失败/超时时走确定性词法兜底，不额外调用模型；Extractor 的 20,000 token 是**基于已知 usage 的软预算**：Agent 在已知累计用量达到上限时停手，端点不返回 usage 时真实费用可能超过它，不构成绝对计费上限。当前实现没有按金额硬停的开关。

默认布局：

~~~text
~/.agent-kernel/projects/<project-key>/memory/
    MEMORY.md
    topics/*.md
    .generation
    .dirty / .lock
~~~

`.generation` 是项目级变更代数：主 Agent/用户每次保存或删除记忆都会推进，Extractor 的旧 Journal 写入会因此失效；它不进入主题扫描或索引。

`<project-key>` 是「可读 slug + 路径哈希」；Git 仓库按 common dir 计算，所以同一仓库的 linked worktree 共享一份记忆，不同项目互相隔离。记忆目录不在仓库里，也不应该手工复制进仓库。

### 大小与权限

| 对象 | 上限 |
| --- | --- |
| 索引 `MEMORY.md` | 200 行 / 25,000 UTF-8 字节；超限写 WARNING |
| 单个主题文件 | 4,096 字节；正文 3,600 字节 |
| 单主题读取 | 4,096 字节 / 200 行 |
| 注入 | 主题 8,000 字节；整条消息 33,000 字节 |

POSIX 上目录 0700、文件 0600；Windows 由 NTFS ACL 决定。记忆是明文，不加密。

### 测试和评测

- 普通 CLI / TUI 测试显式设 `AGENT_MEMORY=0`，不会写真实 home；记忆专项测试设 `AGENT_MEMORY=1`，并用临时 `AGENT_MEMORY_DIR` 隔离。
- `npm run eval` 直接装配 Agent，不接记忆层，所以评测不会创建记忆，也不覆盖记忆行为。

### 工具日志里的记忆

设了 `AGENT_TOOL_LOG` 时，每行除原有的 `ts/tool/id/ok/args/detail` 外还带 `runId`、`role`、`resultChars`（只记长度）；`read` 读取 `.agents/skills/<name>/SKILL.md` 时另记 `skill=<name>`。这些字段在追加时由 Agent 的当前 `runId` 和实际角色读取，因此 TUI 多轮不会混成同一 Run；不记录正文或结果内容。

`memory_*` 只记录安全元数据：`memory_save` 只留名称、类型和逻辑文件名，`memory_read` 的正文写成 `[memory content omitted]`，`memory_list` 只留主题数，未知 `memory_*` 的参数与结果都不记。记忆正文、描述和索引内容不会写进工具日志。

初始化失败（目录不可写、路径非法、索引坏到读不出）只会关闭本次会话的记忆，并在 stderr 写一行 `[memory] disabled: ...`；主任务继续。选择、注入、抽取失败也只记统计，不会让主任务失败。记忆启用时，每次使用结束会打印一行 `[memory] selection ... selected=[...] · extraction ... reasons=... · injection ... sent=[...] · ops main=... extractor=...`，未知用量写 `unknown` / `at least`，不补 0；文件标识都是逻辑名，不包含正文。

## 5. 会话历史（JSONL）

默认开启。每个项目有仓库外的会话目录，默认 `~/.agent-kernel/projects/<project-key>/sessions/`，每条会话一个 `<session-id>.jsonl`。会话是原始历史的唯一持久化权威；ContextArchive 仍保留大结果原文，旧归档不会被迁移或删除。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `AGENT_SESSION` | 开启 | 总开关。`0` / `false` / `off` / `no` 关闭；关闭后不写 JSONL，`--resume` 不可用 |
| `AGENT_SESSION_HOME` | `~/.agent-kernel` | 会话基目录，实际路径 `<home>/projects/<project-key>/sessions` |
| `AGENT_SESSION_DIR` | 未设置 | 直接指定会话目录。必须绝对、不在工作区内、不是文件系统根/UNC；否则明确报错 |
| `AGENT_SESSION_RETENTION_DAYS` | `0` | 正整数才参与安全 GC 的候选判断；`0` 表示不按期限删除。它只是候选条件，GC 仍需显式调用，且永远跳过当前会话、被记忆来源引用、持有活锁或状态不明的会话 |

启动参数：`--resume <session-id>` 恢复指定会话；`--resume` 恢复最近一份可用会话。TUI `/reset` 新建会话并保留旧 JSONL。子 Agent 各自写独立 JSONL，并在 `session-created` 中带父会话 ID。TUI `/forget-session <id>` 是显式删除：先取会话独占锁，再在同一 Store 短锁内检查记忆来源依赖并登记删除，最后才删该会话的 JSONL 与 `artifacts/`/`subagents/` 子目录；被锁住或被记忆引用时拒绝并说明原因。

关键记录（Run 边界、assistant、tool-started、tool-result）写入后确认，tool-started 还会 fsync；写入失败是致命故障，工具不会启动。普通记录最多等待 100ms 批量落盘。独占锁防止两个进程同时写同一会话；已启动无结果的工具恢复为 unknown，不重跑。

## 6. CLI 展示

| 配置 / 参数 | 作用 |
| --- | --- |
| `--tui` | 显式进入 TUI |
| 不带任务 | 进入 TUI；它是当前唯一的交互模式 |
| `--details` | 让一次任务使用 detailed 工具结果展示 |
| `AGENT_VIEW=compact` | 默认，每个 Tool 一行摘要 |
| `AGENT_VIEW=detailed` | 展开 Tool 结果，最多展示 4000 字符 |
| `AGENT_VOICE` | `balanced` / `energetic` / `playful` / `tsundere` / `curious` / `gentle` / `confident` |

角色台词只属于展示层，不进入 Transcript。

## 7. TUI 配置

| 配置 | 作用 |
| --- | --- |
| `AGENT_TUI_COLOR` | `mono` / `full`，控制层次配色 |
| `AGENT_TUI_THEME` | `dark` / `light` / `ansi`，选择颜色方案 |
| `AGENT_TUI_GLYPHS` | `unicode` / `ascii`，强制选择字形方案 |
| `AGENT_EDITOR_FILE` | 指定外部编辑器要使用的文件路径；默认由编辑器流程自行创建 |

如果终端是非 TTY，TUI 会退化为普通文本输出。

## 8. 工具日志

设置：

~~~powershell
$env:AGENT_TOOL_LOG="C:\path\to\tool-log.jsonl"
~~~

之后每次 Tool 调用会追加一行 JSON。

注意：日志会**尽力脱敏**常见凭据（凭据字段名、`Bearer` / `Basic` token、常见 token 前缀、
`NAME=value` 形式的密钥、PEM 私钥块），参数与结果各自截断到 2000 字符，超限处会标明截掉了多少。
但脱敏是尽力而为，正则可能漏掉未知格式；日志仍可能包含命令、文件正文和其他敏感内容，不要写进 Git 仓库。
POSIX 上日志文件权限固定为 `0600`，Windows 上由 NTFS ACL 决定。

## 9. 演示标记

`AGENT_DEMO=1` 只用于界面标记“外部 Mock 演示”。它不会自动启动 Mock 服务，也不会绕过 API Key 检查。

## 10. 命令

~~~powershell
npm run agent -- "任务"
npm run agent --
npm run agent -- --tui "任务"
npm run agent -- --details "任务"
npm run agent -- --cwd "D:\project" "任务"
~~~

安装成全局命令：

~~~powershell
npm link
agent
agent-kernel
~~~

TUI 内的维护命令（不进业务任务路径）：

| 命令 | 作用 |
| --- | --- |
| `/compact` | 主动压缩当前历史；摘要请求单独计数 |
| `/compact <要求>` | 同一压缩，把要求交给这一次摘要（不写入长期规则） |
| `/compact up_to <uuid>` | 只总结锚点之前，保留锚点及其后 |
| `/compact from <uuid>` | 保留锚点及其之前，只总结锚点之后 |
| `/dream` | 显式整理记忆；`AGENT_AUTO_DREAM=1` 时也会低频自动触发 |
| `/forget-session <id>` | 显式删除一个历史会话（先检查记忆来源依赖） |

UUID 取会话 JSONL 里的稳定消息 ID；也可以在 transcript 视图（`Ctrl+T`）里按 `Ctrl+S` 选一条消息，按 `u` / `f` 选方向。详见 [TUI](./tui.md)。

## 11. 多行任务

Windows 下 `npm run` 会经过 `cmd.exe` 转发参数，多行任务可能在第一行就被截断。

多行任务直接走入口：

~~~powershell
node --env-file-if-exists=.env src/cli.ts "<多行任务>"
~~~

## 12. 已删除的配置

以下配置已经不是当前系统的一部分：

- `--permission`。
- `AGENT_PERMISSION`。
- `--repl`。
- 三档权限模式。
- 权限规则文件。

如果显式传这些已删除参数，CLI 会报错，而不是静默忽略。