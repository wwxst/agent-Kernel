/**
 * 文件目的：守住 D2 的 Auto Compact —— 压缩线之后自动生成摘要、写入 compact_boundary，
 * 跨进程恢复同一有效上下文，且原始 JSONL 一字不改。
 *
 * 为什么单独一个文件：这些用例必须走真实的 Session JSONL + Agent + 假模型链路。
 * 压缩边界最容易出错的地方都在链路上：候选没缩小就提交、写失败却切了视图、
 * 恢复时旧摘要重复出现、非法边界让整段历史不可恢复。
 *
 * 内容目录：
 *   - 夹具：临时会话、假模型、恢复选项与 JSONL 读取。
 *   - 触发：不到线不摘要；Microcompact 足够不摘要；摘要后同一 Step 继续。
 *   - 提交：boundary 字段、原始记录不变、摘要请求无工具、usage 独立记账。
 *   - 恢复：重启后沿用摘要、不重复插入、多次压缩取最后有效边界。
 *   - 失败：候选仍超限、取消、写失败、非法边界都不改变有效视图。
 *   - 输出预算：摘要输出上限必须真正随请求发出（`max_tokens`），不能只写在提示词里。
 *   - 降级隔离：持久化会话里的确定性折叠不能冒充语义边界写入 JSONL。
 *
 * 模块关系：依赖 Agent、Session、SessionContext 协议形状与 test/support/harness.mjs。
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ChatResponseError, ModelHttpError } from "../src/protocol/errors.ts";
import { Session, openSession } from "../src/session/session.ts";
import { CANNED_SUMMARY, SUMMARY_PROMPT_MARKER, callTool, echoTool, finalReply, makeRegistry } from "./support/harness.mjs";

async function withTempDir(run) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-autocompact-"));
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
        await options.beforeSummaryReply?.(summaryRequests.length);
        const summary = options.summaryReplies?.[summaryRequests.length - 1] ?? options.summary ?? CANNED_SUMMARY;
        if (options.summaryError !== undefined) throw options.summaryError;
        if (summary instanceof Error) throw summary;
        return {
          message: { role: "assistant", content: summary },
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        };
      }
      const index = business++;
      if (options.failBusinessAt === index) throw new Error("business request failed");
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
    systemPrompt: "compact test system",
    contextWindowTokens: options.window ?? 12_000,
    outputTokenReserve: options.reserve ?? 0,
    ...(options.budget === undefined ? {} : { maxTranscriptChars: options.budget }),
    contextArchiveDir: options.archiveRoot ?? path.join(path.dirname(session.file), "archive"),
    ...options.context,
  });
}

/** 和 D1 一样用 token 窗口：字符预算的 compactAt 就是硬线，没有「Microcompact 先解决」的缓冲带。 */
const BATCH_SIZE = 10;
const READ_TEXT = "R".repeat(2_000);

function bigReadTool(text) {
  return {
    name: "read",
    description: "Read a file (test double).",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    run: async () => text,
  };
}

function readBatch(count, prefix = "a") {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`,
    type: "function",
    function: { name: "read", arguments: JSON.stringify({ path: `f${index + 1}.txt` }) },
  }));
}

test("自动压缩：不到压缩线不发摘要请求，也不写 compact_boundary", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("short answer")]);
    const agent = makeAgent(session, chat, { window: 20_000 });
    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    assert.equal(chat.summaryRequests.length, 0);
    assert.equal(agent.compactionStats.compactions, 0);
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
  });
});

test("自动压缩：Microcompact 足够时不发摘要请求，也不写 compact_boundary", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = makeAgent(session, chat, {
      tools: [bigReadTool(READ_TEXT)],
      window: 8_000,
    });
    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    assert.ok(agent.microcompactStats.compactions >= 1, "先由不花钱的清理释放空间");
    assert.equal(chat.summaryRequests.length, 0, "清理已足够时不能再花摘要请求");
    assert.equal(agent.compactionStats.compactions, 0);
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
    const results = records.filter((record) => record.type === "tool-result");
    assert.equal(results.length, BATCH_SIZE);
    assert.ok(results.every((record) => record.message.content === READ_TEXT), "原始只读结果仍完整");
  });
});

test("自动压缩：越过压缩线后写边界，摘要请求无工具且 usage 独立记账，业务继续", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const first = finalReply("L".repeat(32_500));
    const chat = createModel([first, finalReply("continued")]);
    const agent = makeAgent(session, chat);
    await agent.run("first task");
    const reply = await agent.run("second task");
    await session.close();

    assert.equal(reply.content, "continued");
    assert.equal(chat.summaryRequests.length, 1);
    assert.equal(chat.summaryRequests[0].tools.length, 0, "摘要请求不许带真实工具");
    assert.equal(agent.compactionStats.compactions, 1);
    assert.equal(agent.stats.summaryRequests, 1);
    assert.equal(agent.sessionStats.summaryRequests, 1);
    assert.equal(agent.stats.usage.reported, 1, "只有摘要请求报告了 usage");
    assert.equal(agent.stats.usage.totalTokens, 60);

    const records = await jsonlRecords({ file: session.file });
    const boundary = records.find((record) => record.type === "compact_boundary");
    assert.ok(boundary !== undefined, "压缩边界必须写进 JSONL");
    assert.equal(boundary.trigger, "auto");
    assert.equal(boundary.summary, CANNED_SUMMARY);
    assert.equal(boundary.previousBoundaryUuid, null);
    assert.match(boundary.sourceLeafUuid, /^[0-9a-f-]+$/, "sourceLeafUuid 指向写下时的真实消息末端");
    assert.ok(boundary.viewRefs.some((ref) => ref.kind === "summary" && ref.status === "kept" && ref.uuid === boundary.uuid));
    assert.ok(boundary.viewRefs.some((ref) => ref.kind === "message" && ref.status === "covered"));
    assert.ok(boundary.postTokens < boundary.preTokens, "边界要记录真实缩小量");

    assert.ok(chat.businessRequests.at(-1).messages[0].content.includes(JSON.stringify(session.file)));
    assert.deepEqual(await readdir(path.dirname(session.file)), [path.basename(session.file)], "不能复制一份历史档案");
    const after = await readFile(session.file, "utf8");
    const raw = after.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
    const assistant = raw.find((record) => record.type === "assistant" && record.message.content === first.content);
    assert.equal(assistant.message.content, "L".repeat(32_500), "原始 assistant 记录一字不改");
  });
});

test("跨进程恢复：最后有效边界的摘要进入有效视图，不重复插入", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_500)), finalReply("continued"), finalReply("done")]);
    const agent = makeAgent(session, chat);
    await agent.run("first task");
    await agent.run("second task");
    const recordsBefore = await jsonlRecords({ file: session.file });
    const boundariesBefore = recordsBefore.filter((record) => record.type === "compact_boundary");
    assert.ok(boundariesBefore.length >= 1);
    await session.close();

    const recovered = await reopen(session, workspace, sessions);
    const view = recovered.view;
    assert.ok(view.compactBoundary !== undefined, "恢复视图必须带出边界");
    assert.equal(view.compactBoundary.uuid, boundariesBefore.at(-1).uuid, "最后一条有效边界胜出");
    assert.equal(view.messages.filter((message) => /conversation memory/i.test(String(message.content ?? ""))).length, 1);
    assert.equal(view.messages[view.compactBoundary.summaryMessageIndex].role, "user");
    assert.equal(view.messageUuids[view.compactBoundary.summaryMessageIndex], view.compactBoundary.uuid);
    assert.ok(view.messages.some((message) => message.role === "user" && message.content === "second task"));

    const reopenedChat = createModel([finalReply("after resume")]);
    const reopenedAgent = makeAgent(recovered, reopenedChat, { context: restoredOptions(view) });
    const reply = await reopenedAgent.run("third task");
    assert.equal(reply.content, "after resume");
    assert.ok(reopenedChat.businessRequests[0].messages[0].content.includes(JSON.stringify(session.file)),
      "重开后仍能定位原文 JSONL");
    assert.equal(reopenedAgent.transcript.filter((message) => /conversation memory/i.test(String(message.content ?? ""))).length, 1,
      "恢复后不能再插入第二份摘要");
    const recordsAfter = await jsonlRecords({ file: session.file });
    const boundariesAfter = recordsAfter.filter((record) => record.type === "compact_boundary");
    assert.equal(boundariesAfter.length, boundariesBefore.length,
      "重复恢复与继续运行都不应重复写同一条压缩边界");
    await recovered.close();
  });
});

test("重开后再次触发自动压缩：新摘要接续已有边界并合并旧摘要", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_500)), finalReply("M".repeat(31_800))]);
    const agent = makeAgent(session, chat);
    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    const recovered = await reopen(session, workspace, sessions);
    const view = recovered.view;
    assert.ok(view.compactBoundary);
    const nextChat = createModel([finalReply("continued")]);
    const nextAgent = makeAgent(recovered, nextChat, { context: restoredOptions(view) });
    assert.equal((await nextAgent.run("third task")).content, "continued");
    assert.equal(nextChat.summaryRequests.length, 1);
    assert.match(nextChat.summaryRequests[0].messages[1].content, /Previous summary of even older history/);
    assert.ok(nextChat.summaryRequests[0].messages[1].content.includes(CANNED_SUMMARY));
    await recovered.close();

    const again = await reopen(session, workspace, sessions);
    try {
      assert.equal(again.view.compactBoundary.previousBoundaryUuid, view.compactBoundary.uuid);
      assert.equal(again.view.messages.filter((message) => /conversation memory/i.test(String(message.content))).length, 1);
      assert.equal(again.view.diagnostics.length, 0);
    } finally {
      await again.close();
    }
  });
});

test("可选附件把候选顶在压缩线之上：先丢附件让历史压缩成立，而不是白花摘要请求", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_500)), finalReply("continued")]);
    let inject = false;
    const agent = makeAgent(session, chat, { context: {
      attachments: () => inject ? [{ type: "test", sourceKey: "oversize", revision: "1", content: "ATTACHMENT".repeat(4_100) }] : [],
    } });
    await agent.run("first task");
    inject = true;
    await agent.run("second task");
    await session.close();

    assert.equal(chat.summaryRequests.length, 1);
    assert.equal(agent.compactionStats.compactions, 1, "基础历史该压就压，不能因为可选附件一直卡在压缩线之上");
    assert.equal(agent.compactionStats.lastError, "");
    assert.ok(!JSON.stringify(chat.businessRequests.at(-1)).includes("ATTACHMENT"), "附件是最后让步的一方");
    assert.ok((await jsonlRecords(session)).some((record) => record.type === "compact_boundary"));
  });
});

test("摘要失败：摘要请求出错时不提交边界，业务请求仍在窗口内继续", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_400)), finalReply("continued")], {
      summaryError: new Error("summary service down"),
    });
    const agent = makeAgent(session, chat);
    await agent.run("first task");
    const reply = await agent.run("second task");
    await session.close();

    assert.equal(reply.content, "continued", "摘要失败不能拖垮仍在窗口内的业务请求");
    assert.equal(chat.summaryRequests.length, 1);
    assert.equal(agent.compactionStats.compactions, 0);
    assert.ok(!agent.transcript.some((message) => /conversation memory/i.test(String(message.content ?? ""))));
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
  });
});

test("边界写失败：记录没确认就不切换视图，也不留下半份摘要", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_400)), finalReply("continued")]);
    const before = structuredClone(session.view.messages);
    session.recordCompactBoundary = async () => { throw new Error("boundary write failed"); };
    const agent = makeAgent(session, chat);
    await agent.run("first task");
    await assert.rejects(() => agent.run("second task"), /boundary write failed/);
    await session.close();

    assert.equal(chat.summaryRequests.length, 1);
    assert.equal(agent.compactionStats.compactions, 0);
    assert.ok(!agent.transcript.some((message) => /conversation memory/i.test(String(message.content ?? ""))));
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
    const after = (await import("node:fs/promises")).readFile(session.file, "utf8");
    assert.ok((await after).includes("L".repeat(32_400)), "原始历史仍完整落盘");
    assert.equal(before.length, 0, "夹具新建会话时没有旧消息");
  });
});

test("摘要返回后取消：取消先于提交，不写边界也不切视图", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    let agent;
    const chat = createModel([finalReply("L".repeat(32_400)), finalReply("continued")], {
      beforeSummaryReply: () => agent.cancelRun("cancel during summary"),
    });
    agent = makeAgent(session, chat);
    await agent.run("first task");
    await assert.rejects(() => agent.run("second task"), /cancel during summary|cancelled/);
    await session.close();

    assert.equal(chat.summaryRequests.length, 1);
    assert.equal(agent.compactionStats.compactions, 0);
    assert.ok(!agent.transcript.some((message) => /conversation memory/i.test(String(message.content ?? ""))));
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0);
  });
});

test("非法边界：viewRefs 指向未来消息时整条不生效，原始历史仍可恢复", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_500)), finalReply("continued")]);
    const agent = makeAgent(session, chat);
    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    const file = session.file;
    const records = await jsonlRecords({ file });
    const boundaryIndex = records.findIndex((record) => record.type === "compact_boundary");
    assert.ok(boundaryIndex >= 0);
    const future = records[boundaryIndex + 1];
    assert.ok(future !== undefined, "边界之后必须有消息，才能造出前向引用");
    records[boundaryIndex].viewRefs.push({ kind: "message", uuid: future.uuid, status: "kept" });
    await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

    const recovered = await Session.resume({
      directory: sessions,
      cwd: workspace,
      projectKey: session.projectKeyValue,
      sessionId: session.sessionId,
      batchDelayMs: 0,
    });
    const view = recovered.view;
    assert.ok(view.recoverable, "非法边界整条跳过，不应让整个会话不可恢复");
    assert.equal(view.compactBoundary, undefined, "非法边界不能生效");
    assert.equal(view.messages.filter((message) => /conversation memory/i.test(String(message.content ?? ""))).length, 0);
    assert.ok(view.messages.some((message) => message.content === "L".repeat(32_500)), "原始历史仍在");
    assert.ok(view.diagnostics.some((item) => /compact_boundary/.test(item.detail)));
    await recovered.close();
  });
});

test("已知大窗口：摘要请求包含长中文用户约束和工具参数的中段", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const marker = "必须保留的中文中段约束";
    const argument = "工具参数中段标记";
    const task = `${"A".repeat(134_000)}${marker}${"B".repeat(134_000)}`;
    const call = callTool("arg-1", "echo", { value: `${"P".repeat(1_100)}${argument}${"Q".repeat(1_100)}` });
    const chat = createModel([call, finalReply("old attempt"), finalReply("Z".repeat(30_000)), finalReply("continued")]);
    const agent = makeAgent(session, chat, { window: 110_000 });
    try {
      await agent.run(task);
      await agent.run("another turn");
      await agent.run("current task stays verbatim");
      assert.equal(chat.summaryRequests.length, 1);
      const input = chat.summaryRequests[0].messages[1].content;
      assert.ok(input.includes(marker));
      assert.ok(input.includes(argument));
      assert.ok(input.includes("current task stays verbatim"));
      assert.ok(input.length > 290_000);
      assert.equal(agent.compactionStats.compactions, 1);
    } finally {
      await session.close();
    }
  });
});

test("摘要输入装不下时按整组省略旧历史，边界不把省略组记成已摘要", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const seed = makeAgent(session, createModel([finalReply("X".repeat(40_000)), finalReply("Y".repeat(4_000))]), { window: 50_000 });
    await seed.run("earliest turn must not be cut in half");
    await seed.run("later turn fits entirely");
    await session.close();

    const opened = await reopen(session, workspace, sessions);
    const chat = createModel([finalReply("continued")]);
    try {
      await makeAgent(opened, chat, { context: restoredOptions(opened.view) }).run("current task stays verbatim");
      const input = chat.summaryRequests[0].messages[1].content;
      assert.match(input, /1 earlier conversation group\(s\) omitted/);
      assert.ok(input.includes(JSON.stringify(session.file)));
      assert.ok(input.includes("later turn fits entirely") && input.includes("Y".repeat(4_000)));
      assert.ok(!input.includes("earliest turn must not be cut in half"));
      assert.ok(!input.includes("XXXXX"));
      const records = await jsonlRecords(opened);
      const boundary = records.find((item) => item.type === "compact_boundary");
      assert.deepEqual(boundary.viewRefs.filter((ref) => ref.status === "omitted").map((ref) => ref.uuid),
        records.filter((item) => item.message?.content === "earliest turn must not be cut in half" ||
          item.message?.content === "X".repeat(40_000)).map((item) => item.uuid));
      assert.equal(boundary.coverage.coveredCount, 2);
      // 禁止虚假覆盖：每条记为 covered 的消息都必须真的出现在这次摘要输入里。
      for (const ref of boundary.viewRefs.filter((item) => item.status === "covered")) {
        const record = records.find((item) => item.uuid === ref.uuid);
        const content = String(record?.message?.content ?? "");
        assert.ok(content !== "" && input.includes(content),
          `covered 的消息必须真的送进了摘要输入：${ref.uuid}`);
      }
    } finally {
      await opened.close();
    }
    const restored = await reopen(session, workspace, sessions);
    try {
      assert.ok(restored.view.compactBoundary);
      assert.ok(!restored.view.messages.some((message) => message.content === "earliest turn must not be cut in half"));
      assert.equal(restored.view.diagnostics.length, 0);
    } finally {
      await restored.close();
    }
  });
});

test("辅助输入溢出与输出截断共用四次请求上限，不发第五次", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const seed = makeAgent(session, createModel([finalReply("v".repeat(1_850))]), { window: 30_000 });
    for (let i = 1; i <= 14; i++) await seed.run(`old-turn-${i.toString().padStart(2, "0")}`);
    await session.close();

    const opened = await reopen(session, workspace, sessions);
    const overflow = new ModelHttpError(400, "prompt too long");
    const truncated = new ChatResponseError("Response was truncated (finish_reason \"length\")");
    const chat = createModel([finalReply("continue without a boundary")], {
      summaryReplies: [overflow, truncated, overflow, overflow, CANNED_SUMMARY],
    });
    try {
      const agent = makeAgent(opened, chat, { window: 10_200, reserve: 200, context: { ...restoredOptions(opened.view), systemPrompt: "rules".repeat(260) } });
      await agent.run("protected current task");
      assert.equal(chat.summaryRequests.length, 4);
      const inputs = chat.summaryRequests.map((request) => request.messages[1].content);
      const omitted = inputs.map((input) => Number(/(\d+) earlier conversation group\(s\) omitted/.exec(input)?.[1] ?? 0));
      assert.deepEqual(inputs.slice(1).filter((_, index) => omitted[index + 1] < omitted[index]), [],
        "省略过的组不能在下一次请求里被重新召回");
      assert.ok(omitted[1] > omitted[0], "输入溢出后必须真的少送旧组");
      assert.equal(omitted[1], omitted[2], "纠正输出时不撤回已做过的输入减量");
      assert.ok(inputs[3].length < inputs[2].length, "同一次输入下再次溢出时必须继续删组");
      assert.ok(omitted[3] > omitted[2], "继续溢出时只从最旧端再加删整组，不撤回已省略的组");
      assert.ok(inputs[3].includes("old-turn-14"), "最新的旧轮次仍在摘要输入里");
      assert.ok(inputs.every((input) => input.includes("protected current task")));
      assert.equal(agent.stats.summaryRequests, 4);
      assert.equal(agent.stats.usage.unknown, 5, "四次辅助失败和一次无用量的业务请求各计一次");
      assert.equal(agent.compactionStats.compactions, 0);
      assert.equal(agent.compactionStats.summaryFailures, 1);
      assert.ok(!(await jsonlRecords(opened)).some((record) => record.type === "compact_boundary"));
    } finally {
      await opened.close();
    }
  });
});

test("固定规则已用完物理窗口：不发送业务或摘要请求", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("seed response")]);
    let prompt = "small rules";
    const agent = makeAgent(session, chat, { context: { systemPrompt: () => prompt } });
    try {
      await agent.run("seed");
      prompt = "rule".repeat(10_000);
      await assert.rejects(() => agent.run("try again"), /context window is too small/);
      assert.equal(chat.requests.length, 1);
      assert.match(agent.compactionStats.lastError, /system prompt and tool definitions alone/);
    } finally {
      await session.close();
    }
  });
});

test("旧步骤全部可摘要，乱序落盘的未消费批次在失败与重开后仍按原始顺序保留", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const fastWritten = Promise.withResolvers();
    const realRecord = session.recordToolResult.bind(session);
    session.recordToolResult = async (input) => {
      const result = await realRecord(input);
      if (input.call.id === "fast") fastWritten.resolve();
      return result;
    };
    const probe = {
      name: "probe",
      description: "Fixture with deterministic completion order.",
      concurrencySafe: true,
      parameters: { type: "object", properties: { job: { type: "string" } }, required: ["job"] },
      run: async ({ job }) => {
        if (job === "slow") await fastWritten.promise;
        const size = { first: 39_000, second: 34_000, slow: 4_000, fast: 4_000 }[job];
        return job + "v".repeat(size);
      },
    };
    const call = (job) => callTool(job, "probe", { job });
    const chat = createModel([call("first"), call("second"), {
      role: "assistant", content: null, tool_calls: [call("slow").tool_calls[0], call("fast").tool_calls[0]],
    }], { failBusinessAt: 3 });
    const agent = makeAgent(session, chat, { window: 30_000, tools: [probe] });
    await assert.rejects(() => agent.run("task that must stay verbatim"), /business request failed/);
    await session.close();

    const records = await jsonlRecords(session);
    const results = records.filter((record) => record.type === "tool-result");
    assert.deepEqual(results.map((record) => record.providerCallId), ["first", "second", "fast", "slow"]);
    const boundary = records.find((record) => record.type === "compact_boundary");
    assert.equal(boundary.sourceLeafUuid, results[3].uuid, "物理末端不是有效视图末端");
    assert.deepEqual(results.map((record) => boundary.viewRefs.find((ref) => ref.uuid === record.uuid).status),
      ["covered", "covered", "kept", "kept"], "已消费的近期步骤也摘要，未消费批次完整保留");
    const lastToolIds = (messages) => messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    assert.deepEqual(lastToolIds(chat.businessRequests.at(-1).messages), ["slow", "fast"]);

    const restored = await reopen(session, workspace, sessions);
    try {
      assert.equal(restored.view.compactBoundary.uuid, boundary.uuid);
      assert.deepEqual(lastToolIds(restored.view.messages), ["slow", "fast"]);
      assert.deepEqual(restored.view.unconsumedResultUuids, [results[3].uuid, results[2].uuid]);
      const next = createModel([finalReply("continued")]);
      await makeAgent(restored, next, { context: restoredOptions(restored.view), tools: [probe], window: 30_000 }).run("retry task");
      assert.deepEqual(lastToolIds(next.businessRequests[0].messages), ["slow", "fast"]);
    } finally {
      await restored.close();
    }
  });
});

test("摘要在飞时源消息前进：旧候选拒绝提交，也不发业务请求", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_500)), finalReply("never sent")], {
      beforeSummaryReply: async () => {
        await session.recordMessage({ runId: "external-change", message: finalReply("changed source leaf") });
      },
    });
    const agent = makeAgent(session, chat);
    try {
      await agent.run("seed");
      await assert.rejects(() => agent.run("next task"), /source view changed before commit/);
      assert.equal(chat.summaryRequests.length, 1);
      assert.equal(chat.businessRequests.length, 1);
      assert.ok(!(await jsonlRecords(session)).some((item) => item.type === "compact_boundary"));
    } finally {
      await session.close();
    }
  });
});

test("边界已经写入并确认后才取消：保留新视图，不继续发业务请求", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const reply = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "after-compact", type: "function", function: { name: "echo", arguments: "{\"value\":\"kept\"}" } }],
    };
    const chat = createModel([finalReply("L".repeat(32_500)), reply]);
    const agent = makeAgent(session, chat);
    const record = session.recordCompactBoundary.bind(session);
    session.recordCompactBoundary = async (input) => {
      const written = await record(input);
      agent.cancelRun("cancel after commit");
      return written;
    };
    await agent.run("seed");
    await assert.rejects(() => agent.run("next task"), /cancel after commit/);
    assert.equal(agent.compactionStats.compactions, 1);
    // 取消发生在边界提交之后：同一个 Step 不再发请求，这次 Run 没有可用的 assistant 批次。
    assert.equal(chat.businessRequests.length, 1);
    await session.close();
    assert.equal((await jsonlRecords(session)).filter((item) => item.type === "tool-result").length, 0);
    const restored = await reopen(session, workspace, sessions);
    try {
      assert.ok(restored.view.compactBoundary);
      assert.ok(restored.view.messages.some((message) => message.content === "next task"));
    } finally {
      await restored.close();
    }
  });
});

test("边界已写入但 fsync 未确认：停止写入和请求，锁保留，由重开扫描裁决", async () => {
  await withTempDir(async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([finalReply("L".repeat(32_500)), finalReply("never sent")]);
    const agent = makeAgent(session, chat);
    const record = session.recordCompactBoundary.bind(session);
    session.recordCompactBoundary = (input) => {
      session.writer.handle.sync = async () => { throw new Error("simulated boundary fsync failure"); };
      return record(input);
    };
    await agent.run("seed");
    await assert.rejects(() => agent.run("next task"), { name: "SessionCommitUncertainError" });
    assert.equal(agent.compactionStats.compactions, 0);
    const afterFailure = await readFile(session.file, "utf8");
    await assert.rejects(() => agent.run("must not append"), /unknown commit state/);
    assert.equal(chat.businessRequests.length, 1);
    assert.equal(await readFile(session.file, "utf8"), afterFailure);
    // 关闭失败时不释放锁：另一个进程不能立刻接手可能仍不完整的历史。
    await assert.rejects(() => session.close(), { name: "SessionCommitUncertainError" });
    await assert.rejects(() => reopen(session, workspace, sessions), /locked by another process/);

    // 人工确认并移除锁后，恢复扫描按磁盘上的真实记录重建同一有效视图。
    await rm(`${session.file}.lock`, { force: true });
    const restored = await reopen(session, workspace, sessions);
    try {
      assert.ok(restored.view.compactBoundary, "完整尾行已实际写下，重开后校验通过就生效");
      assert.ok(restored.view.messages.some((message) => message.content === "next task"));
    } finally {
      await restored.close();
    }
  });
});

test("摘要输出预算真正作用于模型请求：max_tokens 与提示词上限对应同一个数", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    // 累计十几轮小回答把历史顶过 10K 窗口的压缩线；预留 2K 输出就是这次摘要的绑定上限，
    // 提示词里的长度上限由同一份预留换算而来。窗口再大一点就不会触发压缩。
    const chat = createModel([finalReply("v".repeat(1_850))]);
    const agent = makeAgent(session, chat, { reserve: 2_000, window: 10_000 });
    for (let index = 1; index <= 14; index++) await agent.run(`old-turn-${String(index).padStart(2, "0")}`);
    await session.close();

    assert.ok(chat.summaryRequests.length >= 1, "历史超过窗口时必须触发一次摘要");
    const request = chat.summaryRequests[0];
    const stated = Number(/under (\d+) characters/.exec(request.messages[0].content)?.[1]);
    assert.ok(Number.isFinite(stated) && stated > 0, "提示词必须写明这次的长度上限");
    assert.equal(request.options?.maxOutputTokens, 2_000,
      "输出上限必须真正交给模型请求，不能只写在提示词里");
    // 提示词里的字符上限与 max_tokens 换算自同一个数（默认密度 3 字符/token）。
    assert.equal(stated, 6_000, "提示词上限 = 预留输出 × 默认密度");
    assert.equal(request.options?.maxOutputTokens, Math.ceil(stated / 3),
      "max_tokens 与提示词上限必须换算自同一个数");
  });
});

test("持久化会话里确定性折叠不冒充语义边界：摘要失败时不写 compact_boundary、也不留折叠", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([finalReply("v".repeat(1_850))], {
      summary: new ModelHttpError(500, "summary down"),
    });
    const agent = makeAgent(session, chat, { window: 10_000, reserve: 2_000 });
    // 累计历史越过压缩线后，摘要请求会失败；后续业务请求可能因此装不下窗口，
    // 这一轮会以「窗口太小」失败 —— 但压缩本身绝不能靠折叠提交。
    for (let index = 1; index <= 14; index++) {
      await agent.run(`old-turn-${String(index).padStart(2, "0")}`).catch(() => {});
    }
    await session.close();

    assert.ok(chat.summaryRequests.length >= 1, "历史超过窗口时必须真的尝试过摘要");
    assert.match(agent.compactionStats.lastError, /summary down/, "真实失败原因要留下");
    assert.equal(agent.compactionStats.compactions, 0, "没有模型摘要就没有压缩成功");
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 0,
      "没有模型摘要就不能写正式边界");
    assert.ok(!JSON.stringify(records).includes("deterministic fold"),
      "确定性折叠是兼容路径的降级表示，不能进入持久化会话的语义历史");
    assert.ok(records.some((record) => record.message?.content === "v".repeat(1_850)),
      "原始回答仍完整留在 JSONL 里");
  });
});

test("快速回填熔断：成功压缩后间隔小于 3 又需要压缩时，第三次在发摘要请求之前拦下", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    // 每步一个已完成的 echo 批次：echo 不在普通 Microcompact 候选里，压缩只能走语义摘要。
    // 每批换一个参数，避免被无进展判定（同签名同结果）提前拦下。
    // 9k 结果让「压缩后」只装得下一个批次：每次回填都立刻再次越线，构成快速回填链。
    let step = 0;
    const toolReply = () => ({
      role: "assistant",
      content: null,
      tool_calls: [{
        id: `e${++step}`,
        type: "function",
        function: { name: "echo", arguments: JSON.stringify({ value: `${step}:` + "x".repeat(9_000) }) },
      }],
    });
    const script = [];
    for (let at = 1; at <= 6; at++) script.push(toolReply());
    script.push(finalReply("refill chain done"));
    const chat = createModel(script);
    const agent = makeAgent(session, chat, { window: 9_000, reserve: 0 });

    // 第三次快速回填被拦下后，本 Step 装不下请求，这一轮以明确的窗口错误结束；
    // 我们要验证的是「没有发出第三次摘要请求」，不是任务成功。
    await agent.run("refill chain task").catch((error) => {
      assert.match(String(error), /context window is too small|context window exceeded|compaction cannot shrink/);
    });
    await session.close();

    // C0 成功压缩建立快速回填链；随后每次「一个批次又满」算一次快速回填：
    // C1、C2 成功，第三次即将发生时在摘要请求之前拦下。
    assert.equal(agent.compactionStats.compactions, 3, "初次压缩 + 两次快速回填成功提交");
    assert.equal(chat.summaryRequests.length, 3, "被拦的第三次没有发摘要请求");
    assert.equal(agent.compactionBreakers.consecutiveRapidRefills, 2,
      "拦下时链上已有两次快速回填；被拦的第三次不计入成功链");
    assert.match(agent.compactionBreakers.lastReason, /rapid_refill_breaker_tripped/);
    assert.match(agent.compactionStats.lastError, /rapid_refill_breaker_tripped/,
      "拦截原因要同时出现在压缩诊断里，UI 才能解释为什么没压");
    const records = await jsonlRecords({ file: session.file });
    assert.equal(records.filter((record) => record.type === "compact_boundary").length, 3,
      "被拦的第三次不写边界");
  });
});

test("快速回填熔断：成功压缩后间隔达到 3 个业务批次才需要压缩时，快速链清零", async () => {
  await withTempDir(async (root) => {
    const { session } = await openTestSession(root);
    let step = 0;
    const toolReply = () => ({
      role: "assistant",
      content: null,
      tool_calls: [{
        id: `s${++step}`,
        type: "function",
        function: { name: "echo", arguments: JSON.stringify({ value: `${step}:` + "y".repeat(9_000) }) },
      }],
    });
    // 40k 窗口：压缩目标线与压缩线之间约 16k 字节，9k 的结果要隔 5 个批次才再次越线。
    // 20 步足够触发两次压缩（约在第 7、12 次业务请求前），并在第二次之后留下 3 个以上批次。
    const script = [];
    for (let at = 1; at <= 20; at++) script.push(toolReply());
    script.push(finalReply("slow refill done"));
    const chat = createModel(script);
    const agent = makeAgent(session, chat, { window: 40_000, reserve: 0 });

    await agent.run("slow refill task");
    await session.close();

    assert.ok(agent.compactionStats.compactions >= 2, "间隔足够时应当允许第二次语义压缩");
    assert.ok(agent.compactionBreakers.turnsSinceCompact >= 3,
      "最后一次成功压缩后已经完成至少 3 个业务批次");
    assert.equal(agent.compactionBreakers.consecutiveRapidRefills, 0, "间隔达到 3 后快速链重新计数");
    assert.doesNotMatch(agent.compactionBreakers.lastReason, /rapid_refill_breaker_tripped/);
    assert.equal(chat.summaryRequests.length, agent.compactionStats.compactions,
      "每次成功压缩只对应一次摘要请求，没有额外的被拦请求");
  });
});
