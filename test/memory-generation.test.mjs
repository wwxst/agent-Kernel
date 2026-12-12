/**
 * 文件目的：守住 Auto Memory 的项目级变更代数 —— 用户/主 Agent 一旦改过记忆，旧 Extractor
 * 捕获的 Journal 就不能再落任何文件，单文件 revision 拦不住「删掉后用新文件名复活」。
 *
 * 文件职责：覆盖代数推进、Extractor 旧代数拒绝、跨 Store 实例线性顺序、并发时序、
 * 代数文件不进入扫描/索引，以及「没有用户变更时 Extractor 正常写入」。不覆盖 Session 生命周期
 * （归 memory-context）与工具实现本身（归 memory-tools）。
 *
 * 模块关系：依赖 `src/memory/store.ts`、`src/memory/tools.ts` 与 Node 内置模块；
 * 临时目录都在 `os.tmpdir()` 下。
 */
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MEMORY_GENERATION_FILE,
  MEMORY_IDENTITY_FILE,
  MemoryGenerationError,
  MemoryRetentionError,
  MemoryStore,
  MemoryValidationError,
} from "../src/memory/store.ts";
import { createMemoryTools } from "../src/memory/tools.ts";

/** 一个用完即删的临时根目录。 */
async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), `agent-memory-generation-${prefix}-`));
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

/** 逻辑文件名到磁盘路径。 */
function topicPath(memoryDir, filename) {
  return path.join(memoryDir, ...filename.split("/"));
}

/** 手工写主题文件，用于准备初始数据。 */
async function putTopic(memoryDir, filename, options = {}) {
  const { name = path.basename(filename, ".md"), description = "d", type = "feedback", body = "body\n" } = options;
  const file = topicPath(memoryDir, filename);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    "---\n" +
      `name: ${JSON.stringify(name)}\n` +
      `description: ${JSON.stringify(description)}\n` +
      "metadata:\n" +
      `  type: ${type}\n` +
      "  updated: 2026-01-01\n---\n\n" +
      body,
    "utf8",
  );
}

test("主模式 forget 推进代数；旧 Extractor 的 save/forget 都不能复活或改写", async () => {
  await withTempDir("stale-extractor", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "temporary",
      description: "will be forgotten",
      type: "feedback",
      body: "old content\n",
    });
    const read = await store.read(saved.filename);
    const captured = await store.generation();
    assert.equal(captured, 1);

    const forgotten = await store.forget(saved.filename);
    assert.equal(forgotten.deleted, true);
    assert.equal(await store.generation(), captured + 1);

    // 同一个 Store：旧代数的 Extractor 写新文件名也必须失败（revision 拦不住换名复活）。
    await assert.rejects(
      store.save(
        {
          name: "resurrected",
          description: "new filename",
          type: "feedback",
          body: "should not exist\n",
          filename: "topics/resurrected.md",
        },
        { mode: "extractor", expectedGeneration: captured },
      ),
      (error) => error instanceof MemoryGenerationError && error.code === "stale-generation",
    );
    await assert.rejects(lstat(topicPath(memoryDir, "topics/resurrected.md")), { code: "ENOENT" });
    assert.doesNotMatch((await store.readIndex()).text, /resurrected/);

    await assert.rejects(
      store.forget(saved.filename, {
        mode: "extractor",
        expectedGeneration: captured,
        expectedRevision: read.revision,
      }),
      (error) => error instanceof MemoryGenerationError,
    );

    // 工具层同样拒绝：generation 从 createMemoryTools 传进每次写入。
    const tools = createMemoryTools(store, { mode: "extractor", generation: captured });
    const saveTool = tools.find((tool) => tool.name === "memory_save");
    const forgetTool = tools.find((tool) => tool.name === "memory_forget");
    const saveResult = await saveTool.run({
      name: "resurrected",
      description: "via tool",
      type: "feedback",
      body: "no\n",
      filename: "topics/resurrected.md",
    });
    assert.equal(saveResult.isError, true);
    assert.match(saveResult.content, /generation/i);
    const forgetResult = await forgetTool.run({ filename: saved.filename });
    assert.equal(forgetResult.isError, true);
    assert.match(forgetResult.content, /generation/i);

    // 用户之后明确保存必须正常工作，并继续推进代数。
    const before = await store.generation();
    const future = await store.save({
      name: "future",
      description: "explicit save after delete",
      type: "project",
      body: "new decision\n",
    });
    assert.equal(await store.generation(), before + 1);
    assert.equal((await store.read(future.filename)).content, "new decision\n");
  });
});

test("跨 Store 实例：A 捕获代数，B 主模式 forget 后 A 的 Extractor 写入失败", async () => {
  await withTempDir("cross-store", async (root) => {
    const { store: storeA } = await openStore(root);
    const saved = await storeA.save({
      name: "shared",
      description: "cross-process",
      type: "feedback",
      body: "shared content\n",
    });
    const captured = await storeA.generation();

    const { store: storeB } = await openStore(root);
    await storeB.forget(saved.filename);
    assert.equal(await storeA.generation(), captured + 1);

    await assert.rejects(
      storeA.save(
        {
          name: "recreated",
          description: "stale extractor",
          type: "feedback",
          body: "must not appear\n",
          filename: "topics/recreated.md",
        },
        { mode: "extractor", expectedGeneration: captured },
      ),
      (error) => error instanceof MemoryGenerationError,
    );
    assert.doesNotMatch((await storeB.readIndex()).text, /recreated/);
    await assert.rejects(lstat(topicPath(storeB.directory, "topics/recreated.md")), { code: "ENOENT" });

    // 重新捕获当前代数后，Extractor 写入恢复正常（没有新的用户变更）。
    const current = await storeA.generation();
    const ok = await storeA.save(
      {
        name: "recreated",
        description: "fresh extractor",
        type: "feedback",
        body: "now allowed\n",
        filename: "topics/recreated.md",
      },
      { mode: "extractor", expectedGeneration: current },
    );
    assert.equal(ok.created, true);
    assert.match((await storeB.readIndex()).text, /recreated/);
  });
});

test("Extractor 写入不推进代数；只有用户/主 Agent 写入推进", async () => {
  await withTempDir("extractor-no-bump", async (root) => {
    const { store } = await openStore(root);
    await store.save({ name: "seed", description: "seed", type: "user", body: "seed\n" });
    const captured = await store.generation();

    await store.save(
      {
        name: "extracted",
        description: "extractor write",
        type: "feedback",
        body: "from extractor\n",
        filename: "topics/extracted.md",
      },
      { mode: "extractor", expectedGeneration: captured },
    );
    assert.equal(await store.generation(), captured, "Extractor 不应推进项目代数");
  });
});

test("Extractor 模式缺少 expectedGeneration 时明确拒绝", async () => {
  await withTempDir("missing-generation", async (root) => {
    const { store } = await openStore(root);
    await assert.rejects(
      store.save(
        { name: "no-generation", description: "d", type: "user", body: "x\n" },
        { mode: "extractor" },
      ),
      (error) => error instanceof MemoryValidationError && /expectedGeneration/.test(error.message),
    );
    await assert.rejects(
      store.forget("topics/missing.md", { mode: "extractor" }),
      (error) => error instanceof MemoryValidationError && /expectedGeneration/.test(error.message),
    );
  });
});

test("并发：主模式 forget 与旧 Extractor 写入只有合法的线性顺序，不复活旧主题", async () => {
  await withTempDir("concurrent-generation", async (root) => {
    const { store: storeA, memoryDir } = await openStore(root);
    const saved = await storeA.save({
      name: "original",
      description: "concurrent",
      type: "feedback",
      body: "original content\n",
    });
    const captured = await storeA.generation();
    const { store: storeB } = await openStore(root);

    const [extractorResult, mainResult] = await Promise.allSettled([
      storeA.save(
        {
          name: "race-new",
          description: "extractor candidate",
          type: "feedback",
          body: "race content\n",
          filename: "topics/race-new.md",
        },
        { mode: "extractor", expectedGeneration: captured },
      ),
      storeB.forget(saved.filename),
    ]);

    assert.equal(mainResult.status, "fulfilled");
    assert.equal(await storeB.generation(), captured + 1);
    await assert.rejects(lstat(topicPath(memoryDir, saved.filename)), { code: "ENOENT" });

    const newFile = topicPath(memoryDir, "topics/race-new.md");
    const indexText = (await storeB.readIndex()).text;
    if (extractorResult.status === "fulfilled") {
      // Extractor 先拿到锁：它的写入合法，随后用户 forget 只删旧主题。
      assert.equal(extractorResult.value.created, true);
      assert.match(await readFile(newFile, "utf8"), /race content/);
      assert.match(indexText, /race-new/);
    } else {
      // 用户 forget 先拿到锁：旧代数写入必须整批失败，连文件都不能出现。
      assert.ok(extractorResult.reason instanceof MemoryGenerationError);
      await assert.rejects(lstat(newFile), { code: "ENOENT" });
      assert.doesNotMatch(indexText, /race-new/);
    }
    assert.doesNotMatch(indexText, /original/);
  });
});

test("代数文件不进入主题扫描与索引", async () => {
  await withTempDir("generation-file", async (root) => {
    const { store, memoryDir } = await openStore(root);
    await putTopic(memoryDir, "topics/visible.md", { name: "visible", description: "topic" });
    await store.save({ name: "saved", description: "main write", type: "user", body: "body\n" });
    assert.equal(await readFile(path.join(memoryDir, MEMORY_GENERATION_FILE), "utf8"), "1\n");

    const headers = await store.list();
    assert.ok(headers.every((header) => !header.filename.includes(MEMORY_GENERATION_FILE)));
    const index = await store.readIndex();
    assert.doesNotMatch(index.text, /\.generation/);
  });
});

test("forget 先登记删除栅栏再删主题，旧库文件保留且损坏状态失败显式", async () => {
  await withTempDir("retention", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "to forget",
      description: "retention target",
      type: "project",
      body: "legacy decision\n",
    });
    const before = await store.retentionState();
    assert.equal(before.forgetEpoch, 0);

    const result = await store.forgetWithAuthorization(saved.filename, "user-forget");
    assert.equal(result.deleted, true);
    const after = await store.retentionState();
    assert.equal(after.forgetEpoch, 1);
    const state = JSON.parse(await readFile(path.join(memoryDir, MEMORY_IDENTITY_FILE), "utf8"));
    assert.equal(state.forgets.length, 1);
    assert.equal(state.forgets[0].status, "complete");
    assert.equal(state.forgets[0].filename, saved.filename);

    await assert.rejects(store.read(saved.filename), (error) => error instanceof MemoryValidationError);
    await assert.rejects(
      store.save(
        { name: "resurrect", description: "must not come back", type: "project", body: "old\n", filename: saved.filename },
        { mode: "extractor", expectedGeneration: await store.generation() },
      ),
      (error) => error instanceof MemoryRetentionError,
    );

    await writeFile(path.join(memoryDir, MEMORY_IDENTITY_FILE), "{broken", "utf8");
    await assert.rejects(store.retentionState(), (error) => error instanceof Error && /retention state/.test(error.message));
  });
});
