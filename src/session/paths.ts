/**
 * 文件目的：把「当前项目」映射成会话 JSONL 的目录，并保证它稳定、可读、不会写进仓库。
 *
 * 会话与记忆必须用同一套项目身份（否则同一仓库的会话和记忆会分到两个 key），但会话目录
 * 与记忆目录是两个独立子目录：会话是原始历史，记忆是长期事实。这里只算会话位置，不碰记忆。
 *
 * 文件职责：负责 `~/.agent-kernel/projects/<project-key>/sessions/` 的解析、`AGENT_SESSION_HOME`
 * 基目录覆盖、`AGENT_SESSION_DIR` 直接覆盖，以及「会话目录必须在工作区外」的校验。
 * 不负责创建目录、不负责写文件（归 `session.ts`），不负责决定会话 ID（归调用方或 Session）。
 *
 * 内容目录：
 *   - `resolveSessionDir()`：唯一的公开解析入口。
 *   - `sessionDirFor()`：只算默认目录，忽略直接覆盖；测试与诊断用。
 *   - 内部：`defaultSessionDirFor()`、`validateSessionDirOverride()`。
 *
 * 模块关系：依赖 `src/project/paths.ts` 与 Node 内置模块；被 `session.ts` 与 CLI 装配使用。
 */
import path from "node:path";
import {
  canonicalProjectRoot,
  defaultProjectHome,
  isInsideOrEqual,
  projectKeyForRoot,
  realpathAllowMissing,
  expandHome,
} from "../project/paths.ts";

export interface ResolveSessionDirOptions {
  root: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * 解析当前工作区对应的会话目录。
 *
 * 默认 `<home>/projects/<project-key>/sessions`。`AGENT_SESSION_DIR` 存在时直接使用，但必须：
 * 绝对、不是根/盘符根、不是 UNC、没有 NUL、且不在 canonical workspace 内。
 */
export async function resolveSessionDir({
  root,
  env = process.env,
}: ResolveSessionDirOptions): Promise<string> {
  const canonicalRoot = await canonicalProjectRoot(root);
  const key = projectKeyForRoot(canonicalRoot);
  const override = env.AGENT_SESSION_DIR?.trim();
  if (override !== undefined && override !== "") {
    return validateSessionDirOverride(override, canonicalRoot);
  }
  return defaultSessionDirFor(canonicalRoot, key, env);
}

/** 只算默认会话目录（忽略 `AGENT_SESSION_DIR`）。`AGENT_SESSION_HOME` 落在工作区里时回退真实 home。 */
export async function sessionDirFor(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const canonicalRoot = await canonicalProjectRoot(root);
  const key = projectKeyForRoot(canonicalRoot);
  return defaultSessionDirFor(canonicalRoot, key, env);
}

/** 默认目录；基目录落在工作区里时退回真实 home。 */
async function defaultSessionDirFor(
  canonicalRoot: string,
  key: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const preferred = path.join(baseDir(env), "projects", key, "sessions");
  if (!isInsideOrEqual(await realpathAllowMissing(preferred), canonicalRoot)) {
    return preferred;
  }
  const fallback = path.join(defaultProjectHome(), "projects", key, "sessions");
  if (!isInsideOrEqual(await realpathAllowMissing(fallback), canonicalRoot)) {
    return fallback;
  }
  throw new Error(
    `cannot place session directory outside the workspace: "${canonicalRoot}" contains both ` +
      `"${preferred}" and "${fallback}"`,
  );
}

/** `AGENT_SESSION_HOME` 的基目录；空值等价于没设置。 */
function baseDir(env: NodeJS.ProcessEnv): string {
  const configured = env.AGENT_SESSION_HOME?.trim();
  if (configured === undefined || configured === "") {
    return defaultProjectHome();
  }
  if (configured.includes("\0")) throw new Error("AGENT_SESSION_HOME must not contain NUL");
  return path.resolve(expandHome(configured));
}

/** 校验并返回 `AGENT_SESSION_DIR` 覆盖路径；每种错误都有独立、可操作的文案。 */
async function validateSessionDirOverride(
  raw: string,
  canonicalRoot: string,
): Promise<string> {
  if (raw.includes("\0")) {
    throw new Error("AGENT_SESSION_DIR must not contain NUL");
  }
  const expanded = expandHome(raw);
  if (/^[\\/]{2}/.test(expanded)) {
    throw new Error(`AGENT_SESSION_DIR must not be a UNC path: "${raw}"`);
  }
  if (!path.isAbsolute(expanded)) {
    throw new Error(`AGENT_SESSION_DIR must be an absolute path: "${raw}"`);
  }
  const resolved = path.resolve(expanded);
  if (path.parse(resolved).root === resolved || path.dirname(resolved) === resolved) {
    throw new Error(`AGENT_SESSION_DIR must not be a filesystem root (or drive root): "${resolved}"`);
  }
  const canonicalDir = await realpathAllowMissing(resolved);
  if (isInsideOrEqual(canonicalDir, canonicalRoot)) {
    throw new Error(
      `AGENT_SESSION_DIR must be outside the workspace: "${resolved}" is inside "${canonicalRoot}"`,
    );
  }
  return resolved;
}
