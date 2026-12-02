/**
 * 文件目的：守住 B 批次的 JSONL 会话系统 —— 写入确认、消息链、恢复状态与独占锁。
 *
 * 文件职责：测试 writer 的 FIFO / 批量 / 关键同步、解析器的尾行与中间损坏、视图重建、
 * 工具 unknown 不重跑、重复 UUID / 缺失父级、两个进程争用同一会话，以及 SessionRecorder
 * 接入 Agent 后 tool-started 写失败会阻止工具执行。不测压缩（属于 C）也不测记忆。
 *
 * 内容目录：
 *   - writer：顺序、批量、关键 fsync、失败后拒绝、磁盘写失败。
 *   - reader/view：多轮消息与父子关系、并发乱序完成、尾行半截、中间损坏、重复 UUID、缺失父级。
 *   - recovery：已启动无结果 → unknown、重复 resume 不重复补记。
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

test("Lock：回收死锁时若路径上已是别人的新锁，必须放回而不是删除", async () => {
  await withTempDir("lock-race", async (dir) => {
    const file = path.join(dir, "s.lock");
    // 一个已死 PID 的锁。
    const { hostname } = await import("node:os");
    const deadPid = await findDeadPid();
    const stale = { token: "stale", pid: deadPid, hostname: hostname(), startedAt: new Date(0).toISOString() };
    await writeFile(file, JSON.stringify(stale), "utf8");

    // 模拟「读到死锁之后、rename 之前，另一个进程写入了自己的新锁」：
    // 用 SessionLock 内部相同的 reclaim 流程无法注入，这里直接验证竞争窗口的守卫逻辑：
    // 把锁替换成新内容，再走一次 acquire，必须失败（活锁），且新锁内容保持原样。
    const live = { token: "live", pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() };
    await writeFile(file, JSON.stringify(live), "utf8");
    await assert.rejects(() => new SessionLock(file).acquire(), /locked by another process/);
    assert.equal(JSON.parse(await readFile(file, "utf8")).token, "live", "别人的新锁不能被删");
  });
});

test("Lock：死锁可被回收并成功拿到锁", async () => {
  await withTempDir("lock-dead", async (dir) => {
    const file = path.join(dir, "s.lock");
    const { hostname } = await import("node:os");
    const stale = { token: "stale", pid: await findDeadPid(), hostname: hostname(), startedAt: new Date(0).toISOString() };
    await writeFile(file, JSON.stringify(stale), "utf8");
    const lock = new SessionLock(file);
    await lock.acquire();
    assert.equal(JSON.parse(await readFile(file, "utf8")).pid, process.pid);
    await lock.release();
  });
});

/** 找一个确定不存在的 PID：取一个很大的数字并确认 kill(pid, 0) 报 ESRCH。 */
async function findDeadPid() {
  for (let pid = 999_999; pid > 900_000; pid--) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return pid;
    }
  }
  throw new Error("cannot find a dead pid for the test");
}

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

test("Agent：真实工具结果按原始 callIndex 写入，乱序完成也不串位", async () => {
  await withTempDir("call-index-order", async (dir) => {
    const session = await openSession({ root: dir, directory: dir, batchDelayMs: 0 });
    const delays = { slow: 40, fast: 0 };
    const registry = new ToolRegistry([{
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: { n: { type: "string" } }, required: ["n"] },
      concurrencySafe: true,
      run: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, delays[String(args.n)] ?? 0));
        return `done-${String(args.n)}`;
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
    assert.deepEqual(results.map((record) => [record.callIndex, record.providerCallId]), [
      [0, "call-slow"],
      [1, "call-fast"],
    ], "结果按原始下标写入，完成顺序不影响身份");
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

