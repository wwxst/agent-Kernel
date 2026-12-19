# ADR-0036：Auto Memory 抽取有持久化 Outbox，但只保证“可证明安全”的恢复

> 状态：Accepted（2026-11-30）
> 关联：[ADR-0035](./0035-auto-memory-is-project-scoped-and-request-injected.md)、[Auto Memory 设计](../design/auto-memory.md)

## 背景

Auto Memory 的 Extractor 在每轮 Run 后异步运行。Journal 原先只存在于 `MemorySession` 的内存里：Run 结束到抽取结果落账之间，进程一旦退出（15s flush 超时、Ctrl+C、SIGKILL、崩溃），任务就永久消失，没有任何恢复来源。

真实 S2 测试里出现过 `ms=15005, cancelled=1, ops extractor=save:1`：主题已经保存，但任务没有完成记录；如果进程不是被 flush 的 grace 接住，连统计都不会留下。另一个更危险的窗口是“请求发出后进程被杀”——已经产生副作用，但没有任何磁盘记录说明发生过什么。

这个 ADR 记录一个最小持久化 Outbox 的决定：**不追求绝对 exactly-once，只保证“能证明没写过才重放”**。

## 决定

### 1. Outbox 放在 memory 目录下，不进索引

`<memoryDir>/outbox/<jobId>.json` + `<jobId>.claim`，另有 `quarantine/`。它不在 `topics/` 下，因此不会进入 `list()`、`MEMORY.md` 或索引重建；`cleanupTempFiles()` 只清 `.tmp-*`，不会碰正式 job。

### 2. 每个 gate 通过的 Journal 都先落盘，再启动 Extractor

`afterRun` 改为 async：合成 Journal → 廉价 gate → `outbox.put()` 成功 → 返回并调度。写入失败时 **fail-closed**：不启动 Extractor，明确计数并提示；绝不假装任务已进入恢复队列。

job 只保存完成抽取所需的最小信息：task（≤8k 字符）、assistant 文本（≤400/条）、工具名/callId/isError、directWrites、failed、generation。**不保存工具正文/参数、完整 Transcript、shell 输出、源码、环境变量或调试日志。** 秘密模式命中时替换为 `[redacted]`；脱敏不是安全边界，0600/0700 + 7 天 TTL + 1 MiB 上限只是降低暴露面。

### 3. 持久 FIFO，不做 latest-only 覆盖删除

每个 job 都保留；调度按 `createdAt` 最旧优先。新的 Run 不会删除已经持久化的 pending job。配额满（8 个 pending/running 或 1 MiB）时 `put` 失败并告警；只允许清理**终态/过期**记录，绝不淘汰未过期的 pending。

启动只恢复 1 个最旧有效任务；之后只调度 live job。同一进程不重试已经启动失败的 job（`attemptedThisProcess`），避免进程内循环。

### 4. 副作用检测选择 A：全项目基线指纹，不实现 Write Intent

每次尝试开始、首个模型请求之前，把主题基线写进 job：

```
fingerprint = SHA-256(sorted(filename, mtimeMs, bytes, revision) for each topic)
```

`revision` 由 `readHeader()` 从它本来就要读的 4KB buffer 顺带算出；`snapshot()` 复用 Extractor 本来就要的 manifest 扫描，没有额外 I/O。

恢复时：

- generation 变了 → `stale`，不执行；
- 扫描不完整（200 候选/2,000 目录项上限，或任何 `.md` 候选读不出/解析失败）→ `uncertain`；
- 指纹不同 → `uncertain`；
- 只有“扫描完整 + 指纹相同”才允许重放。

B 方案（Job 级 Write Intent）被拒绝：它要求在 `store.save/forget` 的写锁内额外持久化 intent，把 Outbox 磁盘故障耦合进用户 `memory_save`；任何写路径漏掉 hook 都会静默破坏安全边界。A 不改写路径、没有额外 fsync、恢复成功率更高；代价是外部写入/超大项目会保守放弃恢复，这是明确的 fail-closed。

### 5. Claim 生命周期只有一个责任方

- `claimOldestEligible` 创建 claim；job 的 `running` 在 claim **之后**写。
- `runJob` 只在结果 settle、且 job 状态已经持久化之后，按 token 释放 claim。
- `flush`/`resetSession`/`finishRun` 不得释放 claim；grace 超时、`/reset`、统计 finalize 都不等于任务已经停止。
- 只有同主机 PID ESRCH 才证明 owner 已死；活/远端/损坏 claim 一律不执行，超过 10 分钟转 `blocked`（终态）。
- TTL/GC 必须跳过活跃 claim；终态不能被晚到结果复活。
- 模型请求期间不持 `MemoryStore` 全局写锁。

### 6. 有界重试与明确终止

- `MAX_ATTEMPTS = 3`（有成本/不可退还的启动）；达到后 `exhausted`。
- 只有干净结算且 `requests === 0` 才退还 attempts；`preRequestStarts` 上限 3，避免“无请求失败”跨进程无限调度。
- 网络错误/超时在剩余 attempts 内下次启动再试；generation 冲突、永久性 4xx、损坏 job 进入终态。
- 每次进程启动首批最多恢复 1 个；之后只在 live 抽取结算事件后调度下一个，无定时器。

### 7. 可见性与关闭

- 启动时有待恢复记录会输出 notice；第一条 Run 的 Selector 不等待恢复，因此**可能暂时看不到尚未恢复的记忆**——这是明确限制，不解释为“没有相关记忆”。
- `AGENT_MEMORY=0` 不创建 Session、不扫描 Outbox、不启动抽取/恢复、不产生记忆模型请求。

## 为什么不是别的方案

| 方案 | 拒绝理由 |
| --- | --- |
| 提高 15s 到 30/60s | 掩盖问题、增加退出延迟、断电/SIGKILL 仍丢 |
| 只在 flush 放弃时落盘 | 进程被杀时没机会执行 |
| SQLite/Redis | 新依赖与迁移成本 |
| 常驻调度器/定时器 | 引入后台生命周期，违反非目标 |
| 无限重试 | 无界 Token |
| latest-only 覆盖 | 删除已持久化任务，直接违背恢复目标 |
| Job 级 Write Intent | 写锁内额外 fsync、Outbox 故障耦合 `memory_save`、hook 漏覆盖即失效 |
| topic frontmatter 写 jobId | 改用户可见长期格式，且不能解决多文件部分写入 |

## 不变量

1. 没有成功 `put`，就不启动 Extractor。
2. 没有完整基线且指纹相同，就不重放。
3. 同一 job 同时只有一个 claim owner；活 claim 不回收。
4. claim 只在结果 settle 且 job 状态持久化后释放。
5. 已持久化的未过期 pending 不会被新 Run 删除。
6. 终态不能复活；晚到结果不能改状态。
7. 模型请求期间不持全局 MemoryStore 写锁。
8. 未知 usage 不补 0；`stale`/`uncertain`/`blocked`/`exhausted`/`persistFailed` 不被“可靠”字样掩盖。
9. `AGENT_MEMORY=0` 不产生任何记忆模型请求。

## 代价与已知限制

- 没有跨模型请求与磁盘写入的绝对 exactly-once；只能保证“没有写过才重试”。
- 外部进程写入、扫描不完整、损坏主题会让恢复放弃（`uncertain`/`baseline_invalid`）。
- 60s Extractor 仍可能被 15s 退出截断；最多 3 次启动后 `exhausted`。
- Windows 目录 fsync 不可用；进程崩溃恢复不受影响，断电弱于 POSIX。
- 两个不同 job 跨进程仍可能并发（现有行为，Outbox 不扩大也不修复）。
- 正则脱敏不是安全边界。

## 结果

- `src/memory/outbox.ts`（持久化 job/claim、FIFO、配额、清理）、`redact.ts`；
- `session.ts` 的 async `afterRun`、单飞行调度、claim 生命周期、恢复；
- `store.ts` 的 `MemoryHeader.revision`、`snapshot()`、`withLock` 可选超时、host 适配器；
- `extractor.ts` 的 `failureKind`；
- `memory-outbox.test.mjs` 与真实 CLI 崩溃测试。
