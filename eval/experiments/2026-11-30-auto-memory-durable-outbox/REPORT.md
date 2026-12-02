# Auto Memory durable Outbox：实现与故障恢复证据（2026-11-30）

> 分支：`fix/auto-memory-durable-outbox`；基于 PR #75 head `6132047`。
> 本轮没有调用付费模型；所有 evidence 都是本地 mock + 真实 Node 子进程/真实文件系统。

## 1. 交付范围

- 新增 `src/memory/outbox.ts`、`src/memory/redact.ts`；
- `src/memory/session.ts`：async `afterRun`、持久 FIFO、单飞行/claim 生命周期、启动恢复、统计与提示；
- `src/memory/store.ts`：`MemoryHeader.revision`、`snapshot()`、可选锁超时、Outbox host 适配器、目录 fsync；
- `src/memory/extractor.ts`：`failureKind`；
- `src/cli.ts`：await `afterRun`、启动/持久化提示、Outbox 统计；
- 测试：`test/memory-outbox.test.mjs`，`memory-context/lifecycle` 增补；
- 文档：ADR-0036、design/architecture/configuration/README/AGENTS/GLOSSARY/CODING_STANDARDS。

## 2. 确定性检查

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm test` | 992 tests，974 pass，18 skip，0 fail |
| `npm run architecture:check` | 38 个源文件 / 111 条内部依赖，通过 |
| `npm run eval:check` | 22/22 |
| `npm run eval:scenarios` | 3/3 PASS |
| GitHub Actions（PR #76） | 6/6 success：Linux / Windows / macOS × 两个 workflow run |

（PR：https://github.com/wwxst/agent-Kernel/pull/76；数字以最终提交前的最后一次运行结果为准。）

## 3. 真实进程/文件系统证据

`test/memory-lifecycle.test.mjs` 新增两个真实 CLI 子进程用例：

1. **抽取请求中被 SIGKILL**
   - mock endpoint 收到 Extractor 请求后，测试向 CLI 子进程发 `SIGKILL`；
   - 断言 `outbox/<job>.json` 存在；
   - 第二次启动使用同一 memory 目录，真实恢复并只写一个 `topics/recovered-typecheck.md`；
   - 账单显示 `outbox ... recovered=1 pending=0`。
2. **保存成功后 SIGKILL**
   - Extractor 第一步返回 `memory_save`，主题文件落盘后测试强杀进程（第二次请求被 mock 延迟挂住）；
   - 第二次启动因基线指纹变化拒绝重放，Extractor 请求数为 0；
   - `crash-once.md` 只有一个，账单显示 `uncertain=1`，不产生第二个主题。

`test/memory-outbox.test.mjs` 还覆盖：
- 指纹对文件名/mtime/bytes/revision 的敏感性；
- put → claim → markRunning → complete，FIFO，不删除 pending；
- 配额满 fail-closed、损坏 job 隔离、活/死/损坏 claim；
- 无 claim + running → blocked；
- 终态清空 task/entries，工具正文/参数不落盘，秘密脱敏；
- 模拟 A 崩溃后 B 只恢复一次；启动只恢复 1 个且不链式恢复；
- 3 次免费无请求失败后开始消耗 attempt，3 次有成本尝试后 exhausted。

## 4. 性能开销（结构性）

- 每个通过 gate 的 Run 多一次 job 原子写 + 文件/目录 fsync（典型毫秒级）；不阻塞主 Agent，`afterRun` 只等本地写，不等模型。
- 基线指纹复用 Extractor 本来需要的 `snapshot()`；不新增每 Run 的全量读取。
- 启动只做建目录 + 有界 readdir 计数；解析/隔离/GC 在后台恢复任务里。
- 退出只在存在在飞 live/恢复任务时使用既有 15s/5s/2s 预算；没有新增等待层。
- Outbox 上限：8 个 pending、96 KiB/job、1 MiB/目录、7 天 TTL。

## 5. 已知限制

- 没有跨模型/磁盘的绝对 exactly-once；扫描不完整、外部写入、损坏主题会让恢复 `uncertain`/`baselineInvalid`。
- 60s Extractor 仍可能被 15s 退出截断；最多 3 次有成本启动。
- Windows 目录 fsync 不可用，断电持久性弱于 POSIX；进程崩溃恢复不受影响。
- 两个不同 job 跨进程仍可能并发（现有行为）。
- 正则脱敏不是安全边界。
- 第一条 Run 的 Selector 不等待恢复；启动 notice 只说明“有记录”，恢复完成前可能看不到。

## 6. 回滚

- 本分支是独立 PR，不合并 PR #75；回滚只需丢弃该分支/PR，不影响 #75 的显式记忆、选择/注入。
- 若只回滚自动抽取：关闭 `AGENT_MEMORY` 或移除 Outbox 调度；显式 `memory_*` 工具与选择/注入保持可用。
