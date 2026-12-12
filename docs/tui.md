# TUI 使用说明

> TUI 是 Session 的展示外壳，不是另一套 Agent Runtime。

## 1. 怎么进入

~~~powershell
npm run agent --
~~~

也可以：

~~~powershell
npm run agent -- --tui "先看看这个项目的结构"
~~~

不在 TTY 环境时，程序不会强行画终端界面，而是输出普通文本。

## 2. 主屏和 transcript

当前 TUI 不把整个终端切到备用屏。

主屏负责：

- 已经完成的内容直接进入 Shell scrollback。
- 只有底部活动区会刷新。
- 用户可以直接使用终端原生滚动、选择和复制。

需要详细回看时按 `Ctrl+T` 进入 transcript 视图。

transcript 视图会临时使用备用屏，退出后主屏原样恢复。

这个决定来自 [ADR-0017](./adr/0017-tui-renders-on-main-screen.md)。

## 3. 按键

| 按键 | 作用 |
| --- | --- |
| `Enter` | 发送 |
| `Shift+Enter` | 换行 |
| `Ctrl+J` | 换行兜底 |
| `@` | 补全工作区文件路径 |
| `Ctrl+X` → `Ctrl+E` | 用 `$VISUAL` / `$EDITOR` 编辑当前输入 |
| `↑` / `↓` | 翻输入历史 |
| `Ctrl+C` | 取消当前 Run |
| `Ctrl+T` | 进入 / 退出 transcript 视图 |
| `Ctrl+S` | 在 transcript 视图里选一条消息做部分压缩 |
| `Ctrl+E` | 翻阅 / 展开轮次 |
| `Ctrl+G` | 定位并展开工具详情 |
| `Ctrl+O` | 切换最近工具组的展开状态 |
| `PgUp` | 暂停活动区刷新，方便往上看 |
| `PgDn` / `Esc` | 恢复活动区刷新 |

注意：`Ctrl+E` 单独按是历史展开；编辑器是 `Ctrl+X` 后再按 `Ctrl+E`，两者不是同一个快捷键。

## 4. 展示层到底显示什么

TUI 观察 Agent 事件，不修改 Agent 内部状态。

主要有：

- Thinking：等待模型响应。
- Tool call：模型要求执行什么。
- Tool result：实际执行结果。
- Tool error：工具失败原因。
- 最终回答。
- Session 的 requests / 摘要请求 / tool calls / tokens（摘要请求为 0 时不显示，避免每行都挂一个空字段）。
  端点不返回 usage 时，tokens 后另标「估算 N」：它计入预算，但不冒充端点报告的账单。

展示层的角色台词也不写进 Transcript。

`/reset` 只换 Agent，不换 Workspace：会话历史、Todo 与统计重置，但仍在跑的后台任务保留编号，
仍可用 `shell-output` / `shell-kill` 管到。记忆目录、索引与 Outbox 也原样保留。
JSONL 会话会换一条新链：旧日志不删除，`--resume <session-id>` 可以恢复；设置 `AGENT_SESSION=0` 则不写会话日志。

`/compact` 是空闲维护命令，不进业务任务路径：它只让内核改写有效上下文、发一次（有界的）摘要请求，
不追加伪造的用户任务、不触发记忆选择/抽取、不执行工具。`/compact <自定义要求>` 把要求交给这一次摘要；
要求不进入 system、不写长期记忆、下次压缩不残留。结果显示为一行状态（成功带估算节省量，未压写明原因），
统计行单独列出摘要请求与手动压缩次数。部分历史用 `/compact up_to <uuid>`（保留锚点及其后）或 `/compact from <uuid>`（保留锚点及其之前），UUID 取会话记录里的稳定消息 ID；锚点无效会明确拒绝。
`/compactFoo`、`/compact sideways <uuid>` 不是命令，按普通任务处理。

不想手抄 UUID 时，在 transcript 视图（`Ctrl+T`）里按 `Ctrl+S` 进入选择模式：`↑` / `↓` 选中一条真实消息，按 `u` 总结它之前、按 `f` 从它开始总结，`Esc` 取消。确认后界面把方向与这条消息交给 CLI，由 CLI 从当前 Session 视图解析出稳定 UUID，再走与手输 `/compact up_to|from <uuid>` 完全相同的路径；界面不自己生成锚点，也不把视图下标当 UUID。没有会话历史（`AGENT_SESSION=0`）或选中消息无法唯一对应时给出明确提示，不发摘要请求。

## 5. 工具展示

默认是 compact：

~~~text
→ read README.md
✓ read
→ shell npm run check
✗ shell
~~~

需要更详细的 Tool 输出，可以：

~~~powershell
npm run agent -- --details "任务"
~~~

或者设置：

~~~powershell
AGENT_VIEW=detailed
~~~

detailed 视图的单个结果最多展开 4000 字符。

## 6. 颜色和字形

`AGENT_TUI_COLOR`：

- `mono`：默认，尽量少用颜色。
- `full`：显示更多状态层次。

`AGENT_TUI_THEME`：

- `dark`：默认。
- `light`：浅色终端。
- `ansi`：只使用终端自己的 16 色。

`AGENT_TUI_GLYPHS`：

- `unicode`：强制 Unicode 字形。
- `ascii`：强制 ASCII。
- 不设置：自动判断。

`TERM=dumb` 的交互终端不支持当前 TUI 所需的控制序列，会明确报错。

## 7. TUI 不负责什么

TUI 不负责：

- Agent Loop。
- Tool 执行。
- 权限判断。
- Transcript 的业务语义。
- 模型请求。

所以换掉 TUI，不应该改变 Agent 的执行结果。

## 8. 相关设计

- [ADR-0017：TUI 在主屏就地渲染](./adr/0017-tui-renders-on-main-screen.md)
- [ADR-0014～0016：历史 TUI 决策](./adr/)