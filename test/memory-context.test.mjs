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
import { lstat, mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import {
  MEMORY_SYSTEM_RULES,
  MAX_SELECTOR_MANIFEST_BYTES,
  ageDays,
  renderContextMessage,
  selectMemories,
} from "../src/memory/context.ts";
import { MemoryOutbox } from "../src/memory/outbox.ts";
import { DREAM_LOCK_FILE, createDreamHistoryTools, runDream } from "../src/memory/dream.ts";
import { MemorySession } from "../src/memory/session.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { canonicalProjectRoot, projectKeyForRoot } from "../src/project/paths.ts";
import { createScriptedChat, callTool, finalReply, makeRegistry } from "./support/harness.mjs";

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
  let signalEntered;
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  return {
    requests,
    /** 第一次请求到达时 resolve；用来确定「预取真的发出去了」。 */
    entered,
    async chat(messages, tools, chatOptions = {}) {
      signalEntered();
      requests.push(structuredClone({
        messages,
        tools,
        maxOutputTokens: chatOptions.maxOutputTokens,
        hasSignal: chatOptions.signal !== undefined,
      }));
      if (options.throwError !== undefined) throw options.throwError;
      if (options.syncBlockMs !== undefined) {
        // 同步忙等：故意饿死计时器，模拟「扫描/客户端把事件循环占住超过总期限」。
        const until = Date.now() + options.syncBlockMs;
        while (Date.now() < until) { /* busy wait */ }
      }
      if (options.awaitGate === true) {
        // 故意不监听 signal：模拟非合作客户端，验证宿主自己的期限/取消仍能收口。
        await options.gate;
      }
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
      // 自动 Dream / 抽取可能在后台仍持有文件句柄；Windows 上先重试再放弃。
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
    async openSession(overrides = {}) {
      const session = new MemorySession({
        root: workspace,
        env: { AGENT_MEMORY_DIR: memoryDir },
        selectorClient: overrides.selectorClient ?? createSelectorChat("{}"),
        extractorClient: overrides.extractorClient ?? createScriptedChat([finalReply("DONE")]),
        signal: controller.signal,
        enabled: overrides.enabled ?? true,
        ...(overrides.prefetchTiming === undefined ? {} : { prefetchTiming: overrides.prefetchTiming }),
        ...(overrides.now === undefined ? {} : { now: overrides.now }),
      });
      await session.initialize();
      return session;
    },
  };
}


/**
 * 显式回忆式的准备：先启动预取，再最多等 2 秒把它交付。
 *
 * `prepareRun` 现在是异步预取，普通任务不等它；这里的用例断言「选择结果已经可注入」，
 * 所以统一走 `waitForPrefetch()`，语义等于「明确依赖记忆的首轮」。
 */
async function prepareAndWait(session, task, signal) {
  await session.prepareRun(task, signal);
  await session.waitForPrefetch();
}

/**
 * 等抽取真正结算，而不是赌一个固定的毫秒数。
 *
 * `flush(1_000)` 是**上限**，不是「一定会用满」；并行跑全量测试时，文件系统与假后端的
 * 调度会挤占这 1 秒，于是同一个用例单跑通过、全量超时。`waitForIdle()` 等的是会话
 * 自己的 inflight / scheduling promise，条件成立就立刻返回，条件不成立就继续等 ——
 * 结果是确定的，不靠重跑。
 */
async function settleExtraction(session) {
  await session.waitForIdle(15_000);
  // 冲一次，把「刚持久化、还没调度」的窗口收掉；然后再等它真的空闲。
  await session.flush(1_000);
  await session.waitForIdle(15_000);
}

/**
 * 可控的「慢抽取」闸门。
 *
 * 用固定 `setTimeout(3_000)` 模拟慢请求会让用例依赖墙钟：机器忙时 1.5 秒 grace 可能
 * 先到期，于是「flush 已经 abort 但任务还在跑」这个前提不再成立，断言随机失败。
 * 这里改成显式 latch：测试决定它什么时候返回，结果与机器负载无关。
 */
function slowExtractorGate(reply) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  return {
    /** 抽取客户端：第一次调用挂住，直到 `release()`。 */
    client: {
      async chat() {
        entered();
        await gate;
        return { message: reply };
      },
    },
    /** 等第一次调用真的进入。 */
    waitUntilEntered: () => started,
    /** 放行。 */
    release: () => release(),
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

test("选择：候选已全部展示时不发送请求，也不记未知用量", async () => {
  const client = createSelectorChat("{}");
  const result = await selectMemories({
    client,
    query: "继续",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(["topics/a.md"]),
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
  assert.doesNotMatch(userText, /topics\/a\.md/);
  // 正文不发：候选头里的描述之外不能出现主题 body。
  assert.doesNotMatch(userText, /body/i);
});

test("选择：manifest 超过 16KB 时截断，并明确标注省略了多少条", async () => {
  const headers = Array.from({ length: 200 }, (_, index) =>
    header(`topics/entry-${String(index).padStart(3, "0")}.md`, {
      description: "长描述".repeat(100),
    }));
  const client = createSelectorChat("{}");
  await selectMemories({
    client,
    query: "查询",
    headers,
    alreadySurfaced: new Set(),
  });

  const userText = client.requests[0].messages.find((message) => message.role === "user").content;
  const manifestText = userText.slice(userText.indexOf("Available memory files:"));
  assert.ok(
    Buffer.byteLength(manifestText, "utf8") <= MAX_SELECTOR_MANIFEST_BYTES + 100,
    `manifest 超过上限：${Buffer.byteLength(manifestText, "utf8")} bytes`,
  );
  assert.match(manifestText, /\[\.\.\. \d+ memory entries omitted from the manifest \.\.\.\]/);
  const listed = manifestText.split(/\r?\n/).filter((line) => line.startsWith("- [")).length;
  const omitted = Number(/\[\.\.\. (\d+) memory entries omitted from the manifest \.\.\.\]/.exec(manifestText)?.[1] ?? -1);
  assert.equal(listed + omitted, 200, `列出的 ${listed} 条 + 标注的 ${omitted} 条必须等于候选总数`);
  // query 本身不能被清单挤掉。
  assert.match(userText, /查询/);
});

test("选择：模型超时时用词法兜底（CJK 2-gram）选相关候选，不选干扰项", async () => {
  const headers = [
    header("topics/database-testing.md", {
      name: "数据库测试约定",
      description: "集成测试必须连真实数据库",
    }),
    header("topics/deploy.md", {
      name: "部署流程",
      description: "发布前先通知运维",
    }),
  ];
  const client = createSelectorChat("{}", { hang: true });
  const result = await selectMemories({
    client,
    query: "数据库集成测试怎么写",
    headers,
    alreadySurfaced: new Set(),
    timeoutMs: 20,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.source, "fallback");
  assert.deepEqual(result.paths, ["topics/database-testing.md"]);
  assert.equal(client.requests.length, 1, "兜底不额外调用模型");
});

test("选择：英文停用词命中的用户画像不算相关", async () => {
  const headers = [
    header("topics/profile.md", {
      name: "User profile",
      description: "the user prefers dark mode",
    }),
  ];
  const client = createSelectorChat("{}", { hang: true });
  const result = await selectMemories({
    client,
    query: "the database test is failing",
    headers,
    alreadySurfaced: new Set(),
    timeoutMs: 20,
  });
  assert.equal(result.source, "fallback");
  assert.deepEqual(result.paths, []);
});

test("选择：兜底不把公共路径段 topics 当作相关词", async () => {
  const headers = [
    header("topics/profile.md", { name: "User profile", description: "the user prefers dark mode" }),
    header("topics/deploy.md", { name: "Deployment notes", description: "notify ops before release" }),
  ];
  const client = createSelectorChat("{}", { hang: true });
  const result = await selectMemories({
    client,
    query: "update topics for the project",
    headers,
    alreadySurfaced: new Set(),
    timeoutMs: 20,
  });
  assert.equal(result.source, "fallback");
  assert.deepEqual(result.paths, [], "topics 是目录名，不是语义相关的证据");
});

test("选择：词法兜底没有共同词时返回空，不猜", async () => {
  const headers = [
    header("topics/database-testing.md", { name: "数据库测试约定", description: "集成测试必须连真实数据库" }),
  ];
  const client = createSelectorChat("{}", { hang: true });
  const result = await selectMemories({
    client,
    query: "今天天气怎么样",
    headers,
    alreadySurfaced: new Set(),
    timeoutMs: 20,
  });
  assert.equal(result.source, "fallback");
  assert.deepEqual(result.paths, []);
});

test("选择：正常模型路径仍标记 source=model", async () => {
  const client = createSelectorChat('{"selected_memories":["topics/a.md"]}');
  const result = await selectMemories({
    client,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
  });
  assert.equal(result.source, "model");
  assert.deepEqual(result.paths, ["topics/a.md"]);
});


test("选择：非法 JSON、超时与客户端错误走词法兜底并记一次 unknown usage", async () => {
  const invalid = createSelectorChat("这不是 JSON");
  const invalidResult = await selectMemories({
    client: invalid,
    query: "查询",
    headers: [header("topics/a.md")],
    alreadySurfaced: new Set(),
  });
  assert.deepEqual(invalidResult.paths, []);
  assert.equal(invalidResult.source, "fallback");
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

test("渲染：8KB 预算在第一个装不下的主题处停止，不跳过去装后面更小的主题", () => {
  const topics = ["large", "medium", "small"].map((name, index) => ({
    filename: `topics/${name}.md`,
    name,
    type: "feedback",
    content: "x".repeat([6_000, 3_000, 1_000][index]),
    bytes: [6_000, 3_000, 1_000][index],
    mtimeMs: Date.now(),
    ageDays: 0,
    truncated: false,
  }));
  const message = renderContextMessage({
    index: { text: "# Memory Index\n", lines: 1, bytes: 15, truncated: false },
    topics,
    totalBytes: 10_000,
    omitted: [],
  });
  assert.match(message.content, /### topics\/large\.md/);
  assert.doesNotMatch(message.content, /### topics\/medium\.md/, "装不下的主题之后的更小主题也不能注入");
  assert.doesNotMatch(message.content, /### topics\/small\.md/);
  assert.match(message.content, /\[2 selected memories omitted: total budget\]/);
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
    await prepareAndWait(session, "做一件小事", fixture.signal);
    assert.equal(selector.requests.length, 0);
    assert.equal(session.contextMessage(), undefined);
    assert.equal(session.stats().selection.requests, 0);
    await session.waitForIdle(1_000);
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
    await prepareAndWait(session, "写一个数据库集成测试", fixture.signal);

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
    await prepareAndWait(session, "数据库测试", fixture.signal);
    const message = session.contextMessage();
    assert.ok(message !== undefined);
    session.recordTransientOutcome({ phase: "consumed", chars: message.content.length });

    const stats = session.stats();
    assert.equal(stats.selection.requests, 1);
    assert.deepEqual(stats.selection.selectedFiles, [saved.filename]);
    assert.equal(stats.selection.promptTokens, 100);
    assert.equal(stats.selection.completionTokens, 20);
    assert.equal(stats.selection.cachedPromptTokens, 40);
    assert.equal(stats.selection.usage.promptTokens, 100);
    assert.equal(stats.selection.failures, 0);
    assert.equal(stats.selection.unknown, 0);
    assert.equal(stats.injection.calls, 1);
    assert.equal(stats.injection.requestsWithContext, 1);
    assert.deepEqual(stats.injection.sentFiles, [saved.filename]);
    assert.equal(stats.injection.bytesSent, Buffer.byteLength(message.content, "utf8"));
    assert.equal(stats.injection.estimatedTokens, Math.ceil(Buffer.byteLength(message.content, "utf8") / 4));
  } finally {
    await fixture.cleanup();
  }
});

test("会话：选择器失败时用词法兜底并记录 fallbackSelections", async () => {
  const fixture = await createSessionFixture("selector-fallback");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "数据库测试约定",
      description: "集成测试必须连真实数据库",
      type: "feedback",
      body: "不要 mock。\n",
    });
    const selector = createSelectorChat("{}", { throwError: new Error("selector unavailable") });
    const session = await fixture.openSession({ selectorClient: selector });
    await prepareAndWait(session, "数据库集成测试怎么写", fixture.signal);

    const stats = session.stats().selection;
    assert.equal(stats.fallbackSelections, 1);
    assert.deepEqual(stats.selectedFiles, [saved.filename]);
    const message = session.contextMessage();
    assert.ok(message !== undefined);
    assert.ok(message.content.includes(`### ${saved.filename}`));
  } finally {
    await fixture.cleanup();
  }
});


test("会话：flush(0) 时还在 claim 的调度不能再启动抽取", async () => {
  const fixture = await createSessionFixture("flush-claim-race");
  const original = MemoryOutbox.prototype.claimOldestEligible;
  let releaseClaim;
  const gate = new Promise((resolve) => { releaseClaim = resolve; });
  MemoryOutbox.prototype.claimOldestEligible = async function (...args) {
    await gate;
    return original.apply(this, args);
  };
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ extractorClient: extractor });

    session.beginRun("Remember that integration tests must use a real database.");
    await session.afterRun({ replies: [finalReply("Understood.")], failed: false, cancelled: false });
    // 此时调度停在 claim 里；flush(0) 必须阻止它稍后启动 Extractor。
    await session.flush(0);
    releaseClaim();
    await session.waitForIdle(1_000);

    assert.equal(extractor.requests.length, 0, "flush 返回后不能再启动新的抽取");
    assert.equal(session.stats().extraction.started, 0);
  } finally {
    MemoryOutbox.prototype.claimOldestEligible = original;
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
    await prepareAndWait(session, "记住一些东西", fixture.signal);
    assert.equal(session.memoryDir, undefined);
    assert.equal(session.systemRules(), "");
    assert.equal(session.contextMessage(), undefined);
    session.beginRun("记住一些东西");
    await session.afterRun({ replies: [finalReply("好的")], failed: false, cancelled: false });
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
    await session.afterRun({ replies: [finalReply("hello")], failed: false, cancelled: false });
    await settleExtraction(session);
    assert.equal(extractor.requests.length, 0);
    assert.equal(session.stats().extraction.skipped, 1);

    session.beginRun("Remember that integration tests must use a real database.");
    await session.afterRun({ replies: [finalReply("Understood.")], failed: false, cancelled: false });
    await settleExtraction(session);
    assert.equal(extractor.requests.length, 1);
    assert.equal(session.stats().extraction.runs, 1);
    assert.equal(session.stats().extraction.usage.unknown, 1);
    assert.deepEqual(session.stats().extraction.outcomes, { saved: 0, done: 1, other: 0 });
  } finally {
    await fixture.cleanup();
  }
});

test("会话：寒暄附带指令、纠正、工具操作或回复中的记忆信号仍需抽取", async () => {
  const fixture = await createSessionFixture("mixed-greeting");
  try {
    const cases = [
      ["Thanks, change the database rule", [finalReply("OK")]],
      ["你好，更正一下，集成测试要连真实数据库", [finalReply("好的")]],
      ["Hello!", [finalReply("I will remember this rule.")]],
      ["谢谢", [callTool("check", "read", { path: "rules.md" }), finalReply("收到")]],
      ["继续", [finalReply("已更新项目约定")]],
    ];
    const extractor = createScriptedChat(cases.map(() => finalReply("DONE")));
    const session = await fixture.openSession({ extractorClient: extractor });
    for (const [index, [task, replies]] of cases.entries()) {
      session.beginRun(task);
      await session.afterRun({ replies, failed: false, cancelled: false });
      await settleExtraction(session);
      assert.equal(extractor.requests.length, index + 1, task);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("会话：initialize 之前 stats.enabled 为 false", () => {
  const session = new MemorySession({
    root: process.cwd(),
    env: {},
    selectorClient: createSelectorChat("{}"),
    extractorClient: createScriptedChat([finalReply("DONE")]),
    signal: new AbortController().signal,
  });
  const stats = session.stats();
  assert.equal(stats.enabled, false);
  assert.equal(stats.initialized, false);
});

test("会话：同一批主题重复请求不重复累计，达到 32KB 后不再注入新主题", async () => {
  const fixture = await createSessionFixture("session-budget");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const filenames = [];
    for (let index = 0; index < 21; index += 1) {
      const saved = await store.save({
        name: `bulk-${String(index).padStart(2, "0")}`,
        description: "bulk topic",
        type: "feedback",
        body: "x".repeat(3_200),
      });
      filenames.push(saved.filename);
    }

    // 每轮选 3 个新主题：单轮 8KB 预算只装得下 2 个（6,400 字节），5 轮正好累计 32,000。
    let selectionTurn = 0;
    const selector = createSelectorChat(() => {
      const start = selectionTurn * 3;
      selectionTurn++;
      return JSON.stringify({ selected_memories: filenames.slice(start, start + 3) });
    });
    const session = await fixture.openSession({ selectorClient: selector });

    for (let run = 0; run < 5; run += 1) {
      await prepareAndWait(session, `task ${run}`, fixture.signal);
      const firstMessage = session.contextMessage();
      assert.ok(firstMessage !== undefined);
      session.recordTransientOutcome({ phase: "consumed", chars: firstMessage.content.length });
      // 同一个请求里 Core 可能多次求值：同一批主题不能扣两次 32KB 额度。
      const secondMessage = session.contextMessage();
      assert.ok(secondMessage !== undefined);
      session.recordTransientOutcome({ phase: "consumed", chars: secondMessage.content.length });
    }
    let stats = session.stats().injection;
    assert.equal(stats.cumulativeTopicBytes, 32_000);
    assert.equal(stats.budgetExhausted, true);

    // 第 6 轮额度已满：prepareRun 不再调用选择器，contextMessage 也不会再带新主题。
    await prepareAndWait(session, "task 6", fixture.signal);
    const message = session.contextMessage();
    assert.ok(message !== undefined);
    assert.doesNotMatch(message.content, /### topics\//);
    assert.equal(selector.requests.length, 5, "额度满后不应再为选择器花钱");
    stats = session.stats().injection;
    assert.equal(stats.cumulativeTopicBytes, 32_000);
    assert.equal(stats.budgetExhausted, true);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：Core 丢弃的注入不计入 32KB，只有真正发送才累计", async () => {
  const fixture = await createSessionFixture("core-drop");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "large",
      description: "large topic",
      type: "feedback",
      body: "x".repeat(3_000),
    });
    const selector = createSelectorChat(JSON.stringify({ selected_memories: [saved.filename] }));
    const session = await fixture.openSession({ selectorClient: selector });
    await prepareAndWait(session, "task", fixture.signal);

    const agent = new Agent({
      llm: createScriptedChat([finalReply("done")]),
      tools: makeRegistry([]),
      systemPrompt: "s".repeat(100),
      // 基础很小，3KB 记忆顶破硬上限；Core 会先丢瞬态再发基础请求。
      maxTranscriptChars: 1_024,
      transientContext: () => session.contextMessage(),
      onTransientContext: (event) => session.recordTransientOutcome(event),
    });
    await agent.run("task");

    assert.equal(agent.transientContextStats.dropped, 1);
    const stats = session.stats().injection;
    assert.equal(stats.cumulativeTopicBytes, 0, "被 Core 丢掉的块不能算成已注入");
    assert.equal(stats.budgetExhausted, false);
    assert.deepEqual(stats.sentFiles, [], "被丢弃的注入不能标成已发送");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：先发后被服务端拒绝的注入会退回 32KB 额度", async () => {
  const fixture = await createSessionFixture("sent-then-dropped");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "retry",
      description: "retry topic",
      type: "feedback",
      body: "y".repeat(3_000),
    });
    const selector = createSelectorChat(JSON.stringify({ selected_memories: [saved.filename] }));
    const session = await fixture.openSession({ selectorClient: selector });
    await prepareAndWait(session, "task", fixture.signal);

    const message = session.contextMessage();
    assert.ok(message !== undefined);
    session.recordTransientOutcome({ phase: "consumed", chars: message.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 3_000);

    // 服务端溢出：Core 先报 sent，再报 dropped；额度必须原样退回。
    session.recordTransientOutcome({ phase: "dropped", chars: message.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 0);
    const retried = session.contextMessage();
    assert.ok(retried !== undefined);
    assert.match(retried.content, /### topics\/retry/);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：Core 回滚最后一批注入后清除 sticky budgetExhausted，并允许下一轮重新选择", async () => {
  const fixture = await createSessionFixture("sticky-budget");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const filenames = [];
    for (let index = 0; index < 18; index += 1) {
      const saved = await store.save({
        name: `sticky-${String(index).padStart(2, "0")}`,
        description: "sticky budget",
        type: "feedback",
        body: "s".repeat(3_000),
      });
      filenames.push(saved.filename);
    }
    let turn = 0;
    const selector = createSelectorChat(() => {
      const start = turn * 3;
      turn++;
      return JSON.stringify({ selected_memories: filenames.slice(start, start + 3) });
    });
    const session = await fixture.openSession({ selectorClient: selector });

    let lastMessage;
    for (let run = 0; run < 5; run += 1) {
      await prepareAndWait(session, `task ${run}`, fixture.signal);
      lastMessage = session.contextMessage();
      assert.ok(lastMessage !== undefined);
      session.recordTransientOutcome({ phase: "consumed", chars: lastMessage.content.length });
    }
    assert.equal(session.stats().injection.cumulativeTopicBytes, 30_000);
    assert.equal(session.stats().injection.budgetExhausted, true);
    assert.equal(selector.requests.length, 5);

    // 服务端拒绝最后一条注入：退回它扣掉的 6,000 字节，sticky 标记也必须跟着清掉。
    session.recordTransientOutcome({ phase: "dropped", chars: lastMessage.content.length });
    const afterDrop = session.stats().injection;
    assert.equal(afterDrop.cumulativeTopicBytes, 24_000);
    assert.equal(afterDrop.budgetExhausted, false, "回滚后累计未满，不能继续声称预算耗尽");

    await prepareAndWait(session, "after rollback", fixture.signal);
    assert.equal(selector.requests.length, 6, "回滚后下一轮应重新调用选择器");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：被 Core 丢掉的注入主题会重新进入可选择集合", async () => {
  const fixture = await createSessionFixture("drop-resurface");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "dropped",
      description: "never sent",
      type: "feedback",
      body: "d".repeat(3_000),
    });
    const selector = createSelectorChat(JSON.stringify({ selected_memories: [saved.filename] }));
    const session = await fixture.openSession({ selectorClient: selector });

    await prepareAndWait(session, "first", fixture.signal);
    const first = session.contextMessage();
    assert.ok(first !== undefined);
    assert.match(first.content, /### topics\/dropped/);
    session.recordTransientOutcome({ phase: "dropped", chars: first.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 0);

    // 主题从未真正发出去，不能被 surfaced 永久拉黑；下一次 Run 应该还能选到它。
    await prepareAndWait(session, "second", fixture.signal);
    assert.equal(selector.requests.length, 2, "被丢弃的主题必须重新可选");
    const second = session.contextMessage();
    assert.ok(second !== undefined);
    assert.match(second.content, /### topics\/dropped/);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：渲染预算没装下的主题不算已加载，下一次 Run 还能选到", async () => {
  const fixture = await createSessionFixture("render-omitted-resurface");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = [];
    for (const [index, body] of ["a", "b", "c"].entries()) {
      saved.push(await store.save({
        name: `topic-${body}`,
        description: `topic ${index}`,
        type: "feedback",
        body: body.repeat(3_000),
      }));
    }
    const selector = createSelectorChat(JSON.stringify({
      selected_memories: saved.map((topic) => topic.filename),
    }));
    const session = await fixture.openSession({ selectorClient: selector });

    await prepareAndWait(session, "first", fixture.signal);
    const message = session.contextMessage();
    assert.ok(message !== undefined);
    assert.ok(message.content.includes(`### ${saved[0].filename}`));
    assert.ok(!message.content.includes(`### ${saved[2].filename}`), "第三个主题超出单条 8KB 预算");
    session.recordTransientOutcome({ phase: "consumed", chars: message.content.length });

    // 第三个主题从未进入任何请求，不能被 surfaced 永久拉黑；
    // 前两个已经发送过，不能重复注入。
    await prepareAndWait(session, "second", fixture.signal);
    const next = session.contextMessage();
    assert.ok(next !== undefined);
    assert.ok(next.content.includes(`### ${saved[2].filename}`), "未被渲染的主题应重新可选");
    assert.ok(!next.content.includes(`### ${saved[0].filename}`), "已发送过的主题不应重复注入");
    assert.ok(!next.content.includes(`### ${saved[1].filename}`), "已发送过的主题不应重复注入");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：同名主题按实际消费的版本去重，回滚新版保留旧版记录", async () => {
  const fixture = await createSessionFixture("updated-recall");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const topic = { name: "db-rule", type: "feedback", description: "Database testing" };
    const { filename } = await store.save({ ...topic, body: "db-alpha" });
    const selector = createSelectorChat(JSON.stringify({ selected_memories: [filename] }));
    const session = await fixture.openSession({ selectorClient: selector });
    const recall = () => prepareAndWait(session, "还记得测试规则吗？", fixture.signal);

    await recall();
    const first = session.contextAttachments()[0];
    assert.match(first.content, /db-alpha/);
    session.recordTransientOutcome({ phase: "consumed", chars: first.content.length });
    await recall();
    assert.equal(selector.requests.length, 1, "版本未变时不重复选择");

    await store.save({ ...topic, filename, body: "db-bravo" });
    await recall();
    const updated = session.contextAttachments()[0];
    assert.match(updated.content, /db-bravo/);
    assert.doesNotMatch(updated.content, /db-alpha/);
    assert.notEqual(updated.revision, first.revision);
    session.recordTransientOutcome({ phase: "consumed", chars: updated.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 16);
    session.recordTransientOutcome({ phase: "dropped", chars: updated.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 8);
    assert.deepEqual(session.stats().injection.sentFiles, [filename]);

    await recall();
    // 选择完成后、组装请求前又改写，去重必须以实际读到的正文为准。
    await store.save({ ...topic, filename, body: "db-delta" });
    const retry = session.contextMessage();
    assert.match(retry.content, /db-delta/);
    session.recordTransientOutcome({ phase: "consumed", chars: retry.content.length });
    await recall();
    assert.equal(selector.requests.length, 3);
    assert.equal(session.stats().injection.cumulativeTopicBytes, 16);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：A→B→A 重新召回 A 但只扣 A+B，回滚回切后仍以 B 去重", async () => {
  const fixture = await createSessionFixture("revision-revisit");
  try {
    const filename = "topics/testing.md";
    const selector = createSelectorChat(JSON.stringify({ selected_memories: [filename] }));
    const session = await fixture.openSession({ selectorClient: selector });
    const recall = async (body) => {
      await putTopic(fixture.memoryDir, filename, { body });
      await prepareAndWait(session, "上次的测试命令是什么？", fixture.signal);
      return session.contextAttachments()[0]?.content ?? "";
    };
    const consume = async (body) => {
      const content = await recall(body);
      assert.ok(content.includes(body), body);
      session.recordTransientOutcome({ phase: "consumed", chars: content.length });
      return content.length;
    };

    await consume("test-alpha");
    await consume("test-beta");
    const chars = await consume("test-alpha");
    assert.equal(session.stats().injection.cumulativeTopicBytes, 19);
    session.recordTransientOutcome({ phase: "dropped", chars });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 19);
    assert.doesNotMatch(await recall("test-beta"), /test-beta/);
    assert.equal(selector.requests.length, 3);

    await consume("test-alpha");
    assert.doesNotMatch(await recall("test-alpha"), /test-alpha/);
    assert.equal(selector.requests.length, 4);
    assert.equal(session.stats().injection.cumulativeTopicBytes, 19);
    assert.deepEqual(session.stats().injection.sentFiles, [filename]);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：先发后被拒只回退 pending 主题，不清掉更早成功发送的 surfaced", async () => {
  const fixture = await createSessionFixture("refund-surfaced");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const alpha = await store.save({
      name: "alpha",
      description: "first",
      type: "feedback",
      body: "a".repeat(3_000),
    });
    const beta = await store.save({
      name: "beta",
      description: "second",
      type: "feedback",
      body: "b".repeat(3_000),
    });
    const selections = [[alpha.filename], [beta.filename], [alpha.filename, beta.filename]];
    let turn = 0;
    const selector = createSelectorChat(() => JSON.stringify({
      selected_memories: selections[Math.min(turn++, selections.length - 1)],
    }));
    const session = await fixture.openSession({ selectorClient: selector });

    // Run 1：alpha 真正发送成功，应保持 surfaced。
    await prepareAndWait(session, "first", fixture.signal);
    const first = session.contextMessage();
    assert.ok(first !== undefined);
    session.recordTransientOutcome({ phase: "consumed", chars: first.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 3_000);

    // Run 2：beta 先发后被服务端拒绝，只回退 beta；alpha 的成功记录不受影响。
    await prepareAndWait(session, "second", fixture.signal);
    const second = session.contextMessage();
    assert.ok(second !== undefined);
    session.recordTransientOutcome({ phase: "consumed", chars: second.content.length });
    session.recordTransientOutcome({ phase: "dropped", chars: second.content.length });
    assert.equal(session.stats().injection.cumulativeTopicBytes, 3_000);
    assert.equal(session.stats().injection.budgetExhausted, false);

    // Run 3：选择器又给了 alpha+beta。alpha 已成功发送过，仍应被 alreadySurfaced 过滤；
    // beta 被回退过，应重新可选。若实现清掉了整个 surfaced，alpha 会错误地再次注入。
    await prepareAndWait(session, "third", fixture.signal);
    const third = session.contextMessage();
    assert.ok(third !== undefined);
    assert.match(third.content, /### topics\/beta/);
    assert.doesNotMatch(third.content, /### topics\/alpha/);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：剩余额度装不下新主题时 budgetExhausted 为 true，即使累计还没到 32KB", async () => {
  const fixture = await createSessionFixture("remaining-budget");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const filenames = [];
    for (let index = 0; index < 15; index += 1) {
      const saved = await store.save({
        name: `part-${String(index).padStart(2, "0")}`,
        description: "partial budget",
        type: "feedback",
        body: "z".repeat(3_000),
      });
      filenames.push(saved.filename);
    }
    let turn = 0;
    const selector = createSelectorChat(() => {
      const start = turn * 3;
      turn++;
      return JSON.stringify({ selected_memories: filenames.slice(start, start + 3) });
    });
    const session = await fixture.openSession({ selectorClient: selector });

    // 5 轮 × 每轮 2 个 3,000 字节主题 = 30,000；第 5 轮剩余 6,400，第三个主题已经装不下。
    for (let run = 0; run < 5; run += 1) {
      await prepareAndWait(session, `task ${run}`, fixture.signal);
      const message = session.contextMessage();
      assert.ok(message !== undefined);
      session.recordTransientOutcome({ phase: "consumed", chars: message.content.length });
    }
    const stats = session.stats().injection;
    assert.equal(stats.cumulativeTopicBytes, 30_000);
    assert.ok(stats.cumulativeTopicBytes < 32_000);
    assert.equal(stats.budgetExhausted, true, "有主题因剩余额度不足被省略时必须标记预算耗尽");

    // 预算耗尽后下一轮不再调用选择器，避免白花选择 token 并把新文件标成 surfaced。
    await prepareAndWait(session, "task 5", fixture.signal);
    assert.equal(selector.requests.length, 5, "budgetExhausted 后不应再调用选择器");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：同一 Run 内未知/外部代数变更时 afterRun 跳过抽取；下一 Run 仍可注入", async () => {
  const fixture = await createSessionFixture("same-run-generation");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const forgotten = await store.save({
      name: "forget-in-run",
      description: "deleted during the run",
      type: "feedback",
      body: "must not be extracted back\n",
    });
    let nextTopic;
    const selector = createSelectorChat(() => JSON.stringify({
      selected_memories: nextTopic === undefined ? [] : [nextTopic.filename],
    }));
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ selectorClient: selector, extractorClient: extractor });

    session.beginRun("remember this, then something else changes it");
    // 绕过 MemorySession 主工具的代数变化（外部/未知来源）：安全起见不给抽取机会。
    await store.forget(forgotten.filename);
    await session.afterRun({ replies: [finalReply("noted")], failed: false, cancelled: false });
    await session.flush(1_000);

    assert.equal(extractor.requests.length, 0, "Run 中发生过用户变更时不能启动 Extractor");
    assert.equal(session.stats().extraction.runs, 0);
    assert.ok(session.stats().extraction.skipped >= 1);

    // 下一个 Run 仍能正常选择/注入新记忆；跳过抽取不是永久关闭。
    nextTopic = await store.save({
      name: "next-run-topic",
      description: "still selectable",
      type: "feedback",
      body: "next run body\n",
    });
    session.beginRun("remember the next thing");
    await prepareAndWait(session, "remember the next thing", fixture.signal);
    const message = session.contextMessage();
    assert.ok(message !== undefined);
    assert.match(message.content, /### topics\/next-run-topic/);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：skipReasons 按原因计数，skipped 总数不丢", async () => {
  const fixture = await createSessionFixture("skip-reasons");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const session = await fixture.openSession();
    const run = async (task, replies, extras = {}) => {
      session.beginRun(task);
      await session.afterRun({ replies, failed: false, cancelled: false, ...extras });
    };

    await run("", []);
    await run("hi", [finalReply("hello")]);
    await run("fix the failing test", [finalReply("guess")], { failed: true });

    session.beginRun("remember cancelled");
    await session.afterRun({ replies: [], failed: false, cancelled: true });

    session.beginRun("remember external change");
    await store.save({ name: "external", description: "outside the session", type: "user", body: "x\n" });
    await session.afterRun({ replies: [finalReply("Noted.")], failed: false, cancelled: false });

    const saveCall = {
      id: "save-direct",
      type: "function",
      function: { name: "memory_save", arguments: "{}" },
    };
    session.beginRun("remember direct write");
    session.recordToolResult(
      saveCall,
      "Saved memory topics/direct.md (created: true, updated: false, indexUpdated: true).",
      false,
    );
    await session.afterRun({ replies: [finalReply("Saved.")], failed: false, cancelled: false });

    session.beginRun("remember after flush budget");
    session.stopScheduling = true;
    await session.afterRun({ replies: [finalReply("Noted.")], failed: false, cancelled: false });

    await session.flush(100);
    const extraction = session.stats().extraction;
    assert.equal(extraction.skipped, 7);
    assert.equal(extraction.started, 0, "被 gate 拒绝的 Run 不能显示成已启动抽取");
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.incomplete, 0);
    assert.equal(extraction.inFlight, false);
    assert.deepEqual(extraction.outcomes, { saved: 0, done: 0, other: 0 });
    assert.deepEqual(extraction.skipReasons, {
      "no-content": 1,
      "trivial": 1,
      "failed-no-signal": 1,
      "direct-writes-only": 1,
      "generation-changed": 1,
      "budget": 1,
      "cancelled": 1,
      "persist-failed": 0,
      "outbox-full": 0,
    });
  } finally {
    await fixture.cleanup();
  }
});


test("会话：同一 Run 内主 Agent save 只抑制该文件重复，仍抽取其他信息", async () => {
  const fixture = await createSessionFixture("same-run-save");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember the testing rule and inspect the cache");
    const registry = new ToolRegistry(session.createMainTools());
    const saved = await registry.executeWithStatus({
      id: "save-in-run",
      type: "function",
      function: {
        name: "memory_save",
        arguments: JSON.stringify({
          name: "testing rule",
          description: "always use a real database",
          type: "feedback",
          body: "Integration tests must use the real database.\n",
          filename: "topics/direct-save.md",
        }),
      },
    });
    assert.equal(saved.isError, false);
    const afterSave = session.stats().ops.main;
    assert.deepEqual(afterSave, {
      save: 1,
      forget: 0,
      failures: 0,
      noops: 0,
      files: ["topics/direct-save.md"],
    });

    await session.afterRun({
      replies: [finalReply("Saved the rule, and also learned that the cache stays disabled in tests.")],
      failed: false,
      cancelled: false,
    });
    await session.waitForIdle(20_000);
    await session.flush(1_000);

    assert.equal(
      extractor.requests.length,
      1,
      `主 Agent save 不应跳过整轮抽取 (${JSON.stringify(session.stats().extraction.skipReasons)} pending=${session.stats().outbox.pending} claimed=${session.stats().outbox.claimed})`,
    );
    assert.equal(session.stats().extraction.runs, 1);
    const prompt = extractor.requests[0].messages.at(-1).content;
    assert.match(prompt, /topics\/direct-save\.md/, "已保存文件必须出现在 directWrites");
    assert.match(prompt, /cache stays disabled in tests/, "本轮其他信息仍要交给 Extractor");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：精确重复 save 记 noops，不算新的写入也不进 files", async () => {
  const fixture = await createSessionFixture("duplicate-save-noop");
  try {
    const session = await fixture.openSession();
    const registry = new ToolRegistry(session.createMainTools());
    const input = {
      name: "stable rule",
      description: "same content twice",
      type: "feedback",
      body: "Use the real database.\n",
      filename: "topics/stable.md",
    };
    const first = await registry.executeWithStatus({
      id: "save-first",
      type: "function",
      function: { name: "memory_save", arguments: JSON.stringify(input) },
    });
    assert.equal(first.isError, false);
    assert.match(first.content, /unchanged: false/);
    const second = await registry.executeWithStatus({
      id: "save-second",
      type: "function",
      function: { name: "memory_save", arguments: JSON.stringify(input) },
    });
    assert.equal(second.isError, false);
    assert.match(second.content, /unchanged: true/);
    assert.deepEqual(session.stats().ops.main, {
      save: 1,
      forget: 0,
      failures: 0,
      noops: 1,
      files: ["topics/stable.md"],
    });
  } finally {
    await fixture.cleanup();
  }
});

test("会话：ops.extractor 记录 Extractor 的 save/forget 与逻辑文件名", async () => {
  const fixture = await createSessionFixture("extractor-ops");
  try {
    const extractor = createScriptedChat([
      callTool("extractor-save", "memory_save", {
        name: "extractor rule",
        description: "saved by extractor",
        type: "feedback",
        body: "Extractor wrote this.\n",
        filename: "topics/extractor-rule.md",
      }),
      finalReply("DONE"),
    ]);
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember that the extractor can save this");
    await session.afterRun({
      replies: [finalReply("Noted the extractor rule and other useful context.")],
      failed: false,
      cancelled: false,
    });
    await session.flush(1_000);

    assert.equal(extractor.requests.length, 2);
    assert.deepEqual(session.stats().ops.extractor, {
      save: 1,
      forget: 0,
      failures: 0,
      noops: 0,
      files: ["topics/extractor-rule.md"],
    });
    assert.deepEqual(session.stats().extraction.outcomes, { saved: 1, done: 0, other: 0 });
  } finally {
    await fixture.cleanup();
  }
});

test("会话：无效果 forget 计 noops，不算 forget 成功也不进 files", async () => {
  const fixture = await createSessionFixture("ops-noop-forget");
  try {
    const extractor = createScriptedChat([
      callTool("noop-forget", "memory_forget", { filename: "topics/missing.md" }),
      finalReply("DONE"),
    ]);
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("forget a memory that does not exist");
    await session.afterRun({
      replies: [finalReply("Noted the no-op forget and other useful context.")],
      failed: false,
      cancelled: false,
    });
    await session.flush(1_000);

    assert.deepEqual(session.stats().ops.extractor, {
      save: 0,
      forget: 0,
      failures: 0,
      noops: 1,
      files: [],
    });
    assert.deepEqual(session.stats().extraction.outcomes, { saved: 0, done: 0, other: 1 });
  } finally {
    await fixture.cleanup();
  }
});

test("会话：ops 失败只计 failures，不把失败当成成功 save", async () => {
  const fixture = await createSessionFixture("ops-failure");
  try {
    const session = await fixture.openSession();
    session.beginRun("attempt an invalid memory save");
    const registry = new ToolRegistry(session.createMainTools());
    const result = await registry.executeWithStatus({
      id: "bad-save",
      type: "function",
      function: {
        name: "memory_save",
        arguments: JSON.stringify({
          name: "bad",
          description: "bad type",
          type: "not-a-type",
          body: "x\n",
          filename: "topics/bad.md",
        }),
      },
    });
    assert.equal(result.isError, true);
    assert.deepEqual(session.stats().ops.main, {
      save: 0,
      forget: 0,
      failures: 1,
      noops: 0,
      files: [],
    });
  } finally {
    await fixture.cleanup();
  }
});


test("会话：同一 Run 内主 Agent forget 是破坏性变更，afterRun 跳过整轮抽取", async () => {
  const fixture = await createSessionFixture("same-run-forget-tool");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const forgotten = await store.save({
      name: "forget-via-tool",
      description: "deleted through the memory tool",
      type: "feedback",
      body: "old rule\n",
    });
    const extractor = createScriptedChat([finalReply("DONE")]);
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("forget the old rule");
    const registry = new ToolRegistry(session.createMainTools());
    // 主 Agent 删除已有主题前必须真实读过它（Spec §3.1：main 也不例外）。
    const read = await registry.executeWithStatus({
      id: "read-before-forget",
      type: "function",
      function: {
        name: "memory_read",
        arguments: JSON.stringify({ filename: forgotten.filename }),
      },
    });
    assert.equal(read.isError, false);
    const result = await registry.executeWithStatus({
      id: "forget-in-run",
      type: "function",
      function: {
        name: "memory_forget",
        arguments: JSON.stringify({ filename: forgotten.filename }),
      },
    });
    assert.equal(result.isError, false);
    assert.match(result.content, /deleted: true/);

    await session.afterRun({ replies: [finalReply("Forgot the old rule.")], failed: false, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 0, "破坏性 forget 必须跳过整轮抽取");
    assert.equal(session.stats().extraction.runs, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：排队 job 捕获旧代数，用户 forget 后不再执行、不复活记忆", async () => {
  const fixture = await createSessionFixture("pending-generation");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const original = await store.save({
      name: "pending-original",
      description: "will be forgotten",
      type: "feedback",
      body: "old\n",
    });

    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted;
    const started = new Promise((resolve) => {
      firstStarted = resolve;
    });
    let calls = 0;
    const extractor = {
      async chat() {
        calls += 1;
        if (calls === 1) {
          firstStarted();
          await firstGate;
          return { message: finalReply("DONE") };
        }
        // 旧代数 job 不应该走到模型；如果走到这里，返回一个会写盘的 tool call。
        return {
          message: callTool("stale-save", "memory_save", {
            name: "pending-resurrected",
            description: "stale journal",
            type: "feedback",
            body: "must not be written\n",
            filename: "topics/pending-resurrected.md",
          }),
        };
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });

    session.beginRun("remember the original");
    await session.afterRun({ replies: [finalReply("noted")], failed: false, cancelled: false });
    await started;

    session.beginRun("remember the pending thing");
    await session.afterRun({ replies: [finalReply("also noted")], failed: false, cancelled: false });

    // 用户在主变更之后忘记原主题；排队 job 仍然带着变更前的代数。
    await store.forget(original.filename);
    releaseFirst();
    await session.flush(5_000);

    assert.equal(calls, 1, "旧代数 job 不能再次调用模型");
    assert.ok(session.stats().outbox.stale >= 1, "旧代数 job 必须明确记 stale，而不是静默消失");
    await assert.rejects(lstat(path.join(fixture.memoryDir, "topics", "pending-resurrected.md")), {
      code: "ENOENT",
    });
    assert.doesNotMatch((await store.readIndex()).text, /pending-resurrected/);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：Ctrl+C 后立即 flush(0) 仍应用取消结果的 requests/usage", async () => {
  const fixture = await createSessionFixture("abort-grace-usage");
  try {
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const extractor = {
      async chat(_messages, _tools, options = {}) {
        signalStarted();
        await new Promise((resolve) => {
          const signal = options.signal;
          const onAbort = () => resolve();
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
        // 取消后仍返回一条带 usage 的响应：Agent 会记录用量，然后因取消停在检查点。
        return {
          message: finalReply("DONE"),
          usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 },
        };
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember something before immediate cancel");
    await session.afterRun({
      replies: [finalReply("Noted this and other useful context.")],
      failed: false,
      cancelled: false,
    });
    await started;

    fixture.controller.abort(new Error("ctrl-c"));
    // 不提前等：立即 abort + grace，仍要落账已经发生的请求/usage。
    await session.flush(0);

    const extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.runs, 0);
    assert.equal(extraction.failed, 0);
    assert.ok(extraction.requests >= 1, "取消前的请求数仍要记录");
    assert.ok(extraction.usage.totalTokens >= 8, "取消前已报告的 usage 仍要记录");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：无 flush 的会话 abort 后，排队 job 仍保留在磁盘", async () => {
  const fixture = await createSessionFixture("abort-no-flush-coalesced");
  try {
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const extractor = {
      async chat(_messages, _tools, options = {}) {
        signalStarted();
        await new Promise((_, reject) => {
          const signal = options.signal;
          if (signal === undefined) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember the first thing");
    await session.afterRun({ replies: [finalReply("Noted first context.")], failed: false, cancelled: false });
    await started;
    session.beginRun("remember the queued thing");
    await session.afterRun({ replies: [finalReply("Noted queued context.")], failed: false, cancelled: false });

    fixture.controller.abort(new Error("ctrl-c"));
    const deadline = Date.now() + 2_000;
    while (session.stats().extraction.inFlight && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.skipReasons.coalesced, undefined, "不再有 latest-only 覆盖删除");
    assert.ok(session.stats().outbox.pending >= 1, "排队 job 必须已持久化，不能随 abort 消失");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：reset 保留 skipReasons 累计，skipped 与 reasons 之和保持一致", async () => {
  const fixture = await createSessionFixture("reset-skip-coherence");
  try {
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const extractor = {
      async chat(_messages, _tools, options = {}) {
        signalStarted();
        await new Promise((_, reject) => {
          const signal = options.signal;
          if (signal === undefined) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember the first thing");
    await session.afterRun({ replies: [finalReply("Noted first context.")], failed: false, cancelled: false });
    await started;
    session.beginRun("remember the queued thing");
    await session.afterRun({ replies: [finalReply("Noted queued context.")], failed: false, cancelled: false });

    session.resetSession();
    await session.waitForIdle(2_000);

    const extraction = session.stats().extraction;
    const reasonTotal = Object.values(extraction.skipReasons).reduce((sum, count) => sum + count, 0);
    assert.equal(extraction.skipped, reasonTotal, "skipped 不能大于所有 reason 之和");
    assert.equal(extraction.skipReasons.coalesced, undefined);
    assert.ok(session.stats().outbox.pending >= 1, "reset 不能删除已持久化的排队 job");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：会话 abort 后抽取计 cancelled，不计 failed/completed/runs", async () => {
  const fixture = await createSessionFixture("session-abort-extraction");
  try {
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const extractor = {
      async chat(_messages, _tools, options = {}) {
        signalStarted();
        await new Promise((_, reject) => {
          const signal = options.signal;
          if (signal === undefined) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember something before cancel");
    await session.afterRun({
      replies: [finalReply("Noted this and other useful context.")],
      failed: false,
      cancelled: false,
    });
    await started;

    fixture.controller.abort(new Error("ctrl-c"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    let extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.runs, 0);
    assert.equal(extraction.failed, 0);
    assert.equal(extraction.failures, 0);
    assert.deepEqual(extraction.outcomes, { saved: 0, done: 0, other: 0 });

    // flush 不能把同一个任务再算一次 cancelled。
    await session.flush(0);
    await session.flush(0);
    extraction = session.stats().extraction;
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.failed, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：三个 Run 的 job 都保留，abort 不删除排队任务", async () => {
  const fixture = await createSessionFixture("coalesced-extraction");
  try {
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const extractor = {
      async chat(_messages, _tools, options = {}) {
        signalStarted();
        await new Promise((_, reject) => {
          const signal = options.signal;
          if (signal === undefined) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });

    session.beginRun("remember the first useful thing");
    await session.afterRun({
      replies: [finalReply("Noted the first useful thing and more.")],
      failed: false,
      cancelled: false,
    });
    await started;

    session.beginRun("remember the second useful thing");
    await session.afterRun({
      replies: [finalReply("Noted the second useful thing and more.")],
      failed: false,
      cancelled: false,
    });
    session.beginRun("remember the third useful thing");
    await session.afterRun({
      replies: [finalReply("Noted the third useful thing and more.")],
      failed: false,
      cancelled: false,
    });

    await session.flush(0);
    const extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.skipReasons.coalesced, undefined, "不再有 latest-only 覆盖删除");
    assert.ok(session.stats().outbox.pending >= 2, "后两个 Run 的 job 必须仍在磁盘上排队");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：flush 超时后 started 可见但 completed=0，并记 cancelled/incomplete", async () => {
  const fixture = await createSessionFixture("flush-grace");
  try {
    // 故意忽略 abort signal 的慢抽取：由测试显式放行，不依赖墙钟。
    const gate = slowExtractorGate(callTool("late-save", "memory_save", {
      name: "late",
      description: "late write",
      type: "feedback",
      body: "late body\n",
      filename: "topics/late.md",
    }));
    const session = await fixture.openSession({ extractorClient: gate.client });
    session.beginRun("remember a slow extraction");
    await session.afterRun({
      replies: [finalReply("Noted the slow extraction and other useful context.")],
      failed: false,
      cancelled: false,
    });
    // 等抽取真的开始再 flush：否则「它还在飞」这个前提本身就不成立。
    await gate.waitUntilEntered();

    await session.flush(1_000);
    // flush 必须在 grace 到期后返回，而不是一直等到抽取自己结束（它还被 latch 挂着）。
    assert.equal(session.stats().extraction.inFlight, true, "被 latch 挂住的抽取仍在飞");
    let extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.completed, 0);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.incomplete, 1);
    assert.equal(extraction.inFlight, true);

    // 第二次 flush 不能把同一任务的 incomplete 再算一次。
    await session.flush(1_000);
    extraction = session.stats().extraction;
    assert.equal(extraction.incomplete, 1, "同一个任务只记一次 incomplete");

    // 任务忽略 abort，之后才结算：finalized 之后的结果不能再改统计。
    // 用 latch 放行而不是睡固定时长：等的是「它真的结算了」，不是「大概够久了」。
    gate.release();
    await session.waitForIdle(15_000);
    extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.completed, 0, "被 flush 关闭的任务晚到结果不能算 completed");
    assert.equal(extraction.runs, 0);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.incomplete, 1);
    assert.equal(extraction.inFlight, false);
    assert.equal(session.stats().ops.extractor.save, 0, "finalized 之后晚到的 ops 不能再记账");
  } finally {
    await fixture.cleanup();
  }
});

test("会话：resetSession 重新打开已 finalize 的抽取，旧任务晚到不覆盖新任务", async () => {
  const fixture = await createSessionFixture("reset-finalized");
  try {
    let slow = true;
    // 第一次调用挂住，直到测试显式放行；不依赖 3 秒墙钟。
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    let calls = 0;
    const extractor = {
      async chat() {
        calls += 1;
        if (slow && calls === 1) {
          entered();
          await gate;
        }
        return { message: finalReply("DONE") };
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember the old slow extraction");
    await session.afterRun({ replies: [finalReply("Noted old context.")], failed: false, cancelled: false });
    await enteredPromise;
    await session.flush(1_000);
    assert.equal(session.stats().extraction.incomplete, 1);
    assert.equal(session.stats().extraction.inFlight, true);

    slow = false;
    session.resetSession();
    // 旧任务忽略 abort，仍在跑；先让它真正结算，再启动新任务（单飞行）。
    release();
    await session.waitForIdle(15_000);
    session.beginRun("remember the new extraction");
    await session.afterRun({ replies: [finalReply("Noted new context.")], failed: false, cancelled: false });
    await session.flush(1_000);

    const extraction = session.stats().extraction;
    assert.equal(extraction.started, 2);
    assert.equal(extraction.completed, 1, "reset 后新任务应正常完成");
    assert.equal(extraction.runs, 1);
    assert.equal(extraction.cancelled, 1);
    assert.equal(extraction.incomplete, 1);
    assert.equal(extraction.inFlight, false);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：抽取客户端抛错时记录 started/completed/failed/unknown", async () => {
  const fixture = await createSessionFixture("extractor-failure");
  try {
    const extractor = {
      async chat() {
        throw new Error("extractor boom");
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });
    session.beginRun("remember something worth extracting");
    await session.afterRun({
      replies: [finalReply("Noted this and other useful context.")],
      failed: false,
      cancelled: false,
    });
    await session.flush(1_000);

    const extraction = session.stats().extraction;
    assert.equal(extraction.started, 1);
    assert.equal(extraction.completed, 1);
    assert.equal(extraction.failed, 1);
    assert.equal(extraction.failures, 1);
    assert.ok(extraction.unknown >= 1, "失败请求的 usage 必须记 unknown，而不是 0");
    assert.equal(extraction.inFlight, false);
  } finally {
    await fixture.cleanup();
  }
});

test("会话：Ctrl+C 后不再启动排队中的 Extractor", async () => {
  const fixture = await createSessionFixture("abort-extraction");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    let calls = 0;
    let signalFirstStarted;
    const firstStarted = new Promise((resolve) => {
      signalFirstStarted = resolve;
    });
    const extractor = {
      async chat(_messages, _tools, chatOptions = {}) {
        calls += 1;
        if (calls === 1) {
          signalFirstStarted();
          await new Promise((_, reject) => {
            const signal = chatOptions.signal;
            if (signal === undefined) {
              reject(new Error("extractor expected a signal"));
              return;
            }
            if (signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return { message: finalReply("DONE") };
      },
    };
    const session = await fixture.openSession({ extractorClient: extractor });

    session.beginRun("记住第一条约定。");
    await session.afterRun({ replies: [finalReply("好的")], failed: false, cancelled: false });
    await firstStarted;
    session.beginRun("记住第二条约定。");
    await session.afterRun({ replies: [finalReply("好的")], failed: false, cancelled: false });
    assert.equal(calls, 1, "第一轮抽取应该已经在飞");

    fixture.controller.abort(new Error("ctrl-c"));
    await session.flush(1_000);
    assert.equal(calls, 1, "取消后排队中的 Journal 不能再启动新的 Extractor");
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
    await session.afterRun({ replies: [saveReply, finalReply("Done.")], failed: false, cancelled: false });
    await settleExtraction(session);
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
    await session.afterRun({
      replies: [
        saveReply,
        callTool("shell-1", "shell", { command: "npm test" }),
        finalReply("Done."),
      ],
      failed: false,
      cancelled: false,
    });
    await settleExtraction(session);
    assert.equal(extractor.requests.length, 1);

    // 只有直接写入 + 一句 "Saved." 的确认：这不算需要再次抽取的实质内容。
    session.beginRun("记住第三条约定的内容。");
    session.recordToolResult(
      { id: "save-3", type: "function", function: { name: "memory_save", arguments: "{}" } },
      "Saved memory topics/direct-3.md (created: true, updated: false, indexUpdated: true).",
      false,
    );
    await session.afterRun({
      replies: [
        callTool("save-3", "memory_save", { filename: "topics/direct-3.md" }),
        finalReply("Saved."),
      ],
      failed: false,
      cancelled: false,
    });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 1, "\"Saved.\" 只是直接写入的确认，不应触发抽取");
    assert.equal(session.stats().extraction.skipped, 2);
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
    await session.afterRun({ replies: [finalReply("我猜是缓存问题。")], failed: true, cancelled: false });
    await session.flush(1_000);
    assert.equal(extractor.requests.length, 0, "没有记忆信号的失败 Run 不应抽取");

    session.beginRun("以后不要 mock 数据库。");
    await session.afterRun({ replies: [finalReply("ASSISTANT-GUESS")], failed: true, cancelled: false });
    await settleExtraction(session);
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

test("附件通道：8KB 渲染预算没装下的主题不占 32KB 额度", async () => {
  const fixture = await createSessionFixture("attachment-quota");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const filenames = [];
    // 每个主题约 3,500 字节：单轮 8KB 渲染预算只装得下两个。
    const bodyBytes = 3_500;
    for (let index = 0; index < 3; index += 1) {
      const saved = await store.save({
        name: `part-${index}`,
        description: "part",
        type: "feedback",
        body: "y".repeat(bodyBytes),
      });
      filenames.push(saved.filename);
    }
    const selector = createSelectorChat(JSON.stringify({ selected_memories: filenames }));
    const session = await fixture.openSession({ selectorClient: selector });

    await prepareAndWait(session, "task", fixture.signal);
    const attachments = session.contextAttachments();
    assert.equal(attachments.length, 1, "整条记忆上下文是一个附件");
    const rendered = attachments[0].content;
    const included = filenames.filter((filename) => rendered.includes(`### ${filename}`));
    const omitted = filenames.filter((filename) => !rendered.includes(`### ${filename}`));
    assert.ok(included.length >= 1 && omitted.length >= 1, "8KB 预算必须真的挤掉了一部分主题");

    session.recordTransientOutcome({ phase: "consumed", chars: rendered.length });
    const stats = session.stats().injection;
    // 只有真正渲染进请求的主题才占额度：被挤掉的那份不能算已发送。
    const expected = included.length * bodyBytes;
    assert.ok(stats.cumulativeTopicBytes <= expected,
      `额度只能算实际发送的主题（${stats.cumulativeTopicBytes} > ${expected}）`);
    assert.ok(stats.cumulativeTopicBytes < filenames.length * bodyBytes, "被挤掉的主题不能计入额度");
  } finally {
    await fixture.cleanup();
  }
});

/** 审阅写入不阻塞抽取/退出：只在测试里等真实记录出现，最多 2 秒。 */
async function waitForReviewRecord(session, count) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const state = await session.reviewState().catch(() => undefined);
    if (state !== undefined && state.records.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`review record ${count} did not settle in time`);
}

test("审阅游标：skip 推进 skipped-no-evidence，连续且损坏状态不静默重置", async () => {
  const fixture = await createSessionFixture("review-cursor");
  try {
    const session = await fixture.openSession();
    session.beginRun("hi");
    await session.afterRun({ replies: [finalReply("hello")], failed: false, cancelled: false });
    await settleExtraction(session);
    await waitForReviewRecord(session, 1);
    const first = await session.reviewState();
    assert.equal(first.records.length, 1);
    assert.equal(first.records[0].status, "skipped-no-evidence");
    assert.ok(first.settledThrough !== null);

    session.beginRun("hi again");
    await session.afterRun({ replies: [finalReply("hello")], failed: false, cancelled: false });
    await settleExtraction(session);
    await waitForReviewRecord(session, 2);
    const second = await session.reviewState();
    assert.equal(second.records.length, 2);
    assert.equal(second.counts.skippedNoEvidence, 2);

    await assert.rejects(
      session.settleReview({ fromExclusive: null, through: "wrong", status: "reviewed" }),
      /not continuous/,
    );
    const stateFile = path.join(fixture.memoryDir, ".memory-review-no-history.json");
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    raw.records = [];
    await writeFile(stateFile, JSON.stringify(raw), "utf8");
    const fresh = await fixture.openSession();
    await assert.rejects(fresh.reviewState(), /corrupt/);
  } finally {
    await fixture.cleanup();
  }
});

test("审阅游标：抽取真正成功后才推进 reviewed，成功记录只写一次", async () => {
  const fixture = await createSessionFixture("review-reviewed");
  try {
    const session = await fixture.openSession();
    // 让本轮产生可抽取的真实证据，避免落进 skipped-no-evidence 分支。
    session.beginRun("记住：提交前先跑 typecheck");
    await session.afterRun({
      replies: [finalReply("好的，以后提交前先跑 typecheck。")],
      failed: false,
      cancelled: false,
    });
    await settleExtraction(session);
    await waitForReviewRecord(session, 1);
    const state = await session.reviewState();
    assert.equal(state.records.length, 1, "一次成功抽取只推进一次");
    assert.equal(state.records[0].status, "reviewed");
    assert.equal(state.counts.reviewed, 1);
    assert.equal(state.counts.skippedNoEvidence, 0);
    assert.ok(state.settledThrough !== null);
  } finally {
    await fixture.cleanup();
  }
});

/* -------------------------------- 异步预取 -------------------------------- */

test("预取：普通任务不等待选择器，结果在请求边界才交付", async () => {
  const fixture = await createSessionFixture("prefetch-no-block");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "异步主题",
      description: "async prefetch topic",
      type: "feedback",
      body: "只应在请求边界出现。\n",
    });
    const selector = createSelectorChat(
      JSON.stringify({ selected_memories: [saved.filename] }),
      { awaitGate: true, gate },
    );
    const session = await fixture.openSession({ selectorClient: selector });

    // prepareRun 立即返回：选择器还挂在 gate 上，普通任务照样能先发请求。
    await session.prepareRun("普通任务", fixture.signal);
    await selector.entered;
    assert.equal(selector.requests.length, 1, "预取已经启动");
    // 索引是常驻的；这里只关心选中的主题正文有没有提前进入请求。
    assert.doesNotMatch(session.contextMessage()?.content ?? "", /### topics\//);

    release();
    await session.waitForPrefetch();
    const message = session.contextMessage();
    assert.ok(message !== undefined, "就绪后下一次请求边界才交付");
    assert.ok(message.content.includes(`### ${saved.filename}`));

    const stats = session.stats().selection;
    assert.equal(stats.prefetchStarted, 1);
    assert.equal(stats.prefetchDelivered, 1);
    assert.equal(stats.prefetchCancelled, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("预取：显式依赖记忆时最多等 2 秒，到期不取消主任务", async () => {
  const fixture = await createSessionFixture("prefetch-explicit");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "显式主题",
      description: "explicit recall topic",
      type: "feedback",
      body: "明确回忆才等。\n",
    });
    const selector = createSelectorChat(
      JSON.stringify({ selected_memories: [saved.filename] }),
      { awaitGate: true, gate },
    );
    const session = await fixture.openSession({
      selectorClient: selector,
      prefetchTiming: { totalDeadlineMs: 400, explicitWaitMs: 120, fallbackReserveMs: 20 },
    });

    await session.prepareRun("回忆一下显式主题", fixture.signal);
    await selector.entered;
    const started = Date.now();
    const delivered = await session.waitForPrefetch();
    const elapsed = Date.now() - started;
    assert.equal(delivered, false, "到期仍未就绪时明确返回 false");
    assert.ok(elapsed >= 100 && elapsed < 350, `等待应接近 120ms，实际 ${elapsed}ms`);
    // 等待没有取消预取：结果仍可在后续请求边界交付。
    release();
    await session.waitForPrefetch();
    const message = session.contextMessage();
    assert.ok(message !== undefined);
    assert.ok(message.content.includes(`### ${saved.filename}`));
    const stats = session.stats().selection;
    assert.ok(stats.prefetchWaitedMs >= 100);
    assert.equal(stats.prefetchDelivered, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("预取：总期限到达后不再交付，词法兜底仍在期限内可用", async () => {
  const fixture = await createSessionFixture("prefetch-deadline");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "期限主题",
      description: "deadline topic",
      type: "feedback",
      body: "不应超过总期限交付。\n",
    });
    // 客户端同步占住事件循环超过总期限：宿主计时器到期后，结果即便返回也不能交付。
    const late = createSelectorChat(
      JSON.stringify({ selected_memories: [saved.filename] }),
      { syncBlockMs: 260 },
    );
    const session = await fixture.openSession({
      selectorClient: late,
      prefetchTiming: { totalDeadlineMs: 200, explicitWaitMs: 1_000, fallbackReserveMs: 20 },
    });
    await session.prepareRun("期限任务", fixture.signal);
    await late.entered;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.doesNotMatch(session.contextMessage()?.content ?? "", /### topics\//, "期限到达后不能交付迟到结果");
    assert.equal(session.stats().selection.prefetchTimedOut, 1);

    // 词法兜底在剩余预算内完成：选择器失败（非取消）时仍能给出候选。
    const failing = createSelectorChat("{}", { throwError: new Error("selector down") });
    const second = await fixture.openSession({
      selectorClient: failing,
      prefetchTiming: { totalDeadlineMs: 2_000, explicitWaitMs: 2_000, fallbackReserveMs: 50 },
    });
    await second.prepareRun("期限主题怎么处理", fixture.signal);
    assert.equal(await second.waitForPrefetch(), true, "兜底结果应在期限内交付");
    const message = second.contextMessage();
    assert.ok(message !== undefined);
    assert.ok(message.content.includes(`### ${saved.filename}`));
    assert.equal(second.stats().selection.fallbackSelections, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("预取：取消的选择器不交付，也不触发词法兜底", async () => {
  const fixture = await createSessionFixture("prefetch-cancel");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    await store.save({
      name: "取消主题",
      description: "cancel topic",
      type: "feedback",
      body: "取消后不交付。\n",
    });
    const selector = createSelectorChat("{}", { hang: true });
    const session = await fixture.openSession({ selectorClient: selector });
    await session.prepareRun("取消任务", fixture.signal);
    await selector.entered;
    // Run 结束：预取被取消，迟到的选择器结果不得进入视图。
    await session.afterRun({ replies: [], failed: false, cancelled: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.doesNotMatch(session.contextMessage()?.content ?? "", /### topics\//, "取消后不能交付主题正文");
    const stats = session.stats().selection;
    assert.equal(stats.prefetchCancelled, 1);
    assert.equal(stats.requests, 1, "取消前已发出的选择请求仍须记账一次");
    assert.equal(stats.usage.unknown, 1, "取消时没有 usage，不能按零计费");
    assert.equal(stats.fallbackSelections, 0, "主动取消不是普通失败，不能走兜底");
    assert.equal(stats.selectedFiles.length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("预取：上一轮迟到的结果不会串进下一轮", async () => {
  const fixture = await createSessionFixture("prefetch-stale");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "旧主题",
      description: "stale topic",
      type: "feedback",
      body: "旧一轮的结果。\n",
    });
    const selector = createSelectorChat(
      JSON.stringify({ selected_memories: [saved.filename] }),
      { awaitGate: true, gate },
    );
    const session = await fixture.openSession({ selectorClient: selector });
    await session.prepareRun("第一轮", fixture.signal);
    await selector.entered;
    await session.afterRun({ replies: [], failed: false, cancelled: false });
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 新 Run 没有自己的候选：旧结果不能因为「刚好就绪」被交付。
    await session.prepareRun("第二轮", fixture.signal);
    assert.doesNotMatch(session.contextMessage()?.content ?? "", /### topics\//, "迟到结果不得串入下一轮");
    assert.equal(session.stats().selection.prefetchDelivered, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("预取：附件去重与 revision 语义保持不变", async () => {
  const fixture = await createSessionFixture("prefetch-attachment");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "附件主题",
      description: "attachment topic",
      type: "feedback",
      body: "附件正文。\n",
    });
    const selector = createSelectorChat(JSON.stringify({ selected_memories: [saved.filename] }));
    const session = await fixture.openSession({ selectorClient: selector });
    await prepareAndWait(session, "附件任务", fixture.signal);
    const first = session.contextAttachments();
    assert.equal(first.length, 1);
    assert.equal(first[0].sourceKey, "auto-memory-context");
    // 同一主题、同一 revision：附件身份稳定，重复求值不会变成新版本。
    const second = session.contextAttachments();
    assert.equal(second.length, 1);
    assert.equal(second[0].revision, first[0].revision);
    // 主题被外部改写后 revision 变化，Context Engine 据此替换旧版本。
    await putTopic(fixture.memoryDir, saved.filename, {
      name: "附件主题",
      description: "attachment topic",
      type: "feedback",
      body: "新附件正文。\n",
    });
    const third = session.contextAttachments();
    assert.equal(third.length, 1);
    assert.notEqual(third[0].revision, first[0].revision);
  } finally {
    await fixture.cleanup();
  }
});

/* --------------------------- 自动 Dream 与历史删除 --------------------------- */

/** 造一份合法的会话 JSONL 文件：内容只需通过 reader 的结构校验。 */
async function writeSessionFile(dir, sessionId, projectKey, cwd = dir) {
  const record = {
    schemaVersion: 1,
    type: "session-created",
    sessionId,
    uuid: "00000000-0000-4000-8000-000000000001",
    timestamp: "2026-01-01T00:00:00.000Z",
    runId: null,
    parentUuid: null,
    cwd,
    projectKey,
  };
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
}

/** 写一份带真实业务 Run 的同项目会话；自动 Dream 的 5 会话门槛只认这种证据。 */
async function writeDreamCandidate(dir, sessionId, projectKey, timestamp = "2026-05-01T00:00:00.000Z") {
  const created = {
    schemaVersion: 1,
    type: "session-created",
    sessionId,
    uuid: "00000000-0000-4000-8000-000000000001",
    timestamp,
    runId: null,
    parentUuid: null,
    cwd: dir,
    projectKey,
  };
  const run = {
    schemaVersion: 1,
    type: "run-started",
    sessionId,
    uuid: "00000000-0000-4000-8000-000000000002",
    timestamp,
    runId: `run-${sessionId}`,
    message: { role: "user", content: "real business task" },
    parentUuid: created.uuid,
  };
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${sessionId}.jsonl`),
    `${JSON.stringify(created)}\n${JSON.stringify(run)}\n`, "utf8");
}

/** 给自动 Dream 用例造 5 个「其他」有真实 Run 的同项目会话。 */
async function writeFiveDreamCandidates(fixture) {
  const sessionsDir = path.join(fixture.base, "sessions");
  const projectKey = projectKeyForRoot(await canonicalProjectRoot(fixture.workspace));
  for (let i = 1; i <= 5; i += 1) {
    await writeDreamCandidate(sessionsDir, sessionId(100 + i), projectKey);
  }
  return sessionsDir;
}

/** 一个合法的 UUID 会话 ID。 */
function sessionId(seed) {
  return `11111111-1111-4111-8111-${String(seed).padStart(12, "0")}`;
}

test("自动 Dream：未开启时不调度，手动 dream 不受影响", async () => {
  const fixture = await createSessionFixture("auto-dream-off");
  try {
    // 用同一份客户端分别记录「自动」与「手动」请求：关闭自动时只允许手动那一次。
    const dreamClient = createScriptedChat([finalReply("No changes.")]);
    const session = await fixture.openSession({
      selectorClient: createSelectorChat("{}"),
      extractorClient: dreamClient,
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    });
    // 先制造一条已结算审阅记录；若自动开关误开，这里就会触发一次整理。
    session.beginRun("记住：部署只在工作日窗口");
    await session.afterRun({
      replies: [finalReply("好的，以后只在工作日窗口部署。")],
      failed: false,
      cancelled: false,
    });
    await settleExtraction(session);
    // 抽取本身会用一次 extractorClient；先记下基线，再确认自动 Dream 没有额外请求。
    const baseline = dreamClient.requests.length;
    await session.waitForAutoDream(500);
    assert.equal(dreamClient.requests.length, baseline, "自动 Dream 默认关闭，不产生额外请求");
    assert.equal(session.autoDreamStats.runs, 0);

    // 手动入口仍然可用，且会产生一次整理请求。
    const outcome = await session.dream();
    assert.equal(outcome.ran, true);
    assert.equal(outcome.success, true);
  } finally {
    await fixture.cleanup();
  }
});

test("自动 Dream：有新增审阅记录时按最小间隔运行一次，且不会每轮重跑", async () => {
  const fixture = await createSessionFixture("auto-dream-run");
  try {
    let now = Date.parse("2026-06-01T00:00:00.000Z");
    const dreamClient = createScriptedChat([finalReply("No changes.")]);
    // 门槛：至少 5 个其他有真实业务 Run 的同项目会话。
    const sessionsDir = await writeFiveDreamCandidates(fixture);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: dreamClient,
      signal: fixture.signal,
      autoDream: { enabled: true, minIntervalMs: 1_000, failureBackoffMs: 60_000 },
      now: () => now,
    });
    await session.initialize();

    // 造一条已结算审阅记录：自动 Dream 必须真的看到游标才调度。
    await session.settleReview({
      fromExclusive: null,
      through: "run:1:10:1",
      status: "reviewed",
    });
    now += 5_000;
    session.beginRun("整理一下");
    await session.afterRun({ replies: [], failed: false, cancelled: false });
    await session.waitForAutoDream(5_000);

    assert.equal(session.autoDreamStats.runs, 1, "满足门槛时运行一次");
    assert.equal(dreamClient.requests.length, 1);

    // 第二轮：上次成功整理后没有新增审阅记录，不能再花请求。
    now += 5_000;
    session.beginRun("再整理一下");
    await session.afterRun({ replies: [], failed: false, cancelled: false });
    await session.waitForAutoDream(5_000);
    assert.equal(session.autoDreamStats.runs, 1, "没有新内容时不重复整理");
    assert.match(session.autoDreamStats.reason ?? "", /no new settled review range/);
  } finally {
    await fixture.cleanup();
  }
});

test("自动 Dream：少于 5 个其他真实变动会话时不运行", async () => {
  const fixture = await createSessionFixture("auto-dream-few-sessions");
  try {
    let now = Date.parse("2026-06-01T00:00:00.000Z");
    const sessionsDir = path.join(fixture.base, "sessions");
    const projectKey = projectKeyForRoot(await canonicalProjectRoot(fixture.workspace));
    // 只造 4 个真实会话：审阅记录再新也不够门槛。
    for (let i = 1; i <= 4; i += 1) {
      await writeDreamCandidate(sessionsDir, sessionId(200 + i), projectKey);
    }
    const dreamClient = createScriptedChat([finalReply("No changes.")]);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: dreamClient,
      signal: fixture.signal,
      autoDream: { enabled: true, minIntervalMs: 1_000, failureBackoffMs: 60_000 },
      now: () => now,
    });
    await session.initialize();
    await session.settleReview({ fromExclusive: null, through: "run:1:10:1", status: "reviewed" });
    now += 5_000;
    session.beginRun("整理");
    await session.afterRun({ replies: [], failed: false, cancelled: false });
    await session.waitForAutoDream(5_000);
    assert.equal(session.autoDreamStats.runs, 0);
    assert.match(session.autoDreamStats.reason ?? "", /fewer than 5 other changed sessions/);
  } finally {
    await fixture.cleanup();
  }
});

test("自动 Dream：会话目录扫描按 10 分钟节流，窗口内新增会话不重扫", async () => {
  const fixture = await createSessionFixture("auto-dream-scan-throttle");
  try {
    let now = Date.parse("2026-06-01T00:00:00.000Z");
    const sessionsDir = path.join(fixture.base, "sessions");
    const projectKey = projectKeyForRoot(await canonicalProjectRoot(fixture.workspace));
    // 起始只有 4 个真实会话：第一次评估因不足门槛跳过，但会冻结一次目录扫描。
    for (let i = 1; i <= 4; i += 1) {
      await writeDreamCandidate(sessionsDir, sessionId(200 + i), projectKey);
    }
    const dreamClient = createScriptedChat([finalReply("No changes."), finalReply("No changes.")]);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: dreamClient,
      signal: fixture.signal,
      autoDream: { enabled: true, minIntervalMs: 1_000, failureBackoffMs: 60_000 },
      now: () => now,
    });
    await session.initialize();
    const settleNextReview = async () => {
      const state = await session.reviewState();
      await session.settleReview({
        fromExclusive: state.settledThrough,
        through: `run-review-${state.records.length + 1}`,
        status: "reviewed",
      });
    };
    const trigger = async () => {
      now += 5_000;
      session.beginRun("整理");
      await session.afterRun({ replies: [], failed: false, cancelled: false });
      await session.waitForAutoDream(5_000);
    };

    await settleNextReview();
    await trigger();
    assert.equal(session.autoDreamStats.runs, 0);
    assert.match(session.autoDreamStats.reason ?? "", /fewer than 5 other changed sessions/);

    // 节流窗口内补上第 5 个会话并给出新审阅记录；扫描结果被复用，仍然认为只有 4 个。
    await writeDreamCandidate(sessionsDir, sessionId(300), projectKey);
    await settleNextReview();
    await trigger();
    assert.equal(session.autoDreamStats.runs, 0, "10 分钟节流窗口内不重扫目录");
    assert.match(session.autoDreamStats.reason ?? "", /fewer than 5 other changed sessions/);

    // 超过 10 分钟后重扫，看到第 5 个会话才真正运行。
    now += 11 * 60 * 1_000;
    await settleNextReview();
    await trigger();
    assert.equal(session.autoDreamStats.runs, 1);
    assert.equal(dreamClient.requests.length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("自动 Dream：失败后按冷却时间跳过，连续失败后暂停", async () => {
  const fixture = await createSessionFixture("auto-dream-backoff");
  try {
    let now = Date.parse("2026-06-01T00:00:00.000Z");
    const failingDream = {
      async chat() {
        throw new Error("dream client unavailable");
      },
    };
    const sessionsDir = await writeFiveDreamCandidates(fixture);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: failingDream,
      signal: fixture.signal,
      autoDream: { enabled: true, minIntervalMs: 1_000, failureBackoffMs: 60_000 },
      now: () => now,
    });
    await session.initialize();
    await session.settleReview({ fromExclusive: null, through: "run:1:10:1", status: "reviewed" });

    now += 5_000;
    session.beginRun("整理");
    await session.afterRun({ replies: [], failed: false, cancelled: false });
    await session.waitForAutoDream(5_000);
    assert.equal(session.autoDreamStats.runs, 1);
    assert.equal(session.autoDreamStats.failures, 1);

    // 冷却期内不重试：状态文件里有 lastFailureAt。
    now += 1_000;
    session.beginRun("再整理");
    await session.afterRun({ replies: [], failed: false, cancelled: false });
    await session.waitForAutoDream(5_000);
    assert.equal(session.autoDreamStats.runs, 1, "失败冷却期内不重复运行");
    assert.match(session.autoDreamStats.reason ?? "", /failure backoff|no new settled review range/);
  } finally {
    await fixture.cleanup();
  }
});

test("Dream 锁：本机已死进程留下的 .dream-lock 会被安全回收，Dream 仍能运行", async () => {
  const fixture = await createSessionFixture("dream-stale-lock");
  try {
    const memoryDir = fixture.memoryDir;
    await mkdir(memoryDir, { recursive: true });
    // 造一个本机、PID 已死（几乎不可能存在）的锁：这正是进程崩溃后留下的现场。
    const deadPid = 2_147_483_646;
    await writeFile(
      path.join(memoryDir, DREAM_LOCK_FILE),
      JSON.stringify({ token: "dead-owner", pid: deadPid, hostname: os.hostname() }),
      "utf8",
    );

    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const out = await runDream({ store, client: createScriptedChat([finalReply("No changes.")]), root: fixture.workspace });
    assert.equal(out.ran, true, `死锁应被回收后运行，实际：${out.reason ?? ""}`);
    assert.equal(out.success, true);
    // 运行结束后自己的锁也要释放干净，不能留下第二个死锁。
    await assert.rejects(() => lstat(path.join(memoryDir, DREAM_LOCK_FILE)), /ENOENT/);
  } finally {
    await fixture.cleanup();
  }
});

test("Dream 锁：本机活进程持有的 .dream-lock 不被抢占，如实报告忙碌", async () => {
  const fixture = await createSessionFixture("dream-live-lock");
  try {
    const memoryDir = fixture.memoryDir;
    await mkdir(memoryDir, { recursive: true });
    // 用本测试进程自己的 PID 冒充「活着的持有者」。
    await writeFile(
      path.join(memoryDir, DREAM_LOCK_FILE),
      JSON.stringify({ token: "live-owner", pid: process.pid, hostname: os.hostname() }),
      "utf8",
    );
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const out = await runDream({ store, client: createScriptedChat([finalReply("No changes.")]), root: fixture.workspace });
    assert.equal(out.ran, false);
    assert.equal(out.skipped, true);
    assert.match(out.reason ?? "", /another dream is running/);
    // 活锁必须原封不动留下，绝不误删。
    assert.equal((await lstat(path.join(memoryDir, DREAM_LOCK_FILE))).isFile(), true);
  } finally {
    await fixture.cleanup();
  }
});

test("Dream 锁：损坏/不可解析的 .dream-lock 不猜测、不回收，提示手动处理", async () => {
  const fixture = await createSessionFixture("dream-corrupt-lock");
  try {
    const memoryDir = fixture.memoryDir;
    await mkdir(memoryDir, { recursive: true });
    await writeFile(path.join(memoryDir, DREAM_LOCK_FILE), "{not-json", "utf8");
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const out = await runDream({ store, client: createScriptedChat([finalReply("No changes.")]), root: fixture.workspace });
    assert.equal(out.ran, false);
    assert.equal(out.skipped, true);
    assert.match(out.reason ?? "", /unreadable or malformed/);
    // 坏锁保留现场，用户可人工确认后再删。
    assert.equal((await lstat(path.join(memoryDir, DREAM_LOCK_FILE))).isFile(), true);
  } finally {
    await fixture.cleanup();
  }
});

test("Dream：会话删除登记读不出时明确失败，不把旧历史当可用来源", async () => {
  const fixture = await createSessionFixture("dream-deletion-registry-unreadable");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    // 模拟 Store 身份损坏：删除保护清单无法证明可信，Dream 不能继续读历史。
    store.sessionDeletions = async () => {
      throw new Error("retention state is invalid");
    };
    const out = await runDream({
      store,
      client: createScriptedChat([finalReply("No changes.")]),
      root: fixture.workspace,
    });
    assert.equal(out.ran, true);
    assert.equal(out.success, false);
    assert.match(out.state.lastError ?? "", /retention state is invalid/);
  } finally {
    await fixture.cleanup();
  }
});

test("Dream 历史工具：已显式删除的会话不能被搜索命中，也不能被读回", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "dream-history-"));
  const sessionsDir = await mkdtemp(path.join(os.tmpdir(), "dream-history-sessions-"));
  try {
    const projectKey = "dream-project";
    const deletedId = sessionId(11);
    const liveId = sessionId(12);
    // 两条合法会话，内容都带同一个关键词，便于区分「能搜到」与「被保护」。
    await writeSessionFile(sessionsDir, deletedId, projectKey);
    await writeSessionFile(sessionsDir, liveId, projectKey);
    const env = { AGENT_SESSION_DIR: sessionsDir };
    const tools = await createDreamHistoryTools(
      workspace, env, projectKey, undefined, [deletedId]);
    const search = tools.find((tool) => tool.name === "history_search");
    const read = tools.find((tool) => tool.name === "history_read");

    // 搜索：能命中活会话，绝不命中已删除会话。
    const searched = await search.run({ query: "session-created" }, { signal: undefined, callId: "s" });
    assert.equal(searched.isError, false);
    assert.match(searched.content, new RegExp(liveId));
    assert.doesNotMatch(searched.content, new RegExp(deletedId), "已删除会话不能被搜索命中");

    // 直接读取：活会话可读，已删除会话明确报错且不返回任何记录。
    const readLive = await read.run({ sessionId: liveId }, { signal: undefined, callId: "r1" });
    assert.equal(readLive.isError, false);
    const readDeleted = await read.run({ sessionId: deletedId }, { signal: undefined, callId: "r2" });
    assert.equal(readDeleted.isError, true);
    assert.match(readDeleted.content, /deleted and cannot be recovered/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    await rm(sessionsDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("Dream 历史工具：创建后新增删除登记，即使 JSONL 仍在也不得读取", async () => {
  await withTempDir("dream-live-deletion", async (root) => {
    const sessionsDir = path.join(root, "sessions");
    const workspace = path.join(root, "workspace");
    await mkdir(sessionsDir);
    await mkdir(workspace);
    const store = new MemoryStore(path.join(root, "memory"));
    await store.initialize();
    const id = sessionId(41);
    const projectKey = "dream-live-deletion";
    await writeSessionFile(sessionsDir, id, projectKey);
    const tools = await createDreamHistoryTools(workspace, { AGENT_SESSION_DIR: sessionsDir }, projectKey, undefined,
      async () => (await store.sessionDeletions()).map((entry) => entry.sessionId));
    const read = tools.find((tool) => tool.name === "history_read");
    const search = tools.find((tool) => tool.name === "history_search");
    const before = await store.retentionState();
    assert.equal((await read.run({ sessionId: id }, { callId: "before" })).isError, false);
    assert.equal((await store.beginSessionDeletion(id)).allowed, true);
    assert.equal((await store.retentionState()).forgetEpoch, before.forgetEpoch + 1);
    assert.match((await read.run({ sessionId: id }, { callId: "after" })).content, /deleted and cannot be recovered/);
    assert.doesNotMatch((await search.run({ query: "session-created" }, { callId: "search" })).content, new RegExp(id));
    assert.ok((await lstat(path.join(sessionsDir, id + ".jsonl"))).isFile());
  });
});

test("Dream 锁：多个竞争者回收同一失效锁时只有一个进入模型", async () => {
  const fixture = await createSessionFixture("dream-reclaim-race");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    await writeFile(path.join(fixture.memoryDir, DREAM_LOCK_FILE),
      JSON.stringify({ token: "dead-owner", pid: 2147483646, hostname: os.hostname() }));
    let entered = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const client = { chat: async () => {
      entered++;
      await gate;
      return { message: finalReply("No changes.") };
    } };
    const runs = Array.from({ length: 8 }, () => runDream({ store: new MemoryStore(fixture.memoryDir),
      client, root: fixture.workspace }));
    try {
      // 第一个 Dream 持锁等待，其余竞争者应该以忙碌结束，不得进入模型。
      await Promise.race([Promise.all(runs), new Promise((resolve) => setTimeout(resolve, 2500))]);
      assert.equal(entered, 1);
    } finally {
      release();
      await Promise.all(runs);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("显式删除会话：删除 JSONL 与 artifacts；被记忆来源引用时拒绝", async () => {
  const fixture = await createSessionFixture("forget-session");
  const sessionsDir = path.join(fixture.base, "sessions");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const projectKey = projectKeyForRoot(await canonicalProjectRoot(fixture.workspace));
    const targetId = sessionId(1);
    const otherId = sessionId(2);
    await writeSessionFile(sessionsDir, targetId, projectKey, fixture.workspace);
    await writeSessionFile(sessionsDir, otherId, projectKey, fixture.workspace);
    await mkdir(path.join(sessionsDir, targetId), { recursive: true });
    await writeFile(path.join(sessionsDir, targetId, "artifacts.txt"), "x", "utf8");

    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: createScriptedChat([finalReply("DONE")]),
      signal: fixture.signal,
    });
    await session.initialize();

    // 先让一个主题声明依赖目标会话：删除必须被拒绝，文件保持原样。
    const dependent = await store.save({
      name: "依赖主题",
      description: "depends on the target session",
      type: "project",
      body: "依赖目标会话。\n",
      sources: [targetId],
    });
    const refused = await session.forgetSession(targetId, { env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.equal(refused.deleted, false);
    assert.equal(refused.skipped, true);
    assert.match(refused.reason ?? "", /depends on this session/);
    assert.equal((await stat(path.join(sessionsDir, `${targetId}.jsonl`))).isFile(), true);

    // 删除依赖主题后可以真正删除；只删目标会话，不碰另一个会话。
    await store.forget(dependent.filename);
    // 同进程内复用一个 MemorySession 时，sessionId 不冲突；这里用一个新的实例模拟下一次操作。
    const next = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: createScriptedChat([finalReply("DONE")]),
      signal: fixture.signal,
    });
    await next.initialize();
    const deleted = await next.forgetSession(targetId, { env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.equal(deleted.deleted, true, JSON.stringify(deleted));
    await assert.rejects(() => stat(path.join(sessionsDir, `${targetId}.jsonl`)), /ENOENT/);
    await assert.rejects(() => stat(path.join(sessionsDir, targetId)), /ENOENT/);
    assert.equal((await stat(path.join(sessionsDir, `${otherId}.jsonl`))).isFile(), true);
    assert.equal((await store.sessionDeletions()).find((entry) => entry.sessionId === targetId)?.status, "complete");
  } finally {
    await fixture.cleanup();
  }
});

test("显式删除会话：当前会话或持有活锁时拒绝", async () => {
  const fixture = await createSessionFixture("forget-session-lock");
  const sessionsDir = path.join(fixture.base, "sessions");
  try {
    const targetId = sessionId(3);
    await writeSessionFile(sessionsDir, targetId, projectKeyForRoot(await canonicalProjectRoot(fixture.workspace)), fixture.workspace);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: createScriptedChat([finalReply("DONE")]),
      signal: fixture.signal,
    });
    await session.initialize();

    const current = await session.forgetSession(targetId, {
      currentSessionId: targetId,
      env: { AGENT_SESSION_DIR: sessionsDir },
    });
    assert.equal(current.deleted, false);
    assert.match(current.reason ?? "", /current session/);

    // 模拟另一个进程持有会话锁：删除必须拒绝。
    await writeFile(path.join(sessionsDir, `${targetId}.jsonl.lock`), JSON.stringify({
      token: "held", pid: process.pid, hostname: "test", startedAt: new Date().toISOString(),
    }), "utf8");
    const locked = await session.forgetSession(targetId, { env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.equal(locked.deleted, false);
    assert.match(locked.reason ?? "", /locked by another process/);
    assert.equal((await stat(path.join(sessionsDir, `${targetId}.jsonl`))).isFile(), true);
  } finally {
    await fixture.cleanup();
  }
});

test("安全 GC：只删已授权或过期的会话，跳过当前/被引用/活锁/未授权", async () => {
  const fixture = await createSessionFixture("gc");
  const sessionsDir = path.join(fixture.base, "sessions");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const now = Date.parse("2026-06-01T00:00:00.000Z");
    const oldId = sessionId(11);
    const referencedId = sessionId(12);
    const currentId = sessionId(13);
    const lockedId = sessionId(14);
    const recentId = sessionId(15);
    for (const id of [oldId, referencedId, currentId, lockedId, recentId]) {
      await writeSessionFile(sessionsDir, id, projectKeyForRoot(await canonicalProjectRoot(fixture.workspace)), fixture.workspace);
    }
    // 老会话的 mtime 设到保留期之外。
    await utimes(path.join(sessionsDir, `${oldId}.jsonl`), new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000));
    await utimes(path.join(sessionsDir, `${referencedId}.jsonl`), new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000));
    await store.save({
      name: "引用主题",
      description: "references the old session",
      type: "project",
      body: "引用。\n",
      sources: [referencedId],
    });
    await writeFile(path.join(sessionsDir, `${lockedId}.jsonl.lock`), JSON.stringify({
      token: "held", pid: process.pid, hostname: "test", startedAt: new Date().toISOString(),
    }), "utf8");

    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: createScriptedChat([finalReply("DONE")]),
      signal: fixture.signal,
    });
    await session.initialize();

    const result = await session.gcSessions({
      currentSessionId: currentId,
      retentionDays: 30,
      authorizedSessionIds: [lockedId],
      env: { AGENT_SESSION_DIR: sessionsDir },
      now: () => now,
    });
    assert.deepEqual(result.deleted, [oldId], "只有过期且无引用的会话被删除");
    const reasons = new Map(result.skipped.map((entry) => [entry.sessionId, entry.reason]));
    assert.match(reasons.get(referencedId) ?? "", /depends on this session/);
    assert.match(reasons.get(currentId) ?? "", /current session/);
    assert.match(reasons.get(lockedId) ?? "", /locked by another process/);
    assert.match(reasons.get(recentId) ?? "", /retention period/);
    await assert.rejects(() => stat(path.join(sessionsDir, `${oldId}.jsonl`)), /ENOENT/);
    assert.equal((await stat(path.join(sessionsDir, `${referencedId}.jsonl`))).isFile(), true);
  } finally {
    await fixture.cleanup();
  }
});

test("安全 GC：未配置保留期且没有显式授权时不删除任何会话", async () => {
  const fixture = await createSessionFixture("gc-default-keep");
  const sessionsDir = path.join(fixture.base, "sessions");
  try {
    const id = sessionId(21);
    await writeSessionFile(sessionsDir, id, projectKeyForRoot(await canonicalProjectRoot(fixture.workspace)), fixture.workspace);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: createScriptedChat([finalReply("DONE")]),
      signal: fixture.signal,
    });
    await session.initialize();
    const result = await session.gcSessions({ env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.deepEqual(result.deleted, []);
    assert.match(result.skipped[0]?.reason ?? "", /no retention period configured/);
    assert.equal((await stat(path.join(sessionsDir, `${id}.jsonl`))).isFile(), true);
  } finally {
    await fixture.cleanup();
  }
});

test("删除后写入：已删除会话不能作为来源复活主题", async () => {
  const fixture = await createSessionFixture("deleted-source");
  const sessionsDir = path.join(fixture.base, "sessions");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const targetId = sessionId(31);
    await writeSessionFile(sessionsDir, targetId, projectKeyForRoot(await canonicalProjectRoot(fixture.workspace)), fixture.workspace);
    const session = new (MemorySession)({
      root: fixture.workspace,
      env: { AGENT_MEMORY_DIR: fixture.memoryDir, AGENT_SESSION_DIR: sessionsDir },
      selectorClient: createSelectorChat("{}"),
      extractorClient: createScriptedChat([finalReply("DONE")]),
      signal: fixture.signal,
    });
    await session.initialize();
    const outcome = await session.forgetSession(targetId, { env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.equal(outcome.deleted, true);

    // 删除后旧任务/旧证据想用这个会话作为来源重新写主题：必须在 Store 短锁内被拒绝。
    await assert.rejects(
      store.save({
        name: "复活主题",
        description: "uses a deleted session",
        type: "project",
        body: "不应写回。\n",
        sources: [targetId],
      }),
      /explicitly deleted/,
    );
    // 再删一次是幂等 no-op，不谎称文件刚被删。
    const again = await session.forgetSession(targetId, { env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.equal(again.deleted, false);
    assert.match(again.reason ?? "", /already deleted/);
  } finally {
    await fixture.cleanup();
  }
});


test("Dream：历史查询与记忆整理保留真实来源", async () => {
  const fixture = await createSessionFixture("dream-source-preservation");
  try {
    const store = new MemoryStore(fixture.memoryDir);
    await store.initialize();
    const sessionsDir = path.join(fixture.base, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const id = sessionId(61);
    await writeSessionFile(sessionsDir, id, projectKeyForRoot(fixture.workspace));
    const saved = await store.save({ name: "evidence", description: "d", type: "project",
      body: "old evidence\n", sources: ["session-old"] });
    const client = createScriptedChat([
      callTool("read-topic", "memory_read", { filename: saved.filename }),
      callTool("read-history", "history_read", { sessionId: id }),
      callTool("save-topic", "memory_save", { filename: saved.filename, name: "evidence", description: "d",
        type: "project", body: "updated evidence\n" }),
      finalReply("done"),
    ]);
    const result = await runDream({ store, client, root: fixture.workspace, env: { AGENT_SESSION_DIR: sessionsDir } });
    assert.equal(result.success, true, result.reason);
    const read = await store.read(saved.filename);
    assert.match(read.content, /updated evidence/);
    assert.deepEqual(read.header.sourceSessions, [id, "session-old"].sort());
  } finally { await fixture.cleanup(); }
});

test("共享历史目录时显式删除和 GC 都拒绝其他项目或工作区，且不写删除标记", async () => {
  const fixture = await createSessionFixture("foreign-history");
  const dir = path.join(fixture.base, "sessions");
  const env = { AGENT_SESSION_DIR: dir, AGENT_MEMORY_DIR: fixture.memoryDir };
  try {
    const session = new MemorySession({ root: fixture.workspace, env });
    await session.initialize();
    const key = projectKeyForRoot(await canonicalProjectRoot(fixture.workspace));
    for (const [id, project, cwd] of [
      [sessionId(41), "another-project", fixture.workspace], [sessionId(42), key, fixture.base],
    ]) {
      await writeSessionFile(dir, id, project, cwd);
      await mkdir(path.join(dir, id));
      const outcome = await session.forgetSession(id);
      assert.equal(outcome.deleted, false);
      assert.match(outcome.reason, /belongs to/);
      assert.deepEqual((await session.gcSessions({ authorizedSessionIds: [id] })).deleted, []);
      assert.ok((await stat(path.join(dir, id + ".jsonl"))).isFile());
      assert.ok((await stat(path.join(dir, id))).isDirectory());
      assert.equal(new MemoryStore(fixture.memoryDir).sessionDeletionSync(id), undefined);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("审阅进度按真实会话恢复，切换会话后各自推进", async () => {
  const fixture = await createSessionFixture("review-resume");
  const open = async (currentSessionId) => {
    const session = new MemorySession({
      root: fixture.workspace, env: { AGENT_MEMORY_DIR: fixture.memoryDir }, currentSessionId,
    });
    await session.initialize();
    return session;
  };
  try {
    for (const [id, count] of [[sessionId(51), 1], [sessionId(52), 1], [sessionId(51), 2]]) {
      const session = await open(id);
      session.beginRun("hello");
      await session.afterRun({ replies: [finalReply("hi")], failed: false, cancelled: false });
      await session.flush(2000);
      const state = await (await open(id)).reviewState();
      assert.equal(state.sessionId, id);
      assert.equal(state.records.length, count);
    }
  } finally {
    await fixture.cleanup();
  }
});
