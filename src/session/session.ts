/**
 * 文件目的：把一次对话的真实过程持久化成可恢复的会话，并提供 `--resume` / `/reset` 所需的生命周期。
 *
 * 没有它，进程一退出，Transcript 和「哪些工具已经跑过」就全没了：重启后要么凭空重跑带副作用的命令，
 * 要么假装任务没发生过。Session 是原始历史的唯一持久化权威，Transcript 只是从日志重建的视图。
 *
 * 文件职责：负责新建/恢复会话、独占写锁、记录 session-created / run-started / assistant /
 * tool-started / tool-result / microcompact / compact_boundary / run-finished、flush 与关闭，以及把「中断在工具执行中」的调用
 * 恢复成 `unknown` 并写一条明确标注的合成结果（绝不自动重跑）。不负责 Agent 循环
 * （归 `core/agent.ts`）、不负责展示（归 `ui/`）、不负责上下文压缩。
 *
 * 内容目录：
 *   - `SessionOptions` / `SessionState`：构造参数与对外状态。
 *   - `Session`：一个会话一个实例；实现 `SessionRecorder`，所有记录方法同步定序、异步写入。
 *   - `Session.create()` / `Session.resume()` / `Session.openRecovered()`：新建、恢复、恢复并补写。
 *   - `openSession()` / `listSessions()`：按配置打开会话、列出历史。
 *   - `validateSessionIdentity()`：恢复、删除与后台回放共用的会话归属检查。
 *   - `SessionInfo`：历史列表的一行（会话 ID、标题、最后活动、Run 数）。
 *
 * 模块关系：依赖 `protocol/session.ts`（Recorder 形状）、`protocol/types.ts`（Message）、
 * `session/transcript.ts`（记录、writer、视图）、`session/paths.ts`（目录）、`session/lock.ts`（独占锁）
 * 与 Node 内置模块。被 `cli.ts` 装配；不 import core / memory / tools / model / ui。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { canonicalProjectRoot, projectKeyForRoot, realpathAllowMissing } from "../project/paths.ts";
import { SessionCommitUncertainError, describeError } from "../protocol/errors.ts";
import type { Message, ToolCall } from "../protocol/types.ts";
import type {
  SessionClearedResult,
  SessionCompactBoundaryInput,
  SessionCompactState,
  SessionMicrocompactInput,
  SessionRecorder,
  SessionRunStatus,
  SessionToolOutcome,
  SessionUsage,
  SessionViewRef,
} from "../protocol/session.ts";
import { resolveSessionDir } from "./paths.ts";
import { SessionLock } from "./lock.ts";
import {
  SESSION_SCHEMA_VERSION,
  JsonlWriter,
  baseRecord,
  buildRecoveryRecords,
  buildSessionView,
  derivedUuid,
  readSessionFile,
} from "./transcript.ts";
import type {
  AssistantRecord,
  CompactBoundaryRecord,
  MessageRecord,
  MicrocompactRecord,
  ParsedSession,
  RunFinishedRecord,
  RunStartedRecord,
  SessionCreatedRecord,
  SessionRecord,
  SessionView,
  ToolResultRecord,
  ToolStartedRecord,
} from "./transcript.ts";

/** 会话文件名只允许这套字符：它是路径的一部分，不能靠「看起来像 ID」来信任。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface SessionOptions {
  /** 会话目录；通常是 `resolveSessionDir()` 的结果。 */
  directory: string;
  /** 当前工作区根目录，写进 session-created。 */
  cwd: string;
  projectKey: string;
  /** 新会话 ID；不传就随机生成。恢复时由调用方给出。 */
  sessionId?: string;
  /** 父会话 ID（子 Agent 会话使用）。 */
  parentSessionId?: string;
  /** 批量写入窗口；测试可以设成 0 立即写。 */
  batchDelayMs?: number;
}

/** 对外状态：CLI / TUI 展示与诊断用。 */
export interface SessionState {
  sessionId: string;
  file: string;
  /** 恢复出来的视图；新会话为空。 */
  view: SessionView;
  /** 恢复时补写的合成结果条数。 */
  recovered: number;
}

/**
 * 一个会话。所有记录方法都遵循同一条纪律：
 *   1. **同步定序**：uuid / parentUuid 在调用当下就确定，不等写入完成；
 *   2. **异步落盘**：交给唯一的 writer 串行追加；
 *   3. **关键记录等待确认**：Run 边界、assistant、tool-started 在返回前确保已经写入
 *      （tool-started 还要求 fsync），失败就 reject。
 */
export class Session implements SessionRecorder {
  readonly sessionId: string;
  readonly file: string;
  private readonly writer: JsonlWriter;
  private readonly lock: SessionLock;
  private readonly cwd: string;
  private readonly projectKey: string;
  private readonly parentSessionId?: string;
  private readonly state: SessionState;
  /** 当前消息链末端；所有新消息记录都接在它后面。 */
  private leafUuid: string | null;
  /**
   * 当前有效视图里 system 之后每条消息对应的记录 UUID。
   *
   * `state.view` 是打开会话时的快照，之后新增的消息不会自动进去；压缩边界又必须引用
   * **写下那一刻**的真实有效视图。这里单独维护一份随消息追加/压缩更新的身份序列，
   * 才不会把旧快照误当成当前视图。
   */
  private messageUuids: string[];
  /** 当前生效的压缩边界；Microcompact 与下一次边界的父链都用它。 */
  private activeBoundaryUuid: string | null;
  /** 边界确认前不准另一条边界或业务记录越过本次提交。 */
  private committingBoundary = false;
  /** Microcompact 改正文但不改消息叶，单独跟踪版本。 */
  private microcompactRevision = 0;
  /** 同批结果落盘可乱序；视图引用按调用下标排序。 */
  private pendingToolOrder = new Map<string, number>();
  /**
   * 每条已持久化工具结果的**原始**正文长度，按结果记录 UUID 索引。
   *
   * 原文就在 JSONL 里，Microcompact 直接引用它；这里只留长度，用来判断「当前视图里的
   * 正文是不是已经是预览」。长度取自记录本身，不取自可能被替换过的视图正文。
   */
  private readonly toolResultChars = new Map<string, number>();
  private createdWritten = false;
  private closed = false;

  private constructor(options: SessionOptions, writer: JsonlWriter, lock: SessionLock, view: SessionView) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.file = path.resolve(options.directory, `${this.sessionId}.jsonl`);
    this.writer = writer;
    this.lock = lock;
    this.cwd = options.cwd;
    this.projectKey = options.projectKey;
    this.parentSessionId = options.parentSessionId;
    this.leafUuid = view.leafUuid;
    this.messageUuids = [...view.messageUuids];
    this.activeBoundaryUuid = view.compactBoundary?.uuid ?? null;
    for (const item of view.toolResults) this.toolResultChars.set(item.resultUuid, item.originalChars);
    this.state = { sessionId: this.sessionId, file: this.file, view, recovered: 0 };
  }

  /** 打开一个新会话：拿锁、建 writer、写 session-created。 */
  static async create(options: SessionOptions): Promise<Session> {
    const session = await Session.open(options, { fresh: true });
    return session;
  }

  /**
   * 打开已有会话并重建视图。
   *
   * 结构性问题（缺父级、重复 UUID 冲突、分叉、中间缺工具结果、非法工具引用、
   * 会话身份不匹配）直接报错：恢复一个「看起来能跑」但历史断掉的状态，比拒绝恢复更危险。
   * 锁必须先拿到，再读取和修复历史 —— 否则两个进程可能同时读同一份半截文件。
   */
  static async resume(options: SessionOptions & { sessionId: string }): Promise<Session> {
    if (!SESSION_ID_PATTERN.test(options.sessionId)) {
      throw new Error(`invalid session id: "${options.sessionId}"`);
    }
    return Session.open(options, { fresh: false, resume: true });
  }

  /** 打开并写恢复记录：尾部未结算的工具调用补成 unknown / not run。 */
  static async openRecovered(options: SessionOptions & { sessionId: string }): Promise<Session> {
    const session = await Session.resume(options);
    const records = buildRecoveryRecords(session.state.view);
    if (records.length === 0) return session;
    for (const record of records) {
      session.leafUuid = record.uuid;
      await session.appendRecord(record, true);
    }
    // 补写之后必须重新从磁盘重建有效视图：合成结果也要经过同一套引用校验和
    // callIndex 排序，不能只把消息 push 进旧数组 —— 否则首次 resume 的视图里
    // 合成 tool 消息会排错位置，再次 resume 走另一条路径又得到不同结果。
    //
    // 重建必须走和首次恢复**同一个入口**：外部存档不可读的 Microcompact 记录同样要被
    // 跳过。少了这一步，首次恢复时被正确忽略的记录会在补写之后悄悄重新生效 ——
    // 视图变成一份带悬空引用的预览，而且只在「有尾行需要补写」时才出现。
    const reparsed = await readSessionFile(session.file);
    const rebuilt = await buildValidatedView(reparsed, session.sessionId, session.file);
    session.state.view = rebuilt;
    session.state.recovered = records.length;
    session.leafUuid = rebuilt.leafUuid;
    session.messageUuids.length = 0;
    session.messageUuids.push(...rebuilt.messageUuids);
    session.activeBoundaryUuid = rebuilt.compactBoundary?.uuid ?? null;
    session.toolResultChars.clear();
    for (const item of rebuilt.toolResults) session.toolResultChars.set(item.resultUuid, item.originalChars);
    return session;
  }

  /**
   * 唯一打开入口：先拿独占锁，再读历史 / 修复尾行 / 建 writer。
   *
   * 顺序不能反：锁之前的读取可能是另一个写者正在追加的半截内容；锁之后读到的才是稳定状态。
   */
  private static async open(
    options: SessionOptions,
    mode: { fresh: boolean; resume?: boolean },
  ): Promise<Session> {
    // 新会话的 sessionId 由构造函数生成；锁与 writer 需要同一路径，所以先算一次。
    const sessionId = options.sessionId ?? randomUUID();
    const target = path.join(options.directory, `${sessionId}.jsonl`);
    // 锁文件与 JSONL 在同一目录；目录必须先存在，否则 wx 会报 ENOENT。
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const lock = new SessionLock(`${target}.lock`);
    await lock.acquire();
    try {
      const view = mode.resume === true
        ? await Session.readResumableView(target, sessionId, options)
        : emptyView(sessionId);
      const writer = new JsonlWriter(target, options.batchDelayMs);
      const session = new Session({ ...options, sessionId }, writer, lock, view);
      await writer.open({ repairTail: mode.fresh !== true });
      if (mode.fresh === true) await session.writeCreated();
      return session;
    } catch (error) {
      await lock.release();
      throw error;
    }
  }

  /** 持锁状态下读取并校验已有会话；任何结构问题都在这里拒绝。 */
  private static async readResumableView(
    target: string,
    sessionId: string,
    options: SessionOptions,
  ): Promise<SessionView> {
    const parsed = await readSessionFile(target);
    if (parsed.records.length === 0) {
      throw new Error(`session ${sessionId} has no records; refusing to resume an empty session`);
    }
    const view = await buildValidatedView(parsed, sessionId, target);
    const identityProblem = await validateSessionIdentity(view, sessionId, options);
    if (identityProblem !== undefined) throw new Error(identityProblem);
    if (!view.recoverable) {
      const detail = view.diagnostics.map((item) => item.detail).join("; ");
      throw new Error(`session ${sessionId} is structurally damaged: ${detail}`);
    }
    return view;
  }

  /** 会话所属项目 key；恢复时用于校验身份，测试与诊断也用它。 */
  get projectKeyValue(): string {
    return this.projectKey;
  }

  /** 视图快照；只读调用方拿到副本。 */
  get view(): SessionView {
    return structuredClone(this.state.view);
  }

  get stateSnapshot(): SessionState {
    return structuredClone(this.state);
  }

  /** 新建会话的第一条记录。重复调用是 no-op（恢复时不重写）。 */
  private async writeCreated(): Promise<void> {
    if (this.createdWritten) return;
    this.createdWritten = true;
    const record: SessionCreatedRecord = {
      ...baseRecord(this.sessionId, "session-created"),
      runId: null,
      parentUuid: null,
      cwd: this.cwd,
      projectKey: this.projectKey,
      ...(this.parentSessionId === undefined ? {} : { parentSessionId: this.parentSessionId }),
    } as SessionCreatedRecord;
    await this.appendRecord(record, true);
  }

  /** 把一条记录序列化后交给 writer；关键记录等待写入确认。 */
  private async appendRecord(record: SessionRecord, critical: boolean): Promise<void> {
    if (this.closed) throw new Error("session is closed");
    await this.writer.append(`${JSON.stringify(record)}\n`, critical);
  }

  /* ------------------------------ SessionRecorder ------------------------------ */

  async beginRun(input: { runId: string; task: string }): Promise<void> {
    this.checkBoundaryIdle();
    const uuid = randomUUID();
    const record: RunStartedRecord = {
      ...baseRecord(this.sessionId, "run-started"),
      uuid,
      runId: input.runId,
      message: { role: "user", content: input.task },
      parentUuid: this.leafUuid,
    } as RunStartedRecord;
    // Run 开始与助手消息都由主循环串行等待，写入确认后才能推进历史链。
    await this.appendRecord(record, true);
    this.leafUuid = uuid;
    this.messageUuids.push(uuid);
  }

  async recordAssistant(input: { runId: string; step: number; message: Message }): Promise<{ uuid: string }> {
    this.checkBoundaryIdle();
    const uuid = randomUUID();
    const record: AssistantRecord = {
      ...baseRecord(this.sessionId, "assistant"),
      uuid,
      runId: input.runId,
      step: input.step,
      message: structuredClone(input.message),
      parentUuid: this.leafUuid,
    } as AssistantRecord;
    await this.appendRecord(record, true);
    this.pendingToolOrder.clear();
    this.leafUuid = uuid;
    this.messageUuids.push(uuid);
    return { uuid };
  }

  async recordToolStarted(input: {
    runId: string;
    step: number;
    assistantUuid: string;
    callIndex: number;
    call: ToolCall;
  }): Promise<void> {
    this.checkBoundaryIdle();
    const record: ToolStartedRecord = {
      ...baseRecord(this.sessionId, "tool-started"),
      runId: input.runId,
      step: input.step,
      parentUuid: input.assistantUuid,
      assistantUuid: input.assistantUuid,
      callIndex: input.callIndex,
      providerCallId: input.call.id,
    } as ToolStartedRecord;
    // 关键记录：必须 fsync 后才允许工具产生副作用。
    await this.appendRecord(record, true);
  }

  async recordToolResult(input: {
    runId: string;
    step: number;
    assistantUuid: string;
    callIndex: number;
    call: ToolCall;
    message: Message;
    outcome: SessionToolOutcome;
  }): Promise<{ uuid: string }> {
    const uuid = randomUUID();
    this.checkBoundaryIdle();
    const record: ToolResultRecord = {
      ...baseRecord(this.sessionId, "tool-result"),
      uuid,
      runId: input.runId,
      step: input.step,
      assistantUuid: input.assistantUuid,
      callIndex: input.callIndex,
      providerCallId: input.call.id,
      message: structuredClone(input.message),
      outcome: { ...input.outcome },
      parentUuid: this.leafUuid,
    } as ToolResultRecord;
    this.leafUuid = uuid;
    this.insertToolUuid(uuid, input.assistantUuid, input.callIndex);
    await this.appendRecord(record, true);
    this.toolResultChars.set(uuid, String(record.message.content ?? "").length);
    return { uuid };
  }

  private checkBoundaryIdle(): void {
    if (this.committingBoundary) throw new Error("compact boundary commit is in progress");
  }

  private insertToolUuid(uuid: string, assistantUuid: string, callIndex: number): void {
    let index = this.messageUuids.lastIndexOf(assistantUuid) + 1;
    if (index === 0) index = this.messageUuids.length;
    while (index < this.messageUuids.length && (this.pendingToolOrder.get(this.messageUuids[index]!) ?? Infinity) < callIndex) {
      index++;
    }
    this.pendingToolOrder.set(uuid, callIndex);
    this.messageUuids.splice(index, 0, uuid);
  }

  /**
   * 记录一次 Microcompact，并返回稳定记录 UUID。
   *
   * 三条纪律：
   *   - 记录 UUID 由 sessionId + 被清理结果 + 替换正文派生：同一批清理重放得到同一个 UUID，
   *     JSONL 去重即可幂等，不会重复应用；
   *   - 关键记录（fsync）确认后才 resolve，调用方据此决定是否切换内存视图；
   *   - 不改 `leafUuid`：这条记录不是消息，消息链的末端仍然是它之前的真实消息。
   */
  async recordMicrocompact(input: SessionMicrocompactInput): Promise<{ uuid: string }> {
    this.checkBoundaryIdle();
    const uuid = derivedUuid(microcompactSeed(this.sessionId, input.clearedResults));
    const record: MicrocompactRecord = {
      ...baseRecord(this.sessionId, "microcompact", new Date(), uuid),
      type: "microcompact",
      runId: input.runId,
      sourceLeafUuid: this.leafUuid,
      activeBoundaryUuid: input.activeBoundaryUuid,
      clearedResults: input.clearedResults.map((item) => ({
        resultUuid: item.resultUuid,
        replacement: item.replacement,
        ...(item.sourceRef === undefined ? {} : { sourceRef: { ...item.sourceRef } }),
      })),
    };
    // 末端和边界不变，但任何在飞的摘要候选都不能沿用旧正文。
    this.microcompactRevision++;
    await this.appendRecord(record, true);
    return { uuid };
  }

  get compactSourceFile(): string {
    return this.file;
  }

  /** Core 在规划压缩时看到的历史身份；写入前会重新取一次比对，防止候选过期。 */
  compactState(): SessionCompactState {
    return {
      sourceLeafUuid: this.leafUuid,
      activeBoundaryUuid: this.activeBoundaryUuid,
      messageCount: this.messageUuids.length,
      microcompactRevision: this.microcompactRevision,
      messageUuids: [...this.messageUuids],
    };
  }

  /**
   * 写一条完整 compact_boundary 并等待 fsync 确认。
   *
   * 成功后更新会话自己的有效身份：消息链末端不变（这条记录不是消息），当前边界换新，
   * 有效消息序列变成「新摘要 + 原样保留的消息」。这样后续 Microcompact 会按新视图校验，
   * 不会把已被摘要覆盖的原始消息当成还有效。
   *
   * `covered` / `omitted` 都是 Core 视角的下标：省略组只能是被覆盖原始消息的真子集，
   * 旧摘要本身既不在省略集合里，也不会让覆盖集合变成空集。
   */
  async recordCompactBoundary(input: SessionCompactBoundaryInput): Promise<{ uuid: string }> {
    this.checkBoundaryIdle();
    const state = this.compactState();
    if (state.sourceLeafUuid !== input.expectedSourceLeafUuid ||
        state.activeBoundaryUuid !== input.expectedBoundaryUuid ||
        state.messageCount !== input.expectedMessageCount ||
        state.microcompactRevision !== input.expectedMicrocompactRevision) {
      throw new Error("compact boundary source view changed before commit");
    }
    const covered = new Set<number>();
    for (const index of input.coveredIndexes) {
      if (!Number.isInteger(index) || index < 0 || index >= this.messageUuids.length) {
        throw new Error(`compact boundary covered index ${index} is out of range`);
      }
      if (covered.has(index)) throw new Error("compact boundary covered indexes contain duplicates");
      covered.add(index);
    }
    const omitted = new Set(input.omittedIndexes);
    if (omitted.size !== input.omittedIndexes.length || [...omitted].some((index) =>
      !covered.has(index) || this.messageUuids[index] === state.activeBoundaryUuid)) {
      throw new Error("compact boundary omitted indexes must refer to removed original messages");
    }
    if (covered.size <= omitted.size) throw new Error("compact boundary has no covered messages");
    // 摘要插在 `summaryInsertAt` 指出的位置；它必须落在被覆盖段之前，且前面全是保留消息。
    // 否则「保留 A、摘要 B、保留 C」这种形状无法用一条边界表达，恢复会得到另一份视图。
    if (!Number.isInteger(input.summaryInsertAt) ||
        input.summaryInsertAt < 0 || input.summaryInsertAt > this.messageUuids.length) {
      throw new Error(`compact boundary summaryInsertAt ${String(input.summaryInsertAt)} is out of range`);
    }
    const firstCovered = Math.min(...covered);
    // `before`（summaryInsertAt = 0）：摘要在有效视图最前面，其余消息顺序不变；
    // 保留的前缀可以出现在被覆盖段之前（例如用户原始任务）。
    // `after`（> 0）：摘要之后才是被总结段，所以它之前必须全是保留消息，
    // 且所有被覆盖下标都不能落在它前面。
    if (input.summaryInsertAt > 0) {
      if (input.summaryInsertAt > firstCovered) {
        throw new Error("compact boundary summary must be inserted before the first covered message");
      }
      for (let index = 0; index < input.summaryInsertAt; index++) {
        if (covered.has(index) || omitted.has(index)) {
          throw new Error("compact boundary summary must follow a preserved prefix of kept messages");
        }
      }
    }
    const uuid = derivedUuid(compactBoundarySeed(this.sessionId, input, this.messageUuids));
    const refs = this.messageUuids.map((messageUuid, index) => ({
      kind: messageUuid === state.activeBoundaryUuid ? "summary" as const : "message" as const,
      uuid: messageUuid,
      status: omitted.has(index) ? "omitted" as const : covered.has(index) ? "covered" as const : "kept" as const,
    }));
    // 新摘要插在引用序列里它该在的位置；位置就是 `summaryInsertAt`。
    const viewRefs: SessionViewRef[] = [
      ...refs.slice(0, input.summaryInsertAt),
      { kind: "summary", uuid, status: "kept" },
      ...refs.slice(input.summaryInsertAt),
    ];
    const coveredRefs = viewRefs.filter((ref) => ref.status === "covered").map((ref) => ref.uuid);
    const keptCount = viewRefs.filter((ref) => ref.status === "kept").length - 1;
    const record: CompactBoundaryRecord = {
      ...baseRecord(this.sessionId, "compact_boundary", new Date(), uuid),
      type: "compact_boundary",
      runId: input.runId,
      trigger: input.trigger,
      summary: input.summary,
      preTokens: input.preTokens,
      postTokens: input.postTokens,
      sourceLeafUuid: state.sourceLeafUuid,
      logicalParentUuid: state.sourceLeafUuid,
      previousBoundaryUuid: state.activeBoundaryUuid,
      viewRefs,
      coverage: {
        coveredCount: coveredRefs.length,
        keptCount,
        fromUuid: coveredRefs[0] ?? null,
        toUuid: coveredRefs[coveredRefs.length - 1] ?? null,
      },
      attachments: input.attachments.map((item) => ({ ...item })),
      ...(input.scope === undefined ? {} : { scope: { ...input.scope } }),
      // 位置由引用序列表达；这里落一个便于审计的枚举值，旧记录缺省按 before 读。
      ...(input.summaryInsertAt === 0 ? {} : { summaryPosition: "after" as const }),
      ...(input.userContext === undefined ? {} : { userContext: input.userContext }),
    };
    const nextUuids = [
      ...this.messageUuids.slice(0, input.summaryInsertAt),
      uuid,
      ...this.messageUuids.slice(input.summaryInsertAt).filter((_, offset) => !covered.has(offset + input.summaryInsertAt)),
    ];
    this.committingBoundary = true;
    try {
      await this.appendRecord(record, true);
      try {
        this.activeBoundaryUuid = uuid;
        this.messageUuids = nextUuids;
      } catch (error) {
        throw new SessionCommitUncertainError(
          `compact boundary was committed but session state could not be updated: ${describeError(error)}`, error,
        );
      }
    } finally {
      this.committingBoundary = false;
    }
    return { uuid };
  }

  /**
   * 一条已持久化工具结果的原文位置。
   *
   * 原文本来就在会话 JSONL 里，Microcompact 直接引用这一份，不再复制一份存档：
   * 两份副本既占空间，又可能在恢复时对不上。`chars` 取自**原始记录**的正文长度，
   * 与当前有效视图里的正文无关 —— 后者可能已经是预览。
   */
  locateToolResult(resultUuid: string): { path: string; chars: number } | undefined {
    const chars = this.toolResultChars.get(resultUuid);
    return chars === undefined ? undefined : { path: this.file, chars };
  }

  /**
   * 会话自带的 artifact 目录：`<sessions>/<session-id>/`。
   *
   * 与子 Agent 会话目录（`<sessions>/<session-id>/subagents/`）同级，属于这个会话，
   * 不落在项目仓库里。没有持久化记录的结果需要外部存档时放这里，而不是全局临时目录 ——
   * 引用路径才能跟着会话一起被找到、一起被审计。
   */
  get artifactsDirectory(): string {
    return path.join(path.dirname(this.file), this.sessionId);
  }

  async recordMessage(input: {
    runId: string;
    step?: number;
    message: Message;
    toolCallRef?: { assistantUuid: string; callIndex: number };
    outcome?: SessionToolOutcome;
  }): Promise<void> {
    const uuid = randomUUID();
    this.checkBoundaryIdle();
    const record: MessageRecord = {
      ...baseRecord(this.sessionId, "message"),
      uuid,
      runId: input.runId,
      ...(input.step === undefined ? {} : { step: input.step }),
      message: structuredClone(input.message),
      parentUuid: this.leafUuid,
      ...(input.toolCallRef === undefined ? {} : { toolCallRef: input.toolCallRef }),
      ...(input.outcome === undefined ? {} : { outcome: { ...input.outcome } }),
    } as MessageRecord;
    this.leafUuid = uuid;
    if (input.toolCallRef === undefined) this.messageUuids.push(uuid);
    else this.insertToolUuid(uuid, input.toolCallRef.assistantUuid, input.toolCallRef.callIndex);
    await this.appendRecord(record, true);
  }

  async finishRun(input: {
    runId: string;
    status: SessionRunStatus;
    usage?: SessionUsage;
    error?: string;
  }): Promise<void> {
    if (input.status === "incomplete") {
      // incomplete 是恢复视图的状态，不是写出的终态；写入时降级为 failed，避免日志自相矛盾。
      throw new Error("run-finished cannot record the transient 'incomplete' status");
    }
    const record: RunFinishedRecord = {
      ...baseRecord(this.sessionId, "run-finished"),
      runId: input.runId,
      parentUuid: this.leafUuid,
      status: input.status,
      ...(input.usage === undefined ? {} : { usage: { ...input.usage } }),
      ...(input.error === undefined ? {} : { error: input.error }),
    } as RunFinishedRecord;
    await this.appendRecord(record, true);
  }

  /* ------------------------------- 生命周期 ------------------------------- */

  /** 排空已接受的写入并 fsync；失败抛错。 */
  async flush(): Promise<void> {
    if (this.closed) return;
    await this.writer.flush();
  }

  /**
   * 关闭：先排空并关文件，成功后才释放锁。重复调用是 no-op。
   *
   * 关文件失败时**不释放锁**：文件里可能还有没落盘的记录，释放锁会让另一个进程立刻
   * 接手并读到半截历史。锁留给后续的人工/进程恢复，比「看起来关干净了」更安全。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.writer.close();
    } catch (error) {
      // 关文件失败时**不释放锁**：文件里可能还有没落盘的记录，释放锁会让另一个进程立刻
      // 接手并读到半截历史。锁留给后续的人工/进程恢复，比「看起来关干净了」更安全。
      throw error;
    }
    await this.lock.release();
    this.closed = true;
  }
}

/**
 * 恢复视图的唯一入口：先验证外部原文引用是否可读，再按本会话文件重建。
 *
 * 两条恢复路径（首次 resume、补写后的重建）必须走同一个函数。分开写时最容易漏掉的就是
 * 「外部存档已经不可读」这一步：首次恢复会正确跳过那条记录，补写后的重建却把它重新应用，
 * 结果模型看到一条读不回原文的预览，而且只在特定时序下出现。
 */
async function buildValidatedView(
  parsed: ParsedSession,
  sessionId: string,
  sessionFile: string,
): Promise<SessionView> {
  // 外部存档引用先验证一遍：文件不在了，那条清理就不能重放 —— 否则模型会看到
  // 一个指向不存在文件的预览，读不回来的原文等于丢了。引用会话 JSONL 记录的不需要这一步。
  const skipMicrocompact = await unreadableMicrocompactRecords(parsed.records);
  return buildSessionView(parsed, sessionId, { skipMicrocompact, sessionFile });
}

/**
 * 找出「外部原文引用已经不可读」的 Microcompact 记录。
 *
 * 只查外部存档（`sourceRef` 没有 `recordUuid`）：引用会话 JSONL 自身记录的原文永远在
 * 这个文件里，不需要额外检查。检查是只读的，不影响恢复能否进行 —— 单条记录失效只让
 * 那一条不重放，原始 tool-result 仍是完整原文，会话整体仍然可恢复。
 */
async function unreadableMicrocompactRecords(records: readonly SessionRecord[]): Promise<Set<string>> {
  const unreadable = new Set<string>();
  for (const record of records) {
    if (record.type !== "microcompact") continue;
    for (const cleared of record.clearedResults) {
      const ref = cleared.sourceRef;
      if (ref === undefined || ref.recordUuid !== undefined) continue;
      try {
        const text = await readFile(ref.path, "utf8");
        if (text.length !== ref.chars) unreadable.add(record.uuid);
      } catch {
        unreadable.add(record.uuid);
      }
    }
  }
  return unreadable;
}

/** 历史列表的一行。 */
export interface SessionInfo {
  sessionId: string;
  title: string;
  updatedAt: string;
  runs: number;
  /** 结构性损坏的会话仍列出，但标出来，避免用户以为能直接恢复。 */
  damaged: boolean;
}

/** 列出目录里的会话；坏文件也列出并标记 damaged，不因为一个坏文件让整个列表失败。 */
export async function listSessions(directory: string): Promise<SessionInfo[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionInfo[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (!SESSION_ID_PATTERN.test(sessionId)) continue;
    try {
      const parsed = await readSessionFile(path.join(directory, name));
      const view = buildSessionView(parsed, sessionId);
      const firstRun = view.runs[0];
      const lastTimestamp = parsed.records.at(-1)?.timestamp ?? "";
      sessions.push({
        sessionId,
        title: firstRun?.task ?? "(no task recorded)",
        updatedAt: lastTimestamp,
        runs: view.runs.length,
        damaged: !view.recoverable,
      });
    } catch {
      sessions.push({ sessionId, title: "(unreadable)", updatedAt: "", runs: 0, damaged: true });
    }
  }
  sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  return sessions;
}

/**
 * 装配入口：按 `AGENT_SESSION_DIR` / 默认目录打开新会话或恢复指定会话。
 * `resumeId` 存在时走恢复路径（含恢复记录）；否则新建。
 */
export async function openSession(options: {
  root: string;
  env?: NodeJS.ProcessEnv;
  resumeId?: string;
  parentSessionId?: string;
  batchDelayMs?: number;
  /** 子 Agent 会话直接给目录与父 ID；主会话不传。 */
  directory?: string;
}): Promise<Session> {
  const env = options.env ?? process.env;
  const directory = options.directory ?? await resolveSessionDir({ root: options.root, env });
  const projectKey = projectKeyForRoot(await canonicalProjectRoot(options.root));
  const base = {
    directory,
    cwd: options.root,
    projectKey,
    ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
    ...(options.batchDelayMs === undefined ? {} : { batchDelayMs: options.batchDelayMs }),
  };
  if (options.resumeId !== undefined) {
    return Session.openRecovered({ ...base, sessionId: options.resumeId });
  }
  return Session.create(base);
}


/** 新会话的空视图。 */
function emptyView(sessionId: string): SessionView {
  return {
    sessionId,
    messages: [],
    messageUuids: [],
    leafUuid: null,
    tailAssistantUuid: null,
    runs: [],
    toolResults: [],
    clearedResults: [],
    unconsumedResultUuids: [],
    diagnostics: [],
    tornTail: false,
    recoverable: true,
  };
}

/**
 * Microcompact 记录的稳定 UUID 种子。
 *
 * 同一批「结果 UUID + 替换正文 + 原文引用」必须得到同一个记录 UUID：崩溃后重放同一次清理
 * 会在 JSONL 里命中重复 UUID 而去重，不会把同一结果再清一次。替换正文不同（第一刀 → 第二刀）
 * 则是另一次清理，UUID 自然不同。
 */
function microcompactSeed(sessionId: string, cleared: readonly SessionClearedResult[]): string {
  return [
    sessionId,
    "microcompact",
    ...cleared.map((item) => `${item.resultUuid}\u0000${item.replacement}\u0000${item.sourceRef?.path ?? ""}`),
  ].join("\u0001");
}

/**
 * compact_boundary 记录的稳定 UUID 种子。
 *
 * 同一份会话、同一个摘要、同一组有效视图引用只应有一条逻辑边界。重放时相同 UUID 被去重，
 * 不会把同一份摘要应用两次；摘要或保留集合一变就是另一条边界。
 * 种子必须包含**所有**会影响记录内容的字段（覆盖/省略下标、附件引用），
 * 否则两次内容不同的边界可能撞成同一个 UUID，恢复时被误当成同一条。
 */
function compactBoundarySeed(
  sessionId: string,
  input: SessionCompactBoundaryInput,
  messageUuids: readonly string[],
): string {
  return JSON.stringify([
    sessionId, "compact_boundary", input.runId, input.trigger, input.summary, input.preTokens,
    input.postTokens, input.expectedSourceLeafUuid, input.expectedBoundaryUuid, messageUuids,
    [...input.coveredIndexes].sort((left, right) => left - right),
    [...input.omittedIndexes].sort((left, right) => left - right), input.attachments,
    input.summaryInsertAt, input.scope ?? null, input.userContext ?? null,
  ]);
}

/**
 * 校验会话身份：记录必须属于同一个 sessionId，且创建时的项目与工作区必须与本次一致。
 *
 * 不同工作区共用 project key 是合法的（Git linked worktree），但会话本身绑定实际工作区：
 * 在另一个 worktree 里 resume 同一个会话，工具会对着不同的文件系统跑，必须拒绝。
 */
export async function validateSessionIdentity(
  view: SessionView,
  sessionId: string,
  options: Pick<SessionOptions, "projectKey" | "cwd">,
): Promise<string | undefined> {
  const mismatch = view.diagnostics.find((item) => item.kind === "session-id-mismatch");
  if (mismatch !== undefined) return `session ${sessionId}: ${mismatch.detail}`;
  const created = view.created;
  if (created === undefined) return `session ${sessionId} has no session-created record`;
  if (created.projectKey !== options.projectKey) {
    return `session ${sessionId} belongs to project ${created.projectKey}, not ${options.projectKey}`;
  }
  const [sessionRoot, currentRoot] = await Promise.all([
    realpathAllowMissing(created.cwd),
    realpathAllowMissing(options.cwd),
  ]);
  if (sessionRoot !== currentRoot) {
    return `session ${sessionId} belongs to workspace ${sessionRoot}, not ${currentRoot}`;
  }
  return undefined;
}

/** 当前 schema 版本；给诊断与测试用。 */
export const CURRENT_SESSION_SCHEMA_VERSION = SESSION_SCHEMA_VERSION;
