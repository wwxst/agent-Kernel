/**
 * 文件目的：守住 D1 的 Microcompact —— 旧工具结果在有效视图里被换成「预览 + 可读原文引用」，
 * 原始 JSONL 一字不改，清理本身写进独立记录并可跨进程重放。
 *
 * 为什么单独一个文件：这些用例必须走**真实的 Session JSONL 恢复链路**（`Session` + `Agent` +
 * 真实文件），而不是孤立地测一个纯函数。微压缩最容易出的错都在链路上：记录写失败却改了视图、
 * 恢复后清理结果对不上、原始历史被顺手改写、重复恢复重复清理。
 *
 * 文件职责：只用假模型 + 真实会话文件驱动 `Agent.run`，断言外部可观察行为 ——
 * 发出去的请求里有什么、JSONL 里新增了什么、恢复后的有效视图是否一致。
 * 不负责摘要压缩（归 `test/context-compact.test.mjs`）、不负责预算公式（归 `test/context-engine.test.mjs`）。
 *
 * 内容目录：
 *   - 夹具：`makeAgent`、`createModel`、`bigReadTool`、`openTestSession`、`jsonlRecords`。
 *   - 触发与保护：短对话不清理、大只读结果清理、最近 5 个合格调用受保护、未消费批次不清理。
 *   - 身份与配对：跨响应 providerCallId 重复不串档、工具配对完整、reasoning_content 保留。
 *   - 原文与持久化：原始 JSONL 前后一致、独立 microcompact 记录字段、写入失败视图不变。
 *   - 恢复：重启后得到相同清理结果、重复恢复幂等、恢复后仍保护未消费批次。
 *   - 预算：净收益门槛（标记与引用开销计入）、收益不足不清理、中英代码 emoji 口径。
 *   - 失败与取消：取消不破坏历史、旧 Snip 的应急裁剪仍可用、清理后允许重新读取。
 *
 * 模块关系：依赖 `src/core/agent.ts`、`src/session/session.ts`、`src/session/transcript.ts`、
 * `test/support/harness.mjs` 与 Node 内置模块；临时目录都在 os.tmpdir() 下。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { Session, openSession } from "../src/session/session.ts";
import { callTool, echoTool, finalReply, makeRegistry } from "./support/harness.mjs";

async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(tmpdir(), `agent-microcompact-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

/** 压缩用例只关心清理机制，不关心默认系统提示写了什么。 */
const TEST_SYSTEM_PROMPT = "t".repeat(1_086);

/**
 * 一个真实的只读工具：`read` 的替身，名字与生产工具一致。
 *
 * 工具类别来自调用身份（`call.function.name`），不从结果正文猜；所以夹具必须用真实工具名，
 * 否则测的就不是「只读结果可清理」这条规则。
 */
function bigReadTool(text) {
  return {
    name: "read",
    description: "Read a file (test double).",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    run: async () => text,
  };
}

/** 记录每次请求的假模型；摘要请求单独识别，不消耗业务脚本下标。 */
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
    async chat(messages, tools) {
      const isSummary = messages.length > 0 && messages[0].role === "system" &&
        String(messages[0].content ?? "").includes("Your task is to create a detailed summary");
      requests.push(structuredClone({ messages, tools, summary: isSummary }));
      if (isSummary) {
        summaryRequests.push(structuredClone({ messages, tools }));
        return {
          message: { role: "assistant", content: options.summary ?? "" },
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        };
      }
      const index = business++;
      // 模拟进程在某个业务请求上中断：结果已经落盘，但没有任何成功响应消费过它们。
      if (options.failAt !== undefined && index >= options.failAt) {
        throw new Error("simulated crash: connection lost");
      }
      const entry = structuredClone(replies[Math.min(index, replies.length - 1)]);
      return { message: entry };
    },
  };
}

/** 一批 N 个 `read` 调用。 */
function readBatch(count, prefix = "c") {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`,
    type: "function",
    function: { name: "read", arguments: JSON.stringify({ path: `f${index + 1}.txt` }) },
  }));
}

/**
 * 常用窗口：可用输入约 8000 token（约 24K UTF-8 字节）。
 *
 * 为什么用 token 窗口而不是字符预算：字符兼容路径的 `compactAt === hardLimit`，
 * 任何触发都已经是 `blocked`，只能走应急裁剪。普通 Microcompact 需要一条
 * 「compactAt ≤ 体积 < hardLimit」的缓冲带，只有已知窗口才有。
 */
const TOKEN_WINDOW = { contextWindowTokens: 8_000, outputTokenReserve: 0 };

/** 10 个 2000 字符的只读结果：整批装得下，清理 5 个即可回到目标线。 */
const BATCH_SIZE = 10;
const RESULT_TEXT = "X".repeat(2_000);

/** 读 JSONL 里的全部记录；坏行直接失败，不静默跳过。 */
async function jsonlRecords(session) {
  const text = await readFile(session.file, "utf8");
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

/** 打开一个真实会话；`batchDelayMs: 0` 让关键记录立即写盘，测试不必等 100ms 批窗口。 */
async function openTestSession(root) {
  const workspace = path.join(root, "workspace");
  const sessions = path.join(root, "sessions");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(workspace, { recursive: true });
  const session = await openSession({ root: workspace, directory: sessions, batchDelayMs: 0 });
  return { session, workspace, sessions };
}

/** 恢复同一个会话：读回磁盘上的真实记录，重建有效视图。 */
async function reopen(session, workspace, sessions) {
  return Session.openRecovered({
    directory: sessions,
    cwd: workspace,
    projectKey: session.projectKeyValue,
    sessionId: session.sessionId,
    batchDelayMs: 0,
  });
}

/** 恢复视图 → Agent 需要的三块输入（历史、结构化工具结果、未消费 UUID）。 */
function restoredOptions(view) {
  return {
    restoredHistory: view.messages,
    restoredToolResults: view.toolResults.map((item) => ({
      index: item.messageIndex,
      uuid: item.resultUuid,
      toolName: item.toolName,
      state: item.state,
      isError: item.isError,
      ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
    })),
    ...(view.unconsumedResultUuids.length === 0
      ? {}
      : { restoredUnconsumedUuids: view.unconsumedResultUuids }),
  };
}

// ---------------------------------------------------------------------------
// 触发与保护
// ---------------------------------------------------------------------------

test("短对话：没有窗口压力时不清理，也不写 microcompact 记录", async () => {
  await withTempDir("short", async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([callTool("c1", "read", { path: "a.txt" }), finalReply("done")]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool("x".repeat(12_000))]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      maxTranscriptChars: 120_000,
    });

    await agent.run("read it");
    await session.close();

    assert.equal(agent.microcompactStats.compactions, 0, "空间够就不该动旧结果");
    const records = await jsonlRecords({ file: path.join(sessions, `${session.sessionId}.jsonl`) });
    assert.equal(records.filter((record) => record.type === "microcompact").length, 0);
    const tool = records.find((record) => record.type === "tool-result");
    assert.equal(tool.message.content, "x".repeat(12_000), "原始结果必须完整保留");
    void workspace;
  });
});

test("清理：已消费的大只读结果被换成预览，原文可读，原始记录不变", async () => {
  await withTempDir("clear", async (root) => {
    const { session, workspace, sessions } = await openTestSession(root);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    // 第一轮结束：结果已被成功响应消费，第二轮开始时的准入会触发清理。
    await agent.run("second task");

    assert.ok(agent.microcompactStats.compactions >= 1, "顶过压缩线时必须清理旧只读结果");
    assert.ok(agent.microcompactStats.results >= 1);
    assert.ok(agent.microcompactStats.savedBytes > 0, "诊断里的节省量必须来自真实序列化差量");

    const sent = chat.businessRequests.at(-1).messages.filter((message) => message.role === "tool");
    const cleared = sent.filter((message) => /context compacted/.test(message.content));
    assert.ok(cleared.length >= 1, "旧结果必须在有效视图里变成预览");
    for (const message of cleared) {
      const source = /full text: (.+?)\]/.exec(message.content)?.[1];
      assert.ok(source !== undefined, "预览必须给出完整原文路径");
      assert.equal(await readFile(source, "utf8"), RESULT_TEXT, "存档必须是完整原文");
    }

    // 原始 JSONL：tool-result 一字未改，另有一条独立的 microcompact 记录。
    await session.close();
    const records = await jsonlRecords({ file: path.join(sessions, `${session.sessionId}.jsonl`) });
    const results = records.filter((record) => record.type === "tool-result");
    assert.equal(results.length, BATCH_SIZE);
    assert.ok(results.every((record) => record.message.content === RESULT_TEXT),
      "原始 tool-result 是事实来源，清理只能改有效视图");
    const microcompact = records.filter((record) => record.type === "microcompact");
    assert.equal(microcompact.length, agent.microcompactStats.compactions);
    const knownUuids = results.map((record) => record.uuid);
    for (const record of microcompact) {
      assert.equal(typeof record.uuid, "string");
      assert.equal(record.sessionId, session.sessionId);
      assert.ok(Array.isArray(record.clearedResults) && record.clearedResults.length > 0);
      assert.equal(record.activeBoundaryUuid, null, "D1 尚无压缩边界");
      assert.equal(typeof record.sourceLeafUuid, "string", "记录必须说明它看见的是哪一版历史");
      for (const item of record.clearedResults) {
        assert.ok(knownUuids.includes(item.resultUuid), "清理项必须引用真实存在的 tool-result UUID");
        assert.match(item.replacement, /context compacted/);
        assert.equal(typeof item.sourceRef.path, "string");
        assert.equal(await readFile(item.sourceRef.path, "utf8"), RESULT_TEXT);
      }
    }
    void workspace;
  });
});

test("保护：最近 5 个合格已消费调用保持完整，只有更早的结果被清理", async () => {
  await withTempDir("keep-recent", async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    const sent = chat.businessRequests.at(-1).messages.filter((message) => message.role === "tool");
    assert.equal(sent.length, BATCH_SIZE, "清理不能删消息，只能换正文");
    assert.ok(sent.slice(-5).every((message) => message.content === RESULT_TEXT),
      "最近 5 个合格调用必须保持完整");
    assert.ok(sent.slice(0, 5).some((message) => /context compacted/.test(message.content)),
      "更早的合格结果应当被清理");
  });
});

test("保护：未消费批次永远不进入普通候选", async () => {
  await withTempDir("unconsumed", async (root) => {
    const { session } = await openTestSession(root);
    // 一批结果单独就顶过压缩线，但整批都还没被任何成功响应消费。
    const original = "U".repeat(8_000);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(6) },
      finalReply("done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(original)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextWindowTokens: 20_000,
      outputTokenReserve: 0,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("read everything");
    await session.close();

    const sent = chat.businessRequests.at(-1).messages.filter((message) => message.role === "tool");
    assert.equal(sent.length, 6);
    assert.ok(sent.every((message) => message.content === original),
      "未消费结果不能被普通清理；那等于让模型凭空少看一段输出");
    assert.equal(agent.microcompactStats.compactions, 0);
  });
});

// ---------------------------------------------------------------------------
// 身份与配对
// ---------------------------------------------------------------------------

test("身份：跨响应复用 providerCallId 不会串档，两份结果各自清理", async () => {
  await withTempDir("reused-id", async (root) => {
    const { session } = await openTestSession(root);
    const first = "A".repeat(1_800);
    const second = "B".repeat(1_800);
    let call = 0;
    const tool = {
      name: "read",
      description: "Read a file (test double).",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      run: async () => (call < 6 ? first : second),
    };
    // 两批都用同一组 id `c0..c5`：协议只要求一次响应内唯一，跨响应复用是合法的。
    // （同一条响应里 id 重复会破坏配对，那是另一类非法历史。）
    const batch = (prefix) => Array.from({ length: 6 }, (_, index) => ({
      id: `c${index}`,
      type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: `${prefix}${index}` }) },
    }));
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: batch("a") },
      finalReply("first done"),
      { role: "assistant", content: null, tool_calls: batch("b") },
      finalReply("second done"),
      finalReply("third done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([tool]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    await agent.run("second task");
    await agent.run("third task");
    await session.close();

    const records = await jsonlRecords({ file: session.file });
    const results = records.filter((record) => record.type === "tool-result");
    assert.equal(results.length, 12);
    assert.equal(new Set(results.map((record) => record.uuid)).size, 12,
      "每个结果必须有各自的记录 UUID —— provider id 重复时按 id 索引会串档");
    const microcompact = records.filter((record) => record.type === "microcompact");
    const cleared = microcompact.flatMap((record) => record.clearedResults);
    assert.ok(cleared.length >= 1, "这个用例的前提是发生过清理");
    // 每条清理项只能指向一个真实存在的结果 UUID；指向 provider id 就无法区分两次调用。
    const known = new Set(results.map((record) => record.uuid));
    assert.ok(cleared.every((item) => known.has(item.resultUuid)));
    const files = cleared.map((item) => item.sourceRef?.path).filter(Boolean);
    for (const file of new Set(files)) {
      assert.ok([first, second].includes(await readFile(file, "utf8")), "存档必须是一份真实原文");
    }
  });
});

test("配对：清理之后 assistant / tool 仍然逐条对齐，reasoning_content 不丢", async () => {
  await withTempDir("pairs", async (root) => {
    const { session } = await openTestSession(root);
    const batch = {
      role: "assistant",
      content: "reading several files",
      reasoning_content: "thinking about the reads",
      tool_calls: readBatch(BATCH_SIZE),
    };
    const chat = createModel([batch, finalReply("first done"), finalReply("second done")]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    assert.ok(agent.microcompactStats.compactions >= 1);
    const sent = chat.businessRequests.at(-1).messages;
    const assistant = sent.find((message) =>
      message.role === "assistant" && message.tool_calls?.length === BATCH_SIZE);
    assert.ok(assistant !== undefined, "带调用的 assistant 必须原样保留");
    assert.equal(assistant.reasoning_content, "thinking about the reads", "推理字段不能被清理顺手删掉");
    const assistantAt = sent.indexOf(assistant);
    for (const [index, call] of assistant.tool_calls.entries()) {
      const result = sent[assistantAt + 1 + index];
      assert.equal(result?.role, "tool");
      assert.equal(result?.tool_call_id, call.id, "结果必须按原 callIndex 配对");
    }
  });
});

// ---------------------------------------------------------------------------
// 失败、取消与恢复
// ---------------------------------------------------------------------------

test("写入失败：microcompact 记录写不进去时，有效视图保持原样", async () => {
  await withTempDir("write-fail", async (root) => {
    const { session } = await openTestSession(root);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    // 真实会话实现上换掉这条入口：模拟「记录写不进去」，且内存视图不能被提前改掉。
    session.recordMicrocompact = async () => {
      throw new Error("microcompact write failed");
    };
    await assert.rejects(() => agent.run("second task"), /microcompact write failed/);

    assert.equal(agent.microcompactStats.compactions, 0, "记录没落盘就不算清理成功");
    const results = agent.transcript.filter((message) => message.role === "tool");
    assert.ok(results.every((message) => message.content === RESULT_TEXT),
      "写入失败时不能已经改过内存视图");
    // 这次为候选写的存档也没有引用者：必须回滚，不能留下孤儿文件。
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(agent.context.archive.directory), []);
    await session.close();
  });
});

test("取消：存档之后立刻取消，不提交清理也不留下孤儿存档", async () => {
  await withTempDir("cancel", async (root) => {
    const { session } = await openTestSession(root);
    const controller = new AbortController();
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
      signal: controller.signal,
    });

    await agent.run("first task");
    // 在「文件已经写盘、还没走到 checkCancelled()」之间按下 Ctrl-C。
    const archive = agent.context.archive;
    const realSave = archive.save.bind(archive);
    archive.save = async (...args) => {
      const ref = await realSave(...args);
      controller.abort();
      return ref;
    };

    await assert.rejects(() => agent.run("second task"), /cancelled/);
    assert.equal(agent.microcompactStats.compactions, 0, "取消不提交清理");
    const results = agent.transcript.filter((message) => message.role === "tool");
    assert.ok(results.every((message) => message.content === RESULT_TEXT), "原结果保持完整");
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(archive.directory), [], "没提交的存档必须回滚");
    await session.close();
  });
});

test("恢复：重启后重建同一个有效视图，重复恢复不重复清理", async () => {
  await withTempDir("resume", async (root) => {
    const first = await openTestSession(root);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: first.session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });
    await agent.run("first task");
    await agent.run("second task");
    const committed = agent.microcompactStats.compactions;
    assert.ok(committed >= 1);
    // 会话视图不含 system（system 由 SessionContext 重新组装），所以对比时去掉第 0 条。
    const beforeClose = structuredClone(agent.transcript.slice(1));
    await first.session.close();

    const resumed = await reopen(first.session, first.workspace, first.sessions);
    const view = resumed.view;
    // 有效视图：与关闭前的内存视图逐条一致（清理过的正文、未清理的原文都在）。
    assert.deepEqual(view.messages, beforeClose, "恢复后的有效视图必须与提交时一致");
    assert.ok(view.clearedResults.length >= 1, "恢复视图要能说出哪些结果被清理过");
    for (const item of view.clearedResults) {
      assert.match(view.messages[item.messageIndex].content, /context compacted/);
      assert.equal(await readFile(item.sourceRef.path, "utf8"), RESULT_TEXT);
    }
    // 原始记录仍然是完整原文。
    const records = await jsonlRecords(resumed);
    assert.ok(records.filter((record) => record.type === "tool-result")
      .every((record) => record.message.content === RESULT_TEXT));

    // 重复恢复：同一条 microcompact 记录不会被应用两次，也不会重复写新记录。
    // 同一时刻只能有一个写者，所以先关掉前一个实例再开第二个。
    await resumed.close();
    const again = await reopen(resumed, first.workspace, first.sessions);
    assert.deepEqual(again.view.messages, view.messages, "重复恢复必须得到同一个有效视图");
    const recordsAgain = await jsonlRecords(again);
    assert.equal(
      recordsAgain.filter((record) => record.type === "microcompact").length,
      committed,
      "重复恢复不能追加新的清理记录",
    );
    await again.close();
  });
});

test("恢复：重启后仍保护崩溃时落在磁盘上的未消费批次", async () => {
  await withTempDir("resume-unconsumed", async (root) => {
    const first = await openTestSession(root);
    const original = "N".repeat(8_000);
    // 模型回一批工具结果后就「崩溃」：结果已落盘，但没有任何成功响应消费过它们。
    const chat = createModel(
      [{ role: "assistant", content: null, tool_calls: readBatch(6) }],
      { failAt: 1 },
    );
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(original)]),
      sessionRecorder: first.session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextWindowTokens: 20_000,
      outputTokenReserve: 0,
      contextArchiveDir: path.join(root, "archive"),
    });
    await assert.rejects(() => agent.run("first task"), /simulated crash/);
    await first.session.close();

    const resumed = await reopen(first.session, first.workspace, first.sessions);
    assert.equal(resumed.view.unconsumedResultUuids.length, 6,
      "崩溃时落在磁盘上的最新一批结果必须被标成未消费");

    const secondChat = createModel([finalReply("resumed done")]);
    const secondAgent = new Agent({
      llm: secondChat,
      tools: makeRegistry([bigReadTool(original)]),
      sessionRecorder: resumed,
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextWindowTokens: 20_000,
      outputTokenReserve: 0,
      contextArchiveDir: path.join(root, "archive"),
      ...restoredOptions(resumed.view),
    });
    await secondAgent.run("continue");

    assert.equal(secondAgent.microcompactStats.compactions, 0,
      "恢复后的第一次请求不能清理模型还没读过的结果");
    const sent = secondChat.businessRequests[0].messages.filter((message) => message.role === "tool");
    assert.equal(sent.length, 6);
    assert.ok(sent.every((message) => message.content === original));
    await resumed.close();
  });
});

// ---------------------------------------------------------------------------
// 净收益与预算口径
// ---------------------------------------------------------------------------

test("净收益：存档清单开销计入，收益不足时不做清理", async () => {
  await withTempDir("min-savings", async (root) => {
    const { session } = await openTestSession(root);
    // 请求越过压缩线，但可清理的部分只占很小一块：
    //   - 9 个 `shell-output` 结果每个 3000 字符 —— 后台任务输出不在普通候选里，
    //     它们占了体积的大头，却一个都不能动；
    //   - 只有 1 个 `read` 结果（6 个里最近 5 个受保护）可以清，且只比刀口大一点。
    // 可省的量远低于「可用输入 × 10%」，所以宁可不清理，交给后续摘要策略。
    const shellOutput = {
      name: "shell-output",
      description: "Read background job output (test double).",
      parameters: { type: "object", properties: { job: { type: "string" } }, required: ["job"] },
      run: async () => "B".repeat(3_000),
    };
    const readOutput = bigReadTool("r".repeat(2_000));
    const calls = [
      ...Array.from({ length: 9 }, (_, index) => ({
        id: `job-${index}`,
        type: "function",
        function: { name: "shell-output", arguments: JSON.stringify({ job: String(index) }) },
      })),
      ...readBatch(6, "r"),
    ];
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: calls },
      finalReply("first done"),
      finalReply("second done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([shellOutput, readOutput]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextWindowTokens: 15_000,
      outputTokenReserve: 0,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    assert.equal(agent.microcompactStats.compactions, 0, "不足最低净收益就不该动稳定前缀");
    assert.match(agent.microcompactStats.lastError, /below minimum/);
    const sent = chat.businessRequests.at(-1).messages.filter((message) => message.role === "tool");
    assert.ok(sent.every((message) => !/context compacted/.test(message.content)),
      "没达到门槛时一条结果都不该被替换");
    // 被净收益淘汰的候选写的存档同样没有引用者：必须回滚。
    const { readdir } = await import("node:fs/promises");
    const sessions = await readdir(path.join(root, "archive")).catch(() => []);
    for (const name of sessions) {
      assert.deepEqual(await readdir(path.join(root, "archive", name)), [],
        "没提交的存档不能留在磁盘上");
    }
  });
});

test("口径：中文、英文、代码、emoji 都按 UTF-8 字节计入净收益", async () => {
  await withTempDir("units", async (root) => {
    // 每种内容都造出约 12000 字节：字符数不同（中文 4000 字、emoji 3000 个），
    // 字节量一致。若按 JS 码元计，中文/emoji 的收益会被系统性低估。
    const samples = {
      chinese: "中".repeat(4_000),
      english: "a".repeat(12_000),
      code: "const x = 1;\n".repeat(1_000),
      emoji: "🙂".repeat(3_000),
    };
    for (const [label, original] of Object.entries(samples)) {
      const { session } = await openTestSession(path.join(root, label));
      const chat = createModel([
        { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
        finalReply("first done"),
        finalReply("second done"),
      ]);
      const agent = new Agent({
        llm: chat,
        tools: makeRegistry([bigReadTool(original)]),
        sessionRecorder: session,
        systemPrompt: TEST_SYSTEM_PROMPT,
        contextWindowTokens: 8_000,
        outputTokenReserve: 0,
        contextArchiveDir: path.join(root, label, "archive"),
      });

      await agent.run("first task");
      await agent.run("second task");
      await session.close();

      assert.ok(agent.microcompactStats.compactions >= 1, `${label}：这个体积必须能触发清理`);
      const saved = agent.microcompactStats.savedBytes;
      assert.ok(saved > 0, `${label}：节省量必须为正`);
      // 上限是「所有被清理结果的原文字节」：诊断里的总量是跨结果累加的。
      const cleared = chat.businessRequests.at(-1).messages
        .filter((message) => message.role === "tool" && /context compacted/.test(message.content));
      assert.ok(cleared.length >= 1, `${label}：必须真的换成预览`);
      assert.ok(saved <= cleared.length * Buffer.byteLength(JSON.stringify(original), "utf8"),
        `${label}：节省量不能超过这些结果原文的序列化字节（${saved}）`);
      const source = /full text: (.+?)\]/.exec(cleared[0].content)[1];
      assert.equal(await readFile(source, "utf8"), original, `${label}：存档是完整原文`);
    }
  });
});

test("幂等：恢复后继续运行不会把已有预览再剪一次（标记不嵌套、记录只保留有效版本）", async () => {
  await withTempDir("no-recut", async (root) => {
    const first = await openTestSession(root);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      finalReply("second done"),
      finalReply("third done"),
      finalReply("fourth done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: first.session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });
    await agent.run("first task");
    await agent.run("second task");
    assert.ok(agent.microcompactStats.compactions >= 1);
    await first.session.close();

    // 恢复后继续跑两轮：已经清理过的结果正文是预览，不能再被当成「完整原文」剪第二刀。
    const resumed = await reopen(first.session, first.workspace, first.sessions);
    const nextChat = createModel([finalReply("third done"), finalReply("fourth done")]);
    const nextAgent = new Agent({
      llm: nextChat,
      tools: makeRegistry([bigReadTool(RESULT_TEXT)]),
      sessionRecorder: resumed,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
      ...restoredOptions(resumed.view),
    });
    await nextAgent.run("third task");
    await nextAgent.run("fourth task");
    await resumed.close();

    const sent = nextChat.businessRequests.at(-1).messages.filter((message) => message.role === "tool");
    assert.ok(sent.some((message) => /context compacted/.test(message.content)),
      "第一轮清理过的结果必须仍然以预览形式存在");
    for (const message of sent) {
      const markers = (message.content.match(/context compacted/g) ?? []).length;
      // 没被清理的原始结果标记数为 0；被清理的恰好 1。>1 说明恢复后的预览被当成完整原文再剪了一次。
      assert.ok(markers <= 1,
        `每条结果最多一个省略标记（实际 ${markers}）：嵌套说明已有预览被再剪了一次`);
    }
    // 有效视图里每条被清理结果只保留当前版本：跨两轮只多出一条记录，不是每条结果两条。
    const again = await reopen(resumed, first.workspace, first.sessions);
    const cleared = again.view.clearedResults;
    assert.equal(new Set(cleared.map((item) => item.resultUuid)).size, cleared.length,
      "同一个结果不能在有效清理列表里出现两个版本");
    for (const item of cleared) {
      assert.equal(again.view.messages[item.messageIndex].content, item.replacement,
        "重放出来的正文必须与记录里最后那个版本一致");
    }
    await again.close();
  });
});

test("重新读取：清理 read 结果之后，模型仍能重新读到同一文件", async () => {
  await withTempDir("reread", async (root) => {
    const { session } = await openTestSession(root);
    const original = "F".repeat(2_000);
    // 第二轮再 read 同一个文件：清理不能留下「读过就不能再读」的状态。
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(BATCH_SIZE) },
      finalReply("first done"),
      callTool("again", "read", { path: "f1.txt" }),
      finalReply("second done"),
      finalReply("third done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(original)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      ...TOKEN_WINDOW,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("first task");
    await agent.run("second task");
    await session.close();

    assert.ok(agent.microcompactStats.compactions >= 1, "这个用例的前提是发生过清理");
    const again = chat.businessRequests.at(-1).messages
      .filter((message) => message.role === "tool" && message.tool_call_id === "again");
    assert.equal(again.length, 1, "重新读取必须真的发出去");
    assert.equal(again[0].content, original, "重新读取拿到的是完整原文，不是上一份预览");
  });
});

test("回归：应急路径仍可裁剪未消费结果，且先存档再替换", async () => {
  await withTempDir("emergency", async (root) => {
    const { session } = await openTestSession(root);
    const original = "E".repeat(20_000);
    const chat = createModel([
      { role: "assistant", content: null, tool_calls: readBatch(1) },
      finalReply("done"),
    ]);
    const agent = new Agent({
      llm: chat,
      tools: makeRegistry([bigReadTool(original)]),
      sessionRecorder: session,
      systemPrompt: TEST_SYSTEM_PROMPT,
      maxTranscriptChars: 4_000,
      contextArchiveDir: path.join(root, "archive"),
    });

    await agent.run("read the big thing");
    await session.close();

    const delivered = chat.businessRequests[1].messages.find((message) => message.role === "tool");
    assert.match(delivered.content, /context compacted/, "装不下时必须换成预览，而不是硬发超限请求");
    assert.equal(delivered.tool_call_id, "c1", "预览仍挂在原来那条调用上");
    const source = /full text: (.+?)\]/.exec(delivered.content)?.[1];
    assert.equal(await readFile(source, "utf8"), original, "应急裁剪同样先存档");
    assert.equal(agent.compactionStats.archiveFailures, 0);
  });
});
