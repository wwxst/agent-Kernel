# 第一课至第九课：真实运行使用情况审计

> 日期：2026-11-29
> 审计对象：`main` `9cdb3c1`（第 1–8 课）与 PR #75 分支 `feat/auto-memory-2026-11-28` `794dfa5`（第 9 课）
> 方法：源码调用链追踪 + 历史真实模型评测记录 + 现有统计/日志能力盘点
> 本阶段不做功能修改，不执行付费评测，不合并 PR #75

## 1. 审计结论（先看这里）

1. **真实评测覆盖的是“精简版 Agent”，不是 CLI/TUI 的完整运行链。**
   `eval/run.mjs` 直接构造 `Agent`，只注册 9 个 workspace 工具，`systemPrompt` 固定为 `DEFAULT_SYSTEM_PROMPT`；没有 Todo、Subagent、Skills、AGENTS.md、Hooks、Tool Log、Memory，也不经过 `src/cli.ts` 的 `createAgent()`。因此 v6 三轮 63/66 能证明 Agent Loop + workspace 工具链在真实模型下能完成任务，**不能证明** CLI/TUI 装配的功能被真实触发。
2. **第 3 课 Permission 没有实现**：当前只有 Full Access，没有审批层；这是明确的设计取舍，不应算作“已实现但未使用”。
3. **第 4 课 Hooks 只有一个生产消费者：可选的 `AGENT_TOOL_LOG`**。生产装配只登记两个后置事件，`PreToolUse` 从未在生产登记；`PostToolUseFailure.thrown` 目前没有消费者，只在测试里断言。F-001/F-002 的故障隔离代码有测试，但没有真实运行记录证明它被触发。
4. **Todo、Subagent、Skills、AGENTS.md、TUI、Tool Log、模型重试、Memory 均没有可查的真实模型运行记录。** 它们在代码/测试中存在，但 `eval/run.mjs` 的工具体系和提示词使它们不可能出现在历史评测里；CLI/TUI 的真实会话也没有留下工具名级别的日志。
5. **第 8 课 Context Compact 在 v6 主评测中完全没触发**（`summaryRequests=0`、`compactions=0`）。它有一条单独的真实 hy3 专项评测（PR #72）证明压缩链路本身可执行，但**没有证据**证明它在主任务中改善结果；v5 还出现过真实压缩失败。
6. **第 9 课 Memory 只在 PR #75 分支，未进入 main、未进入任何真实模型评测**；所有“自动保存/恢复/选择/删除”的证据目前都是确定性测试。真实价值为 0 证据，不是“已证明有效”。
7. **历史记录无法回答“模型实际用了哪个工具/技能/记忆”。** v6 结果只保存 `toolCalls` 数量，不保存工具名；`toolCallNames` 只在任务内传给 checker，不进入结果 JSON。`--trace` 能记录请求/工具名，但 v6 没有开；`AGENT_TOOL_LOG` 是 opt-in，历史基线没有开。
8. **当前 main 没有 v7 真实基线**；v6 基线提交是 `dfcaf8a`，RunState A/B 是 `3dc13b6`/`8e19b02`，都不是当前 HEAD。历史数字只能作“上一版本行为”的证据，不能直接当作当前代码成绩。

## 2. 真实执行链

### 2.1 CLI/TUI（用户实际运行）

```text
bin/agent.mjs / node src/cli.ts
  → loadConfig（env / cwd）
  → createAgent()
      → Workspace + createWorkspaceTools（9 个文件/shell 工具）
      → ToolRegistry（main: workspace + todo_write + run_subagent + memory_*；子 Agent: 角色白名单）
      → Hooks（只有 AGENT_TOOL_LOG 时登记 postToolUse/postToolUseFailure）
      → systemPrompt()（DEFAULT + AGENTS.md + skills + memory 规则 + TUI 提示）
      → transientContext（PR #75 才有；system 之外的一条 memory 请求消息）
      → new Agent(...)
  → TUI：每行输入 = 一次 Agent.run；/reset 重建 Agent；/exit、Ctrl+C 走清理
  → 工具执行：ToolRegistry.executeWithStatus → Hooks → Workspace
```

### 2.2 真实评测（现有历史证据）

```text
eval/run.mjs
  → new Llm
  → new ToolRegistry(createWorkspaceTools(new Workspace(root)))   // 只有 9 个工具
  → new Agent({ systemPrompt: () => DEFAULT_SYSTEM_PROMPT, ... })
  → 22 个任务；结果只记 requests/toolCalls/tokens/compaction 等
  → 不经过 CLI、TUI、createAgent、AGENTS.md、Skills、Todo、Subagent、Hooks、Tool Log、Memory

eval/scenarios/run.mjs      → 自定义 record/fail 工具，验证内核行为，不是完整装配
eval/compaction.mjs          → 自定义 record 工具 + 真实摘要请求，验证压缩链
eval/ab.mjs / compare.mjs    → 对 eval/run 结果做 A/B，不改变装配
```

### 2.3 现有观测能力

| 能力 | 位置 | 能看到什么 | 缺口 |
| --- | --- | --- | --- |
| `AgentStats` | `Agent.stats` | 本次 Run 的 requests / summaryRequests / overflowRetries / toolCalls / usage / tokenBudget | 没有工具名、技能名、hook 次数、memory 细节 |
| `AgentSessionStats` | `Agent.sessionStats` | 会话累计 runs/requests/summaryRequests/toolCalls/usage | 同上 |
| `compactionStats` | `SessionContext` | compactions/summaryRequests/summaryFailures/archiveFailures/lastError | 不知道哪一段被折、archive 路径不持久 |
| `transientContextStats` | PR #75 Core | 记忆块 provider 次数/发送字符/丢弃/无效 | 只在 PR 分支；不区分 memory/其他 transient |
| `MemoryStats` | PR #75 CLI/TUI | selection/extraction/injection 请求/token/cached/unknown/ms/failure | 只在分支；不记录选中了哪些文件；主 Agent 注入 token 无法精确拆分 |
| `ToolHooks.failureCount` | `ToolHooks` | Hook 自身失败次数 | 不暴露到 CLI/TUI/评测 |
| `AGENT_TOOL_LOG` | `tool-log.ts` | 每次工具调用的 tool/id/ok/args/detail（JSONL） | opt-in；历史评测没开；无父子/角色字段；可含敏感内容（已尽力脱敏） |
| `eval --trace` | `eval/diagnostics.mjs` | 请求级消息大小、tokens、工具调用名、文件快照 | 默认关闭；v6 未保存 trace |
| 结果 JSON | `eval/run.mjs` | 任务名/成败/请求数/工具调用数/token/compaction/耗时 | **没有工具名**；checker 用完即弃 |

## 3. 功能使用矩阵

状态定义：

- **实现**：源码 + 确定性测试存在。
- **实际触发**：在真实模型运行记录（v6 / RunState A/B / compaction eval）中该路径被执行。
- **模型使用**：模型主动选择/读取/调用，或有上下文被模型实际消费。
- **实际价值**：有任务结果、通过率、成本或人工验收证据，证明它对结果有贡献。

符号：✅ 有证据；⚠️ 部分/间接；❌ 否/无；? 不可观测。

| # | 课程/功能 | 真实运行入口 | 实现 | 实际触发 | 模型使用 | 实际价值 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Agent Loop（L1） | CLI/TUI/eval | ✅ | ✅ v6 | ✅ 工具调用存在 | ✅ v6 63/66 | 有真实价值，但只有精简 eval 路径 |
| 2 | Tool Registry + 参数校验（L2） | CLI/TUI/eval | ✅ | ✅ v6 | ✅ 工具调用 | ✅ 任务通过 | 价值明确；工具名不可见 |
| 3 | Workspace read/write/edit（L2） | CLI/TUI/eval | ✅ | ✅ v6 | ? 无名称记录 | ✅ 多数任务依赖 | 间接价值；无法分工具归因 |
| 4 | glob/grep/ls（L2） | CLI/TUI/eval | ✅ | ? v6 工具数存在 | ? | ? | 无工具名，不能证明具体使用 |
| 5 | shell 前台（L2） | CLI/TUI/eval | ✅ | ✅ v6 有 shell 任务 | ? | ✅ 测试任务通过 | 间接价值；命令只在 checker 内 |
| 6 | shell 后台任务（L2） | CLI/TUI | ✅ | ❌ v6 无任务 | ❌ | ❌ | 仅测试；无真实使用证据 |
| 7 | Permission（L3） | — | ❌ 只有 Full Access | — | — | — | **未实现**，不算“已实现未使用” |
| 8 | Tool Hooks 框架（L4） | CLI（opt-in） | ✅ | ❌ 历史评测未开 | n/a（Hook 不由模型调用） | ❌ | 只有测试；生产仅 Tool Log 一个消费者 |
| 9 | F-001/F-002 Hook 故障隔离（L4） | 同上 | ✅ | ❌ | n/a | ❌ | 仅测试；`thrown` 无消费者 |
| 10 | Tool Log（L4） | CLI（AGENT_TOOL_LOG） | ✅ | ❌ 历史基线未开 | n/a | ❌ | 可观测工具，但从未在真实记录中启用 |
| 11 | TodoWrite（L5） | CLI main | ✅ | ❌ eval 没有该工具 | ? TUI 未知 | ? | 仅测试；无真实记录 |
| 12 | Subagent（L6） | CLI main | ✅ | ❌ eval 没有该工具 | ? TUI 未知 | ? | 仅测试；无真实记录 |
| 13 | Skill Loading（L7） | CLI main | ✅ | ❌ eval prompt 不含技能 | ? TUI 未知 | ? | 安装目录存在，但无真实使用日志 |
| 14 | AGENTS.md / 项目指令（L7） | CLI main | ✅ | ❌ eval 固定 DEFAULT 提示 | ? TUI 未知 | ? | 仅测试；无真实记录 |
| 15 | System Prompt 动态刷新 | CLI/TUI | ✅ | ? | ? | ? | 测试覆盖，真实会话无记录 |
| 16 | Context Compact 压缩/摘要（L8） | CLI/TUI/eval | ✅ | ⚠️ 仅 compaction 专项 | ✅ 摘要真实调用 | ⚠️ 链路有效，主任务价值未知 | v6 0 次；v5 有失败；专项各场景最终 PASS（分场景复验） |
| 17 | ContextArchive（L8） | 压缩路径 | ✅ | ? 专项可能触发 | n/a | ? | 无持久证据；临时目录不可审计 |
| 18 | Overflow recovery（L8） | CLI/TUI/eval | ✅ | ? | ? | ? | 仅测试/专项；无统计出口 |
| 19 | Memory 存储/索引（L9） | PR #75 CLI | ✅ | ❌ 未合并、无真实 | ❌ | ❌ | 确定性测试 only |
| 20 | Memory Selection（L9） | PR #75 CLI | ✅ | ❌ | ❌ | ❌ | 同上；选中路径不可观测 |
| 21 | Memory Extractor（L9） | PR #75 CLI | ✅ | ❌ | ❌ | ❌ | 同上；无真实工具日志 |
| 22 | Memory Tools/Transient 注入（L9） | PR #75 CLI | ✅ | ❌ | ❌ | ❌ | 同上 |
| 23 | TUI 多轮/`/reset`/Ctrl+C | CLI | ✅ | ❌ 无真实评测 | n/a | ❌ | 仅测试；无真实会话记录 |
| 24 | 模型网络重试 | TUI 才开 | ✅ | ❌ eval max=0 | n/a | ❌ | 仅 TUI/测试；无记录 |
| 25 | 统计/校准/预算 | CLI/eval | ✅ | ✅ v6 | n/a | ⚠️ 账单有值，但费用未知 | pricing 未配置，成本不能算 |
| 26 | 评测系统/A/B（支撑） | eval | ✅ | ✅ v6/A-B | n/a | ✅ 有对照方法 | v7 无真实基线；当前 HEAD 无基线 |

## 4. 重复、不可观测、仅测试

### 4.1 重复/并行装配

- **CLI `createAgent()` 与 `eval/run.mjs` 是两套装配**：前者有 Todo/Subagent/Skills/AGENTS/Hooks/Memory，后者只有 workspace 工具和固定 DEFAULT_SYSTEM_PROMPT。
- **三套“真实模型”入口的自定义性**：`eval/scenarios` 用 record/fail 工具；`eval/compaction` 用 record 工具；`eval/run` 用 workspace 工具。它们都不是用户实际 CLI 装配。
- **统计重复但不可合并**：`AgentStats` 与 `MemoryStats` 分别记账；设计上合理，但 CLI 需要分别格式化，主任务注入 token 与记忆 attributed cost 不能精确拆分。
- **工具失败判断是单一实现**（`tool-result-status.ts`），没有发现重复；这点是好的。

### 4.2 没有实际调用者/仅测试

- `ToolHooks.preToolUse`：生产 `createAgent` 只登记 post 事件，前置阻止只存在于测试。
- `PostToolUseFailureContext.thrown`：没有消费者；tool-log 不用，CLI/TUI 不用。
- `ToolHooks.failureCount`：没有出口，故障只内部计数。
- `TodoWrite`、`run_subagent`：CLI 工具有，但 eval 工具表没有；没有真实调用记录。
- Skills / AGENTS.md：CLI 提示有，eval 提示没有；没有真实读取记录。
- `TUI` `/reset`、Ctrl+C、取消：测试覆盖，无真实会话记录。
- `AGENT_TOOL_LOG`：唯一完整工具遥测，但历史基线和评测没启用。
- `Memory`：整个 PR #75 分支；未合并，无真实模型记录。
- `transientContext`：PR #75 Core 才有调用者；main 没有。

### 4.3 不可观测

- 工具名不进入结果 JSON；无 per-tool 使用统计。
- 技能是否被读取、AGENTS.md 是否进入请求、Hook 是否触发，均无记录。
- 记忆选中了哪些文件、注入正文多少、模型是否实际采用，`MemoryStats` 只给字节/请求数，不选中路径。
- 压缩折叠了哪些消息、archive 文件在哪，除 `compactionStats` 外无持久清单。
- 模型是否真正“使用”记忆 vs 只是重复上下文，需要输出/行为检查，不能只看注入。

## 5. 对“Vibe Coding 功能有没有用”的判断

**目前能证明的：**

- Agent Loop + workspace 工具 + 真实 hy3 能完成 22 个小型编码任务中的 20–22 个（v6，旧提交）。
- Compaction 专项在真实 hy3 下能完成单次/连续压缩与有界失败（PR #72）。
- RunState 拆分 A/B 3 轮，通过率中位差 0 pp，未观察到回归。

**目前不能证明的：**

- Todo/Subagent/Skills/AGENTS/Hooks/Tool Log/TUI/Memory 在真实会话中是否被模型使用。
- 这些功能是否改善任务结果、降低成本或减少失败。
- 当前 main/v7 的真实表现（无 v7 真实基线）。
- Memory 的任何真实价值。

**不能因为“测试全绿”就保留/删除某项功能。** 需要下一步用现有 `--trace` / `AGENT_TOOL_LOG` / CLI 真实小任务收集证据，再决定保留/简化/删除。

## 6. 建议的观测补齐（不新建框架）

1. 用现有 `eval --trace` 跑小规模真实任务，记录工具名/请求/文件快照；不要新增监控框架。
2. 用现有 `AGENT_TOOL_LOG` 在 CLI/TUI 真实任务上开一份受控日志（夹具是合成内容，不碰真实密钥）；memory 工具只记安全元数据。
3. 对 Memory 专项评测，使用 CLI 而不是 `eval/run` 的精简 Agent；否则仍然测不到 `createAgent` 装配。
4. 结果分析使用现有 CLI `[memory]` 行 + 主 usage + 工具日志文件 + memory 目录；不为审计改代码。
5. 如果未来需要“选中了哪些记忆”，在 Spec/实验中单列；当前 MemoryStats 不提供路径，不能假装有。

## 7. 证据索引

- `eval/run.mjs:345-353`：eval 只建 workspace 工具 + `DEFAULT_SYSTEM_PROMPT`。
- `eval/run.mjs:349-378`：工具名只在内存里收集，结果 JSON 只存 `toolCalls` 数。
- `eval/diagnostics.mjs`：`--trace` 能记录请求/工具名，但默认关闭。
- `eval/baselines/2026-11-27-eval-system-v6/summary.json`：63/66，147 requests median，166 toolCalls median，652,130 tokens median；compaction 0。
- `eval/experiments/2026-11-27-runstate-ab/report.md`：3 轮，通过率中位差 0 pp，请求/Token 有波动。
- `docs/evaluation-system.md:183`：v6 没有触发压缩；v7 尚无真实基线。
- `src/cli.ts:388-389`：只有 `AGENT_TOOL_LOG` 才登记 Hooks；无 pre hook。
- `src/core/tool-hooks.ts`：三类事件；`thrown` 字段。
- `src/core/tool-log.ts`：opt-in 日志；memory 安全元数据分支在 PR #75。
- `src/tools/todo.ts` / `src/tools/subagent.ts` / `src/model/skills.ts` / `src/model/project-instructions.ts`：CLI 功能，eval 未装配。
- `src/memory/*`（PR #75）：Memory 实现；未进入 main。

## 8. 结论

- **已实现 ≠ 真实使用。** 第 1–8 课中，只有 Agent Loop、workspace 工具链和压缩专项有真实模型证据；Todo/Subagent/Skills/AGENTS/Hooks/Tool Log/TUI/重试没有可查的真实触发记录；Permission 未实现；Memory 只有确定性测试。
- 当前最需要的不是继续加功能，而是用现有 trace/tool log 做小规模真实运行审计，然后决定保留/简化/删除。
- 下一阶段应先做 **Auto Memory CLI 真实模型专项评测**（见 `auto-memory-eval-plan.md`），因为它既是新功能，也最容易出现“看起来实现了、实际没被模型使用”的问题。
