/**
 * 文件目的：把 Auto Memory 的各个零件装成 Host 侧的一个协调器 —— 初始化目录、每个 Run 前选择、每个请求前
 * 注入、Run 中记录 Journal、Run 后廉价 gate + 异步抽取、退出前 flush。没有它，CLI/TUI 就得自己记住
 * 「什么时候选、什么时候注入、什么时候抽」，任何一处漏掉都会让记忆看起来时灵时不灵。
 *
 * 文件职责：负责 `MemorySession` 的生命周期与状态：目录解析与初始化、`contextMessage()`（同步）、
 * `prepareRun()`、`beginRun()` / `recordToolResult()` / `afterRun()` 的 Journal 合成、廉价 gate、
 * 单飞行抽取与 latest-pending 合并、`flush()`、`resetSession()` 与 `stats()`。
 * 不负责文件格式/锁（`store.ts`）、选择/渲染算法（`context.ts`）、工具实现（`tools.ts`）、
 * 受限 Agent 编排（`extractor.ts`）；这些都由本文件调用。
 *
 * 内容目录：
 *   - `MemorySession`：唯一的公开协调器；`contextMessage()` 必须保持同步。
 *   - `MemoryStats` / `MemorySelectionStats` / `MemoryInjectionStats`：会话统计形状。
 *   - `MemorySessionOptions`：root/env/两个客户端/取消信号/开关。
 *   - 廉价 gate 与 Journal 合成：常量 `MEMORY_SIGNAL` / `TRIVIAL_TASK`，方法 `shouldExtract()` /
 *     `composeJournal()`；directWrites 排除记忆工具调用，但保留其他工具与 assistant 文本。
 *   - 统计与失败：`noteFailure()` 只记账不抛；`stats()` 返回副本。
 *
 * 模块关系：依赖 `paths.ts`（目录身份）、`store.ts`（读写）、`context.ts`（选择与渲染）、
 * `tools.ts`（主 Agent 工具）、`extractor.ts`（Run 后抽取）与 `protocol/types.ts`。
 * 由 CLI/TUI 在装配 `Agent` 时创建并调用；它不认识 UI、不直接打印。
 */
import type { ChatClient, Message, Tool, ToolCall } from "../protocol/types.ts";
import { MEMORY_SYSTEM_RULES, MAX_SESSION_INJECTED_TOPIC_BYTES, ageDays, renderMemoryContext, selectMemories } from "./context.ts";
import type { MemoryInjection, MemoryInjectionTopic, MemorySelectionResult } from "./context.ts";
import { MemoryExtractor } from "./extractor.ts";
import type { ExtractionResult, MemoryExtractionStats } from "./extractor.ts";
import { resolveMemoryDir } from "./paths.ts";
import { MemoryStore } from "./store.ts";
import { createMemoryTools } from "./tools.ts";
import { emptyMemoryUsage } from "./types.ts";
import type {
  JournalEntry,
  MemoryIndex,
  MemoryOperationActor,
  MemoryOperationEvent,
  MemoryUsage,
  RunJournal,
} from "./types.ts";

/** 记忆信号：失败 Run 只有用户明确表达这些词时才允许抽取。 */
const MEMORY_SIGNAL = /记住|不要|以后|始终|永远|决定|约束|偏好|remember|always|never|don['’]?t|prefer|decided/i;

/** 纯问候/确认/单步命令；只有同时没有记忆信号、回复短、工具少时才跳过。 */
const TRIVIAL_TASK = /^(?:hi|hello|hey|thanks|thank you|ok|okay|continue|yes|no|status|run tests)\b/i;

/** 只有「知道了」这类确认，不算可抽取的实质内容；只有直接写入时，这类回复不触发抽取。 */
const ACK_ONLY = /^(?:done|ok|okay|understood|got it|sure|saved|好的|收到|明白|已保存)[.!。！]?$/i;

/** 记忆工具名；这些调用与结果不进入 Extractor Journal（直接写入只抑制对应文件）。 */
const MEMORY_TOOL_NAMES = new Set(["memory_list", "memory_read", "memory_save", "memory_forget"]);

/** abort 之后等待抽取结算的短 grace；足够让 catch/finally 与应用结果跑完。 */
const EXTRACTION_FLUSH_GRACE_MS = 1_500;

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
  | "coalesced";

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
  failures: number;
  lastError?: string;
}

/** `MemorySession` 的装配参数；两个客户端分开，便于给选择器/抽取器不同预算或测试替身。 */
export interface MemorySessionOptions {
  root: string;
  env?: NodeJS.ProcessEnv;
  selectorClient: ChatClient;
  extractorClient: ChatClient;
  signal: AbortSignal;
  enabled?: boolean;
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
    "coalesced": 0,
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

  private directory: string | undefined;

  private store: MemoryStore | undefined;

  private disabled = false;

  private initialized = false;

  private lastError: string | undefined;

  private failures = 0;

  /** 本次 Run 选中的逻辑文件名；正文不预读，注入时按当前磁盘状态读取。 */
  private selectedFilenames: string[] = [];

  /** 本 Session 已经注入过的文件；选择器不会重复选它们。 */
  private readonly surfaced = new Set<string>();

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

  /** 同一时刻只跑一个 Extractor；忙时只保留最新的一份 Journal。 */
  private inflight: Promise<void> | undefined;

  private pendingJournal: RunJournal | undefined;

  private extractionAbort: AbortController | undefined;

  /** 当前在飞任务的取消/不完整/最终化标记；每任务一份。 */
  private extractionTask: ExtractionTask | undefined;

  /** flush 已放弃等待或会话已退出：之后到达的晚结果不能再改统计/ops。 */
  private extractionFinalized = false;

  /** flush 超时后不再调度 pending，避免进程退出前又启动新的抽取。 */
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
    } catch (error) {
      this.disabled = true;
      this.directory = undefined;
      this.store = undefined;
      this.noteFailure("initialize", error);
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
   * Core 对最近一次注入的最终回执：真的发出去才计入 32KB，被预算丢掉则不计。
   *
   * `sent:false` 可能是从未发出，也可能是「先发后被服务端溢出拒绝」——后者在
   * `sent:true` 时已经扣过额度，这里按同一批主题原样退回，避免记忆反复被拒还占额度。
   */
  recordTransientOutcome(event: { sent: boolean; chars: number }): void {
    if (!this.isActive()) return;
    const pending = this.pendingInjection;
    if (pending === undefined) return;
    if (event.sent) {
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
   * 每个用户 Run 开始前调用一次：重新扫描、选 ≤5 个主题，只保存文件名，不预读正文。
   * 无候选/空任务不调用选择器；任何失败都降级为空选择。
   */
  async prepareRun(task: string, signal?: AbortSignal): Promise<void> {
    if (!this.isActive() || this.store === undefined) return;
    this.selectedFilenames = [];
    this.stopScheduling = false;
    // 预算已经用满（累计到顶，或最近的剩余额度装不下新主题）：再调选择器只会花钱
    // 并把新文件标成 surfaced，最终仍被注入层丢掉。
    if (this.injection.budgetExhausted) return;
    try {
      const headers = await this.store.list();
      if (headers.length === 0 || task.trim() === "") return;
      const result = await selectMemories({
        client: this.selectorClient,
        query: task,
        headers,
        alreadySurfaced: this.surfaced,
        signal: signal ?? this.signal,
      });
      this.recordSelection(result);
      this.selectedFilenames = result.paths;
      for (const filename of result.paths) this.surfaced.add(filename);
    } catch (error) {
      this.selection.failures++;
      this.noteFailure("prepare", error);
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
   * Run 结束后调用：合成 Journal → 廉价 gate → fire-and-forget 抽取。
   *
   * 取消的 Run 不生成抽取；失败 Run 只保留用户明确陈述（由 gate + prompt 双重保证）。
   */
  afterRun(input: { replies: readonly Message[]; failed: boolean; cancelled: boolean }): void {
    if (!this.isActive()) return;
    if (input.cancelled || this.signal?.aborted === true) {
      this.noteExtractionSkip("cancelled");
      return;
    }
    if (this.store === undefined) return;
    if (this.stopScheduling) {
      // flush 的时间预算已经用尽：不再为新的 Run 启动抽取。
      this.noteExtractionSkip("budget");
      return;
    }
    try {
      // 代数变化分三类：
      //   - 主 Agent 本轮成功 save/update：已知且非破坏性，仍抽取其他信息；
      //   - 主 Agent 本轮 forget：破坏性，整轮放弃；
      //   - 其它/外部变化（delta 大于已知 save 次数，或根本没经过内存工具）：安全起见放弃。
      const currentGeneration = this.store.generationSync();
      const delta = currentGeneration - this.runGeneration;
      if (this.runDestructiveMutation || delta > this.runKnownMutations) {
        this.noteExtractionSkip("generation-changed");
        return;
      }
      const journal = this.composeJournal(input.replies, input.failed, currentGeneration);
      const skipReason = this.shouldExtract(journal);
      if (skipReason !== undefined) {
        this.noteExtractionSkip(skipReason);
        return;
      }
      this.enqueueExtraction(journal);
    } catch (error) {
      this.extraction.failures++;
      this.noteFailure("afterRun", error);
    }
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
    if (this.extractionFinalized) return;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    try {
      while (this.inflight !== undefined) {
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
  resetSession(): void {
    // 先让任何未结算的旧任务永久失效；随后才清 closed 标记，供新 Session 使用。
    const staleTask = this.extractionTask;
    if (staleTask !== undefined) {
      this.abortExtraction("memory session reset");
      this.finalizeExtraction(staleTask);
    }
    this.extractionTask = undefined;
    this.extractionAbort = undefined;
    this.inflight = undefined;
    this.extractionFinalized = false;
    this.selectedFilenames = [];
    this.surfaced.clear();
    this.sentFiles.clear();
    this.countedTopics.clear();
    this.selection.selectedFiles = [];
    this.injection.sentFiles = [];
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
    this.pendingJournal = undefined;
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
      failures: this.failures,
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    };
  }

  /** 记忆是否可用：开启、初始化成功、Store 存在。 */
  private isActive(): boolean {
    return this.requestedEnabled && !this.disabled && this.store !== undefined;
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

  /** 忙时只覆盖 pending（最新一份 Journal），不排队；当前抽取结束后最多再跑一次。 */
  private enqueueExtraction(journal: RunJournal): void {
    // Ctrl+C/退出/预算关闭后不再启动新的 Extractor：被丢掉的 Journal 必须留下原因。
    if (this.extractionFinalized || this.stopScheduling || this.isAborted()) {
      if (this.pendingJournal !== undefined) this.noteExtractionSkip("coalesced");
      this.pendingJournal = undefined;
      this.noteExtractionSkip("coalesced");
      return;
    }
    if (this.inflight !== undefined) {
      // 旧的 pending 被新的 Journal 覆盖：它不会再被抽取，必须计入 coalesced。
      if (this.pendingJournal !== undefined) this.noteExtractionSkip("coalesced");
      this.pendingJournal = journal;
      return;
    }
    this.startExtraction(journal);
  }

  /** 启动一次 fire-and-forget 抽取；失败只记统计，不留下 pending 重试。 */
  private startExtraction(journal: RunJournal): void {
    if (this.store === undefined || this.isAborted() || this.extractionFinalized) return;
    // 启动计数必须在任何 await 之前同步增加：即使进程在模型请求返回前退出，也能解释「任务开始过」。
    this.extraction.started++;
    const controller = new AbortController();
    const task: ExtractionTask = {
      controller,
      cancelledCounted: false,
      incompleteReported: false,
      finalized: false,
    };
    this.extractionAbort = controller;
    this.extractionTask = task;
    const store = this.store;
    const run = (async () => {
      try {
        const manifest = await store.list();
        const signals = [controller.signal];
        if (this.signal !== undefined) signals.push(this.signal);
        const extractor = new MemoryExtractor({
          store,
          client: this.extractorClient,
          generation: journal.generation,
          signal: AbortSignal.any(signals),
        });
        const result = await extractor.run(journal, manifest);
        if (task.finalized || this.extractionFinalized) return;
        this.applyExtractionResult(
          result,
          task,
          controller.signal.aborted || this.isAborted(),
        );
      } catch (error) {
        if (task.finalized || this.extractionFinalized) return;
        if (controller.signal.aborted || this.isAborted()) {
          // 会话取消/超时 abort 捕获的异常只算 cancelled，不计 failed/completed/runs。
          this.markExtractionCancelled(task);
        } else {
          this.extraction.failures++;
          this.extraction.failed++;
          this.extraction.completed++;
          this.noteFailure("extractor", error);
        }
      }
    })();
    this.inflight = run.finally(() => {
      // 旧任务可能在 reset 之后才结算：只有它仍是当前任务时才能清 inflight/接 pending，
      // 否则会把新 Session 正在跑的任务标记弄丢。
      if (this.extractionTask !== task) return;
      if (this.extractionAbort === controller) this.extractionAbort = undefined;
      this.extractionTask = undefined;
      this.inflight = undefined;
      const latest = this.pendingJournal;
      this.pendingJournal = undefined;
      if (latest !== undefined) {
        if (this.stopScheduling || this.isAborted() || this.extractionFinalized) {
          // 没有 flush 可兜底时，旧任务结算时丢掉的 pending 也必须留下原因。
          this.noteExtractionSkip("coalesced");
        } else {
          this.enqueueExtraction(latest);
        }
      }
    });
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
    if (this.pendingJournal !== undefined) {
      // 排队中的 Journal 被丢弃也必须留下原因，不能静默消失。
      this.noteExtractionSkip("coalesced");
      this.pendingJournal = undefined;
    }
    const task = this.extractionTask;
    if (task === undefined) return;
    this.markExtractionCancelled(task);
    if (!task.controller.signal.aborted) task.controller.abort(new Error(reason));
    // 正常取消路径不在这里 finalize：flush 的 grace 还要应用已发生的 requests/usage/ops。
    // 只有 grace 到期仍未结算（finalize 由 flush 负责）或 /reset 才关闭晚结果。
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

/** 非空兜底文案；会话诊断必须能说清是哪一步失败。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
