# 文档导航

如果第一次看项目，先看 [README.md](../README.md)。

## 我想……

### 第一次认识项目

- [README](../README.md)：项目是什么、为什么做、怎么跑。

### 理解 Agent 怎么工作

- [当前架构](./architecture.md)：Core、Transcript、Tool、Hook、Subagent、Skill、Memory、Model、UI 的真实关系。

### 理解会话历史

- [会话设计](./design/topic-03-session-jsonl-spec.md)：JSONL 记录、writer/reader、恢复状态与独占锁。
- [当前架构 §6](./architecture.md)：Session 模块、`tool-started` 前置关口与 CLI/TUI 生命周期。

### 理解跨会话记忆

- [Auto Memory 设计](./design/auto-memory.md)：项目级记忆的存储、索引、选择、请求注入、工具、抽取器与生命周期。
- [ADR-0035](./adr/0035-auto-memory-is-project-scoped-and-request-injected.md)：为什么只做项目级、为什么作为瞬态请求上下文注入而不是拼进 system prompt，以及放弃了什么。
- [ADR-0036](./adr/0036-auto-memory-extraction-has-a-durable-outbox.md)：抽取的持久化 Outbox、FIFO、基线指纹、claim 生命周期与恢复边界。

### 理解 Agent 与 AI 创作、视频编辑的协作方式

- [AI 创作画布与视频编辑器协作架构](./design/ai-creative-workspace-architecture.md)：Agent 客户端、AI 创作画布、视频编辑器的职责边界；工具、Skill、上游代码复用和分阶段接入方案。**这是目标架构提案，不代表当前代码已经实现。**

### 把 Agent 跑起来

- [配置与启动](./configuration.md)：环境变量、CLI 参数、工作区、预算。

### 了解 TUI

- [TUI](./tui.md)：当前交互方式、快捷键和展示边界。

### 想知道为什么这样设计

- [ADR](./adr/)：架构决定、理由、代价和不变量。
- [外部 Agent 驱动客户端](./design/agent-as-developer.md)：让 Claude、Codex 等外部 Agent 操控我们的客户端；明确中央决策模型、执行模型、Kernel 和用户的职责边界。

> 外部 Agent 驱动客户端与 AI 创作画布是**两个不同产品形态**的方向提案，各自声明职责边界，不互相替代。两份都是目标方向，不代表当前代码已经实现；当前能力以[当前架构](./architecture.md)和代码为准。

### 想评估未来的架构改造

- [Main Agent Loop 精简重构提案](./proposals/main-agent-loop-simplification.md)：**待用户评审，未批准实施**；只归档方案、范围、不变量和验收标准，当前 `src/` 未按它改动。

### 想研究完整的 Agent 能力路线

- [17 课课程资料](./course/)：研究路线和设计参考。

### 想改代码

- [研发流程](./development-workflow.md)：任务分类、方案确认、实现、验证、Review 和交付。
- [Spec 模板](./agents/spec-template.md)：新功能和架构改造的设计、范围与验收模板。
- [本地任务管理](./agents/issue-tracker.md)：`.scratch/` 的 Spec 和任务拆分约定。
- [AGENTS.md](../AGENTS.md)：AI / 开发者执行规则。
- [CODING_STANDARDS.md](../CODING_STANDARDS.md)：编码规范。
- [GLOSSARY.md](../GLOSSARY.md)：统一术语。

### 想看行为契约

- [docs/contracts/](./contracts/)：行为验证和长期契约。

### 想回顾某次审查结论

- [docs/reviews/](./reviews/)：某一时间点的审查结论与过程，是记录而不是规格。
- [2026-11-20 Tool Registry / Tool Execution 审查](./reviews/2026-11-20-tool-registry-execution.md)：Review Only 历史记录；F-001/F-002 已由 #69/#70 修复，F-003/F-005/F-009/F-011 由 #73 处理，报告正文保留原文。
- [2026-11-20 评测基线报告](./reviews/2026-11-20-eval-baseline.md)：checkers-v2 三轮真实基线的环境、稳定性、Token 归因与优化建议；是记录，不是新成绩。
- [2026-11-30 第一至第九课基础架构重新审计](./reviews/2026-11-30-lesson1-9-architecture-audit.md)：对比 Claude Code 2.1.88 与 agent-Kernel `main@9cdb3c1` 的调用链审计，给出保留 / 简化 / 合并 / 删除清单与 Session、Outbox、记忆的取舍；审计时未改代码，结论待用户裁决。
- [2026-12-12 专题三联合验收](./reviews/2026-12-12-topic-03-joint-acceptance.md)：上下文工程与记忆工程的本地可复现验收矩阵、证据入口与未覆盖边界（真实模型专项仍待授权）。

### 想知道 Agent 到底好不好用

- [整体评测体系](./evaluation-system.md)：P1 数据采集、P2 费用与盲审、P3 A/B、P4 复杂任务。
- [eval/README.md](../eval/README.md)：评测方法、P1–P4 评测体系、归档格式和成本口径。
- [eval/baseline.md](../eval/baseline.md)：当前套件 v7（尚无真实模型基线）、上一套件 v6 三轮历史基线与更早的 checkers-v2 历史基线。
- [docs/eval-diagnostics.md](./eval-diagnostics.md)：固定基线和诊断。

## 文档怎么分工

| 文件 / 目录 | 负责什么 |
| --- | --- |
| `README.md` | 项目首页 |
| `docs/README.md` | 文档导航 |
| `docs/architecture.md` | 当前真实架构 |
| `docs/configuration.md` | 配置和启动 |
| `docs/tui.md` | TUI 使用和设计边界 |
| `docs/development-workflow.md` | 研发流程 |
| `docs/agents/spec-template.md` | 功能设计模板 |
| `docs/design/` | 稳定设计原则与设计说明（含已实现能力与跨产品方向提案；提案中的能力不代表已实现） |
| `docs/proposals/` | 待评审的架构改造提案（未批准、不代表当前实现） |
| `docs/contracts/` | 行为契约 |
| `docs/adr/` | 为什么这么设计 |
| `docs/reviews/` | 某次审查的结论与过程（记录，不是规格） |
| `docs/course/` | 研究课程，不代表当前实现 |
| `AGENTS.md` | AI / 开发者怎么改 |
| `CODING_STANDARDS.md` | 代码怎么写 |
| `GLOSSARY.md` | 术语怎么统一 |
| `eval/` | Agent 实际表现 |

## 一个硬规则：课程不是实现

课程里讲到的能力，不会自动进入 agent-Kernel。

必须经过：

~~~text
研究
 ↓
当前需求判断
 ↓
设计
 ↓
实现
 ↓
测试
 ↓
eval
 ↓
成为当前能力
~~~

所以判断当前项目“有没有某个功能”，永远先看当前代码和当前架构文档，不看课程目录。

## 文档可信顺序

发生冲突时按这个顺序检查：

1. 当前代码。
2. 当前架构文档。
3. `AGENTS.md` / `CODING_STANDARDS.md`。
4. 当前有效 ADR。
5. README。
6. 历史 ADR、课程和其他研究资料。

历史资料可以解释“为什么走到今天”，但不能覆盖当前实现。
