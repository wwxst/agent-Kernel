# 专题三 · 记忆工程第九单元：记忆与历史会话 GC

- 日期：2026-12-02
- 状态：源码研究与实施裁决，尚未实施或验收。
- 固定基线：3a3fcb13e4f341a848dd3cf2eab682a4b89d4fc3，PR #75 open、mergeable=false。
- 上位设计：[JSONL 会话](topic-03-session-jsonl-spec.md)、[上下文工程总体实施](topic-03-context-engine-implementation-spec.md)、[增量游标](topic-03-memory-review-cursor-spec.md)、[Auto Dream](topic-03-auto-dream-spec.md)、[记忆维护](topic-03-memory-maintenance-spec.md)。
- 本轮在容器实际打开 /mnt/data/claude-research/01-cli-source-only.zip，读取 CLI 2.1.304 发布模块 chunk-rtzgst4j.js、chunk-bfx63tqm.js、chunk-fbwy8s6e.js、chunk-4b60tdnk.js、chunk-akjm7pr3.js、chunk-1vdc3qtt.js、chunk-t4z7bpdw.js 的相关函数。物理行号非官方稳定接口，未运行 Claude 或验证远端保留服务。

## 1. Claude 的两类实际磁盘清理

### 1.1 按期限清理整个历史会话

- chunk-bfx63tqm.js:97 bNt=30；chunk-fbwy8s6e.js:28 设置 schema 的 cleanupPeriodDays 是正整数，描述默认30天、最少1天；--no-session-persistence 另属禁止写入而非普通保留期限。chunk-rtzgst4j.js:11 cb 使用 dr()?.cleanupPeriodDays ?? bNt 计算时间截止线，内部兼容0时返回 null（不执行该期限清理），不能据此说公开设置 schema 支持0。
- 同模块 :11 AIn 对 diskless、设置源禁用、保留设置无法可靠解析、远端托管设置未知等情况暂停；存在管理策略优先路径。et 遍历项目会话目录，A 基于 stat.mtime 与截止时间检查，再按文件类型删除；符合条件的主 JSONL 删除后尝试清理同 ID 的 sidecar、子目录和关联副本，失败计数。没有在这段 et 实现中看到针对本项目式记忆审阅游标或跨文件来源引用的通用保留判据。
- et 的 D 分类回调支持 Desktop/Cowork 豁免：按策略、独立 desktopSessionCleanupPeriodDays、释放标记和有限 head/tail 元数据等决定。不能把普通30天当作所有会话统一实际寿命。其他条件路径与托管策略未全部验证。
- 同模块 :13 Eso 统一运行 sweep、累加实际清理和错误计数；chunk-t4z7bpdw.js:11 存在 housekeeping 触发 Eso 的真实调用，不是每个模型请求执行。该 sweep 涉及多类缓存/任务/归档等，不应无选择照搬删除路径。
- chunk-rtzgst4j.js:13 hr 清理 tiny_memory；wr/De 针对 memory/proposals 下 type=skill-proposal 的过期文件。所核实路径不证明普通 user/feedback/project/reference 主题统一30天淘汰。

### 1.2 单个 JSONL 文件物理压缩

- chunk-akjm7pr3.js:11 xns 读取 CLAUDE_CODE_TRANSCRIPT_LOCAL_GC 或 tengu_transcript_local_gc（代码默认 false）；chunk-1vdc3qtt.js:116 WZt(xns()) 为一处真实接线。chunk-4b60tdnk.js:201 localGcEnabled 默认 false；requestCompact 检查开关、排入 writer 队列。不能声称所有 Claude 默认物理删除已压缩原文。
- chunk-4b60tdnk.js:195 wTs=5242880（5 MiB）、M1=20971520（20 MiB）、Wlo=8*M1、Glo=0.1。:201–202 bytesSinceCompact 的 backstopThresholdBytes 初始 M1，达到增长量时条件触发；:213 skipLowYieldCompact 条件跳过可回收量不足10%的操作并调整阈值。20 MiB 是增长量初值而非文件绝对最大大小；5 MiB 是 performCompactTranscript 的最低文件尺寸，不等于任何超过5 MiB 的文件都触发。
- :215 insertMessageChain 检测 compact_boundary，等待后续 user/assistant 记录再 requestCompact。:192 zFe 逐行规划：找最新边界，按 preservedMessages UUID 或 preservedSegment 父链保留必要原始记录及关联 file-history snapshots/deltas；找不到保留 UUID/链断裂则 abort；保留边界后的记录、部分跨边界父引用、accumulate、必要 last-wins 元数据，并处理特殊 ledger/未知行。kEt/SEt/qFe 生成保留行和替代元数据、统计 reclaimableBytes 和删除 UUID。不能把它概括为删除边界前全部内容。
- :210 performCompactTranscript 本地路径：记录原文件 stat 及头/中/尾采样，拒绝快照尾部非完整行，Rqo 检查原文件状态，两遍读取规划与写入同目录临时文件，检测 inode/大小/采样变化，尝试保留扫描期间追加的完整行，sync 并核对临时文件长度，再检查来源并 rename 替换；失败清理临时文件。采样+stat 并非完整内容等价证明，也不能保证任意外部非合作写者没有竞态。:212–213 storageV5 使用版本/seq 条件原子 replaceRecords（另一路径）。
- 结论：Claude 将上下文压缩、磁盘压缩、整会话保留政策分开，并有低收益保护和失败中止。本项目采用其分离思想和安全发布机制，不复制旧原文自动裁减，因为本项目原始 JSONL 承担完整历史、增量审阅和证据核验。

## 2. 当前项目真实状态与缺口

固定基线实际读取 src/core/context-archive.ts、src/core/session-context.ts、src/core/context-compact.ts、src/cli.ts、src/memory/paths.ts 和上述设计文档。
- ContextArchive 源码类注释和 save/discard：默认临时根目录，按时间戳/随机会话目录存 .txt，引用为 id/path/chars，wx/0600 写入；失败候选的 discard 是 best-effort unlink。明确不做自动保留或过期清理；旧目录不具备未来 Session JSONL 稳定身份。
- session-context.ts:332–333 默认 tmpdir()/agent-kernel-context；:485–520 展示有界归档索引，不等于完整引用清单；:704–739 工具原文先存档再引用，失败候选尝试 discard；:799 起摘要历史归档。cli.ts:178/558 支持 AGENT_CONTEXT_ARCHIVE，:453–458 用户可配置独立工具日志路径。不能假设这些旧文件天然属于某个可安全清理的 Session。
- 总体实施 Spec 已确定新 Session 原始 JSONL、稳定 UUID、有序 viewRefs、归档真实引用、单 writer；第六单元 memory-review 确认审阅范围；第八单元 retention-excluded 不是语义审阅、forgetEpoch 和 pending 删除是独立安全状态。此固定分支尚未实现这些设计，也没有运行期新 GC 证据。本章是后续实施契约，而非现行功能。

## 3. 最终裁决：先保留历史，再回收明确无价值的文件

### 3.1 首版保留策略

- 默认完整保留正常 Session 的真实原始记录、工具原文及必要子会话/归档，不自动按30天删除、不在 compact_boundary 后直接清空旧历史。长期记忆四类主题不适用会话 TTL；MEMORY.md、代数、库身份、删除保护、有效主题来源及 Dream 成功状态不按年龄清理。
- 提供显式配置的整会话保留期限（建议 AGENT_SESSION_RETENTION_DAYS，未设置=不自动删除，启用时建议30天、正整数；非法配置停止清理并报告，不猜默认值）。自动 sweep 只对当前合法项目、非活跃、完整已终态的旧会话进行候选检查；最近真实业务活动时间以已确认 Run 为依据，不用 GC/review/Dream 元数据改写 mtime 当作新用户活动。文件时间仅辅助发现候选，真实活动或记录状态不明则跳过。保留期限是候选条件，不是强制删除权限。
- 提供可审阅的显式本地历史管理：列出大小、最后真实活动、保留原因；dry-run 清理计划与明确会话删除入口。自动 sweep 低频、宿主空闲或正常收尾的有界检查，不阻塞主任务，不新增后台进程或通用调度器。无显式启用不做破坏性定期清理；不以磁盘满作为跳过保护的理由，报真实错误并提示清理。
- 首版不实施 Claude 式自动裁减仍保留会话中的原始业务消息：即便已审阅、已摘要，原文仍可能是未来 Dream 定向核实或用户历史查询所需，且原 parent 链和多次部分压缩引用需要完整记录。物理 GC 优先整会话清理、可证明的孤儿/废弃临时文件、完全冗余的派生元数据。若以后单会话规模实测确需原文分段裁减，应先定义可验证保留锚点/历史缺失语义及明确授权，另行裁决；不建设通用 DAG GC、引用计数数据库或预先发明 checkpoint 格式。这是有意不同于 Claude 的裁决。

### 3.2 判定可清理的必要条件

自动删除整会话前同时验证：
1. 真实 Session ID、项目/实际 workspace 边界、普通受控文件，目录不越权、不跟随 symlink/junction；非当前会话且持有该会话独占锁，已结束、无未知运行结果或未确认写入/清理、无恢复/历史读取维护任务使用。
2. 当前原始记录、已验证终态、审阅位置和记录完整性均可核实；不存在尚未审阅、deferred、blocked、partial 或证据缺失范围。retention-excluded 可跨越增量游标但不是 reviewed；不能据其状态自动删除旧证据。记忆禁用、历史无 epoch、损坏日志或无法确认覆盖时默认保留；用户明确删除另走下节。
3. 没有保留会话的有效引用、当前记忆仍需要的真实来源、未完成 Dream/Extractor 的冻结证据或待解决删除操作等依赖。扫描有限项目范围内实际 JSONL、主题 metadata 和已知归档引用；扫描不完整、未知引用格式、无法确认来源时保守跳过。不用“索引没出现”“Dream 成功过”“上次召回很久”判断无引用。旧会话有来源引用就保留，允许磁盘增长；不为回收而自动删除长期记忆。
4. 已达到显式保留期限，锁内重新核实候选身份、最后真实活动、文件版本、引用和任务状态。只删除该 Session 的受控文件/确有所有权的子目录，不删除项目源码或其他会话；共享/归属不明副本保留并报告。不同进程的读/写/删除必须使用共同的最小会话访问契约：历史读取时在受控句柄/短共享访问保护内取得稳定证据；从读取到记忆写入期间以来源许可/删除状态重新校验，不为整个模型执行持长全局锁。GC 若不能可靠排除活跃读写或新来源引用则跳过。具体锁实现随第一阶段会话锁整合，不发明分布式锁。
自动清理仅需廉价引用检查及文件操作，不调用模型，不自动触发 Dream 来制造“已处理”状态。未达到条件只报告保留原因。保护状态缺失/错误、未知文件类型、版本变化立即中止该候选。

### 3.3 最小局部物理清理

仅回收已证明无引用的临时文件、失败未提交候选归档、重复可重建派生记录；不能删除任一原始真实 user/assistant/tool-started/tool-result/run-finished、未知记录、有效/回退所需 compact_boundary、有序 viewRefs 递归所需旧摘要、必要 microcompact/attachment、原始链锚点、连续 memory-review 证明、retention-excluded/blocked 状态或来源引用。不能仅根据最新边界删除旧边界。保留原始 UUID、parent、真实顺序及归档内容。对当前恢复与旧边界回退均有等价性证明才允许派生记录删减；无法证明则直接不重写。首版不必为了模拟 Claude 的 GC 数量制造可删派生记录。
若实际存在可回收的冗余派生记录并值得重写，可参考 Claude 5 MiB 文件下限与10%净收益初值，仅用作局部重写准入，不作为会话保留条件；不引入20 MiB自动增长触发和反复扫描服务。写入及替换由已有 Session writer/锁串行控制：排空已接受记录，阻止同文件并行 append、GC、删除；冻结来源身份/大小/稳定版本；流式有界解析及同目录新文件（独占创建、私有权限）写入；重新解析临时文件，验证原始消息集合、有效视图与合法回退、审阅/保留状态、工具配对、所有引用及实际大小收益。同步临时文件，再核实原文件未变，原子 rename；支持时同步父目录，平台不支持须如实记录能力。禁止先 unlink 原文件再 rename；失败保留旧文件，恢复时以实际已发布版本为准。清理临时文件失败单独报告，不宣称抗断电或对非合作外部修改绝对安全。

### 3.4 显式历史删除与记忆删除的区别

- 普通 memory_forget：第八单元先持久化删除边界，删除/重写长期主题，失效派生视图并禁止旧证据重新授权；不自动删除真实用户聊天历史。
- 用户明确删除某 Session：停止相关主/辅助任务、冻结再使用资格，在任何破坏性操作前持久记录该 Session 的删除意图和禁止恢复/再提取状态（在既有 .retention.json 扩展最小 sessionId/operationId/状态，不保存原文）；写入新来源前核实该保护，禁止已读旧会话的迟到任务重新产生记忆。此为范围内的显式删除，可覆盖普通未审阅/引用保留条件；需要明确报告删除会失去恢复与原始证据核实能力。活跃会话需先安全结束或切换，不边写边删。若不能确认在飞写入停止，保留 pending、拒绝访问和继续恢复，不能假称已物理删除。
- 删除仅针对真实授权范围内本项目已登记、能核实所有权的 JSONL、子会话、归档/临时副本和派生索引；不能仅用任意绝对路径或文本关键词删除外部文件。采用同目录隔离/原子重命名或受控逐项删除，失败/崩溃保留 pending 操作并按已授权清单有界继续，最终按实际文件存在/不存在、失败路径和保护状态确认；不复制删除内容到新的日志/备份。正常 UI/历史搜索/resume 忽略 pending/已删除 Session；锁内复核，防止旧快照/同名会话恢复，禁止重用已删除 UUID。
- 如果现存主题引用被显式删除的会话，保留主题内容但将来源标明 unavailable/不再具备原文核实能力，不凭旧来源自动重建或新增事实；如果用户同时要求忘记这些内容，再执行对应主题删除/重写与第八单元 forgetEpoch 保护。删除部分聊天内容不是整会话删除，首版不提供不可靠的 JSONL 关键词删行或自动语义清洗；明确说明可支持的范围和可用整会话操作，未经授权不扩大删除范围。
- 普通 TTL 自动清理也需要最小禁止恢复记录/安全提交，以免旧任务或旧文件副本被再次纳入；但不冒充用户对某项记忆的明确忘记，不无谓全项目推进 forgetEpoch。对 Session 删除保护与记忆禁项保留的元数据不能随旧 Session TTL 删除；不为缩减少量 metadata 自动解除边界。库身份/保护状态不可信时停止后台写入/自动恢复，按第八单元诊断。
- 不能承诺操作系统回收站、备份、远端供应商、用户自定义日志、硬盘物理擦除或未知外部副本已经删除。对“删除所有副本”的请求逐项列出已核实可控范围、实际成功、失败和未覆盖项；普通 forget 与整会话删除都不隐瞒历史仍存在的事实。

### 3.5 归档与来源迁移

新会话归档使用 Session ID 绑定的 artifacts/subagents 目录或已登记稳定受控位置，原文仅保存一份，复用原有 ContextArchive 与 main ADR-0034 的真实归档/sha256 保护；在引用实际可读且提交确认后才裁剪请求。AGENT_CONTEXT_ARCHIVE 或 AGENT_TOOL_LOG 的自定义外部位置不自动递归删除。旧 tmp/随机目录没有可靠归属时只报告已发现的大小/位置并保留，不凭名称/年龄推断孤儿、不自动搬迁/擦除旧归档。用户显式授权且确认归属时才处理旧文件。
维护职责仍放在现有 Session 文件管理和 MemoryStore：Session 管理本会话文件与锁、记录、受限历史读取；MemoryStore 管理主题及删除保护；CLI 装配把实际保留原因/允许清理判断传给 Session，不形成 session import memory 的循环。复用现有 reader/writer、目录校验与短锁，不引入新数据库、常驻 GC 服务、模型清理 Agent、全局扫描全部用户文件或复杂引用计数。

## 4. 验收与实施顺序

- 先落实 JSONL、完整有效 viewRefs/归档、增量审阅和第八单元删除保护，再开启任何破坏性自动清理；默认保留的行为可先验收，真实保留期限策略必须显式启用。Dream 只能整理主题，绝不删除 Session 或推进 memory-review。自动 GC 不发模型请求。
- 测试30天可配置/默认无期限/非法值不删、真实活动与 metadata mtime 区分、当前会话与锁冲突、未确认工具状态、未审阅/blocked/retention-excluded、来源被引用、扫描不完整、跨项目/worktree/子 Agent、symlink/junction、用户显式删除覆盖普通保留原因、失败后待恢复状态。
- 测试多次 full/from/up_to 边界、旧摘要与工具原文依赖、最新有效边界和回退、派生重写的净收益/原始记录等价、append 竞争、磁盘不足、sync/rename/崩溃、原文件外部变化和孤儿清理，禁止静默丢数据。
- 测试显式删除先记录保护、关闭访问、旧快照/迟到写入/恢复拒绝、部分失败继续、主题来源 unavailable、memory_forget 不误删会话、用户重新明确授权、保护元数据不因期限清理；旧 archive 自定义目录不误删。对 Windows/macOS/Linux 验证实际文件系统行为。
- npm run check、npm run architecture:check、完整 CLI/TUI 与三平台 CI；GC 以真实临时文件/故障注入验证，无需付费模型；真实 Dream 与 Recall 质量评测仍待授权，不能用 GC 成功率代替语义正确性。

本轮实际读取 Claude 发布模块及仓库固定基线，完成静态研究和设计，未修改 src/test、执行测试/真实模型、删除真实用户文件或合并 PR。默认完整历史、显式保留期限、引用保护、整会话删除优先、首版不自动裁减仍保留会话的原始消息及删除状态，是本项目裁决。这样会保留更多磁盘数据，有引用或未审阅会话可能长期不能自动清理；不承诺固定磁盘容量或所有副本物理删除。Claude 远端/托管保留和所有触发分支未完整核实。下一单元：完整记忆工程整合及验收，收口前九项与上下文工程的依赖、状态冲突、实际实施顺序和验收标准。
