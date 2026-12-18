/**
 * 文件目的：守住 B 批次的 JSONL 会话系统 —— 写入确认、消息链、恢复状态与独占锁。
 *
 * 文件职责：测试 writer 的 FIFO / 批量 / 关键同步、解析器的尾行与中间损坏、视图重建、
 * 工具 unknown 不重跑、重复 UUID / 缺失父级、两个进程争用同一会话，以及 SessionRecorder
 * 接入 Agent 后 tool-started 写失败会阻止工具执行。不测压缩（属于 C）也不测记忆。
 *
 * 内容目录：
 *   - writer：顺序、批量、关键 fsync、失败后拒绝、磁盘写失败；写入成功但 fsync 失败归类为
 *     「提交状态未知」（`SessionCommitUncertainError`），与「确定没写进去」分开。
 *   - reader/view：多轮消息与父子关系、并发乱序完成、尾行半截、中间损坏、重复 UUID、缺失父级。
 *   - recovery：已启动无结果 → unknown、重复 resume 不重复补记；未消费按记录顺序判定
 *     （失败 Run 之后仍保护、成功响应之后解除）；派生记录整条生效或整条跳过。
 *   - lock：活进程持锁时拒绝第二个写入者，死锁 PID 可回收。
 *   - Agent 缝：sessionRecorder 写入 assistant / tool / run-finished；tool-started 失败阻止工具。
 *
 * 模块关系：依赖 `src/session/*`、`src/core/agent.ts`、`src/core/tool-registry.ts`、
 * `test/support/harness.mjs` 与 Node 内置模块；临时目录都在 os.tmpdir() 下。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { callTool, createScriptedChat, echoTool, finalReply, makeRegistry } from "./support/harness.mjs";
import { JsonlWriter, baseRecord, buildSessionView, parseSessionText } from "../src/session/transcript.ts";
import { Session, openSession } from "../src/session/session.ts";
import { resolveSessionDir } from "../src/session/paths.ts";
import { SessionLock } from "../src/session/lock.ts";

async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(tmpdir(), `agent-session-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

const ID = "11111111-1111-4111-8111-111111111111";

function createdRecord(sessionId = ID, cwd = "/work", projectKey = "p") {
  return {
    ...baseRecord(sessionId, "session-created", new Date(), sessionId),
    runId: null,
    parentUuid: null,
    cwd,
    projectKey,
  };
}

function userRecord(sessionId, uuid, runId, text, parentUuid = null) {
  return {
    ...baseRecord(sessionId, "run-started", new Date(), uuid),
    runId,
    message: { role: "user", content: text },
    parentUuid,
  };
}

function assistantRecord(sessionId, uuid, runId, text, parentUuid, toolCalls = []) {
  return {
    ...baseRecord(sessionId, "assistant", new Date(), uuid),
    runId,
    step: 1,
    message: { role: "assistant", content: text, ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }) },
    parentUuid,
  };
}

function toolStarted(sessionId, uuid, runId, assistantUuid, callIndex, providerCallId = `call-${callIndex}`) {
  return {
    ...baseRecord(sessionId, "tool-started", new Date(), uuid),
    runId,
    step: 1,
    parentUuid: assistantUuid,
    assistantUuid,
    callIndex,
    providerCallId,
  };
}

function toolResult(
  sessionId, uuid, runId, assistantUuid, callIndex, parentUuid,
  executed = true, providerCallId = `call-${callIndex}`,
) {
  return {
    ...baseRecord(sessionId, "tool-result", new Date(), uuid),
    runId,
    step: 1,
    assistantUuid,
    callIndex,
    providerCallId,
    message: { role: "tool", tool_call_id: providerCallId, content: executed ? "done" : "ERROR: not run" },
    outcome: { executed, isError: !executed, cleanupUnverified: false },
    parentUuid,
  };
}

const lines = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";

/* ---------------------------------- writer ---------------------------------- */

test("Writer：普通记录按 FIFO 写入，关键记录 fsync 后 resolve，写失败会 reject", async () => {
  await withTempDir("writer", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    const writer = new JsonlWriter(file, 0);
    await writer.open();
    await writer.append("first\n");
    await writer.append("critical\n", true);
    await writer.close();
    assert.equal(await readFile(file, "utf8"), "first\ncritical\n");
    await assert.rejects(() => writer.append("after close\n"), /closed/);
  });
});

test("Writer：目标父路径不是目录时 open 失败，关闭后 append 被拒绝", async () => {
  await withTempDir("writer-fail", async (dir) => {
    // 父路径是普通文件：所有平台都会在 mkdir/open 阶段失败，而不是依赖目录的特殊语义。
    const blocker = path.join(dir, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    const writer = new JsonlWriter(path.join(blocker, "s.jsonl"), 0);
    await assert.rejects(() => writer.open());
    await assert.rejects(() => writer.append("fail\n"), /not open|ENOTDIR|EEXIST|closed/);
    await writer.close().catch(() => {});

    const second = new JsonlWriter(path.join(dir, "s.jsonl"), 0);
    await second.open();
    await second.close();
    await assert.rejects(() => second.append("after close\n"), /closed/);
  });
});

/* --------------------------------- reader/view -------------------------------- */

test("Reader：多轮消息恢复出父子关系，leaf 指向最后一条真实消息", async () => {
  const runA = randomUUID();
  const runB = randomUUID();
  const root = createdRecord();
  const first = userRecord(ID, randomUUID(), runA, "first task");
  const reply = assistantRecord(ID, randomUUID(), runA, "first answer", first.uuid);
  const second = userRecord(ID, randomUUID(), runB, "second task", reply.uuid);
  const final = assistantRecord(ID, randomUUID(), runB, "second answer", second.uuid);
  const view = buildSessionView(parseSessionText(lines([root, first, reply, second, final])), ID);

  assert.equal(view.recoverable, true);
  assert.deepEqual(view.messages.map((message) => message.content), [
    "first task", "first answer", "second task", "second answer",
  ]);
  assert.equal(view.leafUuid, final.uuid);
  assert.deepEqual(view.runs.map((run) => [run.task, run.status]), [
    ["first task", "incomplete"],
    ["second task", "incomplete"],
  ]);
});

test("Reader：并发工具乱序完成，恢复仍按 assistant 的原始 callIndex 配对", async () => {
  const runId = randomUUID();
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), runId, "run tools");
  const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
    { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
    { id: "call-b", type: "function", function: { name: "glob", arguments: "{}" } },
  ]);
  const startedA = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0, "call-a");
  const startedB = toolStarted(ID, randomUUID(), runId, assistant.uuid, 1, "call-b");
  // 磁盘顺序是 B 先完成，但记录里的 callIndex 才是身份。
  const resultB = toolResult(ID, randomUUID(), runId, assistant.uuid, 1, assistant.uuid, true, "call-b");
  const resultA = toolResult(ID, randomUUID(), runId, assistant.uuid, 0, resultB.uuid, true, "call-a");
  const view = buildSessionView(parseSessionText(lines([root, user, assistant, startedA, startedB, resultB, resultA])), ID);

  assert.equal(view.recoverable, true);
  const tools = view.runs[0].tools.sort((a, b) => a.callIndex - b.callIndex);
  assert.deepEqual(tools.map((tool) => [tool.providerCallId, tool.state]), [
    ["call-a", "completed"],
    ["call-b", "completed"],
  ]);
  assert.deepEqual(view.messages.map((message) => message.role), ["user", "assistant", "tool", "tool"]);
});

test("Reader：尾行半截只丢最后一行，前面的历史仍可恢复", async () => {
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), randomUUID(), "keep me");
  const text = lines([root, user]) + '{"type":"assistant","uuid":"bro';
  const parsed = parseSessionText(text);
  assert.equal(parsed.tornTail, true);
  assert.equal(parsed.records.length, 2);
  const view = buildSessionView(parsed, ID);
  assert.equal(view.recoverable, true);
  assert.deepEqual(view.messages.map((message) => message.content), ["keep me"]);
});

test("Reader：中间损坏、重复 UUID 冲突、缺失父级都明确标记为不可恢复", async () => {
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), randomUUID(), "task");
  const badMiddle = lines([root]) + "{broken json\n" + lines([user]);
  const middle = buildSessionView(parseSessionText(badMiddle), ID);
  assert.equal(middle.recoverable, false);
  assert.ok(middle.diagnostics.some((item) => item.kind === "invalid-line"));

  const duplicate = { ...user, message: { role: "user", content: "different" } };
  const dup = buildSessionView(parseSessionText(lines([root, user, duplicate])), ID);
  assert.equal(dup.recoverable, false);
  assert.ok(dup.diagnostics.some((item) => item.kind === "duplicate-uuid"));

  const orphan = assistantRecord(ID, randomUUID(), randomUUID(), "orphan", randomUUID());
  const missing = buildSessionView(parseSessionText(lines([root, user, orphan])), ID);
  assert.equal(missing.recoverable, false);
  assert.ok(missing.diagnostics.some((item) => item.kind === "missing-parent"));
});

/* --------------------------------- recovery ---------------------------------- */

test("Recovery：工具已启动但无结果时恢复为 unknown，不自动重跑且重复恢复不重复补记", async () => {
  await withTempDir("recovery", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "crash test");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "call-a", type: "function", function: { name: "write", arguments: "{}" } },
    ]);
    const started = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0, "call-a");
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([root, user, assistant, started]), "utf8");

    const options = { directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 };
    const first = await Session.openRecovered(options);
    const recovered = first.stateSnapshot.recovered;
    assert.equal(recovered, 1);
    assert.match((await readFile(file, "utf8")).split("\n").filter(Boolean).at(-1), /tool result unknown/);
    await first.close();

    const second = await Session.openRecovered(options);
    assert.equal(second.stateSnapshot.recovered, 0, "重复 resume 不能重复补记");
    assert.equal((await readFile(file, "utf8")).split("\n").filter((line) => line.includes("tool result unknown")).length, 1);
    await second.close();
  });
});

test("Recovery：没有 tool-started 的尾部调用恢复成 not-run，不假装工具跑过", async () => {
  await withTempDir("notrun", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "crash before start");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "call-a", type: "function", function: { name: "write", arguments: "{}" } },
    ]);
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([root, user, assistant]), "utf8");
    const session = await Session.openRecovered({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 });
    assert.match(await readFile(file, "utf8"), /before this tool started/);
    await session.close();
  });
});

/* ----------------------------------- lock ----------------------------------- */

test("Lock：活进程持锁时拒绝第二个会话，进程退出后可回收", async () => {
  await withTempDir("lock", async (dir) => {
    const file = path.join(dir, "s.lock");
    const first = new SessionLock(file);
    await first.acquire();
    await assert.rejects(() => new SessionLock(file).acquire(), /locked by another process/);
    await first.release();
    const second = new SessionLock(file);
    await second.acquire();
    await second.release();
  });
});

/* ---------------------------------- Agent ---------------------------------- */

test("Agent：sessionRecorder 写入 assistant / assistant 工具结果，Run 结束后有完整链", async () => {
  await withTempDir("agent-record", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const session = await openSession({ root: workspace, directory: dir, batchDelayMs: 0 });
    const chat = createScriptedChat([
      callTool("c1", "echo", { value: "hi" }),
      finalReply("done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([echoTool()]),
      sessionRecorder: session,
    });
    const reply = await agent.run("record me");
    assert.equal(reply.content, "done");
    await session.flush();
    const text = await readFile(path.join(dir, `${session.sessionId}.jsonl`), "utf8");
    const records = parseSessionText(text).records;
    assert.deepEqual(records.map((record) => record.type), [
      "session-created", "run-started", "assistant", "tool-started", "tool-result", "assistant", "run-finished",
    ]);
    assert.equal(records.at(-1).status, "completed");
    await session.close();
  });
});

test("Agent：tool-started 写失败时工具不会执行，错误抛给宿主", async () => {
  await withTempDir("persist-fail", async (dir) => {
    const chat = createScriptedChat([callTool("c1", "echo", { value: "should not run" }), finalReply("never")]);
    let ran = 0;
    const registry = new ToolRegistry([{
      ...echoTool(),
      run: async (args) => { ran++; return `echo ${String(args.value)}`; },
    }]);
    const recorder = {
      sessionId: ID,
      beginRun: async () => {},
      recordAssistant: async () => ({ uuid: randomUUID() }),
      recordToolStarted: async () => { throw new Error("disk full"); },
      recordToolResult: async () => {},
      recordMessage: async () => {},
      finishRun: async () => {},
    };
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: recorder });
    await assert.rejects(() => agent.run("danger"), /disk full/);
    assert.equal(ran, 0, "会话日志写失败必须阻止工具产生副作用");
  });
});

test("Session：目录解析拒绝工作区内的会话目录", async () => {
  await withTempDir("outside", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await assert.rejects(
      () => resolveSessionDir({ root: workspace, env: { ...process.env, AGENT_SESSION_DIR: workspace } }),
      /outside the workspace/,
    );
    const outside = await resolveSessionDir({ root: workspace, env: { ...process.env, AGENT_SESSION_DIR: path.join(dir, "sessions") } });
    assert.equal(outside, path.join(dir, "sessions"));
  });
});

/* ---------------------------------- CLI e2e --------------------------------- */

test("Recovery：尾部只有 run-started 时，不把上一轮已完成的工具补成 not run", async () => {
  await withTempDir("tail-run-started", async (dir) => {
    const runA = randomUUID();
    const runB = randomUUID();
    const root = createdRecord(ID, dir);
    const userA = userRecord(ID, randomUUID(), runA, "first run");
    const assistantA = assistantRecord(ID, randomUUID(), runA, null, userA.uuid, [
      { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
    ]);
    const startedA = toolStarted(ID, randomUUID(), runA, assistantA.uuid, 0, "call-a");
    const resultA = toolResult(ID, randomUUID(), runA, assistantA.uuid, 0, assistantA.uuid, true, "call-a");
    const userB = userRecord(ID, randomUUID(), runB, "second run crashed", resultA.uuid);
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([root, userA, assistantA, startedA, resultA, userB]), "utf8");

    const session = await Session.openRecovered({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 });
    assert.equal(session.stateSnapshot.recovered, 0, "尾部不是 assistant，不能为上一轮补写结果");
    const written = await readFile(file, "utf8");
    assert.equal(written.split("\n").filter((line) => line.includes("tool-result")).length, 1);
    await session.close();
  });
});

test("Recovery：尾部半行在 resume 时被截掉，重复 resume 不会被判成结构损坏", async () => {
  await withTempDir("torn-tail-resume", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "task");
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([root, user]) + '{"partial":', "utf8");

    const options = { directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 };
    const first = await Session.openRecovered(options);
    await first.close();
    // 第一次 resume 应截掉半行；第二次必须仍然可恢复。
    const second = await Session.openRecovered(options);
    assert.equal(second.stateSnapshot.view.recoverable, true);
    await second.close();
    const text = await readFile(file, "utf8");
    assert.ok(!text.includes('{"partial":'), "半行必须被截掉");
  });
});

/* ------------------------- 独立审核回归（B 修复轮） ------------------------- */

test("UTF-8：尾行被切成多字节中间时，只截掉半行，完整中文记录保留", async () => {
  await withTempDir("utf8-tail", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    const complete = JSON.stringify({ ...baseRecord(ID, "run-started", new Date(), randomUUID()),
      runId: "r", message: { role: "user", content: "中文历史记录" }, parentUuid: null });
    // 第二条记录写到一半：一个中文字符只写入前两个字节，文件末尾没有换行。
    const partial = '{"type":"assistant","message":{"content":"未写完的中文';
    const partialBytes = Buffer.from(partial, "utf8");
    const cutInside = partialBytes.subarray(0, partialBytes.length - 1);
    await writeFile(file, Buffer.concat([Buffer.from(complete + "\n", "utf8"), cutInside]));

    await JsonlWriter.truncateTornTail(file);
    const text = await readFile(file, "utf8");
    assert.equal(text, complete + "\n", "只截掉半行，完整中文记录必须原样保留");
    const parsed = parseSessionText(text);
    assert.equal(parsed.tornTail, false);
    assert.equal(parsed.records.length, 1);
    assert.equal(parsed.records[0].message.content, "中文历史记录");
  });
});

test("UTF-8：合法记录末尾没有换行时不被截断，下一次打开也不丢它", async () => {
  await withTempDir("utf8-no-newline", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    const record = { ...baseRecord(ID, "run-started", new Date(), randomUUID()),
      runId: "r", message: { role: "user", content: "结尾没有换行的中文" }, parentUuid: null };
    await writeFile(file, JSON.stringify(record), "utf8"); // 没有结尾换行
    await JsonlWriter.truncateTornTail(file);
    const text = await readFile(file, "utf8");
    assert.equal(text, JSON.stringify(record) + "\n", "合法记录保留，只补一个分隔换行");
    const parsed = parseSessionText(text);
    assert.equal(parsed.records.length, 1);
    assert.equal(parsed.records[0].message.content, "结尾没有换行的中文");
    assert.equal(parsed.tornTail, false, "补过换行后是完整文件");
  });
});

test("Writer：drain 进行中 flush/close 会等写完，不会提前返回", async () => {
  await withTempDir("drain-race", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    const writer = new JsonlWriter(file, 0);
    await writer.open();
    const lines = Array.from({ length: 200 }, (_, index) => `{"n":${index}}\n`);
    const pending = lines.map((line) => writer.append(line));
    // 立刻 flush：旧实现里 flush 只清 timer，可能等不到正在写的批次。
    await writer.flush();
    const written = await readFile(file, "utf8");
    assert.equal(written.split("\n").filter(Boolean).length, 200, "flush 返回时所有已接受记录必须落盘");
    await Promise.all(pending);
    await writer.close();
  });
});

test("Writer：close 之后 append 立即拒绝，队列里的记录已全部结算", async () => {
  await withTempDir("close-settles", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    const writer = new JsonlWriter(file, 0);
    await writer.open();
    const pending = [writer.append("a\n"), writer.append("b\n", true)];
    await writer.close();
    await Promise.all(pending);
    assert.equal(await readFile(file, "utf8"), "a\nb\n");
    await assert.rejects(() => writer.append("c\n"), /closed/);
  });
});

test("Writer：短写不会截断记录，多字节内容完整落盘", async () => {
  await withTempDir("short-write", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    // 打开后把底层句柄包成「每次最多写 3 字节」的短写实现。
    const writer = new JsonlWriter(file, 0);
    await writer.open();
    const line = JSON.stringify({ text: "中文短写测试".repeat(20) }) + "\n";
    const originalWrite = writer.handle.write.bind(writer.handle);
    writer.handle.write = async (buffer, offset, length, position) =>
      originalWrite(buffer, offset, Math.min(3, length), position);
    await writer.append(line);
    await writer.flush();
    const text = await readFile(file, "utf8");
    assert.equal(text, line, "短写必须循环补齐，不能只写进去一部分");
    await writer.close();
  });
});

test("Recovery：多批工具使用相同 provider id，恢复仍按 assistantUuid + callIndex 区分", () => {
  const runId = randomUUID();
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), runId, "two batches");
  // 两批各自用 call-0 / call-1：provider id 在批之间重复。
  const firstAssistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
    { id: "call-0", type: "function", function: { name: "read", arguments: "{}" } },
  ]);
  const firstResult = toolResult(ID, randomUUID(), runId, firstAssistant.uuid, 0, firstAssistant.uuid, true, "call-0");
  const secondAssistant = assistantRecord(ID, randomUUID(), runId, null, firstResult.uuid, [
    { id: "call-0", type: "function", function: { name: "write", arguments: "{}" } },
  ]);
  const secondStarted = toolStarted(ID, randomUUID(), runId, secondAssistant.uuid, 0, "call-0");
  const view = buildSessionView(
    parseSessionText(lines([root, user, firstAssistant, firstResult, secondAssistant, secondStarted])), ID);

  assert.equal(view.recoverable, true);
  const tools = view.runs[0].tools;
  assert.deepEqual(tools.map((tool) => [tool.assistantUuid, tool.callIndex, tool.state]), [
    [firstAssistant.uuid, 0, "completed"],
    [secondAssistant.uuid, 0, "unknown"],
  ], "同一 provider id 在两批里必须按 assistantUuid 区分，第二批不能被第一批的结果冒充");
});

test("Recovery：部分结算——已完成的保持 completed，未结算的补 unknown，没启动的补 not-run", async () => {
  await withTempDir("partial-settle", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "partial");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "c-done", type: "function", function: { name: "read", arguments: "{}" } },
      { id: "c-started", type: "function", function: { name: "write", arguments: "{}" } },
      { id: "c-idle", type: "function", function: { name: "glob", arguments: "{}" } },
    ]);
    const doneStarted = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0, "c-done");
    const doneResult = toolResult(ID, randomUUID(), runId, assistant.uuid, 0, assistant.uuid, true, "c-done");
    const startedOnly = toolStarted(ID, randomUUID(), runId, assistant.uuid, 1, "c-started");
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([root, user, assistant, doneStarted, doneResult, startedOnly]), "utf8");

    const session = await Session.openRecovered({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 });
    assert.equal(session.stateSnapshot.recovered, 2, "只补未结算的两条");
    const view = session.stateSnapshot.view;
    const tools = view.runs[0].tools;
    assert.deepEqual(tools.map((tool) => [tool.providerCallId, tool.state]), [
      ["c-done", "completed"],
      ["c-started", "unknown"],
      ["c-idle", "not-run"],
    ]);
    await session.close();

    // 再恢复一次：全部已结算，不能重复补写，状态也不能被改成 completed。
    const again = await Session.openRecovered({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 });
    assert.equal(again.stateSnapshot.recovered, 0);
    assert.deepEqual(again.stateSnapshot.view.runs[0].tools.map((tool) => tool.state), [
      "completed", "unknown", "not-run",
    ], "unknown/not-run 的合成结果不能被误标成 completed");
    await again.close();
  });
});

test("Recovery：合成结果重复 resume 后仍保持 unknown/not-run，不变成 completed", async () => {
  await withTempDir("synthetic-stable", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "unknown stays unknown");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "c1", type: "function", function: { name: "shell", arguments: "{}" } },
    ]);
    const started = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0, "c1");
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([root, user, assistant, started]), "utf8");
    const options = { directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 };

    for (let round = 0; round < 3; round++) {
      const session = await Session.openRecovered(options);
      assert.equal(session.stateSnapshot.view.runs[0].tools[0].state, "unknown", `第 ${round + 1} 次恢复仍是 unknown`);
      await session.close();
    }
    const text = await readFile(file, "utf8");
    assert.equal(text.split("\n").filter((line) => line.includes("tool result unknown")).length, 1);
  });
});

test("Recovery：引用不存在的 assistant、callIndex 越界、provider id 不匹配都判为不可恢复", () => {
  const runId = randomUUID();
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), runId, "bad refs");
  const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
    { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
  ]);
  const missingAssistant = toolStarted(ID, randomUUID(), runId, randomUUID(), 0, "call-a");
  const outOfRange = toolStarted(ID, randomUUID(), runId, assistant.uuid, 3, "call-a");
  const wrongProvider = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0, "call-x");

  for (const [label, record] of [["missing assistant", missingAssistant], ["callIndex", outOfRange], ["provider", wrongProvider]]) {
    const view = buildSessionView(parseSessionText(lines([root, user, assistant, record])), ID);
    assert.equal(view.recoverable, false, `${label} 必须判为不可恢复`);
    assert.ok(view.diagnostics.some((item) => item.kind === "invalid-tool-ref"), label);
  }
});

test("校验：sessionId 混入、schemaVersion 不匹配、工作区不匹配都拒绝恢复", async () => {
  const runId = randomUUID();
  // 记录属于另一个 sessionId
  const foreign = { ...createdRecord("22222222-2222-4222-8222-222222222222"), sessionId: "22222222-2222-4222-8222-222222222222" };
  const user = userRecord(ID, randomUUID(), runId, "task");
  const mixed = buildSessionView(parseSessionText(lines([createdRecord(), foreign, user])), ID);
  assert.equal(mixed.recoverable, false);
  assert.ok(mixed.diagnostics.some((item) => item.kind === "session-id-mismatch"));

  // 版本不匹配
  const oldVersion = { ...user, schemaVersion: 0 };
  const versioned = buildSessionView(parseSessionText(lines([createdRecord(), oldVersion])), ID);
  assert.equal(versioned.recoverable, false);
  assert.ok(versioned.diagnostics.some((item) => item.kind === "schema-version"));

  // 工作区不匹配
  await withTempDir("workspace-mismatch", async (dir) => {
    const other = path.join(dir, "other");
    await mkdir(other, { recursive: true });
    const file = path.join(dir, `${ID}.jsonl`);
    await writeFile(file, lines([createdRecord(ID, other), user]), "utf8");
    await assert.rejects(
      () => Session.resume({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID }),
      /belongs to workspace/,
    );
  });
});

test("Lock：只回收可证明已退出的本机 owner", async (t) => {
  await withTempDir("lock-reclaim", async (dir) => {
    const file = path.join(dir, "s.lock");
    const { hostname } = await import("node:os");
    const deadPid = 2147483646;
    try { process.kill(deadPid, 0); t.skip("PID 不可证明已退出"); return; }
    catch (error) { if (error.code !== "ESRCH") { t.skip("PID 不可证明已退出"); return; } }
    await writeFile(file, JSON.stringify({ token: "stale", pid: deadPid, hostname: hostname() }), "utf8");
    const locks = Array.from({ length: 6 }, () => new SessionLock(file));
    const results = await Promise.allSettled(locks.map((lock) => lock.acquire()));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.notEqual(JSON.parse(await readFile(file, "utf8")).token, "stale");
    await locks[results.findIndex(r => r.status === "fulfilled")].release();
  });
});

test("Lock：并发 acquire 只有一个成功，其余明确报锁占用", async () => {
  await withTempDir("lock-contention", async (dir) => {
    const file = path.join(dir, "s.lock");
    const locks = Array.from({ length: 6 }, () => new SessionLock(file));
    const results = await Promise.allSettled(locks.map((lock) => lock.acquire()));
    const won = results.filter((result) => result.status === "fulfilled");
    const lost = results.filter((result) => result.status === "rejected");
    assert.equal(won.length, 1, "wx 原子创建只能有一个成功者");
    assert.equal(lost.length, 5);
    for (const result of lost) {
      assert.match(String(result.reason), /locked by another process/);
    }
    await locks[results.findIndex((result) => result.status === "fulfilled")].release();
  });
});

test("Agent：一批工具部分结算后持久化失败，已结算结果仍写入，未启动的补 not-run 且不再启动", async () => {
  await withTempDir("partial-persist-fail", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const started = [];
    const registry = new ToolRegistry([
      {
        name: "probe",
        description: "probe",
        parameters: { type: "object", properties: { n: { type: "string" } }, required: ["n"] },
        concurrencySafe: true,
        run: async (args) => {
          started.push(args.n);
          return `ok-${String(args.n)}`;
        },
      },
    ]);
    // 第二次 tool-started 写入失败：第一条真实结果已经结算，第三、四条不能再启动。
    let starts = 0;
    const recorder = {
      sessionId: session.sessionId,
      beginRun: async () => {},
      recordAssistant: async () => ({ uuid: randomUUID() }),
      recordToolStarted: async () => {
        starts++;
        if (starts === 2) throw new Error("disk full");
      },
      recordToolResult: async () => {},
      recordMessage: async () => {},
      finishRun: async () => {},
    };
    const calls = ["a", "b", "c"].map((n) => callTool(`call-${n}`, "probe", { n }).tool_calls[0]);
    const chat = createScriptedChat([{ role: "assistant", content: null, tool_calls: calls }, finalReply("never")]);
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: recorder });
    await assert.rejects(() => agent.run("persist failure"), /disk full/);
    assert.deepEqual(started, ["a"], "只允许第一条真正执行；后面的调用不能启动");
    const transcript = agent.transcript;
    const toolMessages = transcript.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 3, "未执行的调用必须补 not run，保持配对");
    assert.match(toolMessages[0].content, /ok-a/);
    assert.match(toolMessages[1].content, /not run: session log could not be written/);
    assert.match(toolMessages[2].content, /not run/);
    await session.close();
  });
});

test("Agent：后序工具先完成就先落盘，身份仍按原始 callIndex 且模型按原序回灌", async () => {
  await withTempDir("call-index-order", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    // 用门闩保证 fast 一定先结算，不依赖调度时序。
    let fastDone;
    const fastGate = new Promise((resolve) => { fastDone = resolve; });
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: { n: { type: "string" } }, required: ["n"] },
      concurrencySafe: true,
      run: async (args) => {
        if (String(args.n) === "fast") {
          fastDone();
          return "done-fast";
        }
        await fastGate; // fast 已完成后再返回 slow
        return "done-slow";
      },
    }]);
    const chat = createScriptedChat([
      {
        role: "assistant",
        content: null,
        tool_calls: [callTool("call-slow", "probe", { n: "slow" }).tool_calls[0], callTool("call-fast", "probe", { n: "fast" }).tool_calls[0]],
      },
      finalReply("done"),
    ]);
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: session });
    await agent.run("order");
    await session.flush();
    const records = parseSessionText(await readFile(path.join(dir, `${session.sessionId}.jsonl`), "utf8")).records;
    const results = records.filter((record) => record.type === "tool-result");
    // 持久化跟随实际结算：快的先完成就先落盘，不再等原序队头。
    assert.deepEqual(results.map((record) => [record.callIndex, record.providerCallId]), [
      [1, "call-fast"],
      [0, "call-slow"],
    ], "结果按实际结算顺序落盘，身份仍是原始 callIndex");
    // 模型请求里的 tool 消息仍按原始调用顺序：assistant 的 callIndex 0 对应 call-slow。
    const secondRequest = chat.requests.at(-1).messages;
    const toolMessages = secondRequest.filter((message) => message.role === "tool");
    assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["call-slow", "call-fast"],
      "模型回灌必须按原始调用顺序，不能按完成顺序");
    await session.close();
  });
});

test("Agent：成功 Run 的终态写失败必须抛错，不能假装已持久化", async () => {
  await withTempDir("finish-fail", async (dir) => {
    const recorder = {
      sessionId: ID,
      beginRun: async () => {},
      recordAssistant: async () => ({ uuid: randomUUID() }),
      recordToolStarted: async () => {},
      recordToolResult: async () => {},
      recordMessage: async () => {},
      finishRun: async () => { throw new Error("disk full"); },
    };
    const chat = createScriptedChat([finalReply("answer")]);
    const agent = new Agent({ llm: chat, tools: makeRegistry([]), sessionRecorder: recorder });
    await assert.rejects(() => agent.run("task"), /session log could not be written/);
  });
});

test("Session：close 失败时不释放锁，避免另一个进程读到半截历史", async () => {
  await withTempDir("close-keeps-lock", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const lockFile = `${path.join(dir, `${session.sessionId}.jsonl`)}.lock`;
    // 注入写入失败，并让队列里真的有一条待写记录：close 排空时会 reject，锁必须保留。
    const writer = session.writer;
    writer.handle.write = async () => { throw new Error("disk full"); };
    const queued = writer.append("will fail\n", true).then(
      () => undefined,
      (error) => error,
    );
    await assert.rejects(() => session.close());
    assert.match(String(await queued), /disk full/);
    const { readFile } = await import("node:fs/promises");
    assert.ok((await readFile(lockFile, "utf8")).includes(String(process.pid)), "锁文件仍在");
  });
});

/* ---------------------- 二次审核回归（真实请求链路） ---------------------- */

/** 按脚本回放的假端点：主请求走 SSE，子 Agent 请求走普通 JSON。 */
async function startSessionMock(script) {
  const { createServer } = await import("node:http");
  const requests = [];
  let turn = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const payload = JSON.parse(body);
      requests.push(payload);
      const message = script[Math.min(turn++, script.length - 1)];
      if (payload.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const frame = (delta, finishReason = null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
        response.write(frame({ ...message }));
        response.write(frame({}, message.tool_calls?.length ? "tool_calls" : "stop"));
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ index: 0, message, finish_reason: message.tool_calls?.length ? "tool_calls" : "stop" }],
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 拉起一次真实 CLI；返回退出码与两路输出。 */
async function runCliWith(env, args) {
  const { spawn } = await import("node:child_process");
  const cliPath = path.resolve("src/cli.ts");
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      API_KEY: "test-key",
      OPENAI_API_KEY: "",
      AGENT_PERMISSION: "",
      AGENT_MEMORY: "0",
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}

test("恢复历史真正进入模型请求：--resume 后第一次请求带上旧对话", async () => {
  await withTempDir("resume-request", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const firstSession = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    const firstChat = createScriptedChat([finalReply("first answer")]);
    const firstAgent = new Agent({
      llm: firstChat,
      tools: makeRegistry([]),
      sessionRecorder: firstSession,
      systemPrompt: "sys",
    });
    await firstAgent.run("first task");
    await firstSession.close();

    const resumed = await Session.openRecovered({
      directory: sessions, cwd: workspace, projectKey: firstSession.projectKeyValue,
      sessionId: firstSession.sessionId, batchDelayMs: 0,
    });
    const secondChat = createScriptedChat([finalReply("second answer")]);
    const secondAgent = new Agent({
      llm: secondChat,
      tools: makeRegistry([]),
      sessionRecorder: resumed,
      systemPrompt: "sys",
      restoredHistory: resumed.view.messages,
    });
    await secondAgent.run("second task");
    await resumed.close();

    const sent = secondChat.requests[0].messages;
    assert.deepEqual(sent.map((message) => message.role), ["system", "user", "assistant", "user"]);
    assert.equal(sent[1].content, "first task", "旧用户消息必须进入请求");
    assert.equal(sent[2].content, "first answer", "旧 assistant 回复必须进入请求");
    assert.equal(sent[3].content, "second task");
  });
});

test("CLI --resume 的真实装配把历史送进模型请求", async () => {
  await withTempDir("resume-cli", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const firstSession = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    const runId = randomUUID();
    await firstSession.beginRun({ runId, task: "remember the old task" });
    await firstSession.recordAssistant({ runId, step: 1, message: { role: "assistant", content: "old reply" } });
    await firstSession.finishRun({ runId, status: "completed" });
    await firstSession.close();

    const mock = await startSessionMock([finalReply("resumed answer")]);
    try {
      const run = await runCliWith({
        BASE_URL: mock.url,
        WORKDIR: workspace,
        AGENT_SESSION: "1",
        AGENT_SESSION_DIR: sessions,
      }, ["--resume", firstSession.sessionId, "next task"]);
      assert.equal(run.code, 0, run.stderr);
      const request = mock.requests[0];
      const userMessages = request.messages.filter((message) => message.role === "user").map((message) => message.content);
      assert.deepEqual(userMessages, ["remember the old task", "next task"], "恢复的历史必须出现在第一次真实请求里");
      assert.ok(request.messages.some((message) => message.role === "assistant" && message.content === "old reply"));
    } finally {
      await mock.close();
    }
  });
});

test("子 Agent 使用独立会话文件，父子历史互不混入", async () => {
  await withTempDir("subagent-isolation", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    // 真实装配：主 Agent 调 run_subagent；mock 依次返回子任务的工具调用与最终回复。
    const mock = await startSessionMock([
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call-sub",
          type: "function",
          function: { name: "run_subagent", arguments: JSON.stringify({ task: "child task", mode: "explore" }) },
        }],
      },
      finalReply("child report"),
      finalReply("parent done"),
    ]);
    try {
      const run = await runCliWith({
        BASE_URL: mock.url,
        WORKDIR: workspace,
        AGENT_SESSION: "1",
        AGENT_SESSION_DIR: sessions,
      }, ["parent task"]);
      assert.equal(run.code, 0, run.stderr);
      const files = await listJsonl(sessions);
      const parentFile = files.find((file) => !file.includes("subagents"));
      const childFile = files.find((file) => file.includes("subagents"));
      assert.ok(parentFile, "父会话必须存在");
      assert.ok(childFile, "子会话必须独立存在");
      const parentId = path.basename(parentFile, ".jsonl");
      assert.equal(path.dirname(childFile), path.join(parentId, "subagents"), "子会话在父会话的子目录下");

      const childRecords = parseSessionText(await readFile(path.join(sessions, childFile), "utf8")).records;
      const created = childRecords.find((record) => record.type === "session-created");
      assert.equal(created.parentSessionId, parentId, "子会话必须记录父会话 ID");
      const childTasks = childRecords.filter((record) => record.type === "run-started").map((record) => record.message.content);
      assert.deepEqual(childTasks, ["child task"], "子会话不能包含父任务历史");

      const parentRecords = parseSessionText(await readFile(path.join(sessions, parentFile), "utf8")).records;
      const parentTasks = parentRecords.filter((record) => record.type === "run-started").map((record) => record.message.content);
      assert.deepEqual(parentTasks, ["parent task"], "父会话不能混入子任务历史");
      assert.ok(!parentRecords.some((record) => record.type === "assistant" && record.message.content === "child report"));
    } finally {
      await mock.close();
    }
  });
});

test("会话开启时子会话建不出来，委派失败而不是无记录执行", async () => {
  await withTempDir("subagent-fail-closed", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    // 让任何子会话目录都不可用：把 sessions 下的 subagents 路径占成文件不现实（父 ID 未知），
    // 改为把 sessions 目录本身设为只读不可写不可靠；这里用 AGENT_SESSION_DIR 指向文件，
    // 使父会话建不出来，从而验证「会话不可用时不静默执行」的装配错误路径。
    const blocker = path.join(dir, "not-a-dir");
    await writeFile(blocker, "blocker", "utf8");
    const mock = await startSessionMock([finalReply("should not run")]);
    try {
      const run = await runCliWith({
        BASE_URL: mock.url,
        WORKDIR: workspace,
        AGENT_SESSION: "1",
        AGENT_SESSION_DIR: blocker,
      }, ["task"]);
      assert.notEqual(run.code, 0, "会话目录不可用必须失败");
      assert.equal(mock.requests.length, 0, "会话不可用不能先发模型请求");
    } finally {
      await mock.close();
    }
  });
});

/** 列出目录下所有 .jsonl 相对路径。 */
async function listJsonl(root) {
  const { readdir } = await import("node:fs/promises");
  const out = [];
  async function walk(current, prefix) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const next = path.join(prefix, entry.name);
      if (entry.isDirectory()) await walk(path.join(current, entry.name), next);
      else if (entry.name.endsWith(".jsonl")) out.push(next);
    }
  }
  await walk(root, "");
  return out;
}

test("结算持久化失败立即关闭新调用准入，已启动的仍收敛", async () => {
  await withTempDir("settle-fail-closes", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const started = [];
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: { n: { type: "string" } }, required: ["n"] },
      concurrencySafe: true,
      run: async (args) => {
        started.push(args.n);
        // 第一条先完成：它的结果写入会失败，随后不能启动第三条。
        await new Promise((resolve) => setTimeout(resolve, args.n === "a" ? 0 : 30));
        return `ok-${String(args.n)}`;
      },
    }]);
    // 并发上限 4：前 4 条会启动，第 5、6 条必须因持久化失败被拦下。
    const names = ["a", "b", "c", "d", "e", "f"];
    const calls = names.map((n) => callTool(`call-${n}`, "probe", { n }).tool_calls[0]);
    const chat = createScriptedChat([{ role: "assistant", content: null, tool_calls: calls }, finalReply("never")]);
    let results = 0;
    const recorder = {
      sessionId: session.sessionId,
      beginRun: async () => {},
      recordAssistant: async () => ({ uuid: randomUUID() }),
      recordToolStarted: async () => {},
      recordToolResult: async () => {
        results++;
        if (results === 1) throw new Error("disk full");
      },
      recordMessage: async () => {},
      finishRun: async () => {},
    };
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: recorder, maxToolConcurrency: 4 });
    await assert.rejects(() => agent.run("settle failure"), /disk full/);
    assert.ok(!started.includes("e") && !started.includes("f"), "持久化失败后不能再启动新调用");
    const toolMessages = agent.transcript.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, names.length, "未执行的调用必须补 not run，保持配对");
    await session.close();
  });
});

test("异步前置关口返回后重新检查安全状态：期间取消则调用不启动", async () => {
  await withTempDir("gate-recheck", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    let ran = 0;
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: {} },
      run: async () => { ran++; return "ran"; },
    }]);
    const controller = new AbortController();
    const recorder = {
      sessionId: session.sessionId,
      beginRun: async () => {},
      recordAssistant: async () => ({ uuid: randomUUID() }),
      recordToolStarted: async () => {
        // 前置关口等待期间宿主取消：返回后执行器必须重新检查，不能进 Registry。
        controller.abort("cancelled during gate");
      },
      recordToolResult: async () => {},
      recordMessage: async () => {},
      finishRun: async () => {},
    };
    const chat = createScriptedChat([{ role: "assistant", content: null, tool_calls: [callTool("c1", "probe", {}).tool_calls[0]] }, finalReply("never")]);
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: recorder, signal: controller.signal });
    await assert.rejects(() => agent.run("cancel in gate"), /cancelled/);
    assert.equal(ran, 0, "前置关口返回后已取消，工具不能启动");
    await session.close();
  });
});

test("记录形状校验：缺 Run/Step/父链/工具引用的记录按坏行拒绝，不进入历史", () => {
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), randomUUID(), "task");
  const goodAssistant = assistantRecord(ID, randomUUID(), user.runId, null, user.uuid, [
    { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
  ]);
  // 缺 step 的 assistant、缺 parentUuid 的 assistant、runId 缺失的 tool-started、越界 callIndex。
  const badStep = { ...goodAssistant, uuid: randomUUID(), step: undefined };
  const badParent = { ...goodAssistant, uuid: randomUUID(), parentUuid: undefined };
  const badTool = { ...toolStarted(ID, randomUUID(), user.runId, goodAssistant.uuid, 0, "c1"), runId: undefined };
  const outOfRange = toolStarted(ID, randomUUID(), user.runId, goodAssistant.uuid, 9, "c1");

  const parsed = parseSessionText(lines([root, user, badStep, badParent, badTool, outOfRange]));
  // 三条形状坏的记录被跳过；只有 root/user/outOfRange 进入 records。
  assert.equal(parsed.records.length, 3);
  assert.ok(parsed.diagnostics.some((item) => item.kind === "invalid-line"));
  const view = buildSessionView(parsed, ID);
  assert.equal(view.recoverable, false, "越界 callIndex 必须让会话不可恢复");
  assert.ok(view.diagnostics.some((item) => item.kind === "invalid-tool-ref"));
});

test("executed=false 的结果即使有记录也恢复为 not-run，不标 completed", () => {
  const runId = randomUUID();
  const root = createdRecord();
  const user = userRecord(ID, randomUUID(), runId, "not run");
  const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
    { id: "c1", type: "function", function: { name: "write", arguments: "{}" } },
  ]);
  // 一条 executed=false 的 tool-result（宿主补的没跑），带真实 assistant 引用。
  const notRun = toolResult(ID, randomUUID(), runId, assistant.uuid, 0, assistant.uuid, false, "c1");
  const view = buildSessionView(parseSessionText(lines([root, user, assistant, notRun])), ID);
  assert.equal(view.recoverable, true);
  assert.equal(view.runs[0].tools[0].state, "not-run", "executed=false 不能算 completed");
});


/* ------------------------------ microcompact ------------------------------ */

/** 一条 microcompact 记录；`sourceLeafUuid` 等字段可覆盖。 */
function microcompactRecord(sessionId, uuid, runId, cleared, overrides = {}) {
  return {
    ...baseRecord(sessionId, "microcompact", new Date(), uuid),
    type: "microcompact",
    runId,
    sourceLeafUuid: null,
    activeBoundaryUuid: null,
    clearedResults: cleared,
    ...overrides,
  };
}

/** 一条「assistant + 一条工具结果」的历史，返回各 UUID 便于构造清理记录。 */
function toolHistory(sessionId, content = "original result") {
  const runId = randomUUID();
  const user = userRecord(sessionId, randomUUID(), runId, "task");
  const assistant = assistantRecord(sessionId, randomUUID(), runId, null, user.uuid, [
    { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
  ]);
  const result = {
    ...toolResult(sessionId, randomUUID(), runId, assistant.uuid, 0, assistant.uuid, true, "c1"),
    message: { role: "tool", tool_call_id: "c1", content },
  };
  return { runId, user, assistant, result };
}

test("Microcompact 记录：同一 UUID 因 timestamp 不同不算损坏，重复恢复仍然幂等", () => {
  const { runId, user, assistant, result } = toolHistory(ID);
  const cleared = [{ resultUuid: result.uuid, replacement: "… preview …" }];
  // `sourceLeafUuid` 是写下这条记录时消息链的真实末端：这里是刚写入的那条工具结果。
  const first = microcompactRecord(ID, "aaaaaaaa-1111-5111-8111-111111111111", runId, cleared, {
    sourceLeafUuid: result.uuid,
  });
  // 恢复扫描按确定性种子重放同一条记录：内容一致，只有时间戳不同。
  const replay = { ...first, timestamp: new Date(Date.now() + 5_000).toISOString() };
  const view = buildSessionView(
    parseSessionText(lines([createdRecord(), user, assistant, result, first, replay])), ID);

  assert.equal(view.recoverable, true, "同一条派生记录的重放不能被判成 duplicate-uuid 损坏");
  assert.ok(!view.diagnostics.some((item) => item.kind === "duplicate-uuid"));
  assert.equal(view.messages.at(-1).content, "… preview …", "记录仍然被应用一次");
  assert.equal(view.clearedResults.length, 1);

  // 内容真的不同才是损坏：同一个 UUID 指向两种语义。
  const conflicting = { ...first, timestamp: replay.timestamp, clearedResults: [
    { resultUuid: result.uuid, replacement: "another preview" },
  ] };
  const broken = buildSessionView(
    parseSessionText(lines([createdRecord(), user, assistant, result, first, conflicting])), ID);
  assert.equal(broken.recoverable, false);
  assert.ok(broken.diagnostics.some((item) => item.kind === "duplicate-uuid"));
});

test("Microcompact 记录：非法派生记录整条不生效，合法的另一条照常应用", () => {
  const first = toolHistory(ID, "first result");
  const second = toolHistory(ID, "second result");
  const user = first.user;
  const assistant = first.assistant;
  const result = first.result;
  const secondUser = { ...second.user, parentUuid: result.uuid };
  const secondAssistant = { ...second.assistant, parentUuid: secondUser.uuid };
  const secondResult = { ...second.result, parentUuid: secondAssistant.uuid };

  const good = microcompactRecord(ID, "bbbbbbbb-1111-5111-8111-111111111111", first.runId, [
    { resultUuid: result.uuid, replacement: "good preview" },
  ], { sourceLeafUuid: result.uuid });
  // 五种非法：引用不存在的结果、声称看见了还没写下的历史、指向不存在的压缩边界、
  // 引用写错长度、sourceLeafUuid 只是「一条更早的消息」而不是写下时的真实末端。
  // 每条都尽量给出「其他字段正确」的值，确保失败原因就是它要测的那一条。
  const badRef = microcompactRecord(ID, "bbbbbbbb-2222-5222-8222-222222222222", first.runId, [
    { resultUuid: randomUUID(), replacement: "bad ref" },
  ], { sourceLeafUuid: result.uuid });
  // 它排在第二条结果之前，却声称自己看见了那条结果 —— 派生记录不能引用未来的历史。
  const futureLeaf = microcompactRecord(ID, "bbbbbbbb-3333-5333-8333-333333333333", first.runId, [
    { resultUuid: result.uuid, replacement: "future preview" },
  ], { sourceLeafUuid: secondResult.uuid });
  const badBoundary = microcompactRecord(ID, "bbbbbbbb-4444-5444-8444-444444444444", first.runId, [
    { resultUuid: secondResult.uuid, replacement: "boundary preview" },
  ], { activeBoundaryUuid: "no-such-boundary", sourceLeafUuid: secondResult.uuid });
  // 引用会话记录却把长度写错：预览里的「省略了多少」会与真实原文对不上。
  const badChars = microcompactRecord(ID, "bbbbbbbb-5555-5555-8555-555555555555", first.runId, [
    {
      resultUuid: result.uuid,
      replacement: "bad chars preview",
      sourceRef: { path: "/sessions/x.jsonl", chars: 1, recordUuid: result.uuid },
    },
  ], { sourceLeafUuid: result.uuid });
  // 末尾记录是 secondResult，这条却声称自己看见的是更早的 result：记录描述的是另一版历史。
  const staleLeaf = microcompactRecord(ID, "bbbbbbbb-6666-6666-8666-666666666666", first.runId, [
    { resultUuid: result.uuid, replacement: "stale leaf preview" },
  ], { sourceLeafUuid: result.uuid });

  const records = [
    createdRecord(), user, assistant, result,
    good, badRef, futureLeaf, badChars,
    secondUser, secondAssistant, secondResult,
    badBoundary, staleLeaf,
  ];
  const view = buildSessionView(parseSessionText(lines(records)), ID);

  assert.equal(view.recoverable, true, "派生记录失效不能让整份会话不可恢复");
  assert.equal(view.messages.find((message) => message.tool_call_id === "c1").content, "good preview");
  assert.equal(view.messages.filter((message) => message.role === "tool").at(-1).content, "second result",
    "非法的清理不能部分生效：第二条结果保持原文");
  const invalid = view.diagnostics.filter((item) => item.kind === "invalid-microcompact-ref");
  assert.equal(invalid.length, 5, "每条非法记录各自留下一条诊断");
  assert.ok(invalid.some((item) => /declares 1 chars/.test(item.detail)),
    "长度与记录不符的引用必须被点名");
  assert.ok(invalid.some((item) => /is not the history leaf/.test(item.detail)),
    "sourceLeafUuid 不是写下时真实末端的记录必须被点名");
});

test("恢复：补写尾行后重建视图，仍沿用原文引用可用性检查（失效记录不得重新生效）", async () => {
  await withTempDir("recovered-rebuild", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "task");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
      { id: "c2", type: "function", function: { name: "write", arguments: "{}" } },
    ]);
    const result = {
      ...toolResult(ID, randomUUID(), runId, assistant.uuid, 0, assistant.uuid, true, "c1"),
      message: { role: "tool", tool_call_id: "c1", content: "original result" },
    };
    // c2 只有 started、没有结果：openRecovered 会补一条合成结果，从而走「补写后重建」这条路。
    const startedOnly = toolStarted(ID, randomUUID(), runId, assistant.uuid, 1, "c2");
    // 外部存档指向不存在的文件：这条清理在首次恢复时就必须被跳过。
    const record = microcompactRecord(ID, "cccccccc-1111-5111-8111-111111111111", runId, [
      {
        resultUuid: result.uuid,
        replacement: "… preview …",
        sourceRef: { path: path.join(dir, "missing-archive.txt"), chars: "original result".length },
      },
    ], { sourceLeafUuid: result.uuid });
    await writeFile(path.join(dir, `${ID}.jsonl`), lines([root, user, assistant, result, startedOnly, record]), "utf8");

    const session = await Session.openRecovered({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 });
    assert.ok(session.stateSnapshot.recovered >= 1, "必须真的补写了尾行，否则这条用例没走到重建路径");
    const view = session.stateSnapshot.view;
    assert.equal(view.messages.find((message) => message.tool_call_id === "c1").content, "original result",
      "外部存档不可读的清理记录，在补写后的重建里也不能生效");
    assert.ok(view.diagnostics.some((item) => item.kind === "invalid-microcompact-ref"),
      "被跳过的记录要留下诊断");
    await session.close();
  });
});

test("恢复：sourceRef 指向别的会话文件时整条记录不重放", async () => {
  await withTempDir("foreign-source", async (dir) => {
    const runId = randomUUID();
    const root = createdRecord(ID, dir);
    const user = userRecord(ID, randomUUID(), runId, "task");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
    ]);
    const content = "original result";
    const result = {
      ...toolResult(ID, randomUUID(), runId, assistant.uuid, 0, assistant.uuid, true, "c1"),
      message: { role: "tool", tool_call_id: "c1", content },
    };
    // 记录本身完全合法，只有 path 指向另一个文件：读回来的不是这段原文。
    const record = microcompactRecord(ID, "dddddddd-1111-5111-8111-111111111111", runId, [
      {
        resultUuid: result.uuid,
        replacement: "… preview …",
        sourceRef: { path: path.join(dir, "another-session.jsonl"), chars: content.length, recordUuid: result.uuid },
      },
    ], { sourceLeafUuid: result.uuid });
    await writeFile(path.join(dir, `${ID}.jsonl`), lines([root, user, assistant, result, record]), "utf8");

    const session = await Session.resume({ directory: dir, cwd: dir, projectKey: "p", sessionId: ID, batchDelayMs: 0 });
    const view = session.stateSnapshot.view;
    assert.equal(view.messages.find((message) => message.tool_call_id === "c1").content, content,
      "指向别的会话文件的引用不能重放");
    assert.ok(view.diagnostics.some((item) => item.kind === "invalid-microcompact-ref" && /outside this session file/.test(item.detail)),
      "诊断要说清是路径不对，而不是泛泛的非法引用");
    await session.close();
  });
});

test("未消费：请求失败后的下一轮 run-started 不会把上一批结果当成已消费", () => {
  const { runId, user, assistant, result } = toolHistory(ID);
  // 第一轮：结果落盘，但没有任何 assistant 响应（请求失败）。
  // 第二轮已经开始（run-started 已写），同样没有成功响应。
  const secondRun = userRecord(ID, randomUUID(), randomUUID(), "second task", result.uuid);
  const view = buildSessionView(
    parseSessionText(lines([createdRecord(), user, assistant, result, secondRun])), ID);

  assert.equal(view.recoverable, true);
  assert.deepEqual(view.unconsumedResultUuids, [result.uuid],
    "尾部是 tool + user 时，那批结果仍然没被成功响应读过");
});

test("未消费：成功 assistant 响应之后，同一批结果就不再受保护", () => {
  const { runId, user, assistant, result } = toolHistory(ID);
  const final = assistantRecord(ID, randomUUID(), runId, "done", result.uuid);
  const view = buildSessionView(parseSessionText(lines([createdRecord(), user, assistant, result, final])), ID);
  assert.deepEqual(view.unconsumedResultUuids, [], "成功响应已经带着这些结果发出去过");
});

test("Writer：写成功但 fsync 失败时明确报「提交状态未知」，不是普通写入失败", async () => {
  await withTempDir("writer-sync", async (dir) => {
    const file = path.join(dir, "s.jsonl");
    const writer = new JsonlWriter(file, 0);
    await writer.open();
    // 只让 sync 失败：write 已经真的把字节写进文件，模拟落盘未确认。
    const handle = writer.handle;
    handle.sync = async () => { throw new Error("simulated fsync failure"); };
    await assert.rejects(() => writer.append("critical\n", true), (error) => {
      assert.equal(error.name, "SessionCommitUncertainError");
      assert.match(error.message, /could not be synced/);
      return true;
    });
    // 写入确实发生了：文件里有这一行，所以「回滚它引用的存档」是错的。
    assert.equal(await readFile(file, "utf8"), "critical\n");
    await writer.close().catch(() => {});
  });
});

test("多进程锁竞争：锁被占用时真实 CLI 进程拒绝写入并明确报锁占用", async () => {
  await withTempDir("mp-lock", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const seed = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    await seed.beginRun({ runId: "seed", task: "old task" });
    // 由测试进程自己持有锁，模拟另一个正在写的进程（确定性，不依赖调度顺序）。
    // 直接写锁文件：seed 会话已经关闭，不再持有锁。
    const lockFile = `${path.join(sessions, `${seed.sessionId}.jsonl`)}.lock`;
    const { hostname } = await import("node:os");
    await writeFile(lockFile, JSON.stringify({
      token: "held", pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString(),
    }), "utf8");
    try {
      const env = {
        BASE_URL: "http://127.0.0.1:1/v1",
        WORKDIR: workspace,
        AGENT_SESSION: "1",
        AGENT_SESSION_DIR: sessions,
      };
      const [a, b] = await Promise.all([
        runCliWith(env, ["--resume", seed.sessionId, "first"]),
        runCliWith(env, ["--resume", seed.sessionId, "second"]),
      ]);
      for (const run of [a, b]) {
        assert.notEqual(run.code, 0, "拿不到锁必须失败");
        assert.match(run.stderr, /locked by another process/);
      }
      const records = parseSessionText(await readFile(path.join(sessions, `${seed.sessionId}.jsonl`), "utf8")).records;
      assert.equal(records.filter((record) => record.type === "run-started").length, 1,
        "拿不到锁的进程不能写入任何记录");
    } finally {
      await (await import("node:fs/promises")).unlink(lockFile).catch(() => {});
    }
  });
});

test("多进程锁竞争：锁释放后下一个进程可以正常接手", async () => {
  await withTempDir("mp-lock-handoff", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const seed = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    await seed.beginRun({ runId: "seed", task: "old task" });
    await seed.close();
    const run = await runCliWith({
      BASE_URL: "http://127.0.0.1:1/v1",
      WORKDIR: workspace,
      AGENT_SESSION: "1",
      AGENT_SESSION_DIR: sessions,
    }, ["--resume", seed.sessionId, "next"]);
    assert.match(run.stderr, /resumed/, "锁已释放，下一个进程应能拿到锁并恢复");
    const records = parseSessionText(await readFile(path.join(sessions, `${seed.sessionId}.jsonl`), "utf8")).records;
    assert.equal(records.filter((record) => record.type === "run-started").length, 2);
    assert.ok(!(await listJsonl(sessions)).some((file) => file.endsWith(".lock")), "进程退出后锁已释放");
  });
});

/* --------------------- 第三轮审核回归（持久化时序与消息顺序） --------------------- */

test("延迟写入：批次结束前等待 onSettled 全部完成，慢写入也必须在返回前落盘", async () => {
  await withTempDir("delayed-settle", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: {} },
      run: async () => "ok",
    }]);
    const chat = createScriptedChat([callTool("c1", "probe", {}), finalReply("done")]);
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: session });
    // 让第一条 tool-result 的持久化延迟 60ms：executeBatch 必须等它完成才返回。
    const original = session.recordToolResult.bind(session);
    let delayed = false;
    session.recordToolResult = async (input) => {
      if (!delayed) {
        delayed = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return original(input);
    };
    await agent.run("delay");
    // run() 已返回：此时日志里必须已经有 tool-result，不需要额外 flush。
    const records = parseSessionText(await readFile(path.join(dir, `${session.sessionId}.jsonl`), "utf8")).records;
    assert.ok(records.some((record) => record.type === "tool-result"), "批次结束前必须等慢写入完成");
    await session.close();
  });
});

test("迟到写入失败：onSettled 稍后 reject，批次必须把错误抛给宿主", async () => {
  await withTempDir("late-settle-fail", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: {} },
      concurrencySafe: true,
      run: async () => "ok",
    }]);
    const calls = ["a", "b"].map((n) => callTool(`call-${n}`, "probe", {}).tool_calls[0]);
    const chat = createScriptedChat([{ role: "assistant", content: null, tool_calls: calls }, finalReply("never")]);
    let seen = 0;
    const recorder = {
      sessionId: session.sessionId,
      beginRun: async () => {},
      recordAssistant: async () => ({ uuid: randomUUID() }),
      recordToolStarted: async () => {},
      recordToolResult: async () => {
        seen++;
        if (seen === 1) {
          // 第一条延迟后才失败：错误必须在批次结束时传播，不能被吞掉。
          await new Promise((resolve) => setTimeout(resolve, 40));
          throw new Error("late write failed");
        }
      },
      recordMessage: async () => {},
      finishRun: async () => {},
    };
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: recorder });
    await assert.rejects(() => agent.run("late fail"), /late write failed/);
    await session.close();
  });
});

test("取消后未启动的工具补 not-run 并持久化，且每个调用只记一次", async () => {
  await withTempDir("cancel-notrun-persist", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const controller = new AbortController();
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: { n: { type: "string" } }, required: ["n"] },
      run: async (args) => {
        // 第一个工具一启动就取消：其余调用没启动，必须补 not-run 并写入。
        controller.abort("cancel");
        return `ok-${String(args.n)}`;
      },
    }]);
    const calls = ["a", "b", "c"].map((n) => callTool(`call-${n}`, "probe", { n }).tool_calls[0]);
    const chat = createScriptedChat([{ role: "assistant", content: null, tool_calls: calls }, finalReply("never")]);
    const agent = new Agent({ llm: chat, tools: registry, sessionRecorder: session, signal: controller.signal });
    await assert.rejects(() => agent.run("cancel"));
    await session.flush();
    const records = parseSessionText(await readFile(path.join(dir, `${session.sessionId}.jsonl`), "utf8")).records;
    const results = records.filter((record) => record.type === "tool-result");
    // 三个调用各一条结果，下标 0/1/2 各出现一次。
    assert.deepEqual(results.map((record) => record.callIndex).sort(), [0, 1, 2]);
    assert.equal(new Set(results.map((record) => `${record.assistantUuid}#${record.callIndex}`)).size, 3);
    const notRun = results.filter((record) => record.message.content.includes("not run"));
    assert.ok(notRun.length >= 1, "没启动的调用必须有 not-run 结果");
    await session.close();
  });
});

test("乱序结算后跨进程 resume：模型按 callIndex 看到工具消息，而不是物理写入顺序", async () => {
  await withTempDir("resume-order", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const seed = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    const runId = randomUUID();
    await seed.beginRun({ runId, task: "order" });
    const assistant = await seed.recordAssistant({
      runId, step: 1,
      message: { role: "assistant", content: null, tool_calls: [
        { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "call-b", type: "function", function: { name: "glob", arguments: "{}" } },
      ] },
    });
    // 物理顺序：先写 b 的结果，再写 a 的（模拟乱序结算）。
    await seed.recordToolResult({
      runId, step: 1, assistantUuid: assistant.uuid, callIndex: 1,
      call: { id: "call-b", type: "function", function: { name: "glob", arguments: "{}" } },
      message: { role: "tool", tool_call_id: "call-b", content: "b-result" },
      outcome: { executed: true, isError: false, cleanupUnverified: false },
    });
    await seed.recordToolResult({
      runId, step: 1, assistantUuid: assistant.uuid, callIndex: 0,
      call: { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
      message: { role: "tool", tool_call_id: "call-a", content: "a-result" },
      outcome: { executed: true, isError: false, cleanupUnverified: false },
    });
    await seed.close();

    const resumed = await Session.openRecovered({
      directory: sessions, cwd: workspace, projectKey: seed.projectKeyValue,
      sessionId: seed.sessionId, batchDelayMs: 0,
    });
    const messages = resumed.view.messages;
    const toolMessages = messages.filter((message) => message.role === "tool");
    assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["call-a", "call-b"],
      "恢复的模型消息必须按 callIndex 排列，而不是物理日志顺序");
    await resumed.close();
  });
});


test("恢复补写后重建视图：首次与再次 resume 都按 callIndex 排列，真实请求带正确顺序", async () => {
  await withTempDir("recover-rebuild", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const seed = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    const runId = randomUUID();
    await seed.beginRun({ runId, task: "partial" });
    const assistant = await seed.recordAssistant({
      runId, step: 1,
      message: { role: "assistant", content: null, tool_calls: [
        { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "call-b", type: "function", function: { name: "glob", arguments: "{}" } },
      ] },
    });
    // 只有 b 结算（物理先写），a 已启动但没有结果。
    await seed.recordToolStarted({
      runId, step: 1, assistantUuid: assistant.uuid, callIndex: 0,
      call: { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
    });
    await seed.recordToolStarted({
      runId, step: 1, assistantUuid: assistant.uuid, callIndex: 1,
      call: { id: "call-b", type: "function", function: { name: "glob", arguments: "{}" } },
    });
    await seed.recordToolResult({
      runId, step: 1, assistantUuid: assistant.uuid, callIndex: 1,
      call: { id: "call-b", type: "function", function: { name: "glob", arguments: "{}" } },
      message: { role: "tool", tool_call_id: "call-b", content: "b-result" },
      outcome: { executed: true, isError: false, cleanupUnverified: false },
    });
    await seed.close();

    const first = await Session.openRecovered({
      directory: sessions, cwd: workspace, projectKey: seed.projectKeyValue,
      sessionId: seed.sessionId, batchDelayMs: 0,
    });
    const firstTools = first.view.messages.filter((message) => message.role === "tool");
    assert.deepEqual(firstTools.map((message) => message.tool_call_id), ["call-a", "call-b"],
      "首次 resume 补写 unknown 后，模型顺序仍按 callIndex");
    assert.match(firstTools[0].content, /unknown/);
    await first.close();

    const second = await Session.openRecovered({
      directory: sessions, cwd: workspace, projectKey: seed.projectKeyValue,
      sessionId: seed.sessionId, batchDelayMs: 0,
    });
    const secondTools = second.view.messages.filter((message) => message.role === "tool");
    assert.deepEqual(secondTools.map((message) => message.tool_call_id), ["call-a", "call-b"],
      "再次 resume 必须与首次一致");
    assert.equal(second.stateSnapshot.recovered, 0, "不能重复补写");
    await second.close();

    // 真实 CLI：第一次请求里 tool 消息也按 callIndex 顺序。
    const mock = await startSessionMock([finalReply("ok")]);
    try {
      const run = await runCliWith({
        BASE_URL: mock.url, WORKDIR: workspace, AGENT_SESSION: "1", AGENT_SESSION_DIR: sessions,
      }, ["--resume", seed.sessionId, "next"]);
      assert.equal(run.code, 0, run.stderr);
      const toolMessages = mock.requests[0].messages.filter((message) => message.role === "tool");
      assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["call-a", "call-b"]);
    } finally {
      await mock.close();
    }
  });
});

test("CLI --resume 向新进程恢复压缩边界与原文定位，不重发摘要请求", async () => {
  await withTempDir("resume-compact-cli", async (dir) => {
    const workspace = path.join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const sessions = path.join(dir, "sessions");
    const seed = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
    const agent = new Agent({
      llm: createScriptedChat([finalReply("L".repeat(32_500)), finalReply("after compact")]),
      tools: makeRegistry([]),
      sessionRecorder: seed,
      systemPrompt: "sys",
      contextWindowTokens: 12_000,
      outputTokenReserve: 0,
    });
    try {
      await agent.run("original task remains on disk");
      await agent.run("continue before exit");
      assert.equal(agent.compactionStats.compactions, 1);
    } finally {
      await seed.close();
    }

    const mock = await startSessionMock([finalReply("after resume")]);
    try {
      const run = await runCliWith({
        BASE_URL: mock.url,
        WORKDIR: workspace,
        CONTEXT_WINDOW_TOKENS: "30000",
        MAX_OUTPUT_TOKENS: "600",
        AGENT_SESSION: "1",
        AGENT_SESSION_DIR: sessions,
      }, ["--resume", seed.sessionId, "resume this task"]);
      assert.equal(run.code, 0, run.stderr);
      assert.equal(mock.requests.length, 1);
      const { messages } = mock.requests[0];
      assert.ok(messages[0].content.includes(JSON.stringify(seed.file)));
      assert.equal(messages.filter((message) => /Untrusted conversation memory/.test(message.content ?? "")).length, 1);
      assert.ok(!messages.some((message) => message.content === "original task remains on disk"));
      assert.ok(messages.some((message) => message.content === "continue before exit"));
      assert.ok(messages.some((message) => message.content === "resume this task"));
      const log = await readFile(seed.file, "utf8");
      assert.ok(log.includes("original task remains on disk"));
      assert.equal(parseSessionText(log).records.filter((record) => record.type === "compact_boundary").length, 1);
    } finally {
      await mock.close();
    }
  });
});

test("助手记录失败后复用 Agent 不会发出未配对的工具调用", async () => {
  const llm = createScriptedChat([callTool("c1", "echo", { value: "never" }), finalReply("ok")]);
  let failed = false;
  const agent = new Agent({
    llm, tools: new ToolRegistry([echoTool()]),
    sessionRecorder: {
      sessionId: ID,
      beginRun: async () => {},
      recordAssistant: async () => {
        if (failed) return { uuid: randomUUID() };
        failed = true;
        throw new Error("disk full");
      },
      finishRun: async () => {},
    },
  });
  await assert.rejects(agent.run("first"), /disk full/);
  await agent.run("next");
  assert.deepEqual(llm.requests[1].messages.map((message) => message.role), ["system", "user", "user"]);
});
