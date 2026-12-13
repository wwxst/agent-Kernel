/**
 * 文件目的：守住主 Agent 与 Extractor 共用的四个 Memory Tools —— 实际读写结果、路径与秘密拒绝、错误折文本、
 * 以及 Extractor 模式「必须先读后写、不复活已删主题」的并发纪律。
 *
 * 工具是模型唯一能直接动记忆的入口，所以测试全部经过 `ToolRegistry.executeWithStatus()`（参数 Schema、
 * strictArguments、失败折文本都在这条路上），不直接调用 `tool.run()`。
 *
 * 文件职责：覆盖 4 个工具、list/read/save/forget、索引更新、主模式覆盖、Extractor 读后写冲突、
 * 删除后不复活、directWrites 回调、路径/秘密/busy 错误与绝对路径不外泄。不覆盖选择/注入（memory-context）
 * 与 Extractor Agent 编排（memory-extractor）。
 *
 * 内容目录：
 *   - `withMemory()`：临时 store + 注册表。
 *   - `callTool()`：用 ToolCall 形状执行一次工具。
 *   - 形状：四个工具、strictArguments。
 *   - 读取：list 无正文、read 返回 revision/truncated。
 *   - 写入：新建/更新、索引、主模式覆盖、Extractor 读后写。
 *   - 并发：未读冲突、删除后不复活、busy。
 *   - 安全：路径越界、秘密、绝对路径不外泄、未知参数。
 *
 * 模块关系：依赖 `src/memory/tools.ts`、`src/memory/store.ts`、`src/core/tool-registry.ts`、
 * `test/support/harness.mjs` 与 Node 内置模块；临时目录都在 `os.tmpdir()` 下。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { createMemoryTools } from "../src/memory/tools.ts";

const DAY_MS = 86_400_000;

/** 一个用完即删的临时根目录。 */
async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), `agent-memory-tools-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 开一个已初始化的 store，并装配指定模式的工具注册表。 */
async function withMemory(prefix, options, run) {
  return withTempDir(prefix, async (root) => {
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir, options.storeOptions);
    await store.initialize();
    const tools = createMemoryTools(store, { mode: options.mode, onMutation: options.onMutation });
    return run({ store, memoryDir, tools, registry: new ToolRegistry(tools) });
  });
}

/** 用协议里的 ToolCall 形状执行一次工具；返回 `{content,isError}`。 */
function callTool(registry, name, args = {}, id = `${name}-1`) {
  return registry.executeWithStatus({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });
}

/** 路径里绝不能出现绝对内存目录：工具输出只允许逻辑文件名。 */
function assertNoAbsolutePath(text, memoryDir) {
  assert.ok(!text.includes(memoryDir), `输出泄漏了绝对路径: ${text}`);
  assert.ok(!text.includes("\\"), `输出里不该出现反斜杠路径: ${text}`);
}

/* ---------------------------------- 形状 ---------------------------------- */

test("memory 工具恰好四个，全部 strictArguments", async () => {
  await withMemory("shape", { mode: "main" }, async ({ tools }) => {
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ["memory_forget", "memory_list", "memory_read", "memory_save"],
    );
    for (const tool of tools) assert.equal(tool.strictArguments, true, `${tool.name} 必须 strictArguments`);
  });
});

test("未声明的参数会被 strictArguments 拒绝，而不是静默忽略", async () => {
  await withMemory("strict", { mode: "main" }, async ({ registry }) => {
    const result = await callTool(registry, "memory_list", { unexpected: true });
    assert.equal(result.isError, true);
    assert.match(result.content, /unknown argument/);
  });
});

/* ---------------------------------- 读取 ---------------------------------- */

test("memory_list 返回索引与元数据，不返回主题正文", async () => {
  await withMemory("list", { mode: "main" }, async ({ store, memoryDir, registry }) => {
    const saved = await store.save({
      name: "测试约定",
      description: "只用真实数据库",
      type: "feedback",
      body: "BODY-MARKER-ONLY-IN-TOPIC\n",
    });
    const result = await callTool(registry, "memory_list");
    assert.equal(result.isError, false);
    assert.match(result.content, /# Memory Index/);
    assert.ok(result.content.includes(saved.filename));
    assert.match(result.content, /测试约定/);
    assert.match(result.content, /只用真实数据库/);
    assert.match(result.content, /feedback/);
    assert.match(result.content, /\d{4}-\d{2}-\d{2}/);
    assert.doesNotMatch(result.content, /BODY-MARKER-ONLY-IN-TOPIC/);
    assertNoAbsolutePath(result.content, memoryDir);
  });
});

test("memory_read 返回正文、revision 与截断状态", async () => {
  await withMemory("read", { mode: "main" }, async ({ store, memoryDir, registry }) => {
    const saved = await store.save({
      name: "读取约定",
      description: "读取要带上 revision",
      type: "project",
      body: "正文里的规则。\n",
    });
    const result = await callTool(registry, "memory_read", { filename: saved.filename });
    assert.equal(result.isError, false);
    assert.match(result.content, /正文里的规则。/);
    assert.match(result.content, /revision: [a-f0-9]{64}/);
    assert.match(result.content, /truncated: false/);
    assertNoAbsolutePath(result.content, memoryDir);
  });
});

/* ---------------------------------- 写入 ---------------------------------- */

test("memory_save 新建主题并更新索引，主模式允许直接覆盖", async () => {
  await withMemory("save", { mode: "main" }, async ({ store, memoryDir, registry }) => {
    const created = await callTool(registry, "memory_save", {
      name: "发布约束",
      description: "冻结期只修 bug",
      type: "project",
      body: "冻结期不要改公开接口。\n",
      filename: "topics/release-freeze.md",
    });
    assert.equal(created.isError, false);
    assert.match(created.content, /topics\/release-freeze\.md/);
    assert.match(created.content, /created: true/);
    assert.match(created.content, /updated: false/);
    assert.match(created.content, /indexUpdated: true/);
    assert.match((await store.readIndex()).text, /发布约束/);

    const updated = await callTool(registry, "memory_save", {
      name: "发布约束",
      description: "冻结期只修 bug",
      type: "project",
      body: "冻结期只修 bug，不改接口。\n",
      filename: "topics/release-freeze.md",
    });
    assert.equal(updated.isError, false);
    assert.match(updated.content, /created: false/);
    assert.match(updated.content, /updated: true/);
    assert.equal((await store.read("topics/release-freeze.md")).content, "冻结期只修 bug，不改接口。\n");
    assertNoAbsolutePath(updated.content, memoryDir);
  });
});

test("主模式覆盖/删除已有主题也必须真实读过；精确重复只是 no-op", async () => {
  await withMemory("main-read-before-write", { mode: "main" }, async ({ store, registry }) => {
    const saved = await store.save({
      name: "共享事实",
      description: "主 Agent 也要读后写",
      type: "project",
      body: "原始正文\n",
      filename: "topics/shared.md",
    });
    // 未读就覆盖：主模式与 Extractor 一样被拒绝，原文件不变。
    const blindSave = await callTool(registry, "memory_save", {
      name: "共享事实", description: "主 Agent 也要读后写", type: "project",
      body: "盲覆盖\n", filename: "topics/shared.md",
    });
    assert.equal(blindSave.isError, true);
    assert.match(blindSave.content, /conflict|read/i);
    assert.equal((await store.read("topics/shared.md")).content, "原始正文\n");

    // 未读就删除同样被拒绝。
    const blindForget = await callTool(registry, "memory_forget", { filename: "topics/shared.md" });
    assert.equal(blindForget.isError, true);
    assert.match(blindForget.content, /conflict|read/i);

    // 读过之后可以正常覆盖；连续更新不需要再读一次（自己写的 revision 也是证据）。
    const read = await callTool(registry, "memory_read", { filename: "topics/shared.md" });
    assert.equal(read.isError, false);
    const updated = await callTool(registry, "memory_save", {
      name: "共享事实", description: "主 Agent 也要读后写", type: "project",
      body: "更新正文\n", filename: "topics/shared.md",
    });
    assert.equal(updated.isError, false);
    assert.match(updated.content, /updated: true/);
    assert.equal((await store.read("topics/shared.md")).content, "更新正文\n");

    // 完全一致重复：unchanged、不推进 generation、不刷新时间。
    const generationBefore = await store.generation();
    const duplicate = await callTool(registry, "memory_save", {
      name: "共享事实", description: "主 Agent 也要读后写", type: "project",
      body: "更新正文\n", filename: "topics/shared.md",
    });
    assert.equal(duplicate.isError, false);
    assert.match(duplicate.content, /unchanged: true/);
    assert.match(duplicate.content, /updated: false/);
    assert.equal(await store.generation(), generationBefore, "精确重复不推进代数");
    assert.equal((await store.read("topics/shared.md")).content, "更新正文\n");

    // 读后删除可以完成。
    const forget = await callTool(registry, "memory_forget", { filename: "topics/shared.md" });
    assert.equal(forget.isError, false);
    assert.match(forget.content, /deleted: true/);
    assert.equal(saved.filename, "topics/shared.md");
  });
});

test("Extractor 模式未读就覆盖已有主题会被拒绝，且原文件不变", async () => {
  await withTempDir("extractor-conflict", async (root) => {
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    await store.save({
      name: "已有主题",
      description: "必须先读",
      type: "feedback",
      body: "旧正文\n",
      filename: "topics/existing.md",
    });
    const generation = await store.generation();
    const registry = new ToolRegistry(createMemoryTools(store, { mode: "extractor", generation }));
    const result = await callTool(registry, "memory_save", {
      name: "已有主题",
      description: "必须先读",
      type: "feedback",
      body: "未读就覆盖\n",
      filename: "topics/existing.md",
    });
    assert.equal(result.isError, true);
    assert.match(result.content, /conflict|read/i);
    assert.equal((await store.read("topics/existing.md")).content, "旧正文\n");
  });
});

test("Extractor 模式读后可以更新；主题在读取后被外部删除时不能复活", async () => {
  await withMemory("extractor-read-write", { mode: "main" }, async ({ store }) => {
    await store.save({
      name: "会变化的主题",
      description: "先读后写",
      type: "project",
      body: "版本一\n",
      filename: "topics/live.md",
    });

    const generation = await store.generation();
    const extractorRegistry = new ToolRegistry(createMemoryTools(store, { mode: "extractor", generation }));
    const read = await callTool(extractorRegistry, "memory_read", { filename: "topics/live.md" });
    assert.equal(read.isError, false);

    const updated = await callTool(extractorRegistry, "memory_save", {
      name: "会变化的主题",
      description: "先读后写",
      type: "project",
      body: "版本二\n",
      filename: "topics/live.md",
    });
    assert.equal(updated.isError, false);
    assert.match(updated.content, /updated: true/);
    assert.equal((await store.read("topics/live.md")).content, "版本二\n");

    // 读完之后别人删了它：Extractor 的旧 revision/旧代数都不能把文件写回来。
    const reRead = await callTool(extractorRegistry, "memory_read", { filename: "topics/live.md" });
    assert.equal(reRead.isError, false);
    await store.forget("topics/live.md");
    const resurrect = await callTool(extractorRegistry, "memory_save", {
      name: "会变化的主题",
      description: "先读后写",
      type: "project",
      body: "复活内容\n",
      filename: "topics/live.md",
    });
    assert.equal(resurrect.isError, true);
    assert.match(resurrect.content, /conflict|generation|removed|read/i);
    await assert.rejects(store.read("topics/live.md"), /not found/i);
  });
});

test("memory_forget 删除主题并重建索引；Extractor 未读就删已有主题会被拒绝", async () => {
  await withMemory("forget", { mode: "main" }, async ({ store, memoryDir, registry }) => {
    await store.save({
      name: "要删除的主题",
      description: "删除后索引也要更新",
      type: "feedback",
      body: "删除我\n",
      filename: "topics/remove-me.md",
    });
    // 主 Agent 也必须真实读过才能删除：先用 memory_read 建立 revision 证据。
    const read = await callTool(registry, "memory_read", { filename: "topics/remove-me.md" });
    assert.equal(read.isError, false);
    const result = await callTool(registry, "memory_forget", { filename: "topics/remove-me.md" });
    assert.equal(result.isError, false);
    assert.match(result.content, /deleted: true/);
    assert.match(result.content, /indexUpdated: true/);
    assert.doesNotMatch((await store.readIndex()).text, /要删除的主题/);

    const missing = await callTool(registry, "memory_forget", { filename: "topics/remove-me.md" });
    assert.equal(missing.isError, false);
    assert.match(missing.content, /deleted: false/);
    assertNoAbsolutePath(result.content, memoryDir);

    await store.save({
      name: "别人刚写的",
      description: "Extractor 没读过",
      type: "project",
      body: "保留我\n",
      filename: "topics/unread.md",
    });
    const currentExtractor = new ToolRegistry(createMemoryTools(store, {
      mode: "extractor",
      generation: await store.generation(),
    }));
    const refused = await callTool(currentExtractor, "memory_forget", { filename: "topics/unread.md" });
    assert.equal(refused.isError, true);
    assert.match(refused.content, /conflict|read/i);
    assert.equal((await store.read("topics/unread.md")).content, "保留我\n");
  });
});

/* -------------------------------- 直接写入回调 -------------------------------- */

test("onMutation 只在成功变更时报告 save/forget，且不带绝对路径", async () => {
  const changes = [];
  await withMemory("mutation", {
    mode: "main",
    onMutation: (change) => changes.push(change),
  }, async ({ store, registry }) => {
    await callTool(registry, "memory_save", {
      name: "直接写入",
      description: "回调要报告",
      type: "feedback",
      body: "保存我\n",
      filename: "topics/direct.md",
    });
    assert.deepEqual(changes, [{ kind: "save", filename: "topics/direct.md" }]);

    await callTool(registry, "memory_forget", { filename: "topics/direct.md" });
    assert.deepEqual(changes.at(-1), { kind: "forget", filename: "topics/direct.md" });

    // 失败的写入与「本来就不存在」的删除都不能报告成一次变更。
    const before = changes.length;
    await callTool(registry, "memory_save", {
      name: "带秘密",
      description: "拒绝",
      type: "feedback",
      body: "token = ghp_abcdefgh12345678\n",
    });
    await callTool(registry, "memory_forget", { filename: "topics/no-such.md" });
    assert.equal(changes.length, before);
  });
});

/* ---------------------------------- 安全 ---------------------------------- */

test("路径越界、秘密、busy 与未知主题都折成 isError，绝不抛穿或泄漏绝对路径", async () => {
  await withMemory("security", { mode: "main" }, async ({ store, memoryDir, registry }) => {
    const traversal = await callTool(registry, "memory_read", { filename: "../outside.md" });
    assert.equal(traversal.isError, true);
    assert.match(traversal.content, /^ERROR: /);
    assertNoAbsolutePath(traversal.content, memoryDir);

    const secret = await callTool(registry, "memory_save", {
      name: "秘密",
      description: "不该落盘",
      type: "user",
      body: "api_key = sk-verysecret123456\n",
    });
    assert.equal(secret.isError, true);
    assert.match(secret.content, /secret|credential/i);
    assertNoAbsolutePath(secret.content, memoryDir);

    const missing = await callTool(registry, "memory_read", { filename: "topics/no-such.md" });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /not found/i);
    assertNoAbsolutePath(missing.content, memoryDir);

    // busy：拿一个活进程的锁，保存必须明确失败，不能假装成功。
    const busyStore = new MemoryStore(memoryDir, { lockTimeoutMs: 50 });
    await busyStore.initialize();
    await writeFile(
      path.join(memoryDir, ".lock"),
      JSON.stringify({ token: "held", pid: process.pid, hostname: os.hostname(), startedAt: Date.now() }),
      "utf8",
    );
    const busyRegistry = new ToolRegistry(createMemoryTools(busyStore, { mode: "main" }));
    const busy = await callTool(busyRegistry, "memory_save", {
      name: "被锁住",
      description: "写不进去",
      type: "user",
      body: "写不进去\n",
    });
    assert.equal(busy.isError, true);
    assert.match(busy.content, /busy/i);
    assertNoAbsolutePath(busy.content, memoryDir);
  });
});

test("memory_save 的索引失败会如实报告 indexUpdated: false 和 warning", async () => {
  await withMemory("index-failure", { mode: "main" }, async ({ store, memoryDir, registry }) => {
    const indexFile = path.join(memoryDir, "MEMORY.md");
    await rm(indexFile, { force: true });
    await mkdir(indexFile);
    const result = await callTool(registry, "memory_save", {
      name: "索引失败",
      description: "主题必须保留",
      type: "feedback",
      body: "主题正文\n",
    });
    assert.equal(result.isError, false);
    assert.match(result.content, /indexUpdated: false/);
    assert.match(result.content, /warning/i);
    assert.match(result.content, /MEMORY\.md/i);
    assertNoAbsolutePath(result.content, memoryDir);
    assert.equal((await store.list()).length, 1);
  });
});
