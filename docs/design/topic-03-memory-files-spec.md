# 专题三 · 记忆工程第二单元：MEMORY.md 与主题记忆文件系统

- 日期：2026-12-02
- 状态：源码研究与实施裁决；尚未实施本轮改造、运行测试或验收。
- 固定基线：e834b66b1dddbe6366ebbb81b1ed0c1c95d9bba3，PR #75 open、mergeable=false。
- 上位设计：[专题三目标](topic-03-context-memory-skill-evolution-goals.md)、[上下文工程总体实施 Spec](topic-03-context-engine-implementation-spec.md)、[四类长期记忆](topic-03-memory-types-spec.md)。
- 本轮直接读取资料库 01-cli-source-only.zip 中 Claude CLI 2.1.304 的 chunk-tx7t7y7d.js、chunk-66cwftn5.js、chunk-ypk19ctb.js、chunk-ns649tzz.js、chunk-4b60tdnk.js。以下物理行号为该发布版压缩 JS 定位，不是官方稳定接口。未运行 Claude，也未验证远端或团队存储的全部路径。

## 1. Claude 本地记忆组织的真实机制

| 证据 | 实际行为 |
| --- | --- |
| chunk-ypk19ctb.js:17 Lu.resolveEntry、defaultKey、ca、Fu | 可采用经校验的记忆目录覆盖；默认在配置根目录 projects/<project-key>/memory 下存储；工作副本/Git/项目根路径决定项目身份，具体分支受配置影响 |
| chunk-tx7t7y7d.js:11 | cp=MEMORY.md，h$=200，Gle=25000，FMe=200，Vle=4096 |
| chunk-66cwftn5.js:29 xt | 保存提示要求每个主题单独文件、单一事实/相关主题；索引只写一行 Markdown 链接及简短描述，建议约150字符；主题建议4KB以内含 frontmatter，过大拆分或总结；示例为 memory 目录下 user_role.md 等，并不要求 topics 子目录 |
| :34 | 主题格式 name、description、metadata.type；四类共享格式；不同场景有 private/team 等扩展 |
| :67–75 PKn | 索引内容先 trim，超过200行或25000字符串长度单位时截断，在可用时寻找完整行边界，并附实际省略提示 |
| :76 Ga；:77–79 Qin | Ga 的 agent-memory 路径读取入口文件并截断；Qin 根据本地/团队/远程/开关选择加载与规则路径。不可将 Ga 的整文件读取方式或某一分支当成所有 auto-memory 请求的统一行为 |
| chunk-ns649tzz.js:148–149 AG、_g、vCr、M5e | 扫描候选 Markdown，排除 MEMORY.md 与不适用目录；读取有界文件头、解析描述/类型和时间；对成功的候选按 mtime 降序排序后取前200个。部分分支支持只读普通文件/no-follow 及特殊存储适配 |
| chunk-4b60tdnk.js:800 v_e；:3339 pDr | 自动召回主题走200行、4096字节的有界读取，截断结果附提示与可继续读取的真实路径 |

两层结构：MEMORY.md 是索引，主题 Markdown 是正文；前者常驻/进入上下文，后者按需召回。Claude 的保存提示要求写主题后再维护索引指针；不能据此断言所有版本/存储路径均没有自动维护。该项目不复制两次独立模型写入的工作方式。

注意：chunk-tx7t7y7d.js 的 byt 将 trim 后 string.length 命名为 byteCount；PKn 同样检查 w.length。因此25000不是严格 UTF-8 字节上限，附加 warning 也可增加返回体积。中文字符通常占3 UTF-8 字节。本项目保留实际 UTF-8 边界，不照搬这一计量细节。主题4KB与200行有实际有界读取调用，区别于索引字符串长度限制。

## 2. Agent-Kernel 当前成果与缺口

固定基线直接对照 src/memory/paths.ts、store.ts、context.ts：
- paths.ts:35–112、136 起：~/.agent-kernel/projects/<project-key>/memory，AGENT_MEMORY_HOME/AGENT_MEMORY_DIR 覆盖；realpath 和 Git common dir 规范化，linked worktree 共享项目记忆；覆盖路径必须满足已有安全约束。继续采用，不换项目 key、不迁移现有用户数据。
- store.ts:78–111：200候选、2000目录项扫描上限、4096字节主题文件及读取、200正文行、30行 frontmatter、25000 UTF-8 字节/200行索引、3600字节正文等限制。
- :324–410：初始化检查、清理临时文件、短锁内重建索引，异步/同步索引读取有界且拒绝符号链接/非普通文件。:468–516 的 save 检查序列化后完整大小、generation/revision、原子写主题后更新索引；索引失败有独立状态和 warning。
- :650–740：scanTopics 使用 opendir 有界递归，忽略符号链接、非 Markdown 和 MEMORY.md；只读前4KB解析头部。:747–820：dirty 标记、缺失/过期/链接不匹配时重建，主题文件是事实来源。
- :1438–1515：canonical frontmatter 为 name、description、metadata.type、metadata.updated；兼容旧顶层 type、无 frontmatter 文件。:1555–1625：按类型/名称稳定排列索引，优先控制完整行、预留截断警告空间。
- :1703 起：正文有界读取、UTF-8 边界处理、原子替换临时文件+fsync+rename。context.ts:32–47、433 起有现有索引/主题注入预算；累计历史注入额度与下一阶段实际有效窗口预算需分别处理，Recall 专项再裁决。
本项目已有确定的可靠性基础，不把 MemoryStore 替换为任意 Write/Edit 对两份文件独立操作。

发现两处可构造的实际问题：
1. scanTopics:650–719 在 headers.length 达200时停止遍历，list:347–359 才按 mtime 排序。若遍历先读到200个旧主题，后面的新主题从未进入排序；因此注释中的“最近200个”不是对整个已存在目录的真实保证。Claude M5e 的先排序再取200避免了这个具体顺序问题，但其递归全量读取/并发不应直接照搬。
2. formatIndexLine:1611–1625 在名称+链接前缀超过150字符时直接裁剪整行，而 assertLogicalFilename:1333 起允许长度最多512的合法嵌套路径（各 slug 段长度也可累计）。构造合法长路径即可截断链接本身，形成无法跳转的索引条目；不能为了建议的单行长度破坏实际定位。另一个小问题：generateIndex 的警告称 older entries 不可见，但实际按类型与名称截断，不保证省略的一定更旧。
这些是静态代码依据和构造路径，不是本轮执行测试得到的故障比例。

## 3. 最终实施裁决

### 3.1 保留现有目录和接口

继续使用：
- ~/.agent-kernel/projects/<project-key>/memory/MEMORY.md
- memory/topics/<slug>.md（允许已有合法子目录）
- 现有 .generation、dirty/短锁等必要维护文件，不新建索引数据库。
四类共享目录和现有 memory_list/read/save/forget 工具；不引入 SQLite、向量库、文件监听服务、团队记忆服务，不为贴近 Claude 把 topics/ 搬到根目录。Session JSONL 位于同一项目身份体系，记忆目录覆盖仍保持原有明确语义；项目身份共同计算按上下文总体 Spec 处理，避免重复实现和破坏已有路径。

### 3.2 主题权威、索引派生

继续由 MemoryStore 自动从主题元数据生成 MEMORY.md；用户/Agent 通过现有记忆工具创建或更新主题，Store 负责同步索引。不让模型负责两个独立写入成功的事务。原始主题保留，即使索引超限或未完成重建。缺失/dirty/外部变化等按既有初始化与必要重建路径处理；不在每个模型 Step 全量扫描目录。索引不是完整事实库，不把索引省略解释为记忆已不存在。
保持 name/description/metadata.type/updated 和第1单元正文语义，旧文件兼容，不要求强制改写旧主题；同一主题更新保留稳定逻辑路径。新写入主题包含 frontmatter 的总 UTF-8 字节数<=4096，保留正文3600字节限制、现有读取200行/字节限制和超限警告；不自动截断后静默覆盖。读取过大旧文件时仍能定位原文，不假装完整已读。更新/删除/revision 边界第8单元统一处理。
索引仍为最多200行/25000真实 UTF-8 字节（包括标题/警告及完整行），约150字符每项只是简洁目标，先短化描述、必要时名称，完整有效链接永不截断；若单条合法长路径本身超过150则允许该条超出软目标，但仍计入索引总量。截断警告准确区分索引视图省略、扫描未完成，不称被省略者必然是旧主题。

### 3.3 修正扫描顺序

保留目录项2000硬上限和每项有界文件头读取；候选数200是选择结果上限，不再是提前停止扫描条件。在预算允许的已扫描范围内收集合法候选，按实际 mtime 降序、逻辑路径稳定破同分，取最近200；使用简单有界集合/数组，不增加后台调度器。若目录预算耗尽或部分目录不可读，明确扫描不完整，不能声称得到整个目录真正最新200。区分扫描完整性、候选裁减及索引视图截断，不能因为扫描部分完成就删除未出现主题或将其当作重复项不存在的证明。
候选排序和索引排列不是同一目的：list/Recall 的候选先按最近更新选取；索引仍使用稳定分类/名称顺序，降低不必要的前缀变化。索引只显示有限摘要，精确指定主题时可使用已有直接读取；更大范围的候选召回和显式查找策略在下一单元研究，不新增全量模型注入。扫描上限不等于文件存储数量上限。
复用已有短锁、原子写、目录/符号链接检查、generation/revision 和错误回执；本轮不声称这些机制已覆盖全部跨进程竞态。索引重建后明确记录部分结果，保留原有恢复能力。来源变化由统一 Attachment Lifecycle 在请求时检查，记忆内容仍是历史参考数据，不写入可信 system 指令。

## 4. 验收

正式实施时补测试：200以上合法主题按真实 mtime 选择而不是目录遍历顺序；相同时间稳定排序；2000目录项上限及部分读取诊断；被省略主题仍可直接读取、无自动删除；完整链接超过软目标仍可解析；中文/emoji/控制字符、真实 UTF-8 和完整行限制；200行与25000字节含警告；4KB含 frontmatter；旧格式兼容；保存/删除后索引更新、dirty重建、已有短锁与原子写及安全路径回归；新项目/linked worktree/覆盖路径身份不变。检查 index/manifest/主题在实际 CLI 装配及压缩后按需加载、不全量注入；真实召回准确率和成本在后续专章授权评测。
本次完成源码研究和设计，未修改 src/test、未运行测试或真实模型、未合并分支。保留 topics/、真正UTF-8限制、自动生成索引及2000项扫描预算是本项目裁决，并非逐字段复制 Claude。未核验全部团队/远端存储和主请求索引加载条件。下一单元：Memory Recall，研究候选头部筛选、相关性模型、文件内容加载、年龄/预算和显式回忆。
