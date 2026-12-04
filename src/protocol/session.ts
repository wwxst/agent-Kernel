/**
 * 文件目的：给 Core 留一条「把真实 Run 记录交给宿主持久化」的窄缝，同时不让 Core 认识任何会话实现。
 *
 * 为什么放在 protocol：`core` 不能 import `session`，`session` 也不该 import `core`；
 * 两边只能共同依赖最底层的协议词汇。这个接口只描述「需要记录什么」，不描述文件格式、目录或 writer。
 *
 * 文件职责：定义 `SessionRecorder`（Core 调用的异步记录入口）与它用到的结果/状态形状。
 * 不负责校验、序列化、落盘或恢复（归 `src/session/`），也不负责 UI 展示。
 *
 * 内容目录：
 *   - `SessionRunStatus`：一次 Run 的终态；`incomplete` 只出现在恢复视图里，不是写出的状态。
 *   - `SessionUsage`：Run 结束时的用量快照；未知用量单独计数，不补 0。
 *   - `SessionToolOutcome`：一次工具结算的宿主侧事实（是否执行、是否失败、清理是否确认、是否有效等待）。
 *   - `SessionRecorder`：Run 开始、assistant、tool-started、tool-result、Run 结束五个记录入口。
 *
 * 模块关系：只依赖 `protocol/types.ts` 的 `Message`、`ToolCall`；
 * 由 `core/agent.ts` 调用，由 `session/session.ts` 实现。
 */
import type { Message, ToolCall } from "./types.ts";

/** 一次 Run 写进会话日志的终态。 */
export type SessionRunStatus = "completed" | "failed" | "cancelled" | "incomplete";

/** Run 结束时的用量快照；与端点报告值分开记未知数。 */
export interface SessionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 没有 usage 的请求数；大于 0 时上面的合计只是下限。 */
  unknown: number;
  /** 带 usage 的请求数。 */
  reported: number;
}

/** 一次工具结算的宿主侧事实；文本结果本身在 `message` 里。 */
export interface SessionToolOutcome {
  /** 工具是否真的进入过 Registry；`false` 表示这是补的 not run。 */
  executed: boolean;
  /** 宿主侧失败信号。 */
  isError: boolean;
  /** 进程树清理是否未确认；未确认时后续工具不再执行。 */
  cleanupUnverified: boolean;
  /** 这条结果是被会话日志写入失败拦下的（没有执行），用于区分工具失败与宿主故障。 */
  persistenceFailed?: boolean;
  /** 工具明确表示这次是有效等待（只影响无进展判定）。 */
  isWaiting?: boolean;
}

/**
 * Core 看到的会话记录入口。
 *
 * 所有方法都返回 Promise：写入是异步串行的，Core 只在需要确认的地方 await
 * （Run 开始、assistant 落盘、tool-started 关键记录、批次结果与 Run 结束）。
 * 实现方失败必须 reject —— 尤其 `recordToolStarted`，它的失败会阻止工具执行。
 */
export interface SessionRecorder {
  /** 会话稳定身份；子 Agent 使用自己的会话。 */
  readonly sessionId: string;

  /** 记录 Run 与用户原始消息；在第一次模型请求前完成。 */
  beginRun(input: { runId: string; task: string }): Promise<void>;

  /** 记录一条已确认的 assistant 消息；返回它在本会话里的稳定 UUID。 */
  recordAssistant(input: {
    runId: string;
    step: number;
    message: Message;
  }): Promise<{ uuid: string }>;

  /** 记录一次工具即将执行；必须在工具产生副作用前确认落盘。 */
  recordToolStarted(input: {
    runId: string;
    step: number;
    assistantUuid: string;
    callIndex: number;
    call: ToolCall;
  }): Promise<void>;

  /** 记录一次工具结算（含补的 not run）。 */
  recordToolResult(input: {
    runId: string;
    step: number;
    assistantUuid: string;
    callIndex: number;
    call: ToolCall;
    message: Message;
    outcome: SessionToolOutcome;
  }): Promise<void>;

  /** 记录一条不经过工具执行的协议消息（例如 Agent 补的 not run 结果）。 */
  recordMessage(input: {
    runId: string;
    step?: number;
    message: Message;
    /** 这条 tool 消息回应的调用身份；缺失时无法与 assistantUuid + callIndex 关联。 */
    toolCallRef?: { assistantUuid: string; callIndex: number };
    /** 结构化结果；补的 not run 也必须带，恢复时不能从正文猜。 */
    outcome?: SessionToolOutcome;
  }): Promise<void>;

  /** 记录 Run 终态；成功时最终 assistant 必须已经记录过。 */
  finishRun(input: {
    runId: string;
    status: SessionRunStatus;
    usage?: SessionUsage;
    error?: string;
  }): Promise<void>;
}
