/**
 * 文件目的：守住独立 Memory Extractor —— 它只拿本轮 Journal，用一个只有 4 个 memory 工具的受限 Agent
 * 增量整理记忆；失败 Run 只信用户明确陈述，失败/超时只记统计、不抛穿、不重试。
 *
 * 测试全部打在 `MemoryExtractor.run()` 与 `buildExtractorPrompt()` 上：真正的 Agent、ToolRegistry、
 * Memory Tools 都用项目里的实现，只有模型客户端是脚本化的假货。
 *
 * 文件职责：覆盖保存/更新/删除、5 步上限、工具白名单、失败 Run 证据规则、直接写入提示、失败/超时返回统计、
 * unknown usage 与 prompt 截断。不覆盖选择/注入（memory-context）与工具单测（memory-tools）。
 *
 * 内容目录：
 *   - `createExtractorChat()`：可脚本、可抛错、可挂起的假 ChatClient。
 *   - `journal()`：构造 RunJournal。
 *   - 正常：保存、更新、删除。
 *   - 预算：5 步上限、工具白名单。
 *   - 证据：失败 Run 只保留用户文本、directWrites 提示。
 *   - 失败：抛错、超时、unknown usage、空 Journal 跳过、24k 截断。
 *
 * 模块关系：依赖 `src/memory/extractor.ts`、`src/memory/store.ts`、`test/support/harness.mjs`
 * 与 Node 内置模块；临时目录都在 `os.tmpdir()` 下。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  EXTRACTOR_SYSTEM_PROMPT,
  MemoryExtractor,
  buildExtractorPrompt,
} from "../src/memory/extractor.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { callTool, finalReply } from "./support/harness.mjs";

/** 一个用完即删的临时根目录。 */
async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), `agent-memory-extractor-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 开一个已初始化的 store。 */
async function openStore(root) {
  const memoryDir = path.join(root, "memory");
  const store = new MemoryStore(memoryDir);
  await store.initialize();
  return { store, memoryDir };
}

/**
 * 用当前项目代数构造 Extractor。生产里代数在 Journal 收集时捕获；
 * 单测直接取当前值，表示「Journal 与当前磁盘一致」。
 */
async function newExtractor(store, client, options = {}) {
  return new MemoryExtractor({
    store,
    client,
    generation: await store.generation(),
    ...options,
  });
}

/**
 * 脚本化 Extractor 客户端：每次请求记录 messages/tools/options；脚本项可以是 Message 或 `{message,usage}`。
 * 挂起分支必须监听 `options.signal`，否则超时测试无法证明信号真的传到了模型调用。
 */
function createExtractorChat(script, options = {}) {
  const requests = [];
  let turn = 0;
  return {
    requests,
    async chat(messages, tools, chatOptions = {}) {
      requests.push(structuredClone({
        messages,
        tools,
        maxOutputTokens: chatOptions.maxOutputTokens,
        hasSignal: chatOptions.signal !== undefined,
      }));
      if (options.throwError !== undefined) throw options.throwError;
      if (options.hang === true) {
        await new Promise((resolve, reject) => {
          const signal = chatOptions.signal;
          if (signal === undefined) return;
          if (signal.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
          }, { once: true });
        });
      }
      const entry = structuredClone(script[Math.min(turn++, script.length - 1)]);
      const message = entry.message ?? entry;
      return entry.usage === undefined ? { message } : { message, usage: entry.usage };
    },
  };
}

/** 构造一份 Run Journal；默认是成功 Run，带一条 assistant 收尾（真实 Run 一定有 runReplies）。 */
function journal(task, entries = [{ kind: "assistant", content: "Understood." }], overrides = {}) {
  return {
    task,
    entries,
    failed: false,
    cancelled: false,
    directWrites: [],
    generation: 0,
    startedAt: Date.now(),
    ...overrides,
  };
}

/** 一次正常的 memory_save 脚本。 */
function saveScript(values) {
  return [
    callTool("call-save", "memory_save", values),
    finalReply("DONE"),
  ];
}

/* ---------------------------------- 正常路径 ---------------------------------- */

test("Extractor outcome：只回 DONE 且无工具时记 done，不记 saved", async () => {
  await withTempDir("outcome-done", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([finalReply("DONE")]);
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(journal("记住一件事"), []);

    assert.equal(result.outcome, "done");
    assert.equal(result.stats.outcome, "done");
    assert.deepEqual(result.operations, []);
    assert.deepEqual(extractor.stats.outcomes, { saved: 0, done: 1, other: 0 });
  });
});

test("Extractor outcome：成功 memory_save 记 saved", async () => {
  await withTempDir("outcome-saved", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat(saveScript({
      name: "outcome rule",
      description: "saved by outcome test",
      type: "feedback",
      body: "remember this\n",
      filename: "topics/outcome-rule.md",
    }));
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(journal("记住这条"), []);

    assert.equal(result.outcome, "saved");
    assert.equal(result.stats.outcome, "saved");
    assert.ok(result.operations.some((operation) => operation.ok));
    assert.deepEqual(extractor.stats.outcomes, { saved: 1, done: 0, other: 0 });
  });
});

test("Extractor outcome：普通文本记 other，不把失败/猜测伪装成 done", async () => {
  await withTempDir("outcome-other", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([finalReply("Nothing worth saving, I think.")]);
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(journal("记住一件事"), []);

    assert.equal(result.outcome, "other");
    assert.equal(result.stats.outcome, "other");
    assert.deepEqual(extractor.stats.outcomes, { saved: 0, done: 0, other: 1 });
  });
});

test("Extractor outcome：失败 memory_save + DONE 记 other，不能靠文本冒充 saved", async () => {
  await withTempDir("outcome-failed-save", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([
      callTool("failed-save", "memory_save", {
        name: "bad path",
        description: "should fail",
        type: "feedback",
        body: "no\n",
        filename: "../outside.md",
      }),
      finalReply("DONE"),
    ]);
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(journal("记住这条"), []);

    assert.equal(result.outcome, "other");
    assert.ok(result.operations.some((operation) => operation.ok === false));
    assert.deepEqual(extractor.stats.outcomes, { saved: 0, done: 0, other: 1 });
  });
});

test("Extractor outcome：memory_forget 未命中 + DONE 记 other，不能算 saved", async () => {
  await withTempDir("outcome-noop-forget", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([
      callTool("noop-forget", "memory_forget", { filename: "topics/missing.md" }),
      finalReply("DONE"),
    ]);
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(journal("忘掉不存在的记忆"), []);

    assert.equal(result.outcome, "other");
    const forget = result.operations.find((operation) => operation.kind === "forget");
    assert.equal(forget?.ok, true);
    assert.equal(forget?.effective, false);
    assert.deepEqual(extractor.stats.outcomes, { saved: 0, done: 0, other: 1 });
  });
});

test("Extractor outcome：只接受 trim 后严格等于 DONE 的文本", async () => {
  await withTempDir("outcome-exact-done", async (root) => {
    const { store } = await openStore(root);
    for (const text of ["DONE.", "done!", "Done."]) {
      const extractor = await newExtractor(store, createExtractorChat([finalReply(text)]));
      const result = await extractor.run(journal("记住一件事"), []);
      assert.equal(result.outcome, "other", `${text} 不是精确 DONE`);
    }
    const exact = await newExtractor(store, createExtractorChat([finalReply("  DONE  ")]));
    assert.equal((await exact.run(journal("记住一件事"), [])).outcome, "done");
  });
});

test("Extractor 保存用户明确陈述的记忆，并更新索引", async () => {
  await withTempDir("save", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat(saveScript({
      name: "数据库集成测试",
      description: "集成测试必须连真实数据库",
      type: "feedback",
      body: "集成测试必须连接真实数据库，不要 mock。\n",
      filename: "topics/db-tests.md",
    }));
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(
      journal("记住：集成测试必须连真实数据库，不要 mock。"),
      await store.list(),
    );

    assert.equal(result.ran, true);
    assert.equal(result.success, true);
    assert.equal(result.error, undefined);
    assert.equal(result.requests, 2);
    assert.match((await store.readIndex()).text, /数据库集成测试/);
    assert.equal(
      (await store.read("topics/db-tests.md")).content,
      "集成测试必须连接真实数据库，不要 mock。\n",
    );

    // 第一份请求必须带系统提示、用户 journal，以及只有四个 memory 工具。
    assert.equal(chat.requests[0].messages[0].role, "system");
    assert.match(chat.requests[0].messages[0].content, /memory extraction/i);
    assert.match(chat.requests[0].messages.at(-1).content, /集成测试必须连真实数据库/);
  });
});

test("Extractor 先读再更新已有主题", async () => {
  await withTempDir("update", async (root) => {
    const { store } = await openStore(root);
    await store.save({
      name: "发布约束",
      description: "冻结期规则",
      type: "project",
      body: "冻结期不要改公开接口。\n",
      filename: "topics/release.md",
    });
    const chat = createExtractorChat([
      callTool("call-read", "memory_read", { filename: "topics/release.md" }),
      callTool("call-save", "memory_save", {
        name: "发布约束",
        description: "冻结期规则",
        type: "project",
        body: "冻结期只修 bug，不改公开接口。\n",
        filename: "topics/release.md",
      }),
      finalReply("DONE"),
    ]);
    const result = await (await newExtractor(store, chat)).run(
      journal("以后冻结期只修 bug，不要改公开接口。"),
      await store.list(),
    );
    assert.equal(result.success, true);
    assert.equal(result.requests, 3);
    assert.equal((await store.read("topics/release.md")).content, "冻结期只修 bug，不改公开接口。\n");
  });
});

test("Extractor 先读再删除过期主题", async () => {
  await withTempDir("delete", async (root) => {
    const { store } = await openStore(root);
    await store.save({
      name: "过期决定",
      description: "已经作废",
      type: "project",
      body: "旧决定\n",
      filename: "topics/obsolete.md",
    });
    const chat = createExtractorChat([
      callTool("call-read", "memory_read", { filename: "topics/obsolete.md" }),
      callTool("call-forget", "memory_forget", { filename: "topics/obsolete.md" }),
      finalReply("DONE"),
    ]);
    const result = await (await newExtractor(store, chat)).run(
      journal("之前那个过期决定作废了，以后不要再用。"),
      await store.list(),
    );
    assert.equal(result.success, true);
    await assert.rejects(store.read("topics/obsolete.md"), /not found/i);
  });
});

/* ---------------------------------- 预算与工具白名单 ---------------------------------- */

test("Extractor 最多 5 步；超出后返回失败统计而不是抛穿", async () => {
  await withTempDir("steps", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat(
      Array.from({ length: 10 }, (_, index) =>
        callTool(`call-${index}`, "memory_read", { filename: `topics/missing-${index}.md` })),
    );
    const result = await (await newExtractor(store, chat)).run(
      journal("整理一下记忆"),
      [],
    );
    assert.equal(result.ran, true);
    assert.equal(result.success, false);
    assert.equal(result.requests, 5);
    assert.match(result.error, /step limit 5/i);
  });
});

test("Extractor 的工具清单只有 4 个 memory 工具，没有 workspace/shell/subagent", async () => {
  await withTempDir("tools", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([finalReply("DONE")]);
    const result = await (await newExtractor(store, chat)).run(journal("记住一件事"), []);
    assert.equal(result.success, true);
    const names = chat.requests[0].tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["memory_forget", "memory_list", "memory_read", "memory_save"]);
    for (const forbidden of ["read", "write", "edit", "glob", "grep", "shell", "run_subagent", "ls"]) {
      assert.ok(!names.includes(forbidden), `不应暴露 ${forbidden}`);
    }
    // Extractor 不接收瞬态记忆，也不该把 system 以外的记忆块当成用户任务。
    assert.equal(chat.requests[0].messages.filter((message) => message.role === "system").length, 1);
  });
});

/* ---------------------------------- 失败 Run 与直接写入 ---------------------------------- */

test("失败 Run 只保留用户明确陈述，assistant/tool 内容与失败解释不作为事实", () => {
  const failedJournal = journal(
    "以后不要 mock 数据库。",
    [
      { kind: "assistant", content: "ASSISTANT-GUESS-SHOULD-NOT-APPEAR" },
      { kind: "tool", content: "TOOL-ERROR-SHOULD-NOT-APPEAR", toolName: "shell", isError: true },
    ],
    { failed: true },
  );
  const prompt = buildExtractorPrompt(failedJournal, [], []);
  assert.ok(prompt !== undefined);
  assert.match(prompt, /以后不要 mock 数据库/);
  assert.doesNotMatch(prompt, /ASSISTANT-GUESS-SHOULD-NOT-APPEAR/);
  assert.doesNotMatch(prompt, /TOOL-ERROR-SHOULD-NOT-APPEAR/);
  assert.match(prompt, /failed/i);
  assert.match(prompt, /only explicit user statements/i);
});

test("directWrites 在 prompt 里标注已处理，要求不重复但继续抽取其他信息", () => {
  const prompt = buildExtractorPrompt(
    journal(
      "记住新约定，并且把旧约定更新一下。",
      [
        { kind: "assistant", content: "已经保存好了。" },
        { kind: "tool", content: "Saved memory topics/already.md", toolName: "memory_save" },
      ],
      { directWrites: ["topics/already.md"] },
    ),
    [],
    ["topics/already.md"],
  );
  assert.ok(prompt !== undefined);
  assert.match(prompt, /already handled/i);
  assert.match(prompt, /do not duplicate/i);
  assert.ok(prompt.includes("topics/already.md"));
  assert.match(prompt, /other/i);
});

test("失败 Run 没有用户陈述时 buildExtractorPrompt 返回 undefined", () => {
  assert.equal(buildExtractorPrompt(journal("", [], { failed: true }), [], []), undefined);
  assert.equal(buildExtractorPrompt(journal("   ", []), [], []), undefined);
});

/* ---------------------------------- 失败与统计 ---------------------------------- */

test("客户端抛错时返回失败统计，不抛穿", async () => {
  await withTempDir("throw", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([], { throwError: new Error("extractor boom") });
    const extractor = await newExtractor(store, chat);
    const result = await extractor.run(journal("记住一件事"), []);
    assert.equal(result.success, false);
    assert.match(result.error, /extractor boom/);
    assert.equal(result.requests, 1);
    assert.equal(result.usage.unknown, 1);
    assert.equal(result.usage.reported, 0);
    assert.equal(result.outcome, "other");
    assert.deepEqual(extractor.stats.outcomes, { saved: 0, done: 0, other: 1 });
  });
});

test("没有 usage 的请求按 unknown 计数，不补成 0", async () => {
  await withTempDir("unknown", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([
      callTool("call-save", "memory_save", {
        name: "记忆",
        description: "无 usage 也要如实记",
        type: "feedback",
        body: "内容\n",
        filename: "topics/no-usage.md",
      }),
      finalReply("DONE"),
    ]);
    const result = await (await newExtractor(store, chat)).run(journal("记住内容"), []);
    assert.equal(result.success, true);
    assert.equal(result.requests, 2);
    assert.equal(result.usage.unknown, 2);
    assert.equal(result.usage.reported, 0);
    assert.equal(result.usage.promptTokens, 0);
  });
});

test("超时有界结束，返回失败统计而不是永久挂起", async () => {
  await withTempDir("timeout", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([], { hang: true });
    const started = Date.now();
    const result = await (await newExtractor(store, chat, { timeoutMs: 40 })).run(
      journal("记住一件事"),
      [],
    );
    assert.equal(result.success, false);
    assert.ok(Date.now() - started < 2_000, `超时用了 ${Date.now() - started}ms`);
    assert.match(result.error, /abort|timeout|cancel/i);
    assert.equal(result.usage.unknown, 1);
  });
});

test("超时后稍晚结算的请求仍计入本次统计，不把已发生的费用记成 0", async () => {
  await withTempDir("late-usage", async (root) => {
    const { store } = await openStore(root);
    // 客户端故意忽略 abort：超时先返回，但 80ms 后仍会结算并带上 usage。
    const lateClient = {
      requests: [],
      async chat(messages, tools) {
        this.requests.push({ messages, tools });
        await new Promise((resolve) => setTimeout(resolve, 80));
        return {
          message: finalReply("DONE"),
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        };
      },
    };
    const result = await (await newExtractor(store, lateClient, { timeoutMs: 10 })).run(
      journal("记住这件事"),
      [],
    );
    assert.equal(result.success, false);
    assert.equal(result.usage.reported, 1, "超时后落地的响应仍要记账");
    assert.equal(result.usage.totalTokens, 7);
    assert.equal(result.requests, 1);
  });
});

test("空 Journal 不启动模型，返回 skipped 统计", async () => {
  await withTempDir("skip", async (root) => {
    const { store } = await openStore(root);
    const chat = createExtractorChat([finalReply("DONE")]);
    const result = await (await newExtractor(store, chat)).run(journal(""), []);
    assert.equal(result.ran, false);
    assert.equal(result.skipped, true);
    assert.equal(result.success, false);
    assert.equal(result.requests, 0);
    assert.equal(chat.requests.length, 0);
  });
});

/* ---------------------------------- prompt 组装 ---------------------------------- */

test("Journal prompt 截断到 24,000 字符以内，并标注省略", () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({
    kind: "tool",
    content: `result-${index} ` + "r".repeat(500),
    toolName: "shell",
    isError: false,
  }));
  const prompt = buildExtractorPrompt(journal("一个任务", entries), [], []);
  assert.ok(prompt !== undefined);
  assert.ok(prompt.length <= 24_000, `prompt 长度 ${prompt.length}`);
  assert.match(prompt, /omitted/i);
  const listed = (prompt.match(/^\[tool: /gm) ?? []).length;
  const omitted = Number(/\[\.\.\. (\d+) earlier journal entries omitted for length \.\.\.\]/.exec(prompt)?.[1] ?? -1);
  assert.equal(listed + omitted, 80, `列出的 ${listed} 条 + 标注的 ${omitted} 条必须等于 Journal 总数`);
  // 单条工具结果最多 400 字符；不能把原始长结果整段塞进 prompt。
  assert.ok(!prompt.includes("r".repeat(401)));
});

test("200 条长描述 manifest 不会挤掉 task/journal/directWrites，并明确标注省略条数", () => {
  const manifest = Array.from({ length: 200 }, (_, index) => ({
    filename: `topics/topic-${String(index).padStart(3, "0")}.md`,
    name: `topic-${index}`,
    description: "长描述".repeat(100),
    type: "project",
    mtimeMs: Date.now(),
    bytes: 4_000,
  }));
  const entries = [
    { kind: "assistant", content: "Assistant evidence: we decided to always use the real database." },
    { kind: "tool", content: "Tool evidence: integration suite passed.", toolName: "shell", isError: false },
  ];
  const prompt = buildExtractorPrompt(
    journal("记住：以后集成测试必须连真实数据库", entries, { directWrites: ["topics/already.md"] }),
    manifest,
    ["topics/already.md"],
  );
  assert.ok(prompt !== undefined);
  assert.ok(prompt.length <= 24_000, `prompt 长度 ${prompt.length}`);
  // 证据与直接写入列表必须完整可见，不能被旧记忆清单挤到截断之后。
  assert.match(prompt, /Assistant evidence: we decided to always use the real database\./);
  assert.match(prompt, /Tool evidence: integration suite passed\./);
  assert.match(prompt, /topics\/already\.md/);
  assert.match(prompt, /\[\.\.\. \d+ existing memories omitted \.\.\.\]/);
  const manifestSection = prompt.slice(prompt.indexOf("Existing memories:"));
  const listed = manifestSection.split(/\r?\n/).filter((line) => line.startsWith("- [")).length;
  const omitted = Number(/\[\.\.\. (\d+) existing memories omitted \.\.\.\]/.exec(manifestSection)?.[1] ?? -1);
  assert.equal(listed + omitted, 200, `列出的 ${listed} 条 + 标注的 ${omitted} 条必须等于候选总数`);
  // 清单在证据之后；prompt 里第一次出现 "Existing memories:" 时，证据已经出现过。
  const evidenceAt = prompt.indexOf("Assistant evidence");
  const manifestAt = prompt.indexOf("Existing memories:");
  assert.ok(evidenceAt >= 0 && manifestAt > evidenceAt, "证据必须在现有记忆清单之前");
});

test("Extractor 系统提示只声明 memory 工具与证据规则", () => {
  assert.match(EXTRACTOR_SYSTEM_PROMPT, /memory_list/);
  assert.match(EXTRACTOR_SYSTEM_PROMPT, /memory_forget/);
  assert.match(EXTRACTOR_SYSTEM_PROMPT, /cannot read project source/i);
  assert.match(EXTRACTOR_SYSTEM_PROMPT, /failed/i);
  assert.match(EXTRACTOR_SYSTEM_PROMPT, /DONE/);
});
