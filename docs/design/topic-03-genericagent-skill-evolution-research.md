# 专题三 · 第四项：GenericAgent 经验沉淀与技能自主进化

- 状态：阶段研究成果，待统一架构审核；不是实施 Spec。
- 研究版本：lsdefine/GenericAgent@77a7e37ed3577f3b963b809f7e40cf32c58672ce
- 源码基准：https://github.com/lsdefine/GenericAgent/tree/77a7e37ed3577f3b963b809f7e40cf32c58672ce
- 承接：[专题三目标](topic-03-context-memory-skill-evolution-goals.md)、[Claude 上下文与记忆研究](topic-03-claude-context-memory-research.md)。
- 原则：以 Claude Code 的成熟上下文、记忆及 Auto Dream 机制为基准，GenericAgent 补充经验准入、工作检查点、能力沉淀和技能进化。允许破坏性架构重构。

## 1. 源码证据与经验准入

实际读取的关键文件：
- memory/memory_management_sop.md：L0 管理规范、行动验证、反向预测未来场景、复用价值筛选、归纳、分层与脚本沉淀。
- memory/memory_cleanup_sop.md：索引精简、ROI、幽灵指针检查、过时与错误内容淘汰。
- ga.py：do_update_working_checkpoint（约 455–464 行）、do_start_long_term_update（约 513–526 行）、_get_anchor_prompt、turn_end_callback。
- assets/tools_schema_cn.json：两个工具的触发建议和输入约束。
- assets/insight_fixed_structure.txt：修改自身源码前请示、按需查记忆及修改规则。
- memory/morphling_sop.md：目标、测例、组件取舍、对照验证。
- reflect/goal_mode.py：预算、唤醒次数、交替检验与改进、收口。
- memory/goal_hive_master_duty.md、memory/goal_hive_sop.md：多 worker 分工、最优已验收版本锚点、反向质疑、证据验收。
- memory/autonomous_operation_sop.md、memory/autonomous_operation_sop/helper.py、memory/checklist_helper.py：SOP 与实际可执行辅助代码。
- reflect/autonomous.py、reflect/scheduler.py：反思触发与定时任务、L4 周期归档入口。

GenericAgent 的价值在于把记忆当成未来执行需要的信息差，而不是任务流水账。保存前判断：
1. 未来是否存在明确复用场景？
2. 重新获得信息的成本是否足够高？
3. 剥离本次任务特例后，什么因果机制或稳定常量仍成立？
4. 应在哪个使用范围内提供该知识？

易查细节、临时路径、PID、一次性状态、模型猜测等不宜长期保留。技术经验与脚本需要真实执行或其他充分的可核实证据。用户明确陈述的偏好、约束和决策本身可以作为来源，不强求工具验证；避免机械照搬 No Execution, No Memory。失败任务中的真实失败规律可转成经过核实的纠错经验，不把未验证的推测记录成事实。

原则融入 Claude 风格 Auto Memory 和 Auto Dream，而不是新建五层记忆体系。索引只需帮助未来找到知识，正文按需读取；合并重复经验，保留必要前提、来源及不确定性。不能把 SOP 的经验规则自动提升为可信系统指令。

## 2. 从经验到能力

三种逻辑产物：
| 产物 | 内容 | 示例 |
| --- | --- | --- |
| 事实与经验 | 稳定事实、纠错规律、关键约束 | 父进程退出不等于子进程树已清理 |
| SOP / Skill | 可复用的工作方法、触发条件、前提和验收线 | 跨平台进程清理专项审查 |
| 可执行脚本 | 确定性操作、参数化接口、输出契约、失败语义 | 验证残留子进程的测试辅助程序 |

GenericAgent 的 L3 目录同时包含 Markdown 和 Python。已读取实际的 checklist_helper.py、autonomous_operation_sop/helper.py；仓库树还包含 ocr_utils.py、ui_detect.py、procmem_scanner.py 等。文件存在证明知识与脚本可以共同组织，不证明这些程序均由 Agent 自主生成、验证或自动发布。

应复用现有 Agent Skills 生态的 SKILL.md、references、scripts 等组织能力。固定经验和可变参数分开，避免把一次性代码永久化；脚本有真实价值才生成。不能要求每条记忆都升级为 Skill，不能将简单常识封装为工具增加负担。

## 3. 触发与工作检查点

ga.py 的 do_start_long_term_update 会加载记忆管理规范并返回提示，引导模型检查旧知识、合并、提炼、删除冗余。工具 schema 要求超过 15 轮的任务沉淀，程序拒绝 current_turn 小于 10 的调用。前者是模型行为要求，并非每次完成任务都由程序强制触发。

不增加重复的 start_long_term_update 工具或独立整理循环：由 Claude 风格抽取器和 Auto Dream 负责受控触发，GenericAgent 的判断规则作为内容准入标准。

update_working_checkpoint 保存关键工作信息；schema 提出约 200 Token 的工作便签，函数本身未强制执行该长度。_get_anchor_prompt 有条件注入 key_info、近期 30 条历史及折叠的更早历史；turn_end_callback 在特定轮数提醒更新检查点、写文件或刷新长期记忆。不能将其解释为每次模型请求必然执行全部注入或真正压缩服务端历史。

建议将检查点融入上下文恢复的 Runtime State，避免单独再做一套摘要系统：
- Todo：待办与完成状态。
- Working Checkpoint：当前目标、仍有效的约束、已证实的关键发现和恢复入口。
- Compact Summary：较早历史的交接信息。
各自记录独有信息，预算和版本由程序校验，短任务不强制产生额外模型请求。

## 4. 自主改进与能力吸收

Morphling SOP 的可复用方法：锁定目标 → 提取测试 → 拆组件 → 决定调用/重写/舍弃 → 最小验证 → 对照评测 → 固化能力。建议沉淀为专业 Skill，而非写死到 Agent Loop。

Goal Mode 的实际代码在外层 check() 按预算与唤醒次数控制，默认 1800 秒 / 50 次唤醒，预算结束进入收口。提示要求交替检查和改进，且不允许无改动。不等于在途任务必有硬超时，也不能证明每轮质量提升。Goal Hive Master SOP 倡导保留当前最优已验收版本、独立检查、变差回退及证据验收；这些主要是行为规约，不是内核强制事务。

采用目标、验证、改进、回退思想；不采用必须耗尽预算才停、不必要改动、另建 Goal Hive 协作系统。达到验收线或者边际收益不足时可结束，运行中预算和取消必须有程序约束。

## 5. Agent-Kernel 的技能生命周期（自主设计提案）

真实任务执行及证据 → Auto Memory 提取 → Auto Dream 归纳 → 判断可复用性 → 生成候选 Skill 或脚本 → 独立验证 → 正式发布 → 后续使用反馈 → 升级、回滚或淘汰。

一次充分验证的任务也可以直接形成候选，不必固定等待多次任务或下一次 Dream。不是每轮都生成技能；候选、验证及发布是我们提出的改进，而非 GenericAgent 已实现的完整自动流水线。

要求：
- 候选技能不进入正式发现目录，避免验证前自动激活。
- 候选应附来源、适用范围、前提、依赖、测例、版本及验收证据；验证不只听生成者自述。
- 以与原方案相同的任务测例比较正确性、失败率、Token、耗时和副作用；收益不足不发布。
- 正式技能使用同一加载体系；升级可回滚到经过验证的版本；删除和过期失效要传播到已加载附件。
- 新生成脚本属于不可信代码。Full Access、工作目录或提示词不是沙箱；未建立足够隔离与授权机制前不自动执行或发布未知脚本。
- 知识进化、技能进化与内核源码自我修改分开。GenericAgent 的 constitution 也要求修改自身源码先请示。破坏性架构重构授权不等于运行中的 Agent 可以自动修改并部署自身版本。

## 6. 裁决

| 机制 | 结论 |
| --- | --- |
| 五层记忆与独立长期整理 | 不照搬，融合 Claude Auto Dream |
| 经验准入、反向预测、归纳 | 采用并区分证据类型 |
| 工作检查点 | 融入 Runtime State |
| SOP / Skill / 参数化脚本 | 采用能力沉淀思想 |
| Morphling | 形成专业 Skill |
| Goal Mode | 吸收验证迭代思想 |
| Goal Hive 新协作系统 | 暂缓 |
| 耗尽预算才停止 | 不采用 |
| 候选技能独立验证、发布、回滚 | 自主设计补充 |

本轮为源码及 SOP 研究，没有运行 GenericAgent 自主生成技能、脚本验证或对照评测；未证明其自主进化的实际成功率。程序行为、模型提示约定与自主设计提案必须分开。下一步统一架构设计与七方向对抗式审核。
