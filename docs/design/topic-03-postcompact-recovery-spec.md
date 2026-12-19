# 专题三 · 上下文工程第八单元：Post-Compact Recovery 压缩后主动恢复

- 日期：2026-12-02
- 状态：源码研究与实施设计，尚未实现或验收。
- 固定基线：94b4cc83c781f89c233d09b9df33481df04f1c50，PR #75 open、mergeable=false。
- 上位设计：[JSONL 会话](topic-03-session-jsonl-spec.md)、[动态组装](topic-03-context-assembly-spec.md)、[窗口预算](topic-03-context-budget-spec.md)、[自动压缩](topic-03-autocompact-spec.md)、[手动压缩](topic-03-manualcompact-spec.md)、[紧急压缩](topic-03-reactivecompact-spec.md)。
- 本轮实际读取 /mnt/data/claude-research/01-cli-source-only.zip 内 01-cli-engine/cli-2.1.304/modules/chunk-4b60tdnk.js 的函数定义与调用；以下为发布模块物理行号，不是官方稳定接口。未运行 Claude。

## 1. Claude 的真实恢复链

- :2663 tkr 在生成有效摘要后，通过 iKn 快照 readFileState，清空 readFileState、调用 zq 重置 memorySelector，再调用 Uve(snapshot,context,[],...)；全量压缩的 messagesToKeep 为空。
- :2598 Gvr 对紧急/手动压缩使用同类快照和重置，传入实际保留消息；Uve 异常时有 nar 回退，恢复计划模式、目标等少量信息并返回空 hookResults。不能把所有恢复错误都解释为整个压缩必然失败。
- :2664 Uve 统一收集文件、任务、计划、已调用技能、工具/Agent/技能目录、MCP、环境等条件性附件，主 Agent 还有 SessionStart(compact) hook；主/子 Agent、保留消息、功能开关和工具可用性均影响结果。
- :2661 jU 的组装顺序：boundaryMarker、summaryMessages、可选 replacement、messagesToKeep、attachments、hookResults。:2663 tkr 与 :2598 Gvr 都重新统计组装结果的大小。
- :978 zq 清空 selector 的 stateByDir 和 lastUsage；这证明旧选择状态需要失效，不证明 Uve 会把所有旧长期记忆正文自动加载回来。

## 2. 六类重点恢复对象

### 2.1 最近读取的文件

:2664 Clr 读取压缩前 readFileState 快照，排除计划文件、另有专门加载路径的指令文件、已在保留消息中有有效 Read 证据的文件和其他特定排除项。Ilr 从实际保留消息的 Read/tool_result 关系识别已存在的文件，忽略已清理标记对应的结果。按 timestamp 倒序选最近文件，再并行调用 RUn 读取；读取失败返回空候选，不把它算成恢复成功。:3341 RUn 有访问范围/读取约束及按实际工具内容生成附件的路径。
:2661 常量 oXe=5（最多选5个文件），rXe=5000（每次读取传入 maxTokens），klr=50000（对恢复附件序列化内容估算的累计上限）。50K 并非每次实际消耗或模型窗口固定比例；单文件预算与附件序列化开销口径不同。正常不重新读整个工作区。
裁决：采用最近实际读过文件的状态与有限重读。只跟踪已成功返回的 read 证据（规范路径、实际区间、时间/版本、来源消息 ID），必要时重读当前版本，不能把旧摘要中的文件名当成读取成功。保留消息中已有对应有效内容则不重复恢复。文件变化明确标识新版本；删除/不可读给出必要定位或简短状态，不伪造原文。沿用现有 Workspace 读取与分页/路径约束，不增加第二套文件 I/O。首版最多5个候选文件、每项最多5000估算 Token，并服从第4节共享预算；部分读取保留实际范围，不能标成完整文件。

### 2.2 已调用的技能

:2664 Alr 获取该 Agent 的 invoked skill 集合，按 invokedAt 倒序，忽略无内容及特定不可用 MCP 技能；EOt (:983) 判断保留消息是否已有 invoked_skills 附件或实际技能正文，附件已在则跳过，body 路径仍可能形成恢复记录（不能简单说两类都跳过）。Dlr 按 sXe=25000 累计估算预算、Slr=5000 单技能目标（超过时用约4字符/Token裁剪并标记）；部分裁剪/跳过会更新内部 skill 内容状态。
裁决：目录不等于技能正文；恢复当前任务实际读取/调用的 SKILL.md，而不是所有可用技能。使用已用技能的稳定路径、版本及真实内容证据。保留段已有相同版本正文不重复；正文预算不足时明确省略并保留可读路径，不把截断说明当完整技能。文件已变化/删除不能静默恢复旧版本为现行要求。参考每项5000、累计25000的源码参数，实际服从共享预算和小窗口适配。继续采用既有 Skills 发现/按需 read；不开发自动技能进化。

### 2.3 计划及 Todo

:2664 xlr 调 GXe 读取计划文件内容，生成 plan_file_reference；SXe 仅在 plan mode 产生相应模式附件。Claude 这些机制不等于我们 TodoManager 的逐项状态。
裁决：以现有 TodoManager 为计划状态唯一权威；恢复最新真实清单及状态，不让摘要模型根据旧记录猜任务完成情况。当前并无独立 plan mode，采用恢复思想而非新增计划模式产品。通过已验证的 todo_write 成功状态在 JSONL 保存可恢复的计划快照/记录，清空也是有效更新；重启从最新有效记录重建，不执行 todo_write 的业务副作用。压缩不改变真实清单，正常请求仅在实际有效内容缺失/变化时注入短附件。

### 2.4 子 Agent

:2664 Plr 枚举真实 local_agent task，过滤已 retrieved、pending、自身及其他特定排除项；为有效任务生成 task_status（ID、描述、状态、运行进度摘要/错误、条件性输出文件引用、可否继续）。Uve 中该路径在特定 agentContext 时跳过。
当前 src/cli.ts:586–625 runSubagent 创建隔离实例，await child.run 完成后返回结构化 outcome；子 Agent 不是后台驻留任务。src/tools/subagent.ts:81–84、402–444 提供完成/失败/取消结果。
裁决：不为模仿 Claude 新造后台子 Agent 调度器。当前恢复父会话已接受的重要子任务结果/失败及独立 child session 引用；结果已在保留消息或摘要中足够表达则不重复整个子日志。不能把已完成任务说成仍在执行，更不能恢复时自动重跑子 Agent。未来若具备异步子 Agent 再直接接其真实状态提供方。

### 2.5 后台 Shell

:2664 Mlr 只选择 local_bash、running、isBackgrounded、有 toolUseId、属于当前 Agent 的任务；附带 taskId、状态、简短命令/描述、条件性输出文件路径。wlr=200、blr=500 为对应文字裁剪参数，不是任务日志全文。
当前 src/tools/workspace.ts:329–366、426–433 已有 BackgroundJob、jobs Map、cursor、status、exitCode；:1126、1143–1194 使用 job ID 和增量 shell-output；:1218–1231 区分 killed 与 unverified。
裁决：直接从现有 Workspace 读取只读状态快照，恢复任务 ID、当前状态、命令摘要及现有 shell-output/shell-kill 使用入口；保留必要的退出/清理未确认信息。绝不调用 readJobOutput 来构建快照（它会推进日志 cursor），不重启命令、不轮询、不清空真实任务注册表。恢复与压缩前后 jobs、cursor、运行进程保持一致。跨进程恢复只认有持久记录且重新验证的实际状态；旧 PID 不代表可继续控制的任务，未知/未确认如实报告。

### 2.6 记忆和其他动态内容

:2664 Uve 还调用 TUn、pTe、CUn、F7e、$7e、fZt、pun、mun、uSt 等，补充实际可用工具、Agent/技能目录、MCP/环境与其他条件性附件。例如 :3338 pTe 根据保留附件的已知 Agent 类型计算增删；pun 处理环境快照；:41 uSt 恢复输出风格/语言；:2664 Olr 恢复特定未消费 handback queued_command。部分依赖功能开关。
裁决：继续统一 Context Assembly。当前可信项目规则/系统规则重新组装；工具、技能目录以当前实际可用版本为准；记忆索引与召回根据压缩后真实有效附件重新评估，旧 surfaced 不能永久排除已不在请求中的记忆。不得把全部长期记忆重新注入，不复活已删除记忆；按需异步召回与具体抽取在第二阶段细化。无现有需求的 MCP/IDE/Goal/计划模式/远程附件及通用 hook 平台不在本单元增加。

## 3. Agent-Kernel 已有基础及重构点

固定基线源码：
- src/core/session-context.ts:761–855 生成摘要、保留旧消息、验证并替换 messages；当前没有统一 post-compact 附件恢复调用。:1045 起校验 system、工具配对、当前任务及缩小；保留这些保护，扩展到恢复后的完整请求。
- src/tools/todo.ts:25–75 已有真实计划、原子校验和 render；src/cli.ts:470、479 直接 new TodoManager 交给工具，需在装配处保留引用以提供只读快照。为 JSONL 恢复增加最小结构化 snapshot/restore，而非解析展示文本。
- src/tools/workspace.ts:463 起已有有界 read，:2201 工具包装层；在实际成功读取结果后记录规范来源/范围及版本，不从普通输出文字猜测。
- src/cli.ts:466–479 负责 Workspace/Todo/Subagent 装配；:519 技能目录、:542 记忆提供方。core 继续不 import tools/memory；由 CLI 注入所需快照/读取能力，沿前章单一附件收集入口，不引入插件注册中心。
- src/memory/session.ts:413–495、558–580 使用 selectedFilenames 和 surfaced；本轮只裁决压缩后的有效性与失效，完整记忆召回在 Memory 专题设计。

## 4. 统一恢复流程与预算

所有 auto/manual/reactive 共用 Context Engine 的 post-compact 恢复阶段；不另外调用摘要模型，不启动任务。基本流程：
1. 压缩开始时保留旧有效视图与已读/已用证据快照；真实运行状态不被清空。
2. 生成摘要候选与保留消息，按新的有效视图识别仍然可用的文件/技能/附件，计算缺失项。
3. 先获取必须继续工作的当前任务/规则/未消费批次及实际任务状态，再恢复当前技能和最近文件等可选上下文。采用有限候选，不做额外全库扫描或模型选择请求。
4. 共享预算按第三单元模型窗口策略计算：先计基础新候选（system、真实用户任务、摘要、保留消息、工具定义及必要动态信息）；可选恢复只使用剩余空间，并保留后续任务运行余量。初版可选附件总估算额度取 min(50000, floor(usableInputTokens*0.20), max(0,compactAt-baseEstimatedTokens-runHeadroom))；runHeadroom 初值取 min(8000,floor(usableInputTokens*0.05))。文件/技能类别上限仍生效，但不是独立可相加的预算。未知窗口采用已有字符预算等价限制，不假装精确 Token。百分比与共享上限是本项目首版参数，待真实评测校准。
5. 按必要性及最近使用顺序加入；某项过大优先引用/分页，不挤掉当前任务。预算耗尽停止可选恢复；必要信息确实装不下则重新选择压缩候选或报告失败。恢复完毕用实际 provider 请求形状重新计量并验证配对、边界及净收益，防止压缩后马上重新填满。
6. 将摘要、保留 UUID、附件稳定来源/必要版本快照和覆盖范围一起纳入前章已定完整 compact_boundary 逻辑记录。只在写入确认后更新有效视图、已读/技能/记忆有效性及用量锚点。记录派生附件不冒充用户真实发言。可重新读取的内容不额外复制整份会话；跨进程恢复验证来源版本，不能静默用已删除/旧内容充数。
7. 取消/必要恢复失败/无有效净收益时不提交新边界；可选文件单项失败不阻塞其他有用恢复。保持真实 Todo/jobs/工具执行状态和原始 JSONL，不能靠重新运行工具恢复历史。与 Claude 先清缓存再恢复的顺序不同，本项目先构造候选后提交视图，避免失败时旧有效状态被破坏。

## 5. 验收与后续

新增针对现有完整 CLI 装配的测试：最近文件选择和实际范围、保留段去重、文件修改/删除、技能版本/实际使用区别、只读 Todo 快照及重启、清空 Todo 不复活旧计划、后台 jobs/cursor 不变且真实退出状态可见、子 Agent 结果恢复不重跑、跨 Agent/worktree 隔离、记忆删除与有效性失效、共享预算及小窗口、可选失败与必要失败、取消/写入失败不替换旧边界、恢复后请求仍超限不提交、无额外摘要/业务工具请求。原有配对与取消可靠性继续回归；npm run check、npm run architecture:check、三平台 CI。真实长任务与压缩后任务成功率在完整上下文工程收口后评测。

本次实际完成源码静态研究及设计，未修改 src/test、未运行产品或付费模型测试、未合并 PR。共享恢复预算、候选提交顺序、Todo/后台状态快照与同步子 Agent 的适配均为本项目裁决，并非 Claude 原始参数或完整功能复制。下一单元：双重压缩熔断（连续压缩失败及快速重新填满）。
