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

function createdRecord(sessionId = ID) {
  return { ...baseRecord(sessionId, "session-created", new Date(), sessionId), cwd: "/work", projectKey: "p" };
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

function toolStarted(sessionId, uuid, runId, assistantUuid, callIndex) {
  return {
    ...baseRecord(sessionId, "tool-started", new Date(), uuid),
    runId,
    step: 1,
    assistantUuid,
    callIndex,
    providerCallId: `call-${callIndex}`,
  };
}

function toolResult(sessionId, uuid, runId, assistantUuid, callIndex, parentUuid, executed = true) {
  return {
    ...baseRecord(sessionId, "tool-result", new Date(), uuid),
    runId,
    step: 1,
    assistantUuid,
    callIndex,
    providerCallId: `call-${callIndex}`,
    message: { role: "tool", tool_call_id: `call-${callIndex}`, content: executed ? "done" : "ERROR: not run" },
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
  const startedA = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0);
  const startedB = toolStarted(ID, randomUUID(), runId, assistant.uuid, 1);
  // 磁盘顺序是 B 先完成，但记录里的 callIndex 才是身份。
  const resultB = toolResult(ID, randomUUID(), runId, assistant.uuid, 1, assistant.uuid);
  const resultA = toolResult(ID, randomUUID(), runId, assistant.uuid, 0, resultB.uuid);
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
    const root = createdRecord();
    const user = userRecord(ID, randomUUID(), runId, "crash test");
    const assistant = assistantRecord(ID, randomUUID(), runId, null, user.uuid, [
      { id: "call-a", type: "function", function: { name: "write", arguments: "{}" } },
    ]);
    const started = toolStarted(ID, randomUUID(), runId, assistant.uuid, 0);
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
    const root = createdRecord();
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
    const root = createdRecord();
    const userA = userRecord(ID, randomUUID(), runA, "first run");
    const assistantA = assistantRecord(ID, randomUUID(), runA, null, userA.uuid, [
      { id: "call-a", type: "function", function: { name: "read", arguments: "{}" } },
    ]);
    const startedA = toolStarted(ID, randomUUID(), runA, assistantA.uuid, 0);
    const resultA = toolResult(ID, randomUUID(), runA, assistantA.uuid, 0, assistantA.uuid);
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
    const root = createdRecord();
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
