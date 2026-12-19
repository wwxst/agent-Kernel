/**
 * 文件目的：守 Auto Memory 持久化 Outbox 的磁盘语义 —— job 校验/配额/FIFO、claim 存活、
 * 终态清理与隐私最小化，以及“模拟崩溃后下一次启动能恢复”的会话级路径。
 *
 * 为什么单独一个文件：这些行为不依赖模型质量，也不该混进 store/tools 的用例；它们围着
 * “进程消失后磁盘上还剩什么、什么能安全重放”这一条缝。
 *
 * 内容目录：
 *   - `makeJob()` / `withOutbox()`：测试夹具。
 *   - 指纹敏感性、put/claim/markRunning/complete 生命周期。
 *   - FIFO 与“不删除未过期 pending”。
 *   - 配额满 fail-closed、损坏隔离、活/死 claim。
 *   - 隐私：工具正文/参数不落盘，终态清空 task/entries。
 *   - 会话恢复：模拟 A 进程崩溃后 B 进程恢复并只写一次。
 *
 * 模块关系：只依赖 `src/memory/outbox.ts`、`store.ts`、`session.ts` 与 Node 内置模块；
 * 不联网、不调用真实模型。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MemoryOutbox, MAX_ATTEMPTS, MAX_PENDING_JOBS, fingerprintHeaders } from "../src/memory/outbox.ts";
import { DREAM_LOCK_FILE, DREAM_STATE_FILE, loadDreamState, runDream, saveDreamState } from "../src/memory/dream.ts";
import { MemorySession } from "../src/memory/session.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { callTool, createScriptedChat, finalReply } from "./support/harness.mjs";

/** 建一个临时 memory 目录、Store 与 Outbox；结束后删目录。 */
async function withOutbox(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-outbox-"));
  try {
    const store = new MemoryStore(dir);
    await store.initialize();
    const outbox = new MemoryOutbox(store.outboxHost());
    await outbox.open();
    return await fn({ dir, store, outbox });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/** 合法的最小 job；测试只覆盖需要变化的字段。 */
function makeJob(overrides = {}) {
  const now = Date.now();
  return {
    version: 1,
    jobId: randomUUID(),
    sourceSessionId: null,
    runId: randomUUID(),
    kind: "live",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    generation: 0,
    runStartedAt: now,
    task: "remember this project decision",
    failed: false,
    directWrites: [],
    entries: [],
    omittedToolOutput: true,
    truncated: false,
    redacted: false,
    state: "pending",
    attempts: 0,
    preRequestStarts: 0,
    baselineFingerprint: null,
    baselineComplete: true,
    lastAttemptAt: null,
    lastOutcome: null,
    lastError: null,
    blockedReason: null,
    ...overrides,
  };
}

async function jobFile(dir, jobId) {
  return path.join(dir, "outbox", `${jobId}.json`);
}

test("指纹：主题集合、mtime、bytes 或 revision 变化都会改变结果", () => {
  const base = {
    filename: "topics/a.md",
    name: "a",
    description: "a",
    mtimeMs: 1,
    bytes: 10,
    revision: "a".repeat(64),
  };
  const fingerprint = fingerprintHeaders([base]);
  assert.notEqual(fingerprintHeaders([{ ...base, revision: "b".repeat(64) }]), fingerprint);
  assert.notEqual(fingerprintHeaders([{ ...base, mtimeMs: 2 }]), fingerprint);
  assert.notEqual(fingerprintHeaders([{ ...base, bytes: 11 }]), fingerprint);
  assert.notEqual(fingerprintHeaders([base, { ...base, filename: "topics/b.md" }]), fingerprint);
  assert.equal(fingerprintHeaders([base]), fingerprint);
});

test("Outbox：put → claim → markRunning → complete 删除 job/claim", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob();
    await outbox.put(job);
    assert.equal((await readdir(path.join(dir, "outbox"))).filter((name) => name.endsWith(".json")).length, 1);

    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(claim.job.jobId, job.jobId);
    const running = await outbox.markRunning(job.jobId, claim.token, {
      fingerprint: "c".repeat(64),
      complete: true,
    }, 0);
    assert.equal(running.state, "running");
    assert.equal(running.attempts, 1);
    assert.equal(running.baselineFingerprint, "c".repeat(64));

    await outbox.complete(job.jobId, claim.token, "applied", undefined, "done");
    const names = await readdir(path.join(dir, "outbox"));
    assert.ok(!names.includes(`${job.jobId}.json`), "applied job 必须删除");
    assert.ok(!names.includes(`${job.jobId}.claim`), "applied claim 必须删除");
  });
});

test("Outbox：终态 job 即使 claim 文件残留，也不能被 release/complete 复活", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob();
    await outbox.put(job);
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    const claimFile = path.join(dir, "outbox", `${job.jobId}.claim`);
    const claimRaw = await readFile(claimFile, "utf8");

    assert.equal(await outbox.complete(job.jobId, claim.token, "blocked", "terminal for test"), true);
    // 模拟 Windows 上 unlink 被占用而失败：claim 文件仍然存在，旧 owner 也还拿着 token。
    await writeFile(claimFile, claimRaw);

    assert.equal(
      await outbox.complete(job.jobId, claim.token, "applied"),
      false,
      "终态不能被迟到的 complete 改写成 applied",
    );
    assert.equal(
      await outbox.release(job.jobId, claim.token, { requests: 1 }),
      undefined,
      "终态不能被迟到的 release 改回 pending",
    );
    const stored = JSON.parse(await readFile(await jobFile(dir, job.jobId), "utf8"));
    assert.equal(stored.state, "blocked");
  });
});

test("Outbox：FIFO 领取最旧 job，且新 job 不删除旧 pending", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const first = makeJob({ createdAt: new Date(Date.now() - 2_000).toISOString(), task: "first" });
    const second = makeJob({ createdAt: new Date(Date.now() - 1_000).toISOString(), task: "second" });
    await outbox.put(first);
    await outbox.put(second);
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(claim.job.jobId, first.jobId);
    // 第一个在跑时再来第三个：三个 job 文件都必须还在。
    const third = makeJob({ task: "third" });
    await outbox.put(third);
    const files = (await readdir(path.join(dir, "outbox"))).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 3);
    await outbox.release(first.jobId, claim.token, { requests: 0 });
    const next = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set([first.jobId]) });
    assert.equal(next.job.jobId, second.jobId, "释放后应按 FIFO 领取第二旧的");
  });
});

test("Outbox：配额满时 fail-closed，不淘汰未过期 pending", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    for (let index = 0; index < MAX_PENDING_JOBS; index += 1) {
      await outbox.put(makeJob({ task: `job-${index}` }));
    }
    await assert.rejects(
      () => outbox.put(makeJob({ task: "overflow" })),
      (error) => error.code === "outbox-full",
    );
    const files = (await readdir(path.join(dir, "outbox"))).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, MAX_PENDING_JOBS, "配额满不能删除未过期 pending");
    assert.equal(outbox.stats().outboxFull, 1);
  });
});

test("Outbox：损坏 job 隔离，不阻塞 scan", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const jobId = randomUUID();
    await writeFile(path.join(dir, "outbox", `${jobId}.json`), "{not json", "utf8");
    const pending = await outbox.scan();
    assert.equal(pending, 0);
    assert.ok(outbox.stats().corrupt >= 1);
    const names = await readdir(path.join(dir, "outbox"));
    assert.ok(!names.includes(`${jobId}.json`), "损坏 job 必须移出扫描目录");
    assert.ok(names.includes("quarantine"));
  });
});

test("Outbox：同主机活 claim 不被抢占；死 PID 可回收", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob();
    await outbox.put(job);
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.ok(claim);
    const blocked = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(blocked, undefined, "活 claim 不能被第二个调用者抢走");

    // 伪造一个同主机、已死 PID 的 claim（999999 在实际环境里不会存活）。
    const claimPath = path.join(dir, "outbox", `${job.jobId}.claim`);
    const record = JSON.parse(await readFile(claimPath, "utf8"));
    record.pid = 999_999;
    record.token = randomUUID();
    await writeFile(claimPath, JSON.stringify(record), "utf8");

    const reclaimed = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(reclaimed?.job.jobId, job.jobId);
  });
});

test("Outbox：损坏 claim 不当成“没有 claim”，不执行", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob();
    await outbox.put(job);
    await writeFile(path.join(dir, "outbox", `${job.jobId}.claim`), "{bad claim", "utf8");
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(claim, undefined, "读不出的 claim 不能直接执行");
  });
});

test("Outbox：无 claim 的 running job 转 blocked，不执行", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob({ state: "running" });
    await outbox.put(job);
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(claim, undefined);
    const stored = JSON.parse(await readFile(await jobFile(dir, job.jobId), "utf8"));
    assert.equal(stored.state, "blocked");
    assert.equal(stored.task, "");
  });
});

test("Outbox：终态清空 task/entries，工具正文/参数不落盘", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob({
      task: "remember the token password=hunter2 and keep going",
      entries: [
        { kind: "assistant", content: "noted" },
        { kind: "tool", toolName: "shell", toolCallId: "call-1", isError: false },
      ],
    });
    await outbox.put(job);
    const serialized = await readFile(await jobFile(dir, job.jobId), "utf8");
    assert.doesNotMatch(serialized, /hunter2/, "秘密必须在落盘前脱敏");
    assert.doesNotMatch(serialized, /tool output|arguments/, "工具正文/参数不能落盘");

    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    await outbox.markRunning(job.jobId, claim.token, {
      fingerprint: "d".repeat(64),
      complete: true,
    }, 0);
    await outbox.complete(job.jobId, claim.token, "stale", "generation changed");
    const terminal = JSON.parse(await readFile(await jobFile(dir, job.jobId), "utf8"));
    assert.equal(terminal.task, "");
    assert.deepEqual(terminal.entries, []);
    assert.equal(terminal.state, "stale");
  });
});

test("Outbox：无请求失败 3 次免费，第 4 次开始消耗 attempt", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob();
    await outbox.put(job);
    for (let index = 0; index < 3; index += 1) {
      const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
      assert.ok(claim);
      await outbox.release(job.jobId, claim.token, { requests: 0, attemptCounted: false });
    }
    let stored = JSON.parse(await readFile(await jobFile(dir, job.jobId), "utf8"));
    assert.equal(stored.attempts, 0, "前 3 次无请求失败应退还");
    assert.equal(stored.preRequestStarts, 3);

    const fourth = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.ok(fourth);
    await outbox.release(job.jobId, fourth.token, { requests: 0, attemptCounted: false });
    stored = JSON.parse(await readFile(await jobFile(dir, job.jobId), "utf8"));
    assert.equal(stored.attempts, 1, "免费额度用尽后必须开始消耗 attempt");
    assert.equal(outbox.stats().preRequestExhausted, 1);
  });
});

test("Outbox：有成本尝试达到 3 次后进入 exhausted，不再可领取", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const job = makeJob();
    await outbox.put(job);
    for (let index = 0; index < 3; index += 1) {
      const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
      assert.ok(claim);
      await outbox.markRunning(job.jobId, claim.token, {
        fingerprint: "e".repeat(64),
        complete: true,
      }, 0);
      await outbox.release(job.jobId, claim.token, { requests: 1, attemptCounted: true });
    }
    const stored = JSON.parse(await readFile(await jobFile(dir, job.jobId), "utf8"));
    assert.equal(stored.state, "exhausted");
    assert.equal(stored.attempts, MAX_ATTEMPTS);
    assert.equal(stored.task, "", "终态必须清空待抽取正文");
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(claim, undefined);
  });
});

test("旧任务缺少来源时保留待处理记录，不能阻塞后续已确认来源的任务", async () => {
  await withOutbox(async ({ dir, outbox }) => {
    const legacy = makeJob({ sourceSessionId: undefined, runId: undefined, createdAt: new Date(Date.now() - 1000).toISOString() });
    const current = makeJob({ sourceSessionId: randomUUID() });
    await outbox.put(legacy);
    await outbox.put(current);
    const claim = await outbox.claimOldestEligible({ kinds: ["live"], exclude: new Set() });
    assert.equal(claim.job.jobId, current.jobId);
    assert.equal(claim.job.sourceSessionId, current.sourceSessionId);
    assert.equal(claim.job.runId, current.runId);
    const pending = JSON.parse(await readFile(await jobFile(dir, legacy.jobId), "utf8"));
    assert.equal(pending.state, "pending");
    assert.equal(pending.attempts, 0);
    assert.equal(pending.task, legacy.task);
    assert.match(outbox.stats().lastError, /no confirmed origin/);
  });
});

test("会话：启动只恢复 1 个最旧 job，不在同一进程链式恢复", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-outbox-startup-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  try {
    const env = { AGENT_MEMORY_DIR: dir };
    const seedStore = new MemoryStore(dir);
    await seedStore.initialize();
    const seedOutbox = new MemoryOutbox(seedStore.outboxHost());
    await seedOutbox.open();
    for (let index = 0; index < 3; index += 1) {
      await seedOutbox.put(makeJob({
        kind: "recovery",
        createdAt: new Date(Date.now() - index * 1_000).toISOString(),
        task: `recovery-${index}`,
        entries: [{ kind: "assistant", content: "noted" }],
      }));
    }

    let calls = 0;
    const session = new MemorySession({
      root: workspace,
      env,
      selectorClient: createScriptedChat([finalReply("")]),
      extractorClient: {
        async chat() {
          calls += 1;
          return { message: finalReply("DONE") };
        },
      },
      signal: new AbortController().signal,
    });
    await session.initialize();
    const notices = session.drainNotices();
    assert.match(notices.join("\n"), /recovery record/);
    await session.waitForIdle(5_000);
    assert.equal(calls, 1, "启动只允许 1 个恢复任务");
    assert.equal(session.stats().outbox.recovered, 1);
    assert.equal(session.stats().outbox.pending, 2, "其余 job 留给下一次进程");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("store.snapshot：扫描不完整时明确返回 complete=false", async () => {
  await withOutbox(async ({ dir, store }) => {
    await mkdir(path.join(dir, "topics"), { recursive: true });
    for (let index = 0; index < 201; index += 1) {
      await writeFile(
        path.join(dir, "topics", `topic-${index}.md`),
        `---\nname: topic-${index}\ndescription: test\n---\nbody\n`,
        "utf8",
      );
    }
    const snapshot = await store.snapshot();
    assert.equal(snapshot.complete, false, "超过 200 候选必须标记不完整");
    assert.equal(snapshot.headers.length, 200);
  });
});

test("store.snapshot：存在读不出的 .md 时标记不完整", async () => {
  await withOutbox(async ({ dir, store }) => {
    await writeFile(
      path.join(dir, "topics", "broken.md"),
      "---\nname: broken\nthis is not closed\n",
      "utf8",
    );
    const snapshot = await store.snapshot();
    assert.equal(snapshot.complete, false);
  });
});

test("会话：带基线的 live job 也必须过指纹门禁，不能重放", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-outbox-live-gate-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  try {
    const env = { AGENT_MEMORY_DIR: dir };
    const seedStore = new MemoryStore(dir);
    await seedStore.initialize();
    await seedStore.save({
      name: "current",
      description: "current memory",
      type: "project",
      body: "current\n",
    });
    const seedOutbox = new MemoryOutbox(seedStore.outboxHost());
    await seedOutbox.open();
    const { hostname } = await import("node:os");
    for (let index = 0; index < 2; index += 1) {
      const job = makeJob({
        kind: "live",
        state: "running",
        generation: 1,
        baselineFingerprint: "f".repeat(64),
        baselineComplete: true,
        entries: [{ kind: "assistant", content: "noted" }],
      });
      await seedOutbox.put(job);
      await writeFile(
        path.join(dir, "outbox", `${job.jobId}.claim`),
        JSON.stringify({
          version: 1,
          jobId: job.jobId,
          token: randomUUID(),
          pid: 999_999,
          hostname: hostname(),
          startedAt: new Date().toISOString(),
          attempt: 1,
        }),
        "utf8",
      );
    }

    let calls = 0;
    const session = new MemorySession({
      root: workspace,
      env,
      selectorClient: createScriptedChat([finalReply("")]),
      extractorClient: { async chat() { calls += 1; return { message: finalReply("DONE") }; } },
      signal: new AbortController().signal,
    });
    await session.initialize();
    await session.waitForIdle(5_000);
    assert.equal(calls, 0, "过期基线不能触发 live 或 recovery 重放");
    assert.ok(session.stats().outbox.uncertain >= 2);
    assert.equal(session.stats().outbox.pending, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("会话：模拟 A 崩溃后，B 启动恢复同一个 job 并只写一次", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-outbox-recover-"));
  // memory 目录必须在 workspace 之外：workspace 放在 dir/workspace，memory 用 dir 本身。
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  try {
    const env = { AGENT_MEMORY_DIR: dir };
    const controllerA = new AbortController();
    let releaseA;
    const never = new Promise((resolve) => {
      releaseA = resolve;
    });
    const hangingExtractor = {
      async chat(_messages, _tools, options = {}) {
        // 挂住，模拟进程在请求中被杀；不理会 abort。
        await never;
        return { message: finalReply("DONE") };
      },
    };
    const sessionA = new MemorySession({
      root: workspace,
      env,
      selectorClient: createScriptedChat([finalReply("")]),
      extractorClient: hangingExtractor,
      signal: controllerA.signal,
    });
    await sessionA.initialize();
    sessionA.beginRun("remember the durable decision");
    await sessionA.afterRun({
      replies: [finalReply("Noted the durable decision.")],
      failed: false,
      cancelled: false,
    });
    await sessionA.waitForIdle(500);
    assert.equal(sessionA.stats().outbox.pending, 1, "A 必须先把 job 落盘");
    const jobId = (await readdir(path.join(dir, "outbox")))
      .find((name) => name.endsWith(".json"))
      ?.slice(0, -".json".length);
    assert.ok(jobId);

    // 模拟 A 被强杀：claim 文件还在，但 owner PID 已死。测试里直接把 PID 改成死值。
    const claimPath = path.join(dir, "outbox", `${jobId}.claim`);
    const claim = JSON.parse(await readFile(claimPath, "utf8"));
    claim.pid = 999_999;
    claim.token = randomUUID();
    await writeFile(claimPath, JSON.stringify(claim), "utf8");

    // B 是新的进程：同目录、新的 Session；恢复应只调用一次模型并写一次主题。
    let calls = 0;
    const recoveringExtractor = {
      async chat() {
        calls += 1;
        return {
          message: callTool("save-1", "memory_save", {
            name: "durable decision",
            description: "recovered from outbox",
            type: "project",
            body: "recovered once\n",
            filename: "topics/durable.md",
          }),
        };
      },
    };
    // 第二次请求必须收尾，否则 Agent 会一直循环。
    const scripted = createScriptedChat([
      callTool("save-1", "memory_save", {
        name: "durable decision",
        description: "recovered from outbox",
        type: "project",
        body: "recovered once\n",
        filename: "topics/durable.md",
      }),
      finalReply("DONE"),
    ]);
    const sessionB = new MemorySession({
      root: workspace,
      env,
      selectorClient: createScriptedChat([finalReply("")]),
      extractorClient: {
        async chat(messages, tools, options) {
          calls += 1;
          return scripted.chat(messages, tools, options);
        },
      },
      signal: new AbortController().signal,
    });
    await sessionB.initialize();
    await sessionB.waitForIdle(5_000);
    assert.equal(calls >= 1, true, "B 必须真的尝试恢复");
    assert.equal(sessionB.stats().outbox.recovered, 1);
    assert.equal(sessionB.stats().outbox.pending, 0);
    const topic = await readFile(path.join(dir, "topics", "durable.md"), "utf8");
    assert.match(topic, /recovered once/);

    // 再启动 C：job 已 applied，不能再次写/调用模型。
    let callsC = 0;
    const sessionC = new MemorySession({
      root: workspace,
      env,
      selectorClient: createScriptedChat([finalReply("")]),
      extractorClient: { async chat() { callsC += 1; return { message: finalReply("DONE") }; } },
      signal: new AbortController().signal,
    });
    await sessionC.initialize();
    await sessionC.waitForIdle(1_000);
    assert.equal(callsC, 0, "已完成 job 不能再次恢复");
    releaseA();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("dream：版本化状态、锁冲突与被拦下的模型预算", async () => {
  await withOutbox(async ({ dir, store }) => {
    const initial = await loadDreamState(dir);
    assert.equal(initial.version, 1);
    assert.equal(initial.consecutiveFailures, 0);
    await saveDreamState(dir, { ...initial, lastSuccessfulAt: "2026-01-01T00:00:00.000Z" });
    assert.equal((await loadDreamState(dir)).lastSuccessfulAt, "2026-01-01T00:00:00.000Z");

    await writeFile(path.join(dir, DREAM_LOCK_FILE), "held", "utf8");
    const blocked = await runDream({
      store,
      client: createScriptedChat([finalReply("DONE")]),
      root: dir,
    });
    assert.equal(blocked.ran, false);
    assert.equal(blocked.skipped, true);

    await rm(path.join(dir, DREAM_LOCK_FILE));
    const dream = await runDream({
      store,
      client: createScriptedChat([finalReply("No changes.")]),
      root: dir,
    });
    assert.equal(dream.ran, true);
    assert.equal(dream.success, true);
    assert.equal(dream.requests, 1);
    assert.ok(dream.state.lastSuccessfulAt !== null);
    const persisted = JSON.parse(await readFile(path.join(dir, DREAM_STATE_FILE), "utf8"));
    assert.equal(persisted.version, 1);
  });
});

test("dream：损坏状态明确失败，不静默归零", async () => {
  await withOutbox(async ({ dir }) => {
    await writeFile(path.join(dir, DREAM_STATE_FILE), "{broken", "utf8");
    await assert.rejects(loadDreamState(dir), /corrupt|not an object|JSON/);
  });
});

test("dream：写入前固定 forgetEpoch，期间 forget 后拒绝把旧事实写回", async () => {
  await withOutbox(async ({ dir, store }) => {
    // 先由用户保存一条主题，再让 Dream 在写入前遇到 forgetEpoch 变化。
    await store.save({
      name: "部署窗口",
      description: "部署只在工作日窗口进行",
      type: "project",
      body: "部署只在工作日窗口进行。\n",
    });
    await store.forgetWithAuthorization("topics/deploy-window.md", "user-forget");

    const before = await store.retentionState();
    const dream = await runDream({
      store,
      client: createScriptedChat([
        callTool("dream-save", "memory_save", {
          name: "部署窗口",
          description: "部署只在工作日窗口进行",
          type: "project",
          body: "部署只在工作日窗口进行。\n",
          filename: "topics/deploy-window.md",
        }),
        finalReply("DONE"),
      ]),
      root: dir,
    });
    assert.equal(dream.ran, true);
    // 工具层把拒绝折成 ERROR 文本，Dream 本身仍会正常收尾；关键是主题不能被写回。
    const resurrected = await store.read("topics/deploy-window.md").catch(() => undefined);
    assert.equal(resurrected, undefined, "被 forget 保护的主题不能靠 Dream 复活");
    const after = await store.retentionState();
    assert.equal(after.forgetEpoch, before.forgetEpoch, "Dream 不能推进或回退 forgetEpoch");
  });
});

test("dream：项目级单飞行，同一时刻只允许一次整理", async () => {
  await withOutbox(async ({ dir, store }) => {
    // 第一次整理把模型请求挂住；第二次调用必须直接复用同一 promise，而不是再起一个 Agent。
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    const client = {
      async chat() {
        calls += 1;
        await gate;
        return { message: finalReply("No changes.") };
      },
    };
    const first = runDream({ store, client, root: dir });
    // 等第一次真的进入模型请求，再并发发起第二次。
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = runDream({ store, client, root: dir });
    // 第二次拿不到锁：它看到第一次已经持有 `.dream-lock`，明确 skipped。
    const secondResult = await second;
    assert.equal(secondResult.ran, false);
    assert.equal(secondResult.skipped, true);
    release();
    const firstResult = await first;
    assert.equal(firstResult.ran, true);
    assert.equal(calls, 1, "同一时刻只有一次整理请求");
  });
});
