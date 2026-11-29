/**
 * 文件目的：把「当前项目」映射成一个稳定、可读、不会跑进仓库里的记忆目录。没有这层，两个 worktree 会各写一份
 * 记忆，用户改一个项目名就会换目录，`AGENT_MEMORY_DIR` 也可能把文件写回工作区。
 *
 * 文件职责：负责 canonical project root（Git common dir 优先）、project key（slug + 路径哈希）、默认
 * `~/.agent-kernel/projects/<key>/memory`、`AGENT_MEMORY_HOME` / `AGENT_MEMORY_DIR` 覆盖与安全校验。
 * 不负责创建目录或写任何文件（归 `store.ts`），也不负责判断记忆是否启用（归上层 session/CLI）。
 *
 * 内容目录：
 *   - `resolveMemoryDir()`：唯一的公开解析入口，返回最终的 memory 目录。
 *   - `projectKeyFor()`：只算 project key，供测试与诊断核对目录身份。
 *   - `memoryDirFor()`：不算覆盖，只算默认目录；测试用它验证 home 布局。
 *   - `assertMemoryDirOutsideWorkspace()`：把「目录必须在工作区外」单独暴露出来，便于测试与诊断复用。
 *   - 内部：`canonicalProjectRoot()`（realpath + git common dir）、`projectKeyForCanonical()`、
 *     `realpathAllowMissing()`（覆盖目录可能还不存在）、`isInsideOrEqual()`、`expandHome()`。
 *
 * 模块关系：只依赖 Node 内置的 `fs/promises`、`path`、`os`、`crypto`、`child_process`；
 * 被 `store.ts` 的调用方（session/CLI）与测试使用。它不 import 任何 memory 其它模块，避免路径层反过来依赖存储层。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const runGit = promisify(execFile);

/** 项目 key 里 slug 的最大长度；还剩 `-` + 12 位哈希。 */
const MAX_SLUG_CHARS = 40;

/** Windows 设备保留名；作为目录名的第一段时必须避开，否则在 Windows 上创建会失败。 */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 默认基目录：用户显式设置的 `AGENT_MEMORY_HOME`，否则 `~/.agent-kernel`。 */
const DEFAULT_HOME_DIR = ".agent-kernel";

/** 解析选项。`env` 默认取进程环境，测试可以完全隔离。 */
export interface ResolveMemoryDirOptions {
  root: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * 解析当前工作区对应的记忆目录。
 *
 * 默认布局是 `<base>/projects/<project-key>/memory`。`AGENT_MEMORY_DIR` 存在时直接使用它，但必须：
 * 绝对、不是根/盘符根、不是 UNC、没有 NUL、且不在 canonical workspace 内 —— 任何一条不满足都明确报错，
 * 不做「悄悄换个地方」的兜底。
 */
export async function resolveMemoryDir({
  root,
  env = process.env,
}: ResolveMemoryDirOptions): Promise<string> {
  const canonicalRoot = await canonicalProjectRoot(root);
  const key = projectKeyForCanonical(canonicalRoot);
  const override = env.AGENT_MEMORY_DIR?.trim();
  if (override !== undefined && override !== "") {
    return validateMemoryDirOverride(override, canonicalRoot);
  }
  return defaultMemoryDirFor(canonicalRoot, key, env);
}

/** 计算 project key：canonical root 的可读 slug + 路径 SHA-256 的前 12 位。 */
export async function projectKeyFor(root: string): Promise<string> {
  return projectKeyForCanonical(await canonicalProjectRoot(root));
}

/**
 * 只算默认记忆目录（忽略 `AGENT_MEMORY_DIR`）。`AGENT_MEMORY_HOME` 指向工作区内部时回退到真实 home，
 * 保证默认路径也满足「记忆目录在仓库外」。
 */
export async function memoryDirFor(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const canonicalRoot = await canonicalProjectRoot(root);
  const key = projectKeyForCanonical(canonicalRoot);
  return defaultMemoryDirFor(canonicalRoot, key, env);
}

/**
 * 断言 memory 目录在 workspace 之外。两边都按真实路径比较，覆盖目录还不存在时按最近存在的父目录展开；
 * Windows 上大小写不敏感。
 */
export async function assertMemoryDirOutsideWorkspace(
  memoryDir: string,
  root: string,
): Promise<void> {
  if (memoryDir.includes("\0")) {
    throw new Error("memory directory must not contain NUL");
  }
  const canonicalRoot = await canonicalProjectRoot(root);
  const canonicalDir = await realpathAllowMissing(memoryDir);
  if (isInsideOrEqual(canonicalDir, canonicalRoot)) {
    throw new Error(
      `memory directory must be outside the workspace: "${memoryDir}" is inside "${canonicalRoot}"`,
    );
  }
}

/**
 * canonical project root：先 `realpath(root)`；在 Git 仓库里再取 `--git-common-dir` 的父目录，
 * 这样同一仓库的 linked worktree 共享一个 key。Git 不可用/不是仓库时退回 realpath(root)。
 */
async function canonicalProjectRoot(root: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const commonDir = await gitCommonDir(canonicalRoot);
  if (commonDir === undefined) return canonicalRoot;
  try {
    const resolvedCommon = path.resolve(canonicalRoot, commonDir);
    const realCommon = await realpath(resolvedCommon);
    return path.dirname(realCommon);
  } catch {
    // Git 说有个 common dir，但它已经不可读（仓库被删/权限变化）：退回当前工作区，不让路径解析崩掉。
    return canonicalRoot;
  }
}

/** 读 `git rev-parse --git-common-dir`；任何失败都当作「不是 Git 仓库」。 */
async function gitCommonDir(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGit("git", ["-C", root, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const value = String(stdout).trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** 由 canonical root 算 key；由 `resolveMemoryDir` / `projectKeyFor` / `memoryDirFor` 共用。 */
function projectKeyForCanonical(canonicalRoot: string): string {
  const normalized = normalizeCanonicalRoot(canonicalRoot);
  const slug = slugForName(path.basename(normalized));
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

/**
 * Windows 上盘符小写、分隔符统一 `/` 后再哈希。POSIX 保持原样：反斜杠在 POSIX 文件名里是合法字符，
 * 不该被当成路径分隔符改掉。
 */
function normalizeCanonicalRoot(root: string): string {
  let normalized = process.platform === "win32" ? root.replace(/\\/g, "/") : root;
  if (/^[A-Za-z]:\//.test(normalized)) {
    normalized = normalized[0].toLowerCase() + normalized.slice(1);
  }
  return normalized;
}

/** 可读 slug：只留 `[A-Za-z0-9._-]`，最长 40；空/保留名有兜底。 */
function slugForName(name: string): string {
  const ascii = name.normalize("NFKD").replace(/[^\x00-\x7F]/g, " ");
  let slug = ascii
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/[-.]{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, MAX_SLUG_CHARS);
  if (slug === "" || slug === "." || slug === "..") slug = "project";
  if (WINDOWS_RESERVED.test(slug)) slug = `_${slug}`;
  return slug;
}

/** 默认目录；`AGENT_MEMORY_HOME` 落在工作区里时退回真实 home。 */
async function defaultMemoryDirFor(
  canonicalRoot: string,
  key: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const preferred = path.join(baseDir(env), "projects", key, "memory");
  if (!isInsideOrEqual(await realpathAllowMissing(preferred), canonicalRoot)) {
    return preferred;
  }
  const fallback = path.join(homedir(), DEFAULT_HOME_DIR, "projects", key, "memory");
  if (!isInsideOrEqual(await realpathAllowMissing(fallback), canonicalRoot)) {
    return fallback;
  }
  throw new Error(
    `cannot place memory directory outside the workspace: "${canonicalRoot}" contains both ` +
      `"${preferred}" and "${fallback}"`,
  );
}

/** `AGENT_MEMORY_HOME` 的基目录；空值等价于没设置。 */
function baseDir(env: NodeJS.ProcessEnv): string {
  const configured = env.AGENT_MEMORY_HOME?.trim();
  if (configured === undefined || configured === "") {
    return path.join(homedir(), DEFAULT_HOME_DIR);
  }
  if (configured.includes("\0")) throw new Error("AGENT_MEMORY_HOME must not contain NUL");
  return path.resolve(expandHome(configured));
}

/** 校验并返回 `AGENT_MEMORY_DIR` 覆盖路径；顺序保证每种错误都有独立、可操作的文案。 */
async function validateMemoryDirOverride(
  raw: string,
  canonicalRoot: string,
): Promise<string> {
  if (raw.includes("\0")) {
    throw new Error("AGENT_MEMORY_DIR must not contain NUL");
  }
  const expanded = expandHome(raw);
  // Windows 的 UNC 根（\\server\share）也是绝对路径；先拦，避免落到「根目录」判断里给出误导文案。
  if (/^[\\/]{2}/.test(expanded)) {
    throw new Error(`AGENT_MEMORY_DIR must not be a UNC path: "${raw}"`);
  }
  if (!path.isAbsolute(expanded)) {
    throw new Error(`AGENT_MEMORY_DIR must be an absolute path: "${raw}"`);
  }
  const resolved = path.resolve(expanded);
  if (path.parse(resolved).root === resolved || path.dirname(resolved) === resolved) {
    throw new Error(`AGENT_MEMORY_DIR must not be a filesystem root (or drive root): "${resolved}"`);
  }
  const canonicalDir = await realpathAllowMissing(resolved);
  if (isInsideOrEqual(canonicalDir, canonicalRoot)) {
    throw new Error(
      `AGENT_MEMORY_DIR must be outside the workspace: "${resolved}" is inside "${canonicalRoot}"`,
    );
  }
  return resolved;
}

/** `~` / `~/x` 展开；其它形式原样返回，由调用方继续校验。 */
function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}

/**
 * 真实路径；目标不存在时沿着父目录往上找，再把缺失的后缀接回去。覆盖目录允许第一次创建，
 * 所以不能要求它已经存在。已知边界：父目录在「找到真实路径」和「真正创建」之间被替换仍是 TOCTOU，
 * 这里只把路径解析做对，不冒充沙箱。
 */
async function realpathAllowMissing(target: string): Promise<string> {
  let current = path.resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) {
        return missing.length === 0 ? current : path.join(current, ...missing.reverse());
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/** 子路径是否等于父路径或落在父路径里面；Windows 比较前统一小写。 */
function isInsideOrEqual(candidate: string, parent: string): boolean {
  const from = process.platform === "win32" ? parent.toLowerCase() : parent;
  const to = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const relative = path.relative(from, to);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
