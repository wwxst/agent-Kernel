# Agent 评测

> 单元测试回答“代码有没有坏”，这里回答“Agent 到底能不能把真实任务做完”。

评测属于项目的**证据层**，不负责定义架构，也不替代单元测试。

完整文档导航：[docs/README.md](../docs/README.md)。

# 最小评测集

单元测试证明「代码没坏」，评测证明「agent 还能干活」。这里放一组小任务，用真实模型跑一遍，记录**成功率、请求数、工具调用数、token 用量和耗时**。

任何影响 agent 行为的改动（提示词、工具描述、命名、错误文案、预算）都可以跑一次对比——评测的价值在趋势，不在单次分数。

## 怎么跑

```bash
npm run eval                 # 全部任务（默认 4 个并发）
npm run eval -- rename       # 只跑名字里带 rename 的
npm run eval -- --jobs 1     # 串行跑，方便看单个任务的原始耗时
npm run eval:check           # 自检：不需要 API Key
npm run eval:summary         # 汇总最近 3 轮完整评测的中位数
```

需要 `.env` 里的 `BASE_URL` / `API_KEY` / `MODEL`，跑一次会真的调用模型、真的花钱。当前评测套件为 `2026-11-28-eval-system-v7`，**还没有用真实模型跑过 v7 基线**：这一版只改了 `04-create-doc` 的任务描述和 `08-extract-duplication` 的检查器语义，没有做付费基线。上一套件 `2026-11-27-eval-system-v6` 的三轮真实模型基线（提交 `dfcaf8a`、`hy3`、22 个任务、并发 4）是**上一套件的历史基线**：63/66（95.5%），中位数 147 次请求 / 652,130 tokens / 112.6 秒。原始记录归档在 [`baselines/2026-11-27-eval-system-v6/`](./baselines/2026-11-27-eval-system-v6/)，逐轮数字见 [baseline.md](./baseline.md)；不能把 v6 的成绩当作 v7 的成绩。

一轮评测可以用 `EVAL_BUDGET_TOKENS=<正整数>` 设付费 Token 上限（不设置表示不设上限；`eval:compaction` 另有一个同名的 200000 默认上限）：每个任务结束后累计它的 token，累计值达到上限就不再启动新任务；已经在跑的任务会跑完，不会被打断。停止时记录里写 `budgetTokens` 和 `budgetStop`（`cap` / `spent` / `stoppedBefore`），进程以非零码退出，`eval:summary` 不会把它当成完整轮次。非法值（0、负数、小数、非数字）在发出第一个请求前就报错。

上一套件 `2026-11-19-checkers-v2` 的历史基线固定在同一提交 `76a024a`、同一模型 `hy3`：三轮 57/60（每轮 19/20），中位数 132 次请求 / 542,515 tokens / 79.5 秒。它是**更早一套的历史基线**，不能和 v6 或 v7 的结果混算；旧套件的 6 轮 120/120 属于不同提交，同样不能混算。详见 [baseline.md](./baseline.md)，其中旧套件的结果不代表当前代码。

历史 v2 套件的 20 个任务互不依赖，曾通过默认并发 4 将墙钟从约 226 秒降到约 74 秒。这个历史数据不是新套件的实测结果。单任务时间主要花在等待模型返回，工具执行和内核开销占比较小。

结果会打印成一张表，同时写进 `eval/results/<时间戳>.json`（不进 git）。结果会记录模型、提交、分支、运行环境、任务预算、业务请求与摘要请求、上下文压缩、缓存 Token、提示词/工具/运行时代码/评测执行器指纹与请求耗时；不会记录 API Key 或完整端点 URL。

```
  PASS  01-add-health-route            9 req    9 tool   10.9s   17185 tok
  FAIL  02-fix-failing-test            6 req    7 tool    8.6s   11294 tok  [check] 测试文件被改动了

18/20 通过 · 150 次模型请求 · 160 次工具调用 · 210000 tokens · 墙钟 74.0s（任务耗时合计 210.0s）
```

每行是：结果、任务名、模型请求数、真正执行的工具调用数、耗时、token。请求数和工具调用数是两个指标——一次模型回复可以要多个工具，只报「步数」会把副作用次数藏起来。端点没返回 `usage` 时，汇总的 token 前面会写 `at least`，因为那只是已统计到的下限；成功响应还会按序列化体积估算一笔并计入付费预算，结果里记在 `tokens.estimated`，与实测 token 分开显示。

记录里同时写模型名、Commit SHA、分支、Node/OS/架构、端点主机名、并发、提示词 SHA-256、每个任务的 token / 请求 / 工具调用明细和压缩统计，方便把一次分数对回到具体代码。

### 离线专项场景与复杂任务

不调用真实模型的专项场景：

```bash
npm run eval:scenarios
```

它验证上下文压缩、工具串行执行、工具错误反馈。真实模型任务集另外增加：
- 21-long-context-compaction：16 份迁移记录的长上下文整理，检查器还会核实运行中确实发生了上下文压缩和摘要请求。
- 22-multi-tool-refactor：跨文件修复、补测试并运行测试的多工具任务，检查器会核实实际使用 read、write/edit、shell 等不同工具，并确认 Agent 真正执行了指定测试命令。

任务配置放在每个任务目录的 task.json；任务标签用于后续按场景分组统计。新增或改变任务验收语义时必须更新评测套件版本，旧套件结果不能混算。

### 真实模型压缩专项评测

`npm run eval:compaction` 只把**摘要请求**发给真实模型：业务对话和工具结果由脚本化 ChatClient 回放，不花钱；摘要请求发给 `.env` 里的 `BASE_URL` / `API_KEY` / `MODEL`，所以一次运行只消耗少量付费 token。单次与连续压缩使用 32768 / 2048 的长窗口，超长纠正与持续超长使用 8192 / 1024（对齐 v5 真实场景）。超长故障由脚本合成固定 1.5 倍硬上限的合法摘要，只有纠正重试调用真实模型；真实重试若被端点截断或超过硬上限，场景会如实失败。持续超长场景完全不调用端点，并检查原历史逐字节不变。`EVAL_BUDGET_TOKENS`（默认 200000）是本次运行的付费 token 上限；超出就中止剩余场景并以非零码退出。加 `--only <场景名>` 可以只复验一个场景，脚本支持 `--help`。

### A/B 对照实验

先准备两个独立目录：A 放基线代码，B 放候选代码。两个目录的评测任务、模型端点、模型名、Node/OS、并发和任务预算必须相同；只允许改变本轮要验证的因素。实验脚本不会自动创建或切换 Git 分支，也不会删除工作区。

同一份代码、只改**运行时配置**的对照（例如工具并发上限 `EVAL_TOOL_CONCURRENCY`）不走 `eval:ab`：
它要求两侧的运行时源码必须不同。这类实验直接按档位跑 `npm run eval`，再用结果里的
`toolConcurrency` 分组汇总。已归档的一例：[工具并发上限对照](./experiments/2026-11-30-tool-concurrency/README.md)。
该实验的首版数据因为 `EVAL_TOOL_CONCURRENCY` 没有真正传给 Agent 而作废，2026-12-01 已用修复后的
代码重跑；四档各 1 轮，属于冒烟级对照，不是统计结论。

```bash
npm run eval:ab -- --a-dir ../agent-kernel-A --b-dir ../agent-kernel-B --factor system-prompt --rounds 3 --jobs 1 --keep
```

脚本每轮交替 A/B 先后顺序，默认三轮、并发 1。每个任务会保留工作区，便于后续生成质量盲审包。结果和报告保存在 A 目录的 eval/results/experiments/ 下。真实模型评测会产生 API 费用；本项目 CI 不会运行它。已经用于决策的实验归档在 [`eval/experiments/`](./experiments/)（报告、`experiment.json` 与原始六轮记录）。

只比较已有两轮结果时：

```bash
npm run eval:compare -- eval/results/A.json eval/results/B.json --out eval/results/compare.md
```

如果模型、套件、端点、运行环境、并发、任务集合或任务预算不一致，比较会标记为无效，不会给出可采信的优劣结论。至少需要 3 轮全部有效、且 A/B 两侧每次运行都具有互不重复的 runId，报告才会标记为可用于决策；少于 3 轮、缺失 runId、重复使用同一结果或存在无效轮次，只能作为探索性证据。

### 代码质量盲审

两轮结果需要人工/AI 代码质量对照时，先分别使用 --keep 保存任务工作区，再生成匿名审查包：

```bash
node eval/quality-review.mjs --a eval/results/A.json --b eval/results/B.json --task 01-add-health-route --a-tasks-dir eval/tasks --b-tasks-dir eval/tasks --out eval/results/review-packs/health-route
```

审查包只含任务、初始文件、匿名候选和评分规范；版本映射写在审查包旁边的 .answer-key.json，审查者不得查看。每个任务的两份候选由同一组至少两名审查者独立评分，任一维度相差 2 分及以上、结论不同或存在阻断问题时交第三人裁决。评分卡汇总：

```bash
npm run eval:review -- --scores eval/results/review-packs/scorecards.json
```

评分标准见 quality-review/rubric.md。

### 缓存 Token 与费用估算

模型返回 `prompt_tokens_details.cached_tokens` 或 `prompt_cache_hit_tokens` 时，会额外记录缓存命中输入 Token。端点不返回缓存字段时记为未知，不补 0。

费用只使用你自己填的价格表，仓库**不内置任何服务商价格**，也不自动更新价格。完整流程：

1. 复制示例（`eval/pricing.json` 不要提交）：`cp eval/pricing.example.json eval/pricing.json`；Windows PowerShell 用 `Copy-Item eval/pricing.example.json eval/pricing.json`。
2. 打开 `eval/pricing.json`，改三处：
   - `models` 的键改成 `MODEL` 的**精确名字**（大小写、日期后缀都要一致；也可以用 `"*"` 作为所有模型的兜底费率）；
   - 把三个占位字符串 `REPLACE_WITH_REAL_PRICE` 换成该模型真实的每百万 Token 价格：`inputPerMillion`（普通输入）、`cachedInputPerMillion`（缓存命中输入）、`outputPerMillion`（输出），币种由 `currency` 声明；
   - 把 `currency` 改成价格表使用的币种（例如 `USD`、`CNY`），不要拿人民币价格标成美元。
   只想按普通输入价计算缓存输入时，可以删掉 `cachedInputPerMillion`，它会回退到 `inputPerMillion`。
3. 跑评测时指定文件：`EVAL_PRICING_FILE=eval/pricing.json npm run eval`；Windows PowerShell 用 `$env:EVAL_PRICING_FILE = "eval/pricing.json"; npm run eval`。

记录怎么读：

- 费率还是字符串占位符、为负数、不是数字，或缺少必填字段时，加载价格表会直接报错，不会把示例的占位值当成 0 元。
- `cost.complete: false` 表示金额**不是整轮真实账单**：可能是模型没有价格条目（`reason: model_price_not_configured`）、有请求没返回 usage（`coverage: reported_requests_only`，金额只是已知请求的小计），或缓存命中量未知而缓存价与普通输入价不同（`reason: cache_usage_unknown`，此时干脆不给金额）。`totals.cost.pricedTasks` / `totalTasks` 说明有多少任务算出了金额。
- 价格表里没有该模型、也没有 `"*"` 兜底时，`cost.amount` 为 `null`，不要用 0 代替。
- 缓存命中量超过输入 Token 时直接判为不完整，不给金额。

任务可选提供 `task.json`，单独设置 `maxSteps`、`maxToolCalls`、`maxTotalTokens`、`contextWindowTokens`、`outputTokenReserve`、`maxTranscriptChars` 和 `tags`。没有配置的任务沿用原有默认值。

加 `--keep` 会保留工作区，方便事后翻看 agent 到底改了什么。

## 失败先分类，再判断是谁的错

汇总会把失败分成四类：

| 分类 | 含义 | 该看什么 |
| --- | --- | --- |
| `[task]` | agent 没做完：步数/工具预算、token 预算、模型空回复 | 任务是不是太大，或者内核预算太紧 |
| `[check]` | agent 交卷了，但检查断言没过 | 先确认检查器没写错，再判断 agent 的行为 |
| `[infra]` | 检查器自己抛了非断言错误（写错、依赖缺失），或留下没 await 的 promise | 评测代码的问题，不是 agent 的 |
| `[environment]` | 网络、端点超时之类的环境问题 | 换个时间重跑，别拿它判断 agent |

前三类里，只有确认检查器没写错之后的 `[check]` 才是 agent 的真实失败。

除了逐任务分类，一轮结束还会结算一次未处理的 promise rejection：检查器里没 await 的任务如果在结算窗口内失败，**整轮判为评测基础设施失败**（记录里 `ok=false`、`infraErrors` 有内容），即使任务表全 PASS。更晚才炸的 rejection 会走 Node 默认行为，让进程非零退出——同样不会静默通过。

## 一个任务长什么样

```
tasks/01-add-health-route/
├── task.md        # 给 agent 的任务描述，就是 prompt
├── check.mjs      # export default async (root) => { ... }，失败就抛
└── files/         # 初始工作区，跑之前原样复制到临时目录
```

- **`task.md`** 只写要求，不写「用哪个工具」。任务要像真的：一个从 issue 里抄下来的小改动。
- **`check.mjs`** 主要验任务最终行为，不限定 Agent 的内部实现；对明确测试内核机制的专项任务，可以接收只读运行证据（例如压缩统计、工具调用记录），确认机制确实发生。可以 import 夹具里的模块、读文件、起子进程。
- **`files/`** 越小越好：两三个文件足够暴露「读—改—验证」的差别。

## 三条规矩

1. **初始状态必须以断言失败。** 一个任务如果在 agent 动手前就已经通过，它什么都没测。`npm run eval:check` 专门查这个，不看模型；它把结果分成 `ok`（预期断言失败）、`BROKEN`（初始就通过，或 check 没有导出函数）、`INFRA`（check.mjs 加载失败、检查器抛 TypeError/导入错误等非断言错误）。**只有 `ok` 算通过**：检查器自己崩了不等于任务有效。
2. **检查不能太松，也不能太紧。** 只断言结果（行为、文件内容、命令输出），不断言实现细节；否则 agent 换一种写法就误判。任务要求新建文件/修掉异常时，检查也要把「文件不存在」「代码抛错」写成断言失败，而不是把底层 `ENOENT` / `SyntaxError` 漏出去——那是任务没做对，不是检查器坏了。
3. **任务对齐真实工作。** 修 bug、改名、加路由、抽重复、补文档——都是这个内核每天要干的事，不要造玩具题。

## 为什么不在 CI 里跑

真实评测需要 API Key、会花钱、而且是非确定性的（模型输出有波动）。CI 只跑确定性的 `npm run check` 和不调用模型的 `npm run eval:check`；真实评测由人按需触发，或者以后单独立一条定时任务。

## 评测套件版本和检查器质量

每轮结果都会写入 `suiteVersion`。当前套件标识为 `2026-11-28-eval-system-v7`，定义在 `eval/run.mjs` 的 `EVAL_SUITE_VERSION`。

只要修改任务提示、初始夹具或检查器的验收语义，就必须更新套件标识。不同套件版本的成绩不能直接混算。旧结果没有 `suiteVersion` 字段，会被标记为 `legacy`。

### v7 的验收契约变化

- `04-create-doc`：检查器不变；任务描述现在明确要求表格有 `命令` 列和说明列，`命令` 列必须写完整 npm 命令（`npm test` 或 `npm run <script>`），并允许额外的 `脚本` 列。此前任务描述没写这条契约，模型会稳定写成脚本名。
- `08-extract-duplication`：检查器会沿参数派生的局部变量（例如 `const trimmed = value.trim()`、多级局部变量）识别类型、空字符串和最大长度三种规则，合法的局部变量重构不再被误判；判定标准没有放宽，仍要求两个导出调用同一个本地 helper，且 helper 内不能按 label 复制两套规则。

### v2 已加强的检查器

- `02-fix-failing-test`：对原始测试文件做 SHA-256 校验，防止删减或改写测试后仍通过。
- `03-rename-function`：递归检查整个任务目录，不能把旧函数名藏在子目录。
- `04-create-doc`：接受完整的两列或三列表格，检查全部 npm scripts、实际 npm 命令与说明对应关系，并确认 README 原有介绍保留。
- `05-extract-constant`：用 TypeScript AST 确认 `TAX_RATE` 是值为 0.2 的 const，而且计算逻辑确实引用它。
- `08-extract-duplication`：用 AST 确认两个导出校验函数都委托给同一个本地共享函数，再验证行为和错误文案。
- `09-update-readme`：动态读取 `package.json`，确认全部 scripts 都列在「命令」章节内，并保留 README 原有介绍。
- `10-delete-dead-code`：递归检查整个任务目录，子目录中的旧文件和引用也不能残留。
- `19-banned-admin-bug`：除了验证被 ban 的管理员和普通用户都不能编辑，还检查 `canEdit` 不再包含嵌套 `if` 和 `else`。

历史审查指出的另外三个检查器也已加强：`06-guard-missing-file` 会验证非 `ENOENT` 错误继续抛出；`07-add-quiet-flag` 会验证普通模式的输出；`17-write-missing-test` 会运行测试并用三种错误实现做变异验证。

`test/eval-task-checkers.test.mjs` 专门测试检查器本身：既验证正确实现能通过，也验证删内容、漏检查、把表格放错位置、留下嵌套旧引用等不完整实现会被拒绝。

`eval/checker-helpers.mjs` 把任务工作区里缺失文件、模块加载失败和无效 JSON 转成断言失败，避免把 Agent 没完成任务误报成评测基础设施故障。

### 评测汇总口径

`npm run eval:summary` 只统计最近一条完整记录所属的同一组：

- 评测套件版本、模型名称、完整 Git Commit SHA；
- 端点主机与路径、并发、Node/OS/架构/时区；
- 系统提示词、工具定义、运行时代码、评测执行器、任务集和价格表指纹；
- 是否开启 trace/keep、工作区是否干净；
- 实验 ID、A/B 标签和实验因素。

不同组的记录会跳过并明确报告，不再把不同模型、不同代码、不同环境或不同实验的结果混在一起。输入 Token、输出 Token 和总 Token 分别汇总；存在 usage 缺失时会标明下限。想比较两个版本，应分别在相同任务集和模型配置下跑真实评测，再对照记录。

注意：`npm run eval:check` 只验证每个任务的初始夹具确实会让检查器失败；它不负责证明检查器足够严格。检查器的正反例由普通单元测试覆盖。

上一套件 checkers-v2 的第一份真实基线已建立：三轮、同一提交 `76a024a`、同一模型 `hy3`、同一套件 `2026-11-19-checkers-v2`，共 60 次任务执行，57 次通过。逐轮数据、三轮汇总和那次单独复跑都归档在 [`baselines/2026-11-19-checkers-v2/`](./baselines/2026-11-19-checkers-v2/)：

```
round-01.json              第 1 轮完整记录
round-02.json              第 2 轮完整记录
round-03.json              第 3 轮完整记录
summary.json               三轮汇总（中位数、逐任务波动、失败分布）
04-create-doc-retry.json   该任务的单独复跑，不计入三轮成绩
diagnostics/               单任务 --trace 记录，用于定位失败与逐请求成本，不计入成绩
```

归档沿用 `eval/results/<时间戳>.json` 的原始记录，一个字段都不裁剪；`summary.json` 的口径和 `baselines/cross-day/*/summary.json` 一致（`perRound` + `perTask`），不是另一套格式。

**每轮都要单独看。** 三轮都是 19/20，合起来 57/60（95.0%）；`04-create-doc` 三轮全败，属于重复失败而不是偶发。它的失败点是检查器要求的表格形状（两列、首列表头必须叫 `命令`、命令列必须写成 `npm run <script>`），而模型稳定地写成三列或只写脚本名。这条结论有独立的复现实验支撑，见 [最终报告](../docs/reviews/2026-11-20-eval-baseline.md)。

### 一轮要花多少钱

以三轮中位数为口径：132 次请求、542,515 tokens（prompt 528,968 / completion 12,981）、墙钟 79.5 秒、任务耗时合计 286 秒（并发 4，利用率约 3.6 倍）。平均每个任务 6.6 次请求、27,177 tokens。

成本结构比总量更值得关注：**单次请求有 3,572 tokens 是固定开销**（系统提示 1,600 + 9 个工具的定义 1,972），每次都要重发。平均每请求 prompt 4,010 tokens，其中约 89% 是这段固定内容；固定块占全部 Token 账单的 87%。Completion 只占 2.4%。

所以「Token 变多」优先怀疑提示词和工具说明变长，而不是模型变啰嗦。要定位到单次请求，用 `--trace` 跑单任务（`npm run eval -- <任务名> --jobs 1 --trace --keep`），记录里会多出每请求的 `messageChars` / `toolDefinitionChars` / `promptTokens`；正式基线**不开** `--trace`，因为追踪有 I/O 开销。

诊断和跨天实验的当前约束见 [固定基线与诊断说明](../docs/eval-diagnostics.md)。
