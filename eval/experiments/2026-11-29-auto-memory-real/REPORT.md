# Auto Memory 真实运行验证与第一至第九课可观测性审计：最终报告

> 执行日期：2026-11-29
> 执行分支：`feat/auto-memory-2026-11-28` @ `314e2c9`（含 Run ID/角色/技能/记忆观测）
> 基线 main：`9cdb3c1`
> 真实模型：hy3（现有 `.env`）
> 本阶段未合并 main、未进入第十课、未新增业务功能

## 1. 结论摘要

1. **显式记忆（用户说“记住/忘记”）在真实 CLI 中有效**：S1 跨会话恢复 B 3/3、A 0/3；S3 更新 B 3/3、A 0/3；S4 忘记+重存 B 2/2 完整轮、A 0/3。
2. **自动抽取未产生可观察价值**：S2（不显式说“记住”）B 0/1、A 0/1；所有 B 会话中 Extractor 共运行 12 次、成功保存 0 次，6 次跳过；没有证据表明自动抽取能留下有价值记忆。
3. **选择/注入可用但有可靠性问题**：S5 相关选择 B 2/2、A 0/2；16 次 Selector 请求中 2 次超时/失败；选中目标且未选干扰项。注入文件在 `sent` 中可观测。
4. **无记忆任务未回归**：S6 A 2/2、B 2/2；但 B 成本更高（S6 B 24,247 vs A 19,154 tokens）。
5. **成本**：实测 907,807 tokens（另有一次早期 smoke 会话在写 raw 前中断，token 未计入，故实际更高），略超 900k 计划软预算；已停止继续调用，未再执行付费评测。
6. **PR #75 最终结论：不完全通过，暂不批准合并完整功能。** 存储、显式记忆工具、Selector/注入有真实价值证据；自动 Extractor 是 blocker，需要先修复/重设计并复测，或明确降级为“仅显式记忆”的第一版。
7. **第一至第九课功能使用**：Agent Loop、workspace 工具、显式 Memory 工具有真实使用/任务价值；Todo、Subagent、Skills、AGENTS、TUI、后台 shell、压缩主任务价值等仍未覆盖；Permission 未实现；自动 Extractor 无价值证据。

## 2. 实验执行

### 2.1 预算与规模

| 项 | 数值 |
| --- | ---: |
| 计划总预算 | 900,000 tokens（软预算，不是绝对费用上限） |
| 预实验预算 | ≤150,000 tokens |
| 实测总 tokens | **907,807**（见 §2.3） |
| 其中 full | 767,295 |
| 其中 pre | 81,356 |
| 其中 S6 smoke（3 次） | 59,156 |
| 未知/未计入 | 1 次早期 S6 smoke 在 raw 写盘前中断，token 未计入；不能按 0 处理 |
| 模型 | hy3 |
| 轮次 | full：3 轮（预算中途停止） |
| 场景 | S1–S6；S2 仅第 1 轮（为控制预算） |
| 完成场景轮 | S1 3/3、S2 1/1、S3 3/3、S4 A3+B2、S5 A2+B2、S6 A2+B2；S4 B 第 3 轮只完成 2/4 会话，标记 incomplete |
| 真实 CLI 进程 | 70+ 个；S4 B 第 3 轮因预算中断 |

> 说明：900k 是计划软预算；实际超出约 0.9%（不计未知 smoke）。这是软预算，不是绝对费用/停止保证；本轮之后已停止付费调用。

### 2.2 方法

- 每个“会话”启动真实 CLI：`node --env-file-if-exists=<main .env> src/cli.ts --cwd <fixture> "<prompt>"`。
- 跨会话：同一 `AGENT_MEMORY_DIR`（临时目录，工作区外）；A `AGENT_MEMORY=0`，B `AGENT_MEMORY=1`。
- 证据：stdout `[usage]` / `[memory]`、`AGENT_TOOL_LOG`（runId/role/tool/resultChars/skill）、memory 目录快照、退出码/耗时。
- 未使用精简 `eval/run` Agent；全部走 `createAgent` 实际装配。
- 所有 fixture 为合成目录；不涉及真实用户数据/密钥。

### 2.3 Token 明细

| 阶段 | tokens |
| --- | ---: |
| pre（S1 预实验） | 81,356 |
| S6 smoke 2/3/4 | 9,539 + 19,107 + 30,510 = 59,156 |
| full | 767,295 |
| **实测合计** | **907,807** |
| 早期中断 smoke | 未捕获（不是 0） |

选择器总 tokens 6,215；Extractor 总 tokens 12,962；其余为主 Agent。未知 selection usage 2 次（timeout），未按 0 计，未计入上述 6,215 的未知部分。

## 3. A/B 结果

| 场景 | A（memory off） | B（memory on） | 结论 |
| --- | ---: | ---: | --- |
| S1 明确记住 + 跨会话恢复 | 0/3 | **3/3** | 明确有效 |
| S2 自动抽取（不显式说记住） | 0/1 | **0/1** | 失败；Extractor 未留下记忆 |
| S3 更正/更新 | 0/3 | **3/3** | 更新有效（Selector 第 3 轮超时，但回答通过） |
| S4 忘记 + 重新保存 | 0/3 | **2/2**（完整轮） | 删除/重存有效；第 3 轮 incomplete，不计入 |
| S5 相关选择 vs 干扰 | 0/2 | **2/2** | 目标被选中/注入，干扰未使用 |
| S6 无记忆对照 | 2/2 | 2/2 | 无回归；B 成本更高 |

### 3.1 逐场景证据

**S1**：B 每轮主 Agent 都调用 `memory_save`；下一会话 Selector 选中目标文件，注入 `sent=[topics/...check-command...]`，回答 `npm.cmd run check`；A 无记忆、无工具、失败。S1-1 的 Extractor 因 direct-writes-only 跳过，符合设计。

**S2**：B 两次会话 `[memory] extraction runs=0 skipped=0`，memory 目录只有 `MEMORY.md`；主 Agent 没有直接保存，Extractor 没有产生 topic。**这是 blocker**：自动抽取在真实 CLI 中没有完成/没有保存。可能原因（需修复验证）：
- CLI 退出前 `flush(3000)` 对真实模型 Extractor 太短，任务在飞被中止，`runs` 未落账；
- 或 `shouldExtract`/prompt 让 Extractor 直接 DONE；
- 证据只能确定“没有保存/没有完成”，不能确定唯一原因。

**S3**：B 首轮 `memory_read` + `memory_save` 更新同一 topic；后续 Selector 选中并注入；回答同时覆盖单元/集成规则。A 无记忆失败。第 3 轮 Selector 两次 5s 超时（`unknown=1`），但回答仍通过，说明该轮不能作为“选择成功”的强证据。

**S4**：B 第 1/2 轮完整通过：save → generated-changed 跳过抽取 → forget（真实删除）→ 下一会话无旧日期 → 重新保存新日期 → 新日期恢复。第 3 轮在 B 完成 2/4 后因预算停止，标记 incomplete，排除统计。

**S5**：B 两轮均选中目标文件、未选中 Rust 干扰、注入目标；回答 `npm.cmd run check` 且不含 Rust。A 无记忆失败。Selector 请求 16 次中 2 次超时/失败（S3 第 3 轮），整体 14/16 有结果。

**S6**：A/B 均 2/2；B 还有一次 Extractor 运行（1,090/997 tokens）但没有产生 topic；对照任务没有被记忆干扰，但 B 更贵。

### 3.2 成本

| 场景 | A tokens | B tokens | B/A |
| --- | ---: | ---: | ---: |
| S1 | 45,637 | 69,853 | 1.53× |
| S2 | 9,755 | 11,284 | 1.16× |
| S3 | 100,502 | 123,755 | 1.23× |
| S4 | 95,296 | 118,479 | 1.24× |
| S5 | 30,715 | 83,293 | 2.71× |
| S6 | 19,154 | 24,247 | 1.27× |

显式记忆场景的额外成本主要来自 Selector/Extractor 与记忆保存主请求；S5 小样本比例高。没有价格表，不能换算金额。

## 4. 记忆功能使用统计（完整会话）

从日志/`[memory]` 汇总：

| 指标 | 数值 |
| --- | ---: |
| 主 Agent `memory_save` 成功 | 18 |
| 主 Agent `memory_forget` 成功 | 3 |
| 主 Agent memory 失败 | 0 |
| Extractor 成功 `save` | **0** |
| Extractor 成功 `forget` | 0 |
| Extractor 运行次数 | 12 |
| Extractor 跳过 | 6（direct-writes-only 3、generation-changed 3） |
| Selector 请求 | 16 |
| Selector 失败/超时 | 2（timeout） |
| 实际注入 `sent` 文件次数 | 12 |
| 工具调用（主 Agent，完整会话） | read 12、ls 15、glob 6、grep 4、shell 2、memory_list 14、memory_save 17、memory_read 5、memory_forget 2 |
| Skill 读取 | **0**（fixture 无 skills） |
| todo_write / run_subagent | **0** |

**解释**：显式记忆工具确实被模型使用；自动 Extractor 运行了 12 次但 **0 次成功保存**；selection/injection 可用但存在 2 次超时；这些是真实运行数据，不是测试。

## 5. 第一至第九课真实功能使用清单

分类：

- **A 已证明实际价值**：有真实任务结果 + 可观察使用。
- **B 已实际使用，但价值未证明**：有调用/运行，但没有对照结果或无法归因。
- **C 已实现，但未触发**：在本次真实运行/历史评测中未覆盖。
- **D 无实际调用者**：代码有路径，生产没有调用者/消费者。
- **E 可以简化或删除**：有证据表明成本高于价值，或与已有能力重复。
- **F 仍需专项验证**：证据不足，不能保留/删除结论。

| 功能 | 分类 | 证据/说明 |
| --- | --- | --- |
| 1 Agent Loop / 消息配对 / 预算 | A | v6 63/66；本次 70+ CLI 会话正常完成；S6 对照 |
| 2 Tool Registry / 参数校验 | A | 所有工具调用经过；memory/workspace 工具真实调用 |
| 3 Workspace read/ls/glob/grep | A | 本次真实调用：read 12、ls 15、glob 6、grep 4；v6 任务 |
| 4 Workspace shell（前台） | A（间接） | 本次 2 次；v6 任务依赖；无逐工具归因 |
| 5 shell 后台任务 | C/F | 本次/历史评测未覆盖；只有测试 |
| 6 Permission（第 3 课） | 未实现 | 只有 Full Access；不是“已实现未触发” |
| 7 Tool Hooks（Pre/Post/Failure） | B | `AGENT_TOOL_LOG` 真实开启，post hook 写入日志；PreToolUse 无生产调用者；任务价值未证明 |
| 8 Tool Log | B | 真实日志含 runId/role/tool/resultChars；是审计工具，不直接产生任务价值 |
| 9 TodoWrite | C/F | 本次 0 次 `todo_write`；eval 工具表没有；CLI 可能用但无记录 |
| 10 Subagent | C/F | 本次 0 次 `run_subagent`；eval 没有；无真实使用 |
| 11 Skill Loading | C/F | 本次 fixture 无 skills，0 次 SKILL.md 读取；CLI 真实用户未采样 |
| 12 AGENTS.md / 项目指令 | C/F | fixture 无 AGENTS；真实 CLI 用户未采样；eval 不装配 |
| 13 Context Compact（压缩/摘要） | B/F | v6 0 次；PR #72 专项真实验证链路；主任务价值未证明 |
| 14 ContextArchive / Overflow | C/F | 本次记忆任务未触发；专项/测试有；无持久统计 |
| 15 显式 Memory 保存/恢复（S1） | A | B 3/3、A 0/3；真实跨 CLI 会话 |
| 16 Memory 更新（S3） | A | B 3/3、A 0/3；同一 topic 更新 |
| 17 Memory 忘记/重存（S4） | A（完整轮） | B 2/2 完整轮；旧值不复活、新值恢复 |
| 18 Memory Selection/Injection（S5） | A/B | B 2/2；选中目标、未选干扰；2 次超时说明可靠性未满 |
| 19 自动 Extractor（S2） | **E/F（blocker）** | 12 次运行、0 次保存、S2 B 0/1；成本 12,962 tokens；建议先禁用/修复，不应作为已验收能力 |
| 20 Memory Stats/可观测性 | B | 本次真实输出 selected/sent/ops/skip/usage；价值是诊断，不直接改善任务 |
| 21 TUI 多轮/`/reset`/Ctrl+C | C/F | 本次全部 CLI 单次；TUI 只有测试 |
| 22 模型网络重试 | C/F | CLI/eval max retries=0；只有 TUI 配置与测试 |
| 23 统计/成本/校准 | B | 有 usage/token 输出；pricing 未配置，费用未知 |
| 24 评测系统/A-B | A（方法） | v6/A-B 有；当前 HEAD v7 无真实基线 |

### 5.1 无实际调用者/仅测试（源码级）

- `ToolHooks.preToolUse`：生产只登记 post 事件；前置阻止只在测试。
- `PostToolUseFailureContext.thrown`：无生产消费者；tool-log 也不用。
- `ToolHooks.failureCount`：没有出口。
- `TodoWrite`、`run_subagent`：CLI 有，但本次真实会话 0 次；eval 工具表没有。
- `Skills`/`AGENTS`：本次 fixture/CLI 未产生读取记录；eval 不装配。
- `TUI` `/reset`、Ctrl+C：测试覆盖，无真实会话记录。
- `Memory` 自动 Extractor：有调用者但 0 成功保存；不是“无调用者”，是“无价值证据”。
- `transientContext`：只在 PR #75；main 没有。

### 5.2 重复/并行装配

- `src/cli.ts createAgent()` 与 `eval/run.mjs` 仍是两套装配；本次记忆评测走真实 CLI，修正了该盲区，但历史 v6 仍只覆盖精简 Agent。
- `eval/scenarios`、`eval/compaction` 各自自定义工具，不是完整装配。
- `AgentStats` 与 `MemoryStats` 分开记账，CLI 需拼两行；设计上可接受，但费用归因不精确。
- 工具失败判断是单一实现，无重复。

## 6. 关键发现与建议

### 6.1 Blocking（PR #75 不批准完整合并）

1. **自动 Extractor 无成功保存**：12 次运行、0 次 save；S2 自动抽取 0/1。显式 `memory_save` 能工作，自动路径不能。
   - 可能原因：CLI 退出 `flush(3000)` 对真实模型太短（在飞被中止，runs 未落账）；或 Extractor 被 gate/prompt 直接 DONE；需单独定位。
   - 影响：产品声称的“自动抽取”没有真实价值证据；12,962 tokens 的抽取成本没有产出。
   - 建议：在修复前把 Auto Extractor 标记为实验性/默认关闭；或先修 flush/异步完成与 gate，再用 S2 重测。

2. **Selector 可靠性**：16 次中 2 次 5s 超时（S3 第 3 轮），超时后无记忆注入；该轮 S3 仍通过，说明回答可能依赖通用知识而非记忆，不能算选择成功。
   - 建议：单独验证超时率；若真实场景经常超时，需要提高超时或降级策略（不新增模型调用）。

### 6.2 可保留（有真实证据）

- 项目级存储、显式 `memory_save/forget`、跨会话恢复、更新、删除、Selector/注入（主路径）。
- 这些在 S1/S3/S4/S5 的完整轮中产生可观察结果，且 A 对照失败。

### 6.3 可简化/删除（需产品确认）

- **自动 Extractor 第一版**：当前成本/产出比不成立（12 次运行 0 保存）；建议缩小为“仅显式记忆”或修复后重测。
- Todo/Subagent/Skills 在真实评测中没有使用证据；不应仅凭代码存在继续扩展，先补真实任务采样。
- Permission 未实现，不应在功能清单中宣称。

### 6.4 仍需专项验证

- 自动抽取（修复后 S2 重测）
- Selector 超时/选择准确性更大样本
- TUI 多轮、`/reset`、Ctrl+C 真实会话
- Context Compact 在主任务中的价值（v6 0 次；专项只证明链路）
- Todo/Subagent/Skills/AGENTS 在真实 CLI 任务中的自然使用
- 费用（价格表未配置；仅 token）

## 7. PR #75 最终验收结论

**结论：不完全通过；暂不批准合并完整 PR #75。**

- 可接受的部分：项目级存储、显式 Memory Tools、Selection/Injection、显式保存/更新/删除/恢复；S1/S3/S4/S5 完整轮有真实证据，A 对照失败，S6 无回归。
- 不可接受的部分：自动 Extractor 真实运行 12 次、0 次成功保存，S2 0/1；不能宣称“Auto Memory 完成”。
- 建议：
  1. 先修复/重设计自动抽取（flush 生命周期、gate、Extractor 写入/失败可见性），用 S2 重测；
  2. 或明确把第一版范围缩为“显式记忆 + 选择/注入”，自动抽取默认关闭，再验收；
  3. 在修复前不合并 PR #75；不进入第十课。

## 8. 原始记录

- full 汇总：`.scratch/audit/memory-eval/results/full/summary.json`
- full raw（每会话 stdout/tool log/memory 快照）：`.scratch/audit/memory-eval/results/full/raw/`
- full 工具日志：`.scratch/audit/memory-eval/results/full/logs/`
- 预实验：`.scratch/audit/memory-eval/results/pre/summary.json`、`pre/raw/`
- 聚合分析：`.scratch/audit/memory-eval/results/analysis.json`
- runner：`.scratch/audit/memory-eval/run.mjs`
- 审计：`.scratch/audit/lesson1-9-runtime-audit.md`
- 方案：`.scratch/audit/auto-memory-eval-plan.md`

## 9. Token 成本与限制

- 实测 907,807 tokens；早期 smoke 一次未知，未按 0；实际略高于 900k 软预算。
- 没有价格表；不能报金额。900k 是计划软预算，不是绝对费用上限。
- 未知 usage 2 次 selector timeout 未计入已知 token；未补 0。
- 本报告没有把模拟结果当真实模型结果；所有 A/B 均真实 CLI + hy3。

## 10. 后续建议（按证据，不按主观）

1. 修复自动抽取并重跑 S2（预算另行批准）。
2. 对 Todo/Subagent/Skills/AGENTS/TUI 做小规模真实任务采样；未触发的标记“未覆盖”，不直接判无用。
3. 对 Context Compact 做主任务对照（可选专项），确认是否值得保留。
4. PR #75 先不合并；按“显式记忆可用、自动抽取未通过”拆分验收。
