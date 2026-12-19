/**
 * 文件目的：守住 Auto Memory 的存储层 —— 目录身份、索引、主题文件、锁、revision、恢复与有界 I/O。
 *
 * 这一层是后面 selector / extractor / tools 的地基：它们都假设「读到的就是磁盘上那一片，写进去的要么完整成功，
 * 要么明确失败」。所以这里每个用例只钉一件事，期望值写死，不用被测代码算出来。
 *
 * 文件职责：覆盖 `src/memory/paths.ts` 的项目身份与目录解析，以及 `src/memory/store.ts` 的初始化、
 * 扫描、读取、保存、删除、索引生成/截断、锁与 revision 冲突。不测工具层如何把错误折成文本（归后续
 * `memory-tools`）、不测选择/注入/抽取（归后续模块）。
 *
 * 内容目录：
 *   - 目录身份：首次初始化、重启读取、不同项目隔离、Git worktree 共享、非 Git 隔离、覆盖目录校验。
 *   - 索引：按类型/名称排序、200 行截断、25KB 截断、从 topics 重建、损坏主题跳过、`.dirty` 恢复、临时文件清理。
 *   - 主题：读写删除往返、frontmatter 往返、updated、revision 变化、大小上限。
 *   - 有界 I/O：大文件只读 4KB/200 行、索引读取上限、候选上限。
 *   - 并发：并行保存、锁占用、死 PID 回收、活 PID 不靠 mtime 删除、revision 冲突。
 *   - 部分成功：索引重建失败时保留主题并写 `.dirty`。
 *
 * 模块关系：依赖 `src/memory/paths.ts`、`src/memory/store.ts` 与 Node 内置模块；临时目录都建在
 * `os.tmpdir()` 下，绝不写仓库或 `~/.agent-kernel`。由任务命令直接 `node --test` 启动。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MEMORY_IDENTITY_FILE,
  MemoryBusyError,
  MemoryConflictError,
  MemoryRetentionError,
  MemoryStore,
  MemoryValidationError,
} from "../src/memory/store.ts";
import {
  assertMemoryDirOutsideWorkspace,
  memoryDirFor,
  projectKeyFor,
  resolveMemoryDir,
} from "../src/memory/paths.ts";

const isWindows = process.platform === "win32";

/** 一个用完即删的临时根目录；所有记忆数据都落在它下面。 */
async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), `agent-memory-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 在临时根目录里开一个记忆目录并初始化。 */
async function openStore(root, options) {
  const memoryDir = path.join(root, "memory");
  const store = new MemoryStore(memoryDir, options);
  await store.initialize();
  return { store, memoryDir };
}

/** 逻辑文件名到磁盘路径；文件名始终用 `/`，磁盘上用平台分隔符。 */
function topicPath(memoryDir, filename) {
  return path.join(memoryDir, ...filename.split("/"));
}

/**
 * 手写一个主题文件。`description` 用 JSON 双引号形式写进 YAML，这样 `\n` 这类转义
 * 能在测试里表示「磁盘上确实有换行语义」，交给索引生成环节去清洗。
 */
async function putTopic(memoryDir, filename, options = {}) {
  const {
    name = path.basename(filename, ".md"),
    description = "description",
    type = "user",
    updated = "2026-01-01",
    body = "body\n",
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

/** 从索引里取出真正的主题行，标题和 WARNING 不算。 */
function indexEntries(text) {
  return text.split(/\r?\n/).filter((line) => line.startsWith("- ["));
}

/** 写一个锁文件；`token` 默认固定，方便断言「别人的锁没被删」。 */
async function putLock(memoryDir, { token = "held-token", pid = process.pid, hostname = os.hostname(), mtime } = {}) {
  await mkdir(memoryDir, { recursive: true });
  const file = path.join(memoryDir, ".lock");
  await writeFile(file, JSON.stringify({ token, pid, hostname, startedAt: Date.now() }), "utf8");
  if (mtime !== undefined) await utimes(file, mtime, mtime);
  return file;
}

/** 找一个肯定不存在的 PID；找不到就返回 undefined，让用例跳过而不是误报。 */
function findDeadPid() {
  for (const pid of [999_999, 424_242, 313_370]) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") return pid;
    }
  }
  return undefined;
}

/** Git 是否可用；不可用时与 Git 相关的用例跳过，不让平台差异变成假红。 */
function gitAvailable() {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

test("首次初始化创建记忆目录、topics 与空索引", async () => {
  await withTempDir("init", async (root) => {
    const { store, memoryDir } = await openStore(root);
    assert.equal((await stat(memoryDir)).isDirectory(), true);
    assert.equal((await stat(path.join(memoryDir, "topics"))).isDirectory(), true);
    assert.equal(await readFile(path.join(memoryDir, "MEMORY.md"), "utf8"), "# Memory Index\n");
    assert.deepEqual(await store.list(), []);
    assert.equal((await store.readIndex()).text, "# Memory Index\n");
    if (!isWindows) {
      assert.equal((await stat(memoryDir)).mode & 0o777, 0o700);
      assert.equal((await stat(path.join(memoryDir, "topics"))).mode & 0o777, 0o700);
    }
  });
});

test("重启后读取已保存的主题和索引", async () => {
  await withTempDir("restart", async (root) => {
    const { store: first, memoryDir } = await openStore(root);
    const saved = await first.save({
      name: "反馈约定",
      description: "集成测试必须连真实数据库",
      type: "feedback",
      body: "不要 mock 数据库。\n",
    });
    assert.equal(saved.created, true);
    assert.equal(saved.updated, false);

    const second = new MemoryStore(memoryDir);
    await second.initialize();
    const list = await second.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].filename, saved.filename);
    const read = await second.read(saved.filename);
    assert.equal(read.header.name, "反馈约定");
    assert.equal(read.content, "不要 mock 数据库。\n");
    assert.match((await second.readIndex()).text, /feedback-testing|反馈约定/);
  });
});

test("不同工作区解析到不同记忆目录", async () => {
  await withTempDir("projects", async (base) => {
    const home = path.join(base, "home");
    const one = path.join(base, "project-one");
    const two = path.join(base, "project-two");
    await mkdir(one);
    await mkdir(two);
    const env = { AGENT_MEMORY_HOME: home };
    const dirOne = await resolveMemoryDir({ root: one, env });
    const dirTwo = await resolveMemoryDir({ root: two, env });
    assert.notEqual(dirOne, dirTwo);
    assert.notEqual(await projectKeyFor(one), await projectKeyFor(two));
    assert.equal(path.dirname(path.dirname(dirOne)), path.join(home, "projects"));
  });
});

test("同一 Git 仓库的 linked worktree 共享记忆目录", async (t) => {
  if (!gitAvailable()) {
    t.skip("git 不可用");
    return;
  }
  await withTempDir("worktree", async (base) => {
    const repo = path.join(base, "repo");
    const worktree = path.join(base, "linked");
    try {
      await mkdir(repo);
      git(repo, ["init", "--quiet"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Memory Test"]);
      await writeFile(path.join(repo, "README.md"), "# repo\n");
      git(repo, ["add", "README.md"]);
      git(repo, ["commit", "--quiet", "-m", "init"]);
      git(repo, ["worktree", "add", worktree, "-b", "linked-branch"]);
    } catch {
      t.skip("当前环境不能创建 git worktree");
      return;
    }
    const env = { AGENT_MEMORY_HOME: path.join(base, "home") };
    const mainDir = await resolveMemoryDir({ root: repo, env });
    const linkedDir = await resolveMemoryDir({ root: worktree, env });
    assert.equal(linkedDir, mainDir);
    assert.equal(await projectKeyFor(worktree), await projectKeyFor(repo));
  });
});

test("非 Git 工作区互相隔离且覆盖目录必须在工作区之外", async () => {
  await withTempDir("override", async (base) => {
    const workspace = path.join(base, "workspace");
    await mkdir(workspace);
    const inside = path.join(workspace, ".memory");
    await assert.rejects(
      resolveMemoryDir({ root: workspace, env: { AGENT_MEMORY_DIR: inside } }),
      /outside the workspace/i,
    );
    await assert.rejects(
      resolveMemoryDir({ root: workspace, env: { AGENT_MEMORY_DIR: "relative-memory" } }),
      /absolute/i,
    );
    const rootDir = path.parse(workspace).root;
    await assert.rejects(
      resolveMemoryDir({ root: workspace, env: { AGENT_MEMORY_DIR: rootDir } }),
      /filesystem root|drive root/i,
    );
    if (isWindows) {
      await assert.rejects(
        resolveMemoryDir({ root: workspace, env: { AGENT_MEMORY_DIR: "\\\\server\\share\\memory" } }),
        /UNC/i,
      );
    }
    const outside = path.join(base, "outside-memory");
    assert.equal(
      await resolveMemoryDir({ root: workspace, env: { AGENT_MEMORY_DIR: outside } }),
      outside,
    );
    await assert.doesNotReject(assertMemoryDirOutsideWorkspace(outside, workspace));
    await assert.rejects(assertMemoryDirOutsideWorkspace(inside, workspace), /outside the workspace/i);
    const defaultDir = await memoryDirFor(workspace, { AGENT_MEMORY_HOME: path.join(base, "home") });
    assert.match(path.basename(path.dirname(defaultDir)), /^workspace-[a-f0-9]{12}$/);
  });
});

test("索引按类型顺序再按名称排序", async () => {
  await withTempDir("order", async (root) => {
    const { store } = await openStore(root);
    await store.save({ name: "z-reference", description: "reference", type: "reference", body: "r\n" });
    await store.save({ name: "b-feedback", description: "feedback", type: "feedback", body: "f\n" });
    await store.save({ name: "b-user", description: "user", type: "user", body: "u1\n" });
    await store.save({ name: "a-user", description: "user", type: "user", body: "u2\n" });
    await store.save({ name: "a-project", description: "project", type: "project", body: "p\n" });
    const entries = indexEntries((await store.readIndex()).text);
    assert.equal(entries.length, 5);
    const names = entries.map((line) => line.match(/^- \[([^\]]+)\]/)?.[1]);
    assert.deepEqual(names, ["a-user", "b-user", "b-feedback", "a-project", "z-reference"]);
  });
});

test("索引超过 200 行时截断并追加 WARNING", async () => {
  await withTempDir("index-lines", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics"), { recursive: true });
    for (let index = 0; index < 205; index += 1) {
      await putTopic(memoryDir, `topics/topic-${String(index).padStart(3, "0")}.md`, {
        name: `topic-${String(index).padStart(3, "0")}`,
        description: "short description",
      });
    }
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const index = await store.readIndex();
    assert.equal(index.truncated, true);
    assert.ok(index.lines <= 200, `index lines ${index.lines}`);
    assert.match(index.text, /\[WARNING\]/);
    assert.ok(index.text.endsWith("\n"));
    assert.ok(Buffer.byteLength(index.text, "utf8") <= 25_000);
  });
});

test("索引超过 25,000 字节时按最后一个换行截断并追加 WARNING", async () => {
  await withTempDir("index-bytes", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics"), { recursive: true });
    const longDescription = "细节".repeat(100);
    for (let index = 0; index < 150; index += 1) {
      await putTopic(memoryDir, `topics/long-${index}.md`, {
        name: `long-${index}`,
        description: longDescription,
      });
    }
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const index = await store.readIndex();
    assert.equal(index.truncated, true);
    assert.match(index.text, /\[WARNING\]/);
    assert.ok(Buffer.byteLength(index.text, "utf8") <= 25_000);
    assert.ok(index.text.endsWith("\n"));
  });
});

test("初始化从 topics 重建索引，损坏主题只跳过并留下诊断", async () => {
  await withTempDir("rebuild", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics"), { recursive: true });
    await putTopic(memoryDir, "topics/good.md", { name: "good", description: "healthy" });
    await writeFile(path.join(memoryDir, "topics", "broken.md"), "---\nname: broken\n", "utf8");
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const index = await store.readIndex();
    assert.match(index.text, /good/);
    assert.doesNotMatch(index.text, /broken/);
    assert.ok(store.diagnostics.length >= 1, "损坏主题应留下诊断");
    const list = await store.list();
    assert.deepEqual(list.map((header) => header.filename), ["topics/good.md"]);
  });
});

test(".dirty 标记会强制重建索引并在成功后删除", async () => {
  await withTempDir("dirty", async (root) => {
    const { store, memoryDir } = await openStore(root);
    await putTopic(memoryDir, "topics/one.md", { name: "one", description: "first" });
    await writeFile(path.join(memoryDir, "MEMORY.md"), "# Memory Index\n\n- [stale](topics/stale.md)\n", "utf8");
    await writeFile(path.join(memoryDir, ".dirty"), "rebuild me\n", "utf8");
    await store.initialize();
    const index = await store.readIndex();
    assert.match(index.text, /\[one\]/);
    assert.doesNotMatch(index.text, /stale/);
    await assert.rejects(lstat(path.join(memoryDir, ".dirty")), { code: "ENOENT" });
  });
});

test("外部删除最新主题后，索引 mtime 再新 initialize 也会按链接与扫描结果重建", async () => {
  await withTempDir("stale-delete", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const first = await store.save({ name: "first", description: "保留", type: "user", body: "a\n" });
    const second = await store.save({ name: "second", description: "即将被外部删除", type: "user", body: "b\n" });
    // 直接删文件、不经过 forget：索引里仍然有一条指向已不存在主题的链接。
    await unlink(topicPath(memoryDir, second.filename));
    // 把索引 mtime 推到未来，确保重建不是靠「索引落后于最新主题」这条旧条件碰巧触发。
    const future = new Date(Date.now() + 60_000);
    await utimes(path.join(memoryDir, "MEMORY.md"), future, future);

    const reopened = new MemoryStore(memoryDir);
    await reopened.initialize();
    const index = await reopened.readIndex();
    assert.match(index.text, /first/);
    assert.doesNotMatch(index.text, /second/);
    assert.equal(first.filename, "topics/first.md");
  });
});

test("forget 在 unlink 前的 .dirty 标记写不进去时失败且保留主题", async () => {
  await withTempDir("forget-dirty", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({ name: "keep-on-failure", description: "d", type: "feedback", body: "still here\n" });
    // 把 .dirty 变成目录：原子写无法把临时文件 rename 到这个路径上。
    await mkdir(path.join(memoryDir, ".dirty"));
    await assert.rejects(
      store.forget(saved.filename),
      /cannot mark memory index dirty/,
    );
    assert.match(await readFile(topicPath(memoryDir, saved.filename), "utf8"), /still here/);
    await rm(path.join(memoryDir, ".dirty"), { recursive: true, force: true });
  });
});

test("崩溃窗口留下的 .dirty 与直接删除主题都能在 initialize 时重建索引", async () => {
  await withTempDir("forget-crash", async (root) => {
    const { store, memoryDir } = await openStore(root);
    await store.save({ name: "kept", description: "d", type: "user", body: "k\n" });
    const gone = await store.save({ name: "gone", description: "d", type: "user", body: "g\n" });
    // 模拟 forget 在 unlink 之后、索引重建之前崩溃：主题已经不在，索引和 .dirty 还在。
    await unlink(topicPath(memoryDir, gone.filename));
    await writeFile(path.join(memoryDir, ".dirty"), "index rebuild pending after forget\n", "utf8");

    const reopened = new MemoryStore(memoryDir);
    await reopened.initialize();
    const index = await reopened.readIndex();
    assert.match(index.text, /kept/);
    assert.doesNotMatch(index.text, /gone/);
    await assert.rejects(lstat(path.join(memoryDir, ".dirty")), { code: "ENOENT" });
  });
});

test("主题存在但索引为空且 mtime 更新时，initialize 双向比对后重建", async () => {
  await withTempDir("empty-index", async (root) => {
    const { store, memoryDir } = await openStore(root);
    await putTopic(memoryDir, "topics/lonely.md", { name: "lonely", description: "only topic" });
    const indexFile = path.join(memoryDir, "MEMORY.md");
    await writeFile(indexFile, "# Memory Index\n", "utf8");
    // 索引比主题更新，旧逻辑只看 mtime 会认为它是最新的。
    const future = new Date(Date.now() + 60_000);
    await utimes(indexFile, future, future);

    await store.initialize();
    assert.match((await store.readIndex()).text, /lonely/);
  });
});

test("索引只写了部分主题且 mtime 更新时，initialize 补齐缺失链接", async () => {
  await withTempDir("partial-index", async (root) => {
    const { store, memoryDir } = await openStore(root);
    await putTopic(memoryDir, "topics/alpha.md", { name: "alpha", description: "first" });
    await putTopic(memoryDir, "topics/beta.md", { name: "beta", description: "second" });
    const indexFile = path.join(memoryDir, "MEMORY.md");
    await writeFile(
      indexFile,
      "# Memory Index\n\n- [alpha](topics/alpha.md) — first\n",
      "utf8",
    );
    const future = new Date(Date.now() + 60_000);
    await utimes(indexFile, future, future);

    await store.initialize();
    const index = await store.readIndex();
    assert.match(index.text, /alpha/);
    assert.match(index.text, /beta/);
  });
});

test("被截断的索引不会因为尾部主题不在索引里而每次启动都重建", async () => {
  await withTempDir("truncated-stable", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics"), { recursive: true });
    for (let index = 0; index < 80; index += 1) {
      await putTopic(memoryDir, `topics/long-${String(index).padStart(2, "0")}.md`, {
        name: `long-${index}`,
        description: "细节".repeat(100),
      });
    }
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const indexFile = path.join(memoryDir, "MEMORY.md");
    const firstText = await readFile(indexFile, "utf8");
    assert.match(firstText, /\[WARNING\]/);
    const firstMtime = (await stat(indexFile)).mtimeMs;

    const reopened = new MemoryStore(memoryDir);
    await reopened.initialize();
    assert.equal(await readFile(indexFile, "utf8"), firstText);
    assert.equal((await stat(indexFile)).mtimeMs, firstMtime, "截断索引被误判为陈旧并重写");
  });
});

test("初始化递归清理嵌套目录里的 .tmp-*，不碰普通文件", async () => {
  await withTempDir("tmp-cleanup", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics", "nested"), { recursive: true });
    const old = new Date("2000-01-01T00:00:00Z");
    const rootTmp = path.join(memoryDir, ".tmp-old-root");
    const topicTmp = path.join(memoryDir, "topics", ".tmp-old-topic");
    const freshTmp = path.join(memoryDir, "topics", ".tmp-fresh-topic");
    const nestedTmp = path.join(memoryDir, "topics", "nested", ".tmp-nested-topic");
    const keep = path.join(memoryDir, "topics", "nested", "keep.md");
    await writeFile(rootTmp, "half written", "utf8");
    await writeFile(topicTmp, "half written", "utf8");
    await writeFile(freshTmp, "half written", "utf8");
    await writeFile(nestedTmp, "half written", "utf8");
    await writeFile(keep, "real topic", "utf8");
    await utimes(rootTmp, old, old);
    await utimes(topicTmp, old, old);
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    await assert.rejects(lstat(rootTmp), { code: "ENOENT" });
    await assert.rejects(lstat(topicTmp), { code: "ENOENT" });
    await assert.rejects(lstat(freshTmp), { code: "ENOENT" });
    await assert.rejects(lstat(nestedTmp), { code: "ENOENT" });
    assert.equal(await readFile(keep, "utf8"), "real topic");
  });
});

test("保存、读取、忘记主题并同步维护索引", async () => {
  await withTempDir("crud", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "用户偏好",
      description: "回答用中文",
      type: "user",
      body: "始终用中文回答。\n",
    });
    assert.match(saved.filename, /^topics\/user-[a-f0-9]{8}\.md$/);
    assert.equal(saved.indexUpdated, true);
    assert.match((await store.readIndex()).text, /用户偏好/);

    const read = await store.read(saved.filename);
    assert.equal(read.header.type, "user");
    assert.equal(read.content, "始终用中文回答。\n");
    assert.equal(read.truncated, false);

    const forgotten = await store.forget(saved.filename);
    assert.deepEqual(forgotten, { filename: saved.filename, deleted: true, indexUpdated: true });
    await assert.rejects(lstat(topicPath(memoryDir, saved.filename)), { code: "ENOENT" });
    assert.equal((await store.readIndex()).text, "# Memory Index\n");

    const again = await store.forget(saved.filename);
    assert.equal(again.deleted, false);
    assert.equal(again.indexUpdated, true);
  });
});

test("frontmatter 往返保留名称、描述、类型与 updated", async () => {
  await withTempDir("frontmatter", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const name = "带引号与冒号：\"测试\"";
    const description = "描述里也有：冒号与 [方括号]";
    const body = "规则：先跑测试。\n\n**Why:** 回归成本更低。\n";
    const saved = await store.save({ name, description, type: "project", body });
    const read = await store.read(saved.filename);
    assert.equal(read.header.name, name);
    assert.equal(read.header.description, description);
    assert.equal(read.header.type, "project");
    assert.match(read.header.updated, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(read.content, body);
    const raw = await readFile(topicPath(memoryDir, saved.filename), "utf8");
    assert.match(raw, /^---\n/);
    assert.match(raw, /metadata:\n  type: project\n/);
    assert.match(raw, /  updated: \d{4}-\d{2}-\d{2}\n/);
  });
});

test("递归扫描 topics、兼容顶层 type 并让 metadata.type 优先", async () => {
  await withTempDir("nested-frontmatter", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics", "nested"), { recursive: true });
    await writeFile(
      path.join(memoryDir, "topics", "nested", "old.md"),
      "---\nname: \"old format\"\ndescription: \"top-level type\"\ntype: project\n---\n\n旧格式正文\n",
      "utf8",
    );
    await writeFile(
      path.join(memoryDir, "topics", "metadata-wins.md"),
      "---\nname: \"metadata wins\"\ndescription: \"nested type\"\ntype: project\nmetadata:\n  type: feedback\n---\n\n正文\n",
      "utf8",
    );
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const list = await store.list();
    assert.deepEqual(list.map((header) => header.filename).sort(), [
      "topics/metadata-wins.md",
      "topics/nested/old.md",
    ]);
    const old = list.find((header) => header.filename === "topics/nested/old.md");
    assert.equal(old.type, "project");
    const nested = list.find((header) => header.filename === "topics/metadata-wins.md");
    assert.equal(nested.type, "feedback");
    const read = await store.read("topics/nested/old.md");
    assert.equal(read.content, "旧格式正文\n");
    assert.match((await store.readIndex()).text, /old format/);
  });
});

test("更新主题后 revision 变化，旧 revision 不能再覆盖", async () => {
  await withTempDir("revision", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const first = await store.save({
      name: "项目约束",
      description: "冻结期不改接口",
      type: "project",
      body: "冻结期不要改公开接口。\n",
    });
    const before = await store.read(first.filename);
    assert.equal(first.revision, before.revision);

    const second = await store.save({
      filename: first.filename,
      name: "项目约束",
      description: "冻结期不改接口",
      type: "project",
      body: "冻结期只修 bug。\n",
    });
    assert.equal(second.updated, true);
    assert.notEqual(second.revision, first.revision);
    const after = await store.read(first.filename);
    assert.notEqual(after.revision, before.revision);

    await writeFile(topicPath(memoryDir, first.filename), "外部改动\n", "utf8");
    await assert.rejects(
      store.save(
        {
          filename: first.filename,
          name: "项目约束",
          description: "冻结期不改接口",
          type: "project",
          body: "不能覆盖。\n",
        },
        { expectedRevision: after.revision },
      ),
      (error) => error instanceof MemoryConflictError && error.filename === first.filename,
    );
    assert.equal(await readFile(topicPath(memoryDir, first.filename), "utf8"), "外部改动\n");
  });
});

test("正文超过 3,600 字节或序列化文件超过 4,096 字节时拒绝写入", async () => {
  await withTempDir("limits", async (root) => {
    const { store, memoryDir } = await openStore(root);
    await assert.rejects(
      store.save({ name: "too-big-body", description: "d", type: "user", body: "x".repeat(3_601) }),
      (error) => error instanceof MemoryValidationError && /3600|3,600/.test(error.message),
    );
    await assert.rejects(
      store.save({
        name: "名".repeat(80),
        description: "描".repeat(300),
        type: "user",
        body: "x".repeat(3_600),
      }),
      (error) => error instanceof MemoryValidationError && /4096|4,096/.test(error.message),
    );
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await readdir(path.join(memoryDir, "topics")), []);
  });
});

test("Windows 上覆盖只读目标失败时保留旧主题，绝不先删目标再 rename", async (t) => {
  // 原子替换 helper 不导出，这里从真实 save 路径验证失败语义：目标文件只读时 Windows 的
  // rename 覆盖会失败（EEXIST/EPERM/EACCES），实现必须有界重试后抛错，并保持旧文件原样。
  // 旧实现会先 unlink 目标再重试一次 rename，第二次仍失败时旧主题就永久丢了；本用例守着这条。
  if (!isWindows) {
    t.skip("只读目标阻止 rename 覆盖是 Windows 语义；其他平台的原子 rename 直接成功");
    return;
  }
  await withTempDir("atomic-readonly", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({ name: "atomic", description: "first", type: "user", body: "old body\n" });
    const file = topicPath(memoryDir, saved.filename);
    const before = await readFile(file, "utf8");
    // Windows 的 chmod 写位对应 read-only 属性；rename 覆盖只读目标会失败。
    await chmod(file, 0o444);
    try {
      await assert.rejects(
        store.save({
          filename: saved.filename,
          name: "atomic",
          description: "second",
          type: "user",
          body: "new body\n",
        }),
      );
      assert.equal(await readFile(file, "utf8"), before, "失败后旧目标必须原样保留");
    } finally {
      await chmod(file, 0o666);
    }
    // 临时文件也必须清掉，不能把半写文件留在 topics/ 里。
    assert.equal((await readdir(path.join(memoryDir, "topics"))).filter((name) => name.startsWith(".tmp-")).length, 0);
  });
});

test("读取超大主题只返回 4,096 字节与 200 行，并报告截断", async () => {
  await withTempDir("bounded-read", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics"), { recursive: true });
    const file = path.join(memoryDir, "topics", "huge.md");
    const frontmatter = "---\nname: \"huge\"\ndescription: \"large\"\nmetadata:\n  type: user\n---\n\n";
    const body = "0123456789\n".repeat(120_000);
    await writeFile(file, frontmatter + body, "utf8");
    assert.ok((await stat(file)).size > 1_000_000);

    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const started = Date.now();
    const read = await store.read("topics/huge.md");
    const elapsed = Date.now() - started;
    assert.equal(read.header.name, "huge");
    assert.equal(read.truncated, true);
    assert.ok(Buffer.byteLength(read.content, "utf8") <= 4_096);
    assert.ok(read.content.split("\n").length <= 201, `lines ${read.content.split("\n").length}`);
    assert.ok(read.bytes <= 4_096);
    assert.ok(read.header.bytes > 1_000_000);
    assert.ok(elapsed < 3_000, `read took ${elapsed}ms`);
  });
});

test("扫描索引最多返回 200 个主题；超出上限后 save 返回 partial scan 警告", async () => {
  await withTempDir("scan-cap", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(path.join(memoryDir, "topics"), { recursive: true });
    for (let index = 0; index < 250; index += 1) {
      await putTopic(memoryDir, `topics/topic-${String(index).padStart(3, "0")}.md`, {
        name: `topic-${index}`,
        description: "d",
        body: "b\n",
      });
    }
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const list = await store.list();
    assert.equal(list.length, 200);
    assert.ok(
      store.diagnostics.some((line) => /partial scan; some topics may be omitted/.test(line)),
      "initialize 也必须把部分扫描暴露在诊断里",
    );

    const saved = await store.save({ name: "over-cap", description: "d", type: "user", body: "x\n" });
    assert.equal(saved.indexUpdated, true);
    assert.match(saved.warning ?? "", /partial scan.*topics may be omitted/);
  });
});

test("并行保存两个主题不会互相丢失更新", async () => {
  await withTempDir("concurrent", async (root) => {
    const { store } = await openStore(root);
    const [one, two] = await Promise.all([
      store.save({ name: "alpha", description: "first", type: "feedback", body: "a\n" }),
      store.save({ name: "beta", description: "second", type: "project", body: "b\n" }),
    ]);
    assert.equal(one.created, true);
    assert.equal(two.created, true);
    const list = await store.list();
    assert.deepEqual(list.map((header) => header.filename).sort(), ["topics/alpha.md", "topics/beta.md"]);
    const index = (await store.readIndex()).text;
    assert.match(index, /alpha/);
    assert.match(index, /beta/);
  });
});

test("锁被活进程占用时保存返回 MemoryBusyError 且不删锁", async () => {
  await withTempDir("busy", async (root) => {
    const { store, memoryDir } = await openStore(root, { lockTimeoutMs: 80 });
    const lock = await putLock(memoryDir);
    await assert.rejects(
      store.save({ name: "blocked", description: "d", type: "user", body: "x\n" }),
      (error) => error instanceof MemoryBusyError && error.code === "busy",
    );
    assert.equal((await stat(lock)).isFile(), true);
    assert.equal(JSON.parse(await readFile(lock, "utf8")).token, "held-token");
    assert.deepEqual(await store.list(), []);
  });
});

test("锁写入后读不回 token 时清理自己刚建的锁并报 busy", async () => {
  await withTempDir("lock-readback", async (root) => {
    const { store, memoryDir } = await openStore(root);
    // 模拟「写成功了但读回失败」：真实环境里可能是权限/杀毒软件短暂锁住文件。
    // readLockHolder 是编译期 private，运行时仍是实例方法；这个替身只影响本用例。
    store.readLockHolder = () => undefined;
    await assert.rejects(
      store.save({ name: "blocked", description: "d", type: "user", body: "x\n" }),
      (error) => error instanceof MemoryBusyError && /could not be verified/.test(error.message),
    );
    await assert.rejects(lstat(path.join(memoryDir, ".lock")), { code: "ENOENT" });
  });
});

test("释放锁时读失败会在有界重试后清理自己创建的锁并记诊断", async () => {
  await withTempDir("lock-release-read", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const started = Date.now();
    await store.withLock(async () => {
      // 锁已经由本进程创建；进入临界区后让读锁一直失败。释放路径不能只读一次就放弃，
      // 否则这个锁会永久留下。readLockHolder 是运行时仍可替换的实例方法。
      store.readLockHolder = () => undefined;
    });
    assert.ok(Date.now() - started >= 50, "释放前应先做有界读重试，而不是一次失败就放弃");
    await assert.rejects(lstat(path.join(memoryDir, ".lock")), { code: "ENOENT" });
    assert.ok(
      store.diagnostics.some((line) => /could not be read while releasing; removed it best-effort/.test(line)),
      store.diagnostics.join("\n"),
    );
  });
});

test("同主机且 PID 已死的陈旧锁会被回收", async (t) => {
  const deadPid = findDeadPid();
  if (deadPid === undefined) {
    t.skip("找不到可证明已死的 PID");
    return;
  }
  await withTempDir("stale-lock", async (root) => {
    const { store, memoryDir } = await openStore(root, { lockTimeoutMs: 500 });
    await putLock(memoryDir, { token: "stale", pid: deadPid, mtime: new Date("2000-01-01T00:00:00Z") });
    const saved = await store.save({ name: "recovered", description: "d", type: "user", body: "x\n" });
    assert.equal(saved.created, true);
    await assert.rejects(lstat(path.join(memoryDir, ".lock")), { code: "ENOENT" });
  });
});

test("mtime 很旧但 PID 仍活着的锁不会被删除", async () => {
  await withTempDir("live-lock", async (root) => {
    const { store, memoryDir } = await openStore(root, { lockTimeoutMs: 80 });
    const lock = await putLock(memoryDir, {
      token: "live-token",
      pid: process.pid,
      mtime: new Date("2000-01-01T00:00:00Z"),
    });
    await assert.rejects(
      store.save({ name: "blocked", description: "d", type: "user", body: "x\n" }),
      (error) => error instanceof MemoryBusyError,
    );
    assert.equal(JSON.parse(await readFile(lock, "utf8")).token, "live-token");
  });
});

test("读取后主题被删除时，extractor 带 revision 保存不会复活它", async () => {
  await withTempDir("no-resurrection", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "临时结论",
      description: "即将被删除",
      type: "project",
      body: "旧内容\n",
    });
    const read = await store.read(saved.filename);
    const generation = await store.generation();
    await unlink(topicPath(memoryDir, saved.filename));
    await assert.rejects(
      store.save(
        {
          filename: saved.filename,
          name: "临时结论",
          description: "即将被删除",
          type: "project",
          body: "复活内容\n",
        },
        { expectedRevision: read.revision, mode: "extractor", expectedGeneration: generation },
      ),
      (error) => error instanceof MemoryConflictError,
    );
    await assert.rejects(lstat(topicPath(memoryDir, saved.filename)), { code: "ENOENT" });
  });
});

test("带旧 revision 的 forget 在主题被外部修改后冲突", async () => {
  await withTempDir("forget-conflict", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "待删除",
      description: "d",
      type: "feedback",
      body: "内容\n",
    });
    const read = await store.read(saved.filename);
    const generation = await store.generation();
    await writeFile(topicPath(memoryDir, saved.filename), "外部改动\n", "utf8");
    await assert.rejects(
      store.forget(saved.filename, {
        expectedRevision: read.revision,
        mode: "extractor",
        expectedGeneration: generation,
      }),
      (error) => error instanceof MemoryConflictError,
    );
    assert.equal(await readFile(topicPath(memoryDir, saved.filename), "utf8"), "外部改动\n");
  });
});

test("读取后主题被删除时，带 expectedRevision 的 forget 报冲突而不是 deleted:false", async () => {
  await withTempDir("forget-missing", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({ name: "待删除", description: "d", type: "feedback", body: "内容\n" });
    const read = await store.read(saved.filename);
    const generation = await store.generation();
    await unlink(topicPath(memoryDir, saved.filename));
    await assert.rejects(
      store.forget(saved.filename, {
        expectedRevision: read.revision,
        mode: "extractor",
        expectedGeneration: generation,
      }),
      (error) => error instanceof MemoryConflictError,
    );
  });
});

test("索引重建失败时保留主题、返回 warning 并写 .dirty", async () => {
  await withTempDir("index-failure", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const indexFile = path.join(memoryDir, "MEMORY.md");
    await unlink(indexFile);
    await mkdir(indexFile);
    const saved = await store.save({
      name: "保留我",
      description: "索引写不了也不能丢",
      type: "feedback",
      body: "主题必须保留。\n",
    });
    assert.equal(saved.indexUpdated, false);
    assert.match(saved.warning, /index/i);
    assert.equal((await store.list()).length, 1);
    assert.equal(await readFile(topicPath(memoryDir, saved.filename), "utf8").then((text) => text.includes("主题必须保留")), true);
    await assert.doesNotReject(lstat(path.join(memoryDir, ".dirty")));

    // 修好索引路径后，下一次 initialize 应据 .dirty 重建，并把标记删掉。
    await rm(indexFile, { recursive: true, force: true });
    await store.initialize();
    assert.match((await store.readIndex()).text, /保留我/);
    await assert.rejects(lstat(path.join(memoryDir, ".dirty")), { code: "ENOENT" });
  });
});

test("readIndex 读取 25KB 上限之外的索引并报告截断", async () => {
  await withTempDir("index-read-cap", async (root) => {
    const memoryDir = path.join(root, "memory");
    await mkdir(memoryDir, { recursive: true });
    const line = "- [padding](topics/padding.md) — " + "x".repeat(80) + "\n";
    await writeFile(path.join(memoryDir, "MEMORY.md"), "# Memory Index\n" + line.repeat(400), "utf8");
    const store = new MemoryStore(memoryDir);
    const index = await store.readIndex();
    assert.equal(index.truncated, true);
    assert.ok(Buffer.byteLength(index.text, "utf8") <= 25_000);
    assert.ok(index.bytes <= 25_000);
    assert.ok(index.lines <= 200);
    assert.ok((await stat(path.join(memoryDir, "MEMORY.md"))).size > 25_000);
  });
});

/* --------------------------- 同步有界读取（供注入使用） --------------------------- */

test("readIndexSync/readSync 与异步读取结果一致，且不整文件读取", async () => {
  await withTempDir("sync-read", async (root) => {
    const { store } = await openStore(root);
    const saved = await store.save({
      name: "同步读取",
      description: "注入阶段用的是同步有界读取",
      type: "feedback",
      body: "这是一段正文。\n",
    });

    // 两条路径必须共用同一套解析与截断口径，否则注入看到的和工具读到的不一致。
    assert.deepEqual(store.readIndexSync(), await store.readIndex());
    assert.deepEqual(store.readSync(saved.filename), await store.read(saved.filename));

    // 大文件也只读 4KB/200 行，并报告截断；不先整文件读再截。
    const bigFile = topicPath(path.join(root, "memory"), "topics/big.md");
    await mkdir(path.dirname(bigFile), { recursive: true });
    await writeFile(
      bigFile,
      "---\nname: \"big\"\ndescription: \"large\"\nmetadata:\n  type: user\n---\n\n" +
        "0123456789\n".repeat(120_000),
      "utf8",
    );
    assert.ok((await stat(bigFile)).size > 1_000_000);
    const syncBig = store.readSync("topics/big.md");
    assert.equal(syncBig.truncated, true);
    assert.ok(Buffer.byteLength(syncBig.content, "utf8") <= 4_096);
    assert.ok(syncBig.content.split("\n").length <= 201);
    assert.ok(syncBig.header.bytes > 1_000_000);
  });
});

test("外部更新或删除后，下一次同步读取立即看到磁盘现状", async () => {
  await withTempDir("sync-live", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "会被外部改动",
      description: "同步读取没有缓存",
      type: "project",
      body: "旧正文\n",
    });
    assert.equal(store.readSync(saved.filename).content, "旧正文\n");

    // 模拟别的进程直接改文件：同步读取必须重新打开，而不是复用上一次结果。
    await putTopic(memoryDir, saved.filename, {
      name: "会被外部改动",
      description: "同步读取没有缓存",
      type: "project",
      body: "新正文\n",
    });
    assert.equal(store.readSync(saved.filename).content, "新正文\n");

    const externalIndex = "# Memory Index\n\n- [external](topics/external.md) — 外部索引\n";
    await writeFile(path.join(memoryDir, "MEMORY.md"), externalIndex, "utf8");
    assert.equal(store.readIndexSync().text, externalIndex);

    await unlink(topicPath(memoryDir, saved.filename));
    assert.throws(
      () => store.readSync(saved.filename),
      (error) => error instanceof MemoryValidationError && /not found/i.test(error.message),
    );
  });
});

test("readSync 拒绝路径穿越与符号链接，不返回越界内容", async (t) => {
  await withTempDir("sync-security", async (root) => {
    const { store, memoryDir } = await openStore(root);
    for (const filename of ["../outside.md", "/etc/passwd", "topics\\escape.md", "topics/a\u0000b.md", "MEMORY.md"]) {
      assert.throws(
        () => store.readSync(filename),
        (error) => error instanceof MemoryValidationError,
        `应拒绝 ${JSON.stringify(filename)}`,
      );
    }

    // Windows 没开发者模式时创建符号链接会失败；失败就跳过链接那一段，不制造假红。
    const { symlink } = await import("node:fs/promises");
    const target = path.join(root, "outside.md");
    await writeFile(target, "outside secret\n", "utf8");
    const link = topicPath(memoryDir, "topics/link.md");
    try {
      await symlink(target, link, "file");
    } catch {
      t.diagnostic("当前环境不能创建符号链接，跳过链接断言");
      return;
    }
    assert.throws(
      () => store.readSync("topics/link.md"),
      (error) => error instanceof MemoryValidationError && /symbolic link|not a regular file/i.test(error.message),
    );
  });
});

/* ------------------------- 来源引用与会话删除保护 ------------------------- */

test("来源元数据：写入 frontmatter、读取可还原，非法来源被拒绝", async () => {
  await withTempDir("sources", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "带来源的主题",
      description: "declares source sessions",
      type: "project",
      body: "来源是会话。\n",
      sources: ["session-a", "session-b"],
    });
    const text = await readFile(topicPath(memoryDir, saved.filename), "utf8");
    assert.match(text, /sources:/);
    const headers = await store.list();
    const header = headers.find((entry) => entry.filename === saved.filename);
    assert.deepEqual(header.sourceSessions, ["session-a", "session-b"]);
    assert.equal(header.sourceSessionsInvalid, undefined);

    // 来源列表不合法时整条写入被拒绝，不落半截文件。
    await assert.rejects(
      store.save({
        name: "坏来源",
        description: "invalid source",
        type: "project",
        body: "坏来源。\n",
        sources: ["../escape"],
      }),
      (error) => error instanceof MemoryValidationError && /valid session ids/.test(error.message),
    );
  });
});

test("会话删除准入：依赖主题拒绝，登记后同一 Store 锁内阻止来源写回", async () => {
  await withTempDir("session-delete", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const saved = await store.save({
      name: "依赖主题",
      description: "depends on session-x",
      type: "project",
      body: "依赖会话 x。\n",
      sources: ["session-x"],
    });

    const refused = await store.beginSessionDeletion("session-x");
    assert.equal(refused.allowed, false);
    assert.match(refused.reason ?? "", /depends on this session/);
    assert.equal((await store.sessionDeletions()).length, 0, "被拒绝时不登记删除意图");

    await store.forget(saved.filename);
    const admitted = await store.beginSessionDeletion("session-x");
    assert.equal(admitted.allowed, true);
    if (!admitted.allowed) throw new Error("expected admission");
    assert.equal((await store.sessionDeletions())[0].status, "pending");

    // 已登记（尚未 complete）的会话不能再作为来源写入：旧任务不能借此复活依赖。
    await assert.rejects(
      store.save({
        name: "复活依赖",
        description: "must not recreate the dependency",
        type: "project",
        body: "不应写回。\n",
        sources: ["session-x"],
      }),
      (error) => error instanceof MemoryRetentionError && /explicitly deleted/.test(error.message),
    );

    await store.completeSessionDeletion("session-x", admitted.operationId, { ok: true });
    const entries = await store.sessionDeletions();
    assert.equal(entries[0].status, "complete");
    // 完成记录跨 Store 重启保留：下一次 initialize 读回同一保护。
    const reopened = new MemoryStore(memoryDir);
    await reopened.initialize();
    assert.equal((await reopened.sessionDeletions())[0].status, "complete");
  });
});

test("会话删除保护：损坏的删除记录让身份状态整体失效，不静默忽略", async () => {
  await withTempDir("session-delete-corrupt", async (root) => {
    const { store, memoryDir } = await openStore(root);
    const admitted = await store.beginSessionDeletion("session-y");
    assert.equal(admitted.allowed, true);
    const identityPath = path.join(memoryDir, MEMORY_IDENTITY_FILE);
    const identity = JSON.parse(await readFile(identityPath, "utf8"));
    identity.deletedSessions[0].status = "half-deleted";
    await writeFile(identityPath, JSON.stringify(identity), "utf8");
    await assert.rejects(
      store.sessionDeletions(),
      (error) => error instanceof MemoryRetentionError && /invalid session deletion record/.test(error.message),
    );
  });
});


test("回收声明遗留不再永久阻塞已死 Store owner", async (t) => {
  const deadPid = findDeadPid();
  if (deadPid === undefined) { t.skip("找不到可证明已死的 PID"); return; }
  await withTempDir("abandoned-reclaim", async (root) => {
    const { store, memoryDir } = await openStore(root, { lockTimeoutMs: 1000 });
    const { createHash } = await import("node:crypto");
    await putLock(memoryDir, { token: "dead-owner", pid: deadPid });
    await writeFile(path.join(memoryDir, ".lock.reclaim-" + createHash("sha256").update("dead-owner").digest("hex")), "");
    assert.equal((await store.save({ name: "recovered", description: "d", type: "user", body: "ok\n" })).created, true);
  });
});

test("模型整理主题时保留原来源并合并新证据，不能删除有依赖的会话", async () => {
  await withTempDir("merge-sources", async (root) => {
    const { store } = await openStore(root);
    const initial = { name: "evidence", description: "d", type: "project", body: "old\n", sources: ["session-a"] };
    const saved = await store.save(initial);
    const result = await store.save({ ...initial, filename: saved.filename, body: "new\n", sources: ["session-b"] },
      { expectedRevision: saved.revision, preserveSources: true });
    assert.equal(result.updated, true);
    assert.deepEqual((await store.read(saved.filename)).header.sourceSessions, ["session-a", "session-b"]);
    assert.equal((await store.beginSessionDeletion("session-a")).allowed, false);
    assert.equal((await store.beginSessionDeletion("session-b")).allowed, false);
  });
});
