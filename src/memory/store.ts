/**
 * 文件目的：Auto Memory 的磁盘存储层 —— 把主题文件、`MEMORY.md` 索引、短写锁、revision 和恢复规则收在一处。
 * 没有它，selector / extractor / tools 会各自读写目录、各自处理半写文件和秘密，最后没人能保证「读到的就是
 * 磁盘上那一片」。
 *
 * 文件职责：负责有界扫描与读取（不整文件读）、frontmatter 解析/序列化、索引生成与截断、原子写、短锁、
 * revision 冲突、秘密/控制字符/harness 标签拒绝、损坏主题跳过与 `.dirty` 恢复；还负责来源会话元数据
 * （写入与解析）和显式会话删除的 Store 侧准入（依赖检查 + 删除保护登记）。不负责项目路径解析
 * （归 `paths.ts`）、不负责选择/注入/抽取（归后续 context/extractor/session）、不负责物理删除会话文件
 * （归 `session.ts`）、不负责把错误折成 `ERROR:` 文本（归 memory tools）。
 *
 * 内容目录：
 *   - `MemoryStore`：初始化、list/readIndex/read/save/forget 与 `withLock`；另有 `readIndexSync` / `readSync`
 *     供同步注入使用，以及 `resolveFilename()` 让 Extractor 工具预知写入目标。
 *   - 会话删除保护：`beginSessionDeletion()` / `completeSessionDeletion()` / `sessionDeletions()` /
 *     `sessionDeletionSync()`；依赖检查与来源写回校验都在同一把短锁内完成。
 *   - `MemoryValidationError` / `MemoryConflictError` / `MemoryBusyError` / `MemoryRetentionError`：可区分的失败。
 *   - `revisionFor()`：主题内容的 SHA-256，读取与保存共用同一个口径。
 *   - 上限常量：候选 200、目录项 2000、主题 4KB/200 行、索引 25KB/200 行、正文 3600 字节、文件 4096 字节、
 *     名称 80 字符、描述 300 字符、来源 16 个、锁等待 2 秒。
 *   - 内部区域：frontmatter（含 `metadata.sources`）、索引生成/清洗、有界 I/O、原子替换、锁文件、扫描与诊断。
 *
 * 模块关系：只依赖 Node 内置模块（`fs`、`fs/promises`、`path`、`os`、`crypto`）与 `./types.ts`；
 * 被后续的 memory tools / session / extractor 调用，也被 `test/memory-store.test.mjs` 与
 * `test/memory-security.test.mjs` 直接打。它不 import `core/`、`protocol/`、`tools/`，避免存储层被上层
 * 的日志/错误文案口径绑架。
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dir } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import type {
  MemoryForgetResult,
  MemoryHeader,
  MemoryIndex,
  MemoryOutboxHost,
  MemoryRead,
  MemorySaveInput,
  MemorySaveResult,
  MemoryType,
  MemoryWriteOptions,
} from "./types.ts";
import { MEMORY_TYPES } from "./types.ts";
import { containsSecret } from "./redact.ts";

/** 索引文件名；由 Store 生成，模型不能直接写。 */
export const MEMORY_INDEX_FILE = "MEMORY.md";

/** 主题目录名；逻辑文件名必须由 `topics/` 开头。 */
export const MEMORY_TOPICS_DIR = "topics";

/** 代数文件读取上限；它只应包含一个十进制整数。 */
const MAX_GENERATION_READ_BYTES = 64;

/**
 * 项目级变更代数文件名。它是「用户/主 Agent 改过记忆」的单调计数器，不是主题，
 * 扫描只收 `.md`，所以它永远不会进入索引；Extractor 的写入用捕获时的值做校验。
 */
export const MEMORY_GENERATION_FILE = ".generation";

/** 库身份/删除栅栏文件；缺失表示尚未升级的旧库，损坏或回退必须停写而不是归零。 */
export const MEMORY_IDENTITY_FILE = ".retention.json";

/**
 * 身份文件的读取上限。它只保存库 id、单调 epoch、最小删除记录与会话删除保护，
 * 不存记忆正文；超出上限即视为损坏。
 */
const MAX_IDENTITY_READ_BYTES = 64 * 1_024;

/** 会话删除保护最多保留多少条；超出后拒绝新增，避免身份文件无界增长。 */
const MAX_SESSION_DELETIONS = 256;

/** 一次扫描最多保留多少个候选主题；`list()` 与索引截断都用它。 */
export const MAX_TOPIC_CANDIDATES = 200;

/** 一次递归扫描最多看多少个目录项；防止病态目录把启动拖死。 */
export const MAX_DIRECTORY_ENTRIES = 2_000;

/** 单次读取主题的字节上限。 */
export const MAX_TOPIC_READ_BYTES = 4_096;

/** 单次读取主题的行数上限。 */
export const MAX_TOPIC_READ_LINES = 200;

/** frontmatter 解析最多看多少行；超过这个范围视为损坏。 */
export const MAX_FRONTMATTER_LINES = 30;

/** 索引字节上限；超过就在最后一个完整行截断。 */
export const MAX_INDEX_BYTES = 25_000;

/** 索引行数上限（含标题与 WARNING 行）。 */
export const MAX_INDEX_LINES = 200;

/** 正文 UTF-8 字节上限。 */
export const MAX_BODY_BYTES = 3_600;

/** 序列化后的单个主题文件上限。 */
export const MAX_TOPIC_FILE_BYTES = 4_096;

/** 名称字符上限。 */
export const MAX_NAME_CHARS = 80;

/** 描述字符上限。 */
export const MAX_DESCRIPTION_CHARS = 300;

/** 单个主题最多声明多少个来源会话；它们计入 4KB 文件上限。 */
export const MAX_SOURCE_SESSIONS = 16;

/**
 * 来源会话 ID 的格式。比 session 目录的宽松规则更窄：来源要进入 frontmatter，
 * 只接受不会破坏行结构、也不会被当成路径片段的字符。
 */
const SESSION_ID_IN_MEMORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 锁等待默认上限；主 Agent 等 2 秒后明确报 busy。 */
export const DEFAULT_LOCK_TIMEOUT_MS = 2_000;

/** 锁重试间隔；足够小以免明显变慢，又不会忙等。 */
const LOCK_RETRY_MS = 25;

/** 释放/清理锁文件时的有界重试次数。 */
const LOCK_UNLINK_ATTEMPTS = 4;

/** rename 覆盖现有文件的有界重试；退避从 10ms 开始递增。 */
const RENAME_ATTEMPTS = 4;
const RENAME_RETRY_MS = 10;

/** 索引达到 80% 上限就提醒整理。 */
const INDEX_WARN_RATIO = 0.8;

/** 非 Windows 上打开文件时不跟随最后的符号链接。 */
const NO_FOLLOW_FILE = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);

/** 控制字符：C0、DEL、C1。名称/描述遇到就拒绝；正文只允许换行与制表符。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** 清洗索引展示文本时用全局版，把所有控制字符都换成空格。 */
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/g;

/** 正文里允许出现的控制字符。 */
const INVALID_BODY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** 逻辑文件名每一段允许的字符；路径分隔符 `/` 由外层拆段。 */
const FILENAME_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** Windows 设备保留名；主题文件名同样避开。 */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * harness 注入标签：模型请求里的可信结构不能被主题正文重新伪造出来。
 * 已知边界：这里只拒绝已知标签名，不试图解析 HTML/Markdown。
 */
const HARNESS_TAG =
  /<\s*\/?\s*(?:system-reminder|memory-context|available_skills|skill_content|system|assistant|tool_result)\b[^>]*>/i;

/**
 * 高置信秘密的形态由 `redact.ts` 统一维护；存储层只调用 `containsSecret()`，
 * 避免主题校验与 Outbox 脱敏出现两套规则。
 */

/** Store 构造选项；测试用更短的锁等待，避免一个 busy 用例拖两秒。 */
export interface MemoryStoreOptions {
  lockTimeoutMs?: number;
}

/** 校验失败：调用方参数不合法、文件名越界、内容过大/含秘密等。 */
export class MemoryValidationError extends Error {
  readonly code: "validation" = "validation";

  constructor(message: string) {
    super(message);
    this.name = "MemoryValidationError";
  }
}

/** revision 冲突：读取之后文件被别人改过或删掉，不能用旧快照覆盖。 */
export class MemoryConflictError extends Error {
  readonly code: "conflict" = "conflict";

  readonly filename: string;

  constructor(filename: string, detail = "revision does not match the current topic") {
    super(`memory conflict for ${filename}: ${detail}`);
    this.name = "MemoryConflictError";
    this.filename = filename;
  }
}

/** 锁等待超时：另一进程/协程正在写，调用方应明确告诉模型「稍后再试」。 */
export class MemoryBusyError extends Error {
  readonly code: "busy" = "busy";

  constructor(message: string) {
    super(message);
    this.name = "MemoryBusyError";
  }
}

/**
 * 删除意图：先登记在 `.retention.json`，再改主题。状态只有 pending/complete；
 * 禁止项只记录指纹与逻辑文件名，不复制正文。
 */
export interface ForgetEntry {
  operationId: string;
  kind: "forget";
  filename: string;
  fingerprint?: string;
  status: "pending" | "complete";
  reason?: "user-forget" | "maintenance";
  createdAt: string;
}

/** 库身份与删除栅栏的磁盘形状；旧库没有这个文件。 */
export interface MemoryIdentity {
  version: 1;
  libraryId: string;
  forgetEpoch: number;
  forgets: ForgetEntry[];
  /** 已显式删除的会话；保留最小记录，阻止旧历史/旧任务把该会话重新当作证据来源。 */
  deletedSessions?: SessionDeletionEntry[];
}

/**
 * 一次显式会话删除的最小保护记录：只记会话 ID、操作 ID、状态与时间，不复制聊天正文。
 *
 * `pending` 表示已登记但物理删除可能未完成；旧任务/旧证据不能借它重新获得来源许可，
 * 恢复时按实际文件存在与否继续，而不是把 pending 当成「没删过」。
 */
export interface SessionDeletionEntry {
  kind: "session-delete";
  sessionId: string;
  operationId: string;
  status: "pending" | "complete";
  createdAt: string;
  /** 物理删除的失败原因；pending 时可能带，complete 时不应再写。 */
  error?: string;
}

/** `.retention.json` 的运行时校验结果；`valid:false` 时只允许读取已知旧主题，不允许任何写入。 */
export interface MemoryIdentityState {
  identity: MemoryIdentity | undefined;
  valid: boolean;
  diagnostic?: string;
}

/** 等待注入的删除栅栏版本；用于消费前确认旧快照没有被 forget 授权击穿。 */
export interface MemoryRetentionState {
  libraryId: string | undefined;
  forgetEpoch: number;
}

/** 生成写入/校验用的库身份上下文。 */
export interface MemoryAuthorization {
  libraryId: string;
  forgetEpoch: number;
}

/**
 * 删除栅栏错误：遗忘先登记保护，再删除主题；保护状态不可信时连旧库都不能写。
 */
export class MemoryRetentionError extends Error {
  readonly code: "retention" = "retention";

  constructor(message: string) {
    super(message);
    this.name = "MemoryRetentionError";
  }
}

/**
 * 项目代数冲突：Extractor 捕获后用户/主 Agent 已经改过记忆，它的写入必须整批作废。
 *
 * 单文件 revision 只能保护「同一个文件没被改过」；它拦不住删除后换一个文件名复活，
 * 也拦不住同一轮 Run 里用户刚忘记、Run 后又写回来。代数把整个项目的用户可见变更
 * 串成一条线性顺序，旧 Journal 一旦过期就不能再落任何文件。
 */
export class MemoryGenerationError extends Error {
  readonly code: "stale-generation" = "stale-generation";

  readonly expectedGeneration: number;

  readonly currentGeneration: number;

  constructor(expectedGeneration: number, currentGeneration: number, detail = "memory changed by the user") {
    super(
      `memory generation changed (${detail}): the extractor captured generation ${expectedGeneration}, ` +
        `but the project is now at generation ${currentGeneration}; refusing stale writes`,
    );
    this.name = "MemoryGenerationError";
    this.expectedGeneration = expectedGeneration;
    this.currentGeneration = currentGeneration;
  }
}

/** 计算主题 revision：SHA-256 十六进制。读取和保存都走这一个函数，避免两边口径不同。 */
export function revisionFor(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 锁文件的形状；读取时逐字段收窄，坏 JSON 当作「无法判断」而不是假装没锁。 */
interface LockHolder {
  token?: unknown;
  pid?: unknown;
  hostname?: unknown;
  startedAt?: unknown;
}

/** 扫描结果；`complete=false` 表示撞到了候选/目录项上限，索引可能需要重建。 */
interface TopicScan {
  headers: MemoryHeader[];
  newestMtime?: number;
  /** 是否因为候选/目录项上限或读目录失败而没有扫完。 */
  complete: boolean;
  /** 看到了 `.md` 但读不出/解析失败的候选数；Outbox 指纹要求这个为 0。 */
  skipped: number;
}

/** frontmatter 的解析结果；`started && !valid` 就是损坏主题。 */
interface ParsedTopic {
  name?: string;
  description?: string;
  type?: MemoryType;
  updated?: string;
  body: string;
  started: boolean;
  valid: boolean;
  /** 解析出的来源会话；`sourcesInvalid` 表示有来源字段但内容不可解析。 */
  sources?: string[];
  sourcesInvalid?: boolean;
}

/** 有界读取的返回形状；`size` 是磁盘文件总大小，`buffer` 永远不超过请求上限。 */
interface BoundedRead {
  buffer: Buffer;
  truncated: boolean;
  size: number;
}

/** 行数截断结果；`text` 要么原样，要么在完整行处截断并补一个换行。 */
interface ClippedLines {
  text: string;
  lines: number;
  truncated: boolean;
}

/**
 * Auto Memory 的存储类：一个 memory 目录一个实例。
 *
 * 读方法尽量不写盘；写方法（save/forget/initialize 的索引重建）都只持有短锁完成「落盘 + 重建索引」，
 * 不在模型推理期间持锁。所有读取都有字节/行数/候选上限，不先 `readFile` 再截断。
 */
export class MemoryStore {
  private readonly memoryDir: string;

  private readonly topicsDir: string;

  private readonly indexFile: string;

  private readonly dirtyFile: string;

  private readonly generationFile: string;

  private readonly identityFile: string;

  private readonly lockFile: string;

  private readonly lockTimeoutMs: number;

  private diagnosticList: string[] = [];

  constructor(memoryDir: string, options: MemoryStoreOptions = {}) {
    const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 0 || lockTimeoutMs > 60_000) {
      throw new RangeError("lockTimeoutMs must be an integer between 0 and 60000");
    }
    this.memoryDir = path.resolve(memoryDir);
    this.topicsDir = path.join(this.memoryDir, MEMORY_TOPICS_DIR);
    this.indexFile = path.join(this.memoryDir, MEMORY_INDEX_FILE);
    this.dirtyFile = path.join(this.memoryDir, ".dirty");
    this.generationFile = path.join(this.memoryDir, MEMORY_GENERATION_FILE);
    this.identityFile = path.join(this.memoryDir, MEMORY_IDENTITY_FILE);
    this.lockFile = path.join(this.memoryDir, ".lock");
    this.lockTimeoutMs = lockTimeoutMs;
  }

  /** 本次操作留下的诊断（损坏主题、扫描截断、清理失败等），只读副本。 */
  get diagnostics(): readonly string[] {
    return [...this.diagnosticList];
  }

  /** 记忆目录的绝对路径；只给宿主诊断/净化错误文案用，不发给模型。 */
  get directory(): string {
    return this.memoryDir;
  }

  /**
   * 给 Outbox 的窄适配器：只暴露目录、短锁、原子写、有界读、建目录、目录 fsync。
   *
   * 不把 `writeFileAtomic`/`readBoundedFile` 直接导出成公共 API：Outbox 需要的是能力，
   * 不是 store 的内部实现细节；这样 store 的写路径可以继续演进而不扩大对外表面。
   */
  outboxHost(): MemoryOutboxHost {
    return {
      memoryDir: this.memoryDir,
      withLock: (operation, timeoutMs) => this.withLock(operation, timeoutMs),
      writeAtomic: (target, data, mode) => writeFileAtomic(target, data, mode),
      readBoundedText: async (target, maxBytes) => {
        const bounded = await readBoundedFile(target, maxBytes);
        return {
          text: bounded.buffer.toString("utf8"),
          truncated: bounded.truncated,
          size: bounded.size,
        };
      },
      ensureDir: (dir, label) => ensureDirectory(dir, label),
      fsyncDir: (dir) => fsyncDirectory(dir),
    };
  }

  /**
   * 初始化：建目录（0700）、清理陈旧临时文件，索引缺失/落后/`.dirty` 存在时从 topics 重建。
   * 单个损坏主题只跳过并记诊断；索引写不进去则抛错，让上层关闭记忆而不是假装成功。
   */
  async initialize(): Promise<void> {
    this.diagnosticList = [];
    await this.ensureDirectories();
    await this.withLock(async () => {
      await this.cleanupTempFiles();
      // 身份/删除栅栏先于索引重建：旧文件不迁移、不删除，只有可验证地初始化一次新库才写身份。
      await this.assertIdentityStateUnderLock();
      const scan = await this.scanTopics();
      if (!scan.complete) {
        // 扫描被上限截断时索引只覆盖主题的一部分；initialize 没有返回值可带 warning，
        // 但诊断必须留下这条事实，宿主日志才不会把部分索引当成完整结果。
        this.addDiagnostic("memory index built from a partial scan; some topics may be omitted");
      }
      if (await this.needsRebuild(scan)) {
        try {
          await this.writeIndex(scan.headers);
        } catch (error) {
          await this.markDirty(error);
          throw error;
        }
      }
    });
  }

  /** 有界扫描 topics/，按 mtime 从新到旧返回最多 200 个主题头，不含正文。 */
  async list(): Promise<MemoryHeader[]> {
    const snapshot = await this.snapshot();
    return snapshot.headers;
  }

  /**
   * `list()` 的完整版本：额外返回 `complete`。
   *
   * Outbox 的基线指纹只有在“这一遍扫描确实看全了”时才敢用于判断“没写过”：
   * 撞到候选/目录项上限、目录读失败、或任何 `.md` 候选读不出/解析失败都算不完整。
   * 返回顺序与 `list()` 一致（mtime 降序），因为 Extractor manifest 按这个顺序截断。
   */
  async snapshot(): Promise<{ headers: MemoryHeader[]; complete: boolean }> {
    const scan = await this.scanTopics();
    const headers = scan.headers
      .slice()
      .sort((left, right) =>
        right.mtimeMs - left.mtimeMs ||
        left.filename.localeCompare(right.filename))
      .slice(0, MAX_TOPIC_CANDIDATES);
    return {
      headers,
      complete: scan.complete && scan.skipped === 0 && scan.headers.length < MAX_TOPIC_CANDIDATES,
    };
  }

  /**
   * 读取项目变更代数；文件不存在/内容非法按 0 处理。
   *
   * 读本身不持锁：代数文件用原子 rename 写入，读到的要么是旧值要么是新值，不会看到半个数字。
   * 真正要求线性顺序的是「Extractor 校验 + 写入」和「主 Agent bump + 写入」，它们都在短锁内。
   */
  async generation(): Promise<number> {
    return this.readGeneration();
  }

  /** `generation()` 的同步版本，供同步宿主钩子使用；口径完全一致。 */
  generationSync(): number {
    return this.readGenerationSync();
  }

  /** 当前删除栅栏；调用方在 Run 开始和每次写入前都要核对。 */
  async retentionState(): Promise<MemoryRetentionState> {
    const state = await this.readIdentityState();
    if (!state.valid) {
      throw new MemoryRetentionError(state.diagnostic ?? "memory retention state is not trustworthy");
    }
    return {
      libraryId: state.identity?.libraryId,
      forgetEpoch: state.identity?.forgetEpoch ?? 0,
    };
  }

  /** `retentionState()` 的同步版本，供同步注入前校验。 */
  retentionStateSync(): MemoryRetentionState {
    const state = this.readIdentityStateSync();
    if (!state.valid) {
      throw new MemoryRetentionError(state.diagnostic ?? "memory retention state is not trustworthy");
    }
    return {
      libraryId: state.identity?.libraryId,
      forgetEpoch: state.identity?.forgetEpoch ?? 0,
    };
  }

  /**
   * 用户明确 forget：先在锁内登记新的删除 epoch 与最小禁止项，再删除/重写主题。
   * 维护性删除不调用它；`maintenance` 只用于主题已被替代但仍需防旧证据复活的狭窄情形。
   */
  async forgetWithAuthorization(
    logical: string,
    kind: "user-forget" | "maintenance",
  ): Promise<MemoryForgetResult> {
    const options: MemoryWriteOptions = { mode: "main" };
    validateWriteOptions(options);
    const filename = assertLogicalFilename(logical);
    await this.ensureDirectories();
    return this.withLock(async () => {
      const state = await this.assertIdentityStateUnderLock();
      let identity = state.identity;
      if (identity === undefined) identity = await this.initializeIdentityUnderLock();
      const file = await this.topicPathForWrite(filename, false);
      const existingRevision = await this.revisionIfExists(file, filename);
      const next: MemoryIdentity = {
        version: 1,
        libraryId: identity.libraryId,
        forgetEpoch: identity.forgetEpoch + 1,
        forgets: [
          ...identity.forgets.filter((entry) => entry.filename !== filename),
          {
            operationId: randomUUID(),
            kind: "forget",
            filename,
            ...(existingRevision === undefined ? {} : { fingerprint: existingRevision }),
            status: "pending",
            reason: kind,
            createdAt: new Date().toISOString(),
          },
        ],
        ...(identity.deletedSessions === undefined ? {} : { deletedSessions: identity.deletedSessions }),
      };
      // 先登记保护再动主题；后续崩溃时 pending 仍然阻止旧证据重建。
      await writeFileAtomic(this.identityFile, JSON.stringify(next), 0o600);
      await this.bumpGenerationUnderLock();
      let deleted = false;
      if (existingRevision !== undefined) {
        try {
          await writeFileAtomic(this.dirtyFile, "index rebuild pending after forget\n", 0o600);
        } catch (error) {
          throw new MemoryValidationError(
            `cannot mark memory index dirty before forgetting ${filename}: ${describeError(error)}`,
          );
        }
        await unlink(file);
        deleted = true;
      }
      const complete: MemoryIdentity = {
        ...next,
        forgets: next.forgets.map((entry) =>
          entry.filename === filename && entry.status === "pending"
            ? { ...entry, status: "complete" }
            : entry),
      };
      await writeFileAtomic(this.identityFile, JSON.stringify(complete), 0o600);
      const indexOutcome = await this.rebuildIndexAfterWrite();
      const result: MemoryForgetResult = {
        filename,
        deleted,
        indexUpdated: indexOutcome.indexUpdated,
      };
      if (indexOutcome.warning !== undefined) result.warning = indexOutcome.warning;
      return result;
    });
  }

  /** 有界读取 `MEMORY.md`：最多 25,000 字节、200 行，不整文件读。缺失时返回空索引。 */
  async readIndex(): Promise<MemoryIndex> {
    let info;
    try {
      info = await lstat(this.indexFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { text: "", lines: 0, bytes: 0, truncated: false };
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new MemoryValidationError(`memory index is not a regular file: ${this.indexFile}`);
    }
    return indexFromBounded(await readBoundedFile(this.indexFile, MAX_INDEX_BYTES));
  }

  /**
   * `readIndex()` 的同步版本，供 `MemorySession.contextMessage()` 使用（Core 的瞬态提供者是同步函数）。
   * 上限、符号链接检查与截断标记完全一致；两次调用都重新打开文件，因此外部改盘下一次立即可见。
   */
  readIndexSync(): MemoryIndex {
    let info;
    try {
      info = lstatSync(this.indexFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { text: "", lines: 0, bytes: 0, truncated: false };
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new MemoryValidationError(`memory index is not a regular file: ${this.indexFile}`);
    }
    return indexFromBounded(readBoundedFileSync(this.indexFile, MAX_INDEX_BYTES));
  }

  /**
   * 有界读取一个主题：逻辑文件名必须是 `topics/...md`，父目录 realpath containment，拒绝符号链接；
   * 最多读 4,096 字节 / 200 行，返回正文与读取快照的 revision。
   */
  async read(filename: string): Promise<MemoryRead> {
    const logical = assertLogicalFilename(filename);
    const file = await this.resolveTopicPath(logical);
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MemoryValidationError(`memory topic not found: ${logical}`);
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new MemoryValidationError(`memory topic is not a regular file: ${logical}`);
    }
    return readFromBounded(logical, info, await readBoundedFile(file, MAX_TOPIC_READ_BYTES));
  }

  /** `read()` 的同步版本；同一套路径校验、有界读取与 revision 口径，供同步注入使用。 */
  readSync(filename: string): MemoryRead {
    const logical = assertLogicalFilename(filename);
    this.assertNotForgottenSync(logical);
    const file = this.resolveTopicPathSync(logical);
    let info;
    try {
      info = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MemoryValidationError(`memory topic not found: ${logical}`);
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new MemoryValidationError(`memory topic is not a regular file: ${logical}`);
    }
    return readFromBounded(logical, info, readBoundedFileSync(file, MAX_TOPIC_READ_BYTES));
  }

  /**
   * 只计算 `save()` 会落到哪个逻辑文件名，不写盘。Extractor 工具用它把「读到过的 revision」和
   * 即将写入的目标对上；名称派生规则与 `save()` 共用同一份实现，不在调用方复制。
   */
  resolveFilename(input: MemorySaveInput): string {
    const normalized = normalizeSaveInput(input);
    return normalized.filename === undefined
      ? filenameFromName(normalized.name, normalized.type)
      : normalizeTopicFilename(normalized.filename);
  }

  /**
   * 保存主题：先校验名称/描述/类型/正文/文件名/秘密/标签，再在短锁内做 revision 检查、原子替换与索引重建。
   *
   * revision 语义：目标存在且 expected 不匹配 → 冲突；目标已被删且 expected 存在 → 冲突（不复活）；
   * 目标存在且没有 expected（主 Agent 直接写）→ 覆盖；目标不存在且没有 expected → 新建。
   * Extractor 模式额外要求「已有目标必须先读过」：没有 expected 就覆盖会成为绕过 revision 的后门。
   *
   * 精确重复：规范化内容（名称/描述/类型/正文/来源）与现有有效主题完全一致时返回 `unchanged: true`
   * 且不写文件、不刷新更新时间、不推进代数。`updated` 日期与换行序列化差异不算内容变化。
   */
  async save(
    input: MemorySaveInput,
    options: MemoryWriteOptions = {},
  ): Promise<MemorySaveResult> {
    validateWriteOptions(options);
    const normalized = normalizeSaveInput(input);
    const logical = normalized.filename === undefined
      ? filenameFromName(normalized.name, normalized.type)
      : normalizeTopicFilename(normalized.filename);
    const serialized = serializeTopic(normalized.name, normalized.description, normalized.type, normalized.body, normalized.sources);
    if (Buffer.byteLength(serialized, "utf8") > MAX_TOPIC_FILE_BYTES) {
      throw new MemoryValidationError(
        `memory topic is at most 4,096 UTF-8 bytes after frontmatter ` +
          `(got ${Buffer.byteLength(serialized, "utf8")}); split it into smaller topics`,
      );
    }

    await this.ensureDirectories();
    return this.withLock(async () => {
      const identity = await this.authorizeWriteUnderLock(options, logical);
      // 会话删除与来源发布共用同一把 Store 短锁：已删除的会话不能再被当作来源写回，
      // 否则删除后旧历史/旧任务换一个主题就能「复活」依赖。
      this.assertSourcesNotDeleted(normalized.sources, logical, (await this.assertIdentityStateUnderLock()).identity);
      // 先不建父目录读取现状：精确重复是 no-op，不应该为一个不会发生的写入先制造目录。
      const existing = await this.readTopicForWrite(filePathOf(this.memoryDir, logical), logical);
      const existingRevision = existing?.revision;
      if (options.expectedRevision !== undefined && options.expectedRevision !== existingRevision) {
        throw new MemoryConflictError(
          logical,
          existingRevision === undefined
            ? "the topic was removed after it was read; refusing to recreate it"
            : "the topic changed after it was read",
        );
      }
      if (existing !== undefined && sameTopicContent(existing.parsed, normalized)) {
        // 精确重复：不写文件、不刷新 updated、不推进代数。索引本身缺失/脏时仍独立修复。
        const indexOutcome = await this.indexNeedsRepair()
          ? await this.rebuildIndexAfterWrite()
          : { indexUpdated: false };
        const result: MemorySaveResult = {
          filename: logical,
          created: false,
          updated: false,
          unchanged: true,
          indexUpdated: indexOutcome.indexUpdated,
          revision: existing.revision,
        };
        if (indexOutcome.warning !== undefined) result.warning = indexOutcome.warning;
        return result;
      }
      // 覆盖已有主题必须先真实读过它（拿到 expectedRevision）。模型可触达的写入（main 与 extractor）
      // 都带 `requireReadBeforeWrite`：主 Agent 也不能盲覆盖别人刚写的正文。宿主内部生命周期调用
      // 不带这个标记，仍按条件守卫处理。完全一致的重复已在上方作为 no-op 放行。
      if (existingRevision !== undefined && options.expectedRevision === undefined &&
        (options.mode === "extractor" || options.requireReadBeforeWrite === true)) {
        throw new MemoryConflictError(logical, "read the existing topic before overwriting it");
      }
      const file = await this.topicPathForWrite(logical, true);
      // 用户/主 Agent 写入在同一短锁内推进代数，并固定本次库身份/epoch 后提交。
      if (options.mode !== "extractor") await this.bumpGenerationUnderLock();
      await writeFileAtomic(file, serialized, 0o600);
      if (options.mode !== "extractor") {
        await this.assertIdentityStillCurrentUnderLock(identity, logical);
      }
      const indexOutcome = await this.rebuildIndexAfterWrite();
      const result: MemorySaveResult = {
        filename: logical,
        created: existingRevision === undefined,
        updated: existingRevision !== undefined,
        unchanged: false,
        indexUpdated: indexOutcome.indexUpdated,
        revision: revisionFor(serialized),
      };
      if (indexOutcome.warning !== undefined) result.warning = indexOutcome.warning;
      return result;
    });
  }

  /**
   * 允许路径尚不存在时的有界读取；不存在返回 undefined，符号链接/非普通文件按主题规则拒绝。
   * 只用于保存前的精确重复比较。
   */
  private async readTopicForWrite(
    file: string,
    logical: string,
  ): Promise<{ revision: string; parsed: ParsedTopic } | undefined> {
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new MemoryValidationError(`memory topic must not be a symbolic link: ${logical}`);
    }
    if (!info.isFile()) {
      throw new MemoryValidationError(`memory topic is not a regular file: ${logical}`);
    }
    const bounded = await readBoundedFile(file, MAX_TOPIC_READ_BYTES);
    return {
      revision: revisionFor(bounded.buffer),
      parsed: parseTopicText(decodeCompleteUtf8(bounded.buffer)),
    };
  }

  /** 索引是否需要独立修复：`.dirty` 存在或索引文件缺失。只做廉价判断，不做完整一致扫描。 */
  private async indexNeedsRepair(): Promise<boolean> {
    if (await pathExists(this.dirtyFile)) return true;
    try {
      const info = await lstat(this.indexFile);
      return info.isSymbolicLink() || !info.isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }

  /** 删除主题：带 revision 时拒绝删除已被外部改过的文件；缺失时 `deleted:false`，仍重建索引。 */
  async forget(
    filename: string,
    options: MemoryWriteOptions = {},
  ): Promise<MemoryForgetResult> {
    validateWriteOptions(options);
    const logical = assertLogicalFilename(filename);
    await this.ensureDirectories();
    return this.withLock(async () => {
      await this.authorizeWriteUnderLock(options, logical);
      const file = await this.topicPathForWrite(logical, false);
      const existingRevision = await this.revisionIfExists(file, logical);
      // 与 save() 同一张冲突矩阵：读过（带 expected）的目标后来被删了，不能报 deleted:false 假装无事。
      if (options.expectedRevision !== undefined && existingRevision === undefined) {
        throw new MemoryConflictError(
          logical,
          "the topic was removed after it was read; refusing to report it as forgotten",
        );
      }
      if (
        options.expectedRevision !== undefined &&
        existingRevision !== undefined &&
        existingRevision !== options.expectedRevision
      ) {
        throw new MemoryConflictError(logical, "the topic changed after it was read");
      }
      // 删除已有主题同样必须先读过它（拿到 expectedRevision）。模型可触达的写入（main 与 extractor）
      // 都带 `requireReadBeforeWrite`：主 Agent 也不能凭文件名删掉别人刚改过的内容。
      // 删除一个本就不存在的主题仍然允许（deleted:false）。
      if (existingRevision !== undefined && options.expectedRevision === undefined &&
        (options.mode === "extractor" || options.requireReadBeforeWrite === true)) {
        throw new MemoryConflictError(logical, "read the existing topic before deleting it");
      }
      // 主 Agent/用户删除也推进代数；即使主题本来就不存在，这也是「用户明确表达过忘记」。
      if (options.mode !== "extractor") await this.bumpGenerationUnderLock();
      let deleted = false;
      if (existingRevision !== undefined) {
        // 先落 .dirty 再删主题：如果进程在 unlink 之后、索引重建之前崩溃，下次 initialize 必须知道
        // 索引可能指向一个已经不存在的文件。标记写不进去就不删 —— 否则会留下无法自愈的陈旧索引。
        try {
          await writeFileAtomic(this.dirtyFile, "index rebuild pending after forget\n", 0o600);
        } catch (error) {
          throw new MemoryValidationError(
            `cannot mark memory index dirty before forgetting ${logical}: ${describeError(error)}`,
          );
        }
        await unlink(file);
        deleted = true;
      }
      const indexOutcome = await this.rebuildIndexAfterWrite();
      const result: MemoryForgetResult = {
        filename: logical,
        deleted,
        indexUpdated: indexOutcome.indexUpdated,
      };
      if (indexOutcome.warning !== undefined) result.warning = indexOutcome.warning;
      return result;
    });
  }

  /**
   * 短锁执行器：获取锁 → 执行 → 释放（只有 token 匹配才 unlink）。公开是为了让后续 session 能把
   * 「一次写 + 索引」包成一个临界区，也让测试能直接覆盖锁行为。
   */
  async withLock<T>(operation: () => Promise<T>, timeoutMs = this.lockTimeoutMs): Promise<T> {
    const token = randomUUID();
    await this.acquireLock(token, timeoutMs);
    try {
      return await operation();
    } finally {
      await this.releaseLock(token);
    }
  }

  /** 建 memoryDir/topics，并确认它们不是符号链接；POSIX 上收紧到 0700。 */
  private async ensureDirectories(): Promise<void> {
    await ensureDirectory(this.memoryDir, "memory directory");
    await ensureDirectory(this.topicsDir, "memory topics directory");
  }

  /** 读代数文件；缺失或非法都按 0。读放大上限只有几十字节，不会把异常文件整份读进内存。 */
  private async readGeneration(): Promise<number> {
    try {
      const bounded = await readBoundedFile(this.generationFile, MAX_GENERATION_READ_BYTES);
      return parseGeneration(decodeCompleteUtf8(bounded.buffer));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  /** `readGeneration()` 的同步版本；同样把缺失/非法当作 0。 */
  private readGenerationSync(): number {
    try {
      const bounded = readBoundedFileSync(this.generationFile, MAX_GENERATION_READ_BYTES);
      return parseGeneration(decodeCompleteUtf8(bounded.buffer));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  /**
   * 主 Agent/用户写入的代数 bump：读当前值 + 写回 `current + 1`，整个读改写都在短锁内。
   * 写入失败会让这次主写入也失败；如果 bump 成功而后续主题写失败，代数保持前进（安全失效）。
   */
  private async bumpGenerationUnderLock(): Promise<number> {
    const current = await this.readGeneration();
    const next = current + 1;
    await writeFileAtomic(this.generationFile, `${next}\n`, 0o600);
    return next;
  }

  /**
   * Extractor 写入前的代数校验，必须在持有短锁且执行任何文件/目录变更之前完成。
   * 旧 Journal 的 expectedGeneration 与当前值不一致时，这里抛 `MemoryGenerationError`，
   * 不创建父目录、不写主题、不重建索引。
   */
  private async assertGenerationUnderLock(expected: number | undefined, logical: string): Promise<void> {
    if (expected === undefined) {
      throw new MemoryValidationError(
        `extractor writes require expectedGeneration (topic: ${logical}); capture it with store.generation()`,
      );
    }
    const current = await this.readGeneration();
    if (current !== expected) {
      throw new MemoryGenerationError(expected, current, `refusing to write ${logical}`);
    }
  }

  /** 读取身份/删除状态：损坏、超上限、版本不可识别都不是「可以安全归零」。 */
  private async readIdentityState(): Promise<MemoryIdentityState> {
    try {
      const bounded = await readBoundedFile(this.identityFile, MAX_IDENTITY_READ_BYTES);
      if (bounded.truncated || bounded.size > MAX_IDENTITY_READ_BYTES) {
        return { identity: undefined, valid: false, diagnostic: "memory retention state is truncated" };
      }
      return parseIdentityState(decodeCompleteUtf8(bounded.buffer));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { identity: undefined, valid: true };
      }
      throw error;
    }
  }

  /** `readIdentityState()` 的同步版本，供注入热路径使用。 */
  private readIdentityStateSync(): MemoryIdentityState {
    try {
      const bounded = readBoundedFileSync(this.identityFile, MAX_IDENTITY_READ_BYTES);
      if (bounded.truncated || bounded.size > MAX_IDENTITY_READ_BYTES) {
        return { identity: undefined, valid: false, diagnostic: "memory retention state is truncated" };
      }
      return parseIdentityState(decodeCompleteUtf8(bounded.buffer));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { identity: undefined, valid: true };
      }
      throw error;
    }
  }

  /** 在锁内确认状态可用；旧库没有身份文件时保持原样，下一次正式 forget 才升级。 */
  private async assertIdentityStateUnderLock(): Promise<MemoryIdentityState> {
    const state = await this.readIdentityState();
    if (!state.valid) throw new MemoryRetentionError(state.diagnostic ?? "memory retention state is invalid");
    return state;
  }

  /** 为没有身份文件的旧库生成一次新身份；不重写任何用户主题。 */
  private async initializeIdentityUnderLock(): Promise<MemoryIdentity> {
    const identity: MemoryIdentity = {
      version: 1,
      libraryId: randomUUID(),
      forgetEpoch: 0,
      forgets: [],
    };
    await writeFileAtomic(this.identityFile, JSON.stringify(identity), 0o600);
    return identity;
  }

  /**
   * 显式会话删除的 Store 侧准入：在同一把短锁里检查依赖并登记删除意图。
   *
   * 顺序是固定的：先看当前主题是否引用该会话（引用就拒绝，不登记），再写 pending 记录。
   * 调用方拿到 `operationId` 后才能在锁外做慢速物理删除，再用 `completeSessionDeletion` 收尾。
   * 这里绝不等待会话锁或模型 —— 锁内只做有界扫描和一次原子写，避免与写入者形成反序嵌套。
   *
   * 返回 `{allowed:false}` 时 `reason` 一定非空：调用方必须把它原样报告给用户，不能静默跳过。
   */
  async beginSessionDeletion(
    sessionId: string,
  ): Promise<{ allowed: true; operationId: string } | { allowed: false; reason: string }> {
    if (typeof sessionId !== "string" || !SESSION_ID_IN_MEMORY.test(sessionId)) {
      throw new MemoryValidationError("session id is not valid for deletion");
    }
    await this.ensureDirectories();
    return this.withLock(async () => {
      const state = await this.assertIdentityStateUnderLock();
      let identity = state.identity;
      if (identity === undefined) identity = await this.initializeIdentityUnderLock();
      const existing = identity.deletedSessions?.find((entry) => entry.sessionId === sessionId);
      if (existing?.status === "complete") {
        // 已删除的会话再删一次是幂等 no-op；不重复登记，也不谎称文件刚刚被删。
        return { allowed: true as const, operationId: existing.operationId };
      }
      const dependency = await this.sessionDependencyUnderLock(sessionId);
      if (dependency !== undefined) {
        return { allowed: false as const, reason: dependency };
      }
      const operationId = existing?.operationId ?? randomUUID();
      const entry: SessionDeletionEntry = {
        kind: "session-delete",
        sessionId,
        operationId,
        status: "pending",
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      const kept = (identity.deletedSessions ?? []).filter((item) => item.sessionId !== sessionId);
      if (existing === undefined && kept.length >= MAX_SESSION_DELETIONS) {
        return {
          allowed: false as const,
          reason: `session deletion records are full (${MAX_SESSION_DELETIONS}); delete or compact old records first`,
        };
      }
      const next: MemoryIdentity = {
        version: 1,
        libraryId: identity.libraryId,
        // 首次登记即使物理文件尚在，也撤销所有已捕获旧来源的后台写入许可。
        forgetEpoch: identity.forgetEpoch + (existing === undefined ? 1 : 0),
        forgets: identity.forgets,
        deletedSessions: [...kept, entry],
      };
      await writeFileAtomic(this.identityFile, JSON.stringify(next), 0o600);
      return { allowed: true as const, operationId };
    });
  }

  /**
   * 收尾一次会话删除：只有当前记录仍是同一 operationId 时才标记 complete。
   *
   * 失败只写 `error` 并保持 pending：下次启动看到 pending 会按实际文件状态继续，
   * 不会因为「登记过」就假设物理删除已完成。
   */
  async completeSessionDeletion(
    sessionId: string,
    operationId: string,
    outcome: { ok: boolean; error?: string },
  ): Promise<void> {
    if (typeof sessionId !== "string" || !SESSION_ID_IN_MEMORY.test(sessionId)) {
      throw new MemoryValidationError("session id is not valid for deletion");
    }
    await this.ensureDirectories();
    await this.withLock(async () => {
      const state = await this.assertIdentityStateUnderLock();
      const identity = state.identity;
      if (identity === undefined) throw new MemoryRetentionError("memory identity disappeared during session deletion");
      const existing = identity.deletedSessions?.find((entry) => entry.sessionId === sessionId);
      if (existing === undefined || existing.operationId !== operationId) {
        throw new MemoryConflictError(`session ${sessionId}`, "deletion operation is no longer current");
      }
      const updated: SessionDeletionEntry = {
        kind: "session-delete",
        sessionId,
        operationId,
        status: outcome.ok ? "complete" : "pending",
        createdAt: existing.createdAt,
        ...(outcome.ok || outcome.error === undefined ? {} : { error: outcome.error.slice(0, 200) }),
      };
      const next: MemoryIdentity = {
        version: 1,
        libraryId: identity.libraryId,
        forgetEpoch: identity.forgetEpoch,
        forgets: identity.forgets,
        deletedSessions: [
          ...(identity.deletedSessions ?? []).filter((item) => item.sessionId !== sessionId),
          updated,
        ],
      };
      await writeFileAtomic(this.identityFile, JSON.stringify(next), 0o600);
    });
  }

  /** 当前身份里的会话删除保护；供 GC / 写入许可判断使用（只读，不建锁）。 */
  async sessionDeletions(): Promise<SessionDeletionEntry[]> {
    const state = await this.readIdentityState();
    if (!state.valid) {
      throw new MemoryRetentionError(state.diagnostic ?? "memory retention state is not trustworthy");
    }
    return structuredClone(state.identity?.deletedSessions ?? []);
  }

  /** 同步版：供同步写入/注入路径快速判断某会话是否已被删除。 */
  sessionDeletionSync(sessionId: string): SessionDeletionEntry | undefined {
    const state = this.readIdentityStateSync();
    if (!state.valid) throw new MemoryRetentionError(state.diagnostic ?? "memory retention state is invalid");
    const entry = state.identity?.deletedSessions?.find((item) => item.sessionId === sessionId);
    return entry === undefined ? undefined : { ...entry };
  }

  /**
   * 在 Store 锁内检查「是否有主题依赖该会话」；返回拒绝原因，或 undefined 表示无依赖。
   *
   * 依赖判断刻意保守：任何主题声明了该来源、或来源字段不可解析，都算依赖并拒绝删除。
   * 宁可让用户先处理主题，也不静默让一条记忆失去原文核实能力。
   */
  private async sessionDependencyUnderLock(sessionId: string): Promise<string | undefined> {
    const scan = await this.scanTopics();
    if (!scan.complete) {
      return "memory topic scan is incomplete; cannot prove no memory depends on this session";
    }
    for (const header of scan.headers) {
      if (header.sourceSessionsInvalid === true) {
        return `memory topic ${header.filename} has unreadable source metadata; refusing to delete a session`;
      }
      if (header.sourceSessions?.includes(sessionId)) {
        return `memory topic ${header.filename} depends on this session; remove or update the topic first`;
      }
    }
    return undefined;
  }

  /** 保存时拒绝把已删除会话写成来源；同一条锁内完成，避免删除与来源发布互相穿越。 */
  private assertSourcesNotDeleted(
    sources: readonly string[] | undefined,
    logical: string,
    identity: MemoryIdentity | undefined,
  ): void {
    if (sources === undefined || sources.length === 0 || identity === undefined) return;
    for (const source of sources) {
      if (identity.deletedSessions?.some((entry) => entry.sessionId === source)) {
        throw new MemoryRetentionError(
          `memory topic ${logical} references session ${source}, which was explicitly deleted; ` +
            "refusing to recreate a dependency on deleted history",
        );
      }
    }
  }

  /**
   * 所有真实 actor 的统一写入授权：固定当前库身份/epoch、校验代数与禁止项。
   * 后台 actor 必须提供捕获时的身份与 epoch；主 actor 在同一锁内即时捕获。
   */
  private async authorizeWriteUnderLock(
    options: MemoryWriteOptions,
    logical: string,
  ): Promise<MemoryAuthorization> {
    const state = await this.assertIdentityStateUnderLock();
    let identity = state.identity;
    if (identity === undefined) identity = await this.initializeIdentityUnderLock();
    const authorization = { libraryId: identity.libraryId, forgetEpoch: identity.forgetEpoch };
    if (options.mode === "extractor") {
      await this.assertGenerationUnderLock(options.expectedGeneration, logical);
      this.assertAuthorization(authorization, options, logical);
    }
    this.assertNotForgotten(logical, identity);
    return authorization;
  }

  /** 后台任务提交时使用的显式身份校验；缺少身份/epoch 时拒绝，不用当前值偷偷刷新。 */
  private assertAuthorization(
    current: MemoryAuthorization,
    options: MemoryWriteOptions,
    logical: string,
  ): void {
    if (options.libraryId !== undefined && options.libraryId !== current.libraryId) {
      throw new MemoryRetentionError(`memory library identity changed before writing ${logical}`);
    }
    if (options.forgetEpoch !== undefined && options.forgetEpoch !== current.forgetEpoch) {
      throw new MemoryRetentionError(`memory forget epoch changed before writing ${logical}`);
    }
  }

  /** 锁内复核：写入过程中 forget 推进了 epoch 就不能把旧快照提交。 */
  private async assertIdentityStillCurrentUnderLock(
    authorization: MemoryAuthorization,
    logical: string,
  ): Promise<void> {
    const state = await this.assertIdentityStateUnderLock();
    if (state.identity === undefined) {
      throw new MemoryRetentionError(`memory library identity disappeared before writing ${logical}`);
    }
    if (
      state.identity.libraryId !== authorization.libraryId ||
      state.identity.forgetEpoch !== authorization.forgetEpoch
    ) {
      throw new MemoryRetentionError(`memory retention state changed before writing ${logical}`);
    }
    this.assertNotForgotten(logical, state.identity);
  }

  private assertNotForgotten(logical: string, identity: MemoryIdentity): void {
    if (identity.forgets.some((entry) => entry.filename === logical)) {
      throw new MemoryRetentionError(`memory topic is protected by a forget record: ${logical}`);
    }
  }

  private assertNotForgottenSync(logical: string): void {
    const state = this.readIdentityStateSync();
    if (!state.valid) throw new MemoryRetentionError(state.diagnostic ?? "memory retention state is invalid");
    if (state.identity === undefined) return;
    this.assertNotForgotten(logical, state.identity);
  }

  /**
   * 递归扫描 topics/：只看普通 `.md`，跳过符号链接/非普通文件，候选最多 200、目录项最多 2000。
   * 使用 `opendir`，不先把整个目录读进内存；每个候选只读前 4KB 解析 frontmatter。
   */
  private async scanTopics(): Promise<TopicScan> {
    const headers: MemoryHeader[] = [];
    let newestMtime: number | undefined;
    let entriesSeen = 0;
    let complete = true;
    let skipped = 0;
    try {
      const topicsInfo = await lstat(this.topicsDir);
      if (topicsInfo.isSymbolicLink() || !topicsInfo.isDirectory()) {
        this.addDiagnostic(`memory topics directory is not a real directory: ${this.topicsDir}`);
        return { headers, complete: false, skipped };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { headers, complete: true, skipped };
      }
      throw error;
    }
    const pending = [this.topicsDir];

    while (pending.length > 0) {
      if (headers.length >= MAX_TOPIC_CANDIDATES) {
        complete = false;
        break;
      }
      const dir = pending.pop() as string;
      let handle: Dir;
      try {
        handle = await opendir(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        this.addDiagnostic(`cannot scan ${this.logicalPathForDiagnostic(dir)}: ${describeError(error)}`);
        complete = false;
        continue;
      }
      for await (const entry of handle) {
        entriesSeen += 1;
        if (entriesSeen > MAX_DIRECTORY_ENTRIES) {
          this.addDiagnostic(`scan stopped after ${MAX_DIRECTORY_ENTRIES} directory entries`);
          complete = false;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        if (entry.name.toLowerCase() === MEMORY_INDEX_FILE.toLowerCase()) continue;
        if (headers.length >= MAX_TOPIC_CANDIDATES) {
          complete = false;
          break;
        }
        const logical = this.logicalNameForPath(full);
        if (logical === undefined) continue;
        const header = await this.readHeader(full, logical);
        if (header === undefined) {
          // 看到了 .md 但读不出/解析失败：Outbox 不能假设“没看到就等于没变”。
          skipped += 1;
          continue;
        }
        headers.push(header);
        if (newestMtime === undefined || header.mtimeMs > newestMtime) newestMtime = header.mtimeMs;
      }
      if (entriesSeen > MAX_DIRECTORY_ENTRIES) break;
    }

    return { headers, newestMtime, complete, skipped };
  }

  /** 读一个候选的前 4KB，解析 frontmatter；损坏/不可读返回 undefined 并留诊断。 */
  private async readHeader(file: string, logical: string): Promise<MemoryHeader | undefined> {
    try {
      const info = await lstat(file);
      if (info.isSymbolicLink() || !info.isFile()) return undefined;
      const bounded = await readBoundedFile(file, MAX_TOPIC_READ_BYTES);
      const parsed = parseTopicText(decodeCompleteUtf8(bounded.buffer));
      if (parsed.started && !parsed.valid) {
        this.addDiagnostic(`${logical}: frontmatter is not closed within ${MAX_FRONTMATTER_LINES} lines`);
        return undefined;
      }
      const fallback = path.basename(file, path.extname(file));
      const name = parsed.name?.trim() || fallback;
      if (name === "") {
        this.addDiagnostic(`${logical}: topic has no usable name`);
        return undefined;
      }
      return headerFromParsed(
        logical,
        { ...parsed, name },
        info.mtimeMs,
        info.size,
        revisionFor(bounded.buffer),
      );
    } catch (error) {
      this.addDiagnostic(`cannot read ${logical}: ${describeError(error)}`);
      return undefined;
    }
  }

  /**
   * 索引缺失、是符号链接/非普通文件、落后于最新主题、引用了已经不存在的主题、或 `.dirty` 存在时需要重建。
   *
   * 最后一类不能只看 mtime：删掉最新主题后索引文件没变、仍然比保留下来的最新主题新，
   * 但里面那条链接已经指向不存在的文件。主题才是事实来源，必须把索引链接和本次扫描结果对一遍。
   */
  private async needsRebuild(scan: TopicScan): Promise<boolean> {
    if (!scan.complete) return true;
    if (await pathExists(this.dirtyFile)) return true;
    let info;
    try {
      info = await lstat(this.indexFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) return true;
    if (await this.indexMismatchesTopics(scan.headers)) return true;
    return scan.newestMtime !== undefined && info.mtimeMs < scan.newestMtime;
  }

  /**
   * 索引链接与本次扫描结果是否对不上（双向）。
   *
   * - 索引里有、扫描里没有：主题被外部删除，索引陈旧（一个方向都不能漏）。
   * - 扫描里有、索引里没有：索引为空/只写了一部分。索引 mtime 可能比主题新，不能靠 mtime 兜底。
   * - 索引已截断：尾部主题本来就不在索引里，只检查「索引指向不存在的主题」，否则每次启动都会
   *   把一份合法的截断索引重建成同样截断的索引，白白写盘。
   */
  private async indexMismatchesTopics(headers: readonly MemoryHeader[]): Promise<boolean> {
    const scanned = new Set(headers.map((header) => header.filename));
    let index: MemoryIndex;
    try {
      index = indexFromBounded(await readBoundedFile(this.indexFile, MAX_INDEX_BYTES));
    } catch {
      // 索引读不出来时按「需要重建」处理；真正的写失败会由 writeIndex 明确报错。
      return true;
    }
    const links = new Set<string>();
    for (const match of index.text.matchAll(/\]\((topics\/[^)\s]+)\)/g)) links.add(match[1]);
    for (const link of links) {
      if (!scanned.has(link)) return true;
    }
    if (index.truncated) return false;
    if (links.size !== scanned.size) return true;
    for (const filename of scanned) {
      if (!links.has(filename)) return true;
    }
    return false;
  }

  /** 原子写索引并删除 `.dirty`；索引本身写失败向上抛，`.dirty` 删不掉只记诊断。 */
  private async writeIndex(headers: MemoryHeader[]): Promise<MemoryIndex> {
    const generated = generateIndex(headers);
    await writeFileAtomic(this.indexFile, generated.text, 0o600);
    try {
      await removeFile(this.dirtyFile);
    } catch (error) {
      // 索引已经写成功；残留标记只会让下次 initialize 再重建，不该把这次结果报成失败。
      this.addDiagnostic(`cannot remove .dirty: ${describeError(error)}`);
    }
    return generated;
  }

  /** save/forget 后的索引重建：失败时主题保留、写 `.dirty`、返回 warning，不把成功改写成失败。 */
  private async rebuildIndexAfterWrite(): Promise<{ indexUpdated: boolean; warning?: string }> {
    try {
      const scan = await this.scanTopics();
      const generated = await this.writeIndex(scan.headers);
      const warnings: string[] = [];
      if (!scan.complete) {
        // 扫描被候选/目录项上限截断时，索引只覆盖一部分主题。保存本身成功，但必须如实告诉调用方
        // 「这份索引不是全量」，否则模型会以为没看到的记忆真的不存在。
        warnings.push("index built from a partial scan; some topics may be omitted");
      }
      if (generated.truncated) {
        warnings.push(
          `memory index is truncated (${generated.lines} lines, ${generated.bytes} bytes); ` +
            "tail entries are not visible in MEMORY.md",
        );
      } else if (
        generated.bytes >= MAX_INDEX_BYTES * INDEX_WARN_RATIO ||
        generated.lines >= MAX_INDEX_LINES * INDEX_WARN_RATIO
      ) {
        warnings.push(
          `memory index is nearly full (${generated.lines}/${MAX_INDEX_LINES} lines, ` +
            `${generated.bytes}/${MAX_INDEX_BYTES} bytes); consider tidying topics`,
        );
      }
      return {
        indexUpdated: true,
        ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
      };
    } catch (error) {
      await this.markDirty(error);
      return {
        indexUpdated: false,
        warning:
          "memory topic was saved, but MEMORY.md rebuild failed: " +
          `${describeError(error)}; the index will be rebuilt on the next initialize`,
      };
    }
  }

  /** 写 `.dirty`；连标记都写不进去时只记诊断，不让「索引失败」再变成第二个异常。 */
  private async markDirty(error: unknown): Promise<void> {
    try {
      await writeFileAtomic(this.dirtyFile, `index rebuild failed: ${describeError(error)}\n`, 0o600);
    } catch (markError) {
      this.addDiagnostic(`cannot write .dirty: ${describeError(markError)}`);
    }
  }

  /** 解析逻辑文件名为磁盘路径，并确认父目录 realpath 仍在 topics 内（读路径）。 */
  private async resolveTopicPath(logical: string): Promise<string> {
    const file = path.join(this.memoryDir, ...logical.split("/"));
    const topicsReal = await this.realpathOrThrow(this.topicsDir, logical);
    let parentReal: string;
    try {
      parentReal = await realpath(path.dirname(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MemoryValidationError(`memory topic not found: ${logical}`);
      }
      throw error;
    }
    if (!isInsideOrEqual(parentReal, topicsReal)) {
      throw new MemoryValidationError(`memory topic escapes the topics directory: ${logical}`);
    }
    return file;
  }

  /**
   * 写路径的磁盘位置：父目录可以尚不存在（显式嵌套文件名），但真实父目录（或最近的已存在祖先）必须在
   * topics 内；需要时创建父目录。`createParents=false` 用于 forget，不因为一次删除凭空建目录。
   */
  private async topicPathForWrite(logical: string, createParents: boolean): Promise<string> {
    const file = path.join(this.memoryDir, ...logical.split("/"));
    const topicsReal = await this.realpathOrThrow(this.topicsDir, logical);
    const parent = path.dirname(file);
    const parentReal = await realpathAllowMissing(parent);
    if (!isInsideOrEqual(parentReal, topicsReal)) {
      throw new MemoryValidationError(`memory topic escapes the topics directory: ${logical}`);
    }
    if (createParents) await ensureDirectory(parent, "memory topic directory");
    return file;
  }

  /** `resolveTopicPath()` 的同步版本；检查顺序与错误文案保持一致。 */
  private resolveTopicPathSync(logical: string): string {
    const file = path.join(this.memoryDir, ...logical.split("/"));
    const topicsReal = this.realpathOrThrowSync(this.topicsDir, logical);
    let parentReal: string;
    try {
      parentReal = realpathSync(path.dirname(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MemoryValidationError(`memory topic not found: ${logical}`);
      }
      throw error;
    }
    if (!isInsideOrEqual(parentReal, topicsReal)) {
      throw new MemoryValidationError(`memory topic escapes the topics directory: ${logical}`);
    }
    return file;
  }

  /** 读现有主题的 revision；不存在返回 undefined；符号链接/非普通文件直接拒绝。 */
  private async revisionIfExists(file: string, logical: string): Promise<string | undefined> {
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new MemoryValidationError(`memory topic must not be a symbolic link: ${logical}`);
    }
    if (!info.isFile()) {
      throw new MemoryValidationError(`memory topic is not a regular file: ${logical}`);
    }
    // 已知边界：和 read() 一样只覆盖前 4KB；超过上限的文件尾部变化不会被这个快照发现。
    const bounded = await readBoundedFile(file, MAX_TOPIC_READ_BYTES);
    return revisionFor(bounded.buffer);
  }

  /** topics 目录的 realpath；不存在/不是真实目录/是符号链接都给出明确错误，不跟随链接。 */
  private async realpathOrThrow(target: string, logical: string): Promise<string> {
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MemoryValidationError(`memory topics directory does not exist for ${logical}`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new MemoryValidationError("memory topics directory must not be a symbolic link");
    }
    if (!info.isDirectory()) {
      throw new MemoryValidationError(`memory topics path is not a directory: ${logical}`);
    }
    return realpath(target);
  }

  /** `realpathOrThrow()` 的同步版本；注入路径不能 await，但检查不能少。 */
  private realpathOrThrowSync(target: string, logical: string): string {
    let info;
    try {
      info = lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MemoryValidationError(`memory topics directory does not exist for ${logical}`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new MemoryValidationError("memory topics directory must not be a symbolic link");
    }
    if (!info.isDirectory()) {
      throw new MemoryValidationError(`memory topics path is not a directory: ${logical}`);
    }
    return realpathSync(target);
  }

  /** 逻辑文件名（`topics/...md`），用于诊断与扫描；非法路径直接跳过。 */
  private logicalNameForPath(full: string): string | undefined {
    const relative = path.relative(this.memoryDir, full);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined;
    }
    const logical = relative.split(path.sep).join("/");
    try {
      return assertLogicalFilename(logical);
    } catch (error) {
      this.addDiagnostic(`${logical}: ${describeError(error)}`);
      return undefined;
    }
  }

  /** 诊断里使用的相对路径；绝对路径只保留可读的末两段，避免刷屏。 */
  private logicalPathForDiagnostic(target: string): string {
    const relative = path.relative(this.memoryDir, target);
    return relative === "" ? "." : relative.split(path.sep).join("/");
  }

  /**
   * 递归清理记忆目录里的 `.tmp-*` 普通文件（含 `topics/` 下嵌套主题目录）。
   *
   * initialize 此时持有短锁，而所有原子写在持锁期间才会创建临时文件，所以这里看到的临时文件只可能是
   * 崩溃/失败留下的；不必靠 mtime 猜「是否还在写」。递归是必须的：显式嵌套文件名会在子目录里做原子写，
   * 只扫顶层会把它们的半写文件永久留下。扫描与主题扫描共用目录项上限，不跟随符号链接。
   */
  private async cleanupTempFiles(): Promise<void> {
    const pending = [this.memoryDir];
    let entriesSeen = 0;
    while (pending.length > 0) {
      const dir = pending.pop() as string;
      let handle: Dir;
      try {
        handle = await opendir(dir);
      } catch {
        continue;
      }
      for await (const entry of handle) {
        entriesSeen += 1;
        if (entriesSeen > MAX_DIRECTORY_ENTRIES) {
          this.addDiagnostic(`temp cleanup stopped after ${MAX_DIRECTORY_ENTRIES} directory entries`);
          return;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.startsWith(".tmp-")) continue;
        try {
          const info = await lstat(full);
          if (!info.isFile() || info.isSymbolicLink()) continue;
          await unlink(full);
        } catch (error) {
          this.addDiagnostic(`cannot clean ${this.logicalPathForDiagnostic(full)}: ${describeError(error)}`);
        }
      }
    }
  }

  /** 获取锁：`wx` 创建 0600 文件，写入并读回 token；过期锁只在本机 PID 已死时回收。 */
  private async acquireLock(token: string, timeoutMs = this.lockTimeoutMs): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let diagnosedUnreadable = false;
    for (;;) {
      let fd: number | undefined;
      try {
        fd = openSync(this.lockFile, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }

      if (fd !== undefined) {
        try {
          if (process.platform !== "win32") fchmodSync(fd, 0o600);
          writeFileSync(
            fd,
            JSON.stringify({
              token,
              pid: process.pid,
              hostname: hostname(),
              startedAt: new Date().toISOString(),
            }),
          );
          fsyncSync(fd);
        } catch (error) {
          closeSync(fd);
          try {
            unlinkSync(this.lockFile);
          } catch {
            // 自己的锁删不掉时保留现场；下面的 read-back 会报告，不在这里吞掉原异常。
          }
          throw error;
        }
        closeSync(fd);
        const held = this.readLockHolder();
        if (held === undefined) {
          // 自己刚创建并写完的锁读不回来：继续持锁会让后续所有写入永远 busy。
          // 只在「读不到」时清理；读到了一个不同的 token 说明锁已被别人替换，不能删。
          await this.removeLockFile("lock could not be verified after acquiring");
          throw new MemoryBusyError(
            `memory lock could not be verified after acquiring: ${this.lockFile}`,
          );
        }
        if (held.token !== token) {
          throw new MemoryBusyError(`memory lock was replaced while acquiring: ${this.lockFile}`);
        }
        return;
      }

      const holder = this.readLockHolder();
      if (holder === undefined && !diagnosedUnreadable && await pathExists(this.lockFile)) {
        diagnosedUnreadable = true;
        this.addDiagnostic(
          `memory lock is unreadable or malformed; remove it manually if no writer is running: ` +
            this.lockFile,
        );
      }
      if (holder !== undefined && this.isStaleLock(holder) && this.reclaimStaleLock(holder)) {
        continue;
      }
      if (Date.now() >= deadline) {
        const detail = holder === undefined
          ? ""
          : ` (held by pid ${String(holder.pid)} on ${String(holder.hostname)})`;
        throw new MemoryBusyError(`memory is busy${detail}: ${this.lockFile}`);
      }
      await delay(LOCK_RETRY_MS);
    }
  }

  /**
   * 释放锁：只有 token 匹配才删；读不到/不匹配都保留，避免误删别人的锁。
   *
   * 读锁文件本身可能短暂失败（Windows 上另一个句柄/杀毒软件）。只读一次就放弃会让本进程
   * 自己创建的锁永久留下；所以「读 + 删」一起做有界重试。重试仍读不到时才做 best-effort
   * 删除：这个锁是本进程刚创建的，同 PID 还活着，合法的陈旧锁回收不可能把它拿走；
   * 删除后记一条诊断，把「靠兜底才清掉」的事实留给宿主。
   *
   * 删除本身也可能短暂失败，由 `removeLockFile()` 再做有界重试；释放发生在 finally 里，
   * 不能用一个清理失败覆盖真正的操作结果。
   */
  private async releaseLock(token: string): Promise<void> {
    for (let attempt = 0; attempt < LOCK_UNLINK_ATTEMPTS; attempt++) {
      const holder = this.readLockHolder();
      if (holder !== undefined) {
        if (holder.token !== token) return;
        await this.removeLockFile("release memory lock");
        return;
      }
      if (attempt < LOCK_UNLINK_ATTEMPTS - 1) {
        await delay(LOCK_RETRY_MS);
        continue;
      }
      const removed = await this.removeLockFile("release unreadable memory lock");
      this.addDiagnostic(
        removed
          ? "memory lock could not be read while releasing; removed it best-effort"
          : "memory lock could not be read or removed while releasing; remove it manually if no writer is running",
      );
      return;
    }
  }

  /** 有界删除锁文件；ENOENT 视为成功，失败只记诊断。 */
  private async removeLockFile(scope: string): Promise<boolean> {
    for (let attempt = 0; attempt < LOCK_UNLINK_ATTEMPTS; attempt++) {
      try {
        await unlink(this.lockFile);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return true;
        if (attempt === LOCK_UNLINK_ATTEMPTS - 1) {
          this.addDiagnostic(`cannot ${scope}: ${describeError(error)}`);
          return false;
        }
        await delay(LOCK_RETRY_MS);
      }
    }
    return false;
  }

  /** 读锁文件并解析；不存在、坏 JSON、非对象都返回 undefined。 */
  private readLockHolder(): LockHolder | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(this.lockFile, "r");
      const buffer = Buffer.alloc(4_096);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      const parsed: unknown = JSON.parse(buffer.subarray(0, bytes).toString("utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      return parsed as LockHolder;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // 关闭失败不影响锁判断；下面释放/回收还会重新读。
        }
      }
    }
  }

  /** 只有「同主机 + PID 能证明 ESRCH」才回收；不同主机、无法判断、EPERM 都按忙碌处理。 */
  private isStaleLock(holder: LockHolder): boolean {
    if (typeof holder.hostname !== "string" || holder.hostname !== hostname()) return false;
    const pid = holder.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  /**
   * 同一失效 token 的回收者必须先独占一个短声明；否则检查与 unlink 之间可能删掉新锁。
   * 声明只用于已死 owner 的回收，正常获取不增加 I/O。声明期间进程崩溃则保留现场、超时报忙，
   * 不递归抢占声明（那会重新引入同一竞态）。
   */
  private reclaimStaleLock(holder: LockHolder): boolean {
    if (typeof holder.token !== "string" || holder.token === "") return false;
    const claim = this.lockFile + ".reclaim-" + createHash("sha256").update(holder.token).digest("hex");
    let fd: number;
    try {
      fd = openSync(claim, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        this.addDiagnostic(`cannot claim stale memory lock: ${describeError(error)}`);
      }
      return false;
    }
    try {
      const current = this.readLockHolder();
      if (current?.token !== holder.token) return true;
      try {
        unlinkSync(this.lockFile);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        this.addDiagnostic(`cannot reclaim stale memory lock: ${describeError(error)}`);
        return false;
      }
    } finally {
      try { closeSync(fd); } catch { /* 保留真实操作结果。 */ }
      try { unlinkSync(claim); } catch (error) {
        this.addDiagnostic(`cannot release stale memory lock claim: ${describeError(error)}`);
      }
    }
  }

  private addDiagnostic(message: string): void {
    this.diagnosticList.push(message);
  }
}

/* ------------------------------- 校验与清洗 ------------------------------- */

/** 把 `MemorySaveInput` 收窄成可信字段；任何一条不满足都抛 `MemoryValidationError`。 */
function normalizeSaveInput(input: MemorySaveInput): {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
  filename?: string;
  sources?: string[];
} {
  if (input === null || typeof input !== "object") {
    throw new MemoryValidationError("memory save input must be an object");
  }
  const name = assertText(input.name, "name", MAX_NAME_CHARS);
  const description = assertText(input.description, "description", MAX_DESCRIPTION_CHARS);
  const type = assertMemoryType(input.type);
  const body = normalizeBody(input.body);
  const fields: Array<[string, string]> = [["name", name], ["description", description], ["body", body]];
  for (const [field, value] of fields) {
    assertNoHarnessTags(field, value);
    assertNoSecrets(field, value);
  }
  if (input.filename !== undefined && typeof input.filename !== "string") {
    throw new MemoryValidationError("filename must be a string when provided");
  }
  const sources = input.sources === undefined ? undefined : normalizeSources(input.sources);
  return { name, description, type, body, filename: input.filename, ...(sources === undefined ? {} : { sources }) };
}

/**
 * 来源会话：只接受合法会话 ID，去重后排序。
 *
 * 只收 ID 不收正文：来源引用是删除判断的依据，不是第二份聊天记录；数量上限防止
 * 主题文件被来源列表撑爆（它们也计入 4KB 文件上限）。
 */
function normalizeSources(value: unknown): string[] {
  if (!Array.isArray(value)) throw new MemoryValidationError("sources must be an array of session ids");
  if (value.length > MAX_SOURCE_SESSIONS) {
    throw new MemoryValidationError(`sources must list at most ${MAX_SOURCE_SESSIONS} sessions`);
  }
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !SESSION_ID_IN_MEMORY.test(item)) {
      throw new MemoryValidationError("sources must contain valid session ids");
    }
    unique.add(item);
  }
  return [...unique].sort();
}

/** 名称/描述：非空、无控制字符、字符数上限；返回 trim 后的值。 */
function assertText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== "string") throw new MemoryValidationError(`${field} must be a string`);
  if (CONTROL_CHARS.test(value)) {
    throw new MemoryValidationError(`${field} must not contain control characters`);
  }
  const trimmed = value.trim();
  if (trimmed === "") throw new MemoryValidationError(`${field} must not be empty`);
  const length = codePointLength(trimmed);
  if (length > maxChars) {
    throw new MemoryValidationError(`${field} must be at most ${maxChars} characters (got ${length})`);
  }
  return trimmed;
}

/** 四类白名单；未知类型不会静默存成 undefined。 */
function assertMemoryType(value: unknown): MemoryType {
  if (typeof value !== "string" || !(MEMORY_TYPES as readonly string[]).includes(value)) {
    throw new MemoryValidationError(
      `type must be one of ${MEMORY_TYPES.join(", ")} (got ${String(value)})`,
    );
  }
  return value as MemoryType;
}

/** 正文：保留换行/制表符，拒绝其它控制字符，统一 CRLF/CR 为 LF，再做 3,600 字节上限。 */
function normalizeBody(value: unknown): string {
  if (typeof value !== "string") throw new MemoryValidationError("body must be a string");
  const normalized = value.replace(/\r\n?/g, "\n");
  if (normalized === "") throw new MemoryValidationError("body must not be empty");
  const invalid = INVALID_BODY_CONTROL.exec(normalized);
  if (invalid !== null) {
    const code = invalid[0].codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000";
    throw new MemoryValidationError(`body must not contain control character U+${code}`);
  }
  const bytes = Buffer.byteLength(normalized, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw new MemoryValidationError(
      `body must be at most 3,600 UTF-8 bytes (got ${bytes}); split it into smaller topics`,
    );
  }
  return normalized;
}

/** 拒绝 harness 标签；直接写入路径不能把不可信指令藏进记忆。 */
function assertNoHarnessTags(field: string, value: string): void {
  const match = HARNESS_TAG.exec(value);
  if (match !== null) {
    throw new MemoryValidationError(
      `${field} contains harness tag ${match[0]}; refusing to store untrusted instructions`,
    );
  }
}

/** 拒绝高置信秘密；规则与 Outbox 共用 `redact.ts`，避免两处口径漂移。 */
function assertNoSecrets(field: string, value: string): void {
  if (containsSecret(value)) {
    throw new MemoryValidationError(
      `${field} looks like it contains a secret (API key, token, password or private key); ` +
        "refusing to store credentials",
    );
  }
}

/** 写入选项的运行时校验；类型层面已经限制，这里只挡 JS 调用与坏值。 */
function validateWriteOptions(options: MemoryWriteOptions): void {
  if (options === null || typeof options !== "object") {
    throw new MemoryValidationError("memory write options must be an object");
  }
  if (options.mode !== undefined && options.mode !== "main" && options.mode !== "extractor") {
    throw new MemoryValidationError(`mode must be "main" or "extractor" (got ${String(options.mode)})`);
  }
  if (
    options.expectedRevision !== undefined &&
    (typeof options.expectedRevision !== "string" || options.expectedRevision === "")
  ) {
    throw new MemoryValidationError("expectedRevision must be a non-empty string");
  }
  if (
    options.expectedGeneration !== undefined &&
    (!Number.isSafeInteger(options.expectedGeneration) || options.expectedGeneration < 0)
  ) {
    throw new MemoryValidationError("expectedGeneration must be a non-negative safe integer");
  }
  if (options.mode === "extractor" && options.expectedGeneration === undefined) {
    throw new MemoryValidationError(
      "extractor mode requires expectedGeneration; capture it with store.generation() before extraction",
    );
  }
}

/* ------------------------------- 文件名与 frontmatter ------------------------------- */

/**
 * 只读路径的严格校验：必须是 `topics/<segments>.md`，不允许绝对路径、`..`、反斜杠、NUL、控制字符。
 * 返回值保持原字符串，方便调用方直接用于布局；不做「顺手修正」，避免两条路径规则。
 */
function assertLogicalFilename(filename: string): string {
  if (typeof filename !== "string") throw new MemoryValidationError("filename must be a string");
  if (filename === "") throw new MemoryValidationError("filename must not be empty");
  if (filename.includes("\0")) throw new MemoryValidationError("filename must not contain NUL");
  if (CONTROL_CHARS.test(filename)) {
    throw new MemoryValidationError("filename must not contain control characters");
  }
  if (filename.includes("\\")) {
    throw new MemoryValidationError("filename must not contain backslashes");
  }
  if (path.posix.isAbsolute(filename) || /^[A-Za-z]:/.test(filename) || path.isAbsolute(filename)) {
    throw new MemoryValidationError("filename must be relative to the topics directory");
  }
  if (filename.length > 512) throw new MemoryValidationError("filename is too long");
  const segments = filename.split("/");
  if (segments[0] !== "topics" || segments.length < 2) {
    throw new MemoryValidationError('filename must use "topics/<slug>.md"');
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || !FILENAME_SEGMENT.test(segment)) {
      throw new MemoryValidationError(`filename contains an invalid segment: "${segment}"`);
    }
  }
  const last = segments[segments.length - 1];
  if (!last.toLowerCase().endsWith(".md")) {
    throw new MemoryValidationError("filename must end with .md");
  }
  if (last.toLowerCase() === MEMORY_INDEX_FILE.toLowerCase()) {
    throw new MemoryValidationError("MEMORY.md is generated by the store and cannot be accessed as a topic");
  }
  return filename;
}

/** 写入路径的文件名规范化：补 `topics/`、补 `.md`、每段 slug 化；非法输入仍明确拒绝。 */
function normalizeTopicFilename(raw: string): string {
  if (typeof raw !== "string") throw new MemoryValidationError("filename must be a string");
  if (raw.includes("\0")) throw new MemoryValidationError("filename must not contain NUL");
  if (CONTROL_CHARS.test(raw)) {
    throw new MemoryValidationError("filename must not contain control characters");
  }
  if (raw.includes("\\")) throw new MemoryValidationError("filename must not contain backslashes");
  if (raw.length > 1_024) throw new MemoryValidationError("filename is too long");
  const trimmed = raw.trim().replace(/^\.\/+/, "");
  if (trimmed === "") throw new MemoryValidationError("filename must not be empty");
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || path.posix.isAbsolute(trimmed) || path.isAbsolute(trimmed)) {
    throw new MemoryValidationError("filename must be relative to the topics directory");
  }
  const prefixed = trimmed === "topics" || trimmed.startsWith("topics/") ? trimmed : `topics/${trimmed}`;
  const segments = prefixed.split("/");
  if (segments[0] !== "topics" || segments.length < 2) {
    throw new MemoryValidationError('filename must use "topics/<slug>.md"');
  }

  const output = ["topics"];
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === "" || segment === "." || segment === "..") {
      throw new MemoryValidationError(`filename contains an invalid segment: "${segment}"`);
    }
    const isLast = index === segments.length - 1;
    if (isLast && segment.toLowerCase() === MEMORY_INDEX_FILE.toLowerCase()) {
      throw new MemoryValidationError("MEMORY.md is generated by the store and cannot be written directly");
    }
    const withExtension = isLast && !segment.toLowerCase().endsWith(".md")
      ? `${segment}.md`
      : segment;
    const base = isLast ? withExtension.slice(0, -3) : withExtension;
    const slug = slugForTopic(base, false);
    if (slug === "") {
      throw new MemoryValidationError(`filename segment has no usable characters: "${segment}"`);
    }
    output.push(isLast ? `${slug}.md` : slug);
  }
  return assertLogicalFilename(output.join("/"));
}

/** 名称生成文件名；名称没有 ASCII 可用字符时用类型 + 名称哈希兜底，保证可重复且可读。 */
function filenameFromName(name: string, type: MemoryType): string {
  const slug = slugForTopic(name, true);
  if (slug !== "") return `topics/${slug}.md`;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `topics/${type}-${hash}.md`;
}

/** slug 化；`fallback=true` 时保留空串给调用方兜底，`false` 时明确报错。 */
function slugForTopic(value: string, fallback: boolean): string {
  const ascii = value.normalize("NFKD").replace(/[^\x00-\x7F]/g, " ");
  let slug = ascii
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[-.]{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  if (slug === "." || slug === "..") slug = "";
  if (slug !== "" && WINDOWS_RESERVED.test(slug)) slug = `_${slug}`;
  if (slug === "" && !fallback) return "";
  return slug;
}

/** 序列化 canonical frontmatter；`updated` 由 Store 写，正文原样跟在空行之后。 */
function serializeTopic(
  name: string,
  description: string,
  type: MemoryType,
  body: string,
  sources?: readonly string[],
): string {
  const updated = new Date().toISOString().slice(0, 10);
  const lines = [
    "---",
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(description)}`,
    "metadata:",
    `  type: ${type}`,
    `  updated: ${updated}`,
  ];
  // 来源会话只写 ID（不写正文）；空列表不落字段，旧文件读取保持兼容。
  if (sources !== undefined && sources.length > 0) {
    lines.push("  sources:");
    for (const source of sources) lines.push(`    - ${source}`);
  }
  lines.push("---", "", body);
  return lines.join("\n");
}

/** 逻辑文件名对应的磁盘路径；与 `topicPathForWrite()` 使用同一套拆分规则。 */
function filePathOf(memoryDir: string, logical: string): string {
  return path.join(memoryDir, ...logical.split("/"));
}

/**
 * 精确重复判定：只比较规范化内容，不比较 `updated` 日期与换行序列化差异。
 *
 * 空来源列表与没有来源字段视为同一件事 —— 旧主题本来就没有来源元数据，不能因为
 * 这次带了一份空数组就当成内容变化去重写文件、打乱 `updated` 与索引。
 */
function sameTopicContent(
  existing: ParsedTopic,
  incoming: { name: string; description: string; type: MemoryType; body: string; sources?: string[] },
): boolean {
  if (!existing.valid || !existing.started) return false;
  if (existing.sourcesInvalid === true) return false;
  if ((existing.name ?? "") !== incoming.name) return false;
  if ((existing.description ?? "") !== incoming.description) return false;
  if (existing.type !== incoming.type) return false;
  if (existing.body !== incoming.body) return false;
  const before = [...(existing.sources ?? [])].sort();
  const after = [...(incoming.sources ?? [])].sort();
  if (before.length !== after.length) return false;
  return before.every((source, index) => source === after[index]);
}

/**
 * 解析 topic 文本：只认开头 `---` 到 30 行内的下一个 `---`。没有 frontmatter 是合法旧文件；
 * 开头了却没关上是损坏主题，由扫描层跳过。兼容顶层 `type:`，`metadata.type` 优先。
 */
function parseTopicText(text: string): ParsedTopic {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if ((lines[0] ?? "").trim() !== "---") {
    return { body: normalized, started: false, valid: true };
  }
  let closing = -1;
  const lastLine = Math.min(lines.length - 1, MAX_FRONTMATTER_LINES - 1);
  for (let index = 1; index <= lastLine; index += 1) {
    if (lines[index].trim() === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) return { body: normalized, started: true, valid: false };

  const top: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const sourceItems: string[] = [];
  let sourcesSeen = false;
  let inSources = false;
  let section: "top" | "metadata" = "top";
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index];
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    // 来源列表是 metadata 下的 `sources:` + 缩进 `- <id>`；只在这个窄范围内识别，
    // 其它自由文本仍按原来的标量规则处理，不把任意 YAML 列表当成来源。
    const itemMatch = /^\s+-\s*(.*)$/.exec(line);
    if (itemMatch !== null && inSources) {
      sourceItems.push(itemMatch[1].trim());
      continue;
    }
    const match = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match === null) {
      inSources = false;
      continue;
    }
    const [, indent, key, rawValue] = match;
    if (indent.length === 0) {
      inSources = false;
      if (key === "metadata" && rawValue.trim() === "") {
        section = "metadata";
        continue;
      }
      section = "top";
      top[key] = rawValue;
    } else if (section === "metadata") {
      if (key === "sources" && rawValue.trim() === "") {
        inSources = true;
        sourcesSeen = true;
        continue;
      }
      inSources = false;
      metadata[key] = rawValue;
    } else {
      inSources = false;
    }
  }

  const rawType = (metadata.type ?? top.type ?? "").trim();
  const type = (MEMORY_TYPES as readonly string[]).includes(rawType)
    ? (rawType as MemoryType)
    : undefined;
  const bodyLines = lines.slice(closing + 1);
  if (bodyLines[0] === "") bodyLines.shift();
  const sources = sourcesSeen ? parseSources(sourceItems) : undefined;
  return {
    name: parseYamlScalar(top.name),
    description: parseYamlScalar(top.description),
    type,
    updated: parseYamlScalar(metadata.updated ?? top.updated),
    body: bodyLines.join("\n"),
    started: true,
    valid: true,
    ...(sources === undefined ? {} : { sources: sources.sources }),
    ...(sources === undefined || !sources.invalid ? {} : { sourcesInvalid: true }),
  };
}

/**
 * 解析来源列表：任何一项非法都标记 `invalid`，但保留能解析的合法项。
 *
 * GC 看到 `invalid` 必须保守跳过；选择/注入只需合法项。不能把坏来源当成「没有来源」——
 * 那会让一个声明了依赖的主题在删除会话时被静默放过。
 */
function parseSources(items: readonly string[]): { sources: string[]; invalid: boolean } {
  const unique = new Set<string>();
  let invalid = false;
  for (const raw of items) {
    const value = parseYamlScalar(raw) ?? "";
    if (!SESSION_ID_IN_MEMORY.test(value)) {
      invalid = true;
      continue;
    }
    unique.add(value);
  }
  return { sources: [...unique].sort(), invalid };
}

/** 解析我们支持的最小 YAML 标量：双引号（JSON 转义）、单引号、裸值（去掉 ` #` 注释）。 */
function parseYamlScalar(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  const comment = trimmed.indexOf(" #");
  return (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
}

/** 由解析结果造 `MemoryHeader`；名称/描述在这里做展示长度裁剪。 */
function headerFromParsed(
  logical: string,
  parsed: ParsedTopic,
  mtimeMs: number,
  bytes: number,
  revision: string,
): MemoryHeader {
  const fallback = path.basename(logical, path.extname(logical));
  const name = sliceCodePoints(parsed.name?.trim() || fallback, MAX_NAME_CHARS);
  const description = sliceCodePoints(parsed.description?.trim() ?? "", MAX_DESCRIPTION_CHARS);
  const header: MemoryHeader = { filename: logical, name, description, mtimeMs, bytes, revision };
  if (parsed.type !== undefined) header.type = parsed.type;
  if (parsed.updated !== undefined && parsed.updated !== "") header.updated = parsed.updated;
  if (parsed.sources !== undefined && parsed.sources.length > 0) header.sourceSessions = parsed.sources;
  if (parsed.sourcesInvalid === true) header.sourceSessionsInvalid = true;
  return header;
}

/* ------------------------------- 索引生成 ------------------------------- */

/** 按类型顺序（user→feedback→project→reference，未知最后）再按名称排序，最后按文件名稳定兜底。 */
function compareHeaders(left: MemoryHeader, right: MemoryHeader): number {
  const leftType = left.type === undefined ? MEMORY_TYPES.length : MEMORY_TYPES.indexOf(left.type);
  const rightType = right.type === undefined ? MEMORY_TYPES.length : MEMORY_TYPES.indexOf(right.type);
  if (leftType !== rightType) return leftType - rightType;
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  if (left.filename === right.filename) return 0;
  return left.filename < right.filename ? -1 : 1;
}

/**
 * 生成索引：标题 + 每主题一行，先卡 200 行、再卡 25,000 字节（在最后一个完整行截断），
 * 追加 WARNING 说明尾部不可见。名称/描述清掉 `[]()`、换行与控制字符，单行最多 150 字符。
 */
function generateIndex(headers: MemoryHeader[]): MemoryIndex {
  const sorted = headers.slice().sort(compareHeaders);
  const entryLines = sorted.map(formatIndexLine);
  const title = "# Memory Index";
  const fullText = `${[title, ...entryLines].join("\n")}\n`;
  if (
    entryLines.length + 1 <= MAX_INDEX_LINES &&
    Buffer.byteLength(fullText, "utf8") <= MAX_INDEX_BYTES
  ) {
    return {
      text: fullText,
      lines: entryLines.length + 1,
      bytes: Buffer.byteLength(fullText, "utf8"),
      truncated: false,
    };
  }

  const reasons: string[] = [];
  if (entryLines.length + 1 > MAX_INDEX_LINES) reasons.push(`${MAX_INDEX_LINES} lines`);
  if (Buffer.byteLength(fullText, "utf8") > MAX_INDEX_BYTES) reasons.push(`${MAX_INDEX_BYTES} bytes`);
  const warning =
    `[WARNING] memory index truncated (${reasons.join(", ")}); older entries are not visible here ` +
    "— read topic files directly and tidy or delete topic files (MEMORY.md is generated, do not edit it).";
  const warningBytes = Buffer.byteLength(`${warning}\n`, "utf8");
  const byteBudget = MAX_INDEX_BYTES - warningBytes;
  const maxEntryLines = MAX_INDEX_LINES - 2;

  let text = `${title}\n`;
  let kept = 0;
  for (const line of entryLines) {
    if (kept >= maxEntryLines) break;
    const candidate = `${text}${line}\n`;
    if (Buffer.byteLength(candidate, "utf8") > byteBudget) break;
    text = candidate;
    kept += 1;
  }
  text += `${warning}\n`;
  return {
    text,
    lines: kept + 2,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated: true,
  };
}

/** 单行索引条目；名称/描述先清洗，超长时优先保留名称和链接，描述截到 150 字符以内。 */
function formatIndexLine(header: MemoryHeader): string {
  const name = cleanIndexText(header.name, MAX_NAME_CHARS) || "untitled";
  const description = cleanIndexText(header.description, 150);
  const full = `- [${name}](${header.filename}) — ${description}`;
  if (codePointLength(full) <= 150) return full;
  const prefix = `- [${name}](${header.filename}) — `;
  const available = 149 - codePointLength(prefix);
  if (available > 0) {
    return `${prefix}${sliceCodePoints(description, available)}…`;
  }
  return `${sliceCodePoints(full, 149)}…`;
}

/** 索引展示文本清洗：去 `[]()`、换行、控制字符，折叠空白，再按字符数截断。 */
function cleanIndexText(value: string, maxChars: number): string {
  const cleaned = value
    .replace(CONTROL_CHARS_GLOBAL, " ")
    .replace(/[[\]()]/g, "")
    .replace(/\s+/gu, " ")
    .trim();
  return sliceCodePoints(cleaned, maxChars);
}

/* ------------------------------- 有界 I/O 与原子写 ------------------------------- */

/** 最多读 `maxBytes` 字节；多读 1 字节只为判断是否还有内容，不把整个文件读进内存。 */
async function readBoundedFile(file: string, maxBytes: number): Promise<BoundedRead> {
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW_FILE);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new MemoryValidationError(`not a regular file: ${file}`);
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const truncated = info.size > maxBytes || total > maxBytes;
    return {
      buffer: buffer.subarray(0, Math.min(total, maxBytes)),
      truncated,
      size: info.size,
    };
  } finally {
    await handle.close();
  }
}

/**
 * `readBoundedFile()` 的同步版本：`openSync` / `fstatSync` / `readSync`，同样最多读 `maxBytes + 1` 字节。
 * 注入阶段在同步 provider 里跑，不能用异步 I/O；但「不先整文件读再截断」这条不放松。
 */
function readBoundedFileSync(file: string, maxBytes: number): BoundedRead {
  const fd = openSync(file, constants.O_RDONLY | NO_FOLLOW_FILE);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new MemoryValidationError(`not a regular file: ${file}`);
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const bytesRead = readSync(fd, buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return {
      buffer: buffer.subarray(0, Math.min(total, maxBytes)),
      truncated: info.size > maxBytes || total > maxBytes,
      size: info.size,
    };
  } finally {
    closeSync(fd);
  }
}

/** 把有界读取结果解释成索引；异步与同步读取共用，保证截断与 WARNING 判定只有一份。 */
function indexFromBounded(bounded: BoundedRead): MemoryIndex {
  let text = decodeCompleteUtf8(bounded.buffer);
  let truncated = bounded.truncated;
  const clipped = clipLines(text, MAX_INDEX_LINES);
  if (clipped.truncated) truncated = true;
  text = clipped.text;
  // 索引里的 WARNING 是 Store 自己写的截断标记；读取层也必须如实报告，而不是只看文件大小。
  if (text.includes("[WARNING]")) truncated = true;
  // `bytes` 是实际返回文本的字节数；文件总大小在 `MemoryHeader.bytes` / 诊断里另说。
  return { text, lines: clipped.lines, bytes: Buffer.byteLength(text, "utf8"), truncated };
}

/** 把有界读取结果解释成主题；异步与同步读取共用 frontmatter、行数截断与 revision 口径。 */
function readFromBounded(
  logical: string,
  info: { mtimeMs: number; size: number },
  bounded: BoundedRead,
): MemoryRead {
  const parsed = parseTopicText(decodeCompleteUtf8(bounded.buffer));
  const clipped = clipLines(parsed.body, MAX_TOPIC_READ_LINES);
  const revision = revisionFor(bounded.buffer);
  return {
    filename: logical,
    header: headerFromParsed(logical, parsed, info.mtimeMs, info.size, revision),
    content: clipped.text,
    revision,
    truncated: bounded.truncated || clipped.truncated,
    // `bytes` 是返回正文的字节数；文件总大小仍由 `header.bytes` 提供。
    bytes: Buffer.byteLength(clipped.text, "utf8"),
  };
}

/**
 * 解码 UTF-8；如果最后一个字符被字节上限切成半个，就退到完整的码点边界，避免把替换字符写进正文。
 * 非法字节仍然按 replacement 处理，但不会因为截断而额外制造一个「�」。
 */
function decodeCompleteUtf8(bytes: Buffer): string {
  for (let end = bytes.length; end >= Math.max(0, bytes.length - 3); end -= 1) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    } catch {
      // 继续缩短，最多回退 3 个字节（UTF-8 单码点最多 4 字节）。
    }
  }
  return bytes.toString("utf8");
}

/** 行数上限；超出时在完整行处截断并补换行，返回实际行数。 */
function clipLines(text: string, maxLines: number): ClippedLines {
  if (text === "") return { text: "", lines: 0, truncated: false };
  const parts = text.split("\n");
  const trailingNewline = text.endsWith("\n");
  const total = trailingNewline ? parts.length - 1 : parts.length;
  if (total <= maxLines) return { text, lines: total, truncated: false };
  return {
    text: `${parts.slice(0, maxLines).join("\n")}\n`,
    lines: maxLines,
    truncated: true,
  };
}

/**
 * fsync 目录项，保证 rename 在断电后仍然可见。
 *
 * Windows 不能对目录调用 fsync（打开目录会失败）；进程崩溃不受影响，但断电持久性弱于 POSIX，
 * 这是 ADR 里写明的已知边界。POSIX 上失败必须上抛：Outbox 不能把“没 fsync 成功”说成已持久化。
 */
async function fsyncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: FileHandle | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {});
  }
}

/** 原子替换：同目录 `.tmp-*` → 写 → fsync → rename → fsync 目录；失败清理临时文件，目标文件保持原样。 */
async function writeFileAtomic(target: string, data: string, mode: number): Promise<void> {
  const temporary = path.join(path.dirname(target), `.tmp-${randomUUID()}`);
  const buffer = Buffer.from(data, "utf8");
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, "wx", mode);
    if (process.platform !== "win32") await handle.chmod(mode);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
      if (bytesWritten <= 0) throw new Error(`cannot write temporary file: ${temporary}`);
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameReplacing(temporary, target);
    // rename 只保证目录项在进程崩溃后可见；断电后是否还在，取决于目录 fsync。
    // 主题、索引与 `.generation` 都用这条路径，所以在这里统一补上；Windows 上是 no-op。
    await fsyncDirectory(path.dirname(target));
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/**
 * 原子替换目标文件；Windows 上 rename 覆盖已有文件可能短暂报 EEXIST/EPERM/EACCES
 * （杀毒软件、索引器或刚关闭的句柄还没释放），只做有界退避重试。
 *
 * 绝不允许「先 unlink 目标再 rename」：第二次 rename 仍失败时旧文件已经没了，写入变成丢数据。
 * 重试耗尽就把临时文件清掉并抛错，旧目标保持原样 —— 失败必须是干净的失败。
 */
async function renameReplacing(source: string, target: string): Promise<void> {
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt++) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === "EEXIST" || code === "EPERM" || code === "EACCES";
      if (!retryable || attempt === RENAME_ATTEMPTS - 1) throw error;
      await delay(RENAME_RETRY_MS * (attempt + 1));
    }
  }
}

/* ------------------------------- 通用小工具 ------------------------------- */

/** 建目录并确认不是符号链接；已存在时也收紧 POSIX 权限。 */
async function ensureDirectory(dir: string, label: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink()) {
    throw new MemoryValidationError(`${label} must not be a symbolic link: ${dir}`);
  }
  if (!info.isDirectory()) {
    throw new MemoryValidationError(`${label} is not a directory: ${dir}`);
  }
  if (process.platform !== "win32") await chmod(dir, 0o700);
}

/** 删除文件；不存在视为成功。 */
async function removeFile(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** lstat 是否存在；其他错误照常抛，不把权限问题当成「不存在」。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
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

/**
 * 真实路径；目标还不存在时沿着父目录往上找，再把缺失后缀接回去。写路径允许第一次创建嵌套目录，
 * 但也因此必须在创建前用最近存在的祖先做 containment。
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

/** 按码点截断，避免把 emoji/中文切成半个。 */
function sliceCodePoints(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join("");
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * 解析代数文件。只接受非负安全整数；损坏/越界按 0 —— 旧 Journal 捕获的是正整数，
 * 0 会让它们全部失配，这是安全方向。
 */
function parseGeneration(text: string): number {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** 解析身份文件；字段必须逐项收窄，错误版本或损坏不能当作空库。 */
function parseIdentityState(text: string): MemoryIdentityState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { identity: undefined, valid: false, diagnostic: "memory retention state is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { identity: undefined, valid: false, diagnostic: "memory retention state is not an object" };
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate.version !== 1 || typeof candidate.libraryId !== "string" || candidate.libraryId === "" ||
    !Number.isSafeInteger(candidate.forgetEpoch) || (candidate.forgetEpoch as number) < 0 ||
    !Array.isArray(candidate.forgets)) {
    return { identity: undefined, valid: false, diagnostic: "memory retention state has invalid fields" };
  }
  const forgets: ForgetEntry[] = [];
  for (const raw of candidate.forgets) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { identity: undefined, valid: false, diagnostic: "memory retention state has an invalid forget record" };
    }
    const entry = raw as Record<string, unknown>;
    if (entry.kind !== "forget" || typeof entry.operationId !== "string" ||
      typeof entry.filename !== "string" ||
      (entry.status !== "pending" && entry.status !== "complete") ||
      typeof entry.createdAt !== "string" ||
      (entry.fingerprint !== undefined && typeof entry.fingerprint !== "string") ||
      (entry.reason !== undefined && entry.reason !== "user-forget" && entry.reason !== "maintenance")) {
      return { identity: undefined, valid: false, diagnostic: "memory retention state has an invalid forget record" };
    }
    forgets.push({
      operationId: entry.operationId,
      kind: "forget",
      filename: entry.filename,
      status: entry.status,
      createdAt: entry.createdAt,
      ...(entry.fingerprint === undefined ? {} : { fingerprint: entry.fingerprint as string }),
      ...(entry.reason === undefined ? {} : { reason: entry.reason as ForgetEntry["reason"] }),
    });
  }
  let deletedSessions: SessionDeletionEntry[];
  try {
    deletedSessions = candidate.deletedSessions === undefined
      ? []
      : parseSessionDeletions(candidate.deletedSessions);
  } catch (error) {
    return { identity: undefined, valid: false, diagnostic: describeError(error) };
  }
  return {
    identity: {
      version: 1,
      libraryId: candidate.libraryId,
      forgetEpoch: candidate.forgetEpoch as number,
      forgets,
      ...(deletedSessions.length === 0 ? {} : { deletedSessions }),
    },
    valid: true,
  };
}

/**
 * 解析会话删除保护。任何一条非法都让整份身份状态失效：
 * 删除保护是安全前置，不能「跳过坏记录、继续按剩下的判断」。
 */
function parseSessionDeletions(value: unknown): SessionDeletionEntry[] {
  if (!Array.isArray(value)) throw new MemoryValidationError("memory retention state has invalid session deletion records");
  if (value.length > MAX_SESSION_DELETIONS) {
    throw new MemoryValidationError("memory retention state has too many session deletion records");
  }
  const entries: SessionDeletionEntry[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new MemoryValidationError("memory retention state has an invalid session deletion record");
    }
    const entry = raw as Record<string, unknown>;
    if (entry.kind !== "session-delete" || typeof entry.sessionId !== "string" ||
      !SESSION_ID_IN_MEMORY.test(entry.sessionId) || typeof entry.operationId !== "string" ||
      (entry.status !== "pending" && entry.status !== "complete") ||
      typeof entry.createdAt !== "string" ||
      (entry.error !== undefined && typeof entry.error !== "string")) {
      throw new MemoryValidationError("memory retention state has an invalid session deletion record");
    }
    entries.push({
      kind: "session-delete",
      sessionId: entry.sessionId,
      operationId: entry.operationId,
      status: entry.status,
      createdAt: entry.createdAt,
      ...(entry.error === undefined ? {} : { error: entry.error as string }),
    });
  }
  return entries;
}

/** 非空兜底文案；存储层的失败必须能说清是什么坏了。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 小延迟，给锁让出事件循环。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
