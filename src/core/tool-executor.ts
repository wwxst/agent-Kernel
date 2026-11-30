/**
 * 文件目的：把「一批已经通过准入的工具调用」真正跑起来 —— 有界并发、独占屏障、取消、
 * 按原始顺序收敛结果。Agent 保留预算、消息写入、统计与停止原因的决定权；Registry 保留
 * 单次调用的校验、Hook 和执行；这个文件只负责「一起跑的时候怎么排队、怎么收尾」。
 *
 * 三条硬规矩：
 *   1. **顺序**：启动顺序按模型给的原始顺序；结果按原始顺序提交，乱序完成也要按序收敛。
 *      独占调用是屏障 —— 它之前的必须全部结算，它才能开始；它没结算，后面一个都不许启动。
 *   2. **取消**：取消后不再启动新调用；已经启动的等它结算；没启动的补一条明确的 not run。
 *      取消不等于已停止，清理未确认也不等于已清理。
 *   3. **诚实**：每个调用最多结算一次；`executed=false` 的结果是我们补的，不是工具跑出来的；
 *      进度、观察者、截断都不能改写真实结果。
 *
 * 文件职责：管理一个批次内的启动、并发、屏障、取消信号、结果提交顺序、进度限频与累计输出上限。
 * 不负责批次准入（预算、最后一步、重复批次都在 Agent）、不负责单次校验与 Hook（Registry）、
 * 不负责写 Transcript（Agent）。
 *
 * 内容目录：
 *   - `DEFAULT_MAX_TOOL_CONCURRENCY` / `MIN_PROGRESS_INTERVAL_MS` / `MAX_PROGRESS_MESSAGE_CHARS`：
 *     并发默认值与进度限频、裁剪常量。
 *   - `ToolBatchCallbacks` / `ToolResultInfo` / `ToolBatchOutcome`：一次批次的回调与结果形状。
 *   - `ToolExecutor.executeBatch()`：批次执行主体（滚动池 + 独占屏障 + 按序提交）。
 *   - 内部：`createCallSignal()` 造子信号并在结算时摘掉监听器；`applyBatchBudget()` 执行累计输出上限；
 *     `makeProgressReporter()` 做限频、裁剪和异常隔离。
 *
 * 模块关系：依赖 `protocol/types.ts`、`protocol/errors.ts` 与 `core/tool-registry.ts`。
 * 由 `core/agent.ts` 持有；Agent 把已准入的整批调用交给它，它只回调结果。
 */
import { describeError, ProcessCleanupError } from "../protocol/errors.ts";
import type { ToolCall, ToolExecutionResult, ToolProgress } from "../protocol/types.ts";
import { boundToolResult, MAX_BATCH_RESULT_CHARS } from "./tool-registry.ts";
import type { ToolRegistry } from "./tool-registry.ts";

/**
 * 一批里同时最多跑几个并发安全的调用。
 *
 * 初值取 4：比完全串行能吃到 I/O 重叠的好处，又不会一次把磁盘/进程全压满。
 * 真实吞吐要看评测（见实施报告里的 1/2/4/8 对比），不是拍脑袋定的「最优」。
 */
export const DEFAULT_MAX_TOOL_CONCURRENCY = 4;

/** 同一次调用两次进度之间至少隔这么久，避免高频刷屏。 */
export const MIN_PROGRESS_INTERVAL_MS = 100;

/** 单条进度消息的最大长度。进度是旁路线索，不该比结果还长。 */
export const MAX_PROGRESS_MESSAGE_CHARS = 200;

/** 单次调用最多上报多少条进度：上限本身就是对工具乱报的保护。 */
const MAX_PROGRESS_EVENTS_PER_CALL = 100;

/** 结果提交时告诉 Agent 这条结果的来历。 */
export interface ToolResultInfo {
  /** 在原始调用数组里的下标。 */
  index: number;
  /** 宿主内部调用身份；跨 Run / Step / 请求重试唯一。 */
  invocationId: string;
  /** false = 这条是我们补的「没跑」，不是工具真的执行过。计数和展示都要区分。 */
  executed: boolean;
  /** 这条结果来自「进程树清理未确认」的异常结算。 */
  cleanupUnverified: boolean;
}

export interface ToolBatchCallbacks {
  /** 一次调用真的要启动了。观察者用；它不能改变执行顺序。 */
  beforeCall(call: ToolCall, index: number): void;
  /** 一次调用结算。严格按原始顺序调用，每个下标最多一次。 */
  onResult(call: ToolCall, outcome: ToolExecutionResult, info: ToolResultInfo): void;
  /** 进度。已经限频、裁剪；观察者异常会被吞掉。 */
  onProgress?(call: ToolCall, progress: ToolProgress, info: ToolResultInfo): void;
}

/** 一个批次的终态。批次不完整时 Agent 不参与无进展判定。 */
export type ToolBatchStatus = "complete" | "cancelled" | "cleanup-unverified";

export interface ToolBatchOutcome {
  status: ToolBatchStatus;
  /** 已结算的结果，严格按原始调用顺序，与 `onResult` 的提交顺序一致。 */
  results: ToolExecutionResult[];
}

export interface ToolExecutorOptions {
  /** 覆盖默认并发上限；非法值在构造期就报错。 */
  maxConcurrency?: number;
}

export interface ToolBatchOptions {
  /** 取消信号（通常是 Run 级信号）。取消后不再启动新调用。 */
  signal?: AbortSignal;
  /** 本批次临时覆盖并发上限。 */
  maxConcurrency?: number;
}

/** 并发上限是运行时输入，不能只靠类型标注。 */
function normalizeConcurrency(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`invalid maxConcurrency: ${String(value)} (expected an integer >= 1)`);
  }
  return value;
}

/**
 * 造一个子信号，并返回「主动取消」与「摘掉监听器」两个动作。
 *
 * 为什么不用 `AbortSignal.any`：它没有「这个孩子用完了」的通知点，
 * 每批调用都会在父信号上留一个监听器。手动挂 `once` 并在结算时移除，
 * 取消链仍然是 Session → Run → 单次调用，但不会随批次数量泄漏监听器。
 *
 * `abort` 让上层可以只取消这一层（例如取消当前 Run 而不退出 Session）。
 */
export function createChildSignal(parent: AbortSignal | undefined): {
  signal: AbortSignal;
  abort: (reason?: unknown) => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  const abort = (reason?: unknown): void => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  if (parent === undefined) return { signal: controller.signal, abort, dispose: () => {} };
  if (parent.aborted) {
    abort(parent.reason);
    return { signal: controller.signal, abort, dispose: () => {} };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    abort,
    dispose: () => { parent.removeEventListener("abort", onAbort); },
  };
}

/**
 * 累计批次输出上限：前面的结果已经吃掉多少预算，后面的就只能用剩下的。
 *
 * 超出时仍然用同一套「截断 + 原文摘要」封顶，所以两段不同的超长结果不会变成同一段文本。
 */
function applyBatchBudget(outcome: ToolExecutionResult, usedChars: number): ToolExecutionResult {
  const remaining = MAX_BATCH_RESULT_CHARS - usedChars;
  if (outcome.content.length <= remaining) return outcome;
  return { ...outcome, content: boundToolResult(outcome.content, Math.max(0, remaining)) };
}

export class ToolExecutor {
  private readonly registry: ToolRegistry;

  private readonly maxConcurrency: number;

  /** 批次序号：用来生成宿主内部调用身份，跨 Run / Step / 请求重试都不重复。 */
  private batchSequence = 0;

  constructor(registry: ToolRegistry, options: ToolExecutorOptions = {}) {
    this.registry = registry;
    this.maxConcurrency = normalizeConcurrency(options.maxConcurrency, DEFAULT_MAX_TOOL_CONCURRENCY);
  }

  /**
   * 跑一整批已准入的调用。
   *
   * 调用方（Agent）已经做完所有「要不要跑」的判断：预算、最后一步、重复批次。
   * 这里只负责在一个批次内部怎么跑完、怎么结算；它不重算任何预算。
   */
  async executeBatch(
    calls: readonly ToolCall[],
    callbacks: ToolBatchCallbacks,
    options: ToolBatchOptions = {},
  ): Promise<ToolBatchOutcome> {
    const total = calls.length;
    const signal = options.signal;
    const concurrency = normalizeConcurrency(options.maxConcurrency, this.maxConcurrency);
    const batchId = ++this.batchSequence;
    const invocationIds = calls.map((_call, index) => `inv-${batchId}-${index}`);

    const settled: (ToolExecutionResult | undefined)[] = new Array<ToolExecutionResult | undefined>(total).fill(undefined);
    const executed: boolean[] = new Array<boolean>(total).fill(false);
    const cleanupFlags: boolean[] = new Array<boolean>(total).fill(false);
    const results: ToolExecutionResult[] = [];

    let committed = 0;
    let committedChars = 0;
    let halted: "cancelled" | undefined;
    let cleanupUnverifiedAt: number | undefined;
    let inFlight = 0;
    /** 下一个要启动的原始下标；它之前的都已经启动过。 */
    let cursor = 0;

    // 单一等待者模型：只有下面这个循环会等「有人结算了」，任务本身只发通知。
    // 这样就不需要通用的信号量/调度器 —— 一个计数器加一个唤醒回调足够。
    let pendingCompletions = 0;
    let completionWaiter: (() => void) | undefined;
    const notifySettled = (): void => {
      const waiter = completionWaiter;
      if (waiter !== undefined) {
        completionWaiter = undefined;
        waiter();
        return;
      }
      pendingCompletions++;
    };
    const waitForSettlement = async (): Promise<void> => {
      if (pendingCompletions > 0) {
        pendingCompletions--;
        return;
      }
      await new Promise<void>((resolve) => { completionWaiter = resolve; });
    };

    /** 按原始顺序提交已经连续就绪的结果：乱序完成可以，乱序提交不行。 */
    const commitReady = (): void => {
      while (committed < total) {
        const outcome = settled[committed];
        if (outcome === undefined) return;
        const bounded = applyBatchBudget(outcome, committedChars);
        committedChars += bounded.content.length;
        results.push(bounded);
        const index = committed;
        callbacks.onResult(calls[index], bounded, {
          index,
          invocationId: invocationIds[index],
          executed: executed[index],
          cleanupUnverified: cleanupFlags[index],
        });
        if (cleanupFlags[index]) cleanupUnverifiedAt = index;
        committed++;
      }
    };

    const progressStates = calls.map(() => ({ lastAt: 0, count: 0, clone: undefined as ToolCall | undefined }));
    const progressReporter = callbacks.onProgress === undefined
      ? undefined
      : (call: ToolCall, index: number) => (raw: ToolProgress): void => {
        const state = progressStates[index];
        if (state.count >= MAX_PROGRESS_EVENTS_PER_CALL) return;
        const now = Date.now();
        if (state.count > 0 && now - state.lastAt < MIN_PROGRESS_INTERVAL_MS) return;
        const message = typeof raw?.message === "string" ? raw.message : "";
        if (message === "") return;
        state.count++;
        state.lastAt = now;
        state.clone ??= structuredClone(call);
        const info: ToolResultInfo = {
          index,
          invocationId: invocationIds[index],
          executed: true,
          cleanupUnverified: false,
        };
        try {
          callbacks.onProgress?.(state.clone, {
            message: message.length <= MAX_PROGRESS_MESSAGE_CHARS
              ? message
              : `${message.slice(0, MAX_PROGRESS_MESSAGE_CHARS - 1)}…`,
            ...(typeof raw.completed === "number" && Number.isFinite(raw.completed) ? { completed: raw.completed } : {}),
            ...(typeof raw.total === "number" && Number.isFinite(raw.total) ? { total: raw.total } : {}),
          }, info);
        } catch {
          // 观察者异常只影响这条进度，绝不影响工具执行或结果。
        }
      };

    const launch = (index: number): void => {
      const call = calls[index];
      executed[index] = true;
      inFlight++;
      try {
        callbacks.beforeCall(call, index);
      } catch {
        // 观察者失败不能把一次真实调用变成「没跑」；继续执行，只在展示上少了开始事件。
      }
      const { signal: callSignal, dispose } = createChildSignal(signal);
      const reportProgress = progressReporter === undefined ? undefined : progressReporter(call, index);
      void (async () => {
        let outcome: ToolExecutionResult;
        try {
          outcome = await this.registry.executeWithStatus(call, callSignal, {
            invocationId: invocationIds[index],
            ...(reportProgress === undefined ? {} : { reportProgress }),
          });
        } catch (error) {
          // 目前只有进程树清理未确认会走到这里；其余异常一律折成普通失败，不让一个调用炸掉整批。
          if (error instanceof ProcessCleanupError) {
            cleanupFlags[index] = true;
            outcome = { content: `ERROR: ${error.message}`, isError: true };
          } else {
            outcome = { content: `ERROR: ${describeError(error)}`, isError: true };
          }
        } finally {
          dispose();
        }
        settled[index] = outcome;
        inFlight--;
        commitReady();
        notifySettled();
      })();
    };

    while (cursor < total) {
      if (cleanupUnverifiedAt !== undefined) break;
      if (signal?.aborted === true) {
        halted = "cancelled";
        break;
      }
      const exclusive = !this.registry.isConcurrencySafe(calls[cursor].function.name);
      if (exclusive) {
        // 独占屏障：先把已经在跑的都等完，再让它一个人跑。
        if (inFlight > 0) {
          await waitForSettlement();
          continue;
        }
      } else if (inFlight >= concurrency) {
        await waitForSettlement();
        continue;
      }
      const index = cursor++;
      launch(index);
      if (exclusive) {
        // 它没结算之前，后面一个都不许启动。
        while (inFlight > 0) await waitForSettlement();
      }
    }

    // 收尾：等在跑的结算，再把没启动的补齐「明确没跑」。两步都必须做完，否则配对会断。
    while (inFlight > 0) await waitForSettlement();
    const notRunReason = cleanupUnverifiedAt !== undefined
      ? "process tree cleanup unverified; tool execution remains disabled for this Agent session"
      : "task cancelled";
    for (let index = committed; index < total; index++) {
      settled[index] ??= { content: `ERROR: not run: ${notRunReason}`, isError: true };
    }
    commitReady();

    const status: ToolBatchStatus = cleanupUnverifiedAt !== undefined
      ? "cleanup-unverified"
      : halted === "cancelled" ? "cancelled" : "complete";
    return { status, results };
  }
}
