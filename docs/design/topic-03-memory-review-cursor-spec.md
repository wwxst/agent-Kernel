# 专题三 · 记忆工程第六单元：增量游标与记忆生命周期

- 日期：2026-12-02
- 状态：源码研究与实施裁决；未实施或验收。
- 固定基线：4029ff2562ef6f162b299d92ac22773839cf1feb，PR #75 open、mergeable=false。
- 上位设计：[JSONL 会话](topic-03-session-jsonl-spec.md)、[上下文工程总体实施](topic-03-context-engine-implementation-spec.md)、[Auto Memory](topic-03-auto-memory-extraction-spec.md)、[附件生命周期](topic-03-attachment-lifecycle-spec.md)。
- 本轮实际打开 /mnt/data/claude-research/01-cli-source-only.zip，读取 CLI 2.1.304 发布模块 chunk-cjjvvxfq.js、chunk-r1ps9hg8.js、chunk-1vdc3qtt.js 的定义、导出与 worker 状态接线；物理行号不是官方稳定接口。未执行 Claude，未验证远端持久化服务的实际交付保证。

## 1. Claude 的实际游标和恢复

chunk-cjjvvxfq.js:18：
- nt(e,n) 统计游标 n 之后 type=user/assistant 的消息数量；找不到 UUID 时回退为当前集合内的全部此类消息数。Ht 同样在找不到锚点时返回当前集合。不是对原始 JSONL 所有历史的完整扫描保证。
- Ce 检测范围内记忆写入，dt/rt 判断新用户 prose；部分路径发现写入或不足 prose 会跳过整个范围。此前第五单元已裁决不盲目照搬整段跳过。
chunk-cjjvvxfq.js:21 O8r 内：
- r 是内存游标，u(p) 在 p 存在时设置 r=p，清除重审标记 s 和连续失败 o；b 是 cadence 计数。xe 冻结 context.messages P，取其末尾 UUID，而不是抽取完成时任意更新后的全局末尾。
- 普通本地文件路径 aA 返回后直接 u(P.at(-1)?.uuid)，即使保存文件数为0；异常 catch 不走该正常推进。未发现该分支对 maxTurns、部分写入和完整审阅建立严格独立提交凭证，不能将返回等同全部审阅。
- MCP 路径区分实际写入 se、较新 prompt 导致的写入拒绝 Me、API 错误/到达 turn cap 的未完成 pe。se>0 或 Me===0 且非 pe 时推进；否则 y(...) 保留重审标记。y 在非新 prompt 拒绝的连续提前停止达到 ot=3 时主动推进，并明确日志说这些 turns 不再审阅。不是所有本地提取一律失败3次推进。
- 忙时 At 将 I 替换为最新完整 context；finally 取 trailing context，在 we<=1 时继续 xe，特定 cadence/idle 配置另有路径。最新快照与游标一起使用，比只保留最新单轮 Journal 完整，但父上下文压缩后不保证旧原始证据仍存在。
- MCP carryAcrossRestarts 条件下 oe(p,x) 保存 {turns:b,cursor:r??null,tail:p.at(-1)?.uuid??null,passAt:x}，包括计划调度的 passAt。_e 首次恢复读取 restoredPlace/At；若 passAt 非空且恢复时间>=passAt，把先前计划 pass 计作已运行，选 tail 而不是旧 cursor，并令 b=0；只有锚点仍在消息集合才采用。该逻辑确有可能在仅调度、尚未完成的情况下跳过历史，不能称强一致已审阅证明。
- Fli 设置经 HYs 解析的 restoredPlace 与当前恢复时间；Hli 注册 savePlace。chunk-r1ps9hg8.js:11 导出 restoreMemoryExtractPlace/onMemoryExtractPlace；chunk-1vdc3qtt.js:100 从 restoredWorkerState.internal.memory_extract_place 恢复，:107 注册回调并经 lI.pushIfChanged 传递内部元数据。这是已核实的 worker 元数据接线，不等于所有普通本地 CLI 都将游标保存至 JSONL，也不证明远端提交成功。
裁决：采用稳定 UUID、冻结范围、连续增量、忙时合并和有界失败保护；不采用计划执行时间推断已完成，不因一次写入或三次失败自动跨越未审阅证据。

## 2. 当前 Agent-Kernel 的具体缺口

固定基线重新读取：
- src/memory/session.ts:1002–1082 的 pendingJournal 只保留最新单轮，旧轮被覆盖；没有按原始历史稳定游标取连续范围。现有 reset/flush 保护任务回调和诊断，但不是跨进程的待审阅进度。
- src/memory/store.ts:468–516 save 和 :521–576 forget 在短锁内校验 extractor generation/revision，主 Agent 修改前推进 generation；forget 即使目标不存在也推进，删除前落 dirty。此为现有防陈旧写入基础，应保留。generation 只拒绝捕获旧代数的任务；若重启后给旧证据重新绑定最新代数，它本身无法证明旧事实仍可保存。故不能以持久游标重放直接替代删除保护。
- 上位 Session Spec 已确定每行稳定 UUID、单 writer、Run 终态、原始历史不随语义压缩删除；但没有记忆审阅完成记录。本轮补充最小记录，不另建持久队列或第二份权威历史。
这些是静态代码/设计依据，未运行构造反例测试。

## 3. 正式实施契约

### 3.1 每会话一个持久审阅位置

使用原始 Session JSONL 的稳定物理记录顺序（合法记录、UUID 去重），不是有效 Context View 的数组下标、当前摘要 UUID、工具结束时间、文件字节偏移或全项目通用时间戳。每个主会话独立，初始从 session-created 后开始；默认只审阅已达到真实终态的业务 Run，范围结束锚定 run-finished UUID。子 Agent 原始日志不独立自动抽取；需要时引用父会话已确认结果。辅助模型和派生附件不算新用户证据。
新增一类宿主元数据 memory-review，沿用 JSONL uuid/sessionId/timestamp/schemaVersion。最小语义：fromExclusive（null 或上一已审阅终点）、through（本次固定 Run 终态 UUID）、status（reviewed / skipped-no-evidence / deferred / blocked）、reviewId、必要 reason、实际操作结果摘要及失败次数。status=reviewed 或可确定无新可保存证据的 skipped-no-evidence 才是推进记录；deferred/blocked 只记录未完成状态和重审起点，不推进。可从这些记录恢复连续 reviewedThrough；不为每个消息增加 reviewed 布尔值，也不更新原始记录。仅在宿主真实写入确认后更新内存位置。
校验 fromExclusive 等于当前连续已确认位置，through 是同会话已存在合法终态且物理上在其之后；范围不越过完整性损坏/未知证据，不引用别的会话、未来记录或被压缩后的派生摘要冒充真实历史。最新记录不能仅凭时间戳覆盖旧有效位置；损坏或缺失锚点时回退到最后可验证的位置，明确诊断，保留原始证据，不盲目将全量历史重新抽取（删除保护必须先通过）。

### 3.2 冻结范围与合并

每次主业务终态将可审阅上界设为真实最新已完成 Run；活动 extractor 冻结 start/end UUID 与本次来源身份。A 在飞时 B/C 完成只更新最新待处理上界，A 完成后从其已确认位置连续取 B、C；A 未完成则保留其范围。pending 只是可从日志重建的内存上界，不保存多份 Journal，也不另开文件队列。
按第五单元真实模型预算选可容纳的连续完整 Run/证据组。正常以 Run 终态作为推进边界；若单 Run 超出一次抽取预算，则同一 Run 内可分批读取/审阅，但首版保守地在该 Run 完整审阅并确认后推进到其终态；中途部分写入如实保留，重新开始时先查已有主题/已确认操作。不得从中间截断用户陈述后直接标整 Run 完成。确实无法容纳/核实的证据记录 blocked 和真实原文定位，禁止无限花费请求；后续按明确重审入口或第七单元受限 Dream 处理，但 Dream 不自动获得推进游标的权力。
按原始记录区分用户要求、历史 assistant 上下文、真实工具状态、记忆操作及派生附件。旧摘要仅辅助理解，不替代待审阅原文。用户要求忽略记忆的范围不自动进入提取；明确不留存/忘记的信息须遵循删除策略，不能只作为普通重试输入。语义压缩、微压缩均不改动审阅位置。

### 3.3 推进条件、部分成功和提交故障

- 只有完整选定证据范围实际交给受限 Extractor，获得明确正常审阅终态（约定最终 DONE，既可有成功写入也可无变化），没有未解决的必要写入错误、遗漏证据、截断、预算终止或取消，且记忆修改结果已核实，才可追加 reviewed。DONE 是模型报告而非语义准确率证明；宿主同时核查实际操作、输入范围和终止原因。对确定无真实新增证据的廉价 skip，可追加 skipped-no-evidence，记录原因；不能因一个直接保存、普通短句词法未命中或时间经过跳过含其他潜在事实的范围。
- 已保存 A、保存 B 失败或后续超时：A 的真实落盘保留，游标不推进。重审先读已有主题、比较规范化事实/实际 revision，完全相同的写入按无变化处理（不重复 bump/重写；具体去重第八单元）。不复制已经成功的事实，不假装部分写入已回滚。没有实际语义去重测试前不承诺零重复或 exactly-once。
- 先确认主题写入/删除与必要索引失效状态，再写 memory-review 完成记录；索引为可重建派生物，若主题已成功而索引更新失败，有明确 dirty/诊断和可读取事实证据，可确认主题结果，不伪造索引成功。游标写入失败则保留待审阅，恢复时看实际有效记录。若写入状态未知，停止该 writer 的推进，等确认或恢复扫描；不推断已提交/未提交。该顺序提供可重审的至少一次处理机会，不是 Markdown 与 JSONL 跨文件原子事务。禁止先推进游标再保存记忆。
- 并发下采用已有单会话 writer 与短锁，不持记忆锁等待模型。任务结果核实与关键提交前检查当前任务身份、取消、原始范围完整性及记忆变更防护。主 Agent 已有的直接写入结果用稳定源记录/目标 revision 抑制对应事实，不用模型生成的文件名清单作为唯一完成证明。不同进程共享同一项目记忆时仍须 generation/revision 比较，首版不增加分布式锁。
- 沿第五单元单次请求/工具/Token/时间预算。相同起点范围连续3次实质失败则记录 blocked，并暂停自动重试该起点；不自动跳过范围，不因新任务到来刷新失败次数反复付费。取消、禁用、无预算及来源冲突按 deferred，不计实质失败；明确原因解除（例如配置修复、用户主动重审）可有界恢复。提供可见待审阅范围/原因和最小手动重审操作入口，不另建队列 UI。默认不并行审阅同会话后段以规避被阻塞的前段；该保守策略可能延迟新事实提取，显式 memory_save 仍可使用。后续真实评测再决定是否需要稀疏审阅记录。

### 3.4 退出、重启和删除安全

- 沿用 CLI 正常退出最多15秒、TUI 5秒、reset 2秒及取消后的短 grace 策略；先关闭新抽取准入、尽量完成已接受任务/审阅记录，再关闭 Session writer。期限到取消未完成抽取，保留原始范围，已确认写入不撤销。非合作客户端迟到不得获得新写入或修改当前会话进度的权限。
- resume 读取实际最新可验证 memory-review 与后续已终态原始记录，下一次合格 Run 终态（或显式重审）继续；不因恢复进程就强制发模型请求。reset 新会话用独立游标，不删除旧文件；已关闭的旧会话待审阅状态仍在原日志，显式恢复可继续。跨会话历史整理是 Auto Dream 的独立职责；不为所有历史会话建设常驻 backlog worker，也不宣称不 resume 的历史会自动被增量 extractor 全部处理。
- 当前 generation/revision 仅挡住旧运行任务。对延迟证据、resume、Dream 需要第八单元确定持久删除防复活边界及来源证明；旧证据不能换新 generation 后盲目重放。实施顺序中，在该契约完成并验收前，遇到用户 forget/来源不明的记忆变更或无法证明旧证据仍有效，保守标记相关待审阅范围 deferred/blocked 并禁止自动重审写入，允许真实新用户明确要求重新记住；不靠清除 pending、推进游标或删除原日志冒充解决。第八单元细化范围内无关事实的安全重审与跨会话防复活，不在本章宣称完整语义删除。
- 第九单元 GC 必须保留尚未审阅/阻塞范围及当前 cursor 锚点、必要引用；在 GC 规则正式验收前不启用自动物理删除。用户明确删除会话/记忆走独立可核实删除语义，不能被恢复/GC/Dream 重新引入。
- 状态诊断展示 reviewedThrough、未审阅 Run 数（可确定时）、active/deferred/blocked 原因、部分成功操作与真实 usage；不要为观测复制用户全文或秘密。任务统计与游标推进是两个口径，已付费、已返回、已保存一条均不证明完整审阅。

## 4. 验收与边界

脚本化故障注入：A 在飞、B/C 接续，连续不漏；成功无写入可推进、直接写 A 仍审阅 B；部分写入/工具失败/DONE 但存在未解决错误/输入被裁剪/预算或取消不推进；主题提交后游标写失败、半行与未知提交、重启后去重重审；同会话/跨会话 UUID 隔离、并发追加与冻结上界、压缩后原始范围可读；三次失败阻塞而不越过，恢复有界；退出/reset 后旧任务无新写入、显式恢复接续；旧证据遇 forget 禁止自动复活、GC 保留未处理记录。使用现有完整 CLI/TUI 装配与 npm run check、npm run architecture:check、三平台 CI。真实模型评测待授权，统计漏记/重复/跨重启恢复/实际请求成本与人工语义判定，mock 不能证明真实记忆准确率。
本轮只完成静态源码研究和设计，未改 src/test、未运行产品测试或真实模型、未合并 PR。memory-review 记录、完整审阅后推进、三次失败保留并阻塞、每会话游标及保守删除安全门槛是本项目裁决，不是 Claude 原样复制。Claude MCP 远端实际持久化、其他宿主及功能开关未全部核实。下一单元：Auto Dream 自动记忆整理，研究触发条件、跨会话证据、整理权限、费用和与增量提取的分工。