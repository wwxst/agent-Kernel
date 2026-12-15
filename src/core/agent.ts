/**
 * 文件目的：整个程序的核心 —— 让 agent loop 跑起来。问模型 → 它要工具就去执行 →
 * 把结果塞回去 → 再问，直到它不再要工具。换模型、换工具集都不改这里，所以它叫「核心」。
 *
 * 一个实例对应一个 Session，可以顺序跑多个 Run；Transcript 跨 Run 累积，超预算时压缩旧内容，预算按 Run 重算。
 * 同时只允许一个 Run，返回的消息与统计都是副本，宿主不能改写已确认的会话状态。
 *
 * 文件职责：负责循环、消息顺序与 id 配对、三类预算（步数 / 工具调用 / token）、
 * 构造期参数校验、无进展循环检测（稳定结果连续重复就停手；只有整批都是「有效等待」才豁免，
 * 且最终仍由步数闸门兜底）、
 * 会话生命周期、用量记账，以及把事件通知给界面（观察者抛异常只计数，不打断任务）。
 * 每步委托 SessionContext 准备可发送的上下文，在服务端报告窗口超限时请求一次恢复。
 *
 * 内容目录：
 *   - `DEFAULT_SYSTEM_PROMPT`：默认系统提示，从 `core/default-system-prompt.ts` 转出，保持既有入口。
 *   - `AgentUsage` / `AgentStats` / `AgentSessionStats`：用量与统计；成本未知单独计数，不补 0；
 *     端点缺 usage 的成功请求另记保守估算（`estimatedTokens`），预算用它但账单不混用。
 *     业务请求与辅助摘要请求分开计数。`AgentUsage` 定义在 `run-state.ts`，这里按原入口转出。
 *   - `AgentOptions`：客户端、工具、系统提示、四个预算（步数 / 工具调用 / token / 上下文窗口）、
 *     取消信号、六种观察回调，以及 Core 之外的瞬态上下文提供者（Memory / CLI 用）。
 *   - `Agent`：`run(task)` 跑一次任务；`transcript`、`runReplies`、`stats`、`sessionStats`、
 *     `observerFailureCount`、`retryAttempts`、`toolExecutionDisabled`、`transientContextStats`、
 *     `compactionStats`、`microcompactStats`。
 *   - latestConfirmedReply：最后一次业务请求已确认的回复，供展示层结束草稿。
 *   - runLoop() 与 `run-state.ts` 的 `RunState`：本轮预算与进展、业务请求、工具批次准入与结果回传。
 *
 * 模块关系：SessionContext 维护对话，ToolRegistry 执行工具，ChatClient 发送请求，
 * RunState 保存一次 Run 的计数、用量与无进展判定。
 * CLI、TUI 和 eval 通过 Agent 的任务入口及只读快照观察进度。
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ChatResponseError,
  SessionCommitUncertainError,
  describeError,
  isContextOverflowError,
  isRetryableModelError,
} from "../protocol/errors.ts";
import type { ChatClient, ChatOptions, ChatResponse, FileReadEvidence, Message, TokenUsage, ToolCall, ToolDefinition, ToolProgress } from "../protocol/types.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { ToolExecutor, createChildSignal } from "./tool-executor.ts";
import type { ToolProgressInfo } from "./tool-executor.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./default-system-prompt.ts";
import { SessionContext } from "./session-context.ts";
import type { CompactOutcome, CompactScope, ContextOptions } from "./session-context.ts";
import { MAX_IDENTICAL_TOOL_BATCHES, RunState, emptyUsage, toolBatchSignature } from "./run-state.ts";
import type { AgentUsage } from "./run-state.ts";
import { estimatePromptTokens, requestBytes, utf8Bytes } from "./context-compact.ts";
import type { SessionClearedResult, SessionRecorder, SessionRunStatus } from "../protocol/session.ts";

export type { AgentUsage } from "./run-state.ts";

export { DEFAULT_SYSTEM_PROMPT };

/** 命令行与直接嵌入 Agent 的调用方共享同一套默认 Run 预算。 */
export const DEFAULT_MAX_STEPS = 30;
export const DEFAULT_MAX_TOOL_CALLS = 60;

/**
 * 把一次工具执行结果包装成一条 tool 消息。
 *
 * 关键点：tool_call_id 必须等于模型发起调用时的 call.id。
 * API 靠这个 id 把「结果」和「请求」配对；写错或漏写，整个请求会被判为非法。
 */
function createToolResult(call: ToolCall, result: string): Message {
  return { role: "tool", tool_call_id: call.id, content: result };
}

/** 取消时抛出的错误：把 signal 上的原因带出来，CLI 才能说清是被什么停掉的。 */
function cancellationError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  const detail = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  return new Error(detail.length > 0 ? `cancelled: ${detail}` : "cancelled");
}

/** 预算是跨模块的运行时输入，不能只依赖 TypeScript 的静态类型。 */
function assertIntegerBudget(name: string, value: number, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    // 中文对照：配置 {name} 的值 {value} 不合法，需要一个不小于 {minimum} 的整数。
    throw new Error(`invalid ${name}: ${String(value)} (expected an integer >= ${minimum})`);
  }
}

/** 一次 Run 的成本与执行量。和 transcript 一样，失败之后也可以读；跨 Run 的累计见 `sessionStats`。 */
export interface AgentStats {
  /**
   * 本次 Run 的稳定标识；Agent 还未跑过 Run 时为 undefined。
   * 只用于诊断/日志关联，不进入模型请求，也不代表跨进程唯一的工作单元。
   */
  runId?: string;
  /**
   * 本次 Run 发出去的**业务**模型请求数（失败的请求也算一次尝试）。
   * 辅助摘要请求单独记在 `summaryRequests` 里：它们不是 Step，混进来会让「第几步」对不上。
   */
  requests: number;
  /** 本次 Run 为压缩历史而发出的摘要请求数；这些请求的用量已经算进 `usage`。 */
  summaryRequests: number;
  /** 本次 Run 因为上下文超限而额外重发的请求数；它也算在 `requests` 里。 */
  overflowRetries: number;
  /** 本次 Run 已处理的工具调用数：含校验失败，不含因预算跳过的调用。 */
  toolCalls: number;
  usage: AgentUsage;
  /**
   * 本次 Run 的 token 预算状态。`exceeded` 可能在一次**成功**的 Run 之后为 true ——
   * 那个把预算顶穿的最终回复已经被返回，钱也已经花了，只是不再发新请求。
   * 调用方要「硬上限」的话，应该在成功返回后自己检查这个标志。
   */
  tokenBudget: {
    /** undefined = 没有设置预算。 */
    limit?: number;
    /** 已统计到的合计是否达到或超过上限。 */
    exceeded: boolean;
  };
}

/**
 * 整个 Session 的累计用量：跨 Run 求和，用来回答「这轮对话一共花了多少」。
 *
 * 和 `stats` 分开是有意的：预算按 Run 算（一轮任务的花销），账单按 Session 算
 * （**这一个 Agent 实例**从创建到销毁的合计）。
 *
 * 它不是「整个进程」的总账：子 Agent 是独立的 Agent 实例，花销不进父 Agent 这里
 * （ADR-0025 明确这是有意的）。宿主若要报总花费，得自己把各实例的 `sessionStats` 相加。
 */
export interface AgentSessionStats {
  /** 已经开始的 Run 数；失败或取消的 Run 也算一次。 */
  runs: number;
  /** 业务模型请求数；辅助摘要请求另计 `summaryRequests`，两者相加才是这个实例发出的全部请求。 */
  requests: number;
  /** 整个会话为压缩历史发出的摘要请求数。 */
  summaryRequests: number;
  /**
   * 手动压缩提交成功的次数；不算一次 Run，也不增加 `requests`。
   *
   * 单独计这一项是为了让「显式维护」和「业务任务」在账单上分得清：两者都花摘要请求，
   * 但只有后者算一次任务。
   */
  manualCompactions: number;
  toolCalls: number;
  usage: AgentUsage;
}

export interface AgentOptions extends ContextOptions {
  /** 模型客户端。传接口而不是具体类，测试时才能注入假实现。 */
  llm: ChatClient;
  /** 模型能调用的工具集合。 */
  tools: ToolRegistry;
  /**
   * 不传就用 DEFAULT_SYSTEM_PROMPT。传函数时在每次模型请求前求值，可注入项目指令等动态内容。
   * 返回 `undefined` 表示来源未变、沿用上次快照（稳定缓存前缀）；返回字符串表示新快照。
   */
  systemPrompt?: string | (() => string | undefined);
  /** 循环上限。设计稿里是 while (true)，实战必须有这个刹车。 */
  maxSteps?: number;
  /**
   * 一次任务最多处理多少次工具调用。默认 60；参数错误也消耗此额度。
   *
   * 为什么和 maxSteps 分开：`maxSteps` 数的是「问了模型几次」，一次模型回复可以要 3 个工具，
   * 所以 30 步最多能跑 90 次工具。两个预算各管一件事，不能用一个数字假装管住另一个。
   */
  maxToolCalls?: number;
  /**
   * 一次任务累计多少 token（prompt + completion）后停止。不传表示不限制。
   *
   * 这是**软预算 / 请求准入**，不是硬性总量上限：
   *   - 达到上限后不再发新请求、不再执行没有后续请求验证的工具；
   *   - 但把预算顶穿的那一条回复已经产生费用，Agent 会如实记录它；
   *   - 如果那条正好是最终答复，Run 会正常返回成功，`stats.tokenBudget.exceeded` 为 true，
   *     调用方可以据此决定要不要把这次任务标记为超预算。
   *
   * 只统计端点**报告了** usage 的部分；请求失败或没带 usage 时成本记为未知（stats.usage.unknown），
   * 预算拦不住那部分消耗。不假装这是精确的成本上限。
   */
  maxTotalTokens?: number;
  /**
   * 瞬态请求上下文提供者，来自 `ContextOptions`。
   *
   * 每个 Step 同步求值一次，最多返回一条 `user` 消息；它只进入这一次请求，
   * 不 append 进 Transcript。Core 只认这条缝，不认识任何记忆实现。
   */
  transientContext?: () => Message | undefined;
  /**
   * 取消信号。CLI 收到 SIGINT / SIGTERM 时 abort 它：
   * 循环不再发起新的模型请求或工具调用，正在跑的 shell 由 Workspace 收掉进程树。
   *
   * 它是 **Session 级**信号。每次 `run()` 会派生出 Run 级子信号，工具拿到的又是 Run 的子信号：
   * Session → Run → 单次调用。子信号在 Run / 调用结束时摘掉监听器，不随批次数量泄漏。
   */
  signal?: AbortSignal;
  /**
   * 一批里同时最多跑几个「并发安全」的工具调用，默认 4。
   *
   * 只影响已验证安全的只读工具；写、shell、子 Agent、未知工具始终独占。
   * 实际默认值由性能评测决定，没测过就不宣称它是最优值。
   */
  maxToolConcurrency?: number;
  /**
   * 工具执行中途的进度。只用于显示：已经限频、裁剪；观察者抛错只计数，不影响结果或 Transcript。
   *
   * `call` 是模型那次调用的副本。同一批里可能有多条进度交错到达，
   * 界面要按调用身份关联，不能假设「同一时刻只有一次调用」。
   * `info.invocationId` 是宿主的内部调用身份（跨 Run / Step / 请求重试唯一），
   * 需要稳定键的宿主用它，不要用会重复的线上 call id 做长期缓存键。
   */
  onToolProgress?: (call: ToolCall, progress: ToolProgress, info: ToolProgressInfo) => void;
  /** 每次工具执行完的回调，用来打印进度；Agent 本身不直接 console.log。 */
  onToolResult?: (call: ToolCall, result: string, isError: boolean, readEvidence?: FileReadEvidence) => void;
  /**
   * 每次工具**开始执行前**的回调。给 TUI 用：先把「要跑什么」写进运行记录，
   * 再等真实结果，而不是等工具跑完才一次性出现。
   *
   * 不会为被预算/取消跳过的调用触发 —— 那些调用没有执行，不能假装它们开始过。
   */
  onToolCall?: (call: ToolCall, confirmedContent: string | null) => void;
  /**
   * 每次模型请求**发出前**的唯一回调：step 从 1 开始，每个 Run 重新计数。
   * CLI 使用 step 展示阶段，TUI 只需知道开始思考；不能为一次请求重复发送通知。
   */
  onRequestStart?: (step: number) => void;
  /** 仅对确认可重试的请求报告真实进度，不代表一个新的 Agent Step。 */
  onRetry?: (error: unknown, attempt: number, maxRetries: number) => void;
  /** 每个 Step 的暂时网络或服务故障重试上限，默认零。上下文超限恢复另有一次机会。 */
  maxModelRetries?: number;
  /**
   * 会话持久化入口。传了才记录真实 Run / 工具状态；不传则完全保持旧行为（测试与评测常见）。
   *
   * 它与 `onToolCall` 这类展示观察者不同：`onToolCall` 是同步旁路、异常只计数；
   * 这里是异步、fail-closed 的执行前置关口 —— tool-started 写不进去，工具就不启动。
   */
  sessionRecorder?: SessionRecorder;
  /**
   * 流式正文增量。只在 ChatClient 支持流式时才会被调用，且只用于显示：
   * 最终消息仍以 chat() 的返回值为准，回调晚到、漏掉都不影响正确性。
   */
  onDelta?: (text: string) => void;
}

export class Agent {
  private readonly llm: ChatClient;
  private readonly tools: ToolRegistry;
  private readonly toolExecutor: ToolExecutor;
  private readonly context: SessionContext;
  private readonly maxSteps: number;
  private readonly maxToolCalls: number;
  private readonly maxTotalTokens?: number;
  private readonly signal?: AbortSignal;
  private readonly onToolResult?: (call: ToolCall, result: string, isError: boolean, readEvidence?: FileReadEvidence) => void;
  private readonly onToolCall?: (call: ToolCall, confirmedContent: string | null) => void;
  private readonly onToolProgress?: (call: ToolCall, progress: ToolProgress, info: ToolProgressInfo) => void;
  private readonly onRequestStart?: (step: number) => void;
  private readonly onRetry?: (error: unknown, attempt: number, maxRetries: number) => void;
  private readonly maxModelRetries: number;
  private readonly onDelta?: (text: string) => void;
  /** 会话记录器；未配置时不记录，行为与以前完全一致。 */
  private readonly sessionRecorder?: SessionRecorder;
  /** 当前 Step 的 assistant 记录 UUID；工具记录用它 + callIndex 关联。 */
  private currentAssistantUuid: string | undefined;
  /** 当前 Step 序号；给取消时补写的 not run 记录用。 */
  private currentStep = 0;

  /**
   * 当前 Run 的取消信号：Session 信号的子信号。
   * `run()` 期间才有值；Run 结束就解除与 Session 的监听关系。
   */
  private runSignal?: AbortSignal;

  /** 只取消当前 Run 的开关；Run 之外没有值。 */
  private cancelCurrentRun?: (reason?: unknown) => void;

  /** 展示观察者失败的累计次数；不参与 Agent 执行、Transcript 或 token 统计。 */
  private observerFailures = 0;

  /** 当前或最近完成的 Run，宿主可在下一次 run() 前读取其快照。 */
  private currentRun = new RunState();

  /** 跨 Run 的累计账单。 */
  private sessionRequests = 0;

  private sessionToolCalls = 0;

  private readonly sessionUsage: AgentUsage = emptyUsage();

  /** 已经开始的 Run 数。 */
  private runCount = 0;

  /** 当前/最近一次 Run 的随机标识；每次 run() 重生成。 */
  private runIdValue: string | undefined;

  /** 同一时刻只允许一个 Run：两个 run() 同时写一条 transcript，语义无法解释。 */
  private running = false;

  /**
   * 手动压缩正在执行。
   *
   * 它和业务 Run 共用同一把执行互斥：压缩期间不能再跑 Run，Run 期间拒绝压缩。
   * 但它不是一次 Run —— 不写 run-started、不增加 `runs`、不触发记忆生命周期。
   */
  private compacting = false;

  /** 手动压缩自己的取消信号；压缩结束就解除与 Session 的监听关系。 */
  private compactionSignal?: AbortSignal;

  /** 只取消当前手动压缩的开关；压缩之外没有值。 */
  private cancelCurrentCompaction?: (reason?: unknown) => void;

  /** 手动压缩提交成功的次数；只进 sessionStats，不算业务 Run。 */
  private manualCompactions = 0;

  /**
   * 进程树清理未确认后，整个 Agent Session 禁止再次启动工具。
   * 只有宿主确认遗留进程已处理并创建新的 Agent，才能恢复工具执行。
   */
  private processCleanupUnverified = false;

  /**
   * 会话提交状态未知（JSONL 已写入但 fsync 失败）之后，这个 Agent 禁止再跑任何 Run。
   *
   * 为什么必须整实例停住：提交状态未知意味着磁盘上的历史可能比内存里多一条记录（或少一条），
   * 继续运行会在这个不确定状态上叠加新的消息、新的清理和新的副作用，两边的分歧只会越来越大，
   * 事后也没人能说清哪一版是真的。正确做法是停止写入与请求，让宿主重新打开会话，
   * 由恢复扫描按磁盘上的真实记录重建视图。
   */
  private commitUncertain?: SessionCommitUncertainError;

  constructor(options: AgentOptions) {
    this.llm = options.llm;
    this.tools = options.tools;
    this.toolExecutor = new ToolExecutor(this.tools, {
      ...(options.maxToolConcurrency === undefined ? {} : { maxConcurrency: options.maxToolConcurrency }),
    });
    const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    this.maxTotalTokens = options.maxTotalTokens;
    this.signal = options.signal;
    this.onToolResult = options.onToolResult;
    this.onToolCall = options.onToolCall;
    this.onToolProgress = options.onToolProgress;
    this.onRequestStart = options.onRequestStart;
    this.onRetry = options.onRetry;
    this.maxModelRetries = options.maxModelRetries ?? 0;
    this.sessionRecorder = options.sessionRecorder;
    assertIntegerBudget("maxSteps", this.maxSteps, 1);
    assertIntegerBudget("maxToolCalls", this.maxToolCalls, 0);
    if (this.maxTotalTokens !== undefined) assertIntegerBudget("maxTotalTokens", this.maxTotalTokens, 0);
    assertIntegerBudget("maxModelRetries", this.maxModelRetries, 0);
    assertIntegerBudget("maxToolConcurrency", options.maxToolConcurrency ?? 1, 1);
    this.onDelta = options.onDelta;
    assertIntegerBudget("outputTokenReserve", options.outputTokenReserve ?? 0, 0);
    this.context = new SessionContext(options, systemPrompt, {
      canSummarize: () => this.compacting || !this.budgetExhausted(),
      checkCancelled: () => this.stopIfCancelled(),
      isCancelled: () => this.isCancelled(),
      // 摘要的长度预算必须作用于真实请求，不能只写进提示词：
      // 提示词说「不超过 N 字符」，端点却按默认输出上限放行，模型照样可能写超、被截断。
      summarize: async (messages, maxOutputTokens) => await this.chatAndRecord(
        messages, [], maxOutputTokens === undefined ? {} : { maxOutputTokens },
      ),
      // 没有会话记录（或旧版记录器没有这条入口）时不提供这条缝：
      // 清理只能在内存里完成，没有跨进程重放能力。
      ...(this.sessionRecorder?.recordMicrocompact === undefined
        ? {}
        : {
          recordMicrocompact: (input: {
            activeBoundaryUuid: string | null;
            clearedResults: readonly SessionClearedResult[];
          }) => this.sessionRecorder!.recordMicrocompact({
            runId: this.runIdValue ?? "",
            ...input,
          }),
          // 原文优先复用会话 JSONL 里已经持久化的记录，不再复制第二份。
          ...(this.sessionRecorder.locateToolResult === undefined
            ? {}
            : {
              locateToolResult: (resultUuid: string) =>
                this.sessionRecorder!.locateToolResult!(resultUuid),
            }),
          ...(this.sessionRecorder.compactState === undefined
            ? {}
            : {
              compactState: () => this.sessionRecorder!.compactState!(),
              activeBoundaryUuid: () => this.sessionRecorder!.compactState!().activeBoundaryUuid,
            }),
          ...(this.sessionRecorder.recordCompactBoundary === undefined
            ? {}
            : {
              ...(this.sessionRecorder.compactSourceFile === undefined ? {} : {
                compactSourceFile: this.sessionRecorder.compactSourceFile,
              }),
              recordCompactBoundary: (input) => this.sessionRecorder!.recordCompactBoundary!({
                runId: this.runIdValue ?? "",
                ...input,
              }),
            }),
        }),
    });
  }

  /** 最后一步只收尾。准入、压缩、重发共用同一份工具表，避免为无法执行的工具腾窗口。 */
  private toolsForStep(step: number): readonly ToolDefinition[] {
    if (step === this.maxSteps || this.currentRun.toolCalls >= this.maxToolCalls || this.processCleanupUnverified) return [];
    return this.tools.definitions;
  }

  /** Run 累计预算是否已经用完。压缩要花钱，所以先问一句「还付得起吗」。 */
  private budgetExhausted(): boolean {
    if (this.maxTotalTokens === undefined) return false;
    // 端点没报的用量按估算计入预算；报告值仍然单独展示，不冒充实际账单。
    return this.currentRun.usage.totalTokens + this.currentRun.usage.estimatedTokens >= this.maxTotalTokens;
  }

  /**
   * 当前生效的取消信号：Run 期间是 Run 级子信号，Run 之外退回 Session 信号。
   *
   * 两者不能混用 —— 把 Session 信号直接塞进工具，会让「Run 被取消」和「整个会话退出」
   * 变成同一件事，也让每次调用无法拥有自己的清理边界。
   */
  private activeSignal(): AbortSignal | undefined {
    return this.runSignal ?? this.compactionSignal ?? this.signal;
  }

  /** 现在是否已取消（Run 信号、压缩信号或 Session 信号任一为真）。不抛，用于区分取消与失败。 */
  private isCancelled(): boolean {
    return this.activeSignal()?.aborted === true;
  }

  /**
   * 取消检查点：每一轮模型请求之前、每一次工具调用之前都要过。
   *
   * 光靠 fetch 的 signal 不够 —— 取消可能发生在两次工具调用之间，那里没有网络请求可中断。
   * pending 是「本来接下来要执行的调用」：给它们补上 not run 的结果，Transcript 的
   * assistant / tool 配对才不会断（配对断了，事后拿记录去复盘或重放都会被 API 拒绝）。
   */
  private stopIfCancelled(pending: readonly ToolCall[] = [], start = 0): void {
    const signal = this.activeSignal();
    if (signal?.aborted !== true) return;
    const assistantUuid = this.currentAssistantUuid;
    this.skipCalls(
      pending.slice(start),
      "task cancelled",
      assistantUuid === undefined ? undefined : { assistantUuid, step: this.currentStep },
    );
    throw cancellationError(signal);
  }

  /**
   * 展示回调属于旁路观察者，不能决定 Agent Loop 是否继续。
   * 同步抛错和意外返回的 rejected Promise 都只计入诊断；不把 UI 故障伪装成工具失败。
   * 不等待 Promise：等待展示回调会让用户界面的慢操作改变工具的执行时机。
   */
  private notifyObserver<T extends unknown[]>(callback: ((...args: T) => void) | undefined, ...args: T): void {
    if (callback === undefined) return;
    try {
      const returned: unknown = callback(...args);
      if (returned !== null && (typeof returned === "object" || typeof returned === "function") &&
          "then" in returned && typeof returned.then === "function") {
        void Promise.resolve(returned).catch(() => {
          this.observerFailures++;
        });
      }
    } catch {
      this.observerFailures++;
    }
  }

  /** 核心成员 observerFailureCount（回调失败数）：累计展示回调失败数；可供宿主诊断，但绝不污染模型消息或工具结果。 */
  get observerFailureCount(): number {
    return this.observerFailures;
  }

  /**
   * 核心成员 retryAttempts（重试次数）：本 Run 里没有产生回复的额外请求数。
   *
   * 包含网络重试与上下文超限重发两类。界面用 `stats.requests - retryAttempts`
   * 判断「最后一次响应是否已经写进 Transcript」，所以这两类必须都记进来。
   */
  get retryAttempts(): number {
    return this.currentRun.retries;
  }

  /**
   * 当前/最近一次 Run 的随机 ID。`Agent.run()` 开始时重生成，TUI 多轮复用同一个 Agent 时
   * 每轮读到不同的值；工具日志在追加时读取它，因此不会把多轮混成同一 Run。
   */
  get runId(): string | undefined {
    return this.runIdValue;
  }

  /**
   * 核心成员 runReplies（本次 Run 的回复）：本次 Run 收到的 assistant 消息，按顺序，深拷贝。
   *
   * 为什么不能直接看 `transcript.slice(起点)`：压缩会从数组前面删消息，下标会整体前移，
   * 用旧的起点切片会切到错的位置 —— 界面上表现为「本轮结果不见了」或「把上一轮当本轮」。
   * 这份列表只追加、不受压缩影响。
   */
  get runReplies(): readonly Message[] {
    return structuredClone(this.currentRun.replies);
  }

  /** 最后一次业务请求已确认的回复。失败期间只复制这一条，避免展示层重算请求与回复配对。 */
  get latestConfirmedReply(): Message | undefined {
    const run = this.currentRun;
    return run.replies.length === run.requests - run.retries ? structuredClone(run.replies.at(-1)) : undefined;
  }

  /**
   * 压缩诊断快照：已提交的历史替换次数、存档失败次数、最近一次压缩没成的原因。
   *
   * 只读诊断口，不参与任何决策。宿主据此判断「上下文是不是靠降级路径撑住的」，
   * 而不是从日志里猜。
   */
  get compactionStats() {
    return this.context.compactionStats;
  }

  /** Run 内双重熔断状态与最近一次 Reactive 恢复诊断；只读，供 CLI/TUI 说明拦截原因。 */
  get compactionBreakers() {
    return this.context.compactionBreakers;
  }

  get reactiveCompactStats() {
    return this.context.reactiveCompactStats;
  }

  /**
   * Microcompact 诊断快照：提交次数、被替换结果数、实际节省字节与最近一次跳过原因。
   * 只读，不参与决策；和 `compactionStats` 分开，避免把「清理」和「摘要压缩」混成一本账。
   */
  get microcompactStats() {
    return this.context.microcompactStats;
  }

  /**
   * 同前缀真实用量锚点快照（诊断用）：前缀覆盖多少条持久历史、这次请求带了多少附件字节。
   * 用来验证「锚点没有被请求级附件污染」，只读。
   */
  get anchorSnapshot() {
    return this.context.anchorSnapshot;
  }

  /** 锚点命中/未命中计数；只读诊断口。 */
  get anchorStats() {
    return this.context.anchorStats;
  }

  /**
   * 动态附件诊断快照：当前有效数、被替换次数、去重次数、无效提供次数。
   * 和 `compactionStats` 一样只读，不参与决策。
   */
  get attachmentStats() {
    return this.context.attachmentStats;
  }

  /**
   * 瞬态上下文诊断快照：有效提供次数、实际发出的记忆正文字符、因预算丢弃次数、无效输出次数。
   * 和 `compactionStats` 一样只读，不参与决策。
   */
  get transientContextStats() {
    return this.context.transientContextStats;
  }

  /**
   * 核心成员 toolExecutionDisabled（工具是否已被禁用）：进程树清理未确认时为 true。
   *
   * 只读诊断口，给「把子 Agent 包起来」的宿主用：子 Agent 可能跑完一次 Run 正常返回，
   * 但它的 shell 后代进程还没确认停掉。宿主必须据此拒绝把这次结果当成功，
   * 否则父 Agent 会接着改文件，而那个进程还在跑。它不改变任何执行行为。
   */
  get toolExecutionDisabled(): boolean {
    return this.processCleanupUnverified;
  }

  /**
   * 没有执行的调用也要留下一条结果：明确写「没跑」，而不是让它们凭空消失。
   *
   * 会话记录同步定序、异步写入：`recordMessage` 在第一个 await 之前就确定 uuid / parentUuid，
   * 所以调用方不必 await 也能保证链顺序；写入失败只记诊断 —— 这些调用本来就没有副作用，
   * 真正的失败原因仍由调用方抛出。
   */
  private skipCalls(
    calls: readonly ToolCall[],
    reason: string,
    ref?: { assistantUuid: string; step: number },
  ): void {
    for (const [callIndex, call] of calls.entries()) {
      const result = createToolResult(call, `ERROR: not run: ${reason}`);
      this.context.append(result);
      const recorder = this.sessionRecorder;
      if (recorder !== undefined && ref !== undefined) {
        void recorder.recordMessage({
          runId: this.runIdValue ?? "",
          step: ref.step,
          message: result,
          toolCallRef: { assistantUuid: ref.assistantUuid, callIndex },
          // 结构化 outcome：恢复时据此判定「没跑」，不能从正文里的 ERROR 字样去猜。
          outcome: { executed: false, isError: true, cleanupUnverified: false },
        }).catch(() => {
          this.observerFailures++;
        });
      }
    }
  }

  /** 核心成员 stats（本次用量）：本次 Run 的用量快照。返回新对象：调用方改不到内部计数。 */
  get stats(): AgentStats {
    const limit = this.maxTotalTokens;
    return {
      ...(this.runIdValue === undefined ? {} : { runId: this.runIdValue }),
      requests: this.currentRun.requests,
      summaryRequests: this.context.runSummaryRequests,
      overflowRetries: this.currentRun.overflowRetries,
      toolCalls: this.currentRun.toolCalls,
      usage: { ...this.currentRun.usage },
      tokenBudget: {
        limit,
        exceeded: this.budgetExhausted(),
      },
    };
  }

  /** 核心成员 sessionStats（累计用量）：跨 Run 的累计快照，整个会话一共跑了多少次、花了多少。 */
  get sessionStats(): AgentSessionStats {
    return {
      runs: this.runCount,
      requests: this.sessionRequests,
      summaryRequests: this.context.compactionStats.summaryRequests,
      manualCompactions: this.manualCompactions,
      toolCalls: this.sessionToolCalls,
      usage: { ...this.sessionUsage },
    };
  }

  /**
   * 记一笔用量。usage 缺失时按本轮请求/回复的序列化体积估算一笔保守 token，并只增加 unknown，
   * 绝不补 0 冒充「没花钱」。请求失败时也走这里传 undefined：它可能已经产生费用，只是我们不知道多少。
   *
   * 估算与报告值分开记账：预算使用 `totalTokens + estimatedTokens`，展示仍只说端点报了多少。
   * 同时记到本次 Run 和整个 Session：预算看 Run，账单看 Session。
   */
  private recordUsage(usage: TokenUsage | undefined, estimatedTokens = 0): void {
    for (const totals of [this.currentRun.usage, this.sessionUsage]) {
      if (usage === undefined) {
        totals.unknown++;
        totals.cacheUsageUnknown++;
        totals.estimatedTokens += Math.max(0, Math.ceil(estimatedTokens));
        continue;
      }
      totals.reported++;
      totals.promptTokens += usage.prompt_tokens;
      totals.completionTokens += usage.completion_tokens;
      totals.totalTokens += usage.total_tokens;
      if (usage.cached_prompt_tokens === undefined) {
        totals.cacheUsageUnknown++;
      } else {
        totals.cacheUsageReported++;
        totals.cachedPromptTokens += usage.cached_prompt_tokens;
      }
    }
  }

  /**
   * 预算用尽就停手：不再发请求，也不执行「没有下一次请求去验证」的工具。
   *
   * 只看**本次 Run** 的合计：TUI 里的第二轮不该被第一轮的花费挤掉工具额度。
   * 只在已知合计达到上限时触发；usage 缺失时这条闸门拦不住那部分消耗，
   * 所以错误文案和 stats 都只说「已统计到多少」，不说「实际花了多少」。
   */
  private stopIfBudgetExhausted(
    pending: readonly ToolCall[] = [],
    ref?: { assistantUuid: string; step: number },
  ): void {
    if (!this.budgetExhausted()) return;
    const budget = this.maxTotalTokens;

    // 带上 assistantUuid/step：这些 not-run 结果也要进 JSONL，否则恢复时只剩一条
    // 没有配对结果的 assistant 记录，真实原因（预算用尽）就丢了。
    this.skipCalls(pending, `token budget ${budget} reached`, ref);
    const lowerBound = this.currentRun.usage.unknown > 0 ? "at least " : "";
    const unknownNote =
      this.currentRun.usage.unknown > 0
        ? `; ${this.currentRun.usage.unknown} request(s) have no usage (failed or unreported), ` +
          `so the real total is higher; estimated ${this.currentRun.usage.estimatedTokens} token(s) ` +
          "from those requests are counted toward the budget"
        : "";
    throw new Error(
      `token budget ${budget} reached: ${lowerBound}${this.currentRun.usage.totalTokens} tokens counted over ` +
        `${this.currentRun.usage.reported} request(s) with usage${unknownNote}`,
    );
  }

  /**
   * 核心成员 transcript（对话上下文）：当前保留、将随下一次请求发给模型的消息。
   *
   * 旧内容可能已按预算压缩；它不是完整审计档案。返回深拷贝：数组复制挡不住 `snapshot[0].content = "..."`，
   * 「只读」才是真的只读，而不是只挡住了 push/splice。
   */
  get transcript(): readonly Message[] {
    return structuredClone(this.context.transcript);
  }

  /**
   * 核心方法 run（跑一次任务）：跑完一次 Run，返回模型的最终回复（一条不带工具调用的消息）。
   *
   * 这就是 **agent loop**：教科书里那个 `while (true)` —— 问模型、执行它要的工具、
   * 把结果塞回去，直到它不再要工具。这里用带计数器的 for 代替 while (true)，
   * 并加了三道闸门：模型请求次数、工具执行次数、取消信号。
   *
   * 一个 Agent 可以连续跑多个 Run（TUI 就是这样一个循环），Transcript 跨 Run 累积，但旧内容可能按预算压缩；
   * 但同一时刻只允许一个 Run —— 两个循环同时往一条 transcript 里写，顺序无法解释。
   *
   * 失败时抛错而不是返回半成品：让调用方明确知道「任务没跑完」，
   * 错误文案里带「已经执行了多少」，此时 transcript 保留当前上下文，较旧内容可能已被压缩。
   *
   * 最后的请求预算留给「收尾」：到第 maxSteps 次请求时，模型只能给最终答复；
   * 它若还想要工具，那些工具不执行 —— 执行了也没有下一次请求去验证结果，
   * 等于制造一批「跑过但没人看过」的副作用。
   */
  async run(task: string): Promise<Message> {
    if (this.running) {
      throw new Error("agent.run() is already running: await the current Run before starting another");
    }
    if (this.compacting) {
      throw new Error("agent.compact() is running: await the current compaction before starting a Run");
    }
    // 上一次 Run 把会话写进了未知状态：再跑一轮会在两份可能不一致的历史上继续叠加。
    // 必须在写任何记录、发任何请求之前拒绝 —— 这个 Agent 只能被丢弃，重新打开会话。
    this.assertSessionUsable();
    this.running = true;
    this.runIdValue = randomUUID();
    this.currentRun = new RunState();
    this.context.beginRun();
    this.runCount++;
    // Run 级信号是 Session 信号的子信号：会话退出能一路传到单次调用，
    // 而 Run 自己的边界（监听器清理）留在 finally 里，不跟 Session 混成同一个生命周期。
    const run = createChildSignal(this.signal);
    this.runSignal = run.signal;
    this.cancelCurrentRun = run.abort;
    const runId = this.runIdValue;
    try {
      // 用户消息与 Run 边界先落盘：没有它，恢复时不知道这一轮做过什么。
      // 写入失败是宿主侧故障，必须显式抛出 —— 不能在没有历史记录的情况下继续产生副作用。
      if (this.sessionRecorder !== undefined) {
        await this.sessionRecorder.beginRun({ runId, task });
      }
      // 压缩不在 Run 的开始和结束各做一遍：统一放在每次真实请求前（见 SessionContext.prepareRequest）。
      const reply = await this.runLoop(task);
      await this.recordRunFinished(runId, "completed");
      return reply;
    } catch (error) {
      const status: SessionRunStatus = this.activeSignal()?.aborted === true ? "cancelled" : "failed";
      if (error instanceof SessionCommitUncertainError) {
        // 提交状态未知 = 磁盘上的历史不再可信。从此拒绝这个 Agent 的任何新 Run；
        // 终态也不再写盘：往一份状态不明的历史里追加记录，只会让两边更难分辨。
        this.commitUncertain ??= error;
        throw error;
      }
      // 记录终态本身不能吞掉原始错误：记失败只加诊断，原错误照常抛给宿主。
      await this.recordRunFinished(runId, status, describeError(error));
      throw error;
    } finally {
      run.dispose();
      this.cancelCurrentRun = undefined;
      this.runSignal = undefined;
      this.running = false;
    }
  }

  /**
   * 拒绝在一个「提交状态未知」的会话上继续跑。
   *
   * 这个检查必须发生在 `beginRun()`、`beginRun` 记录写入与任何模型请求之前：
   * 只要先写了用户消息或发了请求，就已经在不确定的历史上又叠加了一层。
   */
  private assertSessionUsable(): void {
    if (this.commitUncertain === undefined) return;
    throw new SessionCommitUncertainError(
      "this agent's session was left in an unknown commit state; reopen the session before running again",
      this.commitUncertain,
    );
  }

  /**
   * 记录 Run 终态。
   *
   * 失败 Run 的终态写不进去只记诊断：原始错误更重要，不能把它替换成写入错误。
   * 成功 Run 的终态写不进去则必须抛错 —— 磁盘上的历史会停在「Run 未结束」，
   * 恢复时会被当成崩溃并可能把工具标成 unknown，不能让调用方以为这次成功已被持久化。
   */
  private async recordRunFinished(
    runId: string,
    status: SessionRunStatus,
    error?: string,
  ): Promise<void> {
    const recorder = this.sessionRecorder;
    if (recorder === undefined) return;
    try {
      await recorder.finishRun({
        runId,
        status,
        usage: {
          promptTokens: this.currentRun.usage.promptTokens,
          completionTokens: this.currentRun.usage.completionTokens,
          totalTokens: this.currentRun.usage.totalTokens,
          unknown: this.currentRun.usage.unknown,
          reported: this.currentRun.usage.reported,
        },
        ...(error === undefined ? {} : { error }),
      });
    } catch (cause) {
      if (status === "completed") {
        throw new Error(
          `run finished but the session log could not be written: ${describeError(cause)}`,
        );
      }
      // 失败/取消已经有更重要的原始错误；终态写入失败只记诊断。
      this.observerFailures++;
    }
  }

  /**
   * 取消**当前 Run**，不退出 Session。
   *
   * 为什么必须和 Session 信号分开：Session 信号一旦 abort 就永远为真，
   * 同一个 Agent 再也不可能跑下一轮；而用户「停掉这一次任务」之后通常还想继续用这个会话。
   * 取消只停止准入、通知已启动的调用、等它们结算；Run 结束后子信号连同监听器一起丢掉。
   *
   * 返回 false 表示当前没有可取消的 Run（已经结束或本来就没在跑）。
   */
  cancelRun(reason: unknown = "run cancelled by host"): boolean {
    if (this.cancelCurrentRun === undefined) return false;
    this.cancelCurrentRun(reason);
    return true;
  }

  /**
   * 取消正在进行的手动压缩。
   *
   * 和 `cancelRun()` 分开：压缩是空闲维护操作，取消它不该顺带取消任何业务 Run。
   * 取消后回到可用会话；已经确认写入的边界不会被回滚成旧视图。
   */
  cancelCompaction(reason: unknown = "compaction cancelled by host"): boolean {
    if (this.cancelCurrentCompaction === undefined) return false;
    this.cancelCurrentCompaction(reason);
    return true;
  }

  /**
   * 手动压缩：和 Auto/Reactive 共用同一套摘要、验证与边界提交，只是触发与范围不同。
   *
   * 生命周期规则：
   *   - 和业务 Run 共用一个执行互斥：Run 期间拒绝，压缩期间拒绝 Run；
   *   - 使用**独立**的取消信号：`cancelCompaction()` 只停这一次压缩，不影响下一次 Run；
   *   - 不受上一轮已结束 Run 的预算耗尽阻塞，但同样有界（一次逻辑压缩最多 4 次辅助请求）；
   *   - 不伪造业务 Run：不写 run-started、不增加 `runs`/`requests`/`toolCalls`，
   *     也不触发记忆选择/抽取；只有 `manualCompactions` 与 `summaryRequests` 单独累加。
   *
   * 取消不是失败：返回 `cancelled` 且不提交；摘要失败/写入故障返回 `not_compacted`/`failed`。
   */
  async compact(input: { instructions?: string; scope?: CompactScope } = {}): Promise<CompactOutcome> {
    if (this.running) {
      throw new Error("agent.run() is running: /compact is available only between tasks");
    }
    if (this.compacting) {
      throw new Error("agent.compact() is already running: await the current compaction");
    }
    // 会话写进未知状态时不能再压：压缩会往同一份不可信的历史里追加边界。
    this.assertSessionUsable();
    // 进程树清理未确认只禁用工具，压缩不执行工具；但它仍会改写会话历史，允许继续没有意义——
    // 这个 Agent 已经不该再被使用，明确拒绝比默默压缩更诚实。
    this.compacting = true;
    const compaction = createChildSignal(this.signal);
    this.compactionSignal = compaction.signal;
    this.cancelCurrentCompaction = compaction.abort;
    try {
      const outcome = await this.context.compact({
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        // 两次任务之间的压缩没有「上一次 Step」可借用工具表：按 Agent 当前真实工具表测量，
        // 否则 pre/post 会漏掉工具定义，报告的节省量偏大。
        tools: this.tools.definitions,
      });
      // 摘要请求的 usage 已经由 `chatAndRecord()` 记进会话总账（业务 Run 计数不变）；
      // 这里只再确认一次结果，绝不重复累加。
      if (outcome.status === "compacted") this.manualCompactions++;
      return outcome;
    } finally {
      compaction.dispose();
      this.cancelCurrentCompaction = undefined;
      this.compactionSignal = undefined;
      this.compacting = false;
    }
  }

  /** 业务和辅助请求共用记账出口，失败响应携带的 usage 也只登记一次。 */
  private async chatAndRecord(
    messages: readonly Message[], tools: readonly ToolDefinition[], options: ChatOptions,
  ): Promise<ChatResponse> {
    let response: ChatResponse;
    // 把当前层（Run）的信号交给模型层：只取消这一轮时，进行中的 HTTP 请求也要断。
    const requestSignal = this.activeSignal();
    try {
      response = await this.llm.chat(messages, tools, { ...options, signal: requestSignal });
    } catch (error) {
      // 失败请求可能根本没产生费用（连接失败、请求被拒），也可能已经计费。无法判断时
      // 不拿估算冒充已花费：只记 unknown，保留「真实总量可能更高」的提示。
      this.recordUsage(error instanceof ChatResponseError ? error.usage : undefined);
      throw error;
    }
    // 成功响应一定产生过费用：有 usage 就用报告值，没有才按序列化体积估算。
    // 估算与报告值分开记，避免把估算混进端点账单；没有缺失时不重复序列化整份请求。
    const estimatedTokens = response.usage === undefined
      ? estimatePromptTokens(requestBytes(messages, tools)) +
        estimatePromptTokens(utf8Bytes(JSON.stringify(response.message)))
      : 0;
    this.recordUsage(response.usage, estimatedTokens);
    return response;
  }

  /** 发起一个 Step，处理请求准入、计费与恢复，返回已确认的模型消息。 */
  private async requestStep(step: number): Promise<Message> {
    const tools = this.toolsForStep(step);
    this.stopIfCancelled();
    this.stopIfBudgetExhausted();
    // 请求准入：先测量，再裁剪，必要时总结，验证后才替换。不花模型钱的步骤先做。
    let sentChars = await this.context.prepareRequest(tools);
    // 冻结请求快照：同一个 Step 的普通网络重试复用它，不重新求值附件或历史。
    let snapshot = this.context.freezeRequest(tools);
    let response: ChatResponse;
    // 上下文超限恢复只给一次机会：同一个 Step 内不许反复压、反复试。
    let overflowRetryAt: number | undefined;
    let networkRetries = 0;
    // 下面的 for 循环是一次**逻辑请求**：普通网络重试、退避、取消都在它里面。
    // 生命周期（prepared → attempted → consumed/dropped）按逻辑请求结算，不按每次 HTTP 尝试，
    // 否则第一次 503 就会把「重试后其实成功消费了」的记忆额度错误地退回去。
    try {
      // 重试不构成新的 Agent Step，也不会重放工具；每个真实请求都各自计数、记账。
      // 仅 fetch 阶段的网络错误或 HTTP 408/429/5xx 可重试；流式增量错误禁止重放。
      for (let attempt = 0; ; attempt++) {
        this.stopIfCancelled();
        this.stopIfBudgetExhausted();
        if (attempt === 0) {
          this.notifyObserver(this.onRequestStart, step);
          this.stopIfCancelled();
        }
        // 进入真实的下一次 HTTP 调用才记为 retry；等待期间取消不能预支计数。
        if (attempt > 0) this.currentRun.retries++;
        if (attempt === overflowRetryAt) this.currentRun.overflowRetries++;
        this.currentRun.requests++;
        this.sessionRequests++;
        // 真实 HTTP 即将发出：附件进入 attempted。被拒/取消不会推进到 consumed。
        this.context.markAttempted();
        try {
          response = await this.chatAndRecord(snapshot, tools, {
            onDelta: this.onDelta === undefined ? undefined : (text) => this.notifyObserver(this.onDelta, text),
          });
          break;
        } catch (error) {
          // 这里**不**结算生命周期：普通网络重试发的是同一份冻结快照，这一次失败不代表
          // 内容没被消费 —— 重试成功时它照样会被消费。终态由外层 catch 与成功路径各报一次。
          this.stopIfCancelled();
          // 只有上游明确说「输入装不下窗口」才走压缩恢复；普通 400、网络故障、
          // 输出被截断都不能靠压缩救，混进来只会白花一次请求。
          if (overflowRetryAt === undefined && isContextOverflowError(error)) {
            // 溢出恢复要**重新组装**请求：旧请求生命周期到此结束（它的内容确实没被消费），
            // 减量后的新请求是另一次逻辑请求，重新走 prepared → attempted。
            this.context.finishRequestFailed();
            // 超限恢复后的重发只把同一批已确认消息重新组装：工具表保持冻结不变，
            // 不为恢复引入新工具；最后一步的空工具表同样原样保留。
            sentChars = await this.context.recoverFromOverflow(tools, sentChars, error);
            // 溢出恢复是唯一允许重组快照的场景：减量后的请求重新冻结。
            snapshot = this.context.freezeRequest(tools);
            // 新请求生命周期：重置 attempted/settled，让下一次 markAttempted 重新上报。
            this.context.beginRequestLifecycle();
            overflowRetryAt = attempt + 1;
            continue;
          }
          if (networkRetries >= this.maxModelRetries || !isRetryableModelError(error)) throw error;
          networkRetries++;
          this.notifyObserver(this.onRetry, error, networkRetries, this.maxModelRetries);
          // Ctrl-C 必须能中断退避，不再发新的模型请求。
          // 退避期间取消时 sleep 抛的是裸 AbortError（"The operation was aborted"），
          // signal 上的原因会丢；先过取消出口，CLI 才说得出是被什么停掉的。
          try {
            await sleep(Math.min(100 * 2 ** (networkRetries - 1), 800), undefined, { signal: this.activeSignal() });
          } catch (error) {
            this.stopIfCancelled();
            throw error;
          }
        }
      }
    } catch (error) {
      // 重试耗尽、不可重试的失败、或重试退避期间取消：这才是这次逻辑请求的终态。
      this.context.finishRequestFailed();
      throw error;
    }

    this.context.consumed(sentChars, response.usage?.prompt_tokens);
    this.stopIfCancelled();
    return response.message;
  }
  /** 接受一整批调用或为整批补齐跳过原因，按顺序提交已执行的结果。 */
  private async executeToolBatch(message: Message, calls: readonly ToolCall[], step: number): Promise<void> {
    const assistantUuid = this.currentAssistantUuid;
    const skipRef = assistantUuid === undefined ? undefined : { assistantUuid, step };
    // 进程树清理未确认是 Session 级安全故障：后续请求不再暴露工具，
    // 即使模型仍返回工具调用，也只补 not-run 结果，绝不再启动副作用。
    if (this.processCleanupUnverified) {
      this.skipCalls(calls, "process tree cleanup unverified; tool execution remains disabled for this Agent session", skipRef);
      return;
    }

    // 这一轮可能刚好把预算用光：后面的工具没有下一次请求去验证，不能执行。
    this.stopIfBudgetExhausted(calls, skipRef);

    // 最后一次请求只留给最终答复：要工具也不再执行 —— 没有下一次请求能验证它的结果。
    //    未执行的调用仍补一条 not run 结果，保证 assistant / tool 配对完整。
    if (step === this.maxSteps) {
      this.skipCalls(calls, "no model request left to verify the result", skipRef);
      throw new Error(
        `step limit ${this.maxSteps} reached after executing ${this.currentRun.toolCalls} tool call(s); ` +
          `the final model response asked for ${calls.length} more, which were not run`,
      );
    }

    // 整批先算预算：执行到一半才发现超限，会留下一批「跑了但没回报」的调用。
    if (this.currentRun.toolCalls + calls.length > this.maxToolCalls) {
      this.skipCalls(calls, `tool call budget ${this.maxToolCalls} would be exceeded`, skipRef);
      throw new Error(
        `tool call budget ${this.maxToolCalls} exceeded: ${this.currentRun.toolCalls} already executed in this Run, ` +
          `this batch asks for ${calls.length}; none of them were run`,
      );
    }

    // 预算和最后一步的失败原因优先；稳定结果重复才算无进展。
    // 整批都是「有效等待」（真的等过、没有新输出、任务仍在运行）时，重复调用是等待中的有效动作，
    // 让它继续到状态变化或 maxSteps 兜底，避免第四次读取恰好早于任务完成。
    // 判定用的是工具给出的结构化状态，不是结果文本 —— 文本里出现同样的字样不能换来豁免。
    const batchSignature = toolBatchSignature(calls);
    if (this.currentRun.shouldStopToolBatch(batchSignature)) {
      this.skipCalls(calls, "repeated identical tool batch made no progress", skipRef);
      throw new Error(
        `agent loop stopped after ${MAX_IDENTICAL_TOOL_BATCHES} identical tool batches; ` +
          "the model made no progress",
      );
    }

    // 批次已通过 Agent 的全部准入闸门。执行器负责启动顺序、并发、屏障和收敛，
    // Agent 仍独占历史、预算和统计。执行器按原始顺序回调，所以这里可以边收边写 Transcript。
    //
    // 会话记录分两处：
    //   - `beforeExecute`：进入 Registry 前的异步前置关口（tool-started 必须先落盘）；
    //   - `onSettled`：真实结果**一产生**就持久化，不等待原序收敛。
    // 模型侧 `onResult` 只负责按原始顺序回灌 Transcript。
    //
    // Microcompact 需要每个结果的稳定记录 UUID。`onResult` 可能先于 `onSettled` 完成
    // （后者是异步落盘），所以这里用可变引用：回调先交出去，UUID 在写入确认后补上。
    // 下一次 prepareRequest 之前，ToolExecutor 会 await 所有 onSettled，届时一定已经填好。
    const resultIdentities = calls.map(() => ({} as { uuid?: string }));
    const batch = await this.toolExecutor.executeBatch(calls, {
        beforeCall: (call) => {
          // 只对真的要启动的调用通知「开始」：被跳过的不算开始过。
          if (this.onToolCall !== undefined) {
            this.notifyObserver(this.onToolCall, structuredClone(call), message.content);
          }
        },
        ...(this.sessionRecorder === undefined || assistantUuid === undefined
          ? {}
          : {
            beforeExecute: async (call, index) => {
              await this.sessionRecorder?.recordToolStarted({
                runId: this.runIdValue ?? "",
                step,
                assistantUuid,
                callIndex: index,
                call,
              });
            },
          }),
        onSettled: (call, outcome, info) => {
          // 真实结果一产生就持久化，不等它排到原序队头：后序工具先完成，也应该先落盘。
          if (this.sessionRecorder === undefined || assistantUuid === undefined) return;
          return this.sessionRecorder.recordToolResult({
            runId: this.runIdValue ?? "",
            step,
            assistantUuid,
            callIndex: info.callIndex,
            call,
            message: createToolResult(call, outcome.content),
            outcome: {
              executed: info.executed,
              isError: outcome.isError,
              cleanupUnverified: info.cleanupUnverified,
              persistenceFailed: info.persistenceFailed,
              ...(outcome.isWaiting === undefined ? {} : { isWaiting: outcome.isWaiting }),
              ...(!outcome.isError && info.executed && outcome.readEvidence !== undefined
                ? { readEvidence: outcome.readEvidence } : {}),
            },
          }).then((recorded) => {
            // 记录器的返回值是外部实现：旧实现/测试替身可能不返回 UUID。
            // 没有 UUID 时结果仍可用，只是不能写进可跨进程重放的 Microcompact 记录。
            if (recorded?.uuid !== undefined) resultIdentities[info.callIndex].uuid = recorded.uuid;
          });
        },
        onResult: (call, outcome, info) => {
          if (info.cleanupUnverified) this.processCleanupUnverified = true;
          // 只有真正进入过 Registry 的调用才计数；补的 not run 不占工具额度。
          if (info.executed) {
            this.currentRun.toolCalls++;
            this.sessionToolCalls++;
          }
          // 模型侧只负责按原序回灌；结果持久化已在 onSettled 里完成。
          // 结构化元数据（工具名 / 失败标记 / 记录 UUID）留给 Microcompact 选候选，
          // 以后绝不能靠结果正文猜工具类型或副作用。
          this.context.appendToolResult(createToolResult(call, outcome.content), {
            toolName: call.function.name,
            isError: outcome.isError,
            executed: info.executed,
            waiting: outcome.isWaiting === true,
            cleanupUnverified: info.cleanupUnverified,
            identity: resultIdentities[info.callIndex],
          });
          if (info.executed && this.onToolResult !== undefined) {
            if (outcome.readEvidence === undefined) {
              this.notifyObserver(this.onToolResult, structuredClone(call), outcome.content, outcome.isError);
            } else {
              this.notifyObserver(this.onToolResult, structuredClone(call), outcome.content, outcome.isError,
                structuredClone(outcome.readEvidence));
            }
          }
        },
        onProgress: this.onToolProgress === undefined
          ? undefined
          : (call, progress, info) => {
            const callback = this.onToolProgress;
            if (callback !== undefined) {
              this.notifyObserver(callback, structuredClone(call), progress, { invocationId: info.invocationId });
            }
          },
      }, { signal: this.activeSignal() });

    // 批次不完整：不参与无进展判定，也不假装它跑完了。
    if (batch.status === "cleanup-unverified") return;
    if (batch.status === "cancelled") throw cancellationError(this.activeSignal());
    const batchResults = batch.results;
    // 只有整批都是有效等待才豁免：任何一个工具是普通结果（包括 wait: 0 的立即读取、
    // 拿到新输出、任务已结束），这一批就按普通结果参与无进展判定。
    const allWaiting = batchResults.length > 0 &&
      batchResults.every(result => !result.isError && result.isWaiting === true);
    this.currentRun.recordToolBatch(batchSignature, batchResults, allWaiting);
  }

  private async runLoop(task: string): Promise<Message> {
    // 取消发生在任务开始之前：用户已经按了 Ctrl-C，就不该再花一次模型请求。
    this.stopIfCancelled();

    // 用户消息先入栈；之后每次请求模型，都带着当前保留的上下文（旧内容可能已按预算压缩）。
    this.context.append({ role: "user", content: task });

    for (let step = 1; step <= this.maxSteps; step++) {
      this.currentStep = step;
      const message = await this.requestStep(step);
      this.stopIfCancelled();
      this.context.append(message);
      // assistant 必须先落盘，再执行它要的工具：工具记录用 assistantUuid + callIndex 关联。
      // 写入失败就停手 —— 没有这条记录，工具启动后的历史无法解释。
      if (this.sessionRecorder !== undefined) {
        const recorded = await this.sessionRecorder.recordAssistant({
          runId: this.runIdValue ?? "",
          step,
          message,
        });
        this.currentAssistantUuid = recorded.uuid;
      }
      // 压缩会改 transcript 的下标，所以本轮回复另存一份：界面靠它认「这一轮到底回了什么」。
      this.currentRun.replies.push(structuredClone(message));

      const calls = message.tool_calls ?? [];
      if (calls.length === 0) {
        // 没有工具调用 = 模型认为可以交卷了，本轮结束。
        //    但「交卷」得真有东西：空回复不是成功，是模型没说话 ——
        //    内容被过滤、生成被截断、服务端半截响应，都会走到这一条。
        if ((message.content ?? "").trim() === "") {
          throw new Error("model returned an empty final answer");
        }
        return structuredClone(message);
      }

      await this.executeToolBatch(message, calls, step);
      // 一批已完整结算且模型还要继续，才算一次快速回填轮次；网络重试与辅助摘要不计。
      this.context.recordBusinessTurn();
      // 一批执行完，当前 assistant 的工具记录已经结算；下一条 assistant 会重新设置它。
      this.currentAssistantUuid = undefined;
    }

    // 进程清理未确认且模型一直索要工具时，每一步都只补跳过结果，耗尽步数后在这里收尾。
    // 中文对照：已达到步数上限 {n} 步，已执行 {m} 次工具调用。
    throw new Error(
      `step limit ${this.maxSteps} reached after executing ${this.currentRun.toolCalls} tool call(s)`,
    );
  }
}
