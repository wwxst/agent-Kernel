/**
 * 文件目的：把一次会话的真实记录写成一个只追加的 JSONL 文件，并能从磁盘重建出「发生了什么」。
 *
 * 为什么是 JSONL：它不需要数据库，`read` / `grep` 就能查；单写者顺序追加天然有顺序；
 * 崩溃时最多损坏最后半行，前面的完整记录仍可读。Session 是原始历史的唯一持久化权威，
 * Transcript 只是从它重建出来的视图。
 *
 * 文件职责：负责记录形状、校验、串行批量写入（100ms 合并、关键记录 fsync）、flush/close，
 * 以及读取时区分「尾行半截」「中间损坏」「重复 UUID」「缺失父级」。不负责决定何时写
 * （归 `session.ts`）、不负责 Agent 循环、不负责 UI。
 *
 * 内容目录：
 *   - 记录类型：`SessionCreatedRecord` / `RunStartedRecord` / `AssistantRecord` / `ToolStartedRecord` /
 *     `ToolResultRecord` / `RunFinishedRecord` / `MessageRecord` / `MicrocompactRecord` /
 *     `CompactBoundaryRecord`，共用 `BaseRecord`。
 *   - `JsonlWriter`：按文件 FIFO 串行 drain；关键记录 fsync 后才 resolve；flush/close 等同一个 drain。
 *   - `readSessionFile()` / `parseSessionText()`：逐行解析，返回有效记录、诊断与「尾行是否半截」。
 *   - `buildSessionView()`：按 parentUuid 重建消息链、Run 状态与工具状态；按记录顺序重放 Microcompact 与
 *     compact_boundary 得到有效视图，并给出每条工具结果的稳定身份、结构化状态和未消费批次；
 *     结构性问题让 `recoverable=false`。
 *   - `buildRecoveryRecords()`：为中断 Run 的尾部缺失工具调用生成确定性的合成结果（unknown / not-run）。
 *   - `derivedUuid()` / `toolKey()` / `baseRecord()`：确定性 UUID、工具身份键与记录公共字段。
 *
 * 模块关系：只依赖 `protocol/types.ts` 的 `Message` 与 `protocol/session.ts` 的形状；被 `session.ts` 使用。
 * 不 import core / memory / tools / model / ui。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { describeError, SessionCommitUncertainError } from "../protocol/errors.ts";
import type { FileReadEvidence, Message, ToolCall } from "../protocol/types.ts";
import { compactSummaryMessage, isCompactSummaryMessage, summaryIndexFromViewRefs } from "../protocol/session.ts";
import type {
  SessionCompactAttachmentRef,
  SessionCompactBoundaryInput,
  SessionCompactCoverage,
  SessionCompactScopeRef,
  SessionCompactSummaryPosition,
  SessionToolOutcome,
  SessionUsage,
  SessionViewRef,
} from "../protocol/session.ts";

/** 当前记录格式版本；读到更高版本时保留诊断而不是猜字段。 */
export const SESSION_SCHEMA_VERSION = 1;

/** 非关键记录的批量窗口：合并多条已产生记录，避免每次工具调用都同步磁盘。 */
export const WRITE_BATCH_DELAY_MS = 100;

/** 所有记录共用的宿主字段。 */
interface BaseRecord {
  schemaVersion: number;
  type: string;
  /** 这条逻辑记录的稳定 UUID。 */
  uuid: string;
  sessionId: string;
  timestamp: string;
}

export interface SessionCreatedRecord extends BaseRecord {
  type: "session-created";
  /** 会话创建不属于任何 Run；用 null 明确表达，而不是缺字段。 */
  runId: string | null;
  parentUuid: string | null;
  cwd: string;
  projectKey: string;
  parentSessionId?: string;
}

export interface RunStartedRecord extends BaseRecord {
  type: "run-started";
  runId: string;
  message: Message;
  parentUuid: string | null;
}

export interface AssistantRecord extends BaseRecord {
  type: "assistant";
  runId: string;
  step: number;
  message: Message;
  parentUuid: string | null;
}

export interface ToolStartedRecord extends BaseRecord {
  type: "tool-started";
  runId: string;
  step: number;
  /** 关键非消息记录也接在触发它的 assistant 后面。 */
  parentUuid: string;
  assistantUuid: string;
  callIndex: number;
  providerCallId: string;
}

export interface ToolResultRecord extends BaseRecord {
  type: "tool-result";
  runId: string;
  step: number;
  assistantUuid: string;
  callIndex: number;
  providerCallId: string;
  message: Message;
  outcome: SessionToolOutcome;
  parentUuid: string | null;
  /**
   * 由恢复流程补写的合成结果；`recoveryState` 说明它代表 unknown 还是 not-run。
   * 合成结果用于补齐配对，但它**不是** completed —— 工具要么结果未知，要么根本没跑。
   */
  synthetic?: boolean;
  recoveryState?: "unknown" | "not-run";
}

export interface RunFinishedRecord extends BaseRecord {
  type: "run-finished";
  runId: string;
  /** 终态接在该 Run 最后一条记录后面；无记录时为 null。 */
  parentUuid: string | null;
  status: "completed" | "failed" | "cancelled";
  usage?: SessionUsage;
  error?: string;
}

/** 不经过工具执行的协议消息（例如 Agent 补的 not run 结果）。 */
export interface MessageRecord extends BaseRecord {
  type: "message";
  runId: string;
  step?: number;
  message: Message;
  parentUuid: string | null;
  toolCallRef?: { assistantUuid: string; callIndex: number };
  /** 这条 tool 消息对应的宿主侧结果；恢复时据此区分「跑过」与「没跑」。 */
  outcome?: SessionToolOutcome;
  synthetic?: boolean;
}

/**
 * 一次 Microcompact 的派生视图记录。
 *
 * 它不是消息：没有 `parentUuid`/`message`，也不进入消息链；只在重建 Context View 时
 * 按 `clearedResults` 替换指定工具结果的正文。原始 tool-result 记录保持原样，
 * 所以「原始 JSONL 是唯一权威、有效视图可重建」两条同时成立。
 */
export interface MicrocompactRecord extends BaseRecord {
  type: "microcompact";
  runId: string;
  /** 写入时有效视图的末端记录；用于审计「这条清理看见的是哪一版历史」。 */
  sourceLeafUuid: string | null;
  /** 当前有效压缩边界；尚未语义压缩时为 null。 */
  activeBoundaryUuid: string | null;
  /** 本次替换的结果；一条记录是一个完整逻辑批次。 */
  clearedResults: Array<{
    resultUuid: string;
    replacement: string;
    sourceRef?: MicrocompactSourceRef;
  }>;
}

/**
 * 一条清理的完整原文在哪。
 *
 * `recordUuid` 存在表示原文就是会话 JSONL 里那条结果记录 —— 优先复用，不另存副本。
 * 缺省表示外部存档文件（结果没有持久记录时才会走到这条路径）。
 */
export interface MicrocompactSourceRef {
  path: string;
  chars: number;
  recordUuid?: string;
}

/**
 * 一次语义压缩的派生视图记录。
 *
 * 它不是消息：`parentUuid` 不参与消息链；摘要正文写进 `summary`，恢复时按 `viewRefs`
 * 重建一份新的有效视图。原始消息仍留在 JSONL 里，一条边界要么整条校验通过并生效，
 * 要么整条跳过；不会出现「摘要进去了、覆盖清单丢了」的中间态。
 */
export interface CompactBoundaryRecord extends BaseRecord {
  type: "compact_boundary";
  runId: string;
  trigger: "auto" | "manual" | "reactive";
  /** 九节摘要正文；承载它的 user 消息正文由协议层的 `compactSummaryMessage()` 派生。 */
  summary: string;
  preTokens: number;
  postTokens: number;
  /** 写下时消息链的真实末端；与 `logicalParentUuid` 一起审计候选是否过期。 */
  sourceLeafUuid: string | null;
  /** 这条边界接在哪条真实消息后面；写记录时固定等于 sourceLeafUuid。 */
  logicalParentUuid: string | null;
  /** 上一条生效边界；没有时为 null。 */
  previousBoundaryUuid: string | null;
  /** 压缩前整份有效视图 + 本次新摘要的有序引用。 */
  viewRefs: SessionViewRef[];
  coverage: SessionCompactCoverage;
  attachments: SessionCompactAttachmentRef[];
  /**
   * 部分压缩的范围与摘要位置；整段压缩（Auto 的常规路径）没有这两项。
   *
   * 权威仍是 `viewRefs` 的顺序：摘要不在第一位时，它插在它前面那条 kept 引用之后。
   * 这两个字段让恢复诊断与审计能直接看懂「总结的是哪一段」，不必反推引用表。
   */
  scope?: SessionCompactScopeRef;
  summaryPosition?: SessionCompactSummaryPosition;
  /** 手动压缩时用户给这一次摘要的要求；只影响摘要选择，不进入系统规则。 */
  userContext?: string;
}

export type SessionRecord =
  | SessionCreatedRecord
  | RunStartedRecord
  | AssistantRecord
  | ToolStartedRecord
  | ToolResultRecord
  | RunFinishedRecord
  | MessageRecord
  | MicrocompactRecord
  | CompactBoundaryRecord;

/** 带 `message` 且参与 parentUuid 链的记录。 */
type MessageBearingRecord = RunStartedRecord | AssistantRecord | ToolResultRecord | MessageRecord;

/** 一条读取诊断；结构性错误会让整个会话不可恢复。 */
export interface SessionDiagnostic {
  kind:
    | "torn-tail"
    | "invalid-line"
    | "duplicate-uuid"
    | "missing-parent"
    | "cycle"
    | "branch"
    | "missing-tool-result"
    | "unknown-record"
    | "schema-version"
    | "session-id-mismatch"
    | "workspace-mismatch"
    | "invalid-tool-ref"
    | "invalid-microcompact-ref"
    | "invalid-compact-boundary";
  line?: number;
  detail: string;
}

/** 一次工具调用在恢复视图里的状态。 */
export type RecoveredToolState = "completed" | "unknown" | "not-run";

export interface RecoveredToolCall {
  /** 真实 assistant UUID；工具身份永远是 assistantUuid + callIndex，provider id 不唯一。 */
  assistantUuid: string;
  callIndex: number;
  providerCallId: string;
  state: RecoveredToolState;
  /** 是否已经有结果记录（真实结果或此前的合成结果）；恢复补写只看这一项，不看 state。 */
  answered: boolean;
  outcome?: SessionToolOutcome;
}

export interface RecoveredRun {
  runId: string;
  task: string;
  status: "completed" | "failed" | "cancelled" | "incomplete";
  tools: RecoveredToolCall[];
}

/**
 * 当前有效视图里一条工具结果的身份与结构化状态。
 *
 * Microcompact 只按这里的事实选候选（工具名、是否完成、是否失败），
 * 不从结果正文猜副作用：文本是给模型看的，格式和内容都会变。
 */
export interface RecoveredToolResult {
  /** 在 `SessionView.messages` 里的下标。 */
  messageIndex: number;
  /** 结果记录的稳定 UUID；跨响应 provider id 重复也不会串档。 */
  resultUuid: string;
  assistantUuid: string;
  callIndex: number;
  /** 工具名，来自触发它的 assistant `tool_calls`。 */
  toolName: string;
  state: RecoveredToolState;
  /** 宿主侧失败标记；失败诊断不在普通清理候选里。 */
  isError: boolean;
  /** 这次结果是一次有效等待；仍在等待的结果不作为普通清理候选。 */
  waiting: boolean;
  /** 进程树清理未确认；这类结果不进入任何清理候选。 */
  cleanupUnverified: boolean;
  /** 原始结果正文长度（UTF-16 码元）；与当前正文长度比较可判断是否已被清理。 */
  originalChars: number;
  /** 当前有效视图里的完整原文引用；已被 Microcompact 替换时存在。 */
  sourceRef?: { path: string; chars: number; recordUuid?: string };
  /** 当前正文是否已经是 Microcompact 替换后的预览。 */
  cleared: boolean;
}

/** 一条已经从原始记录重放到有效视图里的 Microcompact 清理。 */
export interface RecoveredClearedResult {
  resultUuid: string;
  /** 在 `messages` 里的下标；目标已不在当前视图时为 -1。 */
  messageIndex: number;
  replacement: string;
  sourceRef?: { path: string; chars: number; recordUuid?: string };
}

export interface RestoredCompactBoundary {
  uuid: string;
  summary: string;
  /** 摘要消息在新有效视图里的下标；不含 system。 */
  summaryMessageIndex: number;
  previousBoundaryUuid: string | null;
  viewRefs: readonly SessionViewRef[];
}

export interface SessionView {
  sessionId: string;
  created?: SessionCreatedRecord;
  /** 原始消息链，按 parentUuid 顺序；不含恢复时补写的合成记录。 */
  messages: Message[];
  /** 与 `messages` 一一对应的记录 UUID；恢复补写时用它定位真实的 assistant 记录。 */
  messageUuids: string[];
  /** 最后一条完整有效 compact_boundary；没有时为 undefined。 */
  compactBoundary?: RestoredCompactBoundary;
  leafUuid: string | null;
  /** 链里最后一条 assistant 的记录 UUID；没有 assistant 时为 null。 */
  tailAssistantUuid: string | null;
  runs: RecoveredRun[];
  /** 每条工具结果的稳定身份与结构化状态，与 `messages` 用 `messageIndex` 对齐。 */
  toolResults: RecoveredToolResult[];
  /** 从原始成功结算（包含被压缩部分）派生的有界状态，不额外写第二份历史。 */
  recoveryTools?: { call: ToolCall; result: string; resultUuid: string; readEvidence?: FileReadEvidence }[];
  /** 已经按 microcompact 记录重放过的清理项；按记录顺序排列。 */
  clearedResults: RecoveredClearedResult[];
  /**
   * 恢复后仍未被任何成功业务响应消费的结果 UUID（最新一批工具结果）。
   *
   * 崩溃可能发生在「结果已落盘、下一次请求还没发出」之间：这些结果模型还没读过，
   * 恢复后的第一次清理必须继续保护它们。
   */
  unconsumedResultUuids: string[];
  diagnostics: SessionDiagnostic[];
  tornTail: boolean;
  /** 结构完整、可以安全 resume；尾行半截不影响。 */
  recoverable: boolean;
}

/* ---------------------------------- 写入 ---------------------------------- */

interface PendingWrite {
  line: string;
  critical: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * 只追加 JSONL 的串行 writer。
 *
 * 并发约定：所有 `append` 排进同一个队列，由唯一 drain 循环按入队顺序写；不会一边追加一边重写。
 * 关键记录（工具启动、Run 边界）立即 drain，并在 write 之后 fsync 才 resolve —— 它们必须先落盘，
 * 调用方才允许产生副作用。普通记录合并到一个批次，默认 100ms。
 *
 * 失败语义：任何一次写失败都会把 writer 标成 failed，排队中的 promise 全部 reject，
 * 后续 append 直接 reject。宿主据此 fail-closed，而不是「假装写过了」继续跑。
 *
 * 生命周期：`close()` 会先拒绝新写入，再等当前 drain 真正结束；`flush()` 也等同一个 drain，
 * 所以「正在 drain 时 flush 返回」不会被误认为已经写完。
 */
export class JsonlWriter {
  private readonly file: string;
  private readonly batchDelayMs: number;
  private queue: PendingWrite[] = [];
  private handle: FileHandle | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** 当前 drain 的 Promise；flush/close 靠它等正在写的批次，而不是只看 `draining` 标志。 */
  private drainPromise: Promise<void> | undefined;
  private failure: Error | undefined;
  private closed = false;

  constructor(file: string, batchDelayMs = WRITE_BATCH_DELAY_MS) {
    this.file = path.resolve(file);
    this.batchDelayMs = Math.max(0, Math.floor(batchDelayMs));
  }

  /**
   * 建目录并打开追加句柄；目录 0700、文件 0600（Windows 忽略 mode）。
   *
   * `repairTail` 为真时，把末尾没写完的半行**截掉**，而不是补一个换行。补换行会把
   * `{"partial":` 变成一条完整但非法的行，下一次打开就报 invalid-line，原本只坏一行的
   * 文件被永久判成结构损坏。截掉半行只丢弃本来就没写完整的记录。
   */
  async open(options: { repairTail?: boolean } = {}): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (options.repairTail === true) await JsonlWriter.truncateTornTail(this.file);
    this.handle = await open(this.file, "a", 0o600);
  }

  /** 入队一行（含换行）。`critical` 表示必须在 resolve 前 fsync。 */
  append(line: string, critical = false): Promise<void> {
    if (this.closed) return Promise.reject(new Error("session writer is closed"));
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ line, critical, resolve, reject });
      this.schedule(critical ? 0 : this.batchDelayMs);
    });
  }

  /**
   * 截掉末尾没写完的半行；文件已经以换行结尾或为空时不动。
   *
   * 判定必须按**字节**做，不能按字符串：文件末尾若是被切断的 UTF-8 多字节序列
   * （例如一个中文字符只写入了前两个字节），`readFile("utf8")` 会把它替换成 U+FFFD，
   * 但文件里并没有换行。若按字符串找 `
` 再 `truncate(cut)`，cut 是字符下标、
   * 被当成字节偏移用，会把完整的最后一条中文记录一起截掉。这里只按 0x0A 找字节边界。
   *
   * 已知边界：整份文件读入内存；会话文件是本机历史，规模由使用量决定，暂不做分块扫描。
   */
  static async truncateTornTail(file: string): Promise<void> {
    let buffer: Buffer;
    try {
      buffer = await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (buffer.length === 0 || buffer[buffer.length - 1] === 0x0a) return;
    const cut = buffer.lastIndexOf(0x0a) + 1;
    const tail = buffer.subarray(cut);
    // 末尾这段如果本身是合法 JSON，它就不是半行：只补一个换行做分隔，绝不截掉。
    // 只有解析失败才按「写了一半」截掉。判定用 UTF-8 解码后的文本，避免把多字节
    // 序列切断；解析失败时截断点仍用上面的字节偏移。
    if (isCompleteJson(tail)) {
      const handle = await open(file, "a");
      try {
        await handle.write("\n");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return;
    }
    const handle = await open(file, "r+");
    try {
      await handle.truncate(cut);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** 立即排空并 fsync；写入失败时 reject。 */
  async flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.drain();
    if (this.failure !== undefined) throw this.failure;
    if (this.handle === undefined) return;
    await this.handle.sync();
  }

  /**
   * 停止接收新写入，排空队列后关闭文件。重复调用是 no-op。
   *
   * 排空失败必须 reject：调用方（`Session.close`）据此决定**不释放锁**，
   * 否则另一个进程会立刻接手并读到半截历史。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    // 先拒绝新写入，再排空：关闭过程中的 append 不能悄悄排进一个即将关闭的队列。
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.drain();
    const handle = this.handle;
    this.handle = undefined;
    if (handle !== undefined) await handle.close();
    if (this.failure !== undefined) throw this.failure;
  }

  /** 当前是否已经进入不可写状态。 */
  get failed(): boolean {
    return this.failure !== undefined;
  }

  private schedule(delay: number): void {
    if (this.closed) return;
    if (this.drainPromise !== undefined) {
      // 正在 drain：drain 的 finally 会重新排一次，这里不插队。
      if (delay > 0) return;
      // 关键记录不能被正在写的普通批次拖住；但也不能并发写同一个句柄。
      // 让 drain 结束后立即再跑一轮即可，不需要额外定时器。
      return;
    }
    if (this.timer !== undefined) {
      if (delay > 0) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    // 0 也走 setTimeout(0)：保持「入队 → 事件循环下一轮 drain」的一致时序。
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, delay);
  }

  /**
   * 排空当前队列。
   *
   * 返回的 Promise 覆盖**整个** drain（包括已经开始写的批次），所以 flush/close 等待它时
   * 不会在写入中途提前返回。并发调用共享同一个 Promise，不会出现两个循环同时写一个句柄。
   */
  private drain(): Promise<void> {
    if (this.drainPromise !== undefined) return this.drainPromise;
    const run = this.drainLoop().finally(() => {
      this.drainPromise = undefined;
      // drain 期间新入队的记录：再排一次，避免它们等下一次 append 才被写。
      if (this.queue.length > 0 && !this.closed && this.failure === undefined) {
        this.schedule(0);
      }
    });
    this.drainPromise = run;
    return run;
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0);
      const needsSync = batch.some((entry) => entry.critical);
      let wrote = false;
      try {
        const handle = this.handle;
        if (handle === undefined) throw new Error("session writer is not open");
        await writeFully(handle, batch.map((entry) => entry.line).join(""));
        wrote = true;
        if (needsSync) await handle.sync();
        for (const entry of batch) entry.resolve();
      } catch (error) {
        // 两种失败必须分开：`writeFully` 报错时记录没写完（下次打开会截掉半行），
        // 可以安全回滚它引用的存档；写成功而 `sync` 失败时，记录**可能已经在文件里**，
        // 删掉存档就留下悬空引用。后者单独标成「提交状态未知」，由调用方停止写入并交给恢复扫描。
        const failure = wrote && needsSync
          ? new SessionCommitUncertainError(
            `session record was written but could not be synced: ${describeError(error)}`,
            error,
          )
          : error instanceof Error ? error : new Error(String(error));
        this.failure = failure;
        for (const entry of batch) entry.reject(failure);
        for (const entry of this.queue.splice(0)) entry.reject(failure);
        return;
      }
    }
  }
}

/** 末尾这一段是否已经是完整合法的 JSON 对象。 */
function isCompleteJson(bytes: Buffer): boolean {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * 把一整块数据写完。
 *
 * `FileHandle.write(string)` 只保证「写进去了一部分」，短写不是错误。不循环补齐的话，
 * 多字节字符和长记录会被截断，文件里就出现一条不完整的 JSON 行。
 */
async function writeFully(handle: FileHandle, text: string): Promise<void> {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
    if (bytesWritten <= 0) throw new Error("session writer made no progress");
    offset += bytesWritten;
  }
}

/* ---------------------------------- 读取 ---------------------------------- */

/** 一条 JSONL 文件的解析结果；`records` 只含通过基本校验的记录。 */
export interface ParsedSession {
  records: SessionRecord[];
  diagnostics: SessionDiagnostic[];
  tornTail: boolean;
}

/** 解析整份会话文件；空文件、空尾行都正常，最后半行单独标记。 */
export async function readSessionFile(file: string): Promise<ParsedSession> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { records: [], diagnostics: [], tornTail: false };
    }
    throw error;
  }
  return parseSessionText(text);
}

/**
 * 逐行解析。判定顺序很重要：
 *   1. 文件不以换行结尾 → 最后一段是「可能写了一半」的尾行，尝试解析，失败只记 torn-tail；
 *   2. 其余每一行空行跳过，坏 JSON / 坏形状记 invalid-line；
 *   3. 重复 UUID 内容一致 → 同一记录去重；内容不同 → duplicate-uuid（结构性）。
 */
export function parseSessionText(text: string): ParsedSession {
  const diagnostics: SessionDiagnostic[] = [];
  const records: SessionRecord[] = [];
  const seen = new Map<string, string>();
  let tornTail = false;
  if (text === "") return { records, diagnostics, tornTail };

  // 正常结尾的最后一个 "\n" 会 split 出一个空串，直接跳过即可。
  const lines = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  const lastIndex = lines.length - 1;

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    if (raw === "") continue;
    const isTail = !endsWithNewline && index === lastIndex;
    const parsed = tryParseRecord(raw);
    if (parsed === null) {
      // 派生记录形状坏了也只回退有效视图，不能让原始记录失去恢复能力。
      diagnostics.push({ kind: "invalid-compact-boundary", line: index + 1, detail: "compact_boundary has invalid fields; skipped" });
      tornTail ||= isTail;
      continue;
    }
    if (parsed === undefined) {
      if (isTail) {
        tornTail = true;
        diagnostics.push({ kind: "torn-tail", line: index + 1, detail: "last line is incomplete JSON; ignored" });
      } else {
        diagnostics.push({ kind: "invalid-line", line: index + 1, detail: "line is not a valid session record; skipped" });
      }
      continue;
    }
    acceptRecord(parsed, index + 1);
    if (isTail) {
      // 尾行恰好是合法 JSON：记录有效，但文件没有以换行结尾。下一次追加先补换行，
      // 否则两条记录会粘在同一行，后面整行都解析失败。
      tornTail = true;
      diagnostics.push({ kind: "torn-tail", line: index + 1, detail: "file does not end with a newline" });
    }
  }
  return { records, diagnostics, tornTail };

  function acceptRecord(record: SessionRecord, line: number): void {
    const serialized = JSON.stringify(record);
    const previous = seen.get(record.uuid);
    if (previous !== undefined) {
      if (previous !== serialized && !isIdempotentDuplicate(previous, record)) {
        diagnostics.push({
          kind: "duplicate-uuid",
          line,
          detail: `uuid ${record.uuid} appears twice with different content`,
        });
      }
      // 内容一致、或确定性派生的同一条逻辑记录：保留第一次即可。
      return;
    }
    seen.set(record.uuid, serialized);
    records.push(record);
  }
}

/**
 * 两条 UUID 相同的记录是不是「同一条逻辑记录」。
 *
 * 崩溃恢复会按确定性种子重新派生同一条记录（恢复用的合成结果、Microcompact 记录），
 * 而它们的 `timestamp` 是重放时新取的 —— 内容因此不是逐字节相同，但业务上是同一条。
 * 若按整行比较，重复 resume 会把一份合法会话判成 `duplicate-uuid` 损坏，反而阻止恢复。
 *
 * 判定只对**确定性派生**的记录类型放宽，且必须逐字段确认其余内容一致：
 * 派生 UUID 一旦出现两个不同版本，说明同一种子被用到了两种语义上，那才是真损坏。
 */
function isIdempotentDuplicate(previous: string, record: SessionRecord): boolean {
  if (record.type !== "microcompact" && record.type !== "compact_boundary" &&
      !(record.type === "tool-result" && record.synthetic === true)) {
    return false;
  }
  let prior: unknown;
  try {
    prior = JSON.parse(previous);
  } catch {
    return false;
  }
  if (!isRecord(prior) || prior.type !== record.type) return false;
  const withoutTime = (value: Record<string, unknown>): string => {
    const copy = { ...value };
    delete copy.timestamp;
    return JSON.stringify(copy);
  };
  return withoutTime(prior) === withoutTime(record as unknown as Record<string, unknown>);
}

/**
 * 最小形状校验：宿主字段 + 每种记录类型的必填字段。
 *
 * 只校验「能否安全读取」，不做语义判断（工具引用、父链在视图重建时校验）。
 * 任一必填字段缺失都返回 undefined，由调用方记成 invalid-line —— 不能把半条记录
 * 当成完整历史继续用。
 */
function tryParseRecord(raw: string): SessionRecord | null | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.uuid !== "string" || value.uuid === "" ||
      typeof value.sessionId !== "string" || value.sessionId === "" ||
      typeof value.schemaVersion !== "number" || typeof value.timestamp !== "string" ||
      typeof value.type !== "string" || !KNOWN_TYPES.has(value.type) || !hasFieldsForType(value)) {
    return value.type === "compact_boundary" ? null : undefined;
  }
  return value as unknown as SessionRecord;
}

/** 每种记录类型的必填字段；缺一个就不是可用的历史。 */
function hasFieldsForType(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case "session-created":
      return typeof value.cwd === "string" && typeof value.projectKey === "string";
    case "run-started":
      return typeof value.runId === "string" && value.runId !== "" &&
        isMessage(value.message) && hasParentUuid(value);
    case "assistant":
      return typeof value.runId === "string" && isStep(value.step) &&
        isMessage(value.message) && hasParentUuid(value);
    case "tool-started":
      return typeof value.runId === "string" && isStep(value.step) &&
        typeof value.assistantUuid === "string" && value.assistantUuid !== "" &&
        isCallIndex(value.callIndex) && typeof value.providerCallId === "string" &&
        typeof value.parentUuid === "string";
    case "tool-result":
      return typeof value.runId === "string" && isStep(value.step) &&
        typeof value.assistantUuid === "string" && value.assistantUuid !== "" &&
        isCallIndex(value.callIndex) && typeof value.providerCallId === "string" &&
        isMessage(value.message) && hasParentUuid(value) && isRecord(value.outcome) &&
        typeof value.outcome.executed === "boolean" && typeof value.outcome.isError === "boolean";
    case "run-finished":
      return typeof value.runId === "string" && hasParentUuid(value) &&
        (value.status === "completed" || value.status === "failed" || value.status === "cancelled");
    case "message":
      return typeof value.runId === "string" && isMessage(value.message) && hasParentUuid(value);
    case "microcompact":
      return typeof value.runId === "string" &&
        (value.sourceLeafUuid === null || typeof value.sourceLeafUuid === "string") &&
        (value.activeBoundaryUuid === null || typeof value.activeBoundaryUuid === "string") &&
        Array.isArray(value.clearedResults) && value.clearedResults.every(isClearedResult);
    case "compact_boundary":
      return typeof value.runId === "string" &&
        (value.trigger === "auto" || value.trigger === "manual" || value.trigger === "reactive") &&
        typeof value.summary === "string" && value.summary !== "" &&
        typeof value.preTokens === "number" && Number.isFinite(value.preTokens) &&
        typeof value.postTokens === "number" && Number.isFinite(value.postTokens) &&
        (value.sourceLeafUuid === null || typeof value.sourceLeafUuid === "string") &&
        (value.logicalParentUuid === null || typeof value.logicalParentUuid === "string") &&
        (value.previousBoundaryUuid === null || typeof value.previousBoundaryUuid === "string") &&
        Array.isArray(value.viewRefs) && value.viewRefs.every(isViewRef) &&
        isCoverage(value.coverage) && Array.isArray(value.attachments) &&
        value.attachments.every(isCompactAttachmentRef) &&
        (value.scope === undefined || isCompactScope(value.scope)) &&
        (value.summaryPosition === undefined ||
          value.summaryPosition === "before" || value.summaryPosition === "after") &&
        (value.userContext === undefined || typeof value.userContext === "string");
    default:
      return false;
  }
}

/** 一次 Microcompact 清理的形状：稳定结果 UUID、替换正文、可选且完整的原文引用。 */
function isClearedResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.resultUuid !== "string" || value.resultUuid === "") return false;
  if (typeof value.replacement !== "string") return false;
  if (value.sourceRef === undefined) return true;
  return isRecord(value.sourceRef) &&
    typeof value.sourceRef.path === "string" &&
    typeof value.sourceRef.chars === "number" && Number.isFinite(value.sourceRef.chars) &&
    (value.sourceRef.recordUuid === undefined || typeof value.sourceRef.recordUuid === "string");
}

function isViewRef(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (value.kind === "message" || value.kind === "summary") &&
    typeof value.uuid === "string" && value.uuid !== "" &&
    (value.status === "kept" || value.status === "covered" || value.status === "omitted");
}

function isCoverage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.coveredCount === "number" && Number.isInteger(value.coveredCount) &&
    typeof value.keptCount === "number" && Number.isInteger(value.keptCount) &&
    (value.fromUuid === null || typeof value.fromUuid === "string") &&
    (value.toUuid === null || typeof value.toUuid === "string");
}

function isCompactAttachmentRef(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.type === "string" && value.type !== "" &&
    typeof value.sourceKey === "string" && value.sourceKey !== "" &&
    typeof value.revision === "string" && value.revision !== "" &&
    typeof value.chars === "number" && Number.isFinite(value.chars);
}

/** 部分压缩范围：方向必须合法，锚点必须是稳定 UUID（不能是下标或空串）。 */
function isCompactScope(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (value.direction === "up_to" || value.direction === "from") &&
    typeof value.anchorUuid === "string" && value.anchorUuid !== "";
}

/**
 * 校验一条 compact_boundary 能否整体生效；返回问题描述，合格返回 undefined。
 *
 * 八件事必须同时成立：
 *   1. 写下时看见的历史末端与边界链匹配真实记录顺序；
 *   2. logicalParentUuid 就是那条末端，previousBoundaryUuid 就是当时生效的边界；
 *   3. viewRefs 里恰好有一条本次新摘要（UUID 就是边界 UUID、状态 kept），而且摘要位置合法：
 *      在最前面（`before` 整段/up_to 压缩）或紧跟一段连续的 kept 前缀（`from` 部分压缩）；
 *   4. 引用不重复、不指向未来记录、不指向不存在于当前有效视图的消息或摘要；
 *   5. 压缩前有效视图里、直到 sourceLeafUuid 为止的每条消息都恰好被 kept、covered 或 omitted 一次
 *      —— 不静默丢消息；sourceLeaf 之后的消息是边界提交后才追加的未来历史，不属于这次覆盖；
 *   6. counts 与 refs 一致，coverage 的端点确实是被覆盖的原始消息；
 *   7. 保留下来的消息工具配对完整；
 *   8. `from` 压缩的摘要必须落在保留前缀**之后**，被覆盖段必须在它后面 ——
 *      否则「摘要夹在保留消息中间」这种视图无法解释。
 */
function validateCompactBoundaryRecord(
  record: CompactBoundaryRecord,
  recordOrder: ReadonlyMap<string, number>,
  lastMessageBefore: readonly (string | null)[],
  effectiveMessages: readonly Message[],
  effectiveUuids: readonly string[],
  activeBoundaryUuid: string | null,
): string | undefined {
  const order = recordOrder.get(record.uuid);
  if (order !== undefined) {
    const expectedLeaf = lastMessageBefore[order] ?? null;
    if (record.sourceLeafUuid !== expectedLeaf) {
      return `its source leaf ${record.sourceLeafUuid ?? "null"} is not the history leaf ` +
        `${expectedLeaf ?? "null"} at the time it was written`;
    }
  }
  if (record.logicalParentUuid !== record.sourceLeafUuid) {
    return `its logical parent ${record.logicalParentUuid ?? "null"} is not its source leaf`;
  }
  if (record.previousBoundaryUuid !== activeBoundaryUuid) {
    return `its previous boundary ${record.previousBoundaryUuid ?? "null"} is not the active boundary ` +
      `${activeBoundaryUuid ?? "null"}`;
  }
  // 引用序列里必须**恰好有一条**本次新摘要，且它的 UUID 就是边界 UUID。
  const summaryRefs = record.viewRefs.filter((ref) => ref.uuid === record.uuid);
  if (summaryRefs.length !== 1 || summaryRefs[0]!.kind !== "summary" || summaryRefs[0]!.status !== "kept") {
    return "the new summary must appear exactly once as a kept view ref with the boundary UUID";
  }
  const summaryAt = record.viewRefs.indexOf(summaryRefs[0]!);

  const refs = record.viewRefs.filter((ref) => ref !== summaryRefs[0]!);
  if (refs.length !== effectiveUuids.length) return "view refs do not cover the source view";
  const keptMessages: Message[] = [];
  const covered: string[] = [];
  const coveredMessages: Message[] = [];
  const omittedMessages: Message[] = [];
  // 「当前任务」是最后一条**真实** user 消息；摘要承载消息也是 user 角色，必须排除。
  const currentTask = effectiveMessages.findLastIndex((message, index) =>
    message.role === "user" && effectiveUuids[index] !== activeBoundaryUuid && !isCompactSummaryMessage(message));
  const lastAssistant = effectiveMessages.findLastIndex((message) => message.role === "assistant");
  for (const [index, ref] of refs.entries()) {
    const uuid = effectiveUuids[index]!;
    const message = effectiveMessages[index]!;
    if (ref.uuid !== uuid || ref.kind !== (uuid === activeBoundaryUuid ? "summary" : "message")) {
      return "view refs do not match the ordered source view";
    }
    if (ref.status === "kept") {
      // 上一份摘要可以被保留：`from` 部分压缩保留锚点之前的前缀，那里的旧摘要不是本次
      // 被替换的历史，硬要求覆盖它会逼着每次压缩都重写整段历史。它仍按自己的边界位置
      // 出现在有效视图里；恢复时按有序引用重建，不会重复或错位。
      keptMessages.push(message);
    } else {
      if (index === currentTask || (index > lastAssistant && message.role === "tool")) {
        return "boundary covers the current task or an unconsumed tool result";
      }
      if (ref.status === "omitted") {
        if (uuid === activeBoundaryUuid) return "the previous summary was omitted";
        omittedMessages.push(message);
      } else {
        covered.push(uuid);
        coveredMessages.push(message);
      }
    }
  }
  // 摘要位置语义：
  //   - `before`（缺省）：摘要在最前面；
  //   - `after`：摘要前面是一段连续的 kept 前缀，后面是一段连续的 covered/omitted 段。
  // 被覆盖段之后还可以有 kept（被保护的当前任务）—— 用户点名的「从锚点开始总结」不会
  // 也不该把当前任务压掉。真正非法的是交替形状（保留、覆盖、保留、覆盖）：
  // 它说明用户指定的范围与可移除组不一致，硬压会悄悄改写范围。
  if (record.summaryPosition !== "after") {
    if (summaryAt !== 0) return "a before-summary must be the first view ref";
  } else {
    const head = record.viewRefs.slice(0, summaryAt);
    // 前缀必须全是 kept；其中的旧摘要（`ref.kind === "summary"`）也算「保留」，不覆盖它。
    if (head.length === 0 || head.some((ref) => ref.status !== "kept")) {
      return "an after-summary must follow a contiguous kept prefix";
    }
    // 摘要之后：先是连续的 covered/omitted，然后是连续的 kept；最多一个转折。
    let phase: "removing" | "kept" = "removing";
    let removed = 0;
    for (const ref of record.viewRefs.slice(summaryAt + 1)) {
      if (ref.status === "kept") {
        phase = "kept";
        continue;
      }
      if (phase === "kept") return "an after-summary must cover one contiguous run of messages";
      removed++;
    }
    if (removed === 0) return "an after-summary must cover at least one message";
  }
  if (covered.length === 0 || record.coverage.coveredCount !== covered.length ||
      record.coverage.keptCount !== keptMessages.length ||
      record.coverage.fromUuid !== covered[0] || record.coverage.toUuid !== covered.at(-1)) {
    return "coverage does not match the ordered view refs";
  }
  if (![keptMessages, coveredMessages, omittedMessages].every(hasCompleteToolPairs)) {
    return "view refs break a tool call / result pair";
  }
  if (record.postTokens < 0 || record.postTokens >= record.preTokens) return "boundary did not reduce the request";
  return undefined;
}

/**
 * 保留下来的消息必须工具配对完整。
 *
 * 这里不 import `context-compact.ts`：依赖方向要求 session 只认识 protocol 与 Node。
 * 判定规则单一但很短，留在本文件可以避免为了一个纯结构检查反转依赖。
 */
function hasCompleteToolPairs(messages: readonly Message[]): boolean {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "tool") return false;
    if (message.role !== "assistant" || message.tool_calls === undefined) continue;
    const ids = new Set<string>();
    for (const call of message.tool_calls) {
      if (ids.has(call.id)) return false;
      ids.add(call.id);
      const result = messages[index + 1];
      if (result?.role !== "tool" || result.tool_call_id !== call.id) return false;
      index++;
    }
  }
  return true;
}

function hasParentUuid(value: Record<string, unknown>): boolean {
  return value.parentUuid === null || typeof value.parentUuid === "string";
}

function isMessage(value: unknown): boolean {
  return isRecord(value) && typeof value.role === "string";
}

function isStep(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isCallIndex(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const KNOWN_TYPES = new Set([
  "session-created",
  "run-started",
  "assistant",
  "tool-started",
  "tool-result",
  "run-finished",
  "message",
  "microcompact",
  "compact_boundary",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ---------------------------------- 视图 ---------------------------------- */

function isMessageBearing(record: SessionRecord): record is MessageBearingRecord {
  return record.type === "run-started" || record.type === "assistant" ||
    record.type === "tool-result" || record.type === "message";
}

/**
 * 从记录重建有效视图。
 *
 * 消息链只认 parentUuid：不从时间戳猜顺序，也不按完成时间回灌。结构性问题（缺失父级、
 * 重复 UUID 冲突、环、分叉、中间缺工具结果）让 `recoverable=false` —— 调用方必须明确告诉用户，
 * 不能静默宣称「恢复完整」。尾行半截只影响最后一条，不阻止恢复。
 */
export function buildSessionView(
  parsed: ParsedSession,
  sessionId: string,
  options: {
    skipMicrocompact?: ReadonlySet<string>;
    /**
     * 这个会话自己的 JSONL 文件路径。
     *
     * 给了它，引用会话记录的 `sourceRef.path` 就必须指向它：一条清理只能引用**本会话**的
     * 原始记录，指向别的文件（另一个会话、被挪走的副本）时读回来的不是这段原文。
     */
    sessionFile?: string;
  } = {},
): SessionView {
  const diagnostics = [...parsed.diagnostics];
  const records = parsed.records;
  let recoverable = diagnostics.every((item) =>
    item.kind !== "invalid-line" && item.kind !== "duplicate-uuid" &&
    item.kind !== "unknown-record" && item.kind !== "schema-version");
  const created = records.find((record): record is SessionCreatedRecord => record.type === "session-created");

  // 记录必须属于本会话；混进别的 sessionId 是结构损坏，不能悄悄当成自己的历史。
  for (const record of records) {
    if (record.sessionId !== sessionId) {
      diagnostics.push({
        kind: "session-id-mismatch",
        detail: `record ${record.uuid} belongs to session ${record.sessionId}`,
      });
      recoverable = false;
      break;
    }
  }
  // 版本：只接受当前版本；更高版本不猜字段，更低版本也不猜（没有迁移实现）。
  for (const record of records) {
    if (record.schemaVersion !== SESSION_SCHEMA_VERSION) {
      diagnostics.push({
        kind: "schema-version",
        detail: `record ${record.uuid} has schemaVersion ${record.schemaVersion}; expected ${SESSION_SCHEMA_VERSION}`,
      });
      recoverable = false;
      break;
    }
  }

  // 消息链：按 uuid 索引，再沿 parentUuid 从末端回溯。
  const messageRecords = records.filter(isMessageBearing);
  const byUuid = new Map<string, MessageBearingRecord>();
  for (const record of messageRecords) {
    if (!byUuid.has(record.uuid)) byUuid.set(record.uuid, record);
  }
  const referencedParents = new Set<string>();
  for (const record of messageRecords) {
    if (record.parentUuid !== null) referencedParents.add(record.parentUuid);
  }
  const leaves = messageRecords.filter((record) => !referencedParents.has(record.uuid));
  let leaf: MessageBearingRecord | undefined = leaves[leaves.length - 1];

  if (leaves.length > 1) {
    diagnostics.push({
      kind: "branch",
      detail: `${leaves.length} message leaves found; using the last one in file order`,
    });
    recoverable = false;
  }

  // 从末端回溯到根；遇到缺失父级或环就停，并标成不可恢复。
  const chain: MessageBearingRecord[] = [];
  const visited = new Set<string>();
  let cursor = leaf;
  while (cursor !== undefined) {
    if (visited.has(cursor.uuid)) {
      diagnostics.push({ kind: "cycle", detail: `parentUuid cycle at ${cursor.uuid}` });
      recoverable = false;
      break;
    }
    visited.add(cursor.uuid);
    chain.push(cursor);
    if (cursor.parentUuid === null) break;
    const parent = byUuid.get(cursor.parentUuid);
    if (parent === undefined) {
      diagnostics.push({
        kind: "missing-parent",
        detail: `record ${cursor.uuid} points at missing parent ${cursor.parentUuid}`,
      });
      recoverable = false;
      break;
    }
    cursor = parent;
  }
  chain.reverse();

  // 工具身份：assistantUuid + callIndex。providerCallId 在同一批里唯一，但不承诺跨批唯一，
  // 所以不能单独当键；否则两批复用同一个 provider id 时，恢复会把结果配到错误的调用上。
  const assistantByUuid = new Map<string, AssistantRecord>();
  for (const record of records) {
    if (record.type === "assistant") assistantByUuid.set(record.uuid, record);
  }

  /** 校验一条工具记录引用的是真实 assistant 的合法调用；不合法记诊断并返回 undefined。 */
  const resolveToolRef = (
    record: ToolStartedRecord | ToolResultRecord,
  ): { assistant: AssistantRecord; providerCallId: string } | undefined => {
    const assistant = assistantByUuid.get(record.assistantUuid);
    if (assistant === undefined) {
      diagnostics.push({
        kind: "invalid-tool-ref",
        detail: `${record.type} ${record.uuid} references missing assistant ${record.assistantUuid}`,
      });
      recoverable = false;
      return undefined;
    }
    const call = assistant.message.tool_calls?.[record.callIndex];
    if (call === undefined) {
      diagnostics.push({
        kind: "invalid-tool-ref",
        detail: `${record.type} ${record.uuid} has callIndex ${record.callIndex} outside assistant ${assistant.uuid}`,
      });
      recoverable = false;
      return undefined;
    }
    if (call.id !== record.providerCallId) {
      diagnostics.push({
        kind: "invalid-tool-ref",
        detail: `${record.type} ${record.uuid} providerCallId "${record.providerCallId}" does not match assistant call "${call.id}"`,
      });
      recoverable = false;
      return undefined;
    }
    return { assistant, providerCallId: call.id };
  };

  const started = new Map<string, ToolStartedRecord>();
  for (const record of records) {
    if (record.type !== "tool-started") continue;
    if (resolveToolRef(record) === undefined) continue;
    const key = toolKey(record.assistantUuid, record.callIndex);
    if (started.has(key)) {
      diagnostics.push({ kind: "invalid-tool-ref", detail: `duplicate tool-started for ${key}` });
      recoverable = false;
      continue;
    }
    started.set(key, record);
  }
  const results = new Map<string, ToolResultRecord>();
  for (const record of records) {
    if (record.type !== "tool-result") continue;
    if (resolveToolRef(record) === undefined) continue;
    const key = toolKey(record.assistantUuid, record.callIndex);
    if (results.has(key)) {
      diagnostics.push({ kind: "invalid-tool-ref", detail: `duplicate tool-result for ${key}` });
      recoverable = false;
      continue;
    }
    results.set(key, record);
  }
  // 不经过工具执行的 tool 消息（补的 not run）也可能回答了某个调用；它们同样要带引用校验，
  // 否则一条指向不存在 assistant 的 message 会被当成「已结算」。
  const messageResults = new Map<string, MessageRecord>();
  for (const record of records) {
    if (record.type !== "message" || record.toolCallRef === undefined) continue;
    const assistant = assistantByUuid.get(record.toolCallRef.assistantUuid);
    const call = assistant?.message.tool_calls?.[record.toolCallRef.callIndex];
    if (assistant === undefined || call === undefined) {
      diagnostics.push({ kind: "invalid-tool-ref", detail: `message ${record.uuid} has an invalid toolCallRef` });
      recoverable = false;
      continue;
    }
    messageResults.set(toolKey(record.toolCallRef.assistantUuid, record.toolCallRef.callIndex), record);
  }

  /** 一次调用的恢复状态：真实结果 → completed；合成结果 → unknown/not-run；否则按 started 判定。 */
  const stateFor = (
    assistantUuid: string,
    callIndex: number,
  ): { state: RecoveredToolState; answered: boolean; outcome?: SessionToolOutcome } => {
    const key = toolKey(assistantUuid, callIndex);
    const result = results.get(key);
    if (result !== undefined) {
      if (result.synthetic === true && result.recoveryState !== undefined) {
        return { state: result.recoveryState, answered: true, outcome: result.outcome };
      }
      // executed=false 是宿主补的「没跑」，哪怕有结果记录也不能算 completed；
      // 否则恢复后会把一个从未执行的调用当成已完成。
      if (result.outcome.executed === false) {
        return { state: "not-run", answered: true, outcome: result.outcome };
      }
      return { state: "completed", answered: true, outcome: result.outcome };
    }
    const message = messageResults.get(key);
    if (message !== undefined) {
      // 没有结构化 outcome 的旧消息不能假定它跑过；只有明确 executed=true 才算 completed。
      const executed = message.outcome?.executed === true;
      return {
        state: executed ? "completed" : "not-run",
        answered: true,
        ...(message.outcome === undefined ? {} : { outcome: message.outcome }),
      };
    }
    if (started.has(key)) return { state: "unknown", answered: false };
    return { state: "not-run", answered: false };
  };

  const runs: RecoveredRun[] = [];
  const runOrder: string[] = [];
  const runsById = new Map<string, RecoveredRun>();
  for (const record of chain) {
    if (record.type === "run-started") {
      if (!runsById.has(record.runId)) {
        runOrder.push(record.runId);
        runsById.set(record.runId, {
          runId: record.runId,
          task: record.message.content ?? "",
          status: "incomplete",
          tools: [],
        });
      }
    }
    if (record.type === "assistant") {
      // assistant 必须属于一个已开始的 Run；指向不存在的 Run 是结构损坏。
      const run = runsById.get(record.runId);
      if (run === undefined) {
        diagnostics.push({
          kind: "missing-parent",
          detail: `assistant ${record.uuid} references unknown run ${record.runId}`,
        });
        recoverable = false;
        continue;
      }
      const calls = record.message.tool_calls ?? [];
      for (let callIndex = 0; callIndex < calls.length; callIndex++) {
        const { state, answered, outcome } = stateFor(record.uuid, callIndex);
        run.tools.push({
          assistantUuid: record.uuid,
          callIndex,
          providerCallId: calls[callIndex].id,
          state,
          answered,
          ...(outcome === undefined ? {} : { outcome }),
        });
      }
    }
  }
  for (const record of records) {
    if (record.type === "run-finished") {
      const run = runsById.get(record.runId);
      if (run !== undefined) run.status = record.status;
    }
  }
  for (const runId of runOrder) runs.push(runsById.get(runId) as RecoveredRun);

  // 链中间缺工具结果：assistant 的 tool_calls 没有被任何后续记录回答。
  // 这不是「可以靠合成补一条」的场景 —— 后面的历史已经接上了，插进去会改写真实顺序。
  // 尾部缺失才是崩溃的典型形态，由 `buildRecoveryRecords()` 补写并明确标注。
  for (let index = 0; index < chain.length; index++) {
    const record = chain[index];
    if (record.type !== "assistant") continue;
    const calls = record.message.tool_calls ?? [];
    const missing = calls.map((_, callIndex) => callIndex).filter((callIndex) => {
      const key = toolKey(record.uuid, callIndex);
      return !results.has(key) && !messageResults.has(key);
    });
    if (missing.length === 0) continue;
    // 「尾部」指这条 assistant 之后没有任何新的 assistant / 用户消息：
    // 只有它自己那批（部分结算的）tool 结果。这样的未结算调用属于崩溃形态，由恢复补写。
    const isTail = chain.slice(index + 1).every((later) => {
      if (later.type === "tool-result") return later.assistantUuid === record.uuid;
      if (later.type === "message" && later.toolCallRef !== undefined) {
        return later.toolCallRef.assistantUuid === record.uuid;
      }
      return false;
    });
    if (!isTail) {
      diagnostics.push({
        kind: "missing-tool-result",
        detail: `assistant ${record.uuid} has ${missing.length} tool call(s) without a result in the middle of history`,
      });
      recoverable = false;
    }
  }

  // 物理日志顺序 ≠ 模型消息顺序。tool-result 按实际结算顺序追加（后完成的写在后面），
  // 但模型必须按 assistant 的原始 callIndex 看到工具消息。这里按真实身份重建：
  // assistant 之后紧跟它自己的 tool 消息，顺序固定为 callIndex 0..n-1；
  // 部分结算只放已结算的那几条，合成恢复结果同样按身份归位。
  const toolRecordFor = (assistantUuid: string, callIndex: number): ToolResultRecord | MessageRecord | undefined =>
    results.get(toolKey(assistantUuid, callIndex)) ?? messageResults.get(toolKey(assistantUuid, callIndex));
  const messages: Message[] = [];
  const messageUuids: string[] = [];
  const toolResults: RecoveredToolResult[] = [];
  /** 每条记录在文件里的位置；Microcompact 校验「它看见的那版历史在它之前」。 */
  const recordOrder = new Map<string, number>();
  for (const [index, record] of records.entries()) {
    if (!recordOrder.has(record.uuid)) recordOrder.set(record.uuid, index);
  }
  /**
   * `lastMessageBefore[i]`：下标小于 i 的记录里，最后一条**消息记录**的 uuid。
   *
   * Microcompact 的 `sourceLeafUuid` 是写入时的 `leafUuid` —— 当时消息链的真实末端。
   * 只校验「这条记录存在且在前」不够：随便挑一条更早的消息也能通过，但那样记录描述的
   * 是另一版历史。这里按文件顺序还原「写下它时末端是谁」。
   */
  const lastMessageBefore: Array<string | null> = new Array(records.length).fill(null);
  {
    let last: string | null = null;
    for (const [index, record] of records.entries()) {
      lastMessageBefore[index] = last;
      if (isMessageBearing(record)) last = record.uuid;
    }
  }
  for (const record of chain) {
    if (record.type === "assistant") {
      messages.push(structuredClone(record.message));
      messageUuids.push(record.uuid);
      const calls = record.message.tool_calls ?? [];
      for (let callIndex = 0; callIndex < calls.length; callIndex++) {
        const toolRecord = toolRecordFor(record.uuid, callIndex);
        if (toolRecord === undefined) continue;
        const messageIndex = messages.length;
        messages.push(structuredClone(toolRecord.message));
        messageUuids.push(toolRecord.uuid);
        const info = stateFor(record.uuid, callIndex);
        toolResults.push({
          messageIndex,
          resultUuid: toolRecord.uuid,
          assistantUuid: record.uuid,
          callIndex,
          toolName: calls[callIndex]!.function.name,
          state: info.state,
          isError: info.outcome?.isError === true,
          waiting: info.outcome?.isWaiting === true,
          cleanupUnverified: info.outcome?.cleanupUnverified === true,
          // 原始正文长度来自记录本身，不来自当前视图：恢复后的正文可能已是预览，
          // 拿它当「原文长度」会让「这条是否已被清理」永远判断成否。
          originalChars: String(toolRecord.message.content ?? "").length,
          cleared: false,
        });
      }
      continue;
    }
    if (record.type === "tool-result") {
      // 已在上面的 assistant 分支里按 callIndex 归位；这里只跳过。
      continue;
    }
    if (record.type === "message" && record.toolCallRef !== undefined) {
      // 带工具引用的补写消息同样归位到 assistant 之后；没有引用的普通消息按原顺序保留。
      continue;
    }
    messages.push(structuredClone(record.message));
    messageUuids.push(record.uuid);
  }

  // 按文件顺序重放派生记录：Microcompact 改正文，compact_boundary 标记覆盖范围。
  // 一条派生记录要么整条生效、要么整条跳过，绝不部分应用 —— 部分应用会得到一份既不是
  // 提交前、也不是提交后的视图，而且没人能解释它是怎么来的。
  //
  // 消息链本身已经按 parentUuid 完整重建，包含边界提交后才追加的新消息。边界只把
  // 「写下它时已存在、且被 covered 引用」的消息移出有效视图，并插入摘要；因此不会把
  // 边界之后的新历史一起丢掉。
  const clearedByUuid = new Map<string, RecoveredClearedResult>();
  const toolResultsSnapshot = [...toolResults];
  // 必须在有效视图裁剪前从已验证的原始工具配对重建；未执行、合成与失败结果不能冒充成功。
  const recoveryTools: NonNullable<SessionView["recoveryTools"]> = [];
  const recoveredFiles = new Set<string>();
  let recoveredTodo = false;
  let recoveredReports = 0;
  for (const item of [...toolResultsSnapshot].reverse()) {
    if (item.state !== "completed" || item.isError || item.cleanupUnverified) continue;
    const owner = byUuid.get(item.assistantUuid);
    const record = byUuid.get(item.resultUuid);
    if (owner?.type !== "assistant" || record?.type !== "tool-result" ||
        record.synthetic === true || record.outcome.executed !== true) continue;
    const call = owner.message.tool_calls?.[item.callIndex];
    const result = record.message.content;
    if (call === undefined || typeof result !== "string") continue;
    if (item.toolName === "todo_write" && !recoveredTodo) {
      recoveredTodo = true; // 清空也是最新状态，绝不能复活更早的清单。
      recoveryTools.push({ call, result, resultUuid: item.resultUuid });
    } else if (item.toolName === "read" && recoveredFiles.size < 10) {
      const evidence = record.outcome.readEvidence;
      if (evidence === undefined || typeof evidence.file !== "string" || typeof evidence.version !== "string" ||
          typeof evidence.range !== "string" || recoveredFiles.has(evidence.file)) continue;
      recoveredFiles.add(evidence.file);
      recoveryTools.push({ call, result, resultUuid: item.resultUuid, readEvidence: evidence });
    } else if (item.toolName === "run_subagent" && recoveredReports < 5 && result.startsWith("[Subagent completed]")) {
      recoveredReports++;
      recoveryTools.push({ call, result, resultUuid: item.resultUuid });
    }
  }
  recoveryTools.reverse();
  const baseIndexByUuid = new Map(messageUuids.map((uuid, index) => [uuid, index]));
  const removedUuids = new Set<string>();
  /** 边界 UUID → 摘要承载消息。`from` 部分压缩允许旧摘要和当前摘要同时有效。 */
  const summaryMessages = new Map<string, Message>();
  /**
   * 边界 UUID → 摘要后面的第一条保留消息 UUID（null = 有效视图末尾）。
   *
   * 位置不存一个会漂移的「第几条」：后续压缩会删消息，计数就失效了。
   * 锚在同一条真实消息上，删除只可能让锚点消失（那时摘要落在末尾），
   * 不会把摘要搬到错误的前缀后面。位置完全由该边界自己 `viewRefs` 的顺序推导。
   */
  const summaryAnchors = new Map<string, string | null>();
  let activeBoundaryUuid: string | null = null;
  let recoveredBoundary: RestoredCompactBoundary | undefined;

  /**
   * 用物理顺序确定可见范围，用模型顺序排列消息。
   *
   * 有效视图 = 保留的原始消息 + 按各自边界记录位置插入的摘要承载消息。
   * 位置不是「摘要总在第一条」：`from` 压缩会把摘要放在保留前缀之后，此时旧摘要
   * 和当前摘要可以同时有效，各自按自己边界记录的锚点落位。
   */
  const currentView = (before: number): { uuids: string[]; messages: Message[] } => {
    const kept: { uuid: string; message: Message }[] = [];
    for (const [index, uuid] of messageUuids.entries()) {
      if (removedUuids.has(uuid) || recordOrder.get(uuid)! >= before) continue;
      kept.push({ uuid, message: messages[index]! });
    }
    const uuids: string[] = [];
    const viewMessages: Message[] = [];
    // 每条摘要插在它的锚点消息之前；锚点已不在有效视图时落到末尾。
    const insertions = new Map<number, string[]>();
    for (const [uuid, anchor] of summaryAnchors) {
      const message = summaryMessages.get(uuid);
      if (message === undefined) continue;
      const at = anchor === null ? kept.length : kept.findIndex((item) => item.uuid === anchor);
      const position = at < 0 ? kept.length : at;
      const list = insertions.get(position) ?? [];
      list.push(uuid);
      insertions.set(position, list);
    }
    for (let index = 0; index <= kept.length; index++) {
      for (const uuid of insertions.get(index) ?? []) {
        uuids.push(uuid);
        viewMessages.push(summaryMessages.get(uuid)!);
      }
      const item = kept[index];
      if (item === undefined) continue;
      uuids.push(item.uuid);
      viewMessages.push(item.message);
    }
    return { uuids, messages: viewMessages };
  };

  for (const record of records) {
    if (record.type === "microcompact") {
      if (options.skipMicrocompact?.has(record.uuid) === true) {
        diagnostics.push({
          kind: "invalid-microcompact-ref",
          detail: `microcompact ${record.uuid} was not applied: its archived original is missing`,
        });
        continue;
      }
      const effectiveToolResults = toolResultsSnapshot
        .filter((item) => !removedUuids.has(item.resultUuid))
        .map((item) => ({
          ...item,
          messageIndex: baseIndexByUuid.get(item.resultUuid) ?? item.messageIndex,
        }));
      const problem = validateMicrocompactRecord(
        record, recordOrder, lastMessageBefore, effectiveToolResults, activeBoundaryUuid, options.sessionFile);
      if (problem !== undefined) {
        diagnostics.push({
          kind: "invalid-microcompact-ref",
          detail: `microcompact ${record.uuid} was not applied: ${problem}`,
        });
        continue;
      }
      for (const cleared of record.clearedResults) {
        const index = baseIndexByUuid.get(cleared.resultUuid);
        if (index === undefined || removedUuids.has(cleared.resultUuid)) continue;
        const target = toolResultsSnapshot.find((item) =>
          item.resultUuid === cleared.resultUuid && !removedUuids.has(item.resultUuid));
        if (target === undefined) continue;
        messages[index] = {
          ...messages[index]!,
          content: cleared.replacement,
        };
        target.cleared = true;
        if (cleared.sourceRef !== undefined) target.sourceRef = { ...cleared.sourceRef };
        clearedByUuid.set(cleared.resultUuid, {
          resultUuid: cleared.resultUuid,
          messageIndex: index,
          replacement: cleared.replacement,
          ...(cleared.sourceRef === undefined ? {} : { sourceRef: { ...cleared.sourceRef } }),
        });
      }
      continue;
    }
    if (record.type !== "compact_boundary") continue;

    const view = currentView(recordOrder.get(record.uuid)!);
    const problem = validateCompactBoundaryRecord(
      record, recordOrder, lastMessageBefore, view.messages, view.uuids, activeBoundaryUuid);
    if (problem !== undefined) {
      diagnostics.push({
        kind: "invalid-compact-boundary",
        detail: `compact_boundary ${record.uuid} was not applied: ${problem}`,
      });
      continue;
    }
    // 校验通过才改有效视图：covered 的消息（含上一份摘要）退出视图，
    // 新摘要按它在 viewRefs 里的位置成为有效视图的一部分。原始记录仍在 JSONL 里，一字未改。
    for (const ref of record.viewRefs) {
      if (ref.status !== "kept") {
        removedUuids.add(ref.uuid);
        // 被覆盖的旧摘要不再出现在有效视图里。
        summaryMessages.delete(ref.uuid);
        summaryAnchors.delete(ref.uuid);
      }
    }
    // 摘要落在 `summaryIndexFromViewRefs` 推出的位置：它前面那条 kept 引用就是锚点。
    const summaryAt = summaryIndexFromViewRefs(record.viewRefs, record.uuid);
    const keptRefs = record.viewRefs.filter((ref) => ref.status === "kept" && ref.uuid !== record.uuid);
    summaryMessages.set(record.uuid, compactSummaryMessage(record.summary));
    // 锚点是摘要之后的第一条 kept 原始消息；没有就落到视图末尾。
    const anchor = keptRefs[summaryAt]?.uuid ?? null;
    summaryAnchors.set(record.uuid, anchor);
    activeBoundaryUuid = record.uuid;
    recoveredBoundary = {
      uuid: record.uuid,
      summary: record.summary,
      summaryMessageIndex: 0,
      previousBoundaryUuid: record.previousBoundaryUuid,
      viewRefs: record.viewRefs.map((item) => ({ ...item })),
    };
  }

  // 边界过滤后的最终视图：工具结果与清理项的下标都要重算，否则恢复后的 Microcompact
  // 会按旧下标改错消息。
  const finalView = currentView(records.length);
  messages.length = 0;
  messages.push(...finalView.messages);
  messageUuids.length = 0;
  messageUuids.push(...finalView.uuids);
  const finalIndexByUuid = new Map(messageUuids.map((uuid, index) => [uuid, index]));
  toolResults.length = 0;
  for (const item of toolResultsSnapshot) {
    if (removedUuids.has(item.resultUuid)) continue;
    const index = finalIndexByUuid.get(item.resultUuid);
    if (index === undefined) continue;
    toolResults.push({ ...item, messageIndex: index });
  }
  clearedByUuid.forEach((entry, uuid) => {
    const index = finalIndexByUuid.get(uuid);
    if (index === undefined) clearedByUuid.delete(uuid);
    else clearedByUuid.set(uuid, { ...entry, messageIndex: index });
  });
  if (recoveredBoundary !== undefined) {
    recoveredBoundary.summaryMessageIndex = messageUuids.indexOf(recoveredBoundary.uuid);
  }
  const clearedResults = [...clearedByUuid.values()];

  // 一条工具结果「被消费」当且仅当它之后出现过 assistant 记录：assistant 只在一次**成功**
  // 业务响应之后写入，而那次响应必然带着之前的所有结果。所以「之后没有 assistant」的结果
  // 模型还没读过 —— 哪怕它后面还跟着下一轮的 run-started 也一样（请求发了但没成功）。
  //
  // 不能只看「尾部是不是全是 tool 消息」：崩溃可能停在「工具结果已落盘、下一轮 run-started
  // 已写入、请求还没成功」，尾部会是 tool + user，按角色判断会把这些结果误标成已消费。
  let lastAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "assistant") {
      lastAssistantIndex = index;
      break;
    }
  }
  const unconsumedResultUuids = toolResults
    .filter((item) => item.messageIndex > lastAssistantIndex)
    .map((item) => item.resultUuid);

  const tailAssistant = [...chain].reverse().find((record) => record.type === "assistant");
  return {
    sessionId,
    ...(created === undefined ? {} : { created }),
    ...(recoveredBoundary === undefined ? {} : { compactBoundary: recoveredBoundary }),
    messages,
    messageUuids,
    leafUuid: chain.length === 0 ? null : chain[chain.length - 1].uuid,
    tailAssistantUuid: tailAssistant?.uuid ?? null,
    runs,
    toolResults,
    ...(recoveryTools.length === 0 ? {} : { recoveryTools }),
    clearedResults,
    unconsumedResultUuids,
    diagnostics,
    tornTail: parsed.tornTail,
    recoverable,
  };
}

/**
 * 校验一条 Microcompact 记录能否整体生效；返回问题描述，合格返回 undefined。
 *
 * 五件事必须同时成立，否则整条记录跳过（不做部分应用）：
 *   1. 它看见的历史版本（`sourceLeafUuid`）必须是**写下它时消息链的真实末端**，不能只是
 *      「某条更早的消息」—— 后者说明记录描述的是另一版历史，重放出来的视图没人能解释；
 *   2. `activeBoundaryUuid` 与当前一致：D1 没有压缩边界，只接受 null；将来出现边界时，
 *      指向不存在的边界说明它作用于另一版有效视图；
 *   3. 每条结果引用都指向真实存在、且仍在有效视图里的 tool 消息；
 *   4. 同一批次内没有重复引用同一个结果（一条记录对同一结果只能有一个版本）；
 *   5. 原文引用若写明了 `recordUuid`，它必须指回**本会话文件**里被清理的那条结果，
 *      且声明的长度必须等于那条记录的正文长度 —— 否则预览里的路径指向别处，
 *      或「省略了多少」是编的。
 */
function validateMicrocompactRecord(
  record: MicrocompactRecord,
  recordOrder: ReadonlyMap<string, number>,
  lastMessageBefore: readonly (string | null)[],
  toolResults: readonly RecoveredToolResult[],
  activeBoundaryUuid: string | null,
  sessionFile?: string,
): string | undefined {
  if (record.activeBoundaryUuid !== activeBoundaryUuid) {
    return `it was written against boundary ${record.activeBoundaryUuid ?? "null"}, ` +
      `but the active boundary is ${activeBoundaryUuid ?? "null"}`;
  }
  if (record.clearedResults.length === 0) return "it has no cleared results";
  const order = recordOrder.get(record.uuid);
  if (order !== undefined) {
    // 写入时的 leaf 就是那一刻消息链的末端；必须与文件顺序还原出来的一致。
    const expectedLeaf = lastMessageBefore[order] ?? null;
    if (record.sourceLeafUuid !== expectedLeaf) {
      return `its source leaf ${record.sourceLeafUuid ?? "null"} is not the history leaf ` +
        `${expectedLeaf ?? "null"} at the time it was written`;
    }
  }
  const seen = new Set<string>();
  for (const cleared of record.clearedResults) {
    if (seen.has(cleared.resultUuid)) return `it clears result ${cleared.resultUuid} more than once`;
    seen.add(cleared.resultUuid);
    const target = toolResults.find((item) => item.resultUuid === cleared.resultUuid);
    if (target === undefined) {
      return `it references unknown tool result ${cleared.resultUuid}`;
    }
    // 记录只能清理它写下之前就存在的消息：引用之后才追加的结果，说明它作用于另一版视图。
    const targetOrder = recordOrder.get(cleared.resultUuid);
    if (order !== undefined && targetOrder !== undefined && targetOrder > order) {
      return `it clears result ${cleared.resultUuid}, which appears after the record itself`;
    }
    // 引用会话 JSONL 原文时，路径与记录身份必须自洽：路径必须是本会话文件，同一 UUID
    // 必须指回它自己那条记录，且声明的长度必须等于那条记录的正文长度。
    if (cleared.sourceRef?.recordUuid !== undefined) {
      if (cleared.sourceRef.recordUuid !== cleared.resultUuid) {
        return `its source reference for ${cleared.resultUuid} points at a different record`;
      }
      if (sessionFile !== undefined && !samePath(cleared.sourceRef.path, sessionFile)) {
        return `its source reference for ${cleared.resultUuid} points outside this session file`;
      }
      if (cleared.sourceRef.chars !== target.originalChars) {
        return `its source reference for ${cleared.resultUuid} declares ${cleared.sourceRef.chars} chars, ` +
          `but the record holds ${target.originalChars}`;
      }
    }
  }
  return undefined;
}

/**
 * 两个路径是否指同一个文件。
 *
 * 只做「规范化后逐字比较」：会话文件路径由同一个 `path.join(directory, id + ".jsonl")`
 * 生成，写进记录和恢复时读到的应当逐字相同；Windows 大小写不敏感，统一小写再比。
 * 不做 realpath —— 恢复时文件可能已经被挪走，解析失败会把一条合法记录判成非法。
 */
function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

/** 工具调用的稳定键：assistantUuid + callIndex；provider id 可能重复，不能单独用。 */
export function toolKey(assistantUuid: string, callIndex: number): string {
  return `${assistantUuid}#${callIndex}`;
}

/**
 * 为中断 Run 的尾部缺失调用生成恢复记录。
 *
 * 规则：
 *   - 只处理「链尾就是这条 assistant」的崩溃形态；尾部是 run-started（模型还没回复）时
 *     最后一条 assistant 属于上一轮，绝不能把上一轮已经结算的调用重新补成 not run。
 *   - 身份用真实 `assistantUuid + callIndex`，不用 provider id，也不再用派生 UUID 兜底。
 *   - 已 started 的调用补成 `unknown`，没 started 的补成 `not-run`；两者都带 `recoveryState`，
 *     恢复视图据此保持原状态，不会因为「有记录」就误判成 completed。
 *   - UUID 由 sessionId + assistantUuid + callIndex 确定性派生：重复 resume 得到同一条记录，
 *     写入时被 UUID 去重，不会重复补记。
 */
export function buildRecoveryRecords(view: SessionView, now = new Date()): ToolResultRecord[] {
  const assistantUuid = view.tailAssistantUuid;
  if (assistantUuid === null) return [];
  const assistantIndex = view.messageUuids.lastIndexOf(assistantUuid);
  if (assistantIndex === -1) return [];
  const assistant = view.messages[assistantIndex];
  const calls = assistant.tool_calls ?? [];
  if (calls.length === 0) return [];
  // 这条 assistant 之后只允许出现它自己的 tool 消息（部分结算）；一旦出现新的用户消息或
  // 新的 assistant，说明崩溃发生在这批之外，不能把旧批次补成 not run。
  const callIds = new Set(calls.map((call) => call.id));
  const trailing = view.messages.slice(assistantIndex + 1);
  if (!trailing.every((message) => message.role === "tool" && callIds.has(message.tool_call_id ?? ""))) {
    return [];
  }
  const run = view.runs[view.runs.length - 1];
  const runId = run?.runId ?? "";
  const records: ToolResultRecord[] = [];
  let parentUuid = view.leafUuid;
  for (let callIndex = 0; callIndex < calls.length; callIndex++) {
    const tool = run?.tools.find((item) => item.assistantUuid === assistantUuid && item.callIndex === callIndex);
    // 已经有结果记录（真实或此前补写的合成结果）就跳过；不能按 state 判断 ——
    // unknown/not-run 的合成结果本身就是「已结算」，按 state 会把它们重复补写。
    if (tool?.answered === true) continue;
    const state: "unknown" | "not-run" = tool?.state === "unknown" ? "unknown" : "not-run";
    const content = state === "unknown"
      ? "ERROR: tool result unknown: the process stopped after this tool started; it was not re-executed"
      : "ERROR: not run: the process stopped before this tool started; it was not re-executed";
    const uuid = derivedUuid(`${view.sessionId}:${assistantUuid}:${callIndex}:recovery`);
    records.push({
      schemaVersion: SESSION_SCHEMA_VERSION,
      type: "tool-result",
      uuid,
      sessionId: view.sessionId,
      timestamp: now.toISOString(),
      runId,
      step: 0,
      assistantUuid,
      callIndex,
      providerCallId: calls[callIndex].id,
      message: { role: "tool", tool_call_id: calls[callIndex].id, content },
      outcome: { executed: state === "unknown", isError: true, cleanupUnverified: false },
      parentUuid,
      synthetic: true,
      recoveryState: state,
    });
    parentUuid = uuid;
  }
  return records;
}

/** 从任意字符串派生一个稳定的 UUID 形状（v5 风格布局，内容哈希）。 */
export function derivedUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 生成一条新记录的公共字段；`uuid` 可由调用方指定（恢复记录与微压缩记录用确定性值）。
 *
 * `uuid` 显式标成 `string`：默认值 `randomUUID()` 的类型是模板字面量形状，
 * 不标注的话，传入确定性派生的 UUID 会被类型系统拒绝。
 */
export function baseRecord(
  sessionId: string,
  type: SessionRecord["type"],
  now = new Date(),
  uuid: string = randomUUID(),
): BaseRecord {
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    type,
    uuid,
    sessionId,
    timestamp: now.toISOString(),
  };
}
