/**
 * 文件目的：把「一批已经通过准入的工具调用」真正跑起来 —— 有界并发、独占屏障、取消、
 * 按原始顺序收敛结果。Agent 保留预算、消息写入、统计与停止原因的决定权；Registry 保留
 * 单次调用的校验、Hook 和执行；这个文件只负责「一起跑的时候怎么排队、怎么收尾」。
 *
 * 三条硬规矩：
 *   1. **顺序**：启动顺序按模型给的原始顺序；结果按原始顺序提交，乱序完成也要按序收敛。
 *      独占调用是屏障 —— 它之前的必须全部结算，它才能开始；它没结算，后面一个都不许启动。
 *   2. **取消**：取消后不再启动新调用；已经启动的等它结算；没启动的补一条明确的 not run。
 *      取消不等于已停止，清理未确认也不等于已清理。只有取消发生时批次还有「没启动 / 没结算」的调用，
 *      批次才标 `cancelled`；全部结算之后才取消仍是 `complete`，`cleanup-unverified` 优先于两者。
 *   3. **诚实**：每个调用最多结算一次；`executed=false` 的结果是我们补的，不是工具跑出来的；
 *      进度、观察者、截断都不能改写真实结果；宿主回调抛错要暴露出来，不能把批次挂死。
 *      二次封顶只认 Registry 的结构化截断标记（`dedupeKey`），不扫描正文里长得像说明的字串。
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
 *   - 内部：`createChildSignal()` 造子信号并在结算时摘掉监听器；`applyProgressBudget()`、
 *     `reserveOutputBudget()` 与 `makeProgressReporter()` 做输出与进度的有界化。
 *
 * 模块关系：依赖 `protocol/types.ts`、`protocol/errors.ts`、`protocol/text-boundaries.ts`
 * 与 `core/tool-registry.ts`。由 `core/agent.ts` 持有；Agent 把已准入的整批调用交给它，它只回调结果。
 */
import { describeError, ProcessCleanupError } from "../protocol/errors.ts";
import { takeUtf16Prefix } from "../protocol/text-boundaries.ts";
import type { ToolCall, ToolExecutionResult, ToolProgress } from "../protocol/types.ts";
import { MAX_BATCH_RESULT_CHARS } from "./tool-registry.ts";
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

/**
 * 截断说明本身要占的预算余量。
 *
 * 说明里带着「丢了 N 个字符 / 存在哪里 / 原文摘要」，所以截断后的结果会比预算多出这么多。
 * 批次累计上限因此是**软上限**：总长最多多出「被截断条数 × 这个余量」。
 */
const TRUNCATION_NOTE_ALLOWANCE = 200;

/** Registry 截断说明的起始标记：批次封顶时要认出它，别把「完整原文在哪」这段说明剪掉。 */
const TRUNCATION_MARKER = "\n\n[... tool result truncated: ";

/**
 * 宿主内部调用身份的自增源。
 *
 * 放在模块级而不是执行器实例里：父 Agent 和子 Agent 各有自己的执行器，
 * 实例级计数会撞号，而「跨 Run / Step / 请求重试唯一」正是这个身份存在的理由。
 */
let invocationSequence = 0;

/** 进度事件自带的身份信息：界面需要稳定键时用它，而不是会重复的线上 call id。 */
export interface ToolProgressInfo {
  /** 宿主内部调用身份；跨 Run / Step / 请求重试、跨父子 Agent 唯一。 */
  invocationId: string;
}

/** 结果提交时告诉 Agent 这条结果的来历。 */
export interface ToolResultInfo extends ToolProgressInfo {
  /** 这条结果在原始调用数组里的下标；恢复和持久化都用它，不靠对象引用反查。 */
  callIndex: number;
  /** false = 这条是我们补的「没跑」，不是工具真的执行过。计数和展示都要区分。 */
  executed: boolean;
  /** 这条结果来自「进程树清理未确认」的异常结算。 */
  cleanupUnverified: boolean;
  /** 这条结果是因为会话日志写不进去而没启动的（持久化故障，不是工具失败）。 */
  persistenceFailed: boolean;
}

export interface ToolBatchCallbacks {
  /** 一次调用真的要启动了。观察者用；它不能改变执行顺序。 */
  beforeCall(call: ToolCall, index: number): void;
  /**
   * 进入 Registry 之前的**异步前置关口**；reject 时这次调用不执行。
   *
   * 与 `beforeCall` 的区别：那是同步展示观察者，异常只计数；这里失败会让批次停止启动新调用，
   * 并把错误抛给宿主。会话持久化用它确认 tool-started 已经落盘 —— 没有这条记录，
   * 工具一旦产生副作用，事后无法解释「它到底跑没跑」。
   */
  beforeExecute?(call: ToolCall, index: number): Promise<void>;
  /**
   * 一次调用**实际结算**（物理完成）时立即回调，不等待原序收敛。
   *
   * 持久化必须挂在这里：结果一产生就写，不能等排到提交队头 —— 后序工具先完成时，
   * 它的结果也应该先落盘。返回值可以是 Promise；执行器会把它记进批次，
   * **在批次结束前 await 全部写入完成**，reject 会真实传播给宿主。
   * 写入失败同时关闭新调用准入，已启动的照常收敛。
   */
  onSettled?(call: ToolCall, outcome: ToolExecutionResult, info: ToolResultInfo): Promise<void> | void;
  /** 一次调用按原始顺序提交给模型。严格按原始顺序调用，每个下标最多一次。 */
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

/** 进度正文裁剪：沿用统一的代理对安全截断，别把一个 emoji 劈成两半。 */
function applyProgressBudget(message: string): string {
  if (message.length <= MAX_PROGRESS_MESSAGE_CHARS) return message;
  return `${takeUtf16Prefix(message, MAX_PROGRESS_MESSAGE_CHARS - 1)}…`;
}

export class ToolExecutor {
  private readonly registry: ToolRegistry;

  private readonly maxConcurrency: number;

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
    const concurrency = this.maxConcurrency;
    const invocationIds = calls.map(() => `inv-${++invocationSequence}`);

    const settled: (ToolExecutionResult | undefined)[] = new Array<ToolExecutionResult | undefined>(total).fill(undefined);
    const executed: boolean[] = new Array<boolean>(total).fill(false);
    const cleanupFlags: boolean[] = new Array<boolean>(total).fill(false);
    /** 这条结果是被持久化前置关口拦下、没有启动的调用。 */
    const persistenceFlags: boolean[] = new Array<boolean>(total).fill(false);
    const results: ToolExecutionResult[] = [];

    let committed = 0;
    /** 已经为结算结果预留出去的输出预算（含截断说明的余量）。 */
    let reservedChars = 0;
    /** 批次里出现过清理未确认：立即停止启动新调用，并在收尾时标成 cleanup-unverified。 */
    let cleanupSeen = false;
    /** 宿主 `onResult` 抛出的第一个错误：批次仍然收敛，最后再把它抛给宿主。 */
    let callbackError: unknown;
    /**
     * 异步前置关口（`beforeExecute`）抛出的第一个错误。
     *
     * 它是宿主侧的持久化故障，不是工具失败：立刻停止启动新调用，已启动的照常收敛，
     * 最后把它抛给宿主。被拦下的调用按「没跑」结算，不能伪装成工具自己报错。
     */
    let persistenceError: unknown;
    /** 批次封顶失败（例如宿主注入的存档器炸了）：结果原样保留，收敛后再把错误抛给宿主。 */
    let settlementError: unknown;
    /**
     * 所有已发起的 `onSettled` 持久化 Promise。
     *
     * 批次结束前必须等它们全部落定：否则宿主可能已经发出下一次模型请求，
     * 而上一批的结果还没写进会话日志。失败通过 `persistenceError` 传播。
     */
    const pendingSettled: Promise<void>[] = [];
    let inFlight = 0;
    /** 下一个要启动的原始下标；它之前的都已经启动过。 */
    let cursor = 0;
    /**
     * 取消是否发生在这个批次还有活（未启动或未结算）的时候。
     *
     * 只看 `signal.aborted` 不够：取消可能发生在「全部启动后、全部结算前」，
     * 那时主循环已经退出，状态会被误判成 complete；也可能发生在全部结算之后，
     * 那种取消不该把一批已经完整的结果反过来标成 cancelled。
     */
    /** 启动循环里看到取消：批次被截断。全部启动后的取消由 `cancelledWhileActive` 兜住。 */
    let halted: "cancelled" | undefined;
    let cancelledWhileActive = false;
    const onAbort = (): void => {
      if (cursor < total || inFlight > 0) cancelledWhileActive = true;
    };
    if (signal !== undefined) {
      if (signal.aborted) cancelledWhileActive = true;
      else signal.addEventListener("abort", onAbort, { once: true });
    }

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
        results.push(outcome);
        const index = committed;
        try {
          callbacks.onResult(calls[index], outcome, resultInfo(index));
        } catch (error) {
          // 宿主回调抛错不能让批次挂死（那不是工具失败，是宿主 bug）：
          // 记下第一个错误，继续收敛，最后统一抛出去。
          callbackError ??= error;
        }
        committed++;
      }
    };

    /** 一次结算的宿主侧事实；按序提交与立即持久化共用同一份。 */
    const resultInfo = (index: number): ToolResultInfo => ({
      invocationId: invocationIds[index],
      callIndex: index,
      executed: executed[index],
      cleanupUnverified: cleanupFlags[index],
      persistenceFailed: persistenceFlags[index],
    });

    /**
     * 实际结算时的持久化旁路。
     *
     * 它不改变提交顺序，也不阻塞收敛；失败只记下第一个错误并关闭新调用准入。
     * 持久化是宿主侧故障，不能伪装成工具失败，也不能让已启动的调用被丢弃。
     */
    const persistSettled = (index: number, outcome: ToolExecutionResult): void => {
      const callback = callbacks.onSettled;
      if (callback === undefined) return;
      let returned: Promise<void> | void;
      try {
        returned = callback(calls[index], outcome, resultInfo(index));
      } catch (error) {
        persistenceError ??= error;
        return;
      }
      if (returned === undefined || typeof returned.then !== "function") return;
      // 把 Promise 记进批次，失败时记下第一个错误；批次结束前统一 await。
      pendingSettled.push(
        returned.then(undefined, (error: unknown) => {
          persistenceError ??= error;
        }),
      );
    };

    /** 结算一次调用：记录清理状态、按序提交，并唤醒主循环。 */
    const settle = (index: number, outcome: ToolExecutionResult, cleanupUnverified = false): void => {
      if (cleanupUnverified) {
        cleanupFlags[index] = true;
        cleanupSeen = true;
      }
      settled[index] = outcome;
      try {
        persistSettled(index, outcome);
        commitReady();
      } finally {
        notifySettled();
      }
    };
    /**
     * 按批次剩余预算给一个结果封顶。
     *
     * 关键细节：Registry 可能已经给这条结果封过顶，并在末尾写了「完整原文存到哪」的说明。
     * 这里**不能**再截一次并重新存档 —— 那会把说明本身剪掉，让模型只看到一份指向
     * 「已经截断过的副本」的假路径，真正的原文反而没人指向。所以：
     *   - 认出已有的截断说明时，保留它，只压正文；
     *   - 预算连说明都装不下时，说明比正文更值钱（它是唯一的找回入口），保留说明并写明原因；
     *   - 只有上游没截断过的结果，才在这里做一次封顶 + 存档。
     *
     * 预算在**结算时**同步预留，再做异步存档：这样并发结算不会几个结果同时吃掉同一份预算。
     * 因为截断说明会额外占一点空间，累计上限是软上限（多出被截断条数 × 余量），
     * 这一点写进文档，不假装是精确字节闸门。
     */
    const boundToBatchBudget = async (index: number, outcome: ToolExecutionResult): Promise<ToolExecutionResult> => {
      const budget = Math.max(0, MAX_BATCH_RESULT_CHARS - reservedChars);
      if (outcome.content.length <= budget) {
        reservedChars += outcome.content.length;
        return outcome;
      }
      const markerAt = outcome.content.lastIndexOf(TRUNCATION_MARKER);
      // 只有 Registry 真的截断过（它同时给出 dedupeKey）才认这段说明。
      // 工具原文里也可能出现同样的字串（例如它 read 了一个日志文件）：只按文本找标记，
      // 会把真实输出误判成「已经截断过」，于是既不存档、又剪掉正文 —— 原始数据就真的丢了。
      if (outcome.dedupeKey !== undefined && markerAt !== -1) {
        // 上游已经截断并留了找回说明：只压正文，说明原样保留。
        const tail = outcome.content.slice(markerAt);
        if (budget <= tail.length) {
          reservedChars += budget + TRUNCATION_NOTE_ALLOWANCE;
          return {
            ...outcome,
            content: `[... batch output budget of ${MAX_BATCH_RESULT_CHARS} chars is used up; ` +
              `only the recovery note of this result is kept]${tail}`,
          };
        }
        const body = outcome.content.slice(0, markerAt);
        const kept = takeUtf16Prefix(body, budget - tail.length);
        reservedChars += budget;
        return { ...outcome, content: `${kept}${tail}` };
      }
      reservedChars += budget + TRUNCATION_NOTE_ALLOWANCE;
      const bounded = await this.registry.boundResult(outcome.content, budget, invocationIds[index]);
      return {
        ...outcome,
        content: bounded.content,
        ...(bounded.dedupeKey === undefined ? {} : { dedupeKey: bounded.dedupeKey }),
      };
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
        try {
          callbacks.onProgress?.(state.clone, {
            message: applyProgressBudget(message),
            ...(typeof raw.completed === "number" && Number.isFinite(raw.completed) ? { completed: raw.completed } : {}),
            ...(typeof raw.total === "number" && Number.isFinite(raw.total) ? { total: raw.total } : {}),
          }, {
            invocationId: invocationIds[index],
            callIndex: index,
            executed: true,
            cleanupUnverified: false,
            persistenceFailed: false,
          });
        } catch {
          // 观察者异常只影响这条进度，绝不影响工具执行或结果。
        }
      };

    /**
     * 启动一次调用。
     *
     * 顺序是刻意的：先同步通知展示观察者，再 await 异步前置关口（会话持久化确认 tool-started），
     * 最后才进入 Registry。前置关口失败时这次调用按「没跑」结算，并且不再启动后续调用 ——
     * 没有记录就产生副作用，是比「这次任务没做完」更严重的问题。
     */
    const launch = async (index: number): Promise<void> => {
      const call = calls[index];
      inFlight++;
      try {
        callbacks.beforeCall(call, index);
      } catch {
        // 观察者失败不能把一次真实调用变成「没跑」；继续执行，只在展示上少了开始事件。
      }
      if (callbacks.beforeExecute !== undefined) {
        try {
          await callbacks.beforeExecute(call, index);
        } catch (error) {
          persistenceError ??= error;
          inFlight--;
          // 被拦下的调用没有执行过；结算成 not run，让宿主看到「没跑」而不是工具失败。
          persistenceFlags[index] = true;
          settle(index, {
            content: "ERROR: not run: session log could not be written",
            isError: true,
          });
          return;
        }
        // 前置关口是异步的：等待期间可能已经有别的调用结算失败、清理未确认或取消。
        // 进入 Registry 之前必须重新检查，否则会在「已知不安全」的状态下启动副作用。
        if (persistenceError !== undefined || cleanupSeen || signal?.aborted === true) {
          inFlight--;
          if (signal?.aborted === true) cancelledWhileActive = true;
          settle(index, { content: "ERROR: not run: task cancelled", isError: true });
          return;
        }
      }
      const { signal: callSignal, dispose } = createChildSignal(signal);
      if (callSignal.aborted) {
        // 取消已经发生（例如 onToolCall 观察者刚把它取消）：不进 Registry，按「没跑」结算。
        // 这条结果不占工具额度，也不触发结果观察者 —— 和它真的没启动是同一件事。
        dispose();
        inFlight--;
        // 观察者在这里取消、或取消恰好落在启动窗口里：调用没进 Registry，批次被截断。
        cancelledWhileActive = true;
        settle(index, { content: "ERROR: not run: task cancelled", isError: true });
        return;
      }
      executed[index] = true;
      const reportProgress = progressReporter === undefined ? undefined : progressReporter(call, index);
      void (async () => {
        let outcome: ToolExecutionResult;
        let cleanupUnverified = false;
        try {
          outcome = await this.registry.executeWithStatus(call, callSignal, {
            invocationId: invocationIds[index],
            ...(reportProgress === undefined ? {} : { reportProgress }),
          });
        } catch (error) {
          // 目前只有进程树清理未确认会走到这里；其余异常一律折成普通失败，不让一个调用炸掉整批。
          cleanupUnverified = error instanceof ProcessCleanupError;
          if (cleanupUnverified) {
            // 在**任何 await 之前**就把「清理未确认」记下来：等会儿还要按批次预算封顶/存档，
            // 那个 await 期间主循环可能又启动后面的调用 —— 而安全故障必须立刻关闭准入。
            cleanupFlags[index] = true;
            cleanupSeen = true;
          }
          outcome = {
            content: `ERROR: ${cleanupUnverified ? (error as ProcessCleanupError).message : describeError(error)}`,
            isError: true,
          };
        } finally {
          dispose();
        }
        // 封顶本身也可能失败（存档器是宿主代码）。失败时保留真实结果先把批次收敛，
        // 否则 `inFlight` 不会减、主循环会永远等一个已经不会再来的结算。
        let bounded = outcome;
        try {
          bounded = await boundToBatchBudget(index, outcome);
        } catch (error) {
          settlementError ??= error;
        } finally {
          inFlight--;
          settle(index, bounded, cleanupUnverified);
        }
      })();
    };

    try {
      while (cursor < total) {
        // 清理未确认是 Session 级安全故障：一旦有结果这么说，立刻停止启动新调用，
        // 不能等它排到提交队头才知道（那之前可能又启动了好几个）。
        if (cleanupSeen) break;
        // 持久化故障：已经启动的照常收敛，但不再启动新的副作用。
        if (persistenceError !== undefined) break;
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
        await launch(index);
        if (exclusive) {
          // 它没结算之前，后面一个都不许启动。
          while (inFlight > 0) await waitForSettlement();
        }
      }

      // 收尾：等在跑的结算，再把没启动的补齐「明确没跑」。两步都必须做完，否则配对会断。
      while (inFlight > 0) await waitForSettlement();
      const notRunReason = cleanupSeen
        ? "process tree cleanup unverified; tool execution remains disabled for this Agent session"
        : persistenceError !== undefined
          ? "session log could not be written"
          : "task cancelled";
      for (let index = committed; index < total; index++) {
        if (settled[index] !== undefined) continue;
        // 补的 not run 也是真实结果，同样要持久化；只在真正补写时记一次。
        const outcome = { content: `ERROR: not run: ${notRunReason}`, isError: true };
        settled[index] = outcome;
        persistSettled(index, outcome);
      }
      commitReady();
      // 等所有已发起的持久化完成：结果没确认写入，批次就不算结束。
      await Promise.all(pendingSettled);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    // 持久化前置故障必须抛给宿主：工具已经被拦下，但这次 Run 不能假装成功。
    if (persistenceError !== undefined) throw persistenceError;
    // 宿主回调 / 封顶的错误必须暴露：吞掉它会让「结果没写进 Transcript」看起来像正常收尾。
    if (callbackError !== undefined) throw callbackError;
    if (settlementError !== undefined) throw settlementError;

    // 清理未确认优先于取消：它意味着后代进程可能还活着，比「这次被停下」更需要阻断。
    const status: ToolBatchStatus = cleanupSeen
      ? "cleanup-unverified"
      : halted === "cancelled" || cancelledWhileActive ? "cancelled" : "complete";
    return { status, results };
  }
}
