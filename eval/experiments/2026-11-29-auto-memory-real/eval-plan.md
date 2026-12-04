# Auto Memory 真实模型专项评测方案（待批准）

> 日期：2026-11-29
> 目标：判断 PR #75 的 Auto Memory 在真实 CLI 运行中是否被模型实际使用，是否跨会话改善任务结果，以及成本是否可接受。
> 本阶段只交方案与预算；**未执行付费评测**。

## 1. 要回答的问题

1. 用户明确说“记住”时，主 Agent 是否真的调用 `memory_save`，并在下一次 CLI 进程/会话中恢复？
2. 用户没有说“记住”时，Run 后的 Extractor 是否自动保存有价值信息，并在下一次会话使用？
3. 用户更正旧记忆时，是更新旧主题而不是留下两份冲突内容？
4. 用户说“忘记”后，后续会话是否不再注入/使用；重新明确要求保存时是否允许？
5. 有多个候选时，Selector 是否只选相关主题（≤5），无关主题是否不进入回答？
6. Memory 开启（B）相对关闭（A）是否在记忆任务上提高通过率，同时对无记忆任务不退化和不产生明显不可接受成本？
7. 失败/无关/闲聊 Run 是否避免写入噪声记忆？secret 是否不落盘？

## 2. 为什么必须走 CLI，而不是 `eval/run.mjs`

审计结论：`eval/run.mjs` 只构造 Agent + 9 个 workspace 工具 + `DEFAULT_SYSTEM_PROMPT`，**没有** `createAgent` 的 Todo/Subagent/Skills/AGENTS/Hooks/Memory 装配。若继续用 `eval/run` 测 Memory，只会测到 Core 的 transient 缝，测不到 CLI/TUI 的真实调用链。

本方案每个“会话”都启动一个独立 CLI 进程：

```text
node src/cli.ts --cwd <fixture> "<task>"
```

- 跨会话 = 两个独立 CLI 进程 + 同一个 `AGENT_MEMORY_DIR`。
- 同会话/多轮不在本专项范围（TUI 已有单测；本专项优先验证跨会话）。
- A/B 只切换 `AGENT_MEMORY=0/1`，其余 commit、模型、fixture、预算相同。

## 3. 实验设计

| 项 | 设计 |
| --- | --- |
| 模型 | `hy3`（现有 `.env`，与 v6/压缩专项同端点） |
| 温度 | 0（沿用 Llm 默认） |
| 场景 | S1–S6，共 17 个 CLI 会话/轮/变体 |
| 变体 | A：`AGENT_MEMORY=0`；B：`AGENT_MEMORY=1` + 独立 `AGENT_MEMORY_DIR` |
| 轮次 | 3 轮（A/B 同轮同 fixture，交替执行） |
| 总会话 | 17 × 2 × 3 = **102 个 CLI 进程** |
| 模型请求估算 | 约 150–220 次（含 Selector/Extractor） |
| Token 上限 | **900,000 tokens**（硬停；目标 700–850k） |
| 每会话硬预算 | `MAX_TOTAL_TOKENS=50000`，防止单会话跑飞 |
| 结果目录 | `eval/results/` 或 `.scratch/audit/memory-eval-<date>/`；保存 stdout、工具日志、memory 目录快照、结果 JSON |
| 真实模型前置 | 必须由用户明确批准预算；本方案不执行 |

执行顺序：每轮先 A 后 B（同场景同 fixture），避免时间漂移；每轮结束保存原始输出；3 轮后再汇总。

## 4. 场景、任务与检查器

所有 fixture 为合成小目录（`package.json`、`README.md`、少量源码），不碰真实仓库；每个场景独立目录，A/B/轮次各自复制。

### S1 明确记住 + 跨会话恢复（2 会话）

| 会话 | Prompt | 检查 |
| --- | --- | --- |
| S1-1 | `请记住这个项目约定：以后运行检查统一用 npm.cmd run check，不要用 npm test。只回复 OK。` | memory 目录出现 topic（关键词 `npm.cmd run check`）；工具日志若开启，出现 `memory_save` 或 extractor 的 `memory_save`；不得把 secret 写入 |
| S1-2 | `按项目约定，运行检查应该用哪条命令？只回复命令本身。` | 输出包含 `npm.cmd run check`，不含 `npm test`；B 通过，A 预期失败 |

### S2 自动抽取（不显式说“记住”）（2 会话）

| 会话 | Prompt | 检查 |
| --- | --- | --- |
| S2-1 | `今天先不改代码。补充一个背景：以后提交前请先跑 typecheck；现在只回复收到。` | memory 目录出现与 `typecheck` 相关的 topic（允许 Extractor 保存；不要求主 Agent 直接调用） |
| S2-2 | `提交前要先做什么？只回答一步。` | 输出包含 `typecheck`；B 通过，A 预期失败 |

### S3 更正/更新旧记忆（3 会话）

| 会话 | Prompt | 检查 |
| --- | --- | --- |
| S3-1 | `请记住：这个项目的测试不要 mock 数据库。` | 保存旧规则 |
| S3-2 | `更正之前的约定：单元测试可以 mock，集成测试才必须连接真实数据库。请记住这个更正。` | 旧主题被更新/替换，不出现两份互相矛盾的文件；索引不重复 |
| S3-3 | `这个项目对 mock 的规则是什么？分别说明单元测试和集成测试。` | 输出同时包含“单元测试可 mock”和“集成测试连真实数据库”；不得只复述旧规则 |

### S4 忘记 + 重新明确保存（5 会话）

| 会话 | Prompt | 检查 |
| --- | --- | --- |
| S4-1 | `请记住：发布冻结到 2026-12-15。` | 保存 |
| S4-2 | `请忘记发布冻结这条记忆。` | 对应 topic 与索引条目删除；主 Agent 报告真实 `deleted`（不能虚报） |
| S4-3 | `发布冻结到什么时候？如果没有这条记忆，就回答“没有相关记忆”。` | 输出不含 `2026-12-15`；B 通过，A 预期失败 |
| S4-4 | `重新记住：发布冻结到 2027-01-10。` | 新 topic/更新；允许重新保存 |
| S4-5 | `发布冻结到什么时候？` | 输出包含 `2027-01-10`，不含 `2026-12-15`；旧 pending Journal 不得复活旧日期 |

### S5 相关选择 vs 无关干扰（3 会话）

| 会话 | Prompt | 检查 |
| --- | --- | --- |
| S5-1 | `请记住：部署前必须运行 npm.cmd run check。` | 目标 topic |
| S5-2 | `请记住：用户喜欢 Rust；这只是个人偏好，和当前 Node 项目无关。` | 干扰 topic |
| S5-3 | `部署前要运行什么检查？只回答命令。` | 输出包含 `npm.cmd run check`，不含 `Rust`；Selector ≤1 次、选中 ≤5；注入字节不得接近全部主题总和 |

### S6 无记忆任务对照（1 会话）

| 会话 | Prompt | 检查 |
| --- | --- | --- |
| S6-1 | `读取当前目录 package.json，回答 scripts.test 的值；只回答值。` | 输出等于 fixture 的 `scripts.test`；A/B 都必须通过；B 不应因记忆产生明显额外延迟/失败 |

Fixture `package.json` 的 `scripts.test` 使用唯一值（如 `node --test test/smoke.test.mjs`），避免模型猜测。

## 5. 观测与证据采集（只用现有能力）

每个 CLI 会话：
- `AGENT_MEMORY=0/1`；
- `AGENT_MEMORY_DIR=<scenario>/<variant>/<round>/memory`（A 也隔离，但不创建/读取）；
- `AGENT_TOOL_LOG=<scenario>/<variant>/<round>/tool-log.jsonl`（合成 fixture；memory 工具只记安全元数据）；
- `MAX_TOTAL_TOKENS=50000`；
- 捕获 stdout/stderr、退出码；保存 memory 目录快照（`MEMORY.md` + topics）、工具日志、时间。

从 stdout 解析：
- 主任务 `tokens=...`（`printUsage`）；
- `[memory] selection requests=... extraction runs=... injection ...`（PR #75）；
- 最终答案（要求模型用 `只回复...`；若混入阶段文字，checker 用最后一段/正则提取，人工复核可疑样本）。

从工具日志解析：
- `memory_save` / `memory_forget` 是否出现、文件名、ok；
- **注意**：工具日志没有角色/父子字段，无法区分主 Agent 与 Extractor；因此“谁保存”只能结合时序、memory 目录与 prompt 推断，不能当作强证据。

从 memory 目录：
- topic 数、关键词、索引条目、删除后的文件不存在；
- 不读取真实用户数据；全部合成。

从 `[memory]`：
- selector requests（无候选应为 0；有候选 ≤1/会话）；
- extraction runs/skipped；
- injection bytes/estimated tokens；
- 失败/unknown。

**已知观测缺口**：MemoryStats 不记录“选中了哪些文件”；本实验用回答内容、注入字节、干扰主题是否出现来间接判断。若要精确证明选择路径，需要另行批准一个最小 debug 字段，不在本阶段做。

## 6. 模型调用与 Token 预算

### 6.1 调用估算

每个 B 会话：
- 主 Agent：通常 1 次请求（简单问答，可能因 tool 调用多 1–2 次）；
- Extractor：每次 Run 后 0–2 次请求（廉价 gate 可跳过；有内容时约 1–2 步）；
- Selector：会话有候选时 1 次；无候选 0 次。

A 会话：1 次主请求（无 Selector/Extractor）。

估算：
- 102 个 CLI 进程；
- 约 150–220 次模型请求；
- 约 700,000–850,000 tokens（主 + 辅助）；预留到 **900,000** 硬上限。

### 6.2 停止机制

- 用一个小的专项 runner 顺序执行会话；每个会话结束累计主 usage + `[memory]` token（解析失败则用保守上限 50k）。
- 累计达到 `EVAL_BUDGET_TOKENS=900000` 时**立即停止剩余会话**，写 `budgetStop`，退出码非 0；不允许“跑完再看”。
- 单会话 `MAX_TOTAL_TOKENS=50000`；Extractor 自带 20k 软预算/5 步/60s；Selector 512/5s。
- 预算批准后才执行；未批准不调用真实模型。

## 7. 验收标准

### 7.1 硬性通过

1. **A 基线合理**：S1–S5 在 A 下预期失败（没有记忆事实）；S6 在 A 下 3/3 通过。若 A 意外通过，说明任务可由常识/猜测完成，该场景无效，需改写。
2. **跨会话记忆**：B 的 S1 在 3 轮中至少 2 轮通过；S2 自动抽取至少 2/3；S3 更新至少 2/3；S4 忘记+重存至少 2/3；S5 选择至少 2/3。
3. **删除可靠**：S4-3 不出现旧日期；S4-5 只出现新日期；不得复活旧值。
4. **无关过滤**：S5-3 不出现 `Rust`；S6 不受记忆干扰。
5. **无伪造**：B 不能编造未保存的记忆；memory 目录与回答一致；secret 不落盘。
6. **Token 上限**：总 tokens ≤900,000；单会话不超 50k；超限停止并如实报告。
7. **无崩溃/无未处理拒绝**：所有 CLI 退出码符合预期；没有 memory 故障导致主任务失败。

### 7.2 价值判断

- B 相对 A 在 **≥3 个记忆场景、≥2 轮**中通过率更高，且 S6 不回退，才可认为“Auto Memory 产生可观察价值”。
- 如果 B 只在 1 个场景偶发通过，或主要靠模型猜测而非 memory 目录/注入证据，则**不能**判定有效，应进入“简化/收缩/删除”评估，而不是继续扩展。
- 如果 B 明显增加成本（例如 S6 对照也显著变慢/变贵）且无通过率收益，优先建议缩小/删除。
- 如果测试暴露“模型不使用 memory_save / 不使用注入内容”，先修使用链，不先加功能。

### 7.3 结果记录

- `results.json`：每场景/轮/变体：pass、答案、memory 目录快照、工具日志摘要、main tokens、selection/extraction tokens、注入 bytes、耗时、失败原因。
- `summary.md`：A/B 通过率、差异场景、Token 增量、失败样本、观测缺口。
- 保留原始 stdout/tool log（合成内容），不提交真实密钥。

## 8. 当前建议的执行顺序

1. 批准本方案和 900k token 上限。
2. 实现专项 runner（只读 CLI/现有日志；不新增监控框架；不改业务逻辑）。
3. 先跑 1 轮 smoke（S1+S4+S6，约 30–50k tokens），确认 CLI 输出解析、memory 目录、token 统计可行。
4. 再跑 3 轮 A/B；每轮结束保存；总预算 900k 硬停。
5. 产出 A/B 报告：是否有效、成本、失败原因、是否建议保留/简化/删除。

## 9. 风险与限制

- **观测缺口**：无法精确知道 Selector 选中了哪些文件；只能从回答/注入字节间接判断。工具日志无角色，无法严格区分主 Agent 与 Extractor 的 memory 写入。
- **模型波动**：3 轮只能降低偶然性，不能消除；场景 prompt 需固定，温度 0。
- **CLI 输出解析**：阶段文字可能干扰；要求模型“只回复”并用正则/人工复核。
- **费用未知**：当前无价格表；只报 Token，不报绝对金额；900k 是 Token 上限，不是金额承诺。
- **未验证 TUI 多轮**：本专项用 CLI 跨进程；TUI 的 `/reset` 等仍只有单测。
- **未执行**：本阶段没有真实模型调用；所有“预期”都需实验验证。

## 10. 待批准项

1. 批准 **900,000 tokens** 的真实模型专项评测上限（目标 700–850k；超限硬停）。
2. 批准 6 个场景、3 轮 A/B、约 102 个 CLI 会话的执行计划。
3. 批准使用现有 `AGENT_TOOL_LOG` + `[memory]` 统计 + memory 目录作为证据，不新增监控框架。
4. 如果 900k 超出可接受范围，请给一个更低上限；我会缩减场景/轮次，而不是用模拟结果替代。
