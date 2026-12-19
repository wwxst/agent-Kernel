/**
 * 文件目的：程序碰真实文件、跑真实命令的唯一入口。
 *
 * 它替调用方挡掉三件容易出事的事：
 *   1. 路径要算准。相对路径从工作区根目录算起，`..` 可以走出去，链接要解析到真实位置。
 *      这里不设边界 —— 能碰什么，由启动程序的那个操作系统账户决定（见 ADR-0019）。
 *   2. 输出要有上限。一条命令刷屏几万行，就能把给模型看的内容撑爆。
 *   3. 命令要有超时。命令可能永远不结束，比如起了个一直跑的服务。
 *
 * 文件职责：负责文件读写改、列目录、glob、grep、跑命令（前后台）、进程树清理。
 * 不负责把异常变成文本 —— 它出错就抛；折成 `ERROR:` 交给模型是 `core/tool-registry.ts` 的事。
 * 两边各管一段，改的时候不会互相牵动。
 *
 * 内容目录：
 *   - `Workspace`：九个方法 `read`（可按行取窗口）/ `write` / `edit` / `list` / `glob` /
 *     `grep`（起点可以是目录或单个文件）/ `run` / `readJobOutput` / `killJob`；
 *     内部有原子替换、路径解析、输出截断、进程树清理。
 *   - `createWorkspaceTools()`：把上面这些方法翻译成模型能调用的九个工具（含英文说明书）；
 *     文件类工具声明 `strictArguments`，参数写错直接报错而不是被静默忽略；
 *     `shell` 前台失败（非零退出 / 超时 / 取消）带 `isError:true`，内容保持原文，后台只返回任务编号。
 *   - `ReadEvidence` / `captureReadVersion()`：真实读取的路径、版本和有界预览，供压缩后恢复验证。
 *   - `WorkspaceOptions` / `ReadOptions` / `GrepOptions` / `BackgroundJob` / `JobOutput`：构造参数、
 *     read 的行窗口、grep 选项、后台任务登记、一次后台读取的结构化结果（含「是否有效等待」）。
 *   - `RegexGrep`：grep 的正则匹配线程客户端，超时或取消就 terminate。
 *   - 导出的小工具：`fillBuffer()` 读满缓冲区、`terminateTree()` 收进程树、
 *     `waitForChildExit()` 有界等待子进程真的退场。
 *   - `killJob()`：只有停止请求成功且观察到 exit 才报 `stopped`；等不到就报清理未确认。
 *   - 常量区：各类上限（读、输出、扫描、行宽、结果数）、超时、后台任务日志目录与轮询间隔。
 *
 * 模块关系：只依赖 `protocol/types.ts`（`Tool`）与 `protocol/errors.ts`（`ProcessCleanupError`），
 * 外加 Node 内置的 fs / child_process / worker_threads / string_decoder。
 * 由 `cli.ts` 创建、`core/tool-registry.ts` 通过工具间接调用；
 * `grep-worker.ts` 是它的副线程，两边用消息协议配合。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { closeSync, constants, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import type { Dir, Stats } from "node:fs";
import { lstat, mkdir, opendir, open, realpath, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Worker } from "node:worker_threads";
import type { Tool } from "../protocol/types.ts";
import { ProcessCleanupError } from "../protocol/errors.ts";
import { takeUtf16Prefix } from "../protocol/text-boundaries.ts";

/** 单个工具返回给模型的字符上限：防止一条命令刷屏把上下文撑爆。 */
const MAX_OUTPUT_CHARS = 8_000;

/**
 * 一次 read 最多读进多少字节。
 * 8k 字符的内容，UTF-8 下最多也就二十几 KB；留到 32 KB 足以产出完整的截断文本，
 * 又不会把几百 MB 的日志整个读进内存。
 */
const MAX_READ_BYTES = 32_768;

/** 行号扫描只限制单次耗时，不按文件大小设死线；超时返回字节续读位置。 */
const MAX_READ_SCAN_MS = 30_000;

/** 按行读窗口时每次读多少字节。太小则系统调用次数暴涨，太大则单次分配浪费。 */
const READ_CHUNK_BYTES = 65_536;

/**
 * 给「下一段从哪读」那句尾注预留的字符数。
 *
 * 窗口按 `MAX_OUTPUT_CHARS - 这个值` 收口，正文和尾注加起来才不会超上限 ——
 * 这样 `lastLine` 数的每一行都是真的交出去了的，下一段的 offset 也就对得上。
 * 尾注最长约 70 字符（含行号），留 200 是余量；改动尾注措辞时不用回来调这个数。
 */
const MAX_READ_TAIL_CHARS = 200;

/** grep 跳过超过这个大小的文件：大概率是日志、锁文件或打包产物，读进来只会拖慢。 */
const MAX_GREP_FILE_BYTES = 1_000_000;

/** edit 能接受的文件大小上限：整文件读进来做替换，再大就该走 shell 或拆分处理。 */
const MAX_EDIT_FILE_BYTES = 2_000_000;

/** list 最多 stat / 展示多少个条目：目录可能有一万个，没必要全列。 */
const MAX_LIST_ENTRIES = 500;

/**
 * glob / grep 最多返回多少条命中。
 * 结果再多模型也读不完，只会把上下文挤掉 —— 宁可行数少，也不要「全都有」。
 */
const MAX_RESULTS = 200;

/** grep 单行最多展示多少字符。 */
const MAX_LINE_CHARS = 200;

/**
 * grep 每看过这么多个文件报一次进度。
 *
 * 这是真的数出来的文件数，不是估算的完成百分比 —— 总共有多少文件要搜，
 * 在扫描结束前谁也不知道，所以只报「已看多少」，不报「还剩多少」。
 */
const GREP_PROGRESS_EVERY_FILES = 25;

/**
 * 一次 grep 花在正则匹配上的时间预算（毫秒）。
 *
 * 只统计 worker 里的匹配时间，不含读文件 —— 慢磁盘不该吃掉正则的预算。
 * 超时意味着模型给了一条会指数级回溯的模式：停手、保留已有命中、明确说结果不完整，
 * 而不是让整个 agent 陪它一起卡住。
 */
const REGEX_BUDGET_MS = 2_000;

/** 单行被截断时追加的标记：不标出来，模型会以为那就是整行。 */
const LINE_TRUNCATED = " …[line truncated]";

/**
 * 一次 glob / grep / list 最多访问多少个目录项（文件和目录都算）。
 *
 * 限制「返回多少条」不等于限制「扫了多少东西」：在小仓库里搜一个不存在的字符串，
 * 一样会走完整棵树。大仓库里这条预算保证搜索会在有限步内停手，并明确告诉模型结果不完整。
 * 目录用 opendir 边读边走，所以这条预算是真的「读了多少项」，而不是「readdir 之后切了多少项」。
 */
const MAX_SCAN_ENTRIES = 20_000;

/** 搜内容时直接跳过的目录：不是代码，搜起来慢，结果全是噪音。 */
const SKIP_DIRS = new Set([".git", "node_modules"]);

/**
 * 输出统一用正斜杠（`sub/b.ts` 而不是 `sub\b.ts`）。
 * 模型和用户都习惯 POSIX 风格，跨平台读起来也稳定；回填给 read/edit 同样能解析。
 */
function toPosix(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

/**
 * `candidate` 是否在 `base` 之外。
 *
 * 用 path.relative 判断，而不是字符串 startsWith：后者会把 `..notes` 这种合法名字误判。
 * 返回绝对路径（Windows 换了盘符）同样算在外面。
 */
function escapes(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/**
 * 把绝对 glob 模式拆成「不含通配符的静态目录」+「相对模式」。
 *
 * 没有通配符时，整条路径就是文件名：搜索它的父目录并精确匹配名字。
 * Windows 的 `D:/**` 只拆出盘符时补一个斜杠，避免 `path.resolve("D:")`
 * 被解释成「D 盘当前目录」。
 */
function splitAbsoluteGlob(pattern: string): { base: string; relative: string } {
  const segments = toPosix(pattern).split("/");
  let index = 0;
  while (index < segments.length && !/[*?]/.test(segments[index]!)) index++;
  const relative = segments.slice(index).join("/");
  if (relative === "") return { base: path.dirname(pattern), relative: path.basename(pattern) };

  const head = segments.slice(0, index).join("/");
  const base = head === "" ? path.parse(pattern).root : /^[A-Za-z]:$/.test(head) ? `${head}/` : head;
  return { base, relative };
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Windows taskkill 卡住时不能让单条 Shell 进入无限等待；超时之后只能报告清理未确认。 */
const TASKKILL_TIMEOUT_MS = 2_000;
/** 即使 taskkill 声称成功，后代进程持有管道时 close 也可能迟迟不来。 */
const PROCESS_CLOSE_TIMEOUT_MS = 4_000;

/**
 * 后台任务的日志落在系统临时目录，不落在工作区。
 *
 * 放工作区会污染用户的仓库（还得进 .gitignore），而这些日志是运行期产物、
 * 生命周期跟着进程走，跟项目源码没有任何关系。代价是模型不能再用 `read` 直接看，
 * 必须走 `shell-output` —— 这正是它存在的理由。
 */
const JOB_LOG_DIR = path.join(tmpdir(), "agent-kernel-jobs");

/** 单次 shell-output 最多返回多少字符，与 shell 前台保持同一个上限。 */
const MAX_JOB_OUTPUT_CHARS = 8_000;

/** 单次 shell-output 最多从日志读进多少字节；日志可能是几百 MB。 */
const MAX_JOB_READ_BYTES = 32_768;

/**
 * 等新输出只能靠轮询：日志是普通文件，没有可订阅的事件。
 * 50 毫秒对「等一条日志」够快，又不会把 CPU 拉满。
 */
const JOB_POLL_MS = 50;

/** shell-output 一次最多等多久；模型要等更久应该分多次调用，而不是卡住一个 Step。 */
const MAX_JOB_WAIT_MS = 60_000;

/**
 * POSIX 的 O_NOFOLLOW 防止最后一段路径被换成符号链接；Windows 不支持时依赖真实路径复核。
 * 文件句柄与父目录都要在打开前后比较 canonical path / dev / ino / birthtime。
 * 已知边界：Node 跨平台 API 没有 openat/renameat，检查与系统调用之间仍有极窄竞态窗口；
 * 需要绝对消除时必须使用 OS 原生 dirfd/openat2 或外部隔离，不能靠路径字符串伪装成原子操作。
 */
const NO_FOLLOW_FILE = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
interface DirectoryIdentity {
  path: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
}

function sameCanonicalPath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

/** 路径在并发替换时可能暂时不存在或不再是目录/文件；统一转成身份变化错误。 */
function isPathLookupFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

/** 捕获父目录的真实路径与文件系统身份；提交前后复核，检测目录被替换/重定向。 */
async function captureDirectoryIdentity(directory: string): Promise<DirectoryIdentity> {
  // 调用方传入的是 resolveReal 得到的规范路径；若路径在解析后被换成链接，不能把新目标当成原目录。
  const expected = path.normalize(directory);
  const canonical = await realpath(directory);
  if (!sameCanonicalPath(canonical, expected)) {
    throw new Error("parent directory changed during file operation: " + directory);
  }
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error("parent path is not a directory");

  // stat 期间也可能发生换向；再次核对路径与 inode，缩小捕获身份时的竞态窗口。
  const verifiedCanonical = await realpath(directory);
  const verified = await stat(directory);
  if (!verified.isDirectory() || !sameCanonicalPath(verifiedCanonical, expected) ||
      !sameFileIdentity(info, verified)) {
    throw new Error("parent directory changed during file operation: " + directory);
  }
  return { path: canonical, dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs };
}

async function assertDirectoryIdentity(identity: DirectoryIdentity, requested: string): Promise<void> {
  let canonical: string;
  let current: Stats;
  try {
    [canonical, current] = await Promise.all([realpath(identity.path), stat(identity.path)]);
  } catch (error) {
    if (isPathLookupFailure(error)) {
      throw new Error("parent directory changed during file operation: " + requested);
    }
    throw error;
  }
  if (!current.isDirectory() || !sameCanonicalPath(canonical, identity.path) ||
      current.dev !== identity.dev || current.ino !== identity.ino || current.birthtimeMs !== identity.birthtimeMs) {
    throw new Error("parent directory changed during file operation: " + requested);
  }
}

/** 文件句柄打开后核对路径当前仍指向同一个 inode，防止复核前最后一段路径被替换。 */
async function assertOpenedFileStillNamed(file: string, opened: Stats, requested: string): Promise<void> {
  let canonical: string;
  let current: Stats;
  try {
    [canonical, current] = await Promise.all([realpath(file), stat(file)]);
  } catch (error) {
    if (isPathLookupFailure(error)) {
      throw new Error("file path changed during operation: " + requested);
    }
    throw error;
  }
  if (!current.isFile() || !sameCanonicalPath(canonical, file) || !sameFileIdentity(current, opened)) {
    throw new Error("file path changed during operation: " + requested);
  }
}

export interface WorkspaceOptions {
  /**
   * 工作区根目录，必须是绝对路径。相对路径以它为基准解析 ——
   * 它是「默认位置」，不是访问边界（见 ADR-0008 / ADR-0019）。
   */
  root: string;
  /** 单条 shell 命令的超时，默认 120 秒。 */
  timeoutMs?: number;
  /** 单次 glob / grep / list 的扫描预算（目录项个数），默认 20000。测试会传一个小值。 */
  scanLimit?: number;
  /** 单次 grep 花在正则匹配上的时间预算，默认 2000 毫秒。测试会传一个很小的值。 */
  regexBudgetMs?: number;
  /**
   * 取消信号。CLI 收到 SIGINT / SIGTERM 时 abort 它，正在跑的 shell 会连同进程树一起被收掉。
   *
   * 直接传一个 signal、不新造 CancellationManager：这条链上只有「发起取消」和「响应取消」两件事，
   * 多一层管理器只会多一个需要同步的地方。
   */
  signal?: AbortSignal;
  /** 仅供 TUI 展示真实已提交的编辑差异；观察者故障不能改变文件提交结果。 */
  onEditCommitted?: (requested: string, before: string, after: string, callId?: string) => void;
  /** 成功新建或覆盖 UTF-8 文件后，把真实文件差异交给可选展示观察者。 */
  onWriteCommitted?: (
    requested: string,
    before: string | undefined,
    after: string | undefined,
    created: boolean,
    callId?: string,
  ) => void;
  /** 真实 read 获准后才向 TUI 提供有界图片字节；不影响模型收到的文本结果。 */
  onImageRead?: (requested: string, bytes: Buffer, callId?: string) => void;
}

/**
 * 一次调用自带的宿主上下文。
 *
 * `signal` 是这次调用自己的取消信号（Run 信号的子信号）：Workspace 不再只认构造时的
 * Session 信号，工具可以把「这一批/这一次」的取消传下来。
 * `callId` 是模型的线上调用 id，只用于把观察回调（图片预览、文件差异）关联到具体那一次调用 ——
 * 并发执行时不能再用「同一时刻只有一个 pending 调用」这种假设。
 */
export interface CallOptions {
  /** 覆盖构造时的信号；不传就退回 Session 信号。 */
  signal?: AbortSignal;
  /** 线上调用 id：只用于观察者关联，不参与文件操作。 */
  callId?: string;
}

/** grep 的可选参数：默认按正则、区分大小写；只有模型明确要求时才切到字面模式。 */
export interface GrepOptions extends CallOptions {
  /** 正则标志，只接受 i / m / s / u；g 和 y 会被忽略。 */
  flags?: string;
  /** true 时把 pattern 当字面字符串，不解释正则元字符。 */
  fixed?: boolean;
  /**
   * 真实扫描进度：每看过若干个文件回调一次，参数是「已经看过的文件数」。
   * 这是一个真的量得出来的计数，不是估算的百分比；观察者异常会被忽略。
   */
  onProgress?: (scannedFiles: number) => void;
}

/**
 * read 的可选窗口：从第几行开始、最多读几行。
 *
 * 两个都不传时行为与以前完全一致（从头读一屏）。这是给「看大文件后半段」用的：
 * 以前只能反复读同一段开头，模型以为在翻页，其实拿到的永远是同一块内容。
 */
export interface ReadOptions extends CallOptions {
  /** 起始行号，1 起。 */
  offset?: number;
  /** 最多返回多少行；不传表示一直读到文件末尾或输出上限。 */
  limit?: number;
  /** 从第几个字节开始读，0 起，不能落在 UTF-8 字符内部。 */
  offsetBytes?: number;
  /** 最多请求多少字节；单次实际最多 32 KB。 */
  limitBytes?: number;
  /** 只在稳定版本的真实读取后报告旁路证据；失败不影响原有 read。 */
  onReadEvidence?: (evidence: ReadEvidence) => void;
}

/** 成功读取的规范路径、来源版本与实际返回的有界预览（保留行号/续读标记）。 */
export interface ReadEvidence {
  file: string;
  version: string;
  range: string;
  content: string;
}

/** 文件身份和高精度修改版本；不可读或非普通文件不作为恢复候选。 */
export function captureReadVersion(absolute: string): { file: string; version: string } | undefined {
  try {
    const file = realpathSync.native(absolute);
    const info = statSync(file, { bigint: true });
    if (!info.isFile()) return undefined;
    // Windows 的访问时间更新可能影响 change time；采用既有 Workspace 的文件身份、
    // 大小、修改时间口径，不把单纯读取误判为写入。POSIX 额外使用 ctime。
    const fields = [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs];
    if (process.platform !== "win32") fields.push(info.ctimeNs);
    return { file, version: fields.join(":") };
  } catch {
    return undefined;
  }
}

/** 比较两次真实文件版本；Windows 路径沿用 Workspace 的大小写语义。 */
export function sameReadVersion(
  left: { file: string; version: string } | undefined,
  right: { file: string; version: string } | undefined,
): boolean {
  return left !== undefined && right !== undefined &&
    sameCanonicalPath(left.file, right.file) && left.version === right.version;
}

/** 后台任务的生命周期状态。`unverified` 表示停过，但无法确认整棵进程树已经退出。 */
export type JobStatus = "running" | "exited" | "killed" | "unverified";

/**
 * 一次后台读取的结果，交给 `shell-output` 转成宿主侧状态。
 *
 * 为什么不是一个字符串：调用方需要知道「这次到底算不算一次等待」，
 * 而这件事只有读取现场知道。让调用方去解析状态行文本，会把命令内容、
 * 文案格式都变成隐式契约 —— 命令里碰巧出现同样的字样就会误判。
 */
export interface JobOutput {
  /** 给模型的文本：状态行 + 本次新输出（或「没有新输出」）。 */
  content: string;
  /** 读取时的任务状态。 */
  status: JobStatus;
  /** 本次是否拿到了新输出。 */
  hasNewOutput: boolean;
  /** 本次真正进入轮询等待的毫秒数；`wait: 0` 恒为 0。 */
  waitedMs: number;
  /**
   * 有效等待：本次确实等待过、没有新输出、任务仍在运行。
   *
   * 三个条件缺一不可：没等过（`wait: 0`）不是等待，拿到新输出是进展，
   * 任务已经结束则不该再等。只有这种结果才允许 Agent 豁免重复批次检测。
   */
  isWaiting: boolean;
}

/**
 * 一个后台任务：进程本身、它的日志文件、以及「已经交给模型多少字节」。
 *
 * cursor 是增量的关键：模型第二次调 shell-output 时只该看到新长出来的部分，
 * 而不是把整段日志再读一遍 —— 重复内容既烧 token，又让模型误判「这条错误又出现了」。
 */
interface BackgroundJob {
  id: string;
  command: string;
  pid: number | undefined;
  child: ChildProcess;
  logPath: string;
  /** 已返回给模型的字节偏移。 */
  cursor: number;
  status: JobStatus;
  exitCode: number | null;
  error?: string;
}

/**
 * 返回 buf 里「完整 UTF-8 字符」占的字节数。
 *
 * 日志按字节偏移切着读，切口会正好落在汉字的三个字节中间。
 * 直接 toString 会把它变成一个替换字符，下一次又从中间接着读 —— 一个字坏两次。
 * 所以末尾被切断的那截不消费，留给下一次。
 */
function completeUtf8Prefix(buf: Buffer): number {
  // UTF-8 一个字符最多 4 字节，所以最多回退 3 个字节就能找到起始字节。
  for (let back = 0; back < 4; back++) {
    const index = buf.length - 1 - back;
    if (index < 0) break;
    const byte = buf[index]!;
    // 10xxxxxx 是续字节，继续往前找。
    if ((byte & 0b1100_0000) === 0b1000_0000) continue;
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return index + need <= buf.length ? buf.length : index;
  }
  return buf.length;
}

/**
 * 一套「最小可用」的编码能力：读、写、改、找文件、搜内容、列目录、跑命令。
 *
 * 前台能力刻意只有七个。工具越多，系统提示词越长、模型选错工具的概率越高；
 * 真的需要更多能力时，优先让 shell 工具去组合，而不是继续加方法。
 *
 * 后台的两个工具（`shell-output` / `shell-kill`）不算扩张能力面：
 * 它们是 `shell` 那半个功能的收尾。只起不停，等于让模型亲手拼 `taskkill /PID x /T /F`，
 * 在 POSIX 上还得自己算进程组负号 —— 这是把内核该干的活推给了模型。
 */
export class Workspace {
  private readonly root: string;

  private readonly timeoutMs: number;

  private readonly scanLimit: number;

  private readonly regexBudgetMs: number;

  /** 当前任务的取消信号；没有就表示不可取消（测试和库调用常见）。 */
  private readonly signal?: AbortSignal;

  private readonly onEditCommitted?: (requested: string, before: string, after: string, callId?: string) => void;

  private readonly onWriteCommitted?: (
    requested: string,
    before: string | undefined,
    after: string | undefined,
    created: boolean,
    callId?: string,
  ) => void;

  private readonly onImageRead?: (requested: string, bytes: Buffer, callId?: string) => void;

  /** 展示观察者故障计数；失败已记录但不改变成功提交的工具语义。 */
  private editObserverFailures = 0;

  get editObserverFailureCount(): number { return this.editObserverFailures; }

  /**
   * 这个工作区起过的后台任务，按 id 索引。
   *
   * 跟着 Workspace 走而不是跟 WorkspaceOptions 走：任务的生命周期就是工作区的生命周期，
   * 换一个工作区就不该还能杀上一个工作区起的进程。
   */
  private readonly jobs = new Map<string, BackgroundJob>();

  /** 后台任务编号只增不减，同一会话里 `job-3` 永远指同一个进程。 */
  private jobSeq = 0;

  /** 工作区根目录的真实路径（链接解析后）。懒算一次，之后复用。 */
  private rootReal?: string;

  constructor({
    root,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    scanLimit = MAX_SCAN_ENTRIES,
    regexBudgetMs = REGEX_BUDGET_MS,
    signal,
    onEditCommitted,
    onWriteCommitted,
    onImageRead,
  }: WorkspaceOptions) {
    this.root = root;
    this.timeoutMs = timeoutMs;
    this.scanLimit = scanLimit;
    this.regexBudgetMs = regexBudgetMs;
    this.signal = signal;
    this.onEditCommitted = onEditCommitted;
    this.onWriteCommitted = onWriteCommitted;
    this.onImageRead = onImageRead;
  }

  /**
   * 工作区方法 read（读文件）：把一个文本文件的内容读出来，超过上限就截断。
   *
   * 用有界读取：`readFile` 会把整个文件读进内存，模型一句 `read("big.log")`
   * 就能把进程撑爆。上限必须落在「读进来多少」，而不是「返回多少」。
   *
   * 传 `offset` / `limit` 时改成按行读窗口：这是给「看文件后半段」用的。不传时
   * 仍走原来那条路，输出与截断文案一字不变 —— 老行为不能因为新参数而漂移。
   */
  async read(requested: string, options: ReadOptions = {}): Promise<string> {
    const file = await this.resolveReal(this.resolve(requested), requested);
    const before = options.onReadEvidence === undefined ? undefined : captureReadVersion(file);
    const content = await this.readResolved(file, requested, options);
    if (before !== undefined) {
      const after = captureReadVersion(this.resolve(requested));
      if (sameReadVersion(after, before)) {
        const range = options.offsetBytes !== undefined || options.limitBytes !== undefined
          ? `byte offset ${options.offsetBytes ?? 0}, requested limit ${options.limitBytes ?? MAX_READ_BYTES}`
          : `line offset ${options.offset ?? 1}, requested limit ${options.limit ?? "bounded default"}`;
        try { options.onReadEvidence?.({ ...before, range, content }); }
        catch { this.editObserverFailures++; }
      }
    }
    return content;
  }

  /** 唯一实际读取路径；恢复证据不改变普通工具的内容和分页语义。 */
  private async readResolved(file: string, requested: string, options: ReadOptions): Promise<string> {
    const signal = options.signal ?? this.signal;

    // 仅真实获准的 read 才允许提取图片字节，不以 UI 的路径猜测绕过 ToolRegistry。
    // 已知边界：预览仅为本地终端展示，模型仍收到原有文字工具结果。
    if (this.onImageRead !== undefined && /\.(png|jpe?g|gif|webp)$/i.test(requested)) {
      try {
        const parentIdentity = await captureDirectoryIdentity(path.dirname(file));
        await assertDirectoryIdentity(parentIdentity, requested);
        const image = await open(file, constants.O_RDONLY | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
        try {
          const opened = await image.stat();
          if (!opened.isFile()) throw new Error("image target is not a regular file");
          await assertOpenedFileStillNamed(file, opened, requested);
          await assertDirectoryIdentity(parentIdentity, requested);
          const size = opened.size;
          if (size >= 12 && size <= 4_000_000) {
            const data = Buffer.alloc(size);
            let offset = 0;
            while (offset < size) {
              const { bytesRead } = await image.read(data, offset, size - offset, offset);
              if (bytesRead === 0) break;
              offset += bytesRead;
            }
            await assertOpenedFileStillNamed(file, opened, requested);
            await assertDirectoryIdentity(parentIdentity, requested);
            if (offset === size) this.onImageRead(requested, data, options.callId);
          }
        } finally { await image.close(); }
      } catch {
        this.editObserverFailures++;
      }
    }

    // 不带窗口参数：保持原来的「从头读一屏」，连截断文案都不变。
    if (options.offset === undefined && options.limit === undefined &&
        options.offsetBytes === undefined && options.limitBytes === undefined) {
      if (signal?.aborted) throw new Error("cancelled by signal");
      const { text, truncated } = await readTextUpTo(file, MAX_READ_BYTES, Buffer.alloc(MAX_READ_BYTES + 1));
      return this.clip(text, truncated ? `\n… [stopped after ${MAX_READ_BYTES} bytes]` : "");
    }

    const hasLineWindow = options.offset !== undefined || options.limit !== undefined;
    const hasByteWindow = options.offsetBytes !== undefined || options.limitBytes !== undefined;
    if (hasLineWindow && hasByteWindow) {
      throw new Error("offset/limit cannot be combined with offsetBytes/limitBytes");
    }
    if (options.offset !== undefined) assertPositiveLine(options.offset, "offset");
    if (options.limit !== undefined) assertPositiveLine(options.limit, "limit");
    if (options.offsetBytes !== undefined &&
        (!Number.isSafeInteger(options.offsetBytes) || options.offsetBytes < 0)) {
      throw new Error("offsetBytes must be a non-negative safe integer");
    }
    if (options.limitBytes !== undefined &&
        (!Number.isSafeInteger(options.limitBytes) || options.limitBytes <= 0)) {
      throw new Error("limitBytes must be a positive safe integer");
    }
    const charBudget = MAX_OUTPUT_CHARS - MAX_READ_TAIL_CHARS;
    if (hasByteWindow) {
      const start = options.offsetBytes ?? 0;
      const page = await readByteWindow(file, start, options.limitBytes ?? MAX_READ_BYTES, charBudget, signal);
      if (page.text === "" && !page.hasMore) {
        return "(no text to read at offsetBytes " + start + ") The file has " + page.size + " byte(s).";
      }
      const notes: string[] = [];
      if (page.clamped) notes.push("limitBytes clamped to " + MAX_READ_BYTES);
      if (page.hasMore) notes.push("more bytes follow, continue with offsetBytes=" + page.nextByteOffset);
      return this.clip(page.text, notes.length > 0 ? "\n… [" + notes.join("; ") + "]" : "");
    }

    // 保留原有 read(path) 默认行为，仅显式请求行号或字节窗口时启用新分页。
    const startLine = options.offset ?? 1;
    const slice = await readLineWindow(file, startLine, options.limit, charBudget, signal);
    if (slice.scanTimedOut) {
      if (slice.nextByteOffset === undefined) throw new Error("scan timed out without a byte cursor");
      return "(offset " + startLine + " not reached within " + MAX_READ_SCAN_MS +
        " ms; scanned through line " + (slice.scannedThroughLine ?? 0) +
        "; continue with offsetBytes=" + slice.nextByteOffset + ")";
    }
    if (slice.partialLine) {
      if (slice.nextByteOffset === undefined) throw new Error("partial line without a byte cursor");
      return this.clip(slice.text,
        "\n… [line " + slice.firstLine + " continues; continue with offsetBytes=" + slice.nextByteOffset + "]");
    }
    if (slice.lastLine < slice.firstLine) {
      const count = slice.totalLines === undefined ? "" : " The file has " + slice.totalLines + " line(s).";
      return "(no lines to read at offset " + startLine + ")" + count;
    }
    const more = slice.hasMore
      ? "\n… [lines " + slice.firstLine + "-" + slice.lastLine +
        "; more lines follow, continue with offset=" + (slice.lastLine + 1) + "]"
      : "";
    return this.clip(slice.text, more);


  }

  /**
   * 临时文件写完并 fsync 后才 rename：写入中断不能先把旧文件 truncate(0)。
   * 保存原权限；提交前后复核父目录身份、目标身份与新文件 inode，拒绝检测到的并发替换。
   * 已知边界：portable Node 没有 dirfd 相对 rename，复核与 rename 之间仍有系统调用竞态；
   * rename 覆盖会更换 inode / hardlink，Windows ACL / 持有句柄语义也可能不同。这不是沙箱。
   */
  private async replaceFileAtomically(
    target: string,
    requested: string,
    content: string,
    original?: Stats,
    parentIdentity?: DirectoryIdentity,
    signal?: AbortSignal,
  ): Promise<void> {
    const parent = parentIdentity ?? await captureDirectoryIdentity(path.dirname(target));
    const temporary = path.join(path.dirname(target), `.agent-kernel-${randomUUID()}.tmp`);
    this.stopIfCancelledBeforeWrite(signal);
    await assertDirectoryIdentity(parent, requested);
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW_FILE, original?.mode ?? 0o666);
    let temporaryIdentity: Stats | undefined;
    let handleClosed = false;
    try {
      temporaryIdentity = await handle.stat();
      if (!temporaryIdentity.isFile()) throw new Error("temporary target is not a regular file");
      // 临时文件刚创建就复核父目录；若路径在 open 前被换向，不向新目录写入内容。
      await assertDirectoryIdentity(parent, requested);
      await handle.writeFile(content, "utf8");
      if (original !== undefined) await handle.chmod(original.mode & 0o7777);
      await handle.sync();
      await handle.close();
      handleClosed = true;

      // 写入期间父目录可能被改名、换成 junction/symlink，或被另一个文件系统对象替换。
      await assertDirectoryIdentity(parent, requested);
      const current = await this.resolveReal(target, requested);
      if (!sameCanonicalPath(current, target)) throw new Error(`file target changed before commit: ${requested}`);
      if (original !== undefined) {
        const latest = await lstat(target);
        if (!latest.isFile() || !sameFileIdentity(latest, original) ||
            latest.size !== original.size || latest.mtimeMs !== original.mtimeMs) {
          throw new Error(`file changed before commit: ${requested}`);
        }
      } else {
        try {
          await lstat(target);
          throw new Error(`file was created concurrently before commit: ${requested}`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      await assertDirectoryIdentity(parent, requested);
      this.stopIfCancelledBeforeWrite(signal);
      await rename(temporary, target);
      // 事后再复核一次：若提交窗口里父目录被替换，至少明确报错，不把结果谎报为成功。
      await assertDirectoryIdentity(parent, requested);
      const committed = await lstat(target);
      if (!committed.isFile() || !sameFileIdentity(committed, temporaryIdentity)) {
        throw new Error(`file target changed during commit: ${requested}`);
      }
    } finally {
      if (!handleClosed) {
        try { await handle.close(); } catch { /* preserve the original write/commit error */ }
      }
      // 父目录身份不再匹配时，只能在路径仍指向自己创建的 inode 时清理临时文件。
      try {
        await assertDirectoryIdentity(parent, requested);
        await unlink(temporary);
      } catch {
        if (temporaryIdentity !== undefined) {
          try {
            const currentTemporary = await lstat(temporary);
            if (sameFileIdentity(currentTemporary, temporaryIdentity)) await unlink(temporary);
          } catch { /* moved directory, already renamed, or cleanup unavailable */ }
        }
      }
    }
  }
  /** 工作区方法 write（写文件）：新建一个文件，或者整个覆盖；父目录自动补齐，写入失败时保留原有内容。 */
  async write(requested: string, content: string, options: CallOptions = {}): Promise<string> {
    const signal = options.signal ?? this.signal;
    const file = await this.resolveReal(this.resolve(requested), requested);
    this.stopIfCancelledBeforeWrite(signal);
    await mkdir(path.dirname(file), { recursive: true });
    const target = await this.resolveReal(file, requested);
    const parentIdentity = await captureDirectoryIdentity(path.dirname(target));
    await assertDirectoryIdentity(parentIdentity, requested);
    this.stopIfCancelledBeforeWrite(signal);

    // 既有文件先检查可写权限，但不截断；特殊文件使用非阻塞打开并明确拒绝。
    let original: Stats | undefined;
    try {
      const existing = await open(target, constants.O_WRONLY | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
      try {
        original = await existing.stat();
        if (!original.isFile()) throw new Error("target is not a regular file");
        await assertOpenedFileStillNamed(target, original, requested);
        await assertDirectoryIdentity(parentIdentity, requested);
      } finally {
        await existing.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await assertDirectoryIdentity(parentIdentity, requested);
    }
    // 回显真实的旧文本必须发生在原子覆盖之前；读取不到时只放弃 UI Diff，不阻止 write。
    const withinPreviewLimit = Buffer.byteLength(content) <= MAX_EDIT_FILE_BYTES;
    let beforeForDiff: string | undefined = original === undefined ? "" : undefined;
    if (this.onWriteCommitted !== undefined && original !== undefined &&
        original.size <= MAX_EDIT_FILE_BYTES && withinPreviewLimit) {
      try {
        const handle = await open(target, constants.O_RDONLY | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
        try {
          const opened = await handle.stat();
          if (!opened.isFile()) throw new Error("target is not a regular file");
          await assertOpenedFileStillNamed(target, opened, requested);
          await assertDirectoryIdentity(parentIdentity, requested);
          const read = await readTextUpToHandle(handle, MAX_EDIT_FILE_BYTES,
            Buffer.alloc(MAX_EDIT_FILE_BYTES + 1), { preserveBom: true });
          await assertOpenedFileStillNamed(target, opened, requested);
          await assertDirectoryIdentity(parentIdentity, requested);
          if (!read.truncated) beforeForDiff = read.text;
        } finally { await handle.close(); }
      } catch { this.editObserverFailures++; }
    }
    await this.replaceFileAtomically(target, requested, content, original, parentIdentity, signal);
    // 写入成功时始终通知展示层；快照过大/不可读取用 undefined 明确标示，
    // 而不是静默丢失 Diff。此回调仍为旁路，不影响真实写入结果。
    try {
      this.onWriteCommitted?.(requested, beforeForDiff,
        withinPreviewLimit ? content : undefined, original === undefined, options.callId);
    } catch { this.editObserverFailures++; }
    return `wrote ${content.length} chars to ${requested}`;
  }

  /**
   * 工作区方法 edit（改文件）：把文件里唯一出现的那段原文换成新内容。
   *
   * 用同目录临时文件替换：写到一半崩了也不会留下半截文件；保留 BOM / CRLF 和旧文件权限。
   * 编辑先用单一文件句柄读取，复核父目录和目标身份；关闭后再以原子替换提交。
   * Node 没有跨平台 dirfd/renameat，复核和 rename 之间仍保留极窄竞态窗口。
   */
  async edit(requested: string, oldString: string, newString: string, options: CallOptions = {}): Promise<string> {
    const signal = options.signal ?? this.signal;
    const file = await this.resolveReal(this.resolve(requested), requested);
    if (oldString === "") {
      // 中文对照：old_string 不能是空串。
      throw new Error("old_string must not be empty");
    }

    const parentIdentity = await captureDirectoryIdentity(path.dirname(file));
    await assertDirectoryIdentity(parentIdentity, requested);
    const handle = await open(file, constants.O_RDWR | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
    let before: string;
    let after: string;
    let original: Stats;
    try {
      original = await handle.stat();
      if (!original.isFile()) throw new Error("target is not a regular file");
      await assertOpenedFileStillNamed(file, original, requested);
      await assertDirectoryIdentity(parentIdentity, requested);
      const read = await readTextUpToHandle(
        handle,
        MAX_EDIT_FILE_BYTES,
        Buffer.alloc(MAX_EDIT_FILE_BYTES + 1),
        { preserveBom: true },
      );
      before = read.text;
      await assertOpenedFileStillNamed(file, original, requested);
      await assertDirectoryIdentity(parentIdentity, requested);
      if (read.truncated) {
        throw new Error(`file is larger than ${MAX_EDIT_FILE_BYTES} bytes; edit it through shell instead`);
      }

      const toStyle = (text: string) =>
        before.includes("\r\n") ? text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : text.replace(/\r\n/g, "\n");

      const needle = toStyle(oldString);
      let occurrences = 0;
      for (let at = before.indexOf(needle); at !== -1; at = before.indexOf(needle, at + 1)) {
        occurrences++;
      }
      if (occurrences === 0) throw new Error(`old_string not found in ${requested}`);
      if (occurrences > 1) {
        throw new Error(`old_string appears ${occurrences} times in ${requested}; include more surrounding text`);
      }

      const at = before.indexOf(needle);
      after = before.slice(0, at) + toStyle(newString) + before.slice(at + needle.length);
    } finally {
      await handle.close();
    }

    await this.replaceFileAtomically(file, requested, after, original, parentIdentity, signal);
    // 只有写入成功提交才通知 UI。观察者错误不回滚真实 edit，也不改工具返回。
    try { this.onEditCommitted?.(requested, before, after, options.callId); } catch { this.editObserverFailures++; }
    // 中文对照：已编辑 {文件}（字符数从 {旧} 变成 {新}）。
    return `edited ${requested} (${before.length} → ${after.length} chars)`;
  }
  /**
   * 工作区方法 list（列目录）：看看一个目录里有什么，类型、大小、名字按行排好。
   *
   * 用 `opendir` 边读边收，而不是 `readdir` 一次把整个目录读进内存再切：
   * 一个十万条目的目录，`readdir` 会先分配十万个 Dirent，再让我们丢掉九万九千个 ——
   * 上限形同虚设。现在最多只读 `scanLimit` 项、最多展示 `MAX_LIST_ENTRIES` 条。
   *
   * 扫描提前停手时必须在结果里说明「目录可能没列全」：只给 500 行而不说还有，
   * 模型会把「没列出来」当成「不存在」。
   */
  async list(requested: string, options: CallOptions = {}): Promise<string> {
    const signal = options.signal ?? this.signal;
    const dir = await this.resolveReal(this.resolve(requested), requested);

    const directoryIdentity = await captureDirectoryIdentity(dir);
    await assertDirectoryIdentity(directoryIdentity, requested);
    const entries: Array<{ name: string; isFile: boolean; isDirectory: boolean }> = [];
    let scanned = 0;
    let scanStopped = false;
    const handle = await opendir(dir);
    try {
      await assertDirectoryIdentity(directoryIdentity, requested);
      for await (const entry of handle) {
        // 目录很大时要能被取消：这是遍历期间唯一会反复经过的地方。
        if (signal?.aborted) throw new Error("cancelled by signal");
        if (scanned >= this.scanLimit) {
          scanStopped = true;
          break;
        }
        scanned++;
        entries.push({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() });
      }
    } finally {
      // 提前 break 时 for await 不保证已经关掉句柄；重复关闭由 closeDir 容忍。
      await closeDir(handle);
    }
    await assertDirectoryIdentity(directoryIdentity, requested);

    // 先稳定排序，再截断：目录枚举顺序由文件系统决定，直接切前 500 条
    // 会让同一次 ls 在不同机器上给出不同的集合。目录排在文件前面，组内按名字排。
    // 只 stat 真正要展示的那些，而不是扫到多少 stat 多少。
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    const rows = await Promise.all(
      entries.slice(0, MAX_LIST_ENTRIES).map(async (entry) => {
        const size = entry.isFile ? (await stat(path.join(dir, entry.name))).size : 0;
        const kind = entry.isDirectory ? "dir " : "file";
        return `${kind} ${String(size).padStart(8)}  ${entry.name}`;
      }),
    );

    await assertDirectoryIdentity(directoryIdentity, requested);
    const hidden = entries.length - MAX_LIST_ENTRIES;
    const tails =
      (hidden > 0 ? `\n… (${scanStopped ? "at least " : ""}${hidden} more entries not listed)` : "") +
      (scanStopped ? `\n… (scan stopped after ${this.scanLimit} entries; listing may be incomplete)` : "");
    return this.clip(rows.join("\n") || "(empty directory)", tails);
  }

  /**
   * 工作区方法 glob（找文件）：按名字模式找文件，一行一个，排好序。
   *
   * 搜索根默认是工作区根目录，也可以用 `path` 指向别的目录（含工作区外）；
   * 模式里的绝对路径同样可用。返回路径在工作区内时相对工作区根目录，
   * 在工作区外时用绝对路径 —— 同一个显示规则也适用于 grep，模型不需要猜。
   *
   * 做法是「在搜索根里走，拿模式去套」，而不是把模式交给 `fs.glob` 去展开：
   * 自己走目录才能让扫描预算、跳过规则和结果上限都真实生效。
   *
   * 代价：支持的语法只有 `*`、`**`、`?`，其余字符（含 `{ } [ ]`）按字面匹配。
   */
  async glob(pattern: string, requested = ".", options: CallOptions = {}): Promise<string> {
    const signal = options.signal ?? this.signal;
    // 已经取消就不必解析路径、遍历目录：大树上「扫完再发现取消」等于没有取消。
    if (signal?.aborted) throw new Error("cancelled by signal");
    if (pattern === "") throw new Error("pattern must not be empty");
    const search = await this.resolveGlobRoot(pattern, requested);

    const matchesPattern = createGlobMatcher(search.pattern);
    const rootReal = await this.realRoot();
    const outsideRoot = escapes(rootReal, search.base);
    const budget = { remaining: this.scanLimit };
    const matches: string[] = [];
    let hitLimit = false;
    for await (const file of walkFiles(search.base, budget, signal)) {
      // 大目录里可能要走很多项：每项都检查一次取消，不必等到扫完。
      if (signal?.aborted) throw new Error("cancelled by signal");
      const relative = toPosix(path.relative(search.base, file));
      if (!matchesPattern(relative)) continue;
      // 第 MAX_RESULTS+1 条命中只用来判断「还有更多」，不塞进结果。
      if (matches.length === MAX_RESULTS) {
        hitLimit = true;
        break;
      }
      matches.push(outsideRoot ? toPosix(file) : toPosix(path.relative(rootReal, file)));
    }

    // 排序的是「已收集到的」命中；提前停手时它只是局部顺序，不代表整棵树的全局顺序 ——
    // 尾注必须把这一点说清楚，不能让模型以为这就是全部。
    matches.sort();
    const tails =
      (hitLimit ? `\n… (stopped at ${MAX_RESULTS} matches)` : "") + scanTail(budget, this.scanLimit);
    if (matches.length === 0) return `(no matches)${tails}`;
    return this.clip(matches.join("\n"), tails);
  }

  /**
   * 把 glob 模式拆成「遍历起点 + 相对模式」。
   *
   * 允许三种写法：相对模式（相对 `path`）、绝对模式、以及开头带 `../` 的相对模式。
   * 模式中间的 `..` 一律拒绝：它在 glob 语义里没有唯一解释，猜错就是静默搜错地方。
   */
  private async resolveGlobRoot(pattern: string, requested: string): Promise<{ base: string; pattern: string }> {
    if (path.isAbsolute(pattern)) {
      const split = splitAbsoluteGlob(pattern);
      if (split.relative.split("/").includes("..")) {
        throw new Error(`invalid absolute glob pattern: ${pattern}`);
      }
      return { base: await this.resolveReal(split.base, requested), pattern: split.relative };
    }

    const segments = toPosix(pattern).split("/");
    let index = 0;
    let base = this.resolve(requested);
    while (segments[index] === "..") {
      base = path.dirname(base);
      index++;
    }
    const rest = segments.slice(index).join("/");
    if (rest === "") throw new Error(`glob pattern must name something to match: ${pattern}`);
    if (rest.split("/").includes("..")) {
      throw new Error(`glob pattern may only use ".." at the start: ${pattern}`);
    }
    return { base: await this.resolveReal(base, requested), pattern: rest };
  }

  /**
   * 工作区方法 grep（搜内容）：按文字内容找，每条给出「文件:行号: 内容」，最多 MAX_RESULTS 条。
   *
   * 正则由模型提供，`(a+)+$` 这类模式会指数级回溯。匹配因此跑在 `grep-worker.ts` 的线程里，
   * 主线程只守 `regexBudgetMs` 的时间预算：超时就 terminate 线程，回溯跟着线程一起消失。
   * 「不会被输入卡死」这条不变量还在，模型拿回了正则能力 —— 取舍记在 ADR-0010。
   *
   * `fixed` 把 pattern 转义成等价的正则源码，复用同一条匹配路径：转义后的字面量
   * 不可能回溯，但没必要为它维护第二套匹配逻辑和第二种错误口径。
   *
   * 二进制文件（含 NUL 字节）直接跳过：按 UTF-8 读出来只是乱码。
   * 超过 MAX_GREP_FILE_BYTES 的文件不读，并在结果里说明跳过了几个 ——
   * 否则模型会以为「没搜到」等于「不存在」。
   * 读不了的文件（权限、坏链接）也跳过：一次搜索不该被一个文件打断。
   */
  async grep(pattern: string, requested = ".", options: GrepOptions = {}): Promise<string> {
    const signal = options.signal ?? this.signal;
    // 已经取消就不必解析起点、开工作线程：遍历前的早退也是取消时效的一部分。
    if (signal?.aborted) throw new Error("cancelled by signal");
    if (pattern === "") {
      // 空模式会匹配每一行（`new RegExp("")` 恒真），放过去等于「列出所有内容」。
      throw new Error("search pattern must not be empty");
    }
    const flags = normalizeGrepFlags(options.flags ?? "");
    const source = options.fixed === true ? escapeRegExp(pattern) : pattern;
    assertValidPattern(source, flags);

    // grep 是读取已有路径，不是 write 的创建路径：起点必须真实存在。
    // realpath 同时把链接解析成实际目标，后续遍历不会在解析后被别名换掉。
    const start = await realpath(this.resolve(requested));
    const rootReal = await this.realRoot();
    const outsideRoot = escapes(rootReal, start);
    // 起点可以是目录，也可以是一个文件。模型经常想「就在这个文件里搜」，
    // 以前传文件路径会走到遍历里、拿回一句「不是目录」，白费一次调用。
    const startStats = await stat(start);
    const singleFile = startStats.isFile();
    if (!singleFile && !startStats.isDirectory()) {
      throw new Error(`search path is neither a file nor a directory: ${requested}`);
    }

    const hits: Array<{ file: string; line: number; text: string }> = [];
    let skippedLarge = 0;
    let unreadable = 0;
    let regexStopped = false;
    let spentMs = 0;
    /** 已经看过的文件数：进度上报用的真实计数。 */
    let visitedFiles = 0;
    // 一次 grep 只分配一块上限大小的读缓冲，所有文件复用 —— 不按文件数乘内存。
    const buffer = Buffer.alloc(MAX_GREP_FILE_BYTES + 1);
    const budget = { remaining: this.scanLimit };
    const matcher = new RegexGrep(source, flags);

    /**
     * 搜一个文件。返回 true 表示「到此为止」：命中已满、正则预算用完，或超时。
     *
     * 抽成闭包而不是写两遍循环：单文件和多文件走的是同一段搜索逻辑，
     * 复制一份迟早会有一边忘了更新（比如以后改命中上限）。
     */
    const visit = async (file: string): Promise<boolean> => {
      // 取消优先：大目录里搜到一半时，用户已经不想等了。
      if (signal?.aborted) throw new Error("cancelled by signal");
      visitedFiles++;
      if (options.onProgress !== undefined && visitedFiles % GREP_PROGRESS_EVERY_FILES === 0) {
        // 进度是旁路线索：观察者自己抛错不能把一次搜索变成失败。
        try { options.onProgress(visitedFiles); } catch { /* ignore observer failures */ }
      }
      const remaining = this.regexBudgetMs - spentMs;
      if (remaining <= 0) {
        // 预算在「还有文件没搜」的时候用完了：结果不完整，必须说出来。
        regexStopped = true;
        return true;
      }

      let content: string;
      try {
        // 用句柄读到上限为止：先 stat 再看 readFile 有竞态，真正的上限得落在读了多少字节。
        const read = await readTextUpTo(file, MAX_GREP_FILE_BYTES, buffer);
        if (read.truncated) {
          skippedLarge++;
          return false;
        }
        content = read.text;
      } catch {
        // 读不了也要记账：丢掉这个文件可以，但「结果可能不完整」必须告诉模型。
        unreadable++;
        return false;
      }
      if (content.includes("\u0000")) return false;

      const startedAt = Date.now();
      let lineNumbers: number[];
      try {
        lineNumbers = await matcher.match(content, MAX_RESULTS - hits.length, remaining, signal);
      } catch (error) {
        // 超时是预期结果，不是失败：停在当前文件，保留已经拿到的命中。
        if (error instanceof Error && error.message === REGEX_TIMEOUT) {
          regexStopped = true;
          return true;
        }
        throw error;
      }
      // 只累计匹配时间：读文件和 worker 启动不该吃掉正则的预算。
      spentMs += Date.now() - startedAt;

      if (lineNumbers.length > 0) {
        const lines = content.split("\n");
        for (const lineNumber of lineNumbers) {
          const line = lines[lineNumber - 1].trim();
          hits.push({
            // 工作区内相对工作区根目录；工作区外用绝对路径，避免一串 ../../ 无法定位。
            file: outsideRoot ? toPosix(file) : toPosix(path.relative(rootReal, file)),
            line: lineNumber,
            // 超长行必须留下截断标记：悄悄切到 200 字，模型会以为那一行就到此为止。
            text: line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}${LINE_TRUNCATED}` : line,
          });
          if (hits.length >= MAX_RESULTS) break;
        }
      }
      return hits.length >= MAX_RESULTS;
    };

    try {
      if (singleFile) {
        await visit(start);
      } else {
        for await (const file of walkFiles(start, budget, signal)) {
          if (hits.length >= MAX_RESULTS) break;
          if (await visit(file)) break;
        }
      }
    } finally {
      await matcher.close();
    }

    // 部分失败要报告：截断、跳过、读不了、扫描预算用尽、正则超时，一律写进尾注，由 clip 保住。
    const tails =
      (hits.length >= MAX_RESULTS ? `\n… (stopped at ${MAX_RESULTS} matches)` : "") +
      (skippedLarge > 0 ? `\n… (skipped ${skippedLarge} files over 1 MB)` : "") +
      (unreadable > 0 ? `\n… (${unreadable} files could not be read)` : "") +
      (regexStopped ? `\n… (regex stopped after ${this.regexBudgetMs}ms; results may be incomplete)` : "") +
      scanTail(budget, this.scanLimit);

    if (hits.length === 0) return `(no matches)${tails}`;
    // 先按文件、再按行号排：同一份文件里的命中保持阅读顺序。
    hits.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));

    return this.clip(hits.map((hit) => `${hit.file}:${hit.line}: ${hit.text}`).join("\n"), tails);
  }

  /**
   * 在工作区根目录执行一条 shell 命令，返回「exit code + stdout/stderr」。
   *
   * 三个现实问题，逐个处理：
   *   - 命令可能永远不结束 → 超时；而且要杀**整棵进程树**，只杀外层 shell 会留下孤儿；
   *   - 输出可能无限增长 → 只保留前 MAX_OUTPUT_CHARS 个字符，后面的丢弃并记下丢了多少；
   *   - 模型要能区分「失败」「超时」「被取消」→ 结果的第一行写清是哪一种。
   *
   * 超时和取消走**同一条清理路径**（stop → terminateTree）。两条路径各写一份杀进程的代码，
   * 迟早会有一条漏掉进程树；共用之后，「为什么停」只影响状态文案，不影响怎么收尾。
   * 已知边界：Windows taskkill 失败后的直接 child.kill 不能清理全部后代；必须在有界等待后报错，
   * 而不是把「已经尝试停止」冒充「已完成进程树清理」。
   */
  /**
   * 后台执行：起服务这类永不退出的命令。
   *
   * 不并入 run 的等待逻辑：后台进程本来就不会 close，等它就是等超时。
   * 输出写文件而不是接管道 —— 这是实测出来的：`stdio: "pipe"` 加上 `unref()` 之后，
   * 管道的 handle 仍然挂在宿主的 event loop 上，任务跑完了 agent 也退不出去（要等 4 秒硬杀）。
   * 写文件则一个句柄都不留，`unref()` 的语义才真的成立。
   */
  private async runInBackground(command: string): Promise<string> {
    const id = `job-${++this.jobSeq}`;
    // 编号只在 Workspace 内唯一；同一宿主里的多个 Workspace 也必须隔离日志。
    const logPath = path.join(JOB_LOG_DIR, `${process.pid}-${id}-${randomUUID()}.log`);
    mkdirSync(JOB_LOG_DIR, { recursive: true });

    // 独占创建，避免覆盖已有文件；日志可能含敏感输出，POSIX 上只让当前用户读写。
    const fd = openSync(logPath, "wx", 0o600);
    let child: ChildProcess;
    try {
      // POSIX 的 EXIT trap 会等待命令显式启动的后台子进程，避免 shell 先退出、
      // 进程组却留下孤儿；这样 job 的组长仍在，shell-kill 才能安全地停止整组。
      const launchCommand = process.platform === "win32"
        ? command
        : `trap 'status=$?; trap - EXIT; wait; exit "$status"' EXIT
${command}`;
      child = spawn(launchCommand, {
        cwd: this.root,
        shell: true,
        windowsHide: true,
        // POSIX 上开新进程组，`kill -- -pid` 才能连后代一起收掉；
        // Windows 上**不能** detached：`shell:true` + `detached:true` 时 cmd.exe 的输出
        // 会整个丢掉（实测日志恒为 0 字节，连 shell 自己的 `> file` 重定向都救不回来），
        // 而 Windows 本来就不靠进程组收尾，用的是 `taskkill /T`。
        // 前台 run 用的是同一条规则，两处必须一致。
        detached: process.platform !== "win32",
        // 进程要脱离父进程，但输出不能丢：丢掉的正是「起没起来」的证据。
        stdio: ["ignore", fd, fd],
      });
    } finally {
      // child 已经复制了 fd；父进程再留着它只是多一个句柄，而且 Windows 上会锁住文件。
      closeSync(fd);
    }

    const job: BackgroundJob = {
      id,
      command,
      pid: child.pid,
      child,
      logPath,
      cursor: 0,
      status: "running",
      exitCode: null,
    };
    let spawned = false;
    const onChildError = (error: Error) => {
      if (spawned && job.status === "running") {
        job.status = "unverified";
        job.error = error.message;
      }
    };
    child.on("error", onChildError);
    child.on("exit", (code) => {
      if (job.status !== "running") return;
      job.status = "exited";
      job.exitCode = code;
    });

    // spawn() 的失败是异步 error 事件，不是同步 throw。必须等到 spawn 事件后才能报告 started；
    // 否则无效 cwd 会先返回成功，再因未处理的 error 事件把整个 Agent 进程打崩。
    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          spawned = true;
          child.off("error", onSpawnError);
          resolve();
        };
        const onSpawnError = (error: Error) => {
          child.off("spawn", onSpawn);
          reject(error);
        };
        child.once("spawn", onSpawn);
        child.once("error", onSpawnError);
      });
    } catch (error) {
      child.off("error", onChildError);
      await unlink(logPath).catch(() => {});
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`could not start background command: ${detail}`);
    }

    child.unref();
    this.jobs.set(id, job);

    return `started ${id} (pid ${child.pid ?? "unknown"}) in the background; ` +
      `read new output with shell-output, stop it with shell-kill`;
  }

  /**
   * 工作区方法 readJobOutput（看后台输出）：读一个后台任务从上次查看之后新产生的输出。
   *
   * 三个决定：
   *   - **增量**：只返回新字节，模型不会把同一段日志反复读进上下文；
   *   - **有界**：单次最多 8k 字符，超出的不消费，明确告诉模型「还有，再调一次」；
   *   - **带状态**：第一行永远是「还在跑 / 退出了，exit N / 被我停了」，否则模型会把
   *     「服务已经崩了」看成「服务还没输出」。
   *
   * 除了文本，还返回结构化状态（`isWaiting` / `hasNewOutput` / `status`）：
   * 「这次算不算一次有效等待」由读取现场决定，调用方不用读文本猜。
   *
   * wait 期间只能轮询：日志是普通文件，没有事件可订阅。
   */
  async readJobOutput(jobId: string, waitMs = 0, options: CallOptions = {}): Promise<JobOutput> {
    const signal = options.signal ?? this.signal;
    const job = this.job(jobId);
    const budget = Math.min(Math.max(waitMs, 0), MAX_JOB_WAIT_MS);
    const shouldWait = budget > 0;
    const deadline = Date.now() + budget;
    const startedAt = Date.now();

    let text = "";
    // 只有真的睡过轮询间隔才算「等待过」：`wait: 0` 立即返回，不能冒充等待。
    let waited = false;
    for (;;) {
      if (signal?.aborted) throw new Error("cancelled by signal");
      const size = await this.jobLogSize(job);
      if (size > job.cursor) {
        text = await this.readJobText(job, size);
        // 空串只可能是「末尾只剩半个多字节字符」：这时候必须继续等，
        // 否则第一次调用返回空、第二次调用又立刻返回空，永远等不到那个字补齐。
        if (text !== "") break;
      }
      // 进程已经不在了就没什么可等的；再等下去只是把 Step 拖长。
      if (!shouldWait || job.status !== "running") break;
      if (Date.now() >= deadline) break;
      waited = true;
      await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
    }

    const header = this.jobHeader(job);
    const hasNewOutput = text !== "";
    // 三个条件缺一不可：等过、没新输出、还在跑。任务结束或有新输出都是「该继续走循环」的信号。
    const isWaiting = waited && !hasNewOutput && job.status === "running";
    const waitedMs = waited ? Date.now() - startedAt : 0;

    if (!hasNewOutput) {
      return { content: `${header}\n(no new output)`, status: job.status, hasNewOutput, waitedMs, isWaiting };
    }

    const characters = Array.from(text);
    let shown = text;
    let tail = "";
    if (characters.length > MAX_JOB_OUTPUT_CHARS) {
      // 按 Unicode code point 截断，不能用 String.slice 的 UTF-16 code unit 边界切开代理对。
      shown = characters.slice(0, MAX_JOB_OUTPUT_CHARS).join("");
      // 只推进「真正给出去的字节」，剩下的留在日志里等下一次调用。
      tail = `
… [${characters.length - MAX_JOB_OUTPUT_CHARS} chars not shown; call shell-output again]`;
    }
    job.cursor += Buffer.byteLength(shown);

    return { content: `${header}\n${shown}${tail}`, status: job.status, hasNewOutput, waitedMs, isWaiting };
  }

  /** 从 cursor 开始读到 size，只返回完整的 UTF-8 字符；末尾被切断的那截不消费。 */
  private async readJobText(job: BackgroundJob, size: number): Promise<string> {
    const take = Math.min(size - job.cursor, MAX_JOB_READ_BYTES);
    const handle = await open(job.logPath, "r");
    try {
      const buffer = Buffer.alloc(take);
      const { bytesRead } = await handle.read(buffer, 0, take, job.cursor);
      return buffer.subarray(0, completeUtf8Prefix(buffer.subarray(0, bytesRead))).toString("utf8");
    } finally {
      await handle.close();
    }
  }

  /**
   * 工作区方法 killJob（停后台任务）：停掉一个后台任务，连同它的后代进程。
   *
   * 未确认时抛异常而不是返回「已停止」：`taskkill` 只杀外层、POSIX 上回退只杀直接子进程，
   * 这两种情况后代可能还活着。冒充成功会让模型以为端口已经释放，然后在一个还占着端口的
   * 世界里继续排查 —— 那是把一次失败变成一串莫名其妙的失败。
   */
  async killJob(jobId: string): Promise<string> {
    const job = this.job(jobId);
    if (job.status === "exited") return `${job.id} already exited with code ${job.exitCode ?? "unknown"}`;
    if (job.status === "killed") return `${job.id} is already stopped`;

    const confirmed = await terminateTree(job.child);
    if (!confirmed) {
      // 中文对照：进程树清理未确认；后代进程可能仍在运行。
      job.status = "unverified";
      throw new ProcessCleanupError(
        `process tree cleanup unverified for ${job.id}; descendant processes may still be running`,
      );
    }
    // 信号发送成功只证明「请求已经发出」。还要等进程真的退场：pid 不再响应信号，
    // 不等于系统已经放掉它的 cwd 和句柄 —— 宿主紧接着删目录会撞上 EBUSY，
    // 而模型会以为「停了」之后立刻能重用那个目录。等不到就必须报未确认，不能报 stopped。
    if (!(await waitForChildExit(job.child))) {
      job.status = "unverified";
      throw new ProcessCleanupError(
        `process tree cleanup unverified for ${job.id}: the process was signalled but did not report exit ` +
          `within ${PROCESS_CLOSE_TIMEOUT_MS}ms`,
      );
    }
    job.status = "killed";
    return `stopped ${job.id}`;
  }

  /** 取一个后台任务，取不到就报出还有哪些可用 —— 模型据此改正编号，而不是重新起一个。 */
  private job(jobId: string): BackgroundJob {
    const job = this.jobs.get(jobId);
    if (job !== undefined) return job;
    const known = this.jobs.size === 0 ? "none" : [...this.jobs.keys()].join(", ");
    throw new Error(`unknown background job "${jobId}" (known: ${known})`);
  }

  /** 日志不可读必须传播错误，不能把输出丢失伪装成「没有新输出」。 */
  private async jobLogSize(job: BackgroundJob): Promise<number> {
    return (await stat(job.logPath)).size;
  }

  /** 状态行：模型先看这一行，再决定是继续等、去修，还是收工。 */
  private jobHeader(job: BackgroundJob): string {
    const status = job.status === "exited" ? `exited with code ${job.exitCode ?? "unknown"}` :
      job.status === "unverified" && job.error !== undefined ? `unverified: ${job.error}` : job.status;
    const pid = job.pid === undefined ? "unknown pid" : `pid ${job.pid}`;
    return `${job.id} (${status}, ${pid}) ran: ${job.command}`;
  }

  /**
   * 压缩后恢复用的后台任务只读快照：只报 id、状态和命令，绝不读输出游标。
   * 这样恢复不会消耗 shell-output 的「看过」位置，也不会重跑任何进程。
   */
  contextAttachment(): { sourceKey: string; revision: string; content: string } | undefined {
    if (this.jobs.size === 0) return undefined;
    const lines = [...this.jobs.values()].map((job) => this.jobHeader(job));
    const content = `Background jobs (${lines.length}):\n${lines.join("\n")}`;
    return { sourceKey: "background-jobs/current", revision: content, content };
  }

  /**
   * 工作区方法 run（跑命令）：执行一条系统命令，返回退出码、正常输出、错误输出。
   *
   * 前台命令有超时上限；永不退出的命令（服务、监听）必须走 background，
   * 否则会一直等到超时，再被判成「进程树没杀干净」而终止整个任务。
   */
  async run(
    command: string,
    options: { background?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const signal = options.signal ?? this.signal;
    if (signal?.aborted) {
      // 取消之后不再启动新进程：这是「不能在取消后继续启动新工具」的最后一道闸门。
      throw new Error("cancelled before the command started");
    }
    // 后台进程：起服务这类永不退出的命令必须走这里，否则会一直等到超时，
    // 再被判成「进程树没杀干净」而终止整个任务。Claude Code 的 run_in_background 同理。
    if (options.background === true) return this.runInBackground(command);

    const { status, output, dropped } = await new Promise<{
      status: string;
      output: string;
      dropped: number;
    }>((resolve, reject) => {
      const child = spawn(command, {
        cwd: this.root,
        shell: true,
        windowsHide: true,
        // POSIX 上开新进程组，超时/取消时能整组杀掉；Windows 走 taskkill /T。
        detached: process.platform !== "win32",
      });

      let collected = "";
      let dropped = 0;
      // 第一次「为什么停」获胜：超时和取消同时发生时，不能把状态改来改去。
      let stopped: string | undefined;
      let cleanup: Promise<boolean> | undefined;
      let settled = false;
      let closeDeadline: ReturnType<typeof setTimeout> | undefined;

      // stdout/stderr 各有自己的 UTF-8 解码状态：一个汉字的三个字节可能跨两个 data 事件。
      // 直接 chunk.toString() 会把它拆成替换字符；两个流也不能共用一个 decoder。
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      const absorbText = (text: string) => {
        collected += text;
        if (collected.length > MAX_OUTPUT_CHARS) {
          dropped += collected.length - MAX_OUTPUT_CHARS;
          collected = collected.slice(0, MAX_OUTPUT_CHARS);
        }
      };

      const effectiveTimeout = options.timeoutMs ?? this.timeoutMs;
      const timer = setTimeout(() => stop(`timeout after ${effectiveTimeout}ms`), effectiveTimeout);
      const onAbort = () => stop("cancelled by signal");
      signal?.addEventListener("abort", onAbort, { once: true });

      const finish = () => {
        clearTimeout(timer);
        if (closeDeadline !== undefined) clearTimeout(closeDeadline);
        signal?.removeEventListener("abort", onAbort);
      };
      const rejectUnverifiedCleanup = () => {
        if (settled) return;
        settled = true;
        finish();
        // 孙进程可能仍持有 stdout/stderr；不能等 close 事件无限挂住 Agent。
        child.stdout?.destroy();
        child.stderr?.destroy();
        // 中文对照：进程树清理未确认；后代进程可能仍在运行。
        reject(new ProcessCleanupError(`process tree cleanup unverified after ${stopped ?? "stop"}; descendant processes may still be running`));
      };
      const stop = (reason: string) => {
        // 进程已经收尾之后不再补一刀：Windows 上 PID 可能已经被复用。
        if (settled || stopped !== undefined) return;
        stopped = reason;
        cleanup = terminateTree(child);
        // 直接子进程 close 迟迟不来时必须有硬截止时间；不能让模型等待无限久。
        closeDeadline = setTimeout(rejectUnverifiedCleanup, PROCESS_CLOSE_TIMEOUT_MS);
        void cleanup.then((confirmed) => {
          if (!confirmed) rejectUnverifiedCleanup();
        }, rejectUnverifiedCleanup);
      };

      child.stdout.on("data", (chunk: Buffer) => absorbText(stdoutDecoder.write(chunk)));
      child.stderr.on("data", (chunk: Buffer) => absorbText(stderrDecoder.write(chunk)));
      child.stdout.on("end", () => absorbText(stdoutDecoder.end()));
      child.stderr.on("end", () => absorbText(stderrDecoder.end()));

      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        finish();
        reject(error);
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        finish();
        // 先等清理结论，只有系统报告成功才给出正常的超时/取消结果。
        // cleanup 失败由 rejectUnverifiedCleanup 直接拒绝，不允许假装进程树已清空。
        void (cleanup ?? Promise.resolve(true)).then((confirmed) => {
          if (!confirmed) {
            // 中文对照：进程树清理未确认；后代进程可能仍在运行。
            reject(new ProcessCleanupError(`process tree cleanup unverified after ${stopped ?? "stop"}; descendant processes may still be running`));
            return;
          }
          resolve({
            status: stopped ?? `exit ${code}`,
            output: collected,
            dropped,
          });
        }, reject);
      });
    });

    // 丢弃统计走 tail，不跟正文抢位置：否则「丢了 1000 字符」会被 8000 字符的上限切掉，
    // 模型看到一段完整输出，其实少了一千个字符。
    const tail = dropped > 0 ? `\n… [dropped ${dropped} chars]` : "";
    return this.clip(`${status}\n${output}`, tail);
  }

  /**
   * 把模型给的路径解析成绝对路径。
   *
   * 相对路径相对工作区根目录；绝对路径直接使用；`..` 可以走出工作区。
   * 这里刻意不做「是否在工作区内」的判断：Full Access 下能碰什么由启动 Agent 的
   * 操作系统账户决定，把工作区根目录当成权限边界只会让 Shell 与文件工具能力不一致。
   */
  private resolve(requested: string): string {
    return path.resolve(this.root, requested);
  }

  /**
   * 把路径解析到真实位置（链接解析后）。
   *
   * 链接（symlink / junction）会让词法路径与实际目标分叉，所以真正碰文件系统之前
   * 一律换成真实路径：后续 I/O 使用的是同一个位置，不会在解析后被别名换成别处。
   *
   * 目标还不存在时（比如 write 新文件），沿父目录一路往上找第一个存在的路径，
   * 再把尚不存在的部分拼回去 —— 在链接目录里新建文件，也照样落到真实目标上。
   * 路径存在却解析不了（坏链接）时不猜它指向哪，直接报错。
   */
  private async resolveReal(absolute: string, requested: string): Promise<string> {
    let probe = absolute;
    let real = "";
    for (;;) {
      try {
        real = await realpath(probe);
        break;
      } catch (error) {
        // 路径确实存在（哪怕是个坏链接）却解析不了：不猜它指向哪，直接拒绝。
        const exists = await lstat(probe).then(
          () => true,
          () => false,
        );
        if (exists) throw new Error(`cannot resolve path: ${requested}`);
        const parent = path.dirname(probe);
        if (parent === probe) throw error;
        probe = parent;
      }
    }

    // 已存在的路径返回 realpath；尚未创建的文件拼回最接近的真实父目录。
    return path.resolve(real, path.relative(probe, absolute));
  }

  /** 最后的副作用提交点必须重新读取 signal，不能只在 Run/Tool 开始时检查。 */
  private stopIfCancelledBeforeWrite(signal: AbortSignal | undefined = this.signal): void {
    if (signal?.aborted) throw new Error("cancelled before file write");
  }

  /** 工作区根目录的真实路径，只算一次。 */
  private async realRoot(): Promise<string> {
    this.rootReal ??= await realpath(this.root);
    return this.rootReal;
  }

  /**
   * 截断正文，但把尾注保住。
   *
   * 先给尾注（丢弃/截断统计、跳过说明、没列出来的条目数）让出位置，再切正文；
   * 否则最容易发生的就是：正文刚好占满 8000 字符，一句「丢了 1000 字符」被自己截掉，
   * 模型看到的是一段完整输出，其实少了一千个字符。
   */
  private clip(body: string, tail = ""): string {
    const room = Math.max(0, MAX_OUTPUT_CHARS - tail.length);
    if (body.length <= room) return body + tail;
    const prefix = takeUtf16Prefix(body, room);
    const hidden = body.length - prefix.length;
    return prefix + "\n… [truncated " + hidden + " chars]" + tail;
  }
}

/**
 * 有界读取：最多读 limit 个字节，返回文本和「是否被截断」。
 *
 * 用文件句柄读，而不是 `stat` + `readFile`：`stat` 和 `readFile` 之间文件可能被写大，
 * 真正的上限必须落在「读了多少字节」上。buffer 由调用方传入，方便一次 grep 里反复复用。
 *
 * **必须循环读**：一次 `handle.read()` 允许只返回一部分字节（POSIX 的 read 本来就是这个语义，
 * 网络盘、被信号打断的读都会这样）。只读一次就当成整个文件，会让 `read` 悄悄少一段内容，
 * 更糟的是让 `edit` 拿着半截内容去覆盖 —— 文件尾部直接丢失。循环到 EOF 或读满 limit+1 字节为止，
 * 「没截断」就必然意味着「读到了 EOF」。
 */
async function readTextUpTo(
  file: string,
  limit: number,
  buffer: Buffer,
  options: { preserveBom?: boolean } = {},
): Promise<{ text: string; truncated: boolean; bytesRead: number }> {
  const parentIdentity = await captureDirectoryIdentity(path.dirname(file));
  await assertDirectoryIdentity(parentIdentity, file);
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("target is not a regular file");
    await assertOpenedFileStillNamed(file, stats, file);
    await assertDirectoryIdentity(parentIdentity, file);
    const result = await readTextUpToHandle(handle, limit, buffer, options);
    await assertOpenedFileStillNamed(file, stats, file);
    await assertDirectoryIdentity(parentIdentity, file);
    return result;
  } finally {
    await handle.close();
  }
}

/** edit 读写复用一个已校验的文件句柄，杜绝读完后再次按路径打开另一个文件。 */
async function readTextUpToHandle(
  handle: FileHandle,
  limit: number,
  buffer: Buffer,
  options: { preserveBom?: boolean } = {},
): Promise<{ text: string; truncated: boolean; bytesRead: number }> {
  const bytesRead = await fillBuffer(
    (target, offset, length, position) => handle.read(target, offset, length, position),
    buffer,
  );
  const truncated = bytesRead > limit;
  // TextDecoder 默认剥开头的 BOM；edit 需要保留它。
  const text = new TextDecoder("utf-8", { ignoreBOM: options.preserveBom === true }).decode(
    buffer.subarray(0, Math.min(bytesRead, limit)),
    { stream: truncated },
  );
  return { text, truncated, bytesRead };
}

/**
 * 行号必须是正整数：0、负数、小数都当参数错误抛出去，不悄悄取整。
 *
 * 静默取整最坏的情况是「模型以为读了第 1.5 行附近，实际拿到第 1 行」，
 * 它接着基于错的内容改代码 —— 宁可让它收到一条能看懂的错误。
 */
function assertPositiveLine(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer line number, got ${value}`);
  }
}

/**
 * 返回一个 UTF-8 安全前缀的字节长度。
 * 不解码整个文件，只处理当前的有界缓冲；末尾不完整的码点留给下次读取。
 */
function completeUtf8PrefixLength(bytes: Buffer, end = bytes.length): number {
  if (end <= 0) return 0;
  let start = end - 1;
  while (start > 0 && (bytes[start]! & 0xc0) === 0x80) start--;
  const first = bytes[start]!;
  const width = first >= 0xc2 && first <= 0xdf ? 2 :
    first >= 0xe0 && first <= 0xef ? 3 :
    first >= 0xf0 && first <= 0xf4 ? 4 : 1;
  return end - start < width ? start : end;
}

/** 按 UTF-16 代码单元计数，但返回的是原始 UTF-8 字节数；不切坏汉字或 emoji。 */
function utf8BytesForChars(bytes: Buffer, maxChars: number): number {
  let used = 0;
  let chars = 0;
  while (used < bytes.length) {
    const first = bytes[used]!;
    let width = first >= 0xc2 && first <= 0xdf ? 2 :
      first >= 0xe0 && first <= 0xef ? 3 :
      first >= 0xf0 && first <= 0xf4 ? 4 : 1;
    if (used + width > bytes.length) break;
    for (let i = 1; i < width; i++) {
      if ((bytes[used + i]! & 0xc0) !== 0x80) { width = 1; break; }
    }
    const cost = width === 4 ? 2 : 1;
    if (chars + cost > maxChars) break;
    chars += cost;
    used += width;
  }
  return used;
}

/**
 * 从文件开头数换行来定位指定行。行号模式只按固定块扫描，绝不收集跳过的行。
 * 30 秒只是单次定位的时间保护，不是文件尺寸上限；超时可切到字节游标继续读。
 */
async function locateLine(
  handle: FileHandle,
  size: number,
  targetLine: number,
  signal?: AbortSignal,
): Promise<{ byteOffset?: number; totalLines?: number; timedOut?: boolean; cursor?: number; scannedLines?: number }> {
  if (targetLine === 1) return { byteOffset: 0 };
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  const startTime = Date.now();
  let line = 1;
  let position = 0;
  let lastByte = -1;
  while (position < size) {
    if (signal?.aborted) throw new Error("cancelled while locating the file line");
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (bytesRead === 0) throw new Error("file changed while locating the file line");
    lastByte = chunk[bytesRead - 1]!;
    let from = 0;
    for (;;) {
      const index = chunk.indexOf(0x0a, from);
      if (index < 0 || index >= bytesRead) break;
      line++;
      if (line === targetLine) return { byteOffset: position + index + 1 };
      from = index + 1;
    }
    if (Date.now() - startTime >= MAX_READ_SCAN_MS && position + bytesRead < size) {
      return {
        timedOut: true,
        cursor: position + completeUtf8PrefixLength(chunk, bytesRead),
        scannedLines: line - 1,
      };
    }
    position += bytesRead;
  }
  return { totalLines: size === 0 ? 0 : lastByte === 0x0a ? line - 1 : line };
}

/**
 * 只读取有限字节。打开后继续核对文件句柄、文件路径和父目录身份，
 * 防止安全检查和实际读文件走到不同目标。
 */
async function readWindowBytes(
  file: string,
  offsetBytes: number,
  requestedBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; size: number; safeBytes: number }> {
  const parent = await captureDirectoryIdentity(path.dirname(file));
  await assertDirectoryIdentity(parent, file);
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("target is not a regular file");
    await assertOpenedFileStillNamed(file, stats, file);
    await assertDirectoryIdentity(parent, file);
    if (offsetBytes > stats.size) {
      throw new Error("offsetBytes " + offsetBytes + " is beyond end of file (" + stats.size + " bytes)");
    }
    if (offsetBytes > 0 && offsetBytes < stats.size) {
      const probe = Buffer.alloc(1);
      const check = await handle.read(probe, 0, 1, offsetBytes);
      if (check.bytesRead === 0) throw new Error("file changed while checking the byte offset");
      if ((probe[0]! & 0xc0) === 0x80) {
        throw new Error("offsetBytes splits a UTF-8 character; use the returned offsetBytes");
      }
    }
    const count = Math.min(requestedBytes, stats.size - offsetBytes);
    const bytes = Buffer.alloc(count);
    let read = 0;
    while (read < count) {
      if (signal?.aborted) throw new Error("cancelled while reading the byte window");
      const result = await handle.read(bytes, read, count - read, offsetBytes + read);
      if (result.bytesRead === 0) throw new Error("file changed while reading the byte window");
      read += result.bytesRead;
    }
    await assertOpenedFileStillNamed(file, stats, file);
    await assertDirectoryIdentity(parent, file);
    const safeBytes = offsetBytes + count === stats.size ? count : completeUtf8PrefixLength(bytes);
    return { bytes, size: stats.size, safeBytes };
  } finally {
    await handle.close();
  }
}

/**
 * 字节窗口可以从超长单行中间继续；文件再大，每次也只分配 32 KB 的缓冲。
 * 续读游标按实际交出去的字节计算，不按截断前的字符数猜测。
 */
async function readByteWindow(
  file: string,
  offsetBytes: number,
  limitBytes: number,
  charBudget: number,
  signal?: AbortSignal,
): Promise<{ text: string; nextByteOffset: number; hasMore: boolean; size: number; clamped: boolean }> {
  const clamped = limitBytes > MAX_READ_BYTES;
  const page = await readWindowBytes(file, offsetBytes, Math.min(limitBytes, MAX_READ_BYTES), signal);
  const bom = offsetBytes === 0 && page.safeBytes >= 3 &&
    page.bytes[0] === 0xef && page.bytes[1] === 0xbb && page.bytes[2] === 0xbf ? 3 : 0;
  const payload = page.bytes.subarray(bom, page.safeBytes);
  // 小到连一个 UTF-8 字符都放不下的请求不能回原位置游标，否则 Agent 会无限重试。
  if (page.safeBytes === 0 && page.bytes.length > 0) {
    throw new Error("limitBytes is too small to include one complete UTF-8 character; use at least 4");
  }
  const shown = utf8BytesForChars(payload, charBudget);
  if (payload.length > 0 && shown === 0) {
    throw new Error("limitBytes is too small to include one complete UTF-8 character; use at least 4");
  }
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(payload.subarray(0, shown));
  const nextByteOffset = offsetBytes + bom + shown;
  return { text, nextByteOffset, hasMore: nextByteOffset < page.size, size: page.size, clamped };
}

/**
 * 行窗口保留完整行；遇到超长单行则只给一段完整 UTF-8 前缀和字节游标。
 * 定位任意行时不再受 8 MB 限制，扫描速度过慢时明确返回可继续读取的位置。
 */
async function readLineWindow(
  file: string,
  offset: number,
  limit: number | undefined,
  charBudget: number,
  signal?: AbortSignal,
): Promise<{
  text: string; firstLine: number; lastLine: number; hasMore: boolean;
  partialLine: boolean; nextByteOffset?: number;
  scanTimedOut: boolean; scannedThroughLine?: number; totalLines?: number;
}> {
  const parent = await captureDirectoryIdentity(path.dirname(file));
  await assertDirectoryIdentity(parent, file);
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW_FILE | (constants.O_NONBLOCK ?? 0));
  let firstByte: number | undefined;
  let size = 0;
  let totalLines: number | undefined;
  let scanTimedOut = false;
  let nextByteOffset: number | undefined;
  let scannedThroughLine: number | undefined;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("target is not a regular file");
    await assertOpenedFileStillNamed(file, stats, file);
    await assertDirectoryIdentity(parent, file);
    size = stats.size;
    const located = await locateLine(handle, size, offset, signal);
    firstByte = located.byteOffset;
    totalLines = located.totalLines;
    scanTimedOut = located.timedOut === true;
    nextByteOffset = located.cursor;
    scannedThroughLine = located.scannedLines;
    await assertOpenedFileStillNamed(file, stats, file);
    await assertDirectoryIdentity(parent, file);
  } finally {
    await handle.close();
  }
  const empty = {
    text: "", firstLine: offset, lastLine: offset - 1, hasMore: false,
    partialLine: false, scanTimedOut, nextByteOffset, scannedThroughLine, totalLines,
  };
  if (scanTimedOut || firstByte === undefined) return empty;
  if (firstByte === size) return { ...empty, totalLines: offset - 1 };

  const page = await readWindowBytes(file, firstByte, MAX_READ_BYTES, signal);
  const bom = firstByte === 0 && page.safeBytes >= 3 &&
    page.bytes[0] === 0xef && page.bytes[1] === 0xbb && page.bytes[2] === 0xbf ? 3 : 0;
  const payload = page.bytes.subarray(bom, page.safeBytes);
  const atEof = firstByte + page.safeBytes >= page.size;
  const lines: string[] = [];
  let chars = 0;
  let cursor = 0;
  let partialLine = false;
  let hasMore = false;
  while (cursor < payload.length) {
    const newline = payload.indexOf(0x0a, cursor);
    const complete = newline >= 0 || atEof;
    const end = newline >= 0 ? newline : payload.length;
    const rowBytes = payload.subarray(cursor, end);
    const line = new TextDecoder("utf-8", { ignoreBOM: true }).decode(rowBytes);
    const room = charBudget - chars - (lines.length === 0 ? 0 : 1);
    if (!complete || line.length > room) {
      if (lines.length === 0) {
        const shown = utf8BytesForChars(rowBytes, charBudget);
        if (shown === 0 && rowBytes.length > 0) throw new Error("cannot read a complete UTF-8 character");
        lines.push(new TextDecoder("utf-8", { ignoreBOM: true }).decode(rowBytes.subarray(0, shown)));
        nextByteOffset = firstByte + bom + cursor + shown;
        partialLine = true;
      } else {
        hasMore = true;
      }
      break;
    }
    lines.push(line);
    chars += line.length + (lines.length === 1 ? 0 : 1);
    cursor = newline >= 0 ? newline + 1 : end;
    if (limit !== undefined && lines.length >= limit) {
      hasMore = firstByte + bom + cursor < page.size;
      break;
    }
  }
  if (!partialLine && !hasMore && firstByte + bom + cursor < page.size) hasMore = true;
  return {
    text: lines.join("\n"), firstLine: offset,
    lastLine: offset + lines.length - 1,
    hasMore, partialLine, nextByteOffset,
    scanTimedOut: false, scannedThroughLine, totalLines,
  };
}

/**
 * 把 buffer 尽量读满，返回读到的字节数；只有遇到 EOF 或 buffer 满了才停。
 *
 * 单独抽出来是为了能被测试确定性地喂「半截读」—— 普通文件在本地磁盘上很少真的半截返回，
 * 而这段循环的全部价值恰恰在于处理那种情况。`read` 参数就是 `FileHandle.read` 的四个参数，
 * 返回 `{ bytesRead }`，和生产代码里的调用形状一致。
 */
export async function fillBuffer(
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>,
  buffer: Buffer,
): Promise<number> {
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const { bytesRead: justRead } = await read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
    // 0 = EOF。不判它的话，循环会在文件末尾空转。
    if (justRead === 0) break;
    bytesRead += justRead;
  }
  return bytesRead;
}

/**
 * 有界地等一个子进程真的退出，并如实返回「等到了没有」。
 *
 * 为什么不能只看 `terminateTree()` 的返回值：taskkill 成功关闭 / 进程组信号发送成功，
 * 只证明停止请求已经被系统接受，不证明 Node 已经观察到 exit。调用方要靠这个返回值
 * 决定能不能说「stopped」；等满上限仍是 false 就必须报清理未确认。
 *
 * 单独导出是为了能用假 ChildProcess 确定性地测「一直不退出」这一支；
 * 正常路径由 `test/workspace.test.mjs` 的真实后台任务覆盖。
 */
export function waitForChildExit(
  child: Pick<ChildProcess, "exitCode" | "signalCode" | "once">,
  timeoutMs = PROCESS_CLOSE_TIMEOUT_MS,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * 尽力停止整棵进程树，并报告是否得到系统级的成功信号。
 * Windows 上 `taskkill /T /F` 返回 0 才算确认；启动失败、非零退出和挂起都回退
 * 到 `child.kill()`，但它只能停止直接子进程，不能冒充「孙进程已经被清理」。
 * POSIX 上成功向整个进程组发 SIGKILL 算确认，回退只杀外层进程算未确认。
 *
 * 已知边界：成功信号不等于跨平台的 OS 级孤儿进程证明；异常路径必须显式失败。
 * 测试可注入 taskkill 的进程事件及截止时间，不修改 WorkspaceOptions 公开配置。
 */
export function terminateTree(
  child: ChildProcess,
  options: {
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    spawnTaskkill?: (pid: number) => Pick<ChildProcess, "once"> & Partial<Pick<ChildProcess, "kill">>;
  } = {},
): Promise<boolean> {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve(false);

  if ((options.platform ?? process.platform) === "win32") {
    return new Promise((resolve) => {
      let finished = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let killer: (Pick<ChildProcess, "once"> & Partial<Pick<ChildProcess, "kill">>) | undefined;
      const complete = (confirmed: boolean) => {
        if (finished) return;
        finished = true;
        if (timeout !== undefined) clearTimeout(timeout);
        if (!confirmed) {
          try {
            child.kill();
          } catch {
            // 直接子进程可能已退出，但不能因此把孙进程视为已清理。
          }
        }
        resolve(confirmed);
      };

      try {
        killer = options.spawnTaskkill?.(pid) ?? spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        // 一次 taskkill 可能先发 error 后发 close；后来的事件不能推翻首次结论。
        killer.once("error", () => complete(false));
        killer.once("close", (code) => complete(code === 0));
        // taskkill 的超时结果必须先固定为未确认，迟到的 close(0) 不能改写结论。
        if (!finished) timeout = setTimeout(() => {
          complete(false);
          try {
            killer?.kill?.();
          } catch {
            // 连 taskkill 自己都可能无法停止；已尝试回退外层进程，仍须报告未确认。
          }
        }, options.timeoutMs ?? TASKKILL_TIMEOUT_MS);
      } catch {
        complete(false);
      }
    });
  }

  try {
    // detached 起进程组，负号 = 整组。只有成功发出整组 kill 才报告确认。
    process.kill(-pid, "SIGKILL");
    return Promise.resolve(true);
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // 子进程可能已经退出；仅杀外层进程不是完整的进程树清理。
    }
    return Promise.resolve(false);
  }
}

/** 超时用的是这条固定消息：调用方靠它区分「正则跑太久」和真正的 worker 故障。 */
const REGEX_TIMEOUT = "regex matching timed out";

type PendingMatch = {
  resolve: (lines: number[]) => void;
  reject: (error: Error) => void;
};

type MatchReply = { id: number; lines?: number[]; error?: string };

/**
 * 一个 grep 调用对应一个匹配线程。
 *
 * 线程只做逐行匹配；遍历、读文件、截断、排序都留在主线程 —— worker 不该再实现一套工作区规则。
 * 超时和取消都走 terminate：回溯是同步循环，没有任何办法让 `regex.test()` 自己停下来。
 */
class RegexGrep {
  private readonly worker: Worker;

  private readonly pattern: string;

  private readonly flags: string;

  private readonly pending = new Map<number, PendingMatch>();

  private nextId = 1;

  constructor(pattern: string, flags: string) {
    this.pattern = pattern;
    this.flags = flags;
    this.worker = new Worker(new URL("./grep-worker.ts", import.meta.url));
    this.worker.on("message", (reply: MatchReply) => this.settle(reply));
    // 线程崩了：所有等待中的调用统一失败，不能留下永远不会 settle 的 promise。
    this.worker.on("error", (error: Error) => this.failAll(new Error(`grep worker failed: ${error.message}`)));
    this.worker.on("exit", () => this.failAll(new Error("grep worker exited unexpectedly")));
  }

  /**
   * 把一份文件内容送进线程匹配，最多等 timeoutMs。
   * signal 触发时 terminate 线程并拒绝 —— 取消不该等当前文件匹配完。
   */
  match(text: string, limit: number, timeoutMs: number, signal?: AbortSignal): Promise<number[]> {
    if (signal?.aborted === true) return Promise.reject(new Error("cancelled by signal"));

    const id = this.nextId++;
    return new Promise<number[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        // 先 terminate 再拒绝：线程里可能正卡在指数级回溯上。
        void this.worker.terminate();
        reject(new Error(REGEX_TIMEOUT));
      }, timeoutMs);
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        void this.worker.terminate();
        reject(new Error("cancelled by signal"));
      };

      this.pending.set(id, {
        resolve: (lines) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(lines);
        },
        reject: (error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.worker.postMessage({ id, text, pattern: this.pattern, flags: this.flags, limit });
    });
  }

  async close(): Promise<void> {
    this.failAll(new Error("grep worker closed"));
    await this.worker.terminate();
  }

  private settle(reply: MatchReply): void {
    const pending = this.pending.get(reply.id);
    if (pending === undefined) return;
    this.pending.delete(reply.id);
    if (reply.error !== undefined) pending.reject(new Error(reply.error));
    else pending.resolve(reply.lines ?? []);
  }

  private failAll(error: Error): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const pending of waiting) pending.reject(error);
  }
}

/** 把字面字符串转成等价的正则源码：fixed 模式复用同一条匹配路径。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 只接受 i / m / s / u；g 和 y 直接丢掉 —— 逐行匹配每次都从 lastIndex = 0 开始，
 * 这两个标志带进来只会让模型以为自己控制了什么。其它字母说明参数写错了，直接报错。
 */
function normalizeGrepFlags(flags: string): string {
  const unknown = [...flags].filter((flag) => !"gimsuy".includes(flag));
  if (unknown.length > 0) {
    throw new Error(`unsupported regex flags: ${unknown.join("")}; use i, m, s, u`);
  }
  return [...new Set([...flags].filter((flag) => "imsu".includes(flag)))].join("");
}

/** 先在主线程编译一次：坏正则要在开始扫描前失败，不能扫到一半才抛。 */
function assertValidPattern(source: string, flags: string): void {
  try {
    new RegExp(source, flags);
  } catch (error) {
    throw new Error(`invalid pattern: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 把 glob 模式编译成有界的动态规划匹配器（遍历目录后只判断相对文件名）。
 *
 * 只认三种通配：`**` 跨目录、`*` 单层内任意、`?` 单个字符；
 * 其余字符一律按字面匹配 —— 特别是 `{ }` 和 `[ ]` 不再有特殊含义。
 * 每轮只记录「哪些文件名位置可达」，不枚举星号的分配组合，避免多段 * 的指数回溯。
 * 已知边界：时间 O(模式长度 × 路径长度)，空间 O(路径长度)；? 沿用单个 UTF-16 单元的语义。
 */
function createGlobMatcher(pattern: string): (candidate: string) => boolean {
  const tokens: string[] = [];
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      if (pattern[index + 2] === "/") {
        tokens.push("**/");
        index += 2;
      } else {
        tokens.push("**");
        index += 1;
      }
    } else {
      tokens.push(char);
    }
  }

  return (candidate) => {
    let reachable = new Uint8Array(candidate.length + 1);
    reachable[0] = 1;
    for (const token of tokens) {
      const next = new Uint8Array(candidate.length + 1);
      if (token === "*" || token === "**") {
        next[0] = reachable[0]!;
        for (let end = 1; end <= candidate.length; end++) {
          next[end] = reachable[end] || ((token === "**" || candidate[end - 1] !== "/") ? next[end - 1]! : 0);
        }
      } else if (token === "**/") {
        // 可以不消费目录；消费时只能停在 / 后，因此 a/**/b 也能匹配 a/b。
        let prefixReachable = 0;
        for (let end = 0; end <= candidate.length; end++) {
          next[end] = reachable[end] || (end > 0 && candidate[end - 1] === "/" ? prefixReachable : 0);
          prefixReachable ||= reachable[end]!;
        }
      } else {
        for (let end = 1; end <= candidate.length; end++) {
          if (token === "?" ? candidate[end - 1] !== "/" : candidate[end - 1] === token) {
            next[end] = reachable[end - 1]!;
          }
        }
      }
      reachable = next;
    }
    return reachable[candidate.length] === 1;
  };
}

/**
 * 深度遍历目录，产出文件路径（grep、glob 共用；list 走自己的 opendir 预算循环）。
 *
 * 用 `opendir` 逐项异步迭代，而不是 `readdir` 一次性把整层目录读进数组：
 * 预算要限制的是「真的读了多少目录项」，而 readdir 在预算生效之前就已经把目录读完了。
 *
 * 跳过 SKIP_DIRS，也跳过符号链接（`isFile` 对链接返回 false）：
 * 链接可能指向任意位置，顺着它走既可能绕圈，也会让扫描预算落在无法预期的目录树上。
 * 链接本身仍然可以被直接访问 —— 把它作为搜索起点时，realpath 会解析到实际目标。
 *
 * budget 是调用方给的扫描预算：每访问一个目录项就减一，减到 0 立刻收手。
 * 预算耗尽时调用方用 scanTail() 告诉模型「结果不完整」。
 */
async function* walkFiles(
  dir: string,
  budget: { remaining: number },
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (budget.remaining <= 0) return;

  // 每层目录在打开前后复核 canonical path 与 inode；路径被替换时停止扫描而不是悄悄走到新位置。
  const identity = await captureDirectoryIdentity(dir);
  await assertDirectoryIdentity(identity, dir);
  const handle = await opendir(dir);
  try {
    await assertDirectoryIdentity(identity, dir);
    for await (const entry of handle) {
      // 目录项也要检查取消：只有空目录、或文件很少的树时，外面那层「每个文件查一次」
      // 可能很久都轮不到，取消看起来就像卡死了。
      if (signal?.aborted) throw new Error("cancelled by signal");
      if (budget.remaining <= 0) return;
      budget.remaining--;

      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        yield* walkFiles(full, budget, signal);
      } else if (entry.isFile()) {
        yield full;
      }
    }
  } finally {
    try {
      await assertDirectoryIdentity(identity, dir);
    } finally {
      await closeDir(handle);
    }
  }
}

/**
 * 关闭目录句柄，只容忍「已经关闭」这一种情况。
 *
 * `for await` 正常结束或提前 break 时，Node 会自动关闭 Dir；随后再 close() 会抛
 * `ERR_DIR_CLOSED`。这是可预期的重复关闭，不是资源泄漏 —— 但其他关闭错误照常抛出，
 * 不能被一句 catch 无声吞掉。
 */
async function closeDir(handle: Dir): Promise<void> {
  try {
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_DIR_CLOSED") throw error;
  }
}

/** 扫描预算用尽时的尾注；说清楚「结果可能不完整」，别让模型以为已经搜遍全仓。 */
function scanTail(budget: { remaining: number }, limit: number): string {
  return budget.remaining <= 0 ? `\n… (scan stopped after ${limit} entries; results may be incomplete)` : "";
}

/**
 * 把 Workspace 的七个行为翻译成模型能调用的工具。
 *
 * 这个函数是适配器：它真正的内容不是逻辑，而是写给模型看的文案
 * （name / description / JSON Schema）。文案写得含糊，模型就会传错参数 ——
 * 所以它和上面的行为放在同一个文件里：改一个上限，顺手就能改对应的说明。
 *
 * 工具名刻意用 agent 生态的通用叫法（read / write / edit / glob / grep / ls / shell），而不是代码里的动词。
 * 方法名和工具名不一致是有意的：前者给读代码的人看，后者给模型看，模型对通用叫法有先验。
 * 其中 `shell` 就是 **bash** 那个工具：跑一条命令、拿回 exit code 和输出，和 Codex、
 * Claude Code 里的 bash 是同一件事；名字不叫 bash，是因为实现不绑定具体 shell（见 ADR-0005）。
 *
 * 下面每段英文文案（description / 参数说明）上面都有一行中文对照：
 * 英文是真正发给模型的原文，中文只存在于源码里，不会被发出去。
 */
/** 文件路径说明：相对路径以工作区根目录为基准，绝对路径和 ../ 都能用。 */
const PATH_DESCRIPTION =
  "File path. Relative paths resolve from the workspace root; absolute paths and ../ are allowed.";

/** 目录说明：默认工作区根目录，也可以指向任意其他目录。 */
const DIR_DESCRIPTION =
  "Directory path. Relative paths resolve from the workspace root; absolute paths and ../ are allowed. Defaults to the workspace root.";

/** grep 的搜索起点说明：目录递归搜，单个文件只搜它自己。 */
const SEARCH_PATH_DESCRIPTION =
  "File or directory to search: a directory is searched recursively, a single file only itself. " +
  "Relative paths resolve from the workspace root; absolute paths and ../ are allowed. Defaults to the workspace root.";

/**
 * 前台 shell 结果是否失败：只看第一行状态，不扫正文。
 *
 * 成功只有一种写法 —— 第一行正好是 `exit 0`；`exit N`、`exit null`、`timeout after …ms`、
 * `cancelled by signal` 都算失败。正文里碰巧出现 `exit 0` 不能把一次失败盖成成功，
 * 所以这里只匹配第一行（状态行由 `Workspace.run()` 自己写在最前面）。
 */
function foregroundShellFailed(output: string): boolean {
  return output.split("\n")[0] !== "exit 0";
}

export function createWorkspaceTools(
  workspace: Workspace,
  captureEvidence = false,
): Tool[] {
  return [
    {
      name: "read",
      // 读工具 read：从一个文本文件里读内容，按 cat -n 的样式返回，每行前面带行号。
      // 一次最多读 8000 个字符；文件比这更大时，只读到前面这一截，并明确告诉你被截断了。
      // 已经知道要看哪一段时只读那一段，大文件尤其如此。
      // 行窗口用 offset / limit；行号过深或单行过长时改用 offsetBytes / limitBytes 续读。
      // 字节游标按实际交出的 UTF-8 字节计算，不会在字符中间截断。
      // 这个工具只能读文件，不能列目录 —— 列目录用 ls。
      // 刚改过的文件不要再读回来验证：改失败的话 edit/write 自己会报错。
      description:
        "Reads a file from the local filesystem. You can access any file directly by using this tool. " +
        "Assume this tool is able to read all files on the machine. If the User provides a path to a file assume that path is valid. " +
        "It is okay to read a file that does not exist; an error will be returned. " +
        "Usage: - The path may be absolute or relative to the workspace root. " +
        "- Results are returned using cat -n format, with line numbers starting at 1. " +
        "- By default, it reads up to 8000 characters starting from the beginning of the file. " +
        "- When you already know which part of the file you need, only read that part. This can be important for larger files. " +
        "- Use offset and limit for line ranges, or offsetBytes and limitBytes for byte ranges and long lines. " +
        "- Follow the returned continuation offset to read more. " +
        "- This tool can only read files, not directories. To list files in a directory, use ls. " +
        "- Do NOT re-read a file you just edited to verify - edit or write would have errored if the change failed.",
      // 行号写错必须报错：静默忽略 offset 会让模型以为读到了后面，实际还是开头。
      strictArguments: true,
      // 只读、不写共享状态：审计过图片预览已按 callId 关联，可以和同批其他只读工具并发。
      concurrencySafe: true,
      parameters: {
        type: "object",
        properties: {
          // 文件路径：相对路径以工作区根目录为基准，绝对路径与 ../ 同样可用。
          path: { type: "string", description: PATH_DESCRIPTION },
          // 从第几行开始读，行号从 1 开始；不传就是从第 1 行。
          offset: {
            type: "number",
            description: "First line to read, 1-based. Omit to start at line 1.",
          },
          // 最多返回多少行；不传就是一直读到文件末尾或输出上限。
          limit: {
            type: "number",
            description: "Maximum number of lines to return. Omit to read to the end of the file or the output cap.",
          },
          // 从文件的字节位置开始读取，UTF-8 字符不能切半。
          offsetBytes: { type: "number", description: "Zero-based UTF-8 byte offset; use a returned continuation value." },
          // 单次最多读取 32768 字节；不能与行窗口参数一起使用。
          limitBytes: { type: "number", description: "Bytes to scan, clamped to 32768; do not combine with offset/limit." },
        },
        required: ["path"],
      },
      run: async (args, context) => {
        // 证据随本次实际工具结算返回，不以可复用的 provider callId 做旁路关联。
        let evidence: ReadEvidence | undefined;
        const content = await workspace.read(String(args.path), {
          offset: typeof args.offset === "number" ? args.offset : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          offsetBytes: typeof args.offsetBytes === "number" ? args.offsetBytes : undefined,
          limitBytes: typeof args.limitBytes === "number" ? args.limitBytes : undefined,
          signal: context.signal,
          callId: context.callId,
          ...(captureEvidence ? { onReadEvidence: (value: ReadEvidence) => { evidence = value; } } : {}),
        });
        if (evidence === undefined) return content;
        const { file, version, range } = evidence;
        return { content, isError: false, readEvidence: { file, version, range } };
      },
    },
    {
      name: "write",
      // 写工具 write：新建一个文件，或者把已有文件整个覆盖掉；父目录不存在会自动建好。
      // 只改文件里的一小段就别用它 —— 用 edit，它只发 diff。
      // 除非用户明确要求，否则不要创建文档文件（*.md）或 README。
      // 只有用户明确要求时才往文件里写 Emoji。
      description:
        "Writes a file to the local filesystem. " +
        "Usage: - This tool will overwrite the existing file if there is one at the provided path. " +
        "- Prefer edit for modifying existing files - it only sends the diff. Only use this tool to create new files or for complete rewrites. " +
        "- Parent directories are created as needed. " +
        "- NEVER create documentation files (*.md) or README files unless explicitly requested by the User. " +
        "- Only use emojis if the user explicitly requests it. Avoid writing emojis to files unless asked.",
      // 参数写错必须让模型知道：多传一个 content 拼错成 body，静默忽略会把文件清空。
      strictArguments: true,
      parameters: {
        type: "object",
        properties: {
          // 文件路径：相对路径以工作区根目录为基准，绝对路径与 ../ 同样可用。
          path: { type: "string", description: PATH_DESCRIPTION },
          // 要写入的完整文件内容。
          content: { type: "string", description: "Full file content to write." },
        },
        required: ["path", "content"],
      },
      run: async (args, context) =>
        workspace.write(String(args.path), String(args.content), { signal: context.signal, callId: context.callId }),
    },
    {
      name: "edit",
      // 改工具 edit：在文件里做精确字符串替换。
      // old_string 必须和文件内容完全一致（包括缩进），而且只能出现一次，否则这次编辑失败。
      // 从 read 的输出里复制内容时，先把行号前缀去掉。
      // new_string 留空就等于把那段删掉。
      // 优先改已有文件；除非确实必要，不要新建文件。
      description:
        "Performs exact string replacements in files. " +
        "Usage: - old_string must match the file exactly, including indentation, and be unique. The edit fails otherwise. " +
        "- Strip the line prefix from read output before matching. " +
        "- An empty new_string deletes the match. " +
        "- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.",
      strictArguments: true,
      parameters: {
        type: "object",
        properties: {
          // 文件路径：相对路径以工作区根目录为基准，绝对路径与 ../ 同样可用。
          path: { type: "string", description: PATH_DESCRIPTION },
          // 要替换的原文，必须恰好出现一次。
          old_string: { type: "string", description: "Exact text to replace; must appear exactly once." },
          // 替换成什么；空串表示删掉这一段。
          new_string: { type: "string", description: "Replacement text; an empty string deletes the match." },
        },
        required: ["path", "old_string", "new_string"],
      },
      run: async (args, context) =>
        workspace.edit(String(args.path), String(args.old_string), String(args.new_string),
          { signal: context.signal, callId: context.callId }),
    },
    {
      name: "glob",
      // 找文件工具 glob：按文件名模式匹配，适合在任何大小的代码库里找文件。
      // 支持 "**/*.js"、"src/**/*.ts" 这样的模式；返回匹配的文件路径。
      // pattern 可以相对搜索根目录，也可以是绝对路径；搜索根在工作区外时结果返回绝对路径。
      description:
        "Fast file pattern matching tool that works with any codebase size. " +
        'Usage: - Supports glob patterns like "**/*.js" or "src/**/*.ts". ' +
        "- Returns matching file paths. Use this tool when you need to find files by name patterns. " +
        "- Results are relative to the workspace root, or absolute when the search root is outside it.",
      strictArguments: true,
      // 只遍历目录、不改共享状态，可与其他只读工具并发。
      concurrencySafe: true,
      parameters: {
        type: "object",
        properties: {
          // 要匹配的模式；** 可以跨目录。
          pattern: { type: "string", description: 'Glob pattern such as "src/**/*.ts"; ** crosses directories.' },
          // 从哪个目录开始找；默认工作区根目录，也可以指向任意其他目录。
          path: { type: "string", description: DIR_DESCRIPTION },
        },
        required: ["pattern"],
      },
      run: async (args, context) =>
        workspace.glob(String(args.pattern), String(args.path ?? "."), { signal: context.signal }),
    },
    {
      name: "grep",
      // 搜内容工具 grep：按 JavaScript 正则逐行匹配文件内容，每条命中给出「文件:行号: 那一行」。
      // 搜内容一律用它，不要用 shell 里的 grep 或 rg。
      // 只想搜一段普通文字就把 fixed 设成 true，不用管正则里那些符号。
      // path 可以是一个目录（递归搜），也可以是一个文件（只搜它自己）。
      description:
        "Search file contents by JavaScript regular expression, matched line by line; returns one file:line: match line per hit. " +
        "Usage: - ALWAYS use this tool for content search. NEVER run grep or rg as a shell command. " +
        "- Supports full regular expression syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). " +
        "- Set fixed=true to search a literal string instead of a regular expression. " +
        "- The path may be a directory (searched recursively) or a single file.",
      strictArguments: true,
      // 只读搜索：每次调用用自己的 worker 和读缓冲，不共享可变状态，可与其他只读工具并发。
      concurrencySafe: true,
      parameters: {
        type: "object",
        properties: {
          // 要搜索的正则（JavaScript 语法，逐行匹配）；fixed=true 时按字面字符串解释。
          pattern: { type: "string", description: "JavaScript regular expression, matched line by line." },
          // 搜索起点：目录会递归搜，单个文件只搜它自己；默认工作区根目录。
          path: { type: "string", description: SEARCH_PATH_DESCRIPTION },
          // 正则标志：i 忽略大小写，m / s / u 按 JS 语义；g 会被忽略。
          flags: { type: "string", description: "Regex flags: i, m, s, u (g is ignored)." },
          // true 时把 pattern 当字面字符串，不解释正则元字符。
          fixed: { type: "boolean", description: "Treat pattern as a literal string instead of a regular expression." },
        },
        required: ["pattern"],
      },
      run: async (args, context) => {
        const report = context.reportProgress;
        return workspace.grep(String(args.pattern), String(args.path ?? "."), {
          flags: args.flags === undefined ? "" : String(args.flags),
          fixed: args.fixed === true,
          signal: context.signal,
          ...(report === undefined ? {} : {
            // 只报真实的「已看过多少文件」；总量未知就不给百分比。
            onProgress: (scannedFiles: number) => report({
              message: `scanned ${scannedFiles} file(s)`,
              completed: scannedFiles,
            }),
          }),
        });
      },
    },
    {
      name: "ls",
      // 列目录工具 ls：列出一个目录里的条目 —— 类型、字节大小、名字。
      // 要列目录就用它，不要用 shell 里的 ls。
      description: "List a directory: entry type, size in bytes, and name. Use this tool instead of ls in a shell command.",
      strictArguments: true,
      // 只读目录内容，可与其他只读工具并发。
      concurrencySafe: true,
      parameters: {
        type: "object",
        properties: {
          // 目录路径：相对路径以工作区根目录为基准，绝对路径与 ../ 同样可用。
          path: { type: "string", description: DIR_DESCRIPTION },
        },
        required: ["path"],
      },
      run: async (args, context) => workspace.list(String(args.path), { signal: context.signal }),
    },
    {
      name: "shell",
      // 跑命令工具 shell：执行一条命令，返回退出码、stdout、stderr。
      // 每次调用都是新 shell：状态不跨调用保留，工作目录默认工作区根目录，命令里可以 cd 或用绝对路径。
      // 专用工具能干的事不要用 shell 干：找文件 glob、搜内容 grep、读 read、改 edit、写 write。
      // 含空格的路径要用双引号括起来；要新建目录或文件前，先用 ls 确认父目录存在且位置正确。
      // 不会自己结束的命令（服务、监听）必须把 background 设成 true，否则会一直卡到超时。
      description: "Executes a given shell command and returns its output: exit code plus stdout/stderr. " +
        "Each call starts a fresh shell; state does not persist between calls. The working directory defaults to the workspace root, and the command may cd anywhere or use absolute paths. " +
        "File search: use glob (NOT find or ls). Content search: use grep (NOT grep or rg). Read files: use read (NOT cat/head/tail). Edit files: use edit (NOT sed/awk). Write files: use write (NOT echo >/cat <<EOF). " +
        "Always quote file paths that contain spaces with double quotes in your command. " +
        "If your command will create new directories or files, first use ls to verify the parent directory exists and is the correct location. " +
        "Use background:true for servers or anything that never exits - a foreground call blocks until it times out. Read it with shell-output and stop it with shell-kill; do not poll it in a loop.",
      parameters: {
        type: "object",
        properties: {
          // 要执行的命令；工作区根目录是默认 cwd，命令内部可以自行 cd。
          command: { type: "string", description: "Shell command, executed with the workspace root as cwd unless it cds elsewhere." },
          // 后台执行：立即返回任务编号，进程不会随这次调用结束；用 shell-output 看输出，shell-kill 停掉。
          background: {
            type: "boolean",
            description:
              "Start detached and return a job id immediately; the process keeps running. " +
              "Read it with shell-output and stop it with shell-kill.",
          },
          // 前台命令的超时（毫秒），默认 120000，上限 600000。
          timeout: {
            type: "number",
            description: "Timeout in milliseconds for a foreground command (default 120000, max 600000).",
          },
        },
        required: ["command"],
      },
      run: async (args, context) => {
        const background = args.background === true;
        const output = await workspace.run(String(args.command), {
          background,
          signal: context.signal,
          timeoutMs: typeof args.timeout === "number"
            ? Math.min(600_000, Math.max(1_000, args.timeout))
            : undefined,
        });
        // 后台启动成功只是一个编号，不是命令执行的成功或失败；只有前台命令才按状态行判定。
        if (background) return output;
        return { content: output, isError: foregroundShellFailed(output) };
      },
    },
    {
      name: "shell-output",
      // 看后台输出工具 shell-output：读一个后台任务「从上次查看之后」新产生的输出。
      // 第一行是它的状态：还在跑、已经退出（附退出码）、还是被停掉了。
      // 可以设置等多久——设了就等有新内容再返回，不设就立刻返回现有的。
      description:
        "Read the output a background shell job produced since your last read. " +
        "The first line reports its status (running / exited with a code / killed). " +
        "Set wait to block until something new appears.",
      parameters: {
        type: "object",
        properties: {
          // shell 带 background:true 时返回的任务编号，例如 "job-1"。
          job_id: { type: "string", description: 'Job id returned by shell, such as "job-1".' },
          // 最多等多少毫秒再返回（默认 0，立即返回已有输出），上限 60000。
          wait: {
            type: "number",
            description: "Milliseconds to wait for new output before returning (default 0, max 60000).",
          },
        },
        required: ["job_id"],
      },
      run: async (args, context) => {
        const output = await workspace.readJobOutput(
          String(args.job_id),
          typeof args.wait === "number" ? Math.min(60_000, Math.max(0, args.wait)) : 0,
          { signal: context.signal },
        );
        // 等待状态来自读取现场的结构化结果，不从文本里猜：
        // wait: 0 立即返回、拿到新输出、任务已结束，三种情况都不是有效等待。
        return { content: output.content, isError: false, ...(output.isWaiting ? { isWaiting: true } : {}) };
      },
    },
    {
      name: "shell-kill",
      // 停后台工具 shell-kill：把一个后台任务，连同它启动的所有子进程一起停掉。
      // 如果没法确认真的停干净了，会明确报错，不会假装已经停了。
      description:
        "Stop a background shell job and its descendant processes. " +
        "Fails loudly when the process tree cleanup cannot be confirmed.",
      parameters: {
        type: "object",
        properties: {
          // shell 带 background:true 时返回的任务编号。
          job_id: { type: "string", description: 'Job id returned by shell, such as "job-1".' },
        },
        required: ["job_id"],
      },
      // stop 是清理动作，刻意不接调用级取消信号：取消之后更需要把进程真的停掉，
      // 不能因为信号已 abort 就拒绝清理、把后台进程留在那里。
      run: async (args) => workspace.killJob(String(args.job_id)),
    },
  ];
}
