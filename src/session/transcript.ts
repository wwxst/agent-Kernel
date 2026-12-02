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
 *     `ToolResultRecord` / `RunFinishedRecord` / `MessageRecord`，共用 `BaseRecord`。
 *   - `JsonlWriter`：按文件 FIFO 串行 drain；关键记录立即 drain 并 fsync 后才 resolve。
 *   - `readSessionRecords()`：逐行解析，返回有效记录、诊断与「尾行是否半截」。
 *   - `buildSessionView()`：按 parentUuid 重建消息链、Run 状态与工具状态；结构性问题让 `recoverable=false`。
 *   - `buildRecoveryRecords()`：为中断 Run 的尾部缺失工具调用生成确定性的恢复结果记录。
 *
 * 模块关系：只依赖 `protocol/types.ts` 的 `Message` 与 `protocol/session.ts` 的形状；被 `session.ts` 使用。
 * 不 import core / memory / tools / model / ui。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import type { Message } from "../protocol/types.ts";
import type { SessionToolOutcome, SessionUsage } from "../protocol/session.ts";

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
  /** 由恢复流程补写的「unknown / not run」结果；不是工具真实返回的。 */
  synthetic?: boolean;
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
  synthetic?: boolean;
}

export type SessionRecord =
  | SessionCreatedRecord
  | RunStartedRecord
  | AssistantRecord
  | ToolStartedRecord
  | ToolResultRecord
  | RunFinishedRecord
  | MessageRecord;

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
    | "schema-version";
  line?: number;
  detail: string;
}

/** 一次工具调用在恢复视图里的状态。 */
export type RecoveredToolState = "completed" | "unknown" | "not-run";

export interface RecoveredToolCall {
  callIndex: number;
  providerCallId: string;
  /** 真实 assistant UUID（来自 tool-started）；恢复补写时优先用它。 */
  assistantUuid?: string;
  state: RecoveredToolState;
  outcome?: SessionToolOutcome;
}

export interface RecoveredRun {
  runId: string;
  task: string;
  status: "completed" | "failed" | "cancelled" | "incomplete";
  tools: RecoveredToolCall[];
}

export interface SessionView {
  sessionId: string;
  created?: SessionCreatedRecord;
  /** 原始消息链，按 parentUuid 顺序；不含恢复时补写的合成记录。 */
  messages: Message[];
  leafUuid: string | null;
  runs: RecoveredRun[];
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
 */
export class JsonlWriter {
  private readonly file: string;
  private readonly batchDelayMs: number;
  private queue: PendingWrite[] = [];
  private handle: FileHandle | undefined;
  private timer: NodeJS.Timeout | undefined;
  private draining = false;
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
   * 已知边界：整份文件读入内存；会话文件是本机历史，规模由使用量决定，暂不做分块扫描。
   */
  static async truncateTornTail(file: string): Promise<void> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (text === "" || text.endsWith("\n")) return;
    const cut = text.lastIndexOf("\n") + 1;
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
    await this.handle?.sync();
  }

  /** 停止接收新写入，排空队列后关闭文件。重复调用是 no-op。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.drain();
    const handle = this.handle;
    this.handle = undefined;
    if (handle !== undefined) await handle.close();
  }

  /** 当前是否已经进入不可写状态。 */
  get failed(): boolean {
    return this.failure !== undefined;
  }

  private schedule(delay: number): void {
    if (this.draining || this.closed) return;
    if (this.timer !== undefined) {
      if (delay > 0) return;
      // 关键记录不能被已经排好的普通批次拖住：清空旧定时器，立刻 drain。
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    // 0 也走 setTimeout(0)：保持「入队 → 事件循环下一轮 drain」的一致时序。
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, delay);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0);
        const needsSync = batch.some((entry) => entry.critical);
        try {
          const handle = this.handle;
          if (handle === undefined) throw new Error("session writer is not open");
          await handle.write(batch.map((entry) => entry.line).join(""));
          if (needsSync) await handle.sync();
          for (const entry of batch) entry.resolve();
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          this.failure = failure;
          for (const entry of batch) entry.reject(failure);
          for (const entry of this.queue.splice(0)) entry.reject(failure);
          return;
        }
      }
    } finally {
      this.draining = false;
      // drain 期间新入队的记录：再排一次，避免它们等下一次 append 才被写。
      if (this.queue.length > 0 && !this.closed && this.failure === undefined) {
        this.schedule(this.batchDelayMs);
      }
    }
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
      if (previous !== serialized) {
        diagnostics.push({
          kind: "duplicate-uuid",
          line,
          detail: `uuid ${record.uuid} appears twice with different content`,
        });
      }
      // 内容一致：同一条逻辑记录，保留第一次即可。
      return;
    }
    seen.set(record.uuid, serialized);
    records.push(record);
  }
}

/** 最小形状校验：未知 type 只记诊断并跳过，不当作损坏。 */
function tryParseRecord(raw: string): SessionRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.uuid !== "string" || value.uuid === "") return undefined;
  if (typeof value.sessionId !== "string" || value.sessionId === "") return undefined;
  if (typeof value.type !== "string") return undefined;
  if (typeof value.schemaVersion !== "number") return undefined;
  if (typeof value.timestamp !== "string") return undefined;
  if (!KNOWN_TYPES.has(value.type)) return undefined;
  return value as unknown as SessionRecord;
}

const KNOWN_TYPES = new Set([
  "session-created",
  "run-started",
  "assistant",
  "tool-started",
  "tool-result",
  "run-finished",
  "message",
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
export function buildSessionView(parsed: ParsedSession, sessionId: string): SessionView {
  const diagnostics = [...parsed.diagnostics];
  const records = parsed.records;
  let recoverable = diagnostics.every((item) =>
    item.kind !== "invalid-line" && item.kind !== "duplicate-uuid" &&
    item.kind !== "unknown-record" && item.kind !== "schema-version");
  const created = records.find((record): record is SessionCreatedRecord => record.type === "session-created");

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

  // 工具状态：assistantUuid + callIndex 是稳定身份，不依赖 provider id。
  const results = new Map<string, ToolResultRecord>();
  for (const record of records) {
    if (record.type === "tool-result") {
      results.set(toolKey(record.assistantUuid, record.callIndex), record);
    }
  }
  const started = new Map<string, ToolStartedRecord>();
  for (const record of records) {
    if (record.type === "tool-started") {
      started.set(toolKey(record.assistantUuid, record.callIndex), record);
    }
  }
  // 不经过工具执行的 tool 消息（补的 not run）也可能回答了某个调用；它们同样是有效结果，
  // 否则恢复时会把一条已经明确「没跑」的调用误判成 unknown。
  const syntheticResults = new Map<string, MessageRecord>();
  for (const record of records) {
    if (record.type === "message" && record.toolCallRef !== undefined) {
      syntheticResults.set(toolKey(record.toolCallRef.assistantUuid, record.toolCallRef.callIndex), record);
    }
  }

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
      const run = runsById.get(record.runId);
      if (run === undefined) continue;
      const calls = record.message.tool_calls ?? [];
      for (let callIndex = 0; callIndex < calls.length; callIndex++) {
        const key = toolKey(record.uuid, callIndex);
        // 恢复补写的合成结果用派生的 assistantUuid；第二次 resume 必须认出它已经结算。
        const derivedKey = derivedUuid(`${sessionId}:assistant:${(record.message.tool_calls ?? []).map((c) => c.id).join(",")}`) + `#${callIndex}`;
        const result = results.get(key) ?? (results.has(derivedKey) ? results.get(derivedKey) : undefined);
        const synthetic = syntheticResults.get(key);
        if (result !== undefined) {
          run.tools.push({
            callIndex,
            providerCallId: calls[callIndex].id,
            ...(started.get(key) === undefined ? {} : { assistantUuid: (started.get(key) as ToolStartedRecord).assistantUuid }),
            state: "completed",
            outcome: result.outcome,
          });
        } else if (synthetic !== undefined) {
          run.tools.push({
            callIndex,
            providerCallId: calls[callIndex].id,
            ...(started.get(key) === undefined ? {} : { assistantUuid: (started.get(key) as ToolStartedRecord).assistantUuid }),
            state: "completed",
            outcome: { executed: false, isError: true, cleanupUnverified: false },
          });
        } else if (started.has(key)) {
          run.tools.push({
            callIndex,
            providerCallId: calls[callIndex].id,
            assistantUuid: (started.get(key) as ToolStartedRecord).assistantUuid,
            state: "unknown",
          });
        } else {
          run.tools.push({ callIndex, providerCallId: calls[callIndex].id, state: "not-run" });
        }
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

  // 链中间缺工具结果：assistant 的 tool_calls 没有被后续 tool 消息回答。
  // 这不是「可以靠合成补一条」的场景 —— 后面的历史已经接上了，插进去会改写真实顺序。
  // 尾部缺失才是崩溃的典型形态，由 `buildRecoveryRecords()` 补写并明确标注。
  const answered = new Set<string>();
  for (const record of chain) {
    if (record.type === "tool-result") {
      // 合成结果也存了真实的 assistantUuid（或派生值），这个键本身就足够匹配第二次 resume。
      answered.add(toolKey(record.assistantUuid, record.callIndex));
    }
    if (record.type === "message" && record.toolCallRef !== undefined) {
      answered.add(toolKey(record.toolCallRef.assistantUuid, record.toolCallRef.callIndex));
    }
  }
  for (let index = 0; index < chain.length; index++) {
    const record = chain[index];
    if (record.type !== "assistant") continue;
    const calls = record.message.tool_calls ?? [];
    const derivedAssistant = derivedUuid(`${sessionId}:assistant:${calls.map((call) => call.id).join(",")}`);
    const missing = calls.map((_, callIndex) => callIndex).filter((callIndex) =>
      !answered.has(toolKey(record.uuid, callIndex)) &&
      !answered.has(`${derivedAssistant}#${callIndex}`));
    if (missing.length === 0) continue;
    // tool-started 不是消息，它不在 chain 里；但它明确说明「工具可能已经产生副作用」，
    // 尾部带 started 的 assistant 属于可恢复的崩溃形态，留给 buildRecoveryRecords 处理。
    const hasStarted = missing.some((callIndex) => started.has(toolKey(record.uuid, callIndex)));
    const isTail = index === chain.length - 1 || (index === chain.length - 2 && hasStarted);
    if (!isTail) {
      diagnostics.push({
        kind: "missing-tool-result",
        detail: `assistant ${record.uuid} has ${missing.length} tool call(s) without a result in the middle of history`,
      });
      recoverable = false;
    }
  }

  const messages = chain.map((record) => structuredClone(record.message));
  return {
    sessionId,
    ...(created === undefined ? {} : { created }),
    messages,
    leafUuid: chain.length === 0 ? null : chain[chain.length - 1].uuid,
    runs,
    diagnostics,
    tornTail: parsed.tornTail,
    recoverable,
  };
}

/** 工具调用的稳定键：assistantUuid + callIndex；provider id 可能重复，不能单独用。 */
export function toolKey(assistantUuid: string, callIndex: number): string {
  return `${assistantUuid}#${callIndex}`;
}

/**
 * 为中断 Run 的尾部缺失调用生成恢复记录。
 *
 * 只有链的末端 assistant 缺结果时才补；内容明确写「未重跑」，并带 `synthetic: true`。
 * UUID 由 sessionId + assistantUuid + callIndex 确定性派生：重复 resume 得到同一条记录，
 * 写入时被 UUID 去重，不会重复补记。
 */
export function buildRecoveryRecords(view: SessionView, now = new Date()): ToolResultRecord[] {
  // 只有「链尾就是这条 assistant」才补写。若尾部是 run-started（用户消息）而后没有任何
  // assistant，说明崩溃发生在模型回复之前；此时最后一条 assistant 属于上一轮，绝不能
  // 把上一轮已经结算的调用重新补成 not run。
  const tail = view.messages.at(-1);
  if (tail === undefined || tail.role !== "assistant") return [];
  const assistantRecord = tail;
  const calls = assistantRecord.tool_calls ?? [];
  if (calls.length === 0) return [];
  const run = view.runs[view.runs.length - 1];
  const startedRecords = run?.tools ?? [];
  // 真实 assistant UUID 只保存在 tool-started 记录里，恢复视图没有它。用 providerCallId +
  // 会话 ID 派生一个稳定值即可：工具记录只需要 assistantUuid + callIndex 这个二元组唯一，
  // 重复 resume 得到同一个派生值，UUID 去重不会重复补记。
  const assistantUuid = startedRecords.find((tool) => tool.assistantUuid !== undefined)?.assistantUuid ??
    derivedUuid(`${view.sessionId}:assistant:${calls.map((call) => call.id).join(",")}`);
  const runId = run?.runId ?? "";
  const records: ToolResultRecord[] = [];
  let parentUuid = view.leafUuid;
  for (let callIndex = 0; callIndex < calls.length; callIndex++) {
    const existing = startedRecords.find((tool) => tool.callIndex === callIndex);
    if (existing !== undefined && existing.state === "completed") {
      // 已经有真实结果：不需要补写，不能改变历史。
      continue;
    }
    // 已经有结果（真实或上一轮恢复时补写的合成记录）就不重复补。
    if (run?.tools.some((tool) => tool.callIndex === callIndex && tool.state === "completed") === true) {
      continue;
    }
    const state = existing?.state ?? "not-run";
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

/** 生成一条新记录的公共字段；`uuid` 可由调用方指定（恢复记录用确定性值）。 */
export function baseRecord(
  sessionId: string,
  type: SessionRecord["type"],
  now = new Date(),
  uuid = randomUUID(),
): BaseRecord {
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    type,
    uuid,
    sessionId,
    timestamp: now.toISOString(),
  };
}
