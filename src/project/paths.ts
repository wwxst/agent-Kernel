/**
 * 文件目的：把「当前工作区属于哪个项目」算成一个稳定、可读、跨进程一致的标识，并给出项目数据目录的基址。
 *
 * 没有这层，记忆目录和会话目录会各自实现一份 canonical root / project key：两边算法一旦漂移，
 * 同一个项目就会分裂成两个 key，记忆与会话对不上号。这里只放两边真正共用的路径身份计算，
 * 不决定具体子目录（memory / sessions 各自决定），也不创建目录、不写文件。
 *
 * 文件职责：负责 canonical project root（Git common dir 优先）、project key（slug + 路径哈希）、
 * `AGENT_PROJECT_HOME` 基址、`~` 展开、工作区内外判定与「目标必须不在工作区里」的校验。
 * 不负责记忆或会话的具体目录布局（归各自模块），不负责创建目录（归各自 store/writer）。
 *
 * 内容目录：
 *   - `canonicalProjectRoot()`：realpath + Git common dir；同一仓库的 linked worktree 得到同一个根。
 *   - `projectKeyForRoot()`：canonical root → `<slug>-<12 位哈希>`。
 *   - `defaultProjectHome()`：默认项目数据基址 `~/.agent-kernel`；具体子目录与覆盖变量由各模块决定。
 *   - `expandHome()`：`~` / `~/x` 展开。
 *   - `realpathAllowMissing()`：目标尚不存在时沿父目录解析真实路径。
 *   - `isInsideOrEqual()`：路径包含判定（Windows 大小写不敏感）。
 *   - `assertOutsideWorkspace()`：把「数据目录必须在仓库外」的校验统一成一处。
 *
 * 模块关系：只依赖 Node 内置模块；被 `memory/paths.ts` 与 `session/paths.ts` 复用，
 * 自身不依赖任何其它 `src/` 模块。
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

/** 默认数据基目录名。 */
const DEFAULT_HOME_DIR = ".agent-kernel";

/**
 * canonical project root：先 `realpath(root)`；在 Git 仓库里再取 `--git-common-dir` 的父目录，
 * 这样同一仓库的 linked worktree 共享一个 key。Git 不可用/不是仓库时退回 realpath(root)。
 */
export async function canonicalProjectRoot(root: string): Promise<string> {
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

/** 由 canonical root 算 project key：可读 slug + 路径 SHA-256 的前 12 位。 */
export function projectKeyForRoot(canonicalRoot: string): string {
  const normalized = normalizeCanonicalRoot(canonicalRoot);
  const slug = slugForName(path.basename(normalized));
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

/** 默认项目数据基目录 `~/.agent-kernel`；各模块再拼自己的 `projects/<key>/...`。 */
export function defaultProjectHome(): string {
  return path.join(homedir(), DEFAULT_HOME_DIR);
}

/** `~` / `~/x` 展开；其它形式原样返回，由调用方继续校验。 */
export function expandHome(value: string): string {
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
export async function realpathAllowMissing(target: string): Promise<string> {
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
export function isInsideOrEqual(candidate: string, parent: string): boolean {
  const from = process.platform === "win32" ? parent.toLowerCase() : parent;
  const to = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const relative = path.relative(from, to);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * 断言数据目录在 workspace 之外。两边都按真实路径比较，目录还不存在时按最近存在的父目录展开；
 * Windows 上大小写不敏感。`label` 只用于错误文案（例如 memory / sessions）。
 */
export async function assertOutsideWorkspace(
  directory: string,
  root: string,
  label: string,
): Promise<void> {
  if (directory.includes("\0")) {
    throw new Error(`${label} must not contain NUL`);
  }
  const canonicalRoot = await canonicalProjectRoot(root);
  const canonicalDir = await realpathAllowMissing(directory);
  if (isInsideOrEqual(canonicalDir, canonicalRoot)) {
    throw new Error(`${label} must be outside the workspace: "${directory}" is inside "${canonicalRoot}"`);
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
