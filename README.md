# agent-Kernel

> 一个极简的 Coding Agent 内核：**模型负责决定下一步，内核负责执行工具，再把结果交回模型。**

`agent-Kernel` 从一个最小 Agent Loop 开始，把模型、工具和执行过程拆开。功能可以继续增加，但尽量不要把核心循环搞复杂。

> 当前版本：`0.5.0`。项目仍在快速迭代中，接口和行为可能变化。
> 运行时不依赖第三方 npm 包；开发时的类型检查和测试依赖写在 `package.json`。

## 这个项目是干什么的？

简单说：

**让模型负责“想做什么”，让程序负责“真的去做”。**

最核心的过程只有这一条循环：

~~~text
用户提出任务
    ↓
Agent 请求模型
    ↓
模型决定：直接回答，还是调用工具
    ↓
需要工具？
  ├─ 否 → 返回最终答案
  └─ 是 → 执行工具
             ↓
         把结果放回消息
             ↓
         再请求模型
             ↓
            ……
             ↓
         最终答案
~~~

这就是 Agent Loop。

项目的核心原则很简单：

- 模型负责决策。
- Tool 负责具体能力。
- Core 负责循环和状态。
- UI 只负责展示。
- 其他能力尽量通过独立模块挂在循环周围。

## 为什么做这个项目？

现在的 Coding Agent 很容易越做越大：权限、工具、Skill、Subagent、Memory、Task、Workflow 等能力都可以不断往里加。

`agent-Kernel` 先反过来做：

> **先把最底层的 Agent Loop 做干净，再根据真实需求往外扩。**

所以这里不会因为“某个课程讲到了”就自动实现一个系统。课程、研究资料和未来设计都只是输入；当前代码、测试和评测才决定项目现在到底有什么。

## 当前有什么？

| 能力 | 现在怎么做 |
| --- | --- |
| Agent Loop | 模型 → Tool → Tool Result → 模型，直到最终回答 |
| Tool Registry | 统一注册、Schema 校验和执行 Tool |
| 文件工具 | `read` / `write` / `edit` / `glob` / `grep` / `ls` |
| Shell | 前台命令、后台任务、输出读取和进程清理 |
| TodoWrite | 当前 Session 内的任务清单 |
| Subagent | `explore` 只读调查、`execute` 可写执行 |
| Skill | 扫描 Skill catalog，需要时由模型用 `read` 读取正文 |
| Hooks | `PreToolUse` / `PostToolUse` / `PostToolUseFailure` |
| Full Access | 只有一种运行模式，不做 agent 自己的权限审批层 |
| TUI | 主屏追加 + transcript 视图的轻量终端界面 |
| 预算 | Step、Tool call、Token 三种预算分开控制。最后一步或工具次数用完后，模型根据已有结果收尾 |
| 模型接口 | OpenAI 兼容的 `chat/completions`，支持 SSE 流式展示 |
| 上下文控制 | 请求前检查上下文，优先裁剪旧工具结果，必要时归档并摘要旧历史，支持一次溢出恢复 |
| 跨会话记忆 | 项目级 Auto Memory：仓库外的 `MEMORY.md` + 主题文件，相关记忆按请求注入；默认开启，可 `AGENT_MEMORY=0` 关闭 |

## Full Access

当前只有一种运行模式：**Full Access（完全访问）**。

这不是“提权”，也不是 Sandbox。它只是取消 agent-Kernel 自己施加的权限审批和工作区边界。

- 文件工具可以访问当前操作系统账户有权限访问的位置。
- `shell` 直接执行，不弹审批框。
- 不再维护 `read-only` / `workspace-write` 等模式。
- 不再维护权限规则文件和 `/permission`。
- 真正的隔离交给容器、虚拟机、独立用户、只读挂载等操作系统级方案。

详细原因见 [ADR-0019：只保留完全访问](./docs/adr/0019-full-access-is-the-only-mode.md)。

## 快速开始

需要 Node.js `>= 22.18`。

复制配置：

~~~powershell
Copy-Item .env.example .env
~~~

然后在 `.env` 填好 `API_KEY`、`BASE_URL` 和 `MODEL`。

运行一次任务：

~~~powershell
npm run agent -- "看看这个仓库的结构，并告诉我主要模块是干什么的"
~~~

不带任务直接进入 TUI：

~~~powershell
npm run agent --
~~~

指定另一个项目目录：

~~~powershell
npm run agent -- --cwd "C:\path\to\project" "先看看这个项目的结构"
~~~

如果任务参数有多行，Windows 下不要经过 `npm run` 转发，直接运行：

~~~powershell
node --env-file-if-exists=.env src/cli.ts "<多行任务>"
~~~

## 在任意目录里运行

在仓库里执行一次：

~~~powershell
npm link
~~~

之后可以进入其他项目直接运行：

~~~powershell
cd D:\some\project
agent
~~~

`agent` 和 `agent-kernel` 都指向 `bin/agent.mjs`。工作区默认是当前目录，模型配置仍从 agent-Kernel 自己的 `.env` 读取。

## 架构

当前代码按职责分成几层：

~~~text
CLI / TUI
   ↓
Agent（Core / Agent Loop）
   ├── Model / ChatClient
   └── ToolRegistry
          ↓
        Tools
          ↓
       Tool Result
          ↓
       Transcript
          └────────→ Model
~~~

关键边界：

- `core/agent.ts` 不直接认识具体 Tool，也不负责 UI。
- `ToolRegistry` 是 Tool 执行的统一入口。
- `model/` 负责模型请求、项目 `AGENTS.md` 和 Skill catalog。
- `tools/` 负责文件、Shell、Todo、Subagent 等实际能力。
- `memory/` 负责项目级跨会话记忆；只有 `cli.ts` 装配它，Core 不认识它。
- `ui/` 只观察 Agent 事件并展示，不修改 Transcript。
- `cli.ts` 负责把这些零件组装起来。

详细架构见 [docs/architecture.md](./docs/architecture.md)。

## Tool

当前主 Agent 有 11 个基础内置 Tool；Auto Memory 开启时再加 4 个 `memory_*` 工具（默认开启）。

| Tool | 用途 |
| --- | --- |
| `read` | 读取文件 |
| `write` | 创建或覆盖文件 |
| `edit` | 唯一匹配后修改文件 |
| `glob` | 查找文件 |
| `grep` | 搜索文件内容 |
| `ls` | 查看目录 |
| `shell` | 执行 Shell 命令 |
| `shell-output` | 读取后台任务的新输出 |
| `shell-kill` | 停止后台任务 |
| `todo_write` | 更新任务清单 |
| `run_subagent` | 委派独立子任务 |

记忆开启时还有 `memory_list` / `memory_read` / `memory_save` / `memory_forget`，行为见上面的「跨会话记忆」。

Tool 的详细行为放在架构和源码里，不继续把实现细节塞进 README。

## Skill、Subagent、Hook

### Skill

Skill 放在 `.agents/skills/`。系统提示只提供名字、用途和路径；真正需要时，模型用普通 `read` 读取 `SKILL.md`。

这样做的目的就是一句话：**不要一开始把所有知识塞进上下文。**

### Subagent

主 Agent 可以把独立任务交给临时子 Agent。

- `explore`：只读调查。
- `execute`：可以改文件和跑前台 Shell。
- 子 Agent 有自己的 Transcript、Tool registry 和预算。
- 子 Agent 完成后只把最终结果交回主 Agent。

### Hook

Tool 执行统一经过：

~~~text
PreToolUse
    ↓
Tool 执行
    ↓
PostToolUse / PostToolUseFailure
~~~

Hook 是扩展点，不是第二套执行循环。

## 跨会话记忆

Auto Memory 默认开启，按项目保存长期信息。记忆目录在仓库之外，默认是 `~/.agent-kernel/projects/<project-key>/memory/`；同一 Git 仓库的 worktree 共享一份，不同项目互相隔离。`AGENT_MEMORY_HOME` 可以改基目录，`AGENT_MEMORY_DIR` 可以指定完整目录（必须在工作区之外）。

- 模型用 `memory_list` / `memory_read` / `memory_save` / `memory_forget` 查看、保存、更新和删除主题；每轮 Run 结束后还有一个受限 Extractor 整理本轮值得保留的内容。
- 相关记忆只作为**这一次请求**的一条临时 user 消息注入，不写进 system prompt，也不进 Transcript；装不下时先丢记忆，不影响主任务。普通任务边回答边选择记忆，单步任务有时只用到索引。明确询问上次的决定或项目约定时，CLI 和 TUI 都会等待最多 2 秒。纯问候和致谢跳过选择，简短回应且没有操作或记忆信号时也跳过抽取。
- 选择器和 Extractor 是额外的真实模型调用。选择器的 512 输出 token / 5 秒是单次请求限制；Extractor 的 20,000 token 是**基于已知 usage 的软预算**，端点不返回 usage 时真实费用可能超过它，不构成绝对计费上限。
- 默认只保存稳定的偏好、明确纠正、长期项目决定、重要约束和外部参考。不保存寒暄、临时任务状态、秘密/凭据，也不保存能从代码或 git 直接推导的内容。
- 自动抽取任务先写到记忆目录下的 `outbox/`；进程在完成前退出（超时、Ctrl+C、崩溃）时，下一次启动会尝试恢复。只有“扫描完整、generation 未变、基线指纹未变”才重放；否则记为 `stale`/`uncertain` 并放弃，不制造重复记忆。启动时存在待恢复记录会提示；第一条 Run 可能暂时看不到尚未恢复的记忆。
- `/dream` 是显式整理：取得项目级单写者锁后，用受限只读历史工具整理已保存主题，版本化记录成功/失败状态；不推进审阅游标、不删除历史、不开放 Shell 或项目写入。`AGENT_AUTO_DREAM=1` 可开启低频自动整理（默认关闭，24 小时间隔、失败冷却，且只在有新增审阅内容时运行）。
- `/forget-session <id>` 显式删除一个历史会话：先取会话独占锁，再确认没有记忆主题依赖它，才删除该会话的 JSONL 与 artifacts；被锁住或被引用时拒绝并说明原因。`AGENT_SESSION_RETENTION_DAYS` 只是安全 GC 的候选条件，GC 仍需显式调用。
- 关闭：`AGENT_MEMORY=0`。此时不创建/扫描 Outbox，也不产生任何记忆模型请求。当前只有项目级记忆，没有跨项目/全局记忆、团队记忆或向量检索。

细节见 [Auto Memory 设计](./docs/design/auto-memory.md)、[ADR-0035](./docs/adr/0035-auto-memory-is-project-scoped-and-request-injected.md)、[ADR-0036](./docs/adr/0036-auto-memory-extraction-has-a-durable-outbox.md) 和 [配置与启动](./docs/configuration.md)。

## 会话历史

每次运行默认写入一份 JSONL 会话日志，放在仓库之外的 `~/.agent-kernel/projects/<project-key>/sessions/`。真实用户消息、assistant 回复、工具启动与结果、Run 终态按顺序落盘；工具启动记录必须先写入并同步，工具才会执行。

- `--resume <session-id>` 恢复指定会话；单独 `--resume` 恢复最近一份可用会话。TUI `/reset` 新建会话，不删除旧日志。
- 对话太长时，Agent 先清理旧工具输出，必要时再让模型写一份交接摘要。压缩只改变模型接下来看到的内容，不删日志、不重跑已执行的工具；`--resume` 会沿用已保存的摘要。摘要请求会计入用量。压缩后当前 Todo 计划与后台任务状态会作为只读快照重新进入请求。
- 想主动压缩时用 `/compact`（可带自定义要求），或用 `/compact up_to <uuid>` / `/compact from <uuid>` 只压一段历史；在 transcript 视图按 `Ctrl+S` 可以直接选一条消息。手动压缩不伪造任务、单独计费。
- 工具已启动但没有结果记录时，恢复状态是 **unknown**：明确写「未重跑」，绝不自动再执行一次带副作用的工具。
- 进程退出、Ctrl+C 和 TUI `/reset` 都会先排空并关闭会话写入；两个进程同时恢复同一会话时，独占锁会让第二个拒绝写入。
- 子 Agent 使用独立 JSONL，父子历史不会混在同一条链里。
- 关闭：`AGENT_SESSION=0`。关闭后不写会话文件，`--resume` 不可用。

会话设计依据见 [Session JSONL Spec](./docs/design/topic-03-session-jsonl-spec.md)。

## TUI

`agent-Kernel` 自带轻量 TUI。

当前设计是：

- 主屏就地追加，已完成的历史进入终端 scrollback。
- `Ctrl+T` 进入独立 transcript 视图。
- transcript 视图里 `Ctrl+S` 选一条消息做部分压缩（`u` 总结之前、`f` 从它开始）。
- `Ctrl+E` 翻阅/展开轮次。
- `Ctrl+G` 定位并展开工具详情。
- `Ctrl+O` 切换最近工具组的展开状态。
- `Ctrl+X` 后按 `Ctrl+E` 使用外部编辑器。
- `PgUp` 暂停活动区刷新，`PgDn` / `Esc` 恢复。
- 非 TTY 自动退化成普通文本输出。

完整按键和展示边界见 [docs/tui.md](./docs/tui.md)。

## 开发

类型检查：

~~~bash
npm run typecheck
~~~

全部确定性检查：

~~~bash
npm run check
~~~

真实 Agent 评测：

~~~bash
npm run eval
~~~

评测需要真实模型配置，会产生模型调用费用。先做不花钱的自检：

~~~bash
npm run eval:check
~~~

## 文档怎么分？

记住这五句话就行：

> **README 讲“是什么”，docs 讲“怎么工作”，AGENTS 讲“怎么改”，ADR 讲“为什么这样改”，eval 讲“到底好不好”。**

| 位置 | 负责什么 |
| --- | --- |
| `README.md` | 项目首页、快速开始、当前能力和边界 |
| `docs/README.md` | 全部文档导航 |
| `docs/architecture.md` | 当前真实架构 |
| `docs/configuration.md` | 配置和命令行 |
| `docs/tui.md` | TUI 使用和设计边界 |
| `docs/development-workflow.md` | 研发流程 |
| `docs/agents/spec-template.md` | 功能设计模板 |
| `docs/design/` | 稳定的跨模块设计原则 |
| `docs/contracts/` | 行为契约和验证口径 |
| `docs/adr/` | 架构决策及历史原因 |
| `docs/course/` | 17 课课程资料，研究和设计参考 |
| `AGENTS.md` | AI / 开发者修改项目时的规则 |
| `CODING_STANDARDS.md` | 编码规范 |
| `GLOSSARY.md` | 统一术语 |
| `eval/` | 真实任务评测和历史基线 |

## 当前没有什么？

没有实现的能力，不会为了让 README 看起来完整而先写成“已支持”。目前刻意没有做成独立系统的包括：

- 持久化 Task System。
- Cron Scheduler。
- Agent Teams。
- MCP Plugin Runtime。
- Workflow Runtime。
- 独立 Goal Loop / 验收控制器。
- 操作系统级 Sandbox。
- 跨项目 / 全局 / 团队记忆，以及自动 Dream 的常驻后台调度（当前只有显式开启 `AGENT_AUTO_DREAM` 后的低频有界触发，没有常驻进程或 cron）。

这些方向可以研究，但进入当前内核前要经过设计、实现、测试和评测。

## 研究资料和当前实现必须分开

`docs/course/` 里的 17 课讲的是一条从 Agent Loop 向外扩展的能力路线。它是研究资料，不是当前功能清单。

以后一个课程能力如果真的进入内核，应该走：

~~~text
研究 / 课程
    ↓
当前需求判断
    ↓
设计
    ↓
ADR（需要时）
    ↓
实现
    ↓
测试
    ↓
eval
    ↓
才成为当前能力
~~~

## 最重要的一句话

> **功能可以越来越多，但尽量不要把核心循环搞复杂。**

模型负责决定。

内核负责执行。

工具负责具体能力。

结果回到模型。

然后继续循环。