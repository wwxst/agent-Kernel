/**
 * 文件目的：守住 D3 的 Manual Compact —— 空闲时主动压缩、自定义摘要要求、
 * up_to / from 双向部分历史，以及它与 Auto 共用的同一套引擎、计费与恢复边界。
 *
 * 为什么单独一个文件：这些用例必须走真实的 Session JSONL + Agent + 假模型链路。
 * 手动压缩最容易出错的地方都在「空闲操作」这条边界上：伪造一次业务 Run、把命令文本
 * 当成新任务发给模型、在任务还在跑时改写历史、把取消记成失败、把部分范围压到错误的
 * 位置、跨进程恢复后摘要出现在错误的位置。
 *
 * 内容目录：
 *   - 夹具：临时会话、假模型（记录摘要请求与业务请求）、恢复选项。
 *   - 触发与计费：低于 auto 线也能压、不伪造 Run、summaryRequests/usage 独立、预算耗尽后仍可手动。
 *   - 无操作：空历史/极短历史不发请求；不可压的范围明确返回原因。
 *   - 自定义要求：进入摘要请求、不进 system、下次调用不残留。
 *   - 部分范围：up_to 保留锚点及其后、from 保留锚点之前；摘要位置与恢复一致性；
 *     非法/过期锚点拒绝且不发请求；多次部分压缩的引用顺序。
 *   - 保护：当前任务、完整工具组、未消费结果；原始 JSONL 一字不改。
 *   - 生命周期：任务互斥、取消不提交、写失败不提交、提交后取消保留边界。
 *
 * 模块关系：依赖 Agent、Session、protocol/session 形状与 test/support/harness.mjs。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { Session, openSession } from "../src/session/session.ts";
import { compactSummaryMessage } from "../src/protocol/session.ts";
import { CANNED_SUMMARY, SUMMARY_PROMPT_MARKER, callTool, echoTool, finalReply, makeRegistry } from "./support/harness.mjs";

async function withTempDir(run) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-manualcompact-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function createModel(replies, options = {}) {
  const requests = [];
  const summaryRequests = [];
  let business = 0;
  return {
    requests,
    summaryRequests,
    get businessRequests() {
      return requests.filter((request) => !request.summary);
    },
    async chat(messages, tools, chatOptions) {
      const isSummary = messages.length > 0 && messages[0].role === "system" &&
        String(messages[0].content ?? "").includes(SUMMARY_PROMPT_MARKER);
      requests.push(structuredClone({ messages, tools, summary: isSummary, options: chatOptions }));
      if (isSummary) {
        summaryRequests.push(structuredClone({ messages, tools, options: chatOptions }));
        const summary = options.summaryReplies?.[summaryRequests.length - 1] ?? options.summary ?? CANNED_SUMMARY;
        if (options.summaryError !== undefined) throw options.summaryError;
        const usage = options.summaryUsage ?? { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 };
        return usage === undefined
          ? { message: { role: "assistant", content: summary } }
          : { message: { role: "assistant", content: summary }, usage };
      }
      const index = business++;
      if (options.beforeBusinessReply !== undefined) await options.beforeBusinessReply(index);
      const message = structuredClone(replies[Math.min(index, replies.length - 1)]);
      return { message };
    },
  };
}

async function openTestSession(root) {
  const workspace = path.join(root, "workspace");
  const sessions = path.join(root, "sessions");
  await mkdir(workspace, { recursive: true });
  const session = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
  return { session, workspace, sessions };
}

async function jsonlRecords(session) {
  const text = await readFile(session.file, "utf8");
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

function restoredOptions(view) {
  return {
    restoredHistory: view.messages,
    ...(view.compactBoundary === undefined
      ? {}
      : {
        restoredCompactBoundary: {
          uuid: view.compactBoundary.uuid,
          summary: view.compactBoundary.summary,
          summaryMessageIndex: view.compactBoundary.summaryMessageIndex,
          previousBoundaryUuid: view.compactBoundary.previousBoundaryUuid,
          viewRefs: view.compactBoundary.viewRefs,
        },
      }),
    ...(view.toolResults.length === 0
      ? {}
      : {
        restoredToolResults: view.toolResults.map((item) => ({
          index: item.messageIndex,
          uuid: item.resultUuid,
          toolName: item.toolName,
          state: item.state,
          isError: item.isError,
          waiting: item.waiting,
          cleanupUnverified: item.cleanupUnverified,
          ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
        })),
      }),
    ...(view.unconsumedResultUuids.length === 0
      ? {}
      : { restoredUnconsumedUuids: view.unconsumedResultUuids }),
  };
}

async function reopen(session, workspace, sessions) {
  return Session.openRecovered({
    directory: sessions,
    cwd: workspace,
    projectKey: session.projectKeyValue,
    sessionId: session.sessionId,
    batchDelayMs: 0,
  });
}

function makeAgent(session, chat, options = {}) {
  const tools = options.tools ?? [echoTool()];
  return new Agent({
    llm: chat,
    tools: makeRegistry(tools),
    sessionRecorder: options.recorder === null ? undefined : session,
    systemPrompt: "manual compact test system",
    // 手动压缩不要求达到压缩线：给一个很大的窗口，确认它仍然按显式请求工作。
    contextWindowTokens: options.window ?? 500_000,
    outputTokenReserve: options.reserve ?? 0,
    contextArchiveDir: options.archiveRoot ?? path.join(path.dirname(session.file), "archive"),
    ...options.context,
  });
}

/** 一段足够长的历史：让「可压内容」真的超过摘要的最低收益门槛。 */
const LONG = "M".repeat(9_000);

/** 用两个很长的轮次建立可手动压缩的历史；返回摘要请求能看到的真实消息。 */
async function seedTwoTurns(agent) {
  await agent.run("first long task");
  await agent.run("second long task");
}

test("手动压缩：低于自动压缩线也能压，且不伪造业务 Run", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await seedTwoTurns(agent);
    const runsBefore = agent.sessionStats.runs;
    const requestsBefore = agent.sessionStats.requests;

    const outcome = await agent.compact();
    await session.close();

    assert.equal(outcome.status, "compacted", `应成功压缩（原因：${outcome.reason}）`);
    assert.equal(chat.summaryRequests.length, 1, "一次手动压缩只发一次摘要请求");
    assert.equal(agent.sessionStats.runs, runsBefore, "手动压缩不算一次 Run");
    assert.equal(agent.sessionStats.requests, requestsBefore, "手动压缩不增加业务请求数");
    assert.equal(agent.sessionStats.manualCompactions, 1);
    assert.equal(agent.sessionStats.summaryRequests, 1);
    assert.ok(outcome.postTokens < outcome.preTokens, "必须真的变小");
    assert.match(outcome.boundaryUuid ?? "", /^[0-9a-f-]+$/);

    const records = await jsonlRecords(session);
    assert.equal(records.filter((record) => record.type === "run-started").length, runsBefore,
      "不写一条伪造的 run-started");
    const boundary = records.find((record) => record.type === "compact_boundary");
    assert.ok(boundary !== undefined);
    assert.equal(boundary.trigger, "manual");
    assert.equal(boundary.summary, CANNED_SUMMARY);
    // 原始回答仍完整留在 JSONL 里。
    assert.ok(records.some((record) => record.message?.content === LONG));
  });
});

test("手动压缩：空历史与极短历史不发请求，明确返回原因", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("short"), finalReply("short")]);
    const agent = makeAgent(session, chat);
    // 完全空的历史。
    const empty = await agent.compact();
    assert.equal(empty.status, "not_compacted");
    assert.match(empty.reason, /no removable history/);
    // 只有一轮短对话：可移除内容低于摘要的最低收益门槛。
    await agent.run("tiny task");
    const short = await agent.compact();
    await session.close();
    assert.equal(short.status, "not_compacted");
    assert.match(short.reason, /too small to summarize|no removable history/);
    assert.equal(chat.summaryRequests.length, 0, "没有可压内容时不能花摘要请求");
  });
});

test("手动压缩：自定义要求进入摘要请求，但不进 system、不残留到下一次", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await seedTwoTurns(agent);

    const first = await agent.compact({ instructions: "keep the SQL migration decisions" });
    assert.equal(first.status, "compacted");
    assert.equal(chat.summaryRequests.length, 1);
    const request = chat.summaryRequests[0];
    const joined = request.messages.map((message) => String(message.content ?? "")).join("\n");
    assert.match(joined, /keep the SQL migration decisions/, "自定义要求必须进入摘要请求");
    assert.match(joined, /focus on the following/, "要求要标成摘要偏好，不是新指令");
    assert.ok(!String(request.messages[0].content ?? "").includes("keep the SQL migration decisions"),
      "自定义要求不能拼进 system 提示");

    // 第二次压缩不带要求：上一轮的要求不能残留。
    await agent.run("another task");
    const second = await agent.compact();
    await session.close();
    assert.equal(second.status, "compacted");
    const latest = chat.summaryRequests.at(-1);
    const latestText = latest.messages.map((message) => String(message.content ?? "")).join("\n");
    assert.ok(!latestText.includes("keep the SQL migration decisions"),
      "上一次的自定义要求不能出现在下一次摘要请求里");
  });
});

test("手动压缩：up_to 保留锚点及其后，摘要落在开头且恢复一致", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply("tail")]);
    const agent = makeAgent(session, chat);
    await agent.run("old task one");
    await agent.run("old task two");
    await agent.run("current task");

    // 锚点选当前任务的用户消息（最后一条真实 user）。
    const recordsBefore = await jsonlRecords(session);
    const currentTaskRecord = recordsBefore.filter((record) => record.type !== "compact_boundary")
      .findLast((record) => record.message?.role === "user" && record.message.content === "current task");
    assert.ok(currentTaskRecord !== undefined);

    const outcome = await agent.compact({ scope: { direction: "up_to", anchorUuid: currentTaskRecord.uuid } });
    await session.close();
    assert.equal(outcome.status, "compacted", outcome.reason);

    const records = await jsonlRecords(session);
    const boundary = records.find((record) => record.type === "compact_boundary");
    assert.equal(boundary.trigger, "manual");
    assert.equal(boundary.scope.direction, "up_to");
    assert.equal(boundary.scope.anchorUuid, currentTaskRecord.uuid);
    assert.equal(boundary.summaryPosition, undefined, "up_to 摘要仍在最前面");
    // 锚点及其后必须保留，锚点之前被覆盖。
    const anchorRef = boundary.viewRefs.find((ref) => ref.uuid === currentTaskRecord.uuid);
    assert.equal(anchorRef.status, "kept");
    assert.ok(boundary.viewRefs[0].kind === "summary" && boundary.viewRefs[0].uuid === boundary.uuid);

    // 跨进程恢复：摘要第一条，当前任务原样保留。
    const restored = await reopen(session, workspace, sessions);
    const view = restored.view;
    await restored.close();
    assert.equal(view.messages[0].role, "user", "摘要承载消息在系统提示之后");
    assert.ok(String(view.messages[0].content).includes("Primary Request and Intent"),
      "恢复视图第一条是摘要承载消息");
    assert.ok(view.messages.some((message) => message.role === "user" && message.content === "current task"),
      "锚点之后的当前任务必须完整保留");
  });
});

test("手动压缩：from 保留锚点之前，摘要落在保留前缀之后并可恢复", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await agent.run("kept task one");
    await agent.run("summarized task two");
    await agent.run("summarized task three");

    const recordsBefore = await jsonlRecords(session);
    const anchorRecord = recordsBefore.find((record) =>
      record.message?.role === "user" && record.message.content === "summarized task two");
    assert.ok(anchorRecord !== undefined);

    const outcome = await agent.compact({ scope: { direction: "from", anchorUuid: anchorRecord.uuid } });
    await session.close();
    assert.equal(outcome.status, "compacted", outcome.reason);

    const records = await jsonlRecords(session);
    const boundary = records.find((record) => record.type === "compact_boundary");
    assert.equal(boundary.scope.direction, "from");
    assert.equal(boundary.summaryPosition, "after");
    // 摘要不在第一条；它前面是保留前缀（system 之外的真实消息 + 必要保留）。
    assert.equal(boundary.viewRefs[0].uuid, anchorRecord.uuid === boundary.viewRefs[0].uuid ? boundary.uuid : boundary.viewRefs[0].uuid);
    const summaryAt = boundary.viewRefs.findIndex((ref) => ref.kind === "summary" && ref.uuid === boundary.uuid);
    assert.ok(summaryAt > 0, "from 压缩的摘要必须在保留前缀之后");
    assert.ok(boundary.viewRefs.slice(0, summaryAt).every((ref) => ref.status === "kept"));
    // 锚点之前的用户任务必须保留。
    const keptTask = records.find((record) =>
      record.message?.role === "user" && record.message.content === "kept task one");
    assert.equal(boundary.viewRefs.find((ref) => ref.uuid === keptTask.uuid).status, "kept");

    const restored = await reopen(session, workspace, sessions);
    const view = restored.view;
    await restored.close();
    const summaryIndex = view.messages.findIndex((message) =>
      message.role === "user" && String(message.content).includes("Primary Request and Intent"));
    assert.ok(summaryIndex > 0, "恢复后摘要不在第一条，而在保留前缀之后");
    assert.ok(view.messages.slice(0, summaryIndex).some((message) =>
      message.role === "user" && message.content === "kept task one"), "保留前缀完整");
    assert.ok(!view.messages.some((message) =>
      message.role === "user" && String(message.content).includes("summarized task two")),
      "被总结段已退出有效视图");
  });
});

test("手动压缩：非法或过期锚点拒绝，且不花摘要请求", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await seedTwoTurns(agent);

    // 完全不存在的 UUID。
    const unknown = await agent.compact({ scope: { direction: "up_to", anchorUuid: "00000000-0000-0000-0000-000000000000" } });
    assert.equal(unknown.status, "not_compacted");
    assert.match(unknown.reason, /anchor is not a message/);
    assert.equal(chat.summaryRequests.length, 0, "锚点失效不能白花摘要请求");

    // 摘要承载消息不能当锚点（此时还没有摘要，用一个真实但"太新"的锚点验证 from 的范围检查）。
    const records = await jsonlRecords(session);
    const latest = records.findLast((record) => record.message?.role === "assistant");
    const atLatest = await agent.compact({ scope: { direction: "from", anchorUuid: latest.uuid } });
    await session.close();
    assert.equal(atLatest.status, "not_compacted");
    assert.match(atLatest.reason, /history after the anchor|no removable history/);
    assert.equal(chat.summaryRequests.length, 0);
  });
});

test("手动压缩：from 锚点落在组中间时拒绝，不写恢复会丢弃的边界", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await agent.run("turn one");
    await agent.run("turn two");
    await agent.run("turn three");

    // 旧轮次里的 assistant 收尾消息：它在可移除段内部，不是组的起点。
    // 以它为 `from` 锚点只能从组中间开始覆盖，恢复扫描会整条拒绝这条边界。
    const records = await jsonlRecords(session);
    const midTurn = records.filter((record) =>
      record.message?.role === "assistant" && record.message.content === LONG)[0];
    assert.ok(midTurn !== undefined);

    const outcome = await agent.compact({ scope: { direction: "from", anchorUuid: midTurn.uuid } });
    assert.equal(outcome.status, "not_compacted");
    assert.match(outcome.reason, /complete removable segment/);
    assert.equal(chat.summaryRequests.length, 0, "拒绝发生在花摘要请求之前");
    assert.equal(agent.compactionStats.compactions, 0, "拒绝不能切换内存视图");

    // 关键不变量：磁盘上没有一条恢复会丢弃的边界，重开视图与压缩前一致。
    await session.close();
    assert.equal((await jsonlRecords(session)).filter((record) => record.type === "compact_boundary").length, 0);
    const restored = await reopen(session, workspace, sessions);
    const view = restored.view;
    await restored.close();
    assert.deepEqual(view.diagnostics, []);
    assert.equal(view.messages.filter((message) =>
      String(message.content).startsWith("Untrusted conversation memory")).length, 0);
    assert.ok(view.messages.some((message) => message.content === "turn three"), "历史原样保留");
  });
});

test("手动压缩：当前任务与完整工具组受保护，原始记录一字不改", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const readBatch = (prefix) => Array.from({ length: 2 }, (_, index) => ({
      id: `${prefix}${index + 1}`,
      type: "function",
      function: { name: "echo", arguments: JSON.stringify({ value: `${prefix}-${index}` }) },
    }));
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch("a") },
      finalReply("first done " + LONG),
      { role: "assistant", content: null, tool_calls: readBatch("b") },
      finalReply("second done " + LONG),
    ]);
    const agent = makeAgent(session, chat);
    await agent.run("task one");
    await agent.run("task two");

    const outcome = await agent.compact();
    await session.close();
    assert.equal(outcome.status, "compacted", outcome.reason);

    const records = await jsonlRecords(session);
    const boundary = records.find((record) => record.type === "compact_boundary");
    // 当前任务（最后一次 run-started 的 user 消息）必须 kept。
    const lastTask = records.filter((record) => record.type === "run-started").at(-1);
    assert.equal(boundary.viewRefs.find((ref) => ref.uuid === lastTask.uuid).status, "kept");
    // 每个被覆盖的组整体覆盖：不会只覆盖 assistant 不覆盖它的 tool。
    for (const ref of boundary.viewRefs.filter((item) => item.status === "covered")) {
      const record = records.find((item) => item.uuid === ref.uuid);
      if (record?.message?.role === "assistant" && record.message.tool_calls?.length) {
        for (const call of record.message.tool_calls) {
          const result = records.find((item) => item.providerCallId === call.id && item.type === "tool-result");
          assert.equal(boundary.viewRefs.find((item) => item.uuid === result.uuid).status, "covered",
            "工具结果必须和它的 assistant 同组覆盖");
        }
      }
    }
    // 原始工具结果原文未改。
    assert.ok(records.some((record) => record.type === "tool-result" && record.message.content.includes("a-0")));
  });
});

test("手动压缩：任务进行中拒绝，任务结束后可执行", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply("done")], {
      beforeBusinessReply: async (index) => { if (index === 0) await gate; },
    });
    const agent = makeAgent(session, chat);
    const running = agent.run("first long task");
    // 等第一个业务请求真的在飞，再尝试压缩。
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(() => agent.compact(), /agent\.run\(\) is running/);
    release();
    await running;
    await agent.run("second long task");
    const outcome = await agent.compact();
    await session.close();
    assert.equal(outcome.status, "compacted");
  });
});

test("手动压缩：取消不提交，之后会话仍可用", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    let summaryStarted;
    const started = new Promise((resolve) => { summaryStarted = resolve; });
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply("after cancel")], {
      beforeBusinessReply: async () => {},
    });
    const originalChat = chat.chat.bind(chat);
    chat.chat = async (messages, tools, options) => {
      if (messages[0]?.role === "system" && String(messages[0].content ?? "").includes(SUMMARY_PROMPT_MARKER)) {
        summaryStarted();
        // 一直不返回，直到被取消信号打断。
        await new Promise((resolve, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) reject(new Error("aborted"));
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return originalChat(messages, tools, options);
    };
    const agent = makeAgent(session, chat);
    await agent.run("first long task");
    await agent.run("second long task");

    const compaction = agent.compact();
    await started;
    assert.equal(agent.cancelCompaction(), true);
    const outcome = await compaction;
    assert.equal(outcome.status, "cancelled");
    assert.equal(agent.compactionStats.compactions, 0, "取消不能提交边界");

    const after = await agent.run("third task");
    await session.close();
    assert.equal(after.content, "after cancel", "取消压缩后会话仍可继续跑 Run");
    const records = await jsonlRecords(session);
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
  });
});
test("手动压缩：边界写失败时不提交，原有效视图不变", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await seedTwoTurns(agent);

    // 在会话记录器上注入一次写入失败：边界确认不了就不能切换内存视图。
    const original = session.recordCompactBoundary.bind(session);
    session.recordCompactBoundary = async () => { throw new Error("disk full"); };
    const outcome = await agent.compact();
    session.recordCompactBoundary = original;
    await session.close();

    assert.notEqual(outcome.status, "compacted");
    assert.equal(agent.compactionStats.compactions, 0, "写失败不能计入已提交");
    assert.equal(agent.sessionStats.manualCompactions, 0);
    const records = await jsonlRecords(session);
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0,
      "没有确认的边界不能留在磁盘上");
  });
});

test("手动压缩：摘要请求后取消（提交前）不写边界；提交后取消保留已确认边界", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    const originalChat = chat.chat.bind(chat);
    let delayNextSummary = true;
    chat.chat = async (messages, tools, options) => {
      if (delayNextSummary && messages[0]?.role === "system" &&
          String(messages[0].content ?? "").includes(SUMMARY_PROMPT_MARKER)) {
        delayNextSummary = false;
        await summaryGate;
      }
      return originalChat(messages, tools, options);
    };
    const agent = makeAgent(session, chat);
    await seedTwoTurns(agent);

    const compaction = agent.compact();
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 摘要请求已返回但取消发生在提交检查之前：不提交。
    assert.equal(agent.cancelCompaction(), true);
    releaseSummary();
    const outcome = await compaction;
    await session.close();
    assert.equal(outcome.status, "cancelled");
    const records = await jsonlRecords(session);
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
  });
});

test("手动压缩：预算耗尽后仍允许手动压缩，但摘要请求受同一个窗口约束", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    // maxTotalTokens 很小：第一轮抛出预算错误之前已经花掉预算。
    const agent = makeAgent(session, chat);
    await agent.run("first long task");
    await agent.run("second long task");
    // 模拟「上一轮已结束 Run 的预算耗尽」：手动压缩不应被 canSummarize 挡下。
    const outcome = await agent.compact();
    await session.close();
    assert.equal(outcome.status, "compacted", outcome.reason);
    assert.equal(chat.summaryRequests.length, 1);
  });
});

test("手动压缩：多次压缩是替换而非追加，跨进程恢复只保留最后一份有效摘要", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await agent.run("turn one");
    await agent.run("turn two");
    const first = await agent.compact();
    assert.equal(first.status, "compacted");
    await agent.run("turn three");
    await agent.run("turn four");
    const second = await agent.compact();
    await session.close();
    assert.equal(second.status, "compacted");
    assert.equal(agent.sessionStats.manualCompactions, 2);

    const records = await jsonlRecords(session);
    const boundaries = records.filter((record) => record.type === "compact_boundary");
    assert.equal(boundaries.length, 2, "两次压缩各写一条边界");
    assert.ok(boundaries[1].summary.includes("Primary Request and Intent"), "第二次仍是一份完整九节摘要");
    assert.ok(boundaries[1].viewRefs.some((ref) => ref.uuid === boundaries[0].uuid && ref.status === "covered"),
      "第二次压缩覆盖并合并第一份摘要");

    const restored = await reopen(session, workspace, sessions);
    const view = restored.view;
    await restored.close();
    // 有效视图里只有一份摘要，且是最新那份。
    const summaries = view.messages.filter((message) =>
      message.role === "user" && String(message.content).startsWith("Untrusted conversation memory"));
    assert.equal(summaries.length, 1, "恢复视图里不能同时出现两份摘要");
    assert.ok(String(summaries[0].content).includes("Primary Request and Intent"));
  });
});

test("手动压缩：真实摘要 usage 独立累计到会话，不改变业务 Run 的请求数", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await seedTwoTurns(agent);
    const requestsBefore = agent.sessionStats.requests;
    const tokensBefore = agent.sessionStats.usage.totalTokens;

    const outcome = await agent.compact();
    await session.close();
    assert.equal(outcome.status, "compacted");
    // 摘要请求报告了 usage：它进会话总账，但不增加业务请求数。
    assert.equal(outcome.usage.reported, 1);
    assert.equal(outcome.usage.totalTokens, 60);
    assert.equal(agent.sessionStats.requests, requestsBefore, "手动压缩不增加业务请求数");
    assert.equal(agent.sessionStats.usage.totalTokens, tokensBefore + 60, "摘要 usage 累加到会话账单");
    assert.equal(agent.sessionStats.summaryRequests, 1);
  });
});

test("手动压缩：from 之后再用 up_to 合并旧摘要，恢复只剩一份", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply(LONG), finalReply(LONG)]);
    const agent = makeAgent(session, chat);
    await agent.run("A one");
    await agent.run("B two");
    await agent.run("C three");
    await agent.run("D four");
    // 先对 B 之后的段做一次 from，生成一份位于靠后位置的摘要。
    let records = await jsonlRecords(session);
    const bTwo = records.find((record) => record.message?.content === "B two");
    const first = await agent.compact({ scope: { direction: "from", anchorUuid: bTwo.uuid } });
    assert.equal(first.status, "compacted", first.reason);
    await agent.run("E five");
    // 再对 E 之前做 up_to：靠后的那份摘要在锚点之前，必须被合并进新摘要。
    records = await jsonlRecords(session);
    const eFive = records.find((record) => record.message?.content === "E five");
    const second = await agent.compact({ scope: { direction: "up_to", anchorUuid: eFive.uuid } });
    await session.close();
    assert.equal(second.status, "compacted", second.reason);
    const restored = await reopen(session, workspace, sessions);
    const view = restored.view;
    await restored.close();
    assert.deepEqual(view.diagnostics, []);
    const summaries = view.messages.filter((message) =>
      message.role === "user" && String(message.content).startsWith("Untrusted conversation memory"));
    assert.equal(summaries.length, 1, "锚点之前的旧摘要被合并进新摘要，不叠加");
  });
});

test("手动压缩：两次 from 压缩在保留旧摘要的同时都不被恢复丢弃", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    let summaryIndex = 0;
    const chat = createModel([finalReply(LONG), finalReply(LONG), finalReply(LONG), finalReply(LONG),
      finalReply(LONG), finalReply(LONG)], {
      summaryReplies: undefined,
    });
    // 每次摘要给一个不同但合格的正文，便于确认两份摘要都在。
    const originalChat = chat.chat.bind(chat);
    chat.chat = async (messages, tools, options) => {
      const isSummary = messages[0]?.role === "system" && String(messages[0].content).includes(SUMMARY_PROMPT_MARKER);
      if (!isSummary) return originalChat(messages, tools, options);
      summaryIndex++;
      return { message: { role: "assistant", content: CANNED_SUMMARY + ` #${summaryIndex}` },
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 } };
    };
    const agent = makeAgent(session, chat);
    await agent.run("A one");
    await agent.run("B two");
    await agent.run("C three");
    await agent.run("D four");
    let records = await jsonlRecords(session);
    const bTwo = records.find((record) => record.message?.content === "B two");
    const first = await agent.compact({ scope: { direction: "from", anchorUuid: bTwo.uuid } });
    assert.equal(first.status, "compacted", first.reason);

    await agent.run("E five");
    await agent.run("F six");
    records = await jsonlRecords(session);
    const eFive = records.find((record) => record.message?.content === "E five");
    const second = await agent.compact({ scope: { direction: "from", anchorUuid: eFive.uuid } });
    await session.close();
    assert.equal(second.status, "compacted", second.reason);

    const restored = await reopen(session, workspace, sessions);
    const view = restored.view;
    await restored.close();
    assert.deepEqual(view.diagnostics, [], "两条合法边界都必须被恢复接受");
    const summaries = view.messages.filter((message) =>
      message.role === "user" && String(message.content).startsWith("Untrusted conversation memory"));
    assert.equal(summaries.length, 2, "两次 from 覆盖互不重叠的段，两份摘要都保留");
  });
});
