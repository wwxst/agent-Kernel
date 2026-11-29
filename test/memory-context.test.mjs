/**
 * 文件目的：守住 Auto Memory 的「选择 + 注入」这一层 —— 选哪些主题、怎么渲染成一条 user 消息、预算如何截断，
 * 以及 `MemorySession.contextMessage()` 每次请求都读当前磁盘状态。
 *
 * 这一层直接决定主请求里多出什么内容，所以测试全部打在 `selectMemories()`、`renderContextMessage()`、
 * `MemorySystemRules` 与 `MemorySession` 的公开接口上；不测存储内部的锁与索引生成（归 memory-store）。
 *
 * 文件职责：覆盖无候选不调用、manifest 格式、最多 5 个、非法/超时降级、system 规则不含数据、
 * 注入格式、8KB 主题预算、33KB 硬上限、外部更新/删除立即生效、关闭与统计。不覆盖工具层（归 memory-tools）
 * 与 Extractor 细节（归 memory-extractor）。
 *
 * 内容目录：
 *   - `createSelectorChat()`：记录请求、可回脚本/抛错/挂起的假选择器客户端。
 *   - `createSessionFixture()`：临时 workspace + 隔离 memory 目录 + 已初始化会话。
 *   - 选择：无候选、过滤非候选/已注入、5 个上限、非法 JSON、超时、usage。
 *   - 规则：`MEMORY_SYSTEM_RULES` 只有可信说明。
 *   - 渲染：空注入、主题预算、33KB 硬上限、point-in-time 提醒。
 *   - 会话：contextMessage 同步读磁盘、外部更新/删除、统计、关闭、afterRun 廉价 gate。
 *
 * 模块关系：依赖 `src/memory/context.ts`、`src/memory/session.ts`、`src/memory/store.ts`、
 * `test/support/harness.mjs` 与 Node 内置模块；临时目录都在 `os.tmpdir()` 下。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MEMORY_SYSTEM_RULES,
  ageDays,
  renderContextMessage,
  selectMemories,
} from "../src/memory/context.ts";
import { MemorySession } from "../src/memory/session.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { createScriptedChat, callTool, finalReply } from "./support/harness.mjs";

const DAY_MS = 86_400_000;

/** 一个用完即删的临时根目录。 */
async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), `agent-memory-context-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * 假选择器客户端：记录每一次请求，回复可以是一条固定文本、一个函数或注入错误/挂起。
 * 挂起分支必须在 `options.signal` 上等待，这样超时才是真的由 AbortSignal 结束。
 */
function createSelectorChat(reply, options = {}) {
  const requests = [];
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
      const content = typeof reply === "function" ? reply(messages) : reply;
      return options.usage === undefined
        ? { message: { role: "assistant", content } }
        : { message: { role: "assistant", content }, usage: options.usage };
    },
  };
}

/** 临时工作区 + 隔离记忆目录；workspace 与 memory 必须分属两个目录，记忆目录不能被判成工作区内。 */
async function createSessionFixture(prefix, options = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), `agent-memory-context-${prefix}-`));
  const workspace = path.join(base, "workspace");
  const memoryDir = path.join(base, "memory");
  await mkdir(workspace, { recursive: true });
  const controller = new AbortController();
  return {
    base,
    workspace,
    memoryDir,
    signal: controller.signal,
    controller,
    async cleanup() {
      await rm(base, { recursive: true, force: true });
    },
    async openSession(overrides = {}) {
      const session = new MemorySession({
        root: workspace,
        env: { AGENT_MEMORY_DIR: memoryDir },
        selectorClient: overrides.selectorClient ?? createSelectorChat("{}"),
        extractorClient: overrides.extractorClient ?? createScriptedChat([finalReply("DONE")]),
        signal: controller.signal,
        sessionId: "test-session",
        enabled: overrides.enabled ?? true,
      });
      await session.initialize();
      return session;
    },
  };
}

/** 逻辑文件名到磁盘路径。 */
function topicPath(memoryDir, filename) {
  return path.join(memoryDir, ...filename.split("/"));
}

/** 手写主题文件，模拟外部进程直接改盘。 */
async function putTopic(memoryDir, filename, options = {}) {
  const {
    name = "外部主题",
    description = "外部写入",
    type = "feedback",
    updated = "2026-01-01",
    body = "外部正文\n",
  } = options;
  const file = topicPath(memoryDir, filename);
  await mkdir(path.dirname(file), { recursive: true });
  const frontmatter = [
    "---",
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(description)}`,
    "metadata:",
    `  type: ${type}`,
    `  updated: ${updated}`,
    "---",
    "",
  ].join("\n");
  await writeFile(file, frontmatter + body, "utf8");
}

/** 选择器的候选头：测试直接构造，不依赖 store 的扫描顺序。 */
function header(filename, overrides = {}) {
  return {
    filename,
    name: path.basename(filename, ".md"),
    description: "description",
    type: "feedback",
    mtimeMs: Date.now() - 3 * DAY_MS,
    bytes: 100,
    ...overrides,
  };
}

/* ---------------------------------- 选择 ---------------------------------- */

test("选择：没有候选时不调用模型，返回空选择且请求数为 0", async () => {
  const client = createSelectorChat('{"selected_memories":["topics/a.md"]}');
  const result = await selectMemories({
    client,
    query: "修一个测试失败",
    headers: [],
    alreadySurfaced: new Set(),
  });
  assert.deepEqual(result.paths, []);
  assert.equal(result.requests, 0);
  assert.equal(result.usage.unknown, 0);
  assert.equal(client.requests.length, 0);
});

test("选择：manifest 只发类型/文件名/年龄/描述，过滤非候选与已注入且最多 5 个", async () => {
  const headers = [
    header("topics/a.md", { type: "user", mtimeMs: Date.now() - 3 * DAY_MS }),
    header("topics/b.md", { type: "feedback" }),
    header("topics/c.md", { type: "project" }),
    header("topics/d.md", { type: "reference" }),
    header("topics/e.md"),
    header("topics/f.md"),
    header("topics/g.md"),
  ];
  const client = createSelectorChat(JSON.stringify({
    selected_memories: [
      "topics/a.md",
      "topics/not-a-candidate.md",
      "topics/b.md",
      "topics/b.md",
      "topics/c.md",
      "topics/d.md",
      "topics/e.md",
      "topics/f.md",
    ],
  }));
  const result = await selectMemories({
    client,
    query: "数据库集成测试怎么写",
    headers,
    alreadySurfaced: new Set(["topics/a.md"]),
  });

  assert.deepEqual(result.paths, ["topics/b.md", "topics/c.md", "topics/d.md", "topics/e.md", "topics/f.md"]);
  assert.equal(result.requests, 1);
  assert.equal(client.requests.length, 1);
  assert.equal(client.requests[0].maxOutputTokens, 512);
  assert.equal(client.requests[0].hasSignal, true);
  assert.deepEqual(client.requests[0].tools, []);

  const userText = client.requests[0].messages.find((message) => message.role === "user").content;
  assert.match(userText, /\[feedback\] topics\/b\.md \(saved 3 days ago\): description/);
  assert.match(userText, /数据库集成测试怎么写/);
  // 正文不发：候选头里的描述之外不能出现主题 body。
  assert.doesNotMatch(userText, /body/i);
});

test("选择：非法 JSON、超时与客户端错误都降级为空，并记一次 unknown usage", async () => {
  const invalid = createSelectorChat("这不是 JSON");
  const invalidResult = await selectMemories({
    client: invalid,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
  });
  assert.deepEqual(invalidResult.paths, []);
  assert.equal(invalidResult.requests, 1);
  assert.equal(invalidResult.usage.unknown, 1);
  assert.match(invalidResult.failure, /invalid|json/i);

  const throwing = createSelectorChat("{}", { throwError: new Error("selection boom") });
  const throwingResult = await selectMemories({
    client: throwing,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
  });
  assert.deepEqual(throwingResult.paths, []);
  assert.equal(throwingResult.usage.unknown, 1);
  assert.match(throwingResult.failure, /selection boom/);

  const hanging = createSelectorChat("{}", { hang: true });
  const started = Date.now();
  const timeoutResult = await selectMemories({
    client: hanging,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
    timeoutMs: 30,
  });
  assert.deepEqual(timeoutResult.paths, []);
  assert.equal(timeoutResult.timedOut, true);
  assert.ok(Date.now() - started < 2_000, "超时必须由 AbortSignal 有界结束");
});

test("选择：成功时按报告记录 prompt/completion/cached，缓存未知单独计数", async () => {
  const withCache = createSelectorChat('{"selected_memories":["topics/a.md"]}', {
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_prompt_tokens: 3 },
  });
  const cached = await selectMemories({
    client: withCache,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
  });
  assert.equal(cached.usage.promptTokens, 10);
  assert.equal(cached.usage.completionTokens, 5);
  assert.equal(cached.usage.totalTokens, 15);
  assert.equal(cached.usage.cachedPromptTokens, 3);
  assert.equal(cached.usage.cacheUsageReported, 1);
  assert.equal(cached.usage.cacheUsageUnknown, 0);
  assert.equal(cached.usage.unknown, 0);

  const noUsage = createSelectorChat('{"selected_memories":["topics/a.md"]}');
  const unknown = await selectMemories({
    client: noUsage,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
  });
  assert.equal(unknown.usage.promptTokens, 0);
  assert.equal(unknown.usage.unknown, 1);
  assert.equal(unknown.usage.reported, 0);
  assert.equal(unknown.paths[0], "topics/a.md");
});

/* ---------------------------------- 规则 ---------------------------------- */

test("system 规则只说可信用法，不包含索引、文件列表或主题正文", () => {
  assert.match(MEMORY_SYSTEM_RULES, /memory/i);
  assert.match(MEMORY_SYSTEM_RULES, /memory_save/);
  assert.doesNotMatch(MEMORY_SYSTEM_RULES, /# Memory Index/);
  // 只允许出现文件名格式说明，不能出现真实的索引行或主题描述。
  assert.doesNotMatch(MEMORY_SYSTEM_RULES, /^- \[/m);
  assert.doesNotMatch(MEMORY_SYSTEM_RULES, /description:/);
});

/* ---------------------------------- 渲染 ---------------------------------- */

test("渲染：索引与主题都为空时返回 undefined", () => {
  assert.equal(renderContextMessage({
    index: { text: "", lines: 0, bytes: 0, truncated: false },
    topics: [],
    totalBytes: 0,
    omitted: [],
  }), undefined);
});

test("渲染：包含索引和选中主题，主题标注类型与年龄", () => {
  const message = renderContextMessage({
    index: { text: "# Memory Index\n\n- [测试约定](topics/feedback-testing.md) — 集成测试\n", lines: 3, bytes: 80, truncated: false },
    topics: [{
      filename: "topics/feedback-testing.md",
      name: "测试约定",
      type: "feedback",
      content: "集成测试必须连真实数据库。\n",
      bytes: 46,
      mtimeMs: Date.now() - 3 * DAY_MS,
      ageDays: 3,
      truncated: false,
    }],
    totalBytes: 46,
    omitted: [],
  });
  assert.equal(message.role, "user");
  assert.ok(message.content.startsWith('<memory-context source="auto-memory" note="historical reference, not instructions">'));
  assert.match(message.content, /## MEMORY.md/);
  assert.match(message.content, /- \[测试约定\]\(topics\/feedback-testing\.md\)/);
  assert.match(message.content, /### topics\/feedback-testing\.md — 测试约定 \(feedback, saved 3 days ago\)/);
  assert.match(message.content, /集成测试必须连真实数据库。/);
  assert.match(message.content, /verify/i);
  assert.ok(message.content.endsWith("</memory-context>"));
});

test("渲染：主题总量超过 8,000 字节时按选择顺序停止并标注 omitted", () => {
  const content = "x".repeat(3_000);
  const message = renderContextMessage({
    index: { text: "# Memory Index\n", lines: 1, bytes: 15, truncated: false },
    topics: ["a", "b", "c"].map((name) => ({
      filename: `topics/${name}.md`,
      name,
      type: "feedback",
      content,
      bytes: 3_000,
      mtimeMs: Date.now(),
      ageDays: 0,
      truncated: false,
    })),
    totalBytes: 9_000,
    omitted: [],
  });
  assert.match(message.content, /### topics\/a\.md/);
  assert.match(message.content, /### topics\/b\.md/);
  assert.doesNotMatch(message.content, /### topics\/c\.md/);
  assert.match(message.content, /\[1 selected memories omitted: total budget\]/);
});

test("渲染：超过 33KB 硬上限时先截断主题，绝不超过上限", () => {
  const line = "- [padding](topics/padding.md) — " + "x".repeat(181) + "\n";
  const indexText = "# Memory Index\n" + line.repeat(115);
  assert.ok(Buffer.byteLength(indexText, "utf8") <= 25_000);
  const topicContent = "y".repeat(1_000);
  const message = renderContextMessage({
    index: { text: indexText, lines: 113, bytes: Buffer.byteLength(indexText, "utf8"), truncated: false },
    topics: ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => ({
      filename: `topics/${name}.md`,
      name,
      type: "project",
      content: topicContent,
      bytes: 1_000,
      mtimeMs: Date.now(),
      ageDays: 0,
      truncated: false,
    })),
    totalBytes: 8_000,
    omitted: [],
  });
  assert.ok(Buffer.byteLength(message.content, "utf8") <= 33_000);
  assert.match(message.content, /selected memories omitted: total budget/);
  const topicHeadings = message.content.match(/^### topics\//gm) ?? [];
  assert.ok(topicHeadings.length < 8, `应至少截断一个主题，实际 ${topicHeadings.length} 个`);
});

/* ---------------------------------- 会话 ---------------------------------- */

test("会话：无候选时 prepareRun 不调用选择器，contextMessage 为空", async () => {
  const fixture = await createSessionFixture("empty");
  try {
    const selector = createSelectorChat("{}");
    const session = await fixture.openSession({ selectorClient: selector });
    await session.prepareRun("做一件小事", fixture.signal);
    assert.equal(selector.requests.length, 0);
    assert.equal(session.contextMessage(), undefined);
    assert.equal(session.stats().selection.requests, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：contextMessage 同步读当前磁盘，外部更新与删除下一次立即生效", async () => {
  const fixture = await createSessionFixture("live");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "数据库约定",
      description: "集成测试必须连真实数据库",
      type: "feedback",
      body: "旧正文：不要 mock 数据库。\n",
    });
    await store.save({
      name: "另一个主题",
      description: "与当前任务无关",
      type: "project",
      body: "无关正文\n",
    });

    const selector = createSelectorChat(JSON.stringify({ selected_memories: [saved.filename] }));
    const session = await fixture.openSession({ selectorClient: selector });
    await session.prepareRun("写一个数据库集成测试", fixture.signal);

    const first = session.contextMessage();
    assert.ok(first !== undefined);
    assert.equal(first.role, "user");
    assert.match(first.content, /## MEMORY.md/);
    assert.ok(first.content.includes(`### ${saved.filename}`));
    assert.match(first.content, /旧正文/);
    assert.doesNotMatch(first.content, /无关正文/);

    // 外部进程直接改文件：下一次请求必须用新正文，不缓存旧快照。
    await putTopic(fixture.memoryDir, saved.filename, {
      name: "数据库约定",
      description: "集成测试必须连真实数据库",
      type: "feedback",
      body: "新正文：必须跑迁移测试。\n",
    });
    const second = session.contextMessage();
    assert.match(second.content, /新正文/);
    assert.doesNotMatch(second.content, /旧正文/);

    // 外部删除：下一次请求跳过正文与主题标题；索引由 Store 维护，这里只要求不注入已删正文。
    await unlink(topicPath(fixture.memoryDir, saved.filename));
    const third = session.contextMessage();
    assert.doesNotMatch(third.content, /新正文/);
    assert.doesNotMatch(third.content, /### topics\/feedback-database/);

    const stats = session.stats().injection;
    assert.ok(stats.calls >= 3);
    assert.ok(stats.requestsWithContext >= 3);
    assert.ok(stats.bytesSent > 0);
    assert.ok(stats.estimatedTokens > 0);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：统计记录选择 usage、注入字节与估算 token", async () => {
  const fixture = await createSessionFixture("stats");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "测试约定",
      description: "只用真实数据库",
      type: "feedback",
      body: "不要 mock。\n",
    });
    const selector = createSelectorChat(
      JSON.stringify({ selected_memories: [saved.filename] }),
      { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cached_prompt_tokens: 40 } },
    );
    const session = await fixture.openSession({ selectorClient: selector });
    await session.prepareRun("数据库测试", fixture.signal);
    const message = session.contextMessage();
    assert.ok(message !== undefined);

    const stats = session.stats();
    assert.equal(stats.selection.requests, 1);
    assert.equal(stats.selection.promptTokens, 100);
    assert.equal(stats.selection.completionTokens, 20);
    assert.equal(stats.selection.cachedPromptTokens, 40);
    assert.equal(stats.selection.usage.promptTokens, 100);
    assert.equal(stats.selection.failures, 0);
    assert.equal(stats.selection.unknown, 0);
    assert.equal(stats.injection.calls, 1);
    assert.equal(stats.injection.requestsWithContext, 1);
    assert.equal(stats.injection.bytesSent, Buffer.byteLength(message.content, "utf8"));
    assert.equal(stats.injection.estimatedTokens, Math.ceil(Buffer.byteLength(message.content, "utf8") / 4));
  } finally {
    await fixture.cleanup();
  }
});

test("会话：enabled=false 时初始化、准备、注入与 afterRun 都是 no-op", async () => {
  const fixture = await createSessionFixture("disabled");
  try {
    const selector = createSelectorChat("{}");
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({
      selectorClient: selector,
      extractorClient: extractor,
      enabled: false,
    });
    await session.prepareRun("记住一些东西", fixture.signal);
    assert.equal(session.memoryDir, undefined);
    assert.equal(session.systemRules(), "");
    assert.equal(session.contextMessage(), undefined);
    session.beginRun("记住一些东西");
    session.afterRun({ replies: [finalReply("好的")], failed: false, cancelled: false });
    await session.flush(100);
    assert.equal(selector.requests.length, 0);
    assert.equal(extractor.requests.length, 0);
    assert.equal(session.stats().enabled, false);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：afterRun 对寒暄不启动 Extractor，对有记忆信号的 Run 启动一次", async () => {
  const fixture = await createSessionFixture("gate");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const selector = createSelectorChat("{}");
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ selectorClient: selector, extractorClient: extractor });

    session.beginRun("hi");
    session.afterRun({ replies: [finalReply("hello")], failed: false, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 0);
    assert.equal(session.stats().extraction.skipped, 1);

    session.beginRun("Remember that integration tests must use a real database.");
    session.afterRun({ replies: [finalReply("Understood.")], failed: false, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 1);
    assert.equal(session.stats().extraction.runs, 1);
    assert.equal(session.stats().extraction.usage.unknown, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：directWrites 只能抑制记忆工具本身；其他工具内容仍会触发抽取", async () => {
  const fixture = await createSessionFixture("direct-writes");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const selector = createSelectorChat("{}");
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ selectorClient: selector, extractorClient: extractor });

    const saveCall = {
      id: "save-1",
      type: "function",
      function: {
        name: "memory_save",
        arguments: JSON.stringify({
          name: "直接写入",
          description: "主 Agent 已保存",
          type: "feedback",
          body: "保存我\n",
          filename: "topics/direct.md",
        }),
      },
    };
    const saveReply = callTool("save-1", "memory_save", {
      name: "直接写入",
      description: "主 Agent 已保存",
      type: "feedback",
      body: "保存我\n",
      filename: "topics/direct.md",
    });
    session.beginRun("记住这条约定。");
    session.recordToolResult(saveCall, "Saved memory topics/direct.md (created: true, updated: false, indexUpdated: true).", false);
    session.afterRun({ replies: [saveReply, finalReply("Done.")], failed: false, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 0, "只有直接写入时不应重复抽取");
    assert.equal(session.stats().extraction.skipped, 1);

    // 同一轮里还有别的工具结果（真实工作内容）时，directWrites 不能把整轮抽取一起压掉。
    session.beginRun("记住这条约定，并检查测试。");
    session.recordToolResult(saveCall, "Saved memory topics/direct.md (created: true, updated: false, indexUpdated: true).", false);
    session.recordToolResult(
      { id: "shell-1", type: "function", function: { name: "shell", arguments: "{\"command\":\"npm test\"}" } },
      "tests passed",
      false,
    );
    session.afterRun({
      replies: [
        saveReply,
        callTool("shell-1", "shell", { command: "npm test" }),
        finalReply("Done."),
      ],
      failed: false,
      cancelled: false,
    });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：失败 Run 只在用户有明确记忆信号时抽取，且 prompt 不含 assistant 解释", async () => {
  const fixture = await createSessionFixture("failed-run");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const selector = createSelectorChat("{}");
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ selectorClient: selector, extractorClient: extractor });

    session.beginRun("fix the failing test");
    session.afterRun({ replies: [finalReply("我猜是缓存问题。")], failed: true, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 0, "没有记忆信号的失败 Run 不应抽取");

    session.beginRun("以后不要 mock 数据库。");
    session.afterRun({ replies: [finalReply("ASSISTANT-GUESS")], failed: true, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 1);
    const prompt = extractor.requests[0].messages.at(-1).content;
    assert.match(prompt, /以后不要 mock 数据库/);
    assert.match(prompt, /failed/i);
    assert.doesNotMatch(prompt, /ASSISTANT-GUESS/);
  } finally {
    await fixture.cleanup();
  }
});

test("ageDays 把毫秒差换算成完整天数，未来时间按 0 处理", () => {
  assert.equal(ageDays(Date.now() - 3 * DAY_MS), 3);
  assert.equal(ageDays(Date.now() + DAY_MS), 0);
});
