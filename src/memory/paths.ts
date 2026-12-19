/**
 * 文件目的：把「当前项目」映射成一个稳定、可读、不会跑进仓库里的记忆目录。没有这层，两个 worktree 会各写一份
 * 记忆，用户改一个项目名就会换目录，`AGENT_MEMORY_DIR` 也可能把文件写回工作区。
 *
 * 文件职责：负责记忆目录的解析：默认 `~/.agent-kernel/projects/<key>/memory`、`AGENT_MEMORY_HOME` 基目录、
 * `AGENT_MEMORY_DIR` 覆盖，以及「目录必须在工作区外」的校验。
 * 不负责创建目录或写任何文件（归 `store.ts`），也不负责判断记忆是否启用（归上层 session/CLI）。
 *
 * 内容目录：
 *   - `resolveMemoryDir()`：唯一的公开解析入口，返回最终的 memory 目录。
 *   - `projectKeyFor()`：只算 project key，供测试与诊断核对目录身份。
 *   - `memoryDirFor()`：不算覆盖，只算默认目录；测试用它验证 home 布局。
 *   - `assertMemoryDirOutsideWorkspace()`：把「目录必须在工作区外」单独暴露出来，便于测试与诊断复用。
 *   - 内部：`defaultMemoryDirFor()`、`validateMemoryDirOverride()`、`baseDir()`。
 *
 * 模块关系：依赖 `src/project/paths.ts`（canonical root、project key、真实路径与包含判定）与 Node 内置模块；
 * 被 `store.ts` 的调用方（session/CLI）与测试使用。它不 import 任何 memory 其它模块，避免路径层反过来依赖存储层。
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
  const key = projectKeyForRoot(canonicalRoot);
  const override = env.AGENT_MEMORY_DIR?.trim();
  if (override !== undefined && override !== "") {
    return validateMemoryDirOverride(override, canonicalRoot);
  }
  return defaultMemoryDirFor(canonicalRoot, key, env);
}

/** 计算 project key：canonical root 的可读 slug + 路径 SHA-256 的前 12 位。 */
export async function projectKeyFor(root: string): Promise<string> {
  return projectKeyForRoot(await canonicalProjectRoot(root));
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
  const key = projectKeyForRoot(canonicalRoot);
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
  const fallback = path.join(defaultProjectHome(), "projects", key, "memory");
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
    return defaultProjectHome();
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
