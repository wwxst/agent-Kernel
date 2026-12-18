/**
 * 文件目的：把 Auto Memory 的各个零件装成 Host 侧的一个协调器 —— 初始化目录、每个 Run 前选择、每个请求前
 * 注入、Run 中记录 Journal、Run 后廉价 gate + 异步抽取、退出前 flush。没有它，CLI/TUI 就得自己记住
 * 「什么时候选、什么时候注入、什么时候抽」，任何一处漏掉都会让记忆看起来时灵时不灵。
 *
 * 文件职责：负责 `MemorySession` 的生命周期与状态：目录解析与初始化、`contextMessage()`（同步）、
 * `prepareRun()` / `waitForPrefetch()` 的异步预取、`beginRun()` / `recordToolResult()` / `afterRun()` 的
 * Journal 合成、廉价 gate、先落盘再调度的单飞行抽取、启动恢复、自动 Dream 的廉价门槛与单飞行、
 * 显式会话删除（`forgetSession()`）与安全 GC（`gcSessions()`）、`flush()`、`resetSession()` 与 `stats()`。
 * 不负责文件格式/锁（`store.ts`）、选择/渲染算法（`context.ts`）、工具实现（`tools.ts`）、
 * 受限 Agent 编排（`extractor.ts` / `dream.ts`）；这些都由本文件调用。
 *
 * 内容目录：
 *   - `MemorySession`：唯一的公开协调器；`contextMessage()` 必须保持同步。
 *   - 异步预取：`prepareRun()` 启动、`waitForPrefetch()` 条件等待、`contextAttachments()` 在请求边界交付；
 *     `PrefetchTask` 只属于启动它的 Run，取消/超期/迟到结果一律不交付。
 *   - 自动 Dream：`scheduleAutoDream()` / `evaluateAutoDream()` 的间隔、失败冷却与「有新内容」判断。
 *   - 历史删除：`forgetSession()` 先取会话锁再登记 Store 保护；`gcSessions()` 只删已授权或过期的安全候选。
 *   - `MemoryStats` / `MemorySelectionStats` / `MemoryInjectionStats`：会话统计形状。
 *   - `MemorySessionOptions`：root/env/两个客户端/取消信号/开关/预取时限/自动 Dream。
 *   - 廉价 gate 与 Journal 合成：MEMORY_SIGNAL / GREETING / TRIVIAL_TASK，方法 shouldExtract() /
 *     `composeJournal()`；directWrites 排除记忆工具调用，但保留其他工具与 assistant 文本。
 *   - 统计与失败：`noteFailure()` 只记账不抛；`stats()` 返回副本。
 *
 * 模块关系：依赖 `paths.ts`（记忆目录）、`session/paths.ts` 与 `session/lock.ts`（会话删除）、
 * `store.ts`（读写与删除保护）、`context.ts`（选择与渲染）、`tools.ts`（主 Agent 工具）、
 * `extractor.ts`（Run 后抽取）、`dream.ts`（显式/自动整理）与 `protocol/types.ts`。
 * 由 CLI/TUI 在装配 `Agent` 时创建并调用；它不认识 UI、不直接打印。
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChatClient, Message, Tool, ToolCall } from "../protocol/types.ts";
import type { ContextAttachment } from "../core/context-attachments.ts";
import { MEMORY_SYSTEM_RULES, MAX_SESSION_INJECTED_TOPIC_BYTES, ageDays, renderMemoryContext, selectMemories } from "./context.ts";
import type { MemoryInjection, MemoryInjectionTopic, MemorySelectionResult } from "./context.ts";
import { MemoryExtractor } from "./extractor.ts";
import type { ExtractionResult, MemoryExtractionStats } from "./extractor.ts";
import { runDream } from "./dream.ts";
import type { DreamResult } from "./dream.ts";
import { loadDreamState } from "./dream.ts";
import { JOB_TTL_MS, MemoryOutbox, MemoryOutboxFullError, MAX_ATTEMPTS, emptyOutboxStats, fingerprintHeaders } from "./outbox.ts";
import { resolveMemoryDir } from "./paths.ts";
import { resolveSessionDir } from "../session/paths.ts";
import { validateSessionIdentity } from "../session/session.ts";
import { buildSessionView, readSessionFile } from "../session/transcript.ts";
import { SessionLock } from "../session/lock.ts";
import { canonicalProjectRoot, projectKeyForRoot } from "../project/paths.ts";
import { MemoryStore, revisionFor } from "./store.ts";
import { createMemoryTools } from "./tools.ts";
import { emptyMemoryUsage } from "./types.ts";
import type {
  JournalEntry,
  MemoryHeader,
  MemoryIndex,
  MemoryOutboxStats,
  MemoryOperationActor,
  MemoryOperationEvent,
  MemoryUsage,
  MemoryReviewRecord,
  MemoryReviewState,
  OutboxJobEntry,
  OutboxJobRecord,
  RunJournal,
} from "./types.ts";

/** 审阅提交的起点由显式调用方校验，后台任务在锁内读取最新进度。 */
interface ReviewInput {
  fromExclusive: string | null;
  through: string;
  status: MemoryReviewRecord["status"];
  reason?: string;
  operations?: { saved: number; unchanged: number; deleted: number };
  substantiveFailure?: boolean;
}

/** 记忆信号：失败 Run 只有用户明确表达这些词时才允许抽取。 */
const MEMORY_SIGNAL = /记住|不要|以后|始终|永远|决定|约束|偏好|remember|always|never|don['’]?t|prefer|decided/i;

/** 只匹配整句寒暄。后面跟着任务、引文或更正时，仍走正常选择与抽取。 */
const GREETING = /^(?:你好|您好|嗨|哈喽|早上好|晚上好|谢谢你?|感谢|hi(?: again)?|hello|hey|thanks|thank\s+you)[.!?。！？]*$/i;

/** 短确认或单步命令只影响抽取，仍然允许选择相关记忆。 */
const TRIVIAL_TASK = /^(?:ok|okay|yes|status|run tests)[.!?。！？]*$/i;

/** 只有「知道了」这类确认，不算可抽取的实质内容；只有直接写入时，这类回复不触发抽取。 */
const ACK_ONLY = /^(?:done|ok|okay|understood|got it|sure|saved|好的|收到|明白|已保存)[.!。！]?$/i;

/** 记忆工具名；这些调用与结果不进入 Extractor Journal（直接写入只抑制对应文件）。 */
const MEMORY_TOOL_NAMES = new Set(["memory_list", "memory_read", "memory_save", "memory_forget"]);

/** 预取总期限：选择、扫描与读取共用，不为每一阶段再加一份。 */
const PREFETCH_TOTAL_DEADLINE_MS = 5_000;

/** 显式回忆首轮最多等待；普通任务永不因为预取阻塞。 */
const EXPLICIT_RECALL_WAIT_MS = 2_000;

/**
 * 预留给词法兜底的余量。
 *
 * 选择器的 `timeoutMs` 是「模型请求」的上限，不是整次预取的上限；如果正好卡到 5 秒才超时，
 * 同步兜底会在期限之后才算完，等于兜底不可用。这里让模型请求提前一点收口，保证兜底仍能在
 * 总期限内完成；它不额外增加等待，只是从同一份预算里切出一小段。
 */
const PREFETCH_FALLBACK_RESERVE_MS = 100;

/** 模型请求至少保留的毫秒数；避免剩余预算太小导致请求还没发就判超时。 */
const PREFETCH_MIN_SELECTOR_MS = 50;

/** 自动 Dream 的默认最小间隔：24 小时；普通 Run 不能每轮都触发整理。 */
const DEFAULT_AUTO_DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1_000;

/** 自动 Dream 失败后的默认冷却：1 小时。 */
const DEFAULT_AUTO_DREAM_FAILURE_BACKOFF_MS = 60 * 60 * 1_000;

/** 自动 Dream 默认至少看到这么多「其他」有真实业务 Run 的会话才值得整理。 */
const DEFAULT_AUTO_DREAM_MIN_OTHER_SESSIONS = 5;

/** 自动 Dream 的会话目录扫描节流：两次真实扫描至少相隔 10 分钟。 */
const DEFAULT_AUTO_DREAM_SCAN_THROTTLE_MS = 10 * 60 * 1_000;

/** 自动 Dream 单轮最多读多少个会话文件做廉价门槛判断。 */
const AUTO_DREAM_MAX_SCAN_FILES = 200;

/** 退出时最多等自动 Dream 的短窗口；超过就 abort，不把 120 秒预算叠加到退出等待上。 */
const AUTO_DREAM_FLUSH_BOUND_MS = 1_000;

/** abort 之后等待抽取结算的短 grace；足够让 catch/finally 与应用结果跑完。 */
const EXTRACTION_FLUSH_GRACE_MS = 1_500;

/** 一次预取任务的不可变身份与结算状态；只属于启动它的那个 Run。 */
interface PrefetchTask {
  runId: number;
  startedAt: number;
  deadline: number;
  controller: AbortController;
  promise: Promise<void>;
  settled: boolean;
  cancelled: boolean;
  cancelledCounted: boolean;
  timedOut: boolean;
  /** 区分扫描时取消与已发起模型请求后取消，后者可能已经计费。 */
  requestStarted: boolean;
  /** 过滤后没有候选，不计为已交付或未使用。 */
  empty: boolean;
  pendingDelivery: boolean;
  delivered: boolean;
  unused: boolean;
  pendingRevision?: string;
  consumedRevision?: string;
}

/** 选择统计；usage 字段来自 `MemoryUsage`，并保留一份聚合副本。 */
export interface MemorySelectionStats extends MemoryUsage {
  requests: number;
  ms: number;
  failures: number;
  timeouts: number;
  /** 模型选择失败后使用确定性词法兜底的次数。 */
  fallbackSelections: number;
  /** 上一次选择器实际返回的逻辑文件名（≤5）；没有调用时保持上一次结果。 */
  selectedFiles: string[];
  usage: MemoryUsage;
  /** 已启动的预取任务数（每个 Run 最多一次）。 */
  prefetchStarted: number;
  /** 预取结果真正交付给当前 Run 的次数。 */
  prefetchDelivered: number;
  /** 因 Run 结束/重置/取消而未交付的预取数。 */
  prefetchUnused: number;
  /** 被取消（Run 结束、reset、会话取消）的预取数。 */
  prefetchCancelled: number;
  /** 撞到总期限的预取数；到期结果不再交付。 */
  prefetchTimedOut: number;
  /** 显式回忆时真正等待预取的累计毫秒数。 */
  prefetchWaitedMs: number;
}

/** 预取时间参数；生产用默认值，测试可以缩短以免依赖真实墙钟。 */
export interface MemoryPrefetchTiming {
  /** 整个候选任务的交付期限。 */
  totalDeadlineMs: number;
  /** 显式依赖记忆时的最大等待。 */
  explicitWaitMs: number;
  /** 从总期限里为词法兜底预留的余量。 */
  fallbackReserveMs: number;
}

/** 一个执行主体的记忆变更观测；`files` 是去重后的逻辑文件名。 */
export interface MemoryOperationActorStats {
  save: number;
  forget: number;
  failures: number;
  /** 工具成功返回但没有改变存储（例如 forget 未命中）。 */
  noops: number;
  files: string[];
}

/** 按执行主体分开的 memory_save/memory_forget 观测。 */
export interface MemoryOpsStats {
  main: MemoryOperationActorStats;
  extractor: MemoryOperationActorStats;
}

/** 抽取被跳过的原因；键固定，方便 CLI 与脚本对齐。 */
export type MemoryExtractionSkipReason =
  | "no-content"
  | "trivial"
  | "failed-no-signal"
  | "direct-writes-only"
  | "generation-changed"
  | "budget"
  | "cancelled"
  | "persist-failed"
  | "outbox-full";

export type MemoryExtractionSkipReasons = Record<MemoryExtractionSkipReason, number>;

/** 会话侧抽取统计：Extractor 的账 + 生命周期计数 + 跳过原因。 */
export interface MemorySessionExtractionStats extends MemoryExtractionStats {
  /** 已启动的抽取任务数（在异步模型请求开始前同步增加）。 */
  started: number;
  /** 已经拿到结果并记账的抽取任务数；包括 prompt 为空的 skipped 结果。 */
  completed: number;
  /** 被 abort（flush 超时 / Ctrl+C）的抽取任务数。 */
  cancelled: number;
  /** 真正失败（非取消）的抽取任务数；与 `failures` 同口径。 */
  failed: number;
  /** abort 后在 grace 窗口内仍未结算、状态未知的抽取任务数。 */
  incomplete: number;
  /** 当前是否仍有抽取在飞。 */
  inFlight: boolean;
  skipReasons: MemoryExtractionSkipReasons;
}

/**
 * 注入统计。
 *
 * `requestsWithContext` / `bytesSent` 是**渲染/尝试发送**的口径：`contextMessage()` 每次被 Core
 * 调用都算一次，即使 Core 随后因为预算把整块丢掉。真正进了请求的字节数以
 * `Agent.transientContextStats` 为准；CLI 必须把两者分开显示，不能把 dropped 的块说成已发送。
 *
 * `cumulativeTopicBytes` 只累计本 Session 首次真正进入注入消息的主题正文（重复请求同一主题不重复计），
 * 上限 32KB；索引另有 25KB 上限，不占这份额度。
 */
export interface MemoryInjectionStats {
  calls: number;
  requestsWithContext: number;
  bytesSent: number;
  estimatedTokens: number;
  droppedBytes: number;
  failures: number;
  cumulativeTopicBytes: number;
  budgetExhausted: boolean;
  /** 本 Session 真正发出去过的主题逻辑文件名（去重、排序）；被丢弃的注入不计入。 */
  sentFiles: string[];
}

/** 会话统计快照；选择与抽取的账分开，不混进主 Agent 的 `sessionStats`。 */
export interface MemoryStats {
  enabled: boolean;
  initialized: boolean;
  selection: MemorySelectionStats;
  extraction: MemorySessionExtractionStats;
  injection: MemoryInjectionStats;
  ops: MemoryOpsStats;
  outbox: MemoryOutboxStats;
  failures: number;
  lastError?: string;
}

/** 一次会话删除的结果；`skipped` 区分「被拒绝」与「真的删了」。 */
export interface SessionForgetResult {
  sessionId: string;
  deleted: boolean;
  skipped: boolean;
  reason?: string;
  /** 实际删除的绝对路径；只用于宿主诊断，不发给模型。 */
  removed: string[];
}

/** 安全 GC 的结果：删除的会话与每个跳过原因。 */
export interface SessionGcResult {
  deleted: string[];
  skipped: Array<{ sessionId: string; reason: string }>;
}

/** `MemorySession` 的装配参数；两个客户端分开，便于给选择器/抽取器不同预算或测试替身。 */
export interface MemorySessionOptions {
  root: string;
  env?: NodeJS.ProcessEnv;
  selectorClient: ChatClient;
  extractorClient: ChatClient;
  signal: AbortSignal;
  enabled?: boolean;
  /** 当前会话 ID；写入主题时作为来源记录，供会话删除的依赖检查使用。 */
  currentSessionId?: string;
  /** 预取时间参数；省略时使用 5 秒总期限 / 2 秒显式等待。 */
  prefetchTiming?: Partial<MemoryPrefetchTiming>;
  /**
   * 自动 Dream 的开关与门槛；默认关闭。显式开启后仍受单飞行锁、间隔、失败冷却与
   * 「没有可整理内容」判断约束。
   */
  autoDream?: {
    enabled: boolean;
    minIntervalMs?: number;
    failureBackoffMs?: number;
    /** 至少有这么多条已结算审阅记录且成功整理之后新增过，才值得自动整理。 */
    minSettledReviews?: number;
    /** 默认至少看到这么多个「其他」有真实业务 Run 的会话才自动整理。 */
    minOtherSessions?: number;
    /** 同一宿主内两次真实会话扫描的最短间隔。 */
    scanThrottleMs?: number;
  };
  /** 自动 Dream 的时钟；测试可以注入确定性时间。 */
  now?: () => number;
}

/** 一次工具结果的宿主侧快照；`recordToolResult()` 只做同步 push，不异步等待。 */
interface RecordedToolResult {
  content: string;
  isError: boolean;
  toolName: string;
}

/**
 * 最近一次 `contextMessage()` 生成、等待 Core 回执的注入。
 *
 * Core 会在真的发出 / 最终丢掉时回调 `recordTransientOutcome()`；32KB 额度只能在
 * `sent:true` 时扣，`sent:false` 时一个字节都不能算。服务端溢出会先发后丢，
 * 所以还要记住这次已经扣了哪些主题，好在随后的 dropped 回执里原样退回。
 */
interface PendingInjection {
  topics: Array<{ filename: string; bytes: number }>;
  charged: boolean;
  chargedBytes: number;
  chargedFilenames: string[];
}

/** 一次在飞抽取的生命周期状态；cancelled/incomplete 每任务最多记一次。 */
interface ExtractionTask {
  controller: AbortController;
  jobId: string;
  claimToken: string;
  source: "live" | "recovery";
  cancelledCounted: boolean;
  incompleteReported: boolean;
  finalized: boolean;
}

/** 内部可变的 ops 计数；对外快照把 files 转成排序数组。 */
interface MutableOperationStats {
  save: number;
  forget: number;
  failures: number;
  noops: number;
  files: Set<string>;
}

function emptyOperationStats(): MutableOperationStats {
  return { save: 0, forget: 0, failures: 0, noops: 0, files: new Set() };
}

function emptySkipReasons(): MemoryExtractionSkipReasons {
  return {
    "no-content": 0,
    "trivial": 0,
    "failed-no-signal": 0,
    "direct-writes-only": 0,
    "generation-changed": 0,
    "budget": 0,
    "cancelled": 0,
    "persist-failed": 0,
    "outbox-full": 0,
  };
}

/**
 * Auto Memory 的 Host 侧协调器：一个 Session 一个实例。
 *
 * 失败策略：初始化失败就关闭记忆；选择/注入/抽取失败只记统计；`contextMessage()` 同步且绝不抛；
 * `afterRun()` 不阻塞主流程，抽取失败即丢，不排队、不重试。
 */
export class MemorySession {
  private readonly root: string;

  private readonly env?: NodeJS.ProcessEnv;

  private readonly selectorClient: ChatClient;

  private readonly extractorClient: ChatClient;

  private readonly signal: AbortSignal;

  private readonly requestedEnabled: boolean;

  /** 当前会话 ID；有它时，主 Agent 写入的主题会记录这个来源，删除会话前能据此拒绝。 */
  private currentSessionId: string | undefined;

  /** 预取时间参数；所有默认值都从这里取，测试可整体缩短。 */
  private readonly prefetchTiming: MemoryPrefetchTiming;

  private readonly autoDreamEnabled: boolean;

  private readonly autoDreamMinIntervalMs: number;

  private readonly autoDreamFailureBackoffMs: number;

  private readonly autoDreamMinSettledReviews: number;
  private readonly autoDreamMinOtherSessions: number;
  private readonly autoDreamScanThrottleMs: number;

  private readonly now: () => number;

  /** 本进程内的自动 Dream 单飞行；与手动 `dream()` 共用 `dreamInFlight`。 */
  private autoDreamScheduled = false;

  /** 当前自动 Dream 评估的 promise；退出/测试用它做有界等待。 */
  private autoDreamPromise: Promise<void> | undefined;

  /** 正在推进审阅游标的后台写；自动 Dream 必须等它落盘后再判断。 */
  private reviewSettling: Promise<void> | undefined;

  /** 当前在飞 Run 的单调编号；预取交付只认启动它的那个 Run。 */
  private runSequence = 0;

  private activeRun = 0;

  /** 最近一次自动 Dream 尝试的墙钟；内存节流，配合磁盘状态做跨进程判断。 */
  private lastAutoDreamAttemptAt: number | undefined;

  /** 最近一次真实会话目录扫描；扫描本身有 10 分钟节流，不因每次 Run 反复读盘。 */
  private lastAutoDreamScanAt: number | undefined;
  private lastAutoDreamScan: { count: number; upperBound: string; complete: boolean } | undefined;

  /** 上次扫描采用的基线；基线变了就必须重扫，不能用旧计数冒充新范围。 */
  private lastAutoDreamScanSince: string | null | undefined;

  /** 本轮自动评估冻结的扫描上界；传给 runDream 与成功时间分开记录。 */
  private pendingDreamScanUpperBound: string | undefined;

  private autoDreamRuns = 0;

  private autoDreamSkipped = 0;

  private autoDreamFailures = 0;

  private lastAutoDreamReason: string | undefined;

  /** 本进程已真正跑过的自动 Dream 数；与手动 `dream()` 分开观测。 */
  get autoDreamStats(): { runs: number; skipped: number; failures: number; reason?: string } {
    return {
      runs: this.autoDreamRuns,
      skipped: this.autoDreamSkipped,
      failures: this.autoDreamFailures,
      ...(this.lastAutoDreamReason === undefined ? {} : { reason: this.lastAutoDreamReason }),
    };
  }

  private directory: string | undefined;

  private store: MemoryStore | undefined;

  /** Outbox 初始化失败只关闭持久化抽取，不关闭记忆工具/选择/注入。 */
  private outbox: MemoryOutbox | undefined;

  /** 给宿主的启动/持久化提示；CLI/TUI 通过 `drainNotices()` 取走。 */
  private readonly notices: string[] = [];

  private disabled = false;

  private initialized = false;

  private lastError: string | undefined;

  private failures = 0;

  /** 本次 Run 选中的逻辑文件名；只由已交付的预取写入，不预读正文。 */
  private selectedFilenames: string[] = [];

  /** 本 Session 已经注入过的文件；只用于统计，失效后会被删除，不是永久排除集合。 */
  private readonly surfaced = new Set<string>();

  /** 当前 Run 拥有的预取句柄；Run 结束、reset、切换任务时只能由所有者关闭。 */
  private prefetch: PrefetchTask | undefined;

  /**
   * 已完成但尚未在合法请求边界交付的预取结果。
   *
   * 预取 promise 完成只产出候选，不直接改 `selectedFilenames`；真正交付发生在 `contextAttachments()`
   * 的请求边界。这样在途请求的快照不会被迟到结果改写，一次结果也只交付一次。
   */
  private readyPrefetch: { runId: number; paths: string[] } | undefined;

  /**
   * 本 Session 已经计入 32KB 累计额度的主题。每次请求都会重发同一批主题，
   * 但「累计注入」按主题首次真正进入消息计：重复请求不能把额度吃两遍。
   */
  private readonly countedTopics = new Set<string>();

  private cumulativeTopicBytes = 0;

  /** 是否有一次新主题因为剩余额度不足被省略；即使累计还没到 32KB，也应如实标记预算耗尽。 */
  private sessionBudgetBlocked = false;

  /** 等待 Core 回执的最近一次注入；只有它被确认 `sent` 才计入累计额度。 */
  private pendingInjection: PendingInjection | undefined;

  /** 当前/最近 Run 的 Journal 草稿。 */
  private journalTask = "";

  private journalStartedAt = 0;

  /** 当前删除状态；新 Run 捕获，后台写入提交前复核。 */
  private runRetention: { libraryId: string | undefined; forgetEpoch: number } = {
    libraryId: undefined,
    forgetEpoch: 0,
  };

  /** 本轮 Run 开始前的项目代数；afterRun 用它判断用户在 Run 中是否改过记忆。 */
  private runGeneration = 0;

  /** 本轮主 Agent 成功 save/update 的次数；用来区分「已知保存」与外部代数变更。 */
  private runKnownMutations = 0;

  /** 本轮主 Agent 执行过破坏性变更（forget）；此时整轮抽取都应放弃。 */
  private runDestructiveMutation = false;

  /** 主 Agent 工具是否接入了 onMutation 回调；接入后不再用工具结果 fallback 计数，避免重复。 */
  private mainMutationCallbacksActive = false;

  private readonly directWrites = new Set<string>();

  /** 本 Session 真正送达过的主题文件名；与 32KB 计数分开，按逻辑名去重。 */
  private readonly sentFiles = new Set<string>();

  /** 主 Agent 与 Extractor 的 memory_save/forget 观测。 */
  private readonly ops: { main: MutableOperationStats; extractor: MutableOperationStats } = {
    main: emptyOperationStats(),
    extractor: emptyOperationStats(),
  };

  /** call id → 工具结果；`onToolResult` 是同步观察者，这里只做同步 push。 */
  private readonly toolResults = new Map<string, RecordedToolResult>();

  /** 同一时刻只跑一个 Extractor；job 一律先落盘，不再有内存 pending 覆盖槽位。 */
  private inflight: Promise<void> | undefined;

  /** 串行化“扫描/claim → startJob 注册”；recoverOne 与 scheduleNext 共用。 */
  private scheduling = false;

  /** 正在 claim/注册的 promise；flush 必须等它，否则进程会在 job 落盘后、Extractor 启动前退出。 */
  private schedulingPromise: Promise<void> | undefined;

  /** 本进程是否已经尝试过启动恢复；启动只取 1 个，避免进程内连续跑多个恢复。 */
  private recoveryStarted = false;

  /** `/reset` 递增；老的 claim/注册在跨过 await 后发现 epoch 变了，必须放弃而不是启动。 */
  private epoch = 0;

  /** `/reset` 后仍未 settle 的旧抽取数；在这些僵尸结算前禁止启动第二个 Extractor。 */
  private zombieRuns = 0;

  private extractionAbort: AbortController | undefined;

  /** 当前在飞任务的取消/不完整/最终化标记；每任务一份。 */
  private extractionTask: ExtractionTask | undefined;

  /** 显式 Dream 的单飞行；只有当前 Session 拥有者能关闭它。 */
  private dreamInFlight: Promise<DreamResult> | undefined;

  /** 当前 Dream 的派生取消；退出/重置时用它在有界等待超时后停止新请求。 */
  private dreamAbort: AbortController | undefined;

  /** 本进程已经启动过的 job；失败后回 pending 也不在本进程重试。 */
  private readonly attemptedThisProcess = new Set<string>();

  /** 连续实质失败的同起点范围；达到 3 次后暂停自动重试。 */
  private readonly failureRange = new Map<string, number>();

  /** 已经成功落盘的 (文件名, revision)，重审时重复写入按 unchanged 处理。 */
  private readonly appliedRevisions = new Map<string, string>();

  /** 本进程 live job 的原始 Journal（含工具证据）；恢复路径没有原始 Journal，只能读落盘投影。 */
  private readonly liveJournals = new Map<string, RunJournal>();

  /** flush 已放弃等待或会话已退出：之后到达的晚结果不能再改统计/ops。 */
  private extractionFinalized = false;

  /** flush 超时后不再调度新任务，避免进程退出前又启动新的抽取。 */
  private stopScheduling = false;

  private readonly selection: MemorySelectionStats = {
    ...emptyMemoryUsage(),
    requests: 0,
    ms: 0,
    failures: 0,
    timeouts: 0,
    fallbackSelections: 0,
    selectedFiles: [],
    usage: emptyMemoryUsage(),
    prefetchStarted: 0,
    prefetchDelivered: 0,
    prefetchUnused: 0,
    prefetchCancelled: 0,
    prefetchTimedOut: 0,
    prefetchWaitedMs: 0,
  };

  private readonly extraction: MemorySessionExtractionStats = {
    ...emptyMemoryUsage(),
    runs: 0,
    skipped: 0,
    steps: 0,
    requests: 0,
    toolCalls: 0,
    ms: 0,
    failures: 0,
    started: 0,
    completed: 0,
    cancelled: 0,
    failed: 0,
    incomplete: 0,
    inFlight: false,
    outcomes: { saved: 0, done: 0, other: 0 },
    usage: emptyMemoryUsage(),
    skipReasons: emptySkipReasons(),
  };

  private readonly injection: MemoryInjectionStats = {
    calls: 0,
    requestsWithContext: 0,
    bytesSent: 0,
    estimatedTokens: 0,
    droppedBytes: 0,
    failures: 0,
    cumulativeTopicBytes: 0,
    budgetExhausted: false,
    sentFiles: [],
  };

  constructor(options: MemorySessionOptions) {
    if (options === null || typeof options !== "object") throw new Error("memory session options must be an object");
    if (typeof options.root !== "string" || options.root.trim() === "") {
      throw new Error("memory session requires a non-empty root");
    }
    this.root = options.root;
    this.env = options.env;
    this.selectorClient = options.selectorClient;
    this.extractorClient = options.extractorClient;
    this.signal = options.signal;
    this.requestedEnabled = options.enabled ?? true;
    this.currentSessionId = options.currentSessionId;
    this.prefetchTiming = {
      totalDeadlineMs: options.prefetchTiming?.totalDeadlineMs ?? PREFETCH_TOTAL_DEADLINE_MS,
      explicitWaitMs: options.prefetchTiming?.explicitWaitMs ?? EXPLICIT_RECALL_WAIT_MS,
      fallbackReserveMs: options.prefetchTiming?.fallbackReserveMs ?? PREFETCH_FALLBACK_RESERVE_MS,
    };
    this.autoDreamEnabled = options.autoDream?.enabled === true;
    this.autoDreamMinIntervalMs = options.autoDream?.minIntervalMs ?? DEFAULT_AUTO_DREAM_MIN_INTERVAL_MS;
    this.autoDreamFailureBackoffMs = options.autoDream?.failureBackoffMs ?? DEFAULT_AUTO_DREAM_FAILURE_BACKOFF_MS;
    this.autoDreamMinSettledReviews = options.autoDream?.minSettledReviews ?? 1;
    this.autoDreamMinOtherSessions = options.autoDream?.minOtherSessions ?? DEFAULT_AUTO_DREAM_MIN_OTHER_SESSIONS;
    this.autoDreamScanThrottleMs = options.autoDream?.scanThrottleMs ?? DEFAULT_AUTO_DREAM_SCAN_THROTTLE_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * 解析目录并初始化 Store；失败只关闭记忆，不抛出。重复调用是 no-op。
   *
   * 为什么初始化失败要整个关掉：记忆是可选能力；目录不可写、路径越界或索引坏到读不出时，
   * 继续读写只会制造半截状态，主任务却可能因此变红。
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (!this.requestedEnabled) {
      this.disabled = true;
      return;
    }
    try {
      const directory = await resolveMemoryDir({ root: this.root, env: this.env });
      const store = new MemoryStore(directory);
      await store.initialize();
      this.directory = directory;
      this.store = store;
      await this.initializeOutbox(store);
    } catch (error) {
      this.disabled = true;
      this.directory = undefined;
      this.store = undefined;
      this.outbox = undefined;
      this.noteFailure("initialize", error);
    }
  }

  /**
   * Outbox 是可选能力：目录建不出来时只关闭“持久化抽取/恢复”，记忆工具、选择、注入仍可用。
   * 启动只做建目录 + 有界 readdir 计数，不在关键路径解析 job。
   */
  private async initializeOutbox(store: MemoryStore): Promise<void> {
    try {
      const outbox = new MemoryOutbox(store.outboxHost());
      await outbox.open();
      this.outbox = outbox;
      const records = await outbox.countJobFiles();
      if (records > 0) {
        this.notices.push(
          `[memory] ${records} recovery record(s) on disk; they are not visible to the first run until applied`,
        );
        this.scheduleRecovery();
      }
    } catch (error) {
      this.outbox = undefined;
      this.noteFailure("outbox", error);
      this.notices.push(
        `[memory] durable extraction disabled: ${describeError(error)}`,
      );
    }
  }

  /** 取走并清空一次性提示；CLI/TUI 负责打印，Session 自己不碰 UI。 */
  drainNotices(): string[] {
    return this.notices.splice(0);
  }

  /** 显式整理入口：有界、只读历史、无 Shell/写项目权限；不推进审阅游标、不删除历史。 */
  dream(): Promise<DreamResult> {
    if (!this.isActive() || this.store === undefined) {
      return Promise.resolve({
        ran: false,
        success: false,
        skipped: true,
        reason: "memory is disabled",
        requests: 0,
        toolCalls: 0,
        usage: emptyMemoryUsage(),
        ms: 0,
        state: {
          version: 1,
          lastSuccessfulAt: null,
          scannedThrough: null,
          lastAttemptAt: null,
          lastFailureAt: null,
          consecutiveFailures: 0,
        },
      });
    }
    if (this.dreamInFlight !== undefined) return this.dreamInFlight;
    // 每次 Dream 一个派生取消：退出/重置时有界等待超时后可以真正停掉它的新请求。
    const controller = new AbortController();
    this.dreamAbort = controller;
    const signals = [controller.signal];
    if (this.signal !== undefined) signals.push(this.signal);
    const run = runDream({
      store: this.store,
      client: this.extractorClient,
      root: this.root,
      env: this.env,
      signal: AbortSignal.any(signals),
      now: this.now,
      ...(this.currentSessionId === undefined ? {} : { currentSessionId: this.currentSessionId }),
      ...(this.pendingDreamScanUpperBound === undefined ? {} : { scanUpperBound: this.pendingDreamScanUpperBound }),
    });
    const settled = run.finally(() => {
      this.pendingDreamScanUpperBound = undefined;
      if (this.dreamAbort === controller) this.dreamAbort = undefined;
      if (this.dreamInFlight === settled) this.dreamInFlight = undefined;
    });
    this.dreamInFlight = settled;
    return settled;
  }

  /**
   * 自动 Dream 的廉价门槛：不读模型、不扫描全部历史，只看内存标志、审阅游标与 `.dream-state.json`。
   *
   * 触发条件（全部满足才调度）：
   *   - 显式开启；记忆可用；当前没有 Run、没有在飞抽取、没有正在进行的 Dream；
   *   - 至少有一次已结算的审阅记录，且成功整理之后新增过记录（记录上界变化）；
   *   - 距离上次成功整理超过最小间隔，且不在失败冷却中。
   *
   * 调度本身不阻塞 afterRun：只登记一个后台 promise，失败只记账。取消/reset/退出时
   * `flush()` 用短窗口等待，超过就 abort，绝不把 Dream 的 120 秒期限叠到宿主退出上。
   */
  private scheduleAutoDream(): void {
    if (!this.autoDreamEnabled || this.autoDreamScheduled) return;
    if (!this.isActive() || this.store === undefined) return;
    if (this.activeRun !== 0) {
      this.autoDreamSkipped++;
      this.lastAutoDreamReason = "a run is active";
      return;
    }
    if (this.inflight !== undefined || this.schedulingPromise !== undefined || this.zombieRuns > 0) {
      this.autoDreamSkipped++;
      this.lastAutoDreamReason = "an extraction is in flight";
      return;
    }
    if (this.dreamInFlight !== undefined) {
      this.autoDreamSkipped++;
      this.lastAutoDreamReason = "dream is already running";
      return;
    }
    this.autoDreamScheduled = true;
    const evaluation = this.evaluateAutoDream().finally(() => {
      this.autoDreamScheduled = false;
      if (this.autoDreamPromise === evaluation) this.autoDreamPromise = undefined;
    });
    this.autoDreamPromise = evaluation;
  }

  /** 读取游标与 Dream 状态，判断是否有「值得整理的新内容」；只有满足门槛才真正运行。 */
  private async evaluateAutoDream(): Promise<void> {
    const store = this.store;
    if (store === undefined || !this.isActive()) return;
    try {
      const state = await this.reviewState().catch((error) => {
        this.noteFailure("review read", error);
        return undefined;
      });
      if (state === undefined) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "memory review state is unavailable";
        return;
      }
      if (state.records.length < this.autoDreamMinSettledReviews) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "no settled review records to consolidate";
        return;
      }
      // 只有真正审阅过（reviewed）的范围才有可整理内容；skipped-no-evidence / retention-excluded 不算。
      const newestReviewed = [...state.records]
        .reverse()
        .find((record) => record.status === "reviewed");
      if (newestReviewed === undefined) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "no reviewed range to consolidate";
        return;
      }
      const dreamState = await loadDreamState(store.directory).catch(() => undefined);
      if (dreamState === undefined) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "dream state is unreadable";
        return;
      }
      // 冻结的基线与完成时间分开：整理期间新增的会话/审阅记录不会被本次完成时间吞掉。
      const baseline = dreamState.scannedThrough ?? dreamState.lastSuccessfulAt;
      // 失败冷却：任何一次实质失败后至少等 failureBackoffMs；连续三次失败由 runDream 自己暂停。
      if (dreamState.lastFailureAt !== null &&
        this.now() - Date.parse(dreamState.lastFailureAt) < this.autoDreamFailureBackoffMs) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "dream is in failure backoff";
        return;
      }
      if (dreamState.lastSuccessfulAt !== null &&
        this.now() - Date.parse(dreamState.lastSuccessfulAt) < this.autoDreamMinIntervalMs) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "last successful dream is still within the minimum interval";
        return;
      }
      // 只有「上次扫描上界之后确实新增过已审阅内容」才值得再花一次请求：
      // skipped-no-evidence / retention-excluded 没有可整理内容，不算新信号。
      if (baseline !== null && Date.parse(newestReviewed.createdAt) <= Date.parse(baseline)) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "no new settled review range since the last dream";
        return;
      }
      // 目录扫描是低频、有界且可节流的；扫描不完整时不猜数量，直接放弃自动整理。
      const nowMs = this.now();
      let scan = this.lastAutoDreamScan;
      const scanExpired = this.lastAutoDreamScanAt === undefined ||
        nowMs - this.lastAutoDreamScanAt >= this.autoDreamScanThrottleMs;
      if (scan === undefined || scanExpired || this.lastAutoDreamScanSince !== baseline) {
        scan = await this.scanOtherChangedSessions(baseline, nowMs);
        this.lastAutoDreamScan = scan;
        this.lastAutoDreamScanAt = nowMs;
        this.lastAutoDreamScanSince = baseline;
      }
      if (!scan.complete) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = "session history scan is incomplete";
        return;
      }
      if (scan.count < this.autoDreamMinOtherSessions) {
        this.autoDreamSkipped++;
        this.lastAutoDreamReason = `fewer than ${this.autoDreamMinOtherSessions} other changed sessions`;
        return;
      }
      this.pendingDreamScanUpperBound = scan.upperBound;
      this.lastAutoDreamAttemptAt = nowMs;
      this.autoDreamRuns++;
      const result = await this.dream();
      // 运行结果直接看这次调用：手动 Dream 可能与自动评估并行，共享的 promise 不一定是本次结果。
      if (result.ran && !result.success) this.autoDreamFailures++;
    } catch (error) {
      this.autoDreamFailures++;
      this.noteFailure("auto dream", error);
    }
  }

  /**
   * 廉价扫描会话目录，统计「上次整理冻结上界之后」有真实业务 Run 的其他会话。
   *
   * 只数 run-started 的真实业务记录，不把 memory-review / GC / 派生附件写当新会话；
   * 当前会话、已删除会话、损坏/不完整文件都排除。读不到目录或扫描超限时不猜数量：
   * 返回 `complete:false`，自动 Dream 明确跳过。上界在这一刻冻结，整理期间的新记录留给下一轮。
   */
  private async scanOtherChangedSessions(
    baseline: string | null,
    nowMs: number,
  ): Promise<{ count: number; upperBound: string; complete: boolean }> {
    const upperBound = new Date(nowMs).toISOString();
    const empty = { count: 0, upperBound, complete: true };
    if (this.store === undefined) return { ...empty, complete: false };
    let sessionsDir: string;
    let names: string[];
    try {
      sessionsDir = await resolveSessionDir({ root: this.root, env: this.env ?? process.env });
      names = await readdir(sessionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      return { ...empty, complete: false };
    }
    let deleted: Set<string>;
    try {
      deleted = new Set((await this.store.sessionDeletions()).map((entry) => entry.sessionId));
    } catch {
      return { ...empty, complete: false };
    }
    const canonicalRoot = await canonicalProjectRoot(this.root).catch(() => undefined);
    if (canonicalRoot === undefined) return { ...empty, complete: false };
    const projectKey = projectKeyForRoot(canonicalRoot);
    const candidates = names.filter((name) => /^[0-9a-f-]{36}\.jsonl$/i.test(name)).sort();
    const complete = candidates.length <= AUTO_DREAM_MAX_SCAN_FILES;
    let count = 0;
    for (const name of candidates.slice(0, AUTO_DREAM_MAX_SCAN_FILES)) {
      const sessionId = name.slice(0, -".jsonl".length);
      if (sessionId === this.currentSessionId || deleted.has(sessionId)) continue;
      const file = path.join(sessionsDir, name);
      const info = await lstat(file).catch(() => undefined);
      if (info === undefined || !info.isFile() || info.isSymbolicLink()) continue;
      const parsed = await readSessionFile(file).catch(() => undefined);
      if (parsed === undefined || parsed.tornTail || parsed.diagnostics.length > 0) continue;
      const first = parsed.records[0];
      if (first?.type !== "session-created" || first.projectKey !== projectKey) continue;
      // 只数真实业务 Run：自动抽取/Dream 不写 run-started，memory-review 也不是会话文件。
      const hasNewRun = parsed.records.some((record) =>
        record.type === "run-started" &&
        (baseline === null || Date.parse(record.timestamp) > Date.parse(baseline)) &&
        Date.parse(record.timestamp) <= nowMs);
      if (hasNewRun) count += 1;
    }
    return { count, upperBound, complete };
  }

  /** 退出/重置时给在飞自动 Dream 一个有界窗口；超过就 abort，不再等它的完整期限。 */
  private async flushAutoDream(timeoutMs: number): Promise<void> {
    const pending = this.autoDreamPromise ?? this.dreamInFlight;
    if (pending === undefined) return;
    await this.waitForPromise(pending, timeoutMs);
    // 窗口用完仍未结算：abort 派生信号，禁止它继续发起新请求；已有写入按真实结果保留。
    if (this.dreamInFlight !== undefined && this.dreamAbort !== undefined) {
      this.dreamAbort.abort(new Error("dream flush timeout"));
    }
  }

  /** 有界等待一个 promise；到期只停止宿主等待，不取消对方的真实工作。 */
  private async waitForPromise(pending: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([pending.then(() => undefined, () => undefined), timedOut]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * 有界等待自动 Dream 结算；只给测试与宿主诊断用，不改变调度/取消语义。
   * 生产退出走 `flush()`，它自带短窗口。
   *
   * 轮询是必要的：`afterRun` 只登记「审阅结算 → 自动 Dream」这条链，调用方拿到控制权时
   * 评估可能还没开始；固定等一次 promise 会误判成「没有调度」。
   */
  async waitForAutoDream(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    // 先等审阅游标落盘：自动 Dream 的调度链在它之后才登记。
    if (this.reviewSettling !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining > 0) await this.waitForPromise(this.reviewSettling, remaining);
    }
    while (this.autoDreamScheduled || this.autoDreamPromise !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      if (this.autoDreamPromise !== undefined) {
        await this.flushAutoDream(remaining);
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
    }
  }

  /** 当前会话审阅游标；文件损坏/回退时抛错，绝不静默重置。 */
  async reviewState(): Promise<MemoryReviewState> {
    return this.readReview(this.currentSessionId);
  }

  /** 有历史的会话各用独立文件，未开历史时不冒用任一 JSONL 的身份。 */
  private reviewFile(sessionId?: string): string {
    if (this.directory === undefined) throw new Error("memory directory is not initialized");
    if (sessionId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) {
      throw new Error("invalid memory review session id");
    }
    return path.join(this.directory, sessionId === undefined ? ".memory-review-no-history.json" : `.memory-review.${sessionId}.json`);
  }

  private async readReview(sessionId?: string): Promise<MemoryReviewState> {
    if (!this.isActive() || this.directory === undefined) {
      throw new Error("memory review state unavailable while memory is disabled");
    }
    const file = this.reviewFile(sessionId);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const empty: MemoryReviewState = {
          sessionId: sessionId ?? "standalone",
          settledThrough: null,
          counts: { reviewed: 0, skippedNoEvidence: 0, retentionExcluded: 0, pending: 0 },
          consecutiveFailures: 0,
          records: [],
        };
        return structuredClone(empty);
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    const state = parseReviewState(parsed, sessionId ?? "standalone");
    if (state === undefined) {
      throw new Error("memory review state is corrupt or belongs to another session");
    }
    return state;
  }

  /**
   * 提交一段连续审阅结果；只有真实终态才推进 settledThrough。
   * 部分成功/取消/预算终止写入 pending，不计实质失败；三次连续实质失败暂停自动重试。
   */
  async settleReview(input: ReviewInput): Promise<MemoryReviewState> {
    return this.writeReview(this.currentSessionId, input);
  }

  /** 跨进程共用 Store 短锁。读取、校验、落盘放在同一临界区，不缓存别的进程会推进的游标。 */
  private async writeReview(
    sessionId: string | undefined, input: ReviewInput | Omit<ReviewInput, "fromExclusive">,
  ): Promise<MemoryReviewState> {
    if (this.store === undefined) throw new Error("memory directory is not initialized");
    const store = this.store;
    return store.withLock(async () => {
      if (sessionId !== undefined && store.sessionDeletionSync(sessionId) !== undefined) {
        throw new Error("cannot review a deleted session");
      }
      const state = await this.readReview(sessionId);
      if ("fromExclusive" in input && state.settledThrough !== input.fromExclusive) {
        throw new Error("memory review range is not continuous with settledThrough");
      }
      if (state.records.some((record) => record.through === input.through)) return state;
      if (input.substantiveFailure === true) state.consecutiveFailures += 1;
      else if (input.status === "reviewed" || input.status === "skipped-no-evidence" ||
        input.status === "retention-excluded") state.consecutiveFailures = 0;
      if (state.consecutiveFailures >= 3) {
        state.pausedUntil = new Date(Date.now() + 3_600_000).toISOString();
      }
      const advancing = input.status === "reviewed" || input.status === "skipped-no-evidence" ||
        input.status === "retention-excluded";
      if (advancing && state.pausedUntil === undefined) {
        const record: MemoryReviewRecord = {
          reviewId: randomUUID(),
          fromExclusive: state.settledThrough,
          through: input.through,
          status: input.status,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          operations: input.operations ?? { saved: 0, unchanged: 0, deleted: 0 },
          createdAt: new Date(this.now()).toISOString(),
        };
        state.records.push(record);
        state.settledThrough = input.through;
        if (input.status === "reviewed") state.counts.reviewed += 1;
        else if (input.status === "skipped-no-evidence") state.counts.skippedNoEvidence += 1;
        else state.counts.retentionExcluded += 1;
      } else if (!advancing) {
        state.counts.pending += 1;
      }
      const file = this.reviewFile(sessionId);
      const temporary = `${file}.tmp-${randomUUID()}`;
      await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, file);
      return state;
    });
  }

  /**
   * 有界等待当前注册/抽取结算；只给测试与宿主诊断用，不改变取消/调度语义。
   * 生产退出仍走 `flush()`（它还会 abort/记 incomplete）。
   */
  async waitForIdle(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.schedulingPromise !== undefined || this.inflight !== undefined || this.zombieRuns > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const current = this.inflight ?? this.schedulingPromise;
      if (current === undefined) {
        // reset 后的僵尸没有可等待的 promise；轮询它的占位计数，仍有界。
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
        continue;
      }
      await this.waitForExtraction(current, remaining);
    }
  }

  /** 记忆目录；关闭或初始化失败时 undefined。 */
  get memoryDir(): string | undefined {
    return this.isActive() ? this.directory : undefined;
  }

  /** 只进 System Prompt 的可信规则；关闭时返回空串，调用方可以安全拼接。 */
  systemRules(): string {
    return this.isActive() ? MEMORY_SYSTEM_RULES : "";
  }

  /**
   * 生成这一次请求要发的瞬态 user 消息；**必须同步**（Core 的 provider 是同步函数）。
   *
   * 每次都重新读索引与选中主题：文件被外部删除就跳过，被更新就用新正文；因此当前 Run 内的
   * 删除/更新在下一次请求立即失效旧内容，不需要等下一次 `prepareRun`。
   */
  contextMessage(): Message | undefined {
    if (!this.isActive() || this.store === undefined) return undefined;
    // 与附件通道同一规则：预取只在请求边界交付，迟到结果不会改写已在途的快照。
    this.deliverPrefetch();
    this.injection.calls++;
    // 上一次注入要么已经被 Core 回执（charged 保持或已丢弃），要么根本没有发出去；
    // 新的一次 prepare 会重新生成消息，旧回执不再适用。
    this.pendingInjection = undefined;
    try {
      let index: MemoryIndex = { text: "", lines: 0, bytes: 0, truncated: false };
      try {
        index = this.store.readIndexSync();
      } catch (error) {
        this.injection.failures++;
        this.noteFailure("injection index", error);
      }

      const topics: MemoryInjectionTopic[] = [];
      let totalBytes = 0;
      const omitted: string[] = [];
      let sessionOmittedBytes = 0;
      let remainingTopicBytes = MAX_SESSION_INJECTED_TOPIC_BYTES - this.cumulativeTopicBytes;
      let stoppedBySessionBudget = false;
      for (const filename of this.selectedFilenames) {
        const alreadyCounted = this.countedTopics.has(filename);
        try {
          const read = this.store.readSync(filename);
          // 选中的文件在 prepareRun 之后被删除/忘记是正常竞态：跳过它，不注入旧内容。
          this.assertRetentionAllowed(read.header.filename, read.revision);
          // 已计入额度的主题重复发送不重复占额度；新的主题装不下时，和 8KB 预算一样停下来，
          // 不再尝试后面更小的主题 —— 选择顺序就是相关性顺序。
          if (!alreadyCounted && (stoppedBySessionBudget || read.bytes > remainingTopicBytes)) {
            stoppedBySessionBudget = true;
            omitted.push(filename);
            sessionOmittedBytes += read.bytes;
            continue;
          }
          topics.push({
            filename: read.filename,
            name: read.header.name,
            ...(read.header.type === undefined ? {} : { type: read.header.type }),
            content: read.content,
            bytes: read.bytes,
            mtimeMs: read.header.mtimeMs,
            ageDays: ageDays(read.header.mtimeMs),
            truncated: read.truncated,
          });
          totalBytes += read.bytes;
          if (!alreadyCounted) remainingTopicBytes -= read.bytes;
        } catch (error) {
          // 选中的文件在 prepareRun 之后被删除是正常竞态：跳过它，不注入旧内容。
          this.injection.failures++;
          this.noteFailure(`injection ${filename}`, error);
        }
      }

      const injection: MemoryInjection = { index, topics, totalBytes, omitted };
      const rendered = renderMemoryContext(injection);
      if (rendered.message === undefined) return undefined;

      // 8KB/33KB 渲染预算没装下的主题并没有进入这条消息，不能算「已加载」：
      // 从未成功发送过的放回可选择集合，下一次 Run 在额度空出后还有机会注入。
      // 已经成功发送过的主题继续留在 surfaced，不因为后来某次被挤出而重复注入。
      for (const filename of rendered.omitted) {
        if (!this.countedTopics.has(filename)) {
          this.surfaced.delete(filename);
          this.sentFiles.delete(filename);
        }
      }

      // 有一次新主题因为剩余额度不足被省略：即使累计还没到 32KB，也要让宿主看到「预算已满」。
      if (stoppedBySessionBudget) this.sessionBudgetBlocked = true;

      const included = topics
        .filter((topic) => !rendered.omitted.includes(topic.filename))
        .map((topic) => ({ filename: topic.filename, bytes: topic.bytes }));
      this.pendingInjection = {
        topics: included,
        charged: false,
        chargedBytes: 0,
        chargedFilenames: [],
      };
      // 这里只更新「渲染/尝试」统计；32KB 累计要等 Core 回执真正 sent 才扣。
      this.refreshBudgetStats();
      this.injection.requestsWithContext++;
      this.injection.bytesSent += rendered.bytes;
      this.injection.estimatedTokens += Math.ceil(rendered.bytes / 4);
      this.injection.droppedBytes += rendered.omittedBytes + sessionOmittedBytes;
      return rendered.message;
    } catch (error) {
      // 注入是旁路能力：排版/读取失败都不能把主请求打断。
      this.injection.failures++;
      this.noteFailure("injection", error);
      return undefined;
    }
  }

  /**
   * 把这次请求要注入的记忆表达成带身份的附件（`ContextAttachment`）。
   *
   * 与 `contextMessage()` 的差别：附件带 `sourceKey`（主题文件名）与 `revision`（主题内容的
   * revision），Context Engine 据此按实际有效视图去重与失效 —— 不再依赖「曾经选过」的永久集合。
   * 选中的主题在 prepareRun 之后被删除时跳过（返回集合里就没有它），下一次 Run 可重新选择。
   *
   * 必须在 Core 的同步 provider 里调用；内部吞掉所有异常，记忆坏了不影响主任务。
   */
  contextAttachments(): ContextAttachment[] {
    if (!this.isActive() || this.store === undefined) return [];
    // 预取只在合法请求边界交付：这里已经是组装请求的时刻，迟到结果不会改写已在途的快照。
    this.deliverPrefetch();
    this.injection.calls++;
    this.pendingInjection = undefined;
    try {
      let index: MemoryIndex = { text: "", lines: 0, bytes: 0, truncated: false };
      try {
        index = this.store.readIndexSync();
      } catch (error) {
        this.injection.failures++;
        this.noteFailure("injection index", error);
      }
      const topics: MemoryInjectionTopic[] = [];
      const omitted: string[] = [];
      const retainedRevisions = new Map<string, string>();
      let remainingTopicBytes = MAX_SESSION_INJECTED_TOPIC_BYTES - this.cumulativeTopicBytes;
      let stoppedBySessionBudget = false;
      let sessionOmittedBytes = 0;
      for (const filename of this.selectedFilenames) {
        const alreadyCounted = this.countedTopics.has(filename);
        try {
          const read = this.store.readSync(filename);
          this.assertRetentionAllowed(read.header.filename, read.revision);
          retainedRevisions.set(read.filename, read.revision);
          // 已计入额度的主题重复发送不重复占额度；新的主题装不下时停下来，不再尝试后面更小的。
          if (!alreadyCounted && (stoppedBySessionBudget || read.bytes > remainingTopicBytes)) {
            stoppedBySessionBudget = true;
            omitted.push(filename);
            sessionOmittedBytes += read.bytes;
            continue;
          }
          topics.push({
            filename: read.filename,
            name: read.header.name,
            ...(read.header.type === undefined ? {} : { type: read.header.type }),
            content: read.content,
            bytes: read.bytes,
            mtimeMs: read.header.mtimeMs,
            ageDays: ageDays(read.header.mtimeMs),
            truncated: read.truncated,
          });
          if (!alreadyCounted) remainingTopicBytes -= read.bytes;
        } catch (error) {
          // 选中后删除是正常竞态：跳过它，不注入旧内容，下一次 Run 可重新选择。
          this.injection.failures++;
          this.noteFailure(`injection ${filename}`, error);
        }
      }
      const rendered = renderMemoryContext({ index, topics, totalBytes: 0, omitted });
      if (rendered.message === undefined) return [];
      for (const filename of rendered.omitted) {
        if (!this.countedTopics.has(filename)) {
          this.surfaced.delete(filename);
          this.sentFiles.delete(filename);
        }
      }
      if (stoppedBySessionBudget) this.sessionBudgetBlocked = true;
      // 只有真正进入渲染结果的主题才占 32KB 额度：8KB/33KB 渲染预算没装下的主题
      // 从未发出去，记账时不能算已发送，否则会话额度会提前耗尽。
      const included = topics
        .filter((topic) => !rendered.omitted.includes(topic.filename))
        .map((topic) => ({ filename: topic.filename, bytes: topic.bytes }));
      this.pendingInjection = { topics: included, charged: false, chargedBytes: 0, chargedFilenames: [] };
      this.refreshBudgetStats();
      this.injection.requestsWithContext++;
      this.injection.bytesSent += rendered.bytes;
      this.injection.estimatedTokens += Math.ceil(rendered.bytes / 4);
      this.injection.droppedBytes += rendered.omittedBytes + sessionOmittedBytes;
      // 整条渲染结果作为一个附件：revision 绑定删除代数和全部来源 revision。
      // 任何一个来源被删除/改写，sourceKey 不变但 revision 变化，Context Engine 会替换旧版本。
      const retention = this.store.retentionStateSync();
      const identityKey = `${retention.libraryId ?? "legacy"}:${retention.forgetEpoch}`;
      return [{
        type: "memory",
        sourceKey: "auto-memory-context",
        revision: revisionFor(
          `${identityKey}:${JSON.stringify([...retainedRevisions].sort())}`,
        ),
        content: rendered.message.content ?? "",
      }];
    } catch (error) {
      this.injection.failures++;
      this.noteFailure("injection", error);
      return [];
    }
  }

  /** 消费之前再核实删除代数；旧 epoch 的快照不能继续发送。 */
  private assertRetentionAllowed(filename: string, revision: string): void {
    if (this.store === undefined) return;
    try {
      const state = this.store.retentionStateSync();
      const key = `${state.libraryId ?? "legacy"}:${state.forgetEpoch}`;
      const previous = this.prefetch?.consumedRevision ?? this.prefetch?.pendingRevision;
      if (previous !== undefined && previous !== key) {
        throw new Error("memory retention state changed before delivery");
      }
      if (this.prefetch !== undefined) this.prefetch.pendingRevision = key;
      void revision;
      void filename;
    } catch (error) {
      this.injection.failures++;
      this.noteFailure(`retention ${filename}`, error);
      throw error;
    }
  }

  /**
   * Core 对最近一次注入的生命周期回执。
   *
   * 32KB 额度只在 `consumed` 时扣：那时模型真的看到了这批主题。其余阶段一律不动额度：
   *   - `prepared`：只是通过预算、准备发送。请求可能被丢弃、拒绝或取消，不能先扣。
   *   - `attempted`：HTTP 已发出，但上游可能拒绝或连接中断。
   *   - `consumed`：成功响应回来了，这才是「已注入」。
   *   - `dropped`：被预算丢掉或请求失败。如果之前已经扣过（先发后失败），按同一批主题原样退回。
   */
  recordTransientOutcome(event: { phase: "prepared" | "attempted" | "consumed" | "dropped"; chars: number }): void {
    if (!this.isActive()) return;
    const pending = this.pendingInjection;
    if (pending === undefined) return;
    // 只有 consumed 扣额度；prepared/attempted 都是「还没被消费」。
    if (event.phase === "consumed") {
      if (pending.charged) return;
      let chargedBytes = 0;
      const chargedFilenames: string[] = [];
      for (const topic of pending.topics) {
        if (this.countedTopics.has(topic.filename)) continue;
        this.countedTopics.add(topic.filename);
        chargedBytes += topic.bytes;
        chargedFilenames.push(topic.filename);
      }
      this.cumulativeTopicBytes += chargedBytes;
      pending.charged = true;
      pending.chargedBytes = chargedBytes;
      pending.chargedFilenames = chargedFilenames;
      // 真正发出去的主题进入 sentFiles；同一主题重复发送只保留一份。
      for (const topic of pending.topics) this.sentFiles.add(topic.filename);
      this.refreshBudgetStats();
      return;
    }
    // prepared / attempted：不动额度，只是让宿主知道进度。
    if (event.phase !== "dropped") return;
    if (pending.charged) {
      for (const filename of pending.chargedFilenames) this.countedTopics.delete(filename);
      const before = this.cumulativeTopicBytes;
      this.cumulativeTopicBytes = Math.max(0, before - pending.chargedBytes);
      // 回滚真的降低了累计额度时，「剩余装不下新主题」这个判断必须重算：
      // 否则一次 Core 丢弃会把 budgetExhausted 永久粘住，后续 Run 再也不调用选择器。
      if (this.cumulativeTopicBytes < before) {
        this.sessionBudgetBlocked = this.cumulativeTopicBytes >= MAX_SESSION_INJECTED_TOPIC_BYTES;
      }
    }
    // 这条注入没有真正送达。只把「这次 pending 里、且从未成功发送过」的主题放回可选择集合：
    // 更早成功发送的主题仍在 countedTopics 里，必须继续留在 surfaced，不能被一次失败回滚误伤。
    for (const topic of pending.topics) {
      if (!this.countedTopics.has(topic.filename)) {
        this.surfaced.delete(topic.filename);
        this.sentFiles.delete(topic.filename);
      }
    }
    this.pendingInjection = undefined;
    this.refreshBudgetStats();
  }

  /** 刷新累计额度与「是否已满」的公开统计；只读快照，调用方改不到内部计数。 */
  private refreshBudgetStats(): void {
    this.injection.cumulativeTopicBytes = this.cumulativeTopicBytes;
    this.injection.budgetExhausted =
      this.sessionBudgetBlocked || this.cumulativeTopicBytes >= MAX_SESSION_INJECTED_TOPIC_BYTES;
  }

  /**
   * 每个用户 Run 开始前调用一次：先关掉上一轮未交付的预取，再启动本轮的选择任务。
   *
   * 普通任务**不等待**：选择在后台跑，就绪后由 `contextAttachments()` 在合法请求边界交付。
   * 只有显式依赖记忆的任务才通过 `waitForPrefetch()` 最多等 2 秒。无候选/空任务不调用选择器。
   */
  async prepareRun(task: string, signal?: AbortSignal): Promise<void> {
    this.cancelPrefetch();
    this.selectedFilenames = [];
    this.readyPrefetch = undefined;
    this.stopScheduling = false;
    this.runSequence += 1;
    const runId = this.runSequence;
    this.activeRun = runId;
    if (!this.isActive() || this.store === undefined) return;
    const query = task.trim();
    if (query === "" || GREETING.test(query)) return;
    if (this.injection.budgetExhausted) return;
    // 扫描在后台完成；普通任务不等待它，Run 先跑。结果就绪后由请求边界交付。
    void this.startPrefetch(runId, task, signal ?? this.signal);
  }

  /**
   * 启动一次预取：整次任务共用一个 5 秒期限，模型请求从中扣除词法兜底的余量。
   *
   * 任务只产出候选，不改当前请求视图；取消（Run 结束/reset/会话取消）或期限到达时
   * 结果不再交付，也不会被下一个 Run 继承。主动取消不触发词法兜底。
   */
  private startPrefetch(
    runId: number,
    task: string,
    runSignal: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController();
    const startedAt = this.now();
    const deadline = startedAt + this.prefetchTiming.totalDeadlineMs;
    const taskHandle: PrefetchTask = {
      runId,
      startedAt,
      deadline,
      controller,
      promise: Promise.resolve(),
      settled: false,
      cancelled: false,
      cancelledCounted: false,
      requestStarted: false,
      timedOut: false,
      empty: false,
      pendingDelivery: false,
      delivered: false,
      unused: false,
    };
    this.selection.prefetchStarted++;
    this.prefetch = taskHandle;
    const signals = [controller.signal, runSignal];
    if (this.signal !== undefined && this.signal !== runSignal) signals.push(this.signal);
    const signal = AbortSignal.any(signals);
    const selectorBudget = Math.max(
      PREFETCH_MIN_SELECTOR_MS,
      this.prefetchTiming.totalDeadlineMs - this.prefetchTiming.fallbackReserveMs,
    );
    // 总期限计时器：即使选择器不理会 abort，宿主也不再等待，迟到结果不会交付。
    const deadlineTimer = setTimeout(() => {
      taskHandle.timedOut = true;
      this.selection.timeouts++;
      if (!controller.signal.aborted) controller.abort(new Error("memory prefetch deadline reached"));
      this.settlePrefetch(taskHandle, undefined);
    }, this.prefetchTiming.totalDeadlineMs);
    const promise = (async () => {
      let result: MemorySelectionResult | undefined;
      try {
        const headers = await this.store?.list() ?? [];
        // 扫描期间 Run 可能已被替换（prepareRun 重入）、取消或记忆关闭：不再发选择器请求。
        if (signal.aborted || taskHandle.runId !== this.activeRun || this.isAborted()) {
          this.settlePrefetch(taskHandle, undefined);
          return;
        }
        result = await selectMemories({
          client: {
            chat: (...args) => {
              taskHandle.requestStarted = true;
              return this.selectorClient.chat(...args);
            },
          },
          query: task,
          headers,
          alreadySurfaced: this.surfaced,
          signal,
          timeoutMs: selectorBudget,
        });
      } catch (error) {
        this.selection.failures++;
        this.noteFailure("prefetch", error);
      }
      this.settlePrefetch(taskHandle, result);
    })();
    taskHandle.promise = promise.finally(() => clearTimeout(deadlineTimer));
    return taskHandle.promise;
  }

  /**
   * 预取结算：记录统计，并且只在未取消、未超期、仍属于当前 Run 时把候选放进「待交付」槽位。
   *
   * 取消判定先于超期判定：主动取消不该被算成普通超时，也不该触发词法兜底（选择器内部已区分）。
   */
  private settlePrefetch(task: PrefetchTask, result: MemorySelectionResult | undefined): void {
    if (task.settled) return;
    task.settled = true;
    if (result === undefined) {
      if (task.timedOut) {
        this.selection.prefetchTimedOut++;
        this.recordInterruptedSelection(task);
      } else {
        this.notePrefetchCancelled(task);
      }
      return;
    }
    if (task.cancelled || (result.source === "none" && result.requests > 0)) {
      this.notePrefetchCancelled(task);
      return;
    }
    if (this.now() > task.deadline) {
      this.selection.prefetchTimedOut++;
      this.recordInterruptedSelection(task, result.usage);
      return;
    }
    this.recordSelection(result);
    // 空目录与已经全部展示的目录都没有发请求，不能记为一次交付。
    if (result.requests === 0) {
      task.empty = true;
      return;
    }
    // 结果只属于启动它的 Run：Run 已结束/被替换/会话取消时直接丢弃。
    if (task.runId !== this.activeRun || this.isAborted()) {
      this.markPrefetchUnused(task);
      return;
    }
    task.pendingDelivery = true;
    this.readyPrefetch = { runId: task.runId, paths: [...result.paths] };
  }

  /** 取消当前预取；只有仍未结算的任务需要 abort，已结算的只记 unused。 */
  private cancelPrefetch(): void {
    const task = this.prefetch;
    if (task === undefined) return;
    this.prefetch = undefined;
    this.readyPrefetch = undefined;
    if (!task.settled) {
      task.cancelled = true;
      this.notePrefetchCancelled(task);
      if (!task.controller.signal.aborted) task.controller.abort(new Error("memory prefetch cancelled"));
      return;
    }
    this.markPrefetchUnused(task);
  }

  /** 未交付的预取只记一次 unused，不重复计数。 */
  private markPrefetchUnused(task: PrefetchTask): void {
    if (task.empty || task.delivered || task.unused) return;
    task.unused = true;
    this.selection.prefetchUnused++;
  }

  /** 取消只记一次；同一任务不会因为 deadline 与 abort 双路径重复计数。 */
  private notePrefetchCancelled(task: PrefetchTask): void {
    if (task.cancelledCounted) return;
    task.cancelledCounted = true;
    this.selection.prefetchCancelled++;
    this.recordInterruptedSelection(task);
  }

  /** 取消或超期后不接收迟到结果。已发出的请求缺少用量时，账单只能给出下限。 */
  private recordInterruptedSelection(task: PrefetchTask, usage?: MemoryUsage): void {
    if (!task.requestStarted) return;
    task.requestStarted = false;
    const cost = usage ?? { ...emptyMemoryUsage(), unknown: 1, cacheUsageUnknown: 1 };
    this.selection.requests++;
    addUsage(this.selection, cost);
    addUsage(this.selection.usage, cost);
  }

  /**
   * 在合法请求边界交付已完成、仍属于当前 Run 的预取；一次结果只交付一次。
   *
   * 返回是否刚刚交付。只有这里会改 `selectedFilenames`，因此迟到的预取无法改写已在途的快照。
   */
  private deliverPrefetch(): boolean {
    const ready = this.readyPrefetch;
    if (ready === undefined || ready.runId !== this.activeRun) return false;
    this.readyPrefetch = undefined;
    const task = this.prefetch;
    if (task !== undefined && task.runId === ready.runId) {
      task.delivered = true;
      task.pendingDelivery = false;
    }
    // 已在窗口内的主题不重复选择；其余保持选择器的顺序。
    const paths = ready.paths.filter((filename) => !this.surfaced.has(filename));
    this.selectedFilenames = paths;
    for (const filename of paths) this.surfaced.add(filename);
    this.selection.prefetchDelivered++;
    return paths.length > 0;
  }

  /**
   * 显式依赖记忆时最多等 2 秒（或剩余预取期限，取小）。
   *
   * 普通任务不调用它；到期仍未就绪时返回 false，主任务继续，也不会宣称「没有记忆」。
   * 等待本身不取消预取：结果仍可在后续请求边界交付。
   */
  async waitForPrefetch(): Promise<boolean> {
    const task = this.prefetch;
    if (task === undefined) return false;
    if (this.readyPrefetch?.runId === this.activeRun) return this.deliverPrefetch();
    const remainingDeadline = Math.max(0, task.deadline - this.now());
    const waitMs = Math.min(this.prefetchTiming.explicitWaitMs, remainingDeadline);
    const started = this.now();
    await this.waitForPrefetchSettled(task, waitMs);
    this.selection.prefetchWaitedMs += this.now() - started;
    if (this.readyPrefetch?.runId === this.activeRun) return this.deliverPrefetch();
    return false;
  }

  /** 有界等待一个预取 promise；到期只停止宿主等待，不把结果当成已就绪。 */
  private async waitForPrefetchSettled(task: PrefetchTask, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([task.promise.catch(() => {}), timedOut]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 开始一轮 Run 的 Journal；清掉上一轮的工具结果与直接写入。 */
  beginRun(task: string): void {
    if (!this.isActive()) return;
    this.journalTask = task;
    this.journalStartedAt = Date.now();
    // 在 Run 开始前捕获代数与已知变更计数。Run 中的主 Agent save 是「已知」变更，
    // 仍允许抽取其他信息；forget 或来路不明的代数变化才整轮放弃。
    this.runGeneration = this.store?.generationSync() ?? 0;
    this.runRetention = this.store?.retentionStateSync() ?? { libraryId: undefined, forgetEpoch: 0 };
    this.runKnownMutations = 0;
    this.runDestructiveMutation = false;
    this.directWrites.clear();
    this.toolResults.clear();
    this.stopScheduling = false;
  }

  /**
   * 记录一次工具结果（由主 Agent 的 `onToolResult` 同步调用）。
   *
   * 只做内存 push：观察者不是 await 的，异步写盘会拖慢主循环；异常也只记账，不影响工具结果。
   */
  recordToolResult(call: ToolCall, result: string, isError: boolean): void {
    if (!this.isActive()) return;
    try {
      this.toolResults.set(call.id, { content: result, isError, toolName: call.function.name });
      this.noteDirectWriteFromCall(call, result, isError, !this.mainMutationCallbacksActive);
    } catch (error) {
      this.noteFailure("tool result", error);
    }
  }

  /** 主 Agent 直接写入回调的公开入口；CLI 可以把 `createMemoryTools(...).onMutation` 接到这里。 */
  recordDirectWrite(filename: string): void {
    if (typeof filename === "string" && filename !== "") this.directWrites.add(filename);
  }

  /** 主 Agent 用的四个 memory 工具；关闭记忆时返回空数组。 */
  createMainTools(): Tool[] {
    if (!this.isActive() || this.store === undefined) return [];
    // 从这里开始，onMutation 是主 Agent 变更的权威来源；recordToolResult 的文本 fallback
    // 不再重复计数（否则一次 save 会被算成两次，afterRun 会误判成外部变更）。
    this.mainMutationCallbacksActive = true;
    return createMemoryTools(this.store, {
      mode: "main",
      actor: "main",
      ...(this.currentSessionId === undefined ? {} : { sources: [this.currentSessionId] }),
      onOperation: (event) => this.recordOperation("main", event),
      onMutation: (change) => {
        this.noteKnownMutation(change.kind);
        if (change.kind === "save") this.directWrites.add(change.filename);
        else this.directWrites.delete(change.filename);
      },
    });
  }

  /** 把一次 memory_save/forget 观测计入对应 actor；文件只记逻辑名，失败/无效果分开计。 */
  private recordOperation(actor: MemoryOperationActor, event: MemoryOperationEvent): void {
    const target = actor === "main" ? this.ops.main : this.ops.extractor;
    if (!event.ok) {
      target.failures += 1;
      return;
    }
    if (!event.effective) {
      // 成功返回但存储没变（forget 未命中）：不是 save/forget 成功，也不是 failure。
      target.noops += 1;
      return;
    }
    if (event.kind === "save") target.save += 1;
    else target.forget += 1;
    if (event.filename !== undefined) target.files.add(event.filename);
  }

  /** 记一次抽取跳过；`skipped` 总数与按原因计数必须同步增加。 */
  private noteExtractionSkip(reason: MemoryExtractionSkipReason): void {
    this.extraction.skipped++;
    this.extraction.skipReasons[reason]++;
  }

  /** 记录一次主 Agent 已经成功执行的内存变更；save 可计数，forget 标记破坏性。 */
  private noteKnownMutation(kind: "save" | "forget"): void {
    if (kind === "forget") {
      this.runDestructiveMutation = true;
      return;
    }
    this.runKnownMutations += 1;
  }

  /**
   * Run 结束后调用：合成 Journal → 廉价 gate → 先持久化 job，再排队抽取。
   *
   * 取消的 Run 不生成抽取；失败 Run 只保留用户明确陈述（由 gate + prompt 双重保证）。
   * `afterRun` 仍然绝不抛；Outbox 写失败只关掉这一次抽取，并留下明确提示。
   */
  async afterRun(input: {
    runId?: string;
    replies: readonly Message[];
    failed: boolean;
    cancelled: boolean;
  }): Promise<void> {
    if (!this.isActive()) return;
    // Run 结束即关闭预取句柄：迟到的选择结果不能再进入视图，也不留给下一个 Run。
    this.cancelPrefetch();
    this.activeRun = 0;
    if (input.cancelled || this.signal?.aborted === true) {
      this.noteExtractionSkip("cancelled");
      return;
    }
    if (this.store === undefined) return;
    try {
      const currentGeneration = this.store.generationSync();
      const delta = currentGeneration - this.runGeneration;
      // 任何代数变化都会让旧 job 失效；先把旧 job 的待抽取正文清掉，避免用户 forget 后
      // 旧文本在 Outbox 里留到 TTL。
      if (this.outbox !== undefined && delta !== 0) {
        try {
          await this.outbox.invalidateGeneration(currentGeneration);
        } catch (error) {
          this.noteFailure("outbox invalidate", error);
        }
      }
      if (this.runDestructiveMutation || delta > this.runKnownMutations ||
        this.store.retentionStateSync().forgetEpoch !== this.runRetention.forgetEpoch) {
        this.noteExtractionSkip("generation-changed");
        return;
      }
      if (this.stopScheduling) {
        // flush 的时间预算已经用尽：不再为新的 Run 持久化/启动抽取。
        this.noteExtractionSkip("budget");
        return;
      }
      const journal = this.composeJournal(input.replies, input.failed, currentGeneration);
      const runId = input.runId ?? randomUUID();
      const skipReason = this.shouldExtract(journal);
      if (skipReason !== undefined) {
        this.noteExtractionSkip(skipReason);
        this.scheduleReview(this.currentSessionId, {
          through: `skip:${runId}`, status: "skipped-no-evidence", reason: skipReason,
        });
        return;
      }
      await this.persistJournal(journal, currentGeneration, runId);
    } catch (error) {
      this.extraction.failures++;
      this.noteFailure("afterRun", error);
    }
  }

  /** 在调度时固定归属。旧任务即使在 reset 后完成，也只能推进来源会话的进度。 */
  private scheduleReview(sessionId: string | undefined, input: Omit<ReviewInput, "fromExclusive">): void {
    const settling = (this.reviewSettling ?? Promise.resolve())
      .then(() => this.writeReview(sessionId, input))
      .then(() => {
        if (sessionId === this.currentSessionId) this.scheduleAutoDream();
      })
      .catch((error) => this.noteFailure("review settle", error))
      .finally(() => {
        if (this.reviewSettling === settling) this.reviewSettling = undefined;
      });
    this.reviewSettling = settling;
  }

  /** 构造 job 并落盘；成功后才允许调度。失败 fail-closed，不启动 Extractor。 */
  private async persistJournal(journal: RunJournal, generation: number, runId: string): Promise<void> {
    const outbox = this.outbox;
    if (outbox === undefined) {
      this.noteExtractionSkip("persist-failed");
      this.notices.push("[memory] pending task not persisted: durable extraction is disabled");
      return;
    }
    const job = buildOutboxJob(journal, generation, runId, this.currentSessionId);
    try {
      await outbox.put(job);
      this.liveJournals.set(job.jobId, journal);
    } catch (error) {
      const full = error instanceof MemoryOutboxFullError;
      this.noteExtractionSkip(full ? "outbox-full" : "persist-failed");
      this.notices.push(
        `[memory] pending task not persisted: ${describeError(error)}; extraction skipped`,
      );
      return;
    }
    this.scheduleNext(["live"]);
  }

  /**
   * 等当前与最新 pending 的抽取结束；超时就 abort，并给一个很短的有界 grace 让结果落账。
   *
   * 关键：abort 之后不能立刻返回。`MemoryExtractor.run` 的 catch/finally 仍要跑完，
   * `applyExtractionResult` 才能把请求/usage/ops 记进来；否则进程退出前统计永远是 0。
   * grace 到期仍未结算才记 `incomplete` 并返回，绝不无限等一个不听话的客户端。
   *
   * `flush` 自己绝不抛：退出流程不能因为记忆而失败。
   */
  async flush(timeoutMs: number): Promise<void> {
    if (!this.isActive()) return;
    // 预取不参与抽取的退出等待：Run 结束时已经关闭，这里只清理可能残留的句柄。
    this.cancelPrefetch();
    // 自动 Dream 只给一个很短的有界窗口；超过就 abort，不把它的 120 秒期限叠到退出等待上。
    await this.flushAutoDream(AUTO_DREAM_FLUSH_BOUND_MS);
    if (this.extractionFinalized) return;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    try {
      // 先等 claim/注册：job 已经落盘，但 Extractor 可能还没被登记到 inflight。
      // 不等这一小段，进程会在“已持久化、未启动”之间退出，正常退出路径就丢掉了这次抽取机会。
      if (this.schedulingPromise !== undefined) {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await this.waitForExtraction(this.schedulingPromise, remaining);
        }
        if (this.schedulingPromise !== undefined) {
          this.stopScheduling = true;
          return;
        }
      }
      while (this.inflight !== undefined || this.schedulingPromise !== undefined) {
        // 上一个任务结算后可能正在 claim 下一个 job；先等注册，再继续等 inflight。
        if (this.inflight === undefined) {
          const pendingSchedule: Promise<void> | undefined = this.schedulingPromise;
          if (pendingSchedule === undefined) break;
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            await this.waitForExtraction(pendingSchedule, remaining);
          }
          if (this.schedulingPromise === pendingSchedule) {
            this.stopScheduling = true;
            break;
          }
          continue;
        }
        const current = this.inflight;
        const task = this.extractionTask;
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await this.waitForExtraction(current, remaining);
          if (this.inflight !== current) continue; // 已结束，可能已接上 pending，继续等
        }

        // 到点或一开始就是 0：abort 在飞任务，再等短 grace 让它完成记账。
        this.abortExtraction("memory extraction flush timeout");
        await this.waitForExtraction(current, EXTRACTION_FLUSH_GRACE_MS);
        if (this.inflight === current && task !== undefined && !task.incompleteReported) {
          task.incompleteReported = true;
          this.extraction.incomplete++;
          this.finalizeExtraction(task);
        }
        break;
      }
      // 与抽取共用剩余时间，避免正常退出时遗漏刚排队的短写。
      const remaining = deadline - Date.now();
      if (this.reviewSettling !== undefined && remaining > 0) {
        await this.waitForPromise(this.reviewSettling, remaining);
      }
    } catch (error) {
      this.noteFailure("flush", error);
    }
  }

  /** 等一个抽取 promise 或超时；只用于 flush 的有界等待，绝不抛出。 */
  private async waitForExtraction(promise: Promise<void>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([promise.catch(() => {}), timedOut]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 关闭一次抽取：之后到达的晚结果不能再改统计/ops；按任务幂等。 */
  private finalizeExtraction(task?: ExtractionTask): void {
    this.extractionFinalized = true;
    if (task !== undefined) task.finalized = true;
  }

  /** 取消一次抽取；同一任务只记一次 cancelled。 */
  private markExtractionCancelled(task: ExtractionTask): void {
    if (task.cancelledCounted) return;
    task.cancelledCounted = true;
    this.extraction.cancelled++;
  }

  /** `/reset` 使用：清空选择、去重、Journal 草稿与本次 Session 的 32KB 注入额度；目录与索引保留。 */
  resetSession(currentSessionId?: string): void {
    this.currentSessionId = currentSessionId;
    // 预取属于旧 Run：reset 后迟到结果不得进入新会话视图。
    this.cancelPrefetch();
    // 旧 Dream 的新请求也要停：它整理的仍是同一个项目，但不能再往新会话视图里塞任何东西。
    if (this.dreamInFlight !== undefined) this.dreamAbort?.abort(new Error("memory session reset"));
    this.activeRun = 0;
    this.runSequence = 0;
    // 先让任何未结算的旧任务永久失效；随后才清 closed 标记，供新 Session 使用。
    const staleTask = this.extractionTask;
    if (staleTask !== undefined) {
      this.abortExtraction("memory session reset");
      this.finalizeExtraction(staleTask);
      this.zombieRuns += 1;
    }
    this.extractionTask = undefined;
    this.extractionAbort = undefined;
    this.inflight = undefined;
    this.extractionFinalized = false;
    this.epoch += 1;
    this.selectedFilenames = [];
    this.surfaced.clear();
    this.sentFiles.clear();
    this.countedTopics.clear();
    this.selection.selectedFiles = [];
    this.injection.sentFiles = [];
    // 预取计数描述整个 MemorySession 生命周期，和抽取累计一样跨 /reset 保留；
    // 这里只清掉当前 Run 的待交付槽位。
    this.readyPrefetch = undefined;
    this.ops.main = emptyOperationStats();
    this.ops.extractor = emptyOperationStats();
    // 抽取累计计数（含 skipped 与各 reason）跨 /reset 保留：它们描述整个 MemorySession
    // 生命周期；只重置 skipReasons 会制造「skipped>0 但所有 reason 都是 0」的矛盾。
    this.cumulativeTopicBytes = 0;
    this.sessionBudgetBlocked = false;
    this.pendingInjection = undefined;
    this.injection.cumulativeTopicBytes = 0;
    this.injection.budgetExhausted = false;
    this.journalTask = "";
    this.journalStartedAt = 0;
    this.runGeneration = 0;
    this.runKnownMutations = 0;
    this.runDestructiveMutation = false;
    this.directWrites.clear();
    this.toolResults.clear();
    this.liveJournals.clear();
    this.stopScheduling = false;
  }

  /** 把一个 actor 的内部计数转成对外快照；files 排序，调用方改不到内部 Set。 */
  private operationSnapshot(stats: MutableOperationStats): MemoryOperationActorStats {
    return {
      save: stats.save,
      forget: stats.forget,
      failures: stats.failures,
      noops: stats.noops,
      files: [...stats.files].sort(),
    };
  }

  /** 统计快照；usage 是累计值，未知用量单独计数，不补 0。 */
  stats(): MemoryStats {
    return {
      // initialize() 之前 store 还不存在：此时说 enabled=true 是在撒谎，宿主会以为记忆可用。
      enabled: this.isActive(),
      initialized: this.initialized,
      selection: {
        promptTokens: this.selection.promptTokens,
        completionTokens: this.selection.completionTokens,
        totalTokens: this.selection.totalTokens,
        cachedPromptTokens: this.selection.cachedPromptTokens,
        cacheUsageReported: this.selection.cacheUsageReported,
        cacheUsageUnknown: this.selection.cacheUsageUnknown,
        reported: this.selection.reported,
        unknown: this.selection.unknown,
        requests: this.selection.requests,
        ms: this.selection.ms,
        failures: this.selection.failures,
        timeouts: this.selection.timeouts,
        fallbackSelections: this.selection.fallbackSelections,
        selectedFiles: [...this.selection.selectedFiles],
        prefetchStarted: this.selection.prefetchStarted,
        prefetchDelivered: this.selection.prefetchDelivered,
        prefetchUnused: this.selection.prefetchUnused,
        prefetchCancelled: this.selection.prefetchCancelled,
        prefetchTimedOut: this.selection.prefetchTimedOut,
        prefetchWaitedMs: this.selection.prefetchWaitedMs,
        usage: {
          promptTokens: this.selection.usage.promptTokens,
          completionTokens: this.selection.usage.completionTokens,
          totalTokens: this.selection.usage.totalTokens,
          cachedPromptTokens: this.selection.usage.cachedPromptTokens,
          cacheUsageReported: this.selection.usage.cacheUsageReported,
          cacheUsageUnknown: this.selection.usage.cacheUsageUnknown,
          reported: this.selection.usage.reported,
          unknown: this.selection.usage.unknown,
        },
      },
      extraction: {
        promptTokens: this.extraction.promptTokens,
        completionTokens: this.extraction.completionTokens,
        totalTokens: this.extraction.totalTokens,
        cachedPromptTokens: this.extraction.cachedPromptTokens,
        cacheUsageReported: this.extraction.cacheUsageReported,
        cacheUsageUnknown: this.extraction.cacheUsageUnknown,
        reported: this.extraction.reported,
        unknown: this.extraction.unknown,
        runs: this.extraction.runs,
        skipped: this.extraction.skipped,
        steps: this.extraction.steps,
        requests: this.extraction.requests,
        toolCalls: this.extraction.toolCalls,
        ms: this.extraction.ms,
        failures: this.extraction.failures,
        started: this.extraction.started,
        completed: this.extraction.completed,
        cancelled: this.extraction.cancelled,
        failed: this.extraction.failed,
        incomplete: this.extraction.incomplete,
        inFlight: this.inflight !== undefined,
        outcomes: {
          saved: this.extraction.outcomes.saved,
          done: this.extraction.outcomes.done,
          other: this.extraction.outcomes.other,
        },
        skipReasons: { ...this.extraction.skipReasons },
        usage: {
          promptTokens: this.extraction.usage.promptTokens,
          completionTokens: this.extraction.usage.completionTokens,
          totalTokens: this.extraction.usage.totalTokens,
          cachedPromptTokens: this.extraction.usage.cachedPromptTokens,
          cacheUsageReported: this.extraction.usage.cacheUsageReported,
          cacheUsageUnknown: this.extraction.usage.cacheUsageUnknown,
          reported: this.extraction.usage.reported,
          unknown: this.extraction.usage.unknown,
        },
      },
      injection: { ...this.injection, sentFiles: [...this.sentFiles].sort() },
      ops: {
        main: this.operationSnapshot(this.ops.main),
        extractor: this.operationSnapshot(this.ops.extractor),
      },
      outbox: this.outbox?.stats() ?? emptyOutboxStats(),
      failures: this.failures,
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    };
  }

  /** 记忆是否可用：开启、初始化成功、Store 存在。 */
  private isActive(): boolean {
    return this.requestedEnabled && !this.disabled && this.store !== undefined;
  }

  /** 只认历史自身的创建记录。目录可由多个项目共用，文件名和当前记忆库都不能证明归属。 */
  private async checkSource(file: string, sessionId: string, runId?: string): Promise<void> {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error("not a regular session file");
    const parsed = await readSessionFile(file);
    if (parsed.records[0]?.type !== "session-created" ||
      parsed.records.filter((record) => record.type === "session-created").length !== 1) {
      throw new Error("missing or ambiguous session identity");
    }
    const view = buildSessionView(parsed, sessionId, { sessionFile: file });
    const problem = await validateSessionIdentity(view, sessionId, {
      projectKey: projectKeyForRoot(await canonicalProjectRoot(this.root)), cwd: this.root,
    });
    if (problem !== undefined) throw new Error(problem);
    if (!view.recoverable) throw new Error("session history is structurally damaged");
    if (runId !== undefined && !parsed.records.some((record) =>
      record.type === "run-started" && record.runId === runId)) {
      throw new Error("memory extraction run is missing from its source session");
    }
  }

  /**
   * 显式删除一个历史会话：先取得会话独占所有权，再在同一 Store 短锁内检查来源依赖并登记删除，
   * 最后在锁外做物理删除。
   *
   * 顺序不能反：先登记保护，旧任务/旧证据就不能把该会话重新当作来源；先拿会话锁，
   * 另一个进程正在写/恢复时直接拒绝，绝不边写边删。Store 锁内不等待会话锁或模型。
   *
   * 只删除该会话自己的 JSONL 与 `artifacts/`、`subagents/` 子目录；其它文件一律不碰。
   */
  async forgetSession(
    sessionId: string,
    options: { currentSessionId?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<SessionForgetResult> {
    if (!this.isActive() || this.store === undefined) {
      return { deleted: false, skipped: true, reason: "memory is disabled", sessionId, removed: [] };
    }
    if (sessionId === this.currentSessionId || sessionId === options.currentSessionId) {
      return { deleted: false, skipped: true, reason: "refusing to delete the current session", sessionId, removed: [] };
    }
    const sessionsDir = await resolveSessionDir({ root: this.root, env: options.env ?? this.env ?? process.env });
    const file = path.join(sessionsDir, `${sessionId}.jsonl`);
    // 会话目录里只接受这套文件名；ID 本身就是路径片段，不能靠「看起来像 ID」信任。
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) {
      throw new Error("invalid session id for deletion");
    }
    const artifactsDir = path.join(sessionsDir, sessionId);
    // 先拿会话独占锁：它存在就说明有进程正在写/恢复，删除必须拒绝。
    const lock = new SessionLock(`${file}.lock`);
    try {
      await lock.acquire();
    } catch (error) {
      return {
        deleted: false,
        skipped: true,
        reason: `session is locked by another process: ${describeError(error)}`,
        sessionId,
        removed: [],
      };
    }
    try {
      if (this.store.sessionDeletionSync(sessionId)?.status === "complete") {
        return { deleted: false, skipped: true, reason: "session was already deleted", sessionId, removed: [] };
      }
      // 必须在写删除标记之前验证，否则一次跨项目误操作也会阻止将来正常读写。
      try {
        await this.checkSource(file, sessionId);
      } catch (error) {
        return { deleted: false, skipped: true, reason: describeError(error), sessionId, removed: [] };
      }
      const admission = await this.store.beginSessionDeletion(sessionId);
      if (!admission.allowed) {
        return { deleted: false, skipped: true, reason: admission.reason, sessionId, removed: [] };
      }
      const removed: string[] = [];
      try {
        // 最后才移除归属凭据，附件清理失败时下一次仍能校验并重试。
        removed.push(...await removeOwnedDirectory(artifactsDir));
        const review = this.reviewFile(sessionId);
        if (await removeIfExists(review)) removed.push(review);
        if (await removeIfExists(file)) removed.push(file);
      } catch (error) {
        await this.store.completeSessionDeletion(sessionId, admission.operationId, {
          ok: false,
          error: describeError(error),
        }).catch((writeError) => this.noteFailure("session delete", writeError));
        return {
          deleted: false,
          skipped: false,
          reason: `physical deletion failed: ${describeError(error)}`,
          sessionId,
          removed,
        };
      }
      await this.store.completeSessionDeletion(sessionId, admission.operationId, { ok: true })
        .catch((error) => this.noteFailure("session delete", error));
      return { deleted: true, skipped: false, sessionId, removed };
    } finally {
      await lock.release().catch(() => {});
    }
  }

  /**
   * 显式授权的安全 GC：只删除「已授权或超过保留期」、且不与任何记忆来源/当前会话/活锁冲突的会话。
   *
   * 条件全部满足才删，任何一项无法确认都跳过并写明原因：
   *   - 不是当前会话；
   *   - 已显式标记（`authorizedSessionIds`）或真实活动时间早于 `retentionDays`；
   *   - 没有主题依赖它（Store 短锁内检查，与删除登记同一临界区）；
   *   - 不持有活锁（会话锁存在即跳过）；
   *   - 文件结构可核实（无法解析/损坏则跳过）。
   */
  async gcSessions(options: {
    currentSessionId?: string;
    retentionDays?: number;
    authorizedSessionIds?: readonly string[];
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  } = {}): Promise<SessionGcResult> {
    const result: SessionGcResult = { deleted: [], skipped: [] };
    if (!this.isActive() || this.store === undefined) {
      result.skipped.push({ sessionId: "", reason: "memory is disabled" });
      return result;
    }
    const now = options.now ?? this.now;
    const sessionsDir = await resolveSessionDir({ root: this.root, env: options.env ?? this.env ?? process.env });
    const authorized = new Set(options.authorizedSessionIds ?? []);
    const retentionMs = options.retentionDays === undefined
      ? undefined
      : options.retentionDays * 24 * 60 * 60 * 1_000;
    let names: string[];
    try {
      names = await readdir(sessionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
      throw error;
    }
    const deletions = await this.store.sessionDeletions().catch(() => undefined);
    if (deletions === undefined) {
      result.skipped.push({ sessionId: "", reason: "memory retention state is unreadable" });
      return result;
    }
    const deletedIds = new Set(deletions.filter((entry) => entry.status === "complete").map((entry) => entry.sessionId));
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const sessionId = name.slice(0, -".jsonl".length);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) continue;
      if (options.currentSessionId !== undefined && sessionId === options.currentSessionId) {
        result.skipped.push({ sessionId, reason: "current session" });
        continue;
      }
      const isAuthorized = authorized.has(sessionId);
      if (!isAuthorized && retentionMs === undefined) {
        result.skipped.push({ sessionId, reason: "not authorized and no retention period configured" });
        continue;
      }
      if (deletedIds.has(sessionId)) {
        result.skipped.push({ sessionId, reason: "already deleted" });
        continue;
      }
      const file = path.join(sessionsDir, name);
      const info = await lstat(file).catch(() => undefined);
      if (info === undefined || !info.isFile() || info.isSymbolicLink()) {
        result.skipped.push({ sessionId, reason: "not a regular session file" });
        continue;
      }
      if (!isAuthorized) {
        const activity = info.mtimeMs;
        if (retentionMs === undefined || now() - activity < retentionMs) {
          result.skipped.push({ sessionId, reason: "still within the retention period" });
          continue;
        }
      }
      const outcome = await this.forgetSession(sessionId, {
        ...(options.currentSessionId === undefined ? {} : { currentSessionId: options.currentSessionId }),
        ...(options.env === undefined ? {} : { env: options.env }),
      });
      if (outcome.deleted) result.deleted.push(sessionId);
      else result.skipped.push({ sessionId, reason: outcome.reason ?? "deletion was refused" });
    }
    return result;
  }

  /** 相同起点连续三次实质失败后暂停自动重试；取消/预算/冲突不进入这个计数。 */
  private isRangePaused(job: OutboxJobRecord): boolean {
    const key = job.evidenceRange[0] ?? job.createdAt;
    return (this.failureRange.get(key) ?? 0) >= 3;
  }

  /** 记一次抽取结果：重复写入按 unchanged 去重，实质失败按同起点计数。 */
  private noteExtractionApplied(result: ExtractionResult, task: ExtractionTask): void {
    if (task.finalized || this.extractionFinalized) return;
    const journal = this.liveJournals.get(task.jobId);
    const rangeKey = journal?.evidenceRange?.[0] ?? task.jobId;
    for (const operation of result.operations) {
      this.recordOperation(operation.actor, operation);
      if (operation.ok && operation.effective && operation.filename !== undefined) {
        if (this.appliedRevisions.has(operation.filename)) continue;
        this.appliedRevisions.set(operation.filename, operation.filename);
      }
    }
    if (result.success) {
      this.failureRange.delete(rangeKey);
      return;
    }
    if (task.controller.signal.aborted || result.failureKind === "timeout" || result.skipped) return;
    const failures = (this.failureRange.get(rangeKey) ?? 0) + 1;
    this.failureRange.set(rangeKey, failures);
  }

  /** 会话是否已被 Ctrl+C / flush 超时取消；取消后不再启动新的 Extractor。 */
  private isAborted(): boolean {
    return this.signal?.aborted === true;
  }

  /** 把选择器的返回累加进统计；失败/超时分开计数。 */
  private recordSelection(result: MemorySelectionResult): void {
    this.selection.requests += result.requests;
    this.selection.ms += result.ms;
    this.selection.selectedFiles = [...result.paths];
    if (result.source === "fallback") this.selection.fallbackSelections++;
    addUsage(this.selection, result.usage);
    addUsage(this.selection.usage, result.usage);
    if (result.failure !== undefined) {
      this.selection.failures++;
      this.lastError = result.failure;
    }
    if (result.timedOut) this.selection.timeouts++;
  }

  /**
   * 合成 Journal：task + `runReplies` + Host 记录的工具结果。
   *
   * 记忆工具调用与结果被排除（directWrites 已单独记录），其他工具都保留；缺失结果标 `[not run]`，
   * 未执行的调用不会凭 assistant 的 tool_calls 假装跑过。思维链字段不进入 Journal。
   */
  private composeJournal(replies: readonly Message[], failed: boolean, generation: number): RunJournal {
    const entries: JournalEntry[] = [];
    for (const reply of replies) {
      const text = typeof reply.content === "string" ? reply.content : "";
      if (text.trim() !== "") entries.push({ kind: "assistant", content: text });
      for (const call of reply.tool_calls ?? []) {
        const recorded = this.toolResults.get(call.id);
        if (MEMORY_TOOL_NAMES.has(call.function.name)) {
          this.noteDirectWriteFromCall(call, recorded?.content ?? "", recorded?.isError ?? false);
          continue;
        }
        entries.push({
          kind: "tool",
          content: recorded?.content ?? "[not run]",
          toolName: call.function.name,
          toolCallId: call.id,
          toolArguments: call.function.arguments,
          isError: recorded?.isError ?? false,
        });
      }
    }
    return {
      task: this.journalTask,
      entries,
      failed,
      cancelled: false,
      directWrites: [...this.directWrites].sort(),
      generation,
      startedAt: this.journalStartedAt,
    };
  }

  /**
   * 廉价 gate：不调用模型、不做 I/O，只读 Journal/任务文本。
   *
   * 保守跳过：宁可多跑一次 Extractor（它可以 DONE），也不要漏掉潜在长期信息；但寒暄、纯直接写入、
   * 失败 Run 里的猜测必须先被挡掉，否则每轮都在花钱。
   */
  private shouldExtract(journal: RunJournal): MemoryExtractionSkipReason | undefined {
    if (journal.task.trim() === "") return "no-content";
    if (journal.failed) return MEMORY_SIGNAL.test(journal.task) ? undefined : "failed-no-signal";

    const assistantTexts = journal.entries
      .filter((entry) => entry.kind === "assistant")
      .map((entry) => entry.content.trim())
      .filter((text) => text !== "");
    const toolEntries = journal.entries.filter((entry) => entry.kind === "tool");
    if (assistantTexts.length === 0 && toolEntries.length === 0) return "no-content";

    if (journal.directWrites.length > 0) {
      const substantive = assistantTexts.some((text) => !ACK_ONLY.test(text)) || toolEntries.length > 0;
      if (!substantive) return "direct-writes-only";
    }

    // Journal 排除了记忆工具，需同时检查宿主记录，避免把有操作的问候当成空闲轮次。
    if (
      GREETING.test(journal.task.trim()) &&
      journal.directWrites.length === 0 &&
      this.toolResults.size === 0 &&
      toolEntries.length === 0 &&
      assistantTexts.length === 1 &&
      assistantTexts[0].length <= 200 &&
      !MEMORY_SIGNAL.test(assistantTexts[0])
    ) {
      return "trivial";
    }
    const finalText = assistantTexts.at(-1) ?? "";
    if (
      TRIVIAL_TASK.test(journal.task.trim()) &&
      !MEMORY_SIGNAL.test(journal.task) &&
      finalText.length <= 200 &&
      toolEntries.length <= 2
    ) {
      return "trivial";
    }
    return undefined;
  }

  /**
   * 启动时最多恢复 1 个最旧有效 job；之后只允许 live 调度。
   *
   * 与 `scheduleNext` 共用 `scheduling` 互斥：两者都在第一个 await 之前置位，
   * 覆盖“扫描/claim → startJob 注册”，防止恢复与 live 同时启动。
   */
  private scheduleRecovery(): void {
    if (this.recoveryStarted || !this.canSchedule()) return;
    this.recoveryStarted = true;
    this.scheduling = true;
    const epoch = this.epoch;
    const recoveryStartedAt = new Date().toISOString();
    this.schedulingPromise = (async () => {
      const outbox = this.outbox;
      const store = this.store;
      if (outbox === undefined || store === undefined) return;
      await outbox.scan();
      const claim = await outbox.claimOldestEligible({
        kinds: ["live", "recovery"],
        exclude: this.attemptedThisProcess,
        createdBefore: recoveryStartedAt,
      });
      if (claim === undefined) return;
      const { job, token } = claim;
      // claim 已经拿到、但宿主在等待期间决定停止（flush(0)/取消）：
      // 不能再启动 Extractor，否则它会在退出流程返回后继续跑，任务与统计都收不回来。
      if (this.epoch !== epoch || this.stopScheduling || this.isAborted()) {
        await outbox.release(job.jobId, token, { requests: 0, attemptCounted: false });
        return;
      }
      if (job.attempts >= MAX_ATTEMPTS) {
        await outbox.complete(job.jobId, token, "exhausted", "maximum attempts reached");
        return;
      }
      if (this.isRangePaused(job)) {
        await outbox.release(job.jobId, token, { requests: 0, attemptCounted: false });
        return;
      }
      if (store.generationSync() !== job.generation) {
        await outbox.complete(job.jobId, token, "stale", "generation changed before recovery");
        return;
      }
      const snapshot = await store.snapshot();
      // 基线门禁统一在 runJob 里做；启动恢复的这次尝试按 recovery 记账/用量。
      const journal = this.liveJournals.get(job.jobId);
      this.startJob(job, token, {
        source: "recovery",
        snapshot,
        ...(journal === undefined ? {} : { journal }),
      });
    })()
      .catch((error: unknown) => this.noteFailure("recovery", error))
      .finally(() => {
        this.scheduling = false;
        this.schedulingPromise = undefined;
        if (!this.stopScheduling && !this.isAborted() && !this.extractionFinalized) {
          // 恢复扫描期间新产生的 live job 没被 recovery 领走；这里补一次调度。
          this.scheduleNext(["live"]);
        }
      });
  }

  /** 领取并启动下一个 live job；不 await 模型，只登记执行槽位。 */
  private scheduleNext(kinds: readonly ("live" | "recovery")[]): void {
    if (!this.canSchedule()) return;
    this.scheduling = true;
    const epoch = this.epoch;
    this.schedulingPromise = (async () => {
      const outbox = this.outbox;
      if (outbox === undefined) return;
      const claim = await outbox.claimOldestEligible({
        kinds,
        exclude: this.attemptedThisProcess,
      });
      if (claim === undefined) return;
      // claim 返回时宿主可能已经 flush(0)/取消：停止启动，并把 claim 还回 pending；
      // 否则 flush 已经返回，Extractor 却刚开始跑，退出时没有人再等它结算。
      if (this.epoch !== epoch || this.stopScheduling || this.isAborted()) {
        await outbox.release(claim.job.jobId, claim.token, {
          requests: 0,
          attemptCounted: false,
        });
        return;
      }
      if (this.isRangePaused(claim.job)) {
        await outbox.release(claim.job.jobId, claim.token, { requests: 0, attemptCounted: false });
        return;
      }
      this.startJob(claim.job, claim.token, {
        source: "live",
        ...(this.liveJournals.has(claim.job.jobId)
          ? { journal: this.liveJournals.get(claim.job.jobId) as RunJournal }
          : {}),
      });
    })()
      .catch((error: unknown) => this.noteFailure("schedule", error))
      .finally(() => {
        this.scheduling = false;
        this.schedulingPromise = undefined;
      });
  }

  private canSchedule(): boolean {
    return this.isActive()
      && this.outbox !== undefined
      && this.store !== undefined
      && this.inflight === undefined
      && this.extractionTask === undefined
      && !this.scheduling
      && !this.stopScheduling
      && !this.extractionFinalized
      && this.zombieRuns === 0
      && !this.isAborted();
  }

  /**
   * 同步登记执行槽位，再进入异步体。调用方必须已经持有 claim；
   * 这里断言没有并行任务，任何重入都是 bug，而不是“再启动一个”。
   */
  private startJob(
    job: OutboxJobRecord,
    claimToken: string,
    options: {
      source: "live" | "recovery";
      snapshot?: { headers: MemoryHeader[]; complete: boolean };
      journal?: RunJournal;
    },
  ): void {
    if (this.inflight !== undefined || this.extractionTask !== undefined) {
      throw new Error("memory session already has an active extraction task");
    }
    this.extraction.started++;
    const controller = new AbortController();
    const task: ExtractionTask = {
      controller,
      jobId: job.jobId,
      claimToken,
      source: options.source,
      cancelledCounted: false,
      incompleteReported: false,
      finalized: false,
    };
    this.extractionAbort = controller;
    this.extractionTask = task;
    const run = this.runJob(job, task, options);
    this.inflight = run.finally(() => this.finishRun(task));
  }

  /**
   * 任务异步体：快照 → markRunning（attempts+1/基线/claim）→ 模型 → settle。
   *
   * 任何路径都不释放“不是自己 token”的 claim；没有结果时保留 claim 给下次启动判断。
   */
  private async runJob(
    job: OutboxJobRecord,
    task: ExtractionTask,
    options: {
      source: "live" | "recovery";
      snapshot?: { headers: MemoryHeader[]; complete: boolean };
      journal?: RunJournal;
    },
  ): Promise<void> {
    const store = this.store;
    const outbox = this.outbox;
    if (store === undefined || outbox === undefined) return;
    let result: ExtractionResult | undefined;
    let started = false;
    try {
      const snapshot = options.snapshot ?? await store.snapshot();
      // 同一条安全门禁同时覆盖 recovery 与 live：任何带基线的 job（包括上一次进程
      // 崩溃留下的 live job）都必须先证明“扫描完整且指纹没变”，才能重放。
      if (job.baselineFingerprint !== null) {
        if (!job.baselineComplete || !snapshot.complete) {
          outbox.noteBaselineInvalid();
          await outbox.complete(
            job.jobId,
            task.claimToken,
            "uncertain",
            "baseline is incomplete or scan is incomplete; refusing to replay",
          );
          return;
        }
        if (fingerprintHeaders(snapshot.headers) !== job.baselineFingerprint) {
          await outbox.complete(
            job.jobId,
            task.claimToken,
            "uncertain",
            "memory changed after the interrupted attempt; refusing to replay",
          );
          return;
        }
      }
      // 即使持久化记录有误，也不能用当前进程的身份替代原来源。
      if (job.sourceSessionId === undefined || job.runId === undefined) {
        throw new Error("memory extraction job has no confirmed origin");
      }
      if (job.sourceSessionId !== null) {
        if (store.sessionDeletionSync(job.sourceSessionId) !== undefined) {
          await outbox.complete(job.jobId, task.claimToken, "stale", "source session deleted");
          return;
        }
        // 本轮已打开并持锁的真实会话无须为每次抽取重读日志。重放则必须核对源 Run。
        if (options.journal === undefined) {
          const dir = await resolveSessionDir({ root: this.root, env: this.env });
          await this.checkSource(path.join(dir, `${job.sourceSessionId}.jsonl`), job.sourceSessionId, job.runId);
        }
      }
      const running = await outbox.markRunning(
        job.jobId,
        task.claimToken,
        {
          fingerprint: fingerprintHeaders(snapshot.headers),
          complete: snapshot.complete && snapshot.headers.length < 200,
        },
        store.generationSync(),
      );
      if (running === undefined) return;
      started = true;
      const signals = [task.controller.signal];
      if (this.signal !== undefined) signals.push(this.signal);
      const extractor = new MemoryExtractor({
        store,
        client: this.extractorClient,
        generation: running.generation,
        ...(running.sourceSessionId == null ? {} : { sources: [running.sourceSessionId] }),
        signal: AbortSignal.any(signals),
      });
      result = await extractor.run(options.journal ?? journalFromJob(running), snapshot.headers);
      await this.settleJob(running, task, result);
    } catch (error) {
      this.extraction.failures++;
      this.noteFailure("extractor", error);
      if (result === undefined) {
        // 没拿到结果：如果是 markRunning 之前/之中失败，没有发请求，可退还；
        // 已经进入模型后抛异常则保守按一次有成本尝试处理。
        try {
          await outbox.release(job.jobId, task.claimToken, {
            requests: started ? 1 : 0,
            attemptCounted: started,
          });
        } catch (releaseError) {
          this.noteFailure("outbox release", releaseError);
        }
      }
    }
  }

  /** 把 settle 后的结果写回 job；job 状态必须先落盘，再释放 claim。 */
  private async settleJob(
    job: OutboxJobRecord,
    task: ExtractionTask,
    result: ExtractionResult,
  ): Promise<void> {
    const outbox = this.outbox;
    if (outbox === undefined) return;
    const aborted = task.controller.signal.aborted || this.isAborted();
    const effective = result.operations.some((operation) => operation.ok && operation.effective);
    if (task.source === "recovery") {
      outbox.noteRecoveryUsage(result.requests, result.usage);
      if (!task.finalized && !this.extractionFinalized) {
        this.extraction.completed++;
        if (!result.success && !aborted) this.extraction.failed++;
      }
    } else if (!task.finalized && !this.extractionFinalized) {
      this.applyExtractionResult(result, task, aborted);
    }
    if (aborted) {
      this.markExtractionCancelled(task);
      if (task.source === "recovery") outbox.noteInterrupted();
      if (effective) {
        await outbox.complete(job.jobId, task.claimToken, "partial", result.error, "other");
      } else {
        await outbox.release(job.jobId, task.claimToken, {
          requests: result.requests,
          attemptCounted: true,
        });
      }
      return;
    }
    if (result.success) {
      await outbox.complete(job.jobId, task.claimToken, "applied", undefined, result.outcome);
      if (task.source === "recovery") outbox.noteRecovery(result.outcome);
      // job 已确认 applied 之后才推进 reviewed：部分成功/失败/取消都不算完整审阅。
      if (!result.skipped && job.runId !== undefined) {
        const saved = result.operations.filter((operation) => operation.ok && operation.effective).length;
        this.scheduleReview(job.sourceSessionId ?? undefined, {
          through: `run:${job.runId}`, status: "reviewed", operations: { saved, unchanged: 0, deleted: 0 },
        });
      }
      return;
    }
    if (effective) {
      await outbox.complete(job.jobId, task.claimToken, "partial", result.error, "other");
    } else if (result.failureKind === "permanent") {
      await outbox.complete(job.jobId, task.claimToken, "failed", result.error, "other");
    } else {
      await outbox.release(job.jobId, task.claimToken, {
        requests: result.requests,
        attemptCounted: true,
      });
    }
  }

  /** 任务真实 settle 后的槽位清理；claim 已由 runJob 按状态释放。 */
  private finishRun(task: ExtractionTask): void {
    this.attemptedThisProcess.add(task.jobId);
    this.liveJournals.delete(task.jobId);
    if (this.extractionTask !== task) {
      // reset 之后的僵尸结算：减掉占位，但绝不清新 Session 的 inflight。
      this.zombieRuns = Math.max(0, this.zombieRuns - 1);
      if (this.zombieRuns === 0 && !this.stopScheduling && !this.isAborted() &&
        !this.extractionFinalized) {
        // 旧任务真正结算后，排队的新 live job 才能启动；不会与僵尸并发。
        this.scheduleNext(["live"]);
      }
      return;
    }
    if (this.extractionAbort === task.controller) this.extractionAbort = undefined;
    this.extractionTask = undefined;
    this.inflight = undefined;
    if (this.stopScheduling || this.isAborted() || this.extractionFinalized) return;
    // 恢复结算后也启动排队中的 live；此后只允许 live，不再在同一进程跑第二个恢复。
    this.scheduleNext(["live"]);
  }

  /** 把一次抽取结果累加进统计；失败也保留已经发生的请求与 unknown usage。 */
  private applyExtractionResult(result: ExtractionResult, task: ExtractionTask, aborted: boolean): void {
    if (task.finalized || this.extractionFinalized) return;
    for (const operation of result.operations) this.recordOperation(operation.actor, operation);
    if (aborted) {
      this.markExtractionCancelled(task);
      // 取消的任务不计 runs/completed/failed；已经发生的请求与 usage 仍是真实消耗，保留。
      this.extraction.requests += result.requests;
      this.extraction.steps += result.requests;
      this.extraction.toolCalls += result.toolCalls;
      this.extraction.ms += result.ms;
      addUsage(this.extraction, result.usage);
      addUsage(this.extraction.usage, result.usage);
      return;
    }
    this.extraction.completed++;
    if (result.skipped) {
      this.noteExtractionSkip("no-content");
      return;
    }
    this.extraction.runs++;
    this.extraction.outcomes[result.outcome]++;
    this.extraction.requests += result.requests;
    this.extraction.steps += result.requests;
    this.extraction.toolCalls += result.toolCalls;
    this.extraction.ms += result.ms;
    addUsage(this.extraction, result.usage);
    addUsage(this.extraction.usage, result.usage);
    if (!result.success) {
      this.extraction.failures++;
      this.extraction.failed++;
      if (result.error !== undefined) this.lastError = `extractor: ${result.error}`;
    }
  }

  /** flush 超时/重置/会话取消时取消在飞抽取；abort 只影响这一次派生信号。 */
  private abortExtraction(reason: string): void {
    this.stopScheduling = true;
    const task = this.extractionTask;
    if (task === undefined) return;
    this.markExtractionCancelled(task);
    if (!task.controller.signal.aborted) task.controller.abort(new Error(reason));
    // 正常取消路径不在这里 finalize：flush 的 grace 还要应用已发生的 requests/usage/ops。
    // claim 也不在这里释放；runJob 只在结果 settle 后按 token 释放。
  }

  /**
   * 从记忆工具的成功结果里补充 directWrites。
   *
   * `trackMutation` 只在宿主没有接 onMutation 回调时开启：同一次 save/forget 会同时经过
   * 回调与工具结果，两边都计数会让 afterRun 把「已知 save」误判成外部变更。
   */
  private noteDirectWriteFromCall(
    call: ToolCall,
    result: string,
    isError: boolean,
    trackMutation = false,
  ): void {
    if (isError) return;
    if (call.function.name === "memory_save") {
      const match = /^Saved memory (topics\/[^\s,()]+)/.exec(result);
      if (match !== null) {
        this.directWrites.add(match[1]);
        if (trackMutation) this.noteKnownMutation("save");
      }
      return;
    }
    if (call.function.name === "memory_forget") {
      const match = /^Forgot (topics\/[^\s,()]+)/.exec(result);
      if (match !== null && /deleted: true/.test(result)) {
        this.directWrites.delete(match[1]);
        if (trackMutation) this.noteKnownMutation("forget");
      }
    }
  }

  /** 记忆故障只记账、不抛；`lastError` 供宿主诊断。 */
  private noteFailure(scope: string, error: unknown): void {
    this.failures++;
    this.lastError = `${scope}: ${describeError(error)}`;
  }
}

/** 把一份用量加进累计账；字段一一对应，未知用量单独累加。 */
function addUsage(target: MemoryUsage, source: MemoryUsage): void {
  target.promptTokens += source.promptTokens;
  target.completionTokens += source.completionTokens;
  target.totalTokens += source.totalTokens;
  target.cachedPromptTokens += source.cachedPromptTokens;
  target.cacheUsageReported += source.cacheUsageReported;
  target.cacheUsageUnknown += source.cacheUsageUnknown;
  target.reported += source.reported;
  target.unknown += source.unknown;
}

/**
 * 把内存 Journal 投影成可落盘的最小 job。
 *
 * 工具正文/参数一律不写：它们可能包含 shell 输出、源码、环境变量或凭据，而抽取的主要证据是
 * 用户任务与 assistant 文本。`omittedToolOutput` 明确告诉恢复 prompt“工具输出未持久化”。
 */
function buildOutboxJob(
  journal: RunJournal, generation: number, runId: string, sessionId?: string,
): OutboxJobRecord {
  const now = Date.now();
  return {
    version: 1,
    jobId: randomUUID(),
    sourceSessionId: sessionId ?? null,
    runId,
    kind: "live",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + JOB_TTL_MS).toISOString(),
    generation,
    runStartedAt: journal.startedAt,
    task: clipText(journal.task, 8_000),
    failed: journal.failed,
    directWrites: journal.directWrites.slice(0, 32),
    entries: projectEntries(journal.entries),
    omittedToolOutput: true,
    truncated: false,
    redacted: false,
    runStatus: journal.runStatus ?? (journal.failed ? "failed" : "success"),
    evidenceRange: journal.evidenceRange ?? [],
    state: "pending",
    attempts: 0,
    preRequestStarts: 0,
    baselineFingerprint: null,
    baselineComplete: true,
    lastAttemptAt: null,
    lastOutcome: null,
    lastError: null,
    blockedReason: null,
  };
}

/** 只保留 assistant 文本与工具元数据；用户陈述已由 task 承载。 */
function projectEntries(entries: readonly JournalEntry[]): OutboxJobEntry[] {
  const projected: OutboxJobEntry[] = [];
  for (const entry of entries) {
    if (projected.length >= 64) break;
    if (entry.kind === "assistant") {
      const content = clipText(entry.content, 400);
      if (content.trim() !== "") projected.push({ kind: "assistant", content });
      continue;
    }
    if (entry.kind !== "tool") continue;
    projected.push({
      kind: "tool",
      ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
      ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
      ...(entry.isError === undefined ? {} : { isError: entry.isError }),
    });
  }
  return projected;
}

/** 把持久化 job 还原成 Extractor 能吃的 Journal；工具正文用明确占位符。 */
function journalFromJob(job: OutboxJobRecord): RunJournal {
  return {
    task: job.task,
    entries: job.entries.map((entry) =>
      entry.kind === "assistant"
        ? { kind: "assistant", content: entry.content ?? "" }
        : {
          kind: "tool",
          content: "[tool output not persisted]",
          ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
          ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
          ...(entry.isError === undefined ? {} : { isError: entry.isError }),
        }),
    failed: job.failed,
    cancelled: false,
    directWrites: job.directWrites,
    generation: job.generation,
    runStatus: job.runStatus,
    evidenceRange: job.evidenceRange,
    startedAt: job.runStartedAt,
  };
}

/** 按字符裁剪；不要在多字节边界留下半个代理对。 */
function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = Math.max(0, maxChars - 1);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** 非空兜底文案；会话诊断必须能说清是哪一步失败。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 删除一个文件；本来就不存在时返回 false，不把「已经没了」当成错误。 */
async function removeIfExists(file: string): Promise<boolean> {
  try {
    await unlink(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 删除归属于某个会话的 artifacts/subagents 子目录。
 *
 * 只处理真实目录：符号链接、普通文件、越界路径一律跳过并留在原地（返回空列表），
 * 绝不 `rm -rf` 一个可能指向别处的路径。
 */
async function removeOwnedDirectory(dir: string): Promise<string[]> {
  const info = await lstat(dir).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return [];
  await rm(dir, { recursive: true, force: true });
  return [dir];
}

/** 审阅游标只接受本会话、连续且字段完整的记录；任何损坏都拒绝重置。 */
function parseReviewState(value: unknown, sessionId: string): MemoryReviewState | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.sessionId !== sessionId) return undefined;
  if (candidate.settledThrough !== null && typeof candidate.settledThrough !== "string") return undefined;
  const counts = candidate.counts as Record<string, unknown> | undefined;
  if (counts === undefined ||
    !Number.isSafeInteger(counts.reviewed) || !Number.isSafeInteger(counts.skippedNoEvidence) ||
    !Number.isSafeInteger(counts.retentionExcluded) || !Number.isSafeInteger(counts.pending)) return undefined;
  if (!Number.isSafeInteger(candidate.consecutiveFailures)) return undefined;
  if (candidate.pausedUntil !== undefined && typeof candidate.pausedUntil !== "string") return undefined;
  if (!Array.isArray(candidate.records)) return undefined;
  let previous: string | null = null;
  for (const raw of candidate.records) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    if (typeof record.reviewId !== "string" || record.fromExclusive !== previous ||
      typeof record.through !== "string" ||
      (record.status !== "reviewed" && record.status !== "skipped-no-evidence" &&
        record.status !== "retention-excluded" && record.status !== "deferred" &&
        record.status !== "blocked") ||
      typeof record.createdAt !== "string") return undefined;
    previous = record.through;
  }
  if (previous !== candidate.settledThrough) return undefined;
  return {
    sessionId,
    settledThrough: candidate.settledThrough as string | null,
    counts: {
      reviewed: counts.reviewed as number,
      skippedNoEvidence: counts.skippedNoEvidence as number,
      retentionExcluded: counts.retentionExcluded as number,
      pending: counts.pending as number,
    },
    consecutiveFailures: candidate.consecutiveFailures as number,
    ...(candidate.pausedUntil === undefined ? {} : { pausedUntil: candidate.pausedUntil as string }),
    records: candidate.records as unknown as MemoryReviewRecord[],
  };
}
