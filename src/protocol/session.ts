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
 *   - `SessionClearedResult` / `SessionMicrocompactInput`：一次微压缩清理的结果 UUID、替换正文与原子引用。
 *   - `SessionRecorder`：Run 开始、assistant、tool-started、tool-result、microcompact、Run 结束记录入口。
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
 * 一条被 Microcompact 清理的工具结果。
 *
 * 身份用结果记录的稳定 UUID，而不是 providerCallId：协议只保证一次响应内 id 唯一，
 * 后续响应复用同一个 id 是合法的，按 id 记录会在恢复时清错另一条结果。
 */
export interface SessionClearedResult {
  /** tool-result（或带工具引用的 message）记录的稳定 UUID。 */
  resultUuid: string;
  /** 替换后的 Context View 正文：头尾预览 + 可读的完整原文引用。 */
  replacement: string;
  /** 完整原文的引用；原文不可读时不允许提交这条清理。 */
  sourceRef?: SessionSourceRef;
}

/**
 * 完整原文在哪里。
 *
 * 首选引用**会话 JSONL 里已经持久化的那条 tool-result 记录**（`recordUuid` 存在）：
 * 原文本来就在磁盘上，再复制一份存档只是重复占用空间，而且两份副本还可能分叉。
 * 只有没有持久记录的结果（例如没有会话记录器）才另写一份外部存档，此时 `recordUuid` 缺省。
 */
export interface SessionSourceRef {
  /** 可直接 `read` / `grep` 的绝对路径：会话 JSONL 文件或外部存档文件。 */
  path: string;
  /** 原始正文长度（UTF-16 码元），与预览标记里的省略数字同一把尺子。 */
  chars: number;
  /** 引用的是会话 JSONL 里的哪条结果记录；缺省表示外部存档文件。 */
  recordUuid?: string;
}

/**
 * 一次 Microcompact 的完整逻辑记录输入。
 *
 * 这是一条描述派生视图的记录，不是新的 user / tool 消息：原始 tool-result 仍然完整保留，
 * 恢复时按 `clearedResults` 重放替换，得到同一个有效 Context View。
 */
export interface SessionMicrocompactInput {
  /** 触发这次清理的 Run。 */
  runId: string;
  /** 当前有效压缩边界；D1 尚无边界记录时为 null。 */
  activeBoundaryUuid: string | null;
  /** 本次实际替换的结果；空数组不会写记录。 */
  clearedResults: readonly SessionClearedResult[];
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

  /** 记录一次工具结算（含补的 not run）。返回结果记录的稳定 UUID，供 Microcompact 引用。 */
  recordToolResult(input: {
    runId: string;
    step: number;
    assistantUuid: string;
    callIndex: number;
    call: ToolCall;
    message: Message;
    outcome: SessionToolOutcome;
  }): Promise<{ uuid: string }>;

  /**
   * 记录一次 Microcompact：被清理结果、替换正文与原文引用。
   *
   * 只有写入确认后，调用方才允许切换内存中的有效视图。返回稳定记录 UUID：
   * 同一批清理重放会得到同一个 UUID，恢复时不会重复应用冲突记录。
   */
  recordMicrocompact(input: SessionMicrocompactInput): Promise<{ uuid: string }>;

  /**
   * 一条已持久化的工具结果原文在哪里；没有持久记录时缺失。
   *
   * Microcompact 优先引用会话 JSONL 里的原始记录，而不是把同一份原文再存档一遍。
   * 返回的 `chars` 是**原始正文**长度（不是当前预览的长度），用于判断某条结果是否已被清理过。
   */
  locateToolResult?(resultUuid: string): { path: string; chars: number } | undefined;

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
