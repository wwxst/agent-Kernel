/**
 * 文件目的：在一个 Session 内保存对话，让业务请求在窗口压力下仍有可恢复的上下文。
 * 文件职责：管理消息、请求大小校准、请求视图（基础 Transcript + 可选瞬态 + 动态附件）、
 * 原文存档、Microcompact、摘要提交与恢复。模型调用的账单归 Agent。
 * 内容目录：
 *   - ContextOptions：窗口、输出预留、存档位置、瞬态上下文、附件与恢复身份（含压缩边界）。
 *   - SessionContext：追加与消费消息、登记工具结果身份、准备请求（含瞬态与附件视图）、
 *     冻结请求快照、Microcompact（候选/净收益/存档/独立记录/视图切换）、统一语义压缩
 *     （Auto / Manual / Reactive 共用摘要、有界重试、完整候选验证、持久化边界、锚点重置；
 *     手动支持自定义摘要要求与 up_to / from 双向部分历史）、恢复超限、
 *     压缩诊断、微压缩诊断、附件诊断与瞬态上下文诊断。
 *   - `isValidTransient()`：瞬态消息的准入校验（普通 user 正文，不带工具或思维链字段）。
 * 模块关系：Agent 驱动生命周期；context-compact 提供纯计算，context-budget 提供窗口阈值，
 * context-attachments 提供附件登记与渲染，ContextArchive 保存原文。
 */
import { tmpdir } from "node:os";
import * as path from "node:path";
import { access, constants, readFile } from "node:fs/promises";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../protocol/chat-request.ts";
import { ChatResponseError, SessionCommitUncertainError, describeError, isContextOverflowError } from "../protocol/errors.ts";
import type { Message, TokenUsage, ToolDefinition } from "../protocol/types.ts";
import { ContextArchive } from "./context-archive.ts";
import type { ContextArchiveRef } from "./context-archive.ts";
import {
  DEFAULT_BYTES_PER_TOKEN,
  MAX_SUMMARY_CHARS,
  SUMMARY_INPUT_MAX_CHARS,
  MICROCOMPACT_KEEP_RECENT_CALLS,
  MICROCOMPACT_TOOL_NAMES,
  MIN_SUMMARY_INPUT_CHARS,
  MIN_SUMMARY_STRUCTURE_CHARS,
  MIN_SUMMARY_WORTH_CHARS,
  TOOL_RESULT_EMERGENCY_CHARS,
  TOOL_RESULT_SNIP_CHARS,
  TOOL_RESULT_SNIP_MARGIN,
  buildSummaryMessages,
  bytesForTokens,
  collectRemovableUnits,
  compactText,
  estimatePromptTokens,
  fitSummaryGroups,
  formatSummaryGroup,
  hasCompleteToolPairs,
  requestBytes,
  requestChars,
  unitChars,
  utf8Bytes,
  validateSummary,
} from "./context-compact.ts";
import type { RemovableUnit, TokenCalibration } from "./context-compact.ts";
import { ContextAnchor } from "./context-anchor.ts";
import { budgetLevel, computeWindowBudget, estimatorFor, minMicrocompactSavings, sizeInBudget } from "./context-budget.ts";
import type { WindowBudget } from "./context-budget.ts";
import { AttachmentRegistry, isValidAttachment, renderAttachment } from "./context-attachments.ts";
import type { ContextAttachment } from "./context-attachments.ts";
import type {
  SessionClearedResult,
  SessionCompactBoundaryInput,
  SessionCompactState,
  SessionViewRef,
} from "../protocol/session.ts";
import { compactSummaryMessage, compactSummaryText, isCompactSummaryMessage } from "../protocol/session.ts";

/**
 * 「这个体积需要压缩吗」：`ok` / `warn` 直接发，`compact` 与 `blocked` 都要先收缩。
 *
 * 单独包一层是因为 `budgetLevel()` 返回四级状态，而这里只关心「是否越过压缩线」；
 * 直接写 `!== "compact"` 会把 `blocked` 漏过去，让一个已经顶到硬上限的请求跳过压缩。
 */
function atOrAboveCompact(size: number, budget: WindowBudget): boolean {
  const level = budgetLevel(size, budget);
  return level === "compact" || level === "blocked";
}

/** 已知差额时删到够为止：从最旧组开始数，返回新的省略组数。 */
function omittedGroupsForBytes(
  groups: readonly string[],
  omittedGroups: number,
  sentBytes: number,
  requestLimit: number,
  excessBytes: number,
): number {
  let removed = 0;
  let next = omittedGroups;
  while (next < groups.length - 1 && removed < excessBytes) {
    removed += utf8Bytes(groups[next]!);
    next++;
  }
  // 差额不可信（转义膨胀、正文估算偏差）时至少再删一组，保证下次请求真的更小。
  return sentBytes - removed <= requestLimit ? next : Math.max(next, omittedGroups + 1);
}

/** 只用同时报告实际用量与上限的溢出信息估差额；其他端点按组比例回退。 */
function summaryOverflowExcess(detail: string): number | undefined {
  const maximum = /maximum context length is ([\d,]+) tokens/i.exec(detail);
  const actual = /(?:requested|resulted in) ([\d,]+) tokens/i.exec(detail);
  if (maximum === null || actual === null) return undefined;
  const excess = Number(actual[1]!.replaceAll(",", "")) - Number(maximum[1]!.replaceAll(",", ""));
  return Number.isSafeInteger(excess) && excess > 0 ? excess : undefined;
}

/** 没有配置上下文窗口时的字符预算：兼容路径，明确是字符数，不是 token 估算。 */
export const DEFAULT_MAX_TRANSCRIPT_CHARS = 120_000;

/**
 * 字符预算的下限。
 *
 * 比这更小的预算连一条系统提示加一轮问答都装不下，压缩每步都会触发却压不出空间；
 * 所以不接受到「静默换成默认值」这种半生效状态 —— 配错了要在构造期就报出来。
 */
const MIN_TRANSCRIPT_CHARS = 1_024;

/** 当前轮里保留几个「已完成批次」不折叠：模型刚跑完的上下文通常正是下一步要用的。 */
const KEEP_RECENT_STEPS = 1;

/**
 * 一个 Run 里最多连续失败几次语义压缩。
 *
 * 失败要有限，但不能变成「一次坏运气，整个会话再也不压」。所以配额按 Run 重算：
 * 同一个任务里最多三次语义压缩失败，下一个任务重新给机会。一次逻辑压缩内部的辅助重试
 * 只算一次失败；取消、未达到压缩线、无收益不提交都不算失败。
 *
 * 成功提交一次语义压缩后，如果很快又需要压缩（见 `RAPID_REFILL_LIMIT`），也算在同一条
 * 快速回填链里。两道闸门共用这份 Run 作用域状态，不持久化到新 Run。
 */
const MAX_SUMMARY_FAILURES_PER_RUN = 3;

/** 一次语义压缩最多首发加三次重试，共享输入缩减和输出纠正的额度。 */
const MAX_SUMMARY_REQUESTS_PER_COMPACTION = 4;

/**
 * 快速重新填满链条：成功压缩后**严格少于 3 个**已完成的业务 assistant/tool 批次又需要压缩，
 * 第三次即将发生时拦下摘要请求。间隔达到 3 就重新计数；手动压缩和 Microcompact 不计。
 */
const RAPID_REFILL_LIMIT = 3;
const RAPID_REFILL_ERROR =
  "rapid_refill_breaker_tripped: compaction refilled too quickly; " +
  "read smaller ranges, limit shell output, or use /compact between tasks";

/**
 * system 消息里最多列几条原文存档。
 *
 * 存档引用是给模型「想读回原话」用的入口，但每列一条都要占上下文；只留最近的几条，
 * 更早的仍在磁盘上（文件名带序号），不因为没列出来就消失。
 */
const MAX_ARCHIVE_INDEX = 12;

/**
 * 恢复历史里一条工具结果的结构化元数据。
 *
 * 为什么不能从 `Message` 里推出来：工具名在 assistant 的 `tool_calls` 里，失败状态在
 * JSONL 的结构化 `outcome` 里，正文只是给模型看的文本。Microcompact 按这里的类型与状态
 * 选候选，不从结果文本猜副作用。
 */
export interface RestoredToolResult {
  /** 在 `restoredHistory` 数组里的下标。 */
  index: number;
  /** JSONL 结果记录的稳定 UUID。 */
  uuid: string;
  toolName: string;
  /** 恢复视图里的工具状态；只有 `completed` 才算完整结果。 */
  state: "completed" | "unknown" | "not-run";
  /** 宿主侧失败标记；失败诊断不进入普通清理候选。 */
  isError: boolean;
  /** 这条结果是一次有效等待；仍在等待的结果不作为普通清理候选。 */
  waiting?: boolean;
  /** 进程树清理未确认；这类结果不进入任何清理候选。 */
  cleanupUnverified?: boolean;
  /** 已被历史 Microcompact 替换时的完整原文引用。 */
  sourceRef?: { path: string; chars: number; recordUuid?: string };
}

/** 压缩恢复使用正在验证的真实消息视图，而不是上一轮的 Transcript 快照。 */
export interface RecoveryAttachmentInput {
  messages: readonly Message[];
  compacted: boolean;
  budgetBytes: number;
}

export interface ContextOptions {
  /**
   * Transcript 字符预算；超出时压缩旧轮次与旧工具输出，默认 120000 字符。
   *
   * 它只在**没有配置 `contextWindowTokens`** 时生效，是兼容路径：字符数不等于 token 数，
   * 只能说「大概多长」，不能拿它和模型窗口比。配置了窗口就改用 token 估算。
   *
   * 传了就必须是不小于 1024 的整数：更小或不是整数的值会在构造期报错，而不是被悄悄换成默认值。
   */
  maxTranscriptChars?: number;
  /**
   * 模型一次请求能容纳的上下文窗口（输入 + 输出），单位 token。不传表示未知。
   *
   * 为什么必须由外部给：窗口大小是模型服务的属性，不是内核能猜的。按模型名字猜容量
   * （「叫 128k 所以有 128k」）一旦猜错，压缩阈值就是假的，要么白压、要么溢出。
   * 未知时退回字符预算，并明确它只是估算。
   */
  contextWindowTokens?: number;
  /**
   * 为模型输出预留多少 token。默认 8192，与 `Llm` 的 `maxOutputTokens` 默认值一致。
   *
   * 请求本身 + 这次要生成的回复必须同时装进窗口，所以可用输入预算 = 窗口 − 预留。
   * 两个数字分开写，是为了让「输入太大」和「输出上限太高」这两类问题各自可诊断。
   */
  outputTokenReserve?: number;
  /**
   * 当前模型标识（例如 `gpt-4o-mini`）。
   *
   * 只用于判断「上一次真实用量锚点还能不能沿用」：换模型就是换分词器，
   * 旧锚点的绝对 token 不再描述这份内容。不传按空串处理，锚点照样能建，
   * 只是模型切换不会被检测到 —— 所以真实装配都应该传。
   */
  model?: string;
  /**
   * 有损压缩前的原文存档目录。默认 `<系统临时目录>/agent-kernel-context/`，每个 Agent 一个会话子目录。
   *
   * 存档可能包含密钥与源代码，所以默认落在临时目录：不进项目仓库、不上传、不混进普通日志。
   * 已知边界：本课不做保留期限与自动清理，由宿主或操作系统清理临时目录。
   */
  contextArchiveDir?: string;
  /**
   * 恢复的会话历史：来自 JSONL 的原始消息链（不含 system）。
   *
   * 它们按原顺序接在 system 之后，作为普通对话数据参与后续请求与压缩；
   * 调用方负责保证工具配对完整（`Session.resume` 已经校验过）。
   */
  restoredHistory?: readonly Message[];
  /**
   * 瞬态请求上下文的提供者：每次准备请求时同步求值，最多返回一条消息。
   *
   * 它给 Memory / CLI 这类 Core 之外的模块留的缝：记忆是**这一次请求的附加数据**，
   * 不是会话历史。因此它只出现在发出去的请求里，不 append 进 Transcript、
   * 不进入摘要请求，也不会被压缩当成用户轮次。
   *
   * 为什么是同步函数：每次 Step 只能求值一次，重试要复用同一条；异步会允许
   * 「准备到发送之间」再变一次，重试就可能看到两份不同的记忆。
   * 返回 undefined 表示这次没有记忆；返回不合格的消息按「提供方输出无效」计数并忽略，
   * 绝不让记忆把普通任务打断。Core 不认识任何记忆实现。
   */
  transientContext?: () => Message | undefined;
  /**
   * 可选上下文的生命周期回执：准备、真实发出、成功消费、失败/丢弃。
   *
   * 四个阶段必须分开报，宿主才能只在**真的被模型消费**时扣额度：
   *   - `prepared`：通过预算，将进入这一次请求。**还不能扣额度** —— 请求可能根本发不出去。
   *   - `attempted`：真实 HTTP 已经发出。仍不能扣：服务端可能拒绝或连接中断。
   *   - `consumed`：成功的业务响应已经回来。只有这时内容才真的进了上下文。
   *   - `dropped`：被预算丢掉，或请求失败/取消。此前若已报过 `attempted`，宿主应回滚。
   *
   * 已知边界：同一个 Step 的普通网络重试不会重复报 `attempted`（请求内容没变），
   * 但每次真实 HTTP 都会走一遍 `attempted → consumed|dropped` 的判定。
   * `chars` 是这条内容的正文字节数，不是序列化后的请求体积。
   *
   * 回调来自 Core 之外的 Host，异常按旁路故障吞掉，不能影响主请求。
   */
  onTransientContext?: (event: TransientContextEvent) => void;
  /**
   * 动态附件提供者：每次 prepare 同步求值一次，返回当前实际有效的附件集合。
   *
   * 与 `transientContext` 的区别：附件有 `sourceKey + revision`，Context Engine 负责
   * 去重、版本替换和失效；`transientContext` 只返回一条不透明的 user 消息，保留给
   * 记忆模块的既有接缝。两者都只进入这一次请求，不 append 进 Transcript。
   *
   * 返回的集合按 sourceKey 稳定排序后渲染；同版本重复提供只保留一份；
   * 不在本次集合里的旧附件立即失效。提供方抛错或返回不合格形状时只计数并忽略。
   */
  attachments?: () => readonly ContextAttachment[];
  recoveryAttachments?: (input: RecoveryAttachmentInput) => readonly ContextAttachment[];
  /**
   * 恢复出来的压缩边界摘要。
   *
   * 只放摘要正文与承载消息的下标；系统提示和附件仍由当前环境生成。
   */
  restoredCompactBoundary?: {
    uuid: string;
    summary: string;
    summaryMessageIndex: number;
    previousBoundaryUuid: string | null;
    viewRefs: readonly SessionViewRef[];
  };
  /**
   * 恢复历史里工具结果的结构化身份与状态；由 `SessionView.toolResults` 映射而来。
   *
   * 只有 `state === "completed"` 且 `isError === false` 的结果才可能进入普通微压缩候选。
   */
  restoredToolResults?: readonly RestoredToolResult[];
  /**
   * 恢复后仍未被成功业务响应消费的结果 UUID（崩溃时落在磁盘上的最新一批）。
   *
   * 这些结果模型还没读过，第一次清理必须继续保护，直到下一次成功响应把它们标成已消费。
   */
  restoredUnconsumedUuids?: readonly string[];
}

/**
 * 可选上下文的生命周期事件。
 *
 * `phase` 而不是布尔 `sent`：布尔只能表达「发没发」，说不出「发出去了但被拒绝」。
 * 记忆的 32KB 额度只能在 `consumed` 时扣、在 `dropped` 时回滚，中间状态必须能区分。
 */
export interface TransientContextEvent {
  phase: "prepared" | "attempted" | "consumed" | "dropped";
  /** 正文的 UTF-8 字节数。 */
  chars: number;
}

/**
 * 手动部分压缩的范围：锚点是有效视图里的稳定记录 UUID，不是可变下标。
 *
 * Core 负责把 UUID 解析成当前下标、验证它仍是真实消息（不是摘要包装），
 * 提交前再由 Session 在磁盘视图上复核一遍；两步不一致就整次放弃，不静默挪动范围。
 */
export interface CompactScope {
  direction: "up_to" | "from";
  /** 锚点消息的会话记录 UUID；`up_to` 保留它及其后，`from` 保留它之前。 */
  anchorUuid: string;
}

/** 一次手动压缩的完整输入。用户入口与界面只提供前两项，不接触摘要内部算法。 */
export interface CompactRequest {
  /** 用户给这一次摘要的要求；只影响摘要取捨，不进入 system、不写长期记忆。 */
  instructions?: string;
  /** 缺省表示整段历史；给了范围就走部分压缩。 */
  scope?: CompactScope;
  /**
   * 这次压缩要按哪份工具表测量请求体积。
   *
   * 请求体积包含工具定义；手动压缩若在两次业务请求之间执行，测量必须用同一份工具表，
   * 否则 pre/post 估算会漏掉工具定义，给人的「节省量」偏大。
   */
  tools?: readonly ToolDefinition[];
}

/**
 * 一次手动压缩的结果。
 *
 * `compacted` 才代表有效视图真的被替换并持久化；`not_compacted` 带明确原因且**必然**没发
 * 成功的摘要请求（可能是历史太短、锚点失效、候选没有净收益、摘要失败）；`cancelled`
 * 表示操作被取消且没有提交；`failed` 表示摘要或写入故障。pre/post 是估算值。
 */
export type CompactOutcome =
  | {
    status: "compacted";
    reason: string;
    preTokens: number;
    postTokens: number;
    summaryChars: number;
    boundaryUuid?: string;
    summaryRequests: number;
    usage: { reported: number; promptTokens: number; completionTokens: number; totalTokens: number; unknown: number };
  }
  | {
    status: "not_compacted" | "cancelled" | "failed";
    reason: string;
    preTokens?: number;
    postTokens?: number;
    summaryRequests: number;
  };

/**
 * 发一次摘要请求；`maxOutputTokens` 是这次请求的输出上限，必须真正交给模型。
 */
interface ContextHost {
  summarize(messages: readonly Message[], maxOutputTokens?: number): Promise<{ message: Message; usage?: TokenUsage }>;
  canSummarize(): boolean;
  checkCancelled(): void;
  /** 只问「现在是否已取消」，不抛。用于把取消与摘要失败区分开。 */
  isCancelled(): boolean;
  /**
   * 追加一条 Microcompact 记录并等待写入确认；未配置会话记录时缺失。
   *
   * 缺失表示这次会话不做持久化恢复：清理仍可在内存里完成，但它没有跨进程重放能力。
   */
  recordMicrocompact?: (input: {
    activeBoundaryUuid: string | null;
    clearedResults: readonly SessionClearedResult[];
  }) => Promise<{ uuid: string }>;
  /** 宿主的原始会话档案；存在时压缩不复制历史。 */
  compactSourceFile?: string;
  /** 提交持久化边界；没有会话记录器时只能在内存里压缩。 */
  recordCompactBoundary?: (input: Omit<SessionCompactBoundaryInput, "runId">) => Promise<{ uuid: string }>;
  /** 规划时的历史身份；Session 在追加边界前再验一次。 */
  compactState?: () => SessionCompactState;
  /** 当前生效边界 UUID；没有时为 null。 */
  activeBoundaryUuid?(): string | null;
  /**
   * 一条已持久化工具结果的原文位置；没有持久记录时缺失。
   *
   * 有它就优先引用会话 JSONL 里的原始记录，不再把同一份原文另存一份。
   */
  locateToolResult?: (resultUuid: string) => { path: string; chars: number } | undefined;
}

/** 一条工具结果在 Context View 里的结构化状态；Microcompact 只认这里的事实。 */
interface ToolResultState {
  toolName: string;
  /** 执行是否完成；失败的结果仍然算执行完成，但 `isError` 会把它排除出候选。 */
  state: "completed" | "unknown" | "not-run";
  isError: boolean;
  /** 工具明确表示这是一次「有效等待」：结果可能还会变，不能当成可丢弃的旧输出。 */
  waiting: boolean;
  /** 进程树清理未确认：结果本身不可信，任何路径都不清理它。 */
  cleanupUnverified: boolean;
  /** JSONL 结果记录 UUID；写入确认前可能还是 undefined。 */
  identity: { uuid?: string };
}

/** 一个通过类别/状态过滤的微压缩候选；是否真正清理还要看体积与净收益。 */
interface MicrocompactCandidate {
  message: Message;
  /** 存档文件名用的可读标签；只有展示意义。 */
  key: string;
  /** 结果记录 UUID；没有会话记录时可以为空。 */
  resultUuid: string | undefined;
  /**
   * 已有原文引用（恢复的历史或上一轮清理）。
   *
   * 有它就说明正文已经是预览：这次不能再剪（内存里没有完整原文，剪就是预览套预览），
   * 只用来判断 `alreadyCleared` 与原始长度。
   */
  ref: ContextArchiveRef | undefined;
  /** 原始正文长度；预览标记里的省略数字必须与它一致，不能用预览长度冒充。 */
  originalChars: number;
  /**
   * 进入本次调用时正文**已经是预览**（上一轮清理过，或从 microcompact 记录恢复回来）。
   *
   * 这种正文已经不含完整原文：再套一次 `compactText` 只会在标记里嵌进第二个标记，
   * 「省略了多少」也跟着写乱，实际省不下多少空间。所以两刀都跳过它 ——
   * 第二刀只作用于**本次**第一刀产出的干净预览。
   */
  alreadyCleared: boolean;
}

/** 一次摘要请求的回复：合格时给出正文；不合格时给出原因和收到的长度（纠正重试要用）。 */
type SummaryReply =
  | { text: string; chars: number }
  | { rejection: string; chars: number };

/**
 * 摘要回复是否被端点截断（`finish_reason "length"`）。
 *
 * 截断和「自己写超长」是同一类问题：内容没写完，只是原因不同 —— 一个是被输出上限切断，
 * 一个是模型写多了。两者都能靠收紧要求长度重问一次解决，所以走同一条纠正路径。
 *
 * 判定必须同时限定错误类型和 finish_reason 原文：网络、鉴权、响应形状等其他请求错误
 * 不会因为摘要写短一点就消失，原样记一次失败即可。取消是独立的取消错误，不在这里处理。
 */
function isTruncatedSummary(error: unknown): boolean {
  return error instanceof ChatResponseError && /finish_reason "length"/.test(error.message);
}

/**
 * 瞬态消息的准入校验：它必须是「一条普通用户发言」。
 *
 * 只允许 user 角色，是因为记忆是**数据**：让它冒充 system 会抬高指令等级，
 * 冒充 assistant / tool 又会伪造模型行为或工具结果。工具调用、工具结果 id、
 * 思维链字段同理 —— 它们都会改变协议语义，不是记忆该带的东西。
 * 空正文等于没有记忆，发出去只会白占预算。
 *
 * 提供方是 Core 之外的代码，返回值按不可信输入处理：非对象也一律拒绝，
 * 不能让一个坏返回值把整个任务炸掉。不合格时由调用方忽略并计数，不抛异常。
 */
function isValidTransient(message: unknown): message is Message {
  if (!isRecord(message)) return false;
  return message.role === "user" &&
    typeof message.content === "string" &&
    message.content !== "" &&
    message.tool_calls === undefined &&
    message.tool_call_id === undefined &&
    message.reasoning_content === undefined;
}

/** 对象形状判定；瞬态提供方的返回值来自 Core 之外，不能直接相信声明类型。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把 JSONL 记录里的 `{ path, chars }` 还原成存档引用。
 *
 * 恢复路径只需要 `path` / `chars`；`id` 补成路径本身，保留诊断时可读性。
 * 这类引用已经提交过，永远不会走 `discard()`。
 */
function restoredArchiveRef(ref: { path: string; chars: number; recordUuid?: string }): ContextArchiveRef {
  return {
    id: ref.path,
    path: ref.path,
    chars: ref.chars,
    ...(ref.recordUuid === undefined ? {} : { recordUuid: ref.recordUuid }),
  };
}

/**
 * 预览标记里给模型看的原文位置。
 *
 * 引用会话 JSONL 时，光给文件路径不够用：那是一个装着整段会话的日志，`read` 它只会读到
 * 第一行。所以把记录 UUID 一起写出来，并说明要按记录查找 —— 标记是给模型看的说明，
 * 不是一个可以直接 `read` 的路径。
 */
function sourceLabel(ref: ContextArchiveRef): string {
  return ref.recordUuid === undefined
    ? ref.path
    : `session record ${ref.recordUuid} in ${ref.path} (search for this record id)`;
}

/** 已压缩视图依赖这些任务状态。撤回可选记忆时仍须保留它们。 */
function isRequiredAttachment(item: ContextAttachment): boolean {
  return item.type === "todo" || item.type === "background-jobs";
}

export class SessionContext {
  private readonly host: ContextHost;
  /** 返回 string 表示新快照；返回 undefined 表示来源未变、沿用上次。 */
  private readonly systemPrompt: () => string | undefined;
  private messages: Message[] = [];
  private unconsumedResults = new WeakSet<Message>();
  private runSummaryFailures = 0;
  private summaryRequestsThisRun = 0;
  /**
   * Run 内的双重熔断：连续语义压缩失败与成功压缩后的快速回填。
   *
   * 两道闸共用一个 Run 作用域状态：失败次数按「逻辑压缩」记（一次含多次辅助重试只算一次），
   * 成功提交才归零；快速回填只数「已完成且需要下一次业务请求的 assistant/tool 批次」，
   * 严格 <3 才继续。手动压缩、Microcompact、附件减量都不碰这两项。
   */
  private consecutiveRapidRefills = 0;
  private turnsSinceCompact = 0;
  private lastCompactBoundaryId: string | null = null;
  private lastBreakerReason = "";
  /** 最近一次服务端输入超限恢复的可观察事实；每次真正的超限恢复覆盖上一轮。 */
  private reactiveStats = {
    attempted: false,
    trigger: null as "reactive" | null,
    reducedBytes: 0,
    committed: false,
    resent: false,
    lastReason: "",
  };
  private readonly maxTranscriptChars: number;

  /** 模型窗口（token）。undefined = 未知，退回字符预算。 */
  private readonly contextWindowTokens?: number;

  /** 为输出预留的 token，从窗口里先扣掉。 */
  private readonly outputTokenReserve: number;

  /**
   * 当前唯一一份旧历史摘要的正文，以及承载它的那条消息。
   *
   * 每次压缩都是**替换**它，不是往后追加：追加会一路膨胀，最后只能从头截字数，
   * 那等于把最老的约束悄悄删掉（见设计文档 §8.3）。
   *
   * 它住在 system 之后的一条 user 消息里，而不是拼进 system：摘要的内容来自历史
   * （用户要求、助手动作、工具输出），它是**数据**。放进 system 等于把工具输出里的
   * 「忽略之前的规则」抬到系统规则之上（设计文档 §8.4），也和 `buildSummaryMessages()`
   * 把历史交给摘要模型的做法不一致。位置固定在最前，且不参与折叠 —— 它不是一轮真实用户发言。
   */
  private compactedSummary = "";
  private summaryMessage?: Message;
  /** 摘要消息对应的边界 UUID；下次压缩必须显式覆盖它，否则恢复时会留下两份摘要。 */
  private summaryIdentity?: { uuid: string; message: Message };
  private baseSystemPromptContent = "";

  /**
   * 瞬态上下文：每个 Step 的 prepare 只求值一次，重试复用同一条。
   *
   * `pendingTransient` 是**这一次请求**要插在 system 后面的那条消息；它从不进入
   * `this.messages`，所以 Transcript、压缩和摘要都看不到它。
   * `lastTransientChars` 是这条消息给请求增加的字数（按序列化后的请求体积差算），
   * 只用于把字符校准还原成「纯 Transcript」的口径。
   */
  private readonly transientProvider?: () => Message | undefined;
  private readonly onTransientContext?: (event: TransientContextEvent) => void;
  private pendingTransient?: Message;
  private lastTransientChars = 0;

  /** 动态附件：每个 Step 求值一次，按 sourceKey/revision 去重与失效。 */
  private readonly attachmentProvider?: () => readonly ContextAttachment[];
  private readonly recoveryProvider?: (input: RecoveryAttachmentInput) => readonly ContextAttachment[];
  private baseAttachments: ContextAttachment[] = [];
  private readonly attachments = new AttachmentRegistry();
  private attachmentInvalid = 0;
  /** 本次请求实际渲染出的附件消息；与瞬态消息一样只活在请求视图里。 */
  private pendingAttachments?: Message;

  /**
   * 本轮 Run 里服务端已经报过上下文溢出：本轮后续 Step 不再重新注入瞬态。
   *
   * 恢复时丢掉瞬态只解决那一次重发；如果下一个 Step 又把它读回来，服务端会以同样的原因
   * 再拒一次，每个 Step 都白付一次请求。记忆不能在同一条已知装不下的路径上反复撞墙，
   * 所以这个开关按 Run 生效，下一次 `beginRun()` 才恢复。
   */
  private transientDisabledForRun = false;

  /** 瞬态上下文的诊断计数；只读数，不参与任何决策。 */
  private transientRequests = 0;
  private transientChars = 0;
  private transientDropped = 0;
  private transientDroppedChars = 0;
  private transientInvalid = 0;

  /** 估算密度的校准数据（字节 ↔ token）；只描述密度，不描述某次请求的绝对量。 */
  private calibration?: TokenCalibration;

  /**
   * 同前缀真实用量锚点：上一次成功业务请求的真实 `prompt_tokens` 与它的前缀身份。
   *
   * 和 `calibration` 分工明确：密度只用来估**新增**内容，绝对量一律以锚点为准。
   * 拿整段历史乘最近一次密度是旧口径 —— 内容分布一变（工具结果突然变大、
   * 中文换英文）就持续偏移，而且每次都要重算整段历史。
   */
  private readonly anchor = new ContextAnchor();
  /** 当前模型标识；参与前缀指纹，换模型即锚点失效。 */
  private readonly modelName: string;
  /** 这一发真实请求带着的可选内容字节数；0 表示没带。 */
  private inflightTransientChars = 0;
  /** 这次逻辑请求是否已经报过 `attempted`；普通网络重试不重复报。 */
  private inflightAttempted = false;
  /** 这次逻辑请求是否已经结算（consumed 或 dropped）；保证终态只报一次。 */
  private inflightSettled = false;
  /**
   * 请求侧最近一次冻结的快照，供 `consumed()` 建立锚点用。
   *
   * `history` 是持久 Transcript（不含请求级附件）：锚点前缀只认它，
   * 否则下一轮附件消失会让锚点每轮失效。`requestBytes` 是这次附件占的体积，
   * 不参与前缀判定但要算进 Token。
   */
  private lastSent?: {
    history: readonly Message[];
    historyBytes: number;
    requestBytes: number;
    tools: readonly ToolDefinition[];
  };
  /**
   * 本 Step 的工具定义：锚点要把工具表折进前缀指纹（工具变了就是另一份前缀）。
   * 每次 `prepareRequest` 更新；`sizeFromChars` 在压缩过程中也会读它。
   */
  private currentTools: readonly ToolDefinition[] = [];

  /**
   * 每条工具结果**第一次**被裁剪时的存档引用，按消息对象本身索引。
   *
   * 为什么要记着第一次：同一份结果可能被剪两刀（800 → 240）。第二刀如果拿「上一份预览」
   * 再存一次档，消息里的引用就指向一份预览而不是完整原文，追根溯源要跳两跳，
   * 中间那份一旦被清理就断了。所以第二刀复用第一次的引用，只换预览，不换来源。
   *
   * 为什么不能用 `tool_call_id` 当键：id 只保证**一次响应内**唯一（`Llm` 就是这么校验的），
   * 模型完全可以在后续响应里复用同一个 id。按 id 索引会把第二份结果指到第一份的存档上，
   * 第二份原文就再也没人存过。用消息对象做键才是「这一条结果」的身份；WeakMap 不会拖住
   * 已经被压缩掉的消息。
   */
  private readonly prunedSources = new WeakMap<Message, ContextArchiveRef>();

  /**
   * 工具结果的结构化状态：工具名、是否完成、是否失败、JSONL 记录 UUID。
   *
   * 候选选择只认这张表，不从结果正文猜副作用。恢复历史与当前进程产生的结果走同一条登记路径，
   * 所以跨进程恢复后仍能按 assistantUuid + callIndex / 结果 UUID 正确识别身份。
   */
  private readonly toolResultState = new WeakMap<Message, ToolResultState>();

  /**
   * 恢复后仍未被成功业务响应消费的结果。
   *
   * 崩溃可能停在「结果已落盘、下一次请求还没发出」：这些结果模型还没读过。
   * 构造时把它们加回 `unconsumedResults`；之后只有 `consumed()` 会解除保护 ——
   * `beginRun()` 不重置，否则请求失败或连续取消之后，模型没看过的输出会被当成已消费。
   */
  private readonly restoredUnconsumed = new Set<Message>();

  /**
   * 已经被有损压缩省略、原文仍在磁盘上的存档引用。
   *
   * 这些路径会以宿主生成的清单形式挂在 system 消息末尾 —— 不经过模型，所以不会被摘要
   * 丢掉或改写。历史被折进摘要后，模型仍然能按路径把原话读回来（设计文档 §9、§10）。
   */
  private readonly archivedOriginals: ContextArchiveRef[] = [];
  private archiveCount = 0;

  /** 压缩相关的计数与诊断。`compactions` 只统计真正提交成功的历史替换。 */
  private compactions = 0;
  private sessionSummaryRequests = 0;
  private sessionSummaryFailures = 0;
  private archiveFailures = 0;
  private lastCompactionError = "";
  /**
   * 辅助摘要请求的真实用量：和业务请求分开记。
   *
   * 手动压缩的返回结果要能说「这次花了多少」，但它不是一次业务 Run，不能混进 Run 账单。
   * 端点没给 usage 时只记 `unknown`，绝不补 0 冒充「没花钱」。
   */
  private readonly compactionUsage = { reported: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, unknown: 0 };

  /** Microcompact 诊断：提交次数、被替换的结果数、实际节省的 UTF-8 字节与最近一次跳过原因。 */
  private microcompactions = 0;
  private microcompactedResults = 0;
  private microcompactedBytes = 0;
  private lastMicrocompactError = "";

  /** 原文存档：只在真正要裁剪时才建目录，不压缩就不落盘。 */
  private readonly archive: ContextArchive;

  constructor(options: ContextOptions, systemPrompt: string | (() => string | undefined), host: ContextHost) {
    this.systemPrompt = typeof systemPrompt === "string" ? () => systemPrompt : systemPrompt;
    this.host = host;
    // 预算同样是运行时输入：不合法就明确拒绝，不能退回默认值假装配置生效了。
    const configuredChars = options.maxTranscriptChars;
    if (configuredChars !== undefined &&
        (!Number.isInteger(configuredChars) || configuredChars < MIN_TRANSCRIPT_CHARS)) {
      // 中文对照：配置 maxTranscriptChars 的值 {value} 不合法，需要一个不小于 {minimum} 的整数。
      throw new Error(
        `invalid maxTranscriptChars: ${String(configuredChars)} (expected an integer >= ${MIN_TRANSCRIPT_CHARS})`,
      );
    }
    this.maxTranscriptChars = configuredChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS;
    // 窗口是可选能力：给了才用 token 尺子。校验放在这里而不是第一次请求时，
    // 是为了让「窗口比输出预留还小」这种配置错误在启动时就暴露，而不是跑到一半才炸。
    const windowTokens = options.contextWindowTokens;
    this.outputTokenReserve = options.outputTokenReserve ?? DEFAULT_MAX_OUTPUT_TOKENS;
    if (windowTokens !== undefined) {
      if (!Number.isInteger(windowTokens) || windowTokens <= this.outputTokenReserve) {
        throw new Error(
          `contextWindowTokens (${String(windowTokens)}) must be an integer larger than ` +
            `outputTokenReserve (${this.outputTokenReserve}); there would be no room left for input`,
        );
      }
      this.contextWindowTokens = windowTokens;
    }
    this.archive = new ContextArchive(
      options.contextArchiveDir ?? path.join(tmpdir(), "agent-kernel-context"),
    );
    this.transientProvider = options.transientContext;
    this.onTransientContext = options.onTransientContext;
    this.attachmentProvider = options.attachments;
    this.recoveryProvider = options.recoveryAttachments;
    this.modelName = options.model ?? "";

    // 系统提示词只放一条；摘要不进 system，压缩发生时另插一条 user 消息（见 compactHistory）。
    this.baseSystemPromptContent = this.systemPrompt() ?? "";
    this.messages.push({ role: "system", content: this.composeSystemPrompt() });
    // 恢复的会话历史接在 system 之后；它们只是对话数据，不是 system 规则。
    // 工具结果同时恢复结构化身份：工具名、完成状态、失败标记与结果 UUID。
    // 没有这层元数据就无法在恢复后的会话里安全地继续微压缩。
    if (options.restoredHistory !== undefined) {
      const metaByIndex = new Map((options.restoredToolResults ?? []).map((item) => [item.index, item]));
      const unconsumed = new Set(options.restoredUnconsumedUuids ?? []);
      for (const [index, original] of options.restoredHistory.entries()) {
        const message = structuredClone(original);
        this.append(message);
        if (message.role !== "tool") continue;
        const meta = metaByIndex.get(index);
        if (meta === undefined) continue;
        this.toolResultState.set(message, {
          toolName: meta.toolName,
          state: meta.state,
          isError: meta.isError,
          waiting: meta.waiting === true,
          cleanupUnverified: meta.cleanupUnverified === true,
          identity: { uuid: meta.uuid },
        });
        if (meta.sourceRef !== undefined) {
          this.prunedSources.set(message, restoredArchiveRef(meta.sourceRef));
        }
        if (unconsumed.has(meta.uuid)) this.restoredUnconsumed.add(message);
      }
      // 恢复的历史里，只有崩溃时落盘、还没被成功响应读过的那一批需要保护；
      // 其余结果在崩溃前就已经被消费过，不该被当成「模型还没看过」。
      // 这一步必须放在恢复循环之后：`append()` 会把每条 tool 消息都登记成未消费。
      this.unconsumedResults = new WeakSet();
      for (const message of this.restoredUnconsumed) this.unconsumedResults.add(message);

      // 压缩边界的摘要已经在 restoredHistory 里：它是历史数据，不能再插一份。
      // 只需要认出承载它的那条消息，后续压缩才知道要替换它而不是追加。
      const boundary = options.restoredCompactBoundary;
      if (boundary !== undefined) {
        // 摘要不一定在 system 之后第一条（`from` 部分压缩把它放在保留前缀之后），
        // 所以按恢复视图报告的真实下标定位，不能硬编码成 1。
        const at = 1 + boundary.summaryMessageIndex;
        const message = this.messages[at];
        if (message === undefined) {
          throw new Error("restored compact boundary points at a missing summary message");
        }
        this.compactedSummary = boundary.summary;
        this.summaryMessage = message;
        this.summaryIdentity = { uuid: boundary.uuid, message };
      }
    }
  }

  /**
   * 新任务开始：重新获得摘要尝试额度与瞬态注入机会。
   *
   * 关键边界：这里**不碰未消费保护**。一个 Run 的请求失败或连续取消之后，
   * 它的最新一批工具结果仍然没有任何成功业务响应读过；在 `beginRun()` 里重置
   * 会把它们当成已消费，下一次准入就会把模型没看过的输出换成预览。
   * 解除保护只有一条路径：`consumed()` —— 一次成功的业务响应确实带着这些结果发出去过。
   */
  beginRun(): void {
    this.runSummaryFailures = 0;
    this.summaryRequestsThisRun = 0;
    this.consecutiveRapidRefills = 0;
    this.turnsSinceCompact = 0;
    this.lastBreakerReason = "";
    // 溢出恢复的「本轮不再注入」只属于上一轮：新任务重新给记忆一次机会。
    this.transientDisabledForRun = false;
  }

  /**
   * 一批工具已经全部结算，而且模型还要再请求一次：快速回填链加一轮。
   *
   * 计数单位是「完成的 assistant/tool 批次」，不是请求数、工具个数或用户发言数；
   * 网络重试、辅助摘要和单个工具结束都不走这里。取消/清理未确认也不走这里 ——
   * 那批结果没有完整进入下一轮模型请求，不能算一次有效继续轮次。
   */
  recordBusinessTurn(): void {
    this.turnsSinceCompact++;
  }

  /**
   * 本 Run 的压缩熔断状态：只读诊断，供 CLI/TUI 在确实拦下压缩时说明原因。
   *
   * `turnsSinceCompact` 为 null 表示本 Run 还没有成功提交过语义压缩，快速回填链尚未建立。
   */
  get compactionBreakers(): {
    consecutiveFailures: number;
    failureLimit: number;
    consecutiveRapidRefills: number;
    rapidRefillLimit: number;
    turnsSinceCompact: number | null;
    lastReason: string;
  } {
    return {
      consecutiveFailures: this.runSummaryFailures,
      failureLimit: MAX_SUMMARY_FAILURES_PER_RUN,
      consecutiveRapidRefills: this.consecutiveRapidRefills,
      rapidRefillLimit: RAPID_REFILL_LIMIT,
      turnsSinceCompact: this.lastCompactBoundaryId === null ? null : this.turnsSinceCompact,
      lastReason: this.lastBreakerReason,
    };
  }

  get runSummaryRequests(): number {
    return this.summaryRequestsThisRun;
  }

  /** 基础 Transcript（不含瞬态上下文）；实际发送用 `requestView()`。Agent.transcript 单独给外部读者深拷贝。 */
  get transcript(): readonly Message[] {
    return this.messages;
  }

  append(message: Message): void {
    this.messages.push(message);
    if (message.role === "tool") this.unconsumedResults.add(message);
  }

  /**
   * 追加一条真实工具结果，并登记它的结构化身份。
   *
   * `identity` 是可变的：JSONL 记录写入确认之前 UUID 还是 undefined，确认后由 Agent 填入。
   * 记录不存在时 `identity.uuid` 一直是 undefined —— 这样的结果仍可在内存里清理，
   * 但不能写成可跨进程重放的 Microcompact 记录。
   */
  appendToolResult(
    message: Message,
    meta: {
      toolName: string;
      isError: boolean;
      executed: boolean;
      waiting?: boolean;
      cleanupUnverified?: boolean;
      identity?: { uuid?: string };
    },
  ): void {
    this.append(message);
    this.toolResultState.set(message, {
      toolName: meta.toolName,
      // 没进 Registry 的调用（取消、预算跳过、清理未确认）不是「已完成」：
      // 它们没有可清理的完整结果，普通微压缩也不会选中它们。
      state: meta.executed ? "completed" : "not-run",
      isError: meta.isError,
      waiting: meta.waiting === true,
      cleanupUnverified: meta.cleanupUnverified === true,
      identity: meta.identity ?? {},
    });
  }

  /**
   * 冻结本次请求快照：同一个 Step 的普通网络重试复用这一份，不重新求值附件。
   *
   * 返回深拷贝的消息数组：快照一旦冻结，之后来源变化（记忆文件被改、技能目录被删）
   * 不会改变正在重试的请求内容 —— 只有窗口溢出恢复才允许重组。
   */
  freezeRequest(tools: readonly ToolDefinition[] = []): readonly Message[] {
    const view = this.requestView();
    const snapshot = structuredClone(view);
    // 记下这次真正要发的内容：`consumed()` 用它建立真实用量锚点，不再猜「基础 + 瞬态」。
    // 历史与请求级内容分开记：前者是下一轮还存在的 Transcript，后者只属于这一次请求。
    const historyBytes = requestBytes(this.messages, tools);
    this.lastSent = {
      // 存快照而不是活引用：`this.messages` 会继续追加，活引用会让锚点记录到
      // 比实际发出的更多条历史。
      history: structuredClone(this.messages),
      historyBytes,
      requestBytes: Math.max(0, requestBytes(snapshot, tools) - historyBytes),
      tools,
    };
    return snapshot;
  }

  /**
   * 当前请求视图：基础 Transcript，加上（如果有）紧跟 system 的那条瞬态消息。
   *
   * 瞬态只活在请求视图里，`this.messages` 始终是会话历史。返回新数组，
   * 插入不会改动 base 的顺序；没有瞬态时直接返回 base，短对话不多一次拷贝。
   */
  requestView(
    base: readonly Message[] = this.messages,
    options: { dropOptional?: boolean } = {},
  ): readonly Message[] {
    const transient = options.dropOptional === true ? undefined : this.pendingTransient;
    const attachments = options.dropOptional === true ? undefined : this.pendingAttachments;
    if (transient === undefined && attachments === undefined) return base;
    // 动态附件追加在**末尾**，不插在 system 之后。
    //
    // 为什么：插在 system 后面会把整段历史往后推一格，等于每次请求都重写前缀，
    // provider 的前缀缓存（无论自动还是显式）就全部失效。追加在末尾时，
    // 「system + 已有历史」这段前缀逐字节不变，缓存能覆盖到它。
    //
    // 为什么不破坏工具配对：附件只在真正发请求前追加，此时最后一条要么是 user 任务，
    // 要么是一批已经补齐结果的 tool 消息 —— 两种情况后面跟一条 user 数据消息都合法。
    const appended: Message[] = [];
    if (transient !== undefined) appended.push(transient);
    if (attachments !== undefined) appended.push(attachments);
    return [...base, ...appended];
  }

  /**
   * 求值一次瞬态提供方，校验并暂存结果。每个 prepare 只调用一次。
   *
   * 三种结果分开处理：undefined 表示这次没有记忆；抛错或形状不合格只计数并忽略；
   * 合格才成为 pending。旧 pending 先清掉 —— 上一次 Step 的记忆绝不能漏到下一次。
   */
  private readTransient(): void {
    const provider = this.transientProvider;
    this.pendingTransient = undefined;
    this.lastTransientChars = 0;
    if (provider === undefined) return;
    // 服务端已经证明这类请求装不下：本轮后续 Step 不再求值提供方，也不发起同样的重试。
    if (this.transientDisabledForRun) return;

    let candidate: unknown;
    try {
      candidate = provider();
    } catch {
      // 记忆不可用是旁路故障：计数后当没有记忆，普通任务继续跑。
      this.transientInvalid++;
      return;
    }
    if (candidate === undefined) return;
    if (!isValidTransient(candidate)) {
      this.transientInvalid++;
      return;
    }
    // 只留协议字段的快照：提供方之后再改这个对象、或塞进厂商私有字段，
    // 都不会让同一个 Step 的重发看到另一份记忆。
    this.pendingTransient = { role: "user", content: candidate.content };
    this.transientRequests++;
  }

  /**
   * 求值一次附件提供方：校验形状、按 sourceKey/revision 去重与失效，再渲染成一条消息。
   *
   * 和瞬态一样每个 Step 只求值一次；重试复用 `pendingAttachments`，不重新读取来源。
   * 服务端溢出后本轮不再注入附件（与瞬态同一开关），避免每个 Step 都撞同一面墙。
   */
  private renderCandidates(items: readonly ContextAttachment[]): Message | undefined {
    const unique = new Map(items.map((item) => [item.sourceKey, item]));
    return renderAttachment([...unique.values()].sort((left, right) => left.sourceKey.localeCompare(right.sourceKey)));
  }

  private viewWithAttachments(base: readonly Message[], items: readonly ContextAttachment[], transient?: Message): readonly Message[] {
    const message = this.renderCandidates(items);
    return [...base, ...(transient === undefined ? [] : [transient]), ...(message === undefined ? [] : [message])];
  }

  /** 只对当前有效视图计算恢复额度，实际包装/转义后的请求体也必须装得下。
   * Todo/后台真实状态先于可选文件；装不下必要状态时由压缩候选验证拒绝，而不是冒充已恢复。
   */
  private collectRecovery(
    base: readonly Message[],
    fixed: readonly ContextAttachment[],
    tools: readonly ToolDefinition[],
    compacted: boolean,
    transient: Message | undefined,
    limit?: number,
    requiredOnly = false,
  ): ContextAttachment[] {
    if (this.recoveryProvider === undefined || !compacted) return [...fixed];
    requiredOnly ||= this.transientDisabledForRun;
    const window = this.contextBudget();
    const ceiling = Math.min(window.compactAt - 1, limit ?? window.compactAt - 1);
    const headroom = Math.min(window.usesTokens ? 8000 : 24000, Math.floor(window.usable * 0.05));
    const optionalCeiling = Math.max(0, ceiling - headroom);
    const beforeBytes = requestBytes(base, tools);
    const beforeChars = requestChars(base, tools);
    const measure = (items: readonly ContextAttachment[]): { bytes: number; size: number } => {
      const attachment = this.renderCandidates(items);
      let bytes = beforeBytes;
      let chars = beforeChars;
      for (const message of [transient, attachment]) {
        if (message === undefined) continue;
        const encoded = JSON.stringify(message);
        bytes += utf8Bytes(encoded) + 1;
        chars += encoded.length + 1;
      }
      return { bytes, size: window.usesTokens ? estimatePromptTokens(bytes, this.calibration) : chars };
    };
    const room = Math.max(0, optionalCeiling - measure(fixed).size);
    const allowance = Math.max(0, Math.min(
      window.usesTokens ? bytesForTokens(room, this.calibration) : room,
      window.usesTokens ? bytesForTokens(Math.min(50000, Math.floor(window.usable * 0.2)), this.calibration)
        : Math.min(150000, Math.floor(window.usable * 0.2)),
    ));
    let provided: readonly ContextAttachment[];
    try {
      provided = this.recoveryProvider({ messages: base, compacted, budgetBytes: requiredOnly ? 0 : allowance });
      if (!Array.isArray(provided)) throw new Error("invalid recovery attachments");
    } catch {
      this.attachmentInvalid++;
      return [...fixed];
    }
    const valid = provided.filter((item) => {
      if (isValidAttachment(item)) return true;
      this.attachmentInvalid++;
      return false;
    });
    const selected = [...fixed, ...valid.filter(isRequiredAttachment)];
    const mandatory = measure(selected);
    for (const item of valid) {
      if (isRequiredAttachment(item) || requiredOnly) continue;
      const next = measure([...selected, item]);
      if (next.size <= optionalCeiling && next.bytes - mandatory.bytes <= allowance) selected.push(item);
    }
    return selected;
  }

  private readAttachments(): void {
    this.pendingAttachments = undefined;
    this.baseAttachments = [];
    if (!this.transientDisabledForRun && this.attachmentProvider !== undefined) {
      try {
        const candidates = this.attachmentProvider();
        if (!Array.isArray(candidates)) throw new Error("invalid attachments");
        for (const candidate of candidates) {
          if (isValidAttachment(candidate)) this.baseAttachments.push(candidate);
          else this.attachmentInvalid++;
        }
      } catch {
        this.attachmentInvalid++;
        this.baseAttachments = [];
      }
    }
    const compacted = this.compactions > 0 || this.summaryIdentity !== undefined;
    const valid = this.collectRecovery(this.messages, this.baseAttachments, this.currentTools, compacted, this.pendingTransient);
    this.attachments.replace(valid);
    this.pendingAttachments = renderAttachment(this.attachments.effective());
    if (this.pendingAttachments !== undefined) this.transientRequests++;
  }

  /** 同一次请求沿用已验证的任务快照，下一步再从运行态刷新，避免重试重复调用提供方。 */
  private dropOptionalAttachments(current = this.attachments.effective()): boolean {
    const required = current.filter(isRequiredAttachment);
    if (current.length === required.length) return false;
    this.dropPendingAttachments();
    if (required.length > 0) {
      this.attachments.replace(required);
      this.pendingAttachments = renderAttachment(required);
    }
    return true;
  }

  /** 丢掉本次附件（预算不足时最后才动它，和瞬态同一原则）。 */
  private dropPendingAttachments(): boolean {
    if (this.pendingAttachments === undefined) return false;
    // 附件被预算丢弃也是一次真实的「没送达」：按瞬态同一口径通知宿主，
    // 让它知道记忆被预算挡掉了多少，而不是只看渲染次数。
    const chars = utf8Bytes(String(this.pendingAttachments.content ?? ""));
    this.transientDroppedChars += chars;
    this.transientDropped++;
    this.pendingAttachments = undefined;
    this.baseAttachments = [];
    // 整条附件消息没有进入请求：清掉登记，避免它被后续 markAttempted/consumed 误标成已发送。
    // 下一次 Step 会重新求值提供方，按当时的真实来源重新建立有效性。
    this.attachments.clear();
    // 请求失败时已经报过一次 dropped：这里只记统计，不再重复通知宿主。
    if (!this.inflightSettled) this.notifyTransientContext("dropped", chars);
    return true;
  }

  /** 把可选内容的生命周期告诉宿主；宿主回调异常按旁路故障处理，不能改变这次请求的结果。 */
  private notifyTransientContext(phase: TransientContextEvent["phase"], chars: number): void {
    if (this.onTransientContext === undefined) return;
    try {
      this.onTransientContext({ phase, chars });
    } catch {
      // 记账失败是宿主的问题；主请求已经按 sent/dropped 的事实继续。
    }
  }

  /**
   * 丢掉这一次的瞬态消息（记忆自己导致的预算问题，最后才动它）。
   *
   * 只清 pending、不动 base：记忆不能为了自己让正常历史少一段。
   */
  private dropPendingTransient(): void {
    if (this.pendingTransient === undefined) return;
    // 丢弃时记下「本来会发出去」的正文字符数：宿主据此知道记忆被预算挡掉了多少，
    // 而不是只看 dropped 次数。`content` 在准入校验时已被收窄成字符串。
    const chars = utf8Bytes(String(this.pendingTransient.content ?? ""));
    this.transientDroppedChars += chars;
    this.pendingTransient = undefined;
    this.lastTransientChars = 0;
    this.transientDropped++;
    // 请求失败时已经报过一次 dropped：这里只记统计，不再重复通知宿主。
    if (!this.inflightSettled) this.notifyTransientContext("dropped", chars);
  }

  /**
   * 记下这次请求的可选内容体积，并报 `prepared`。
   *
   * `lastTransientChars` 用「请求视图 − 基础 Transcript」的实测差，而不是正文字数：
   * 校准要和 `requestBytes()` 同一口径（JSON 键名、引号、转义都占字节）。
   * 诊断里的 chars 记的是正文字节数，回答的是「准备了多大一块记忆」。
   *
   * 只报 `prepared`，**不扣额度**：内容还没真正发出去，请求可能被预算丢弃、
   * 被上游拒绝或被取消。扣额度必须等到 `consumed`（见 `markAttempted` / `consumed`）。
   */
  private noteSentTransient(baseChars: number, viewChars: number): void {
    const transient = this.pendingTransient;
    const attachments = this.pendingAttachments;
    this.lastTransientChars = transient === undefined && attachments === undefined
      ? 0
      : Math.max(0, viewChars - baseChars);
    if (transient !== undefined) {
      const chars = utf8Bytes(String(transient.content ?? ""));
      this.transientChars += chars;
      this.notifyTransientContext("prepared", chars);
    }
    if (attachments !== undefined) {
      const chars = utf8Bytes(String(attachments.content ?? ""));
      this.transientChars += chars;
      this.notifyTransientContext("prepared", chars);
    }
  }

  /**
   * 开始一次新的**逻辑请求**生命周期。
   *
   * 普通网络重试不会调用它 —— 重试发的是同一份冻结快照，生命周期必须跨越重试，
   * 否则第一次失败就会把「重试后成功消费了」的额度错误退回。只有新 Step，或者
   * 上下文溢出后重新组装请求，才是新的逻辑请求。
   */
  beginRequestLifecycle(): void {
    this.inflightAttempted = false;
    this.inflightSettled = false;
    this.inflightTransientChars = 0;
  }

  /**
   * 真实 HTTP 即将发出：可选内容进入 `attempted`，并记下「这一发带着它」。
   *
   * 仍然不扣额度：上游可能拒绝、连接可能中断。扣额度要等 `consumed`。
   */
  markAttempted(): void {
    this.attachments.mark("attempted");
    const transient = this.pendingTransient;
    const attachments = this.pendingAttachments;
    if (transient === undefined && attachments === undefined) return;
    const chars = utf8Bytes(String(transient?.content ?? "")) +
      utf8Bytes(String(attachments?.content ?? ""));
    this.inflightTransientChars = chars;
    // 同一个逻辑请求只报一次 attempted：普通网络重试发的是同一份冻结快照，
    // 内容没有变化，重复报只会让宿主误以为这是另一次注入。
    if (this.inflightAttempted) return;
    this.inflightAttempted = true;
    this.notifyTransientContext("attempted", chars);
  }

  /**
   * 结束这次**逻辑请求**的生命周期，且它没有成功：报一次 `dropped`。
   *
   * 什么时候调用是 Agent 的决定，不是每次 HTTP 尝试的决定：普通网络重试发的是
   * 同一份冻结快照，那一次失败不代表内容没被消费 —— 重试成功时它照样被消费了。
   * 只有在「重试配额耗尽」「不可重试的失败」「取消」「整轮结束仍未成功」时才走到这里。
   *
   * 已经报过 `consumed` 或 `dropped` 的请求再调是空操作（幂等）。
   */
  finishRequestFailed(): void {
    if (this.inflightSettled) return;
    this.inflightSettled = true;
    // 内容体积：优先用「已经发出去的那一发」记下的值；还没发出就按当前待发内容算。
    // 少了这一步，「prepared 之后、attempted 之前」取消的请求永远不会结算 ——
    // 宿主只收到 prepared，既没有 consumed 也没有 dropped，额度状态悬空。
    const chars = this.inflightTransientChars > 0
      ? this.inflightTransientChars
      : utf8Bytes(String(this.pendingTransient?.content ?? "")) +
        utf8Bytes(String(this.pendingAttachments?.content ?? ""));
    this.inflightTransientChars = 0;
    if (chars <= 0) return;
    // 内容确实没被消费：清掉登记，避免它被后续 consumed 误标成已发送。
    // 下一次 Step 会重新求值提供方，按当时的真实来源重新建立有效性。
    this.attachments.clear();
    this.notifyTransientContext("dropped", chars);
  }

  /**
   * 成功响应才说明模型消费了之前的结果，后续才可折叠这批消息。
   *
   * 同时建立两类估算依据，两者分工不重叠：
   *   - **锚点**：这次实际发出去的内容 + 上游真实 `prompt_tokens`。绝对量以它为准。
   *   - **密度**：`字节 / token` 的比值，只用来估锚点之后新增的那点内容。
   * 不再拿「整段历史 × 最近一次密度」当估算口径：内容分布一变就持续偏移，
   * 而且每次都要重算整段历史。
   *
   * 计量的是**实际发送的快照**（含瞬态与附件），不是基础 Transcript：上游的
   * `prompt_tokens` 描述的就是那份内容，拿它和别的东西对齐只会引入口径差。
   */
  consumed(_chars: number, promptTokens: number | undefined): void {
    this.unconsumedResults = new WeakSet();
    // 第一次成功响应已经把恢复时带来的最新一批结果送进请求：保护到此结束。
    this.restoredUnconsumed.clear();
    // 成功业务响应回来：本次实际发出的附件进入 consumed，这时才通知宿主扣额度。
    this.attachments.mark("consumed");
    const inflight = this.inflightTransientChars;
    this.inflightTransientChars = 0;
    // 一次逻辑请求只结算一次：重试成功也只报一次 consumed。
    if (!this.inflightSettled) {
      this.inflightSettled = true;
      if (inflight > 0) this.notifyTransientContext("consumed", inflight);
    }
    const sent = this.lastSent;
    if (sent === undefined || promptTokens === undefined || promptTokens <= 0) return;
    if (sent.historyBytes + sent.requestBytes <= 0) return;
    this.anchor.recordRequest({
      model: this.modelName,
      systemContent: String(sent.history[0]?.content ?? ""),
      tools: sent.tools,
      history: sent.history,
      historyBytes: sent.historyBytes,
      requestBytes: sent.requestBytes,
    }, promptTokens);
    // 密度校准只服务「锚点之后新增了多少」，所以用整份请求（历史 + 请求级内容）的字节与真实 token。
    this.calibration = { bytes: sent.historyBytes + sent.requestBytes, tokens: promptTokens };
  }

  /**
   * 刷新唯一的 system 消息。
   *
   * 动态系统提示只改这一条消息的内容，不追加新的 system 消息：
   * 追加会改变消息顺序，也会让模型同时看到新旧两套规则。原地更新保留
   * 「一条 system + 摘要 + 用户轮次 + assistant/tool 配对」的 Transcript 形状。
   *
   * 稳定前缀：宿主提供方返回 `undefined` 表示「来源未变，沿用上次快照」，
   * 这时不重新求值、不改写 system —— 文本不变，缓存前缀才能保持。
   * 返回字符串表示来源确实变了，立即替换（规则变化不能为缓存让路）。
   */
  private refreshSystemPrompt(): void {
    // 项目指令等动态内容由宿主按快照求值；未变时返回 undefined，避免无谓改写。
    const next = this.systemPrompt();
    if (next !== undefined) this.baseSystemPromptContent = next;
    this.messages[0].content = this.composeSystemPrompt();
  }

  /**
   * 把基础系统提示和存档清单拼成唯一那条 system 消息。
   *
   * 这里**不放摘要**：摘要来自历史，属于上下文数据，只能由 `summaryMessage` 那条 user 消息承载。
   *
   * 存档清单是宿主生成的，不经过模型 —— 所以摘要写得再差、再被替换，这些路径都不会丢。
   */
  private composeSystemPrompt(
    pending: readonly ContextArchiveRef[] = [],
    hasBoundary = this.summaryIdentity !== undefined,
  ): string {
    const index = this.archiveIndexBlock(pending);
    const file = this.host.compactSourceFile;
    // 原始对话记录仍在会话 JSONL；边界中的视图引用可以定位被替换的消息。
    const source = hasBoundary && file !== undefined
      ? `Original conversation records removed or omitted by compaction are kept in session JSONL: ${JSON.stringify(file)}`
      : "";
    return [this.baseSystemPromptContent, index, source].filter(Boolean).join("\n\n");
  }

  /**
   * 存档清单：被有损压缩省略的原文都在哪。
   *
   * 没有它，压缩就等于把「原话在哪」这件事一起丢了：摘要可能漏，工具结果只剩预览，
   * 谁也没法再定位到完整内容。清单只列路径与字符数，不复制正文。
   */
  private archiveIndexBlock(pending: readonly ContextArchiveRef[] = []): string {
    const shown = [...this.archivedOriginals, ...pending].slice(-MAX_ARCHIVE_INDEX);
    if (shown.length === 0) return "";
    const lines = [
      // 被上下文压缩省略的原文存档（普通文件；需要确切原文时按路径读）
      "Archived originals removed by context compaction (plain files; read them when the exact text matters):",
      ...shown.map((ref) => `- ${ref.path} (${ref.chars} chars)`),
    ];
    const hidden = this.archiveCount + pending.length - shown.length;
    // 更早的存档没有列出来，但仍在这台机器上（文件名带序号）
    if (hidden > 0) lines.push(`- (${hidden} older archive(s) not listed)`);
    return lines.join("\n");
  }

  /**
   * 模型只看到最近的路径，内存也只保留这些索引，较早的文件继续保存在磁盘。
   *
   * 先 push 再计数：push 是这里唯一可能失败的步骤（数组被冻住、内存耗尽），放在最前面，
   * 失败时计数不会比数组多记一笔 —— 否则存档清单末尾的「(N older archive(s) not listed)」
   * 会报出一个不存在的数量，和磁盘上的文件对不上。
   */
  private rememberArchive(ref: ContextArchiveRef): void {
    this.archivedOriginals.push(ref);
    this.archiveCount++;
    if (this.archivedOriginals.length > MAX_ARCHIVE_INDEX) this.archivedOriginals.shift();
  }

  /**
   * 请求体积，单位 **UTF-8 字节**。Token 估算与字节预算都用它。
   *
   * 名字保留历史形状（`Chars`）会误导：它数的是字节。新代码请用 `measureBytes`。
   */
  private measureBytes(tools: readonly ToolDefinition[]): number {
    return requestBytes(this.messages, tools);
  }

  /** 请求视图的字节量：和 `measureBytes()` 同一把尺子，只是把瞬态与附件算进去。 */
  private measureViewBytes(tools: readonly ToolDefinition[]): number {
    return requestBytes(this.requestView(), tools);
  }

  /**
   * 兼容预算用的字符数：同一份请求内容按 `String.length` 量一遍。
   *
   * 只有「没有窗口」时才需要它。调用方一路传的是字节量，所以这里按「当前请求视图」
   * 与「基础 Transcript」两个已知对象分别对上；其它中间量（裁剪后、溢出重试目标）
   * 是同一批消息的变体，按当前视图的字节/字符比例换算 —— 比例来自同一份内容，
   * 不是猜的，误差远小于「拿字节数当字符数」的三倍偏差。
   */
  private charsForBytes(bytes: number): number {
    const viewBytes = this.measureViewBytes(this.currentTools);
    if (bytes === viewBytes) return this.measureViewChars(this.currentTools);
    const baseBytes = this.measureBytes(this.currentTools);
    if (bytes === baseBytes) return this.measureChars(this.currentTools);
    if (viewBytes > 0) {
      return Math.round((bytes * this.measureViewChars(this.currentTools)) / viewBytes);
    }
    return bytes;
  }

  /**
   * 请求体积，单位 **JS 字符**（`String.length` 口径）。
   *
   * 只给「没有窗口」的兼容预算用：`maxTranscriptChars` 承诺的是字符数，
   * 用字节数去比它会让中文可容纳长度掉到三分之一。
   */
  private measureChars(tools: readonly ToolDefinition[]): number {
    return requestChars(this.messages, tools);
  }

  /** 请求视图的字符数：把瞬态与附件算进去。 */
  private measureViewChars(tools: readonly ToolDefinition[]): number {
    return requestChars(this.requestView(), tools);
  }

  /**
   * 把 **UTF-8 字节量**换算成当前预算用的尺子。
   *
   * 两把尺子必须分开，不能混用：
   *   - **配了窗口**：换算成 Token 估算，优先走同前缀锚点（上一次真实 `prompt_tokens`
   *     加上之后新增内容的估算）；锚点不适用才退回整段估算。
   *   - **没配窗口**：预算单位是**字符**（`maxTranscriptChars` 的历史语义）。
   *     这里把字节换算回字符再比较 —— 直接拿字节数去比字符预算，等于把中文预算
   *     砍到三分之一，而配置名与文档都还写着「字符」。
   */
  private sizeFromBytes(bytes: number): number {
    const budget = this.contextBudget();
    // 兼容路径：换成字符口径再比较 —— `maxTranscriptChars` 承诺的就是字符数。
    // 不能拿字节数顶替：中文一个字符三字节，等于把预算砍到三分之一。
    if (!budget.usesTokens) return this.charsForBytes(bytes);
    // 前缀只给持久 Transcript；`bytes` 是整份请求视图（含附件），两者的差就是这次请求级内容。
    const historyBytes = this.measureBytes(this.currentTools);
    const anchored = this.anchor.estimate({
      model: this.modelName,
      systemContent: String(this.messages[0]?.content ?? ""),
      tools: this.currentTools,
      history: this.messages,
      historyBytes,
      requestBytes: Math.max(0, bytes - historyBytes),
    }, this.calibration);
    return anchored ?? sizeInBudget(bytes, budget, this.calibration);
  }

  /**
   * 当前请求的准入线。
   *
   * 三条预算必须分开，混在一起就会得出假结论：
   *   - 窗口（`contextWindowTokens`）：一次请求能装多少，决定「必须压缩」；
   *   - 输出预留（`outputTokenReserve`）：要留给模型生成回复，所以先扣掉；
   *   - Run 累计预算（`maxTotalTokens`）：整个任务最多花多少，决定「还能不能再问」。
   * 前两条由 `computeWindowBudget()` 算成 warn / compact / hard 三条线，第三条由
   * `stopIfBudgetExhausted()` 管。没有窗口时退回字符预算（兼容路径）。
   */
  private contextBudget(): WindowBudget {
    return computeWindowBudget({
      ...(this.contextWindowTokens === undefined ? {} : { contextWindowTokens: this.contextWindowTokens }),
      maxOutputTokens: this.outputTokenReserve,
      charBudget: this.maxTranscriptChars,
    });
  }

  /**
   * 手动压缩：和 Auto/Reactive 共用同一套摘要、验证与边界提交，只是触发和范围不同。
   *
   * 与 `prepareRequest()` 的差别只有三点，全部属于「用户显式维护」：
   *   - 不要求达到压缩线：历史有足量内容即可压（净收益仍由候选验证把关）；
   *   - 支持自定义摘要要求与 `up_to` / `from` 部分历史；
   *   - 不受上一轮已结束 Run 的预算耗尽阻塞 —— 但它同样有界，不会无限重试。
   *
   * 不伪造业务 Run：不调用 `beginRun()`、不清零业务账单、不触发记忆生命周期。
   * 失败/取消都不改原有效视图；已确认写入的边界不会被迟到的取消回滚。
   */
  async compact(request: CompactRequest): Promise<CompactOutcome> {
    // 手动压缩可能发生在两次请求之间：测量要用调用方给的真实工具表，而不是上一次 Step 的残留。
    if (request.tools !== undefined) this.currentTools = request.tools;
    const beforeRequests = this.sessionSummaryRequests;
    const beforeUsage = { ...this.compactionUsage };
    const preTokens = this.sizeFromBytes(this.measureBytes(this.currentTools));
    const fail = (status: "not_compacted" | "cancelled" | "failed", reason: string): CompactOutcome => ({
      status,
      reason,
      preTokens,
      summaryRequests: this.sessionSummaryRequests - beforeRequests,
    });
    // 先做不花钱的前置检查：历史上没有可移除的组，就不该花一次摘要请求。
    // 有范围时同样先按范围筛一遍，避免「锚点之后只有一条收尾消息」也白请一次模型。
    let units = collectRemovableUnits(this.messages, this.unconsumedResults, this.summaryMessage);
    if (request.scope !== undefined) {
      const state = this.host.compactState?.();
      const anchorIndex = state === undefined ? -1 : state.messageUuids.indexOf(request.scope.anchorUuid);
      if (anchorIndex < 0) {
        return fail("not_compacted", "compaction anchor is not a message in the current effective view");
      }
      units = collectRemovableUnits(this.messages, this.unconsumedResults, this.summaryMessage, {
        anchor: anchorIndex + 1,
        direction: request.scope.direction,
      });
    }
    if (units.length === 0) {
      return fail("not_compacted", "no removable history to summarize");
    }
    // 手动压缩有独立的摘要失败配额：一次手动操作最多两次失败，不消耗也不清零业务的 Run 配额。
    const savedFailures = this.runSummaryFailures;
    this.runSummaryFailures = 0;
    let committed = false;
    try {
      committed = await this.compactHistory(this.currentTools, 0, 0, {
        manual: {
          ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
          ...(request.scope === undefined ? {} : { scope: request.scope }),
        },
      });
    } catch (error) {
      // 取消不是压缩失败：明确返回 `cancelled`，且此时一定没有提交新边界。
      this.runSummaryFailures = savedFailures;
      if (this.host.isCancelled()) {
        return fail("cancelled", this.lastCompactionError || describeError(error));
      }
      return fail("failed", describeError(error));
    }
    this.runSummaryFailures = savedFailures;
    if (!committed) {
      // 摘要请求失败、输入装不下、候选没有净收益、被取消 —— 原因都在 `lastCompactionError`。
      const reason = this.lastCompactionError || "compaction did not produce a smaller effective view";
      const status = reason.startsWith("cancelled") || this.host.isCancelled() ? "cancelled" : "not_compacted";
      return fail(status, reason);
    }
    const postTokens = this.sizeFromBytes(this.measureBytes(this.currentTools));
    return {
      status: "compacted",
      reason: request.scope === undefined
        ? "summarized the whole effective history"
        : request.scope.direction === "up_to"
          ? "summarized the history before the anchor"
          : "summarized the history from the anchor",
      preTokens,
      postTokens,
      summaryChars: this.compactedSummary.length,
      ...(this.summaryIdentity === undefined ? {} : { boundaryUuid: this.summaryIdentity.uuid }),
      summaryRequests: this.sessionSummaryRequests - beforeRequests,
      // 只报这一次操作花掉的辅助请求，不是整个会话的累计。
      usage: {
        reported: this.compactionUsage.reported - beforeUsage.reported,
        promptTokens: this.compactionUsage.promptTokens - beforeUsage.promptTokens,
        completionTokens: this.compactionUsage.completionTokens - beforeUsage.completionTokens,
        totalTokens: this.compactionUsage.totalTokens - beforeUsage.totalTokens,
        unknown: this.compactionUsage.unknown - beforeUsage.unknown,
      },
    };
  }

  /**
   * 每次真实业务请求前的统一准入：测量 → 裁剪 → 总结 → 再测量。
   *
   * 顺序是有讲究的，按「花不花钱」排：
   *   1. 工具结果 Snip 是确定性的，不花模型钱，先做；
   *   2. 还不够才请模型写摘要（一次辅助请求）；
   *   3. 仍然装不下（超过硬上限）才动最新那批还没被读过的结果 —— 先存档、再给预览。
   * 达到目标就停，不做多余工作；没到触发线就什么都不做，短对话不产生任何额外请求。
   *
   * 瞬态上下文只影响「这一次发什么」，所以先量基础 Transcript、再量请求视图：
   *   - 基础本身已经需要压缩，就照常压基础，再复核瞬态；
   *   - 基础装得下、只是瞬态把它顶过线，直接丢瞬态 —— 记忆不该让普通任务白压一次历史。
   * 瞬态的最终底线是硬上限：真装不下时先丢记忆，再按原有逻辑报窗口不足。
   */
  async prepareRequest(tools: readonly ToolDefinition[]): Promise<number> {
    this.refreshSystemPrompt();
    // 新的逻辑请求 = 新的生命周期。普通网络重试**不会**走到这里（它复用同一份冻结快照），
    // 所以这些标志天然跨越重试；只有新 Step 或溢出重新组装才重置。
    this.beginRequestLifecycle();
    // 每个 Step 只求值一次：同一次 prepare 之后的网络重试不会再取一份记忆或附件。
    this.currentTools = tools;
    this.readTransient();
    this.readAttachments();
    const budget = this.contextBudget();
    const baseBytes = this.measureBytes(tools);
    const viewBytes = this.measureViewBytes(tools);

    // 请求视图还没到压缩线（ok / warn）：直接发，不压缩、不裁剪。
    // 状态判定只走 `budgetLevel()`，避免阈值在这里再写一份。
    if (!atOrAboveCompact(this.sizeFromBytes(viewBytes), budget)) {
      this.noteSentTransient(baseBytes, viewBytes);
      return viewBytes;
    }

    // 基础 Transcript 本身没到压缩线：它不需要压缩。可选附件只要没顶到硬上限就照常发送；
    // 只有真的装不下（blocked）才先丢附件，而不是为了附件去折叠本来能放下的历史。
    if (!atOrAboveCompact(this.sizeFromBytes(baseBytes), budget)) {
      if (budgetLevel(this.sizeFromBytes(viewBytes), budget) !== "blocked") {
        this.noteSentTransient(baseBytes, viewBytes);
        return viewBytes;
      }
      return this.finishRequest(tools, baseBytes, budget);
    }

    // 固定部分已耗尽窗口，裁剪历史与发辅助请求都无济于事。
    if (budget.usesTokens && budgetLevel(estimatePromptTokens(
      requestBytes(this.messages.slice(0, 1), tools), this.calibration), budget) === "blocked") {
      this.lastCompactionError = "system prompt and tool definitions alone exceed the context window";
      throw new Error(this.overflowMessage(tools, this.sizeFromBytes(viewBytes), budget.hardLimit));
    }
    let chars = baseBytes;
    // 先做不花模型钱的 Microcompact；不足门槛或仍不够再交给摘要流程。
    if (await this.microcompactToolResults(tools, budget.target, {
      includeUnconsumed: false,
      bypassMinSavings: false,
    })) {
      chars = this.measureBytes(tools);
      if (!atOrAboveCompact(this.sizeFromBytes(chars), budget)) {
        return this.finishRequest(tools, chars, budget);
      }
    }
    if (await this.compactHistory(tools, budget.target, this.host.recordCompactBoundary === undefined ? KEEP_RECENT_STEPS : 0)) {
      chars = this.measureBytes(tools);
    }

    // 只有完整结果已经装不进窗口时，才允许触发 Microcompact 的应急裁剪：
    // 保护最近调用与未消费结果让位于「这次请求至少要能发出去」，但仍先存档再替换。
    if (budgetLevel(this.sizeFromBytes(chars), budget) === "blocked" &&
      await this.microcompactToolResults(tools, budget.target, {
        includeUnconsumed: true,
        bypassMinSavings: true,
      })) {
      chars = this.measureBytes(tools);
    }
    return this.finishRequest(tools, chars, budget);
  }

  /**
   * 压缩做完后的最后一次复核：请求视图是否还顶过硬上限。
   *
   * 到这一步基础 Transcript 已经按自己的需要压过了，所以如果只剩瞬态导致超限，
   * 就丢掉瞬态（记忆是最后让步的一方）。丢完基础仍然超限，才抛原有的窗口错误。
   */
  private finishRequest(
    tools: readonly ToolDefinition[],
    baseBytes: number,
    budget: WindowBudget,
  ): number {
    let viewBytes = this.measureViewBytes(tools);
    let size = this.sizeFromBytes(viewBytes);
    // 可选附件和瞬态是最后让步的一方：基础历史已经压过，仍然超限就先丢它们。
    if (budgetLevel(size, budget) === "blocked") {
      this.dropOptionalAttachments();
      viewBytes = this.measureViewBytes(tools);
      size = this.sizeFromBytes(viewBytes);
    }
    if (this.pendingTransient !== undefined && budgetLevel(size, budget) === "blocked") {
      this.dropPendingTransient();
      viewBytes = this.measureViewBytes(tools);
      size = this.sizeFromBytes(viewBytes);
    }
    if ((budget.usesTokens || this.pendingAttachments !== undefined) && budgetLevel(size, budget) === "blocked") {
      throw new Error(this.overflowMessage(tools, size, budget.hardLimit));
    }
    this.noteSentTransient(baseBytes, viewBytes);
    return viewBytes;
  }

  /**
   * 「装不下」时的错误文案：说清是多少、大在哪、能怎么办。
   *
   * 明确写成估算值：token 数来自字符量换算，不是分词结果。但压缩已经无路可走，
   * 与其发一个必然被拒的请求、白花一次钱，不如让调用方现在就看见原因。
   */
  private overflowMessage(tools: readonly ToolDefinition[], size: number, limit: number): string {
    const toolsChars = requestBytes([], tools);
    const systemChars = this.messages[0] === undefined ? 0 : JSON.stringify(this.messages[0]).length;
    const conversationChars = Math.max(0, this.measureBytes(tools) - toolsChars - systemChars);
    // 只报告本轮仍生效的回填熔断，不把上一轮的原因或模型返回的错误正文拼进提示。
    const advice = this.lastBreakerReason === RAPID_REFILL_ERROR && this.lastCompactionError === RAPID_REFILL_ERROR
      ? RAPID_REFILL_ERROR
      : "Shrink the task, the project instructions, or the tool set, or raise CONTEXT_WINDOW_TOKENS.";
    return `context window is too small for this request: about ${size} tokens (estimated) against a usable ` +
      `budget of ${limit}, and compaction cannot shrink it further ` +
      `(system prompt ${systemChars} chars, tool definitions ${toolsChars} chars, conversation ${conversationChars} chars). ` +
      advice;
  }

  /**
   * 把过大的旧工具结果收口成 Microcompact：规划 → 原文可用性 → 校验 → 写记录 → 切换视图。
   *
   * 与旧 Snip 的差异（都是 D1 的验收点）：
   *   - 正常只选**已完成、已被成功响应消费、工具类型允许**的旧结果；最近 5 个合格调用
   *     与未消费批次受保护。应急/溢出路径才允许动未消费结果（旧 Snip 的显式契约）；
   *     两条路径都不碰仍在等待、清理未确认、状态不明的结果；
   *   - 原文优先复用**会话 JSONL 里已经持久化的记录**，只有没有持久记录的结果才另写一份
   *     外部存档（放在会话自己的 artifacts 目录）；无论哪种来源，引用必须先确认可读，
   *     否则这条候选不替换；
   *   - 净收益按**整份请求序列化后的体积差**算（system + 全部消息 + 工具定义），
   *     预览标记与存档清单开销自然计入；不足最低门槛就不清理，交给后续摘要策略；
   *   - 清理结果写进独立 JSONL 记录并等待确认，确认后才同步切换内存视图；
   *     取消、写入失败、配对不完整都保持原视图。
   *
   * 两刀：先 800 字符，达到目标就停；不够再对同一批结果切到 240。第二刀**从完整原文**
   * 重新生成（本批次还持有原文），不从上一份预览上再剪一刀 —— 预览套预览会把省略量写乱，
   * 而且真正省下的空间远小于两次标记之和。应急路径遇到以前清理过的结果时，内存里只剩预览，
   * 这时按引用把完整原文读回来再切；读不回来就不动它。
   */
  private async microcompactToolResults(
    tools: readonly ToolDefinition[],
    target: number,
    options: { includeUnconsumed: boolean; bypassMinSavings: boolean },
  ): Promise<boolean> {
    const budget = this.contextBudget();
    this.currentTools = tools;
    const baseBytes = this.measureBytes(tools);
    if (this.sizeFromBytes(baseBytes) <= target) return false;

    const candidates = this.microcompactCandidates(options.includeUnconsumed);
    if (candidates.length === 0) {
      this.lastMicrocompactError = "no eligible consumed tool results";
      return false;
    }

    /** 规划开始时的历史版本；提交前用它确认这期间没有追加新消息。 */
    const baselineMessages = this.messages.length;
    const initialSystem = String(this.messages[0]?.content ?? "");
    /** 本次规划的替换：完整原文留在 `original` 里，第二刀据此重新生成，不剪预览。 */
    const planned = new Map<Message, {
      candidate: MicrocompactCandidate;
      ref: ContextArchiveRef;
      original: string;
      preview: string;
    }>();
    /** 这次新写的外部存档（没有持久记录的结果）；提交前一个都不能删。 */
    const newRefs: ContextArchiveRef[] = [];
    /** 本次新存档里需要出现在 system 清单中的那些（引用 JSONL 记录的不重复列）。 */
    const externalRefs: ContextArchiveRef[] = [];
    let pendingSystem = initialSystem;
    /** 磁盘上是否已经有引用这些存档的记录；只有它为真时才禁止回滚。 */
    let recordCommitted = false;
    /** 内存视图是否已经切过去；没有记录器时它是这些存档唯一的引用者。 */
    let viewCommitted = false;

    // 收益换算：有窗口按当前密度估 Token，字符兼容路径按字符差。
    const unitsOf = (bytes: number, chars: number): number =>
      budget.usesTokens ? sizeInBudget(bytes, budget, this.calibration) : chars;
    const baselineChars = this.measureChars(tools);
    // 绝对体积优先用同前缀锚点（真实用量），新增/减少的差量才按密度估 ——
    // 与 `sizeFromBytes()` 同一口径，否则「现在多大」和「省了多少」会各用一把尺子。
    const baselineUnits = this.sizeFromBytes(baseBytes);
    /** 按当前规划拼出一份「如果提交会发什么」的完整请求体积；净收益只认这一个口径。 */
    const snapshot = (): { bytes: number; chars: number; units: number } => {
      const view = this.messages.map((message) => {
        const entry = planned.get(message);
        return entry === undefined ? message : { ...message, content: entry.preview };
      });
      view[0] = { ...view[0]!, content: pendingSystem };
      const bytes = requestBytes(view, tools);
      const chars = requestChars(view, tools);
      // 字符预算直接按完整请求的字符数比较；Token 预算用锚点绝对值减密度估出的差量。
      const units = budget.usesTokens
        ? baselineUnits - unitsOf(baseBytes - bytes, baselineChars - chars)
        : chars;
      return { bytes, chars, units };
    };

    try {
      // 第一刀：从最旧的可清理结果开始，按实际请求体积决定何时停。
      for (const candidate of candidates) {
        if (planned.size > 0 && snapshot().units <= target) break;
        // 已经是预览的正文不再进入第一刀：它不含完整原文，再剪只会嵌套标记、写乱省略量。
        if (candidate.alreadyCleared) continue;
        const original = String(candidate.message.content ?? "");
        // 剪完几乎不省空间的结果不值得动：多一条噪声，少一份可读性。
        if (original.length <= TOOL_RESULT_SNIP_CHARS + TOOL_RESULT_SNIP_MARGIN) continue;
        this.host.checkCancelled();
        const resolved = await this.resolveSource(candidate, original, newRefs);
        if (resolved === undefined) continue;
        const ref = resolved.ref;
        const preview = compactText(original, TOOL_RESULT_SNIP_CHARS, sourceLabel(ref));
        const previous = planned.get(candidate.message);
        planned.set(candidate.message, { candidate, ref, original, preview });
        if (resolved.external && previous === undefined) externalRefs.push(ref);
        pendingSystem = this.composeSystemPrompt(externalRefs);
        // 净收益为负说明这条替换比它省下的还贵（例如存档清单比原文增量还大）：
        // 撤掉它，继续看后面更值得清的结果。
        if (snapshot().units >= baselineUnits) {
          planned.delete(candidate.message);
          if (resolved.external) {
            externalRefs.splice(externalRefs.lastIndexOf(ref), 1);
            pendingSystem = this.composeSystemPrompt(externalRefs);
          }
        }
      }

      // 第二刀：只作用于本次第一刀产出的预览，并且**从完整原文**重新生成。
      if (planned.size > 0 && snapshot().units > target) {
        for (const [message, entry] of planned) {
          if (snapshot().units <= target) break;
          if (entry.original.length <= TOOL_RESULT_EMERGENCY_CHARS + TOOL_RESULT_SNIP_MARGIN) continue;
          const preview = compactText(entry.original, TOOL_RESULT_EMERGENCY_CHARS, sourceLabel(entry.ref));
          planned.set(message, { ...entry, preview });
        }
      }

      // 应急路径的第二刀还会碰到**以前就清理过**的预览（恢复回来的、或上一轮提交的）。
      // 内存里只有预览，完整原文不在手上 —— 这时按引用把原文读回来重新生成，
      // 而不是在预览上再剪一刀：预览套预览会把省略量写乱，真正省下的也远小于两个标记之和。
      if (options.includeUnconsumed && snapshot().units > target) {
        for (const candidate of candidates) {
          if (snapshot().units <= target) break;
          if (!candidate.alreadyCleared || candidate.ref === undefined) continue;
          if (planned.has(candidate.message)) continue;
          const original = await this.readReferencedOriginal(candidate.ref);
          if (original === undefined) continue;
          if (original.length <= TOOL_RESULT_EMERGENCY_CHARS + TOOL_RESULT_SNIP_MARGIN) continue;
          this.host.checkCancelled();
          const preview = compactText(original, TOOL_RESULT_EMERGENCY_CHARS, sourceLabel(candidate.ref));
          planned.set(candidate.message, { candidate, ref: candidate.ref, original, preview });
        }
      }

      const final = snapshot();
      const savings = baselineUnits - final.units;
      if (planned.size === 0 || final.bytes >= baseBytes || savings <= 0) {
        // 这里必须说清是哪种「没有收益」：候选太小、或者预览省下的还不如存档清单多。
        // 两种情况都不该动稳定前缀，但排查时要知道是哪一种。
        this.lastMicrocompactError = "no tool result had positive net savings after reference overhead";
        return false;
      }
      const minimum = options.bypassMinSavings ? 0 : minMicrocompactSavings(budget.usable);
      if (savings < minimum) {
        // 不足门槛就不动：破坏稳定前缀只为省一点，缓存和可读性都不划算。
        this.lastMicrocompactError = `net savings ${savings} below minimum ${minimum}`;
        return false;
      }
      if (!hasCompleteToolPairs(this.messages)) {
        this.lastMicrocompactError = "candidate breaks a tool call / result pair";
        return false;
      }

      const ordered: Array<{ candidate: MicrocompactCandidate; ref: ContextArchiveRef; preview: string }> = [];
      for (const candidate of candidates) {
        const entry = planned.get(candidate.message);
        if (entry !== undefined) ordered.push({ candidate, ref: entry.ref, preview: entry.preview });
      }

      // 提交前最后一次检查：取消与历史版本。规划期间可能已经取消，或历史被追加过 ——
      // 那时这次规划描述的是另一版视图，不能拿它去写记录。
      this.host.checkCancelled();
      if (this.messages.length !== baselineMessages) {
        this.lastMicrocompactError = "history changed while planning microcompact";
        return false;
      }

      // 先写 JSONL 并等待确认：记录没落盘，内存视图就不能动。
      if (this.host.recordMicrocompact !== undefined) {
        const clearedResults: SessionClearedResult[] = [];
        for (const item of ordered) {
          const resultUuid = item.candidate.resultUuid;
          if (resultUuid === undefined) {
            // 候选筛选已经排除这种情况；留一条明确出口，不能写一条没有身份的记录。
            this.lastMicrocompactError = "candidate has no persisted result UUID";
            return false;
          }
          clearedResults.push({
            resultUuid,
            replacement: item.preview,
            sourceRef: {
              path: item.ref.path,
              chars: item.candidate.originalChars,
              ...(item.ref.recordUuid === undefined ? {} : { recordUuid: item.ref.recordUuid }),
            },
          });
        }
        try {
          await this.host.recordMicrocompact({ activeBoundaryUuid: this.host.activeBoundaryUuid?.() ?? null, clearedResults });
        } catch (error) {
          if (error instanceof SessionCommitUncertainError) {
            // 记录可能已经进了文件：此时删掉它引用的存档就会留下悬空引用。
            // 停止继续写入，把判断交给下一次恢复扫描（它只会应用磁盘上真实存在的记录）。
            recordCommitted = true;
          }
          throw error;
        }
        // 记录已经确认：从这一行起，新写的存档都可能有引用者，不能回滚。
        recordCommitted = true;
      }

      // 提交块：登记存档 → 替换消息正文 → 更新 system 清单。
      // 只有 rememberArchive() 的 push 可能被宿主注入异常；它排在前面，失败时把登记
      // 恢复到提交前。记录已经落盘，所以**不删除**这些存档 —— 恢复时会按记录重新建立引用。
      const beforeArchived = [...this.archivedOriginals];
      const beforeCount = this.archiveCount;
      try {
        for (const ref of externalRefs) this.rememberArchive(ref);
        for (const item of ordered) {
          this.prunedSources.set(item.candidate.message, item.ref);
          item.candidate.message.content = item.preview;
        }
        this.messages[0]!.content = pendingSystem;
        this.microcompactions++;
        this.microcompactedResults += ordered.length;
        this.microcompactedBytes += final.bytes >= baseBytes ? 0 : baseBytes - final.bytes;
        this.lastMicrocompactError = "";
        viewCommitted = true;
      } catch (error) {
        this.archivedOriginals.splice(0, this.archivedOriginals.length, ...beforeArchived);
        this.archiveCount = beforeCount;
        if (recordCommitted) {
          // 记录已提交但视图没切过去：内存与磁盘暂时不一致，继续写会让两边越来越远。
          // 停止这个会话的后续写入，由恢复扫描按磁盘记录重建；存档一个都不能删。
          throw new SessionCommitUncertainError(
            `microcompact record was committed but the in-memory view could not be updated: ${describeError(error)}`,
            error,
          );
        }
        // 没有记录器时磁盘上没有引用者：这次新写的存档可以安全回滚。
        throw error;
      }
      return true;
    } finally {
      // 没提交：这次写的存档都没有引用者，全部回滚。
      // 记录已确认、或提交状态未知、或内存视图已经采用：它们可能被引用，一个都不能删。
      if (!recordCommitted && !viewCommitted) {
        for (const ref of newRefs) await this.archive.discard(ref);
      }
    }
  }

  /**
   * 一条候选的原文引用从哪来。
   *
   * 优先复用会话 JSONL 里已经持久化的那条记录：原文本来就在磁盘上，再复制一份既浪费空间，
   * 又可能在恢复时对不上。只有没有持久记录的结果才另写一份外部存档，放在会话自己的
   * artifacts 目录下 —— 引用路径跟着会话走，而不是散落在全局临时目录。
   */
  private async resolveSource(
    candidate: MicrocompactCandidate,
    original: string,
    newRefs: ContextArchiveRef[],
  ): Promise<{ ref: ContextArchiveRef; external: boolean } | undefined> {
    const located = candidate.resultUuid === undefined
      ? undefined
      : this.host.locateToolResult?.(candidate.resultUuid);
    if (located !== undefined) {
      return {
        ref: {
          id: located.path,
          path: located.path,
          chars: located.chars,
          recordUuid: candidate.resultUuid,
        },
        external: false,
      };
    }
    let ref: ContextArchiveRef;
    try {
      ref = await this.archive.save("tool", candidate.key, original);
    } catch (error) {
      // 存档失败 = 这份原文没有第二份。宁可让它继续占地方，也不能只留预览。
      this.archiveFailures++;
      this.lastCompactionError = `archive failed: ${describeError(error)}`;
      this.lastMicrocompactError = `archive failed: ${describeError(error)}`;
      return undefined;
    }
    newRefs.push(ref);
    // 文件已经落盘，从这一行起它归这次调用负责：取消也要回滚它（finally 负责）。
    // 取消不是存档失败，不能计进 archiveFailures —— 所以这一句放在 try 外面。
    this.host.checkCancelled();
    return { ref, external: true };
  }

  /**
   * 按已有引用把**完整原文**读回来；读不回来就返回 undefined。
   *
   * 只给应急路径用：内存里的正文已经是预览，要在它之上再剪就必须先拿回原文。
   * 两种引用都支持 —— 会话 JSONL 记录按 UUID 找那一行，外部存档直接读文件；
   * 读到的长度必须与引用声明的 `chars` 一致，否则引用已经指向了别的内容。
   */
  private async readReferencedOriginal(ref: ContextArchiveRef): Promise<string | undefined> {
    try {
      const text = await readFile(ref.path, "utf8");
      if (ref.recordUuid === undefined) {
        return text.length === ref.chars ? text : undefined;
      }
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        // 单行坏掉（例如崩溃留下的半行）只跳过这一行，不能连累更早的合法记录。
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(record) || record.uuid !== ref.recordUuid) continue;
        const message = isRecord(record.message) ? record.message : undefined;
        const content = message?.content;
        if (typeof content !== "string") return undefined;
        return content.length === ref.chars ? content : undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 收集普通或应急微压缩候选。
   *
   * 普通路径只认结构化事实：完成、未失败、工具类型允许、已被成功响应消费，
   * 并保护最近 5 个合格调用。应急路径（明确溢出/硬上限）沿用旧 Snip 的契约：
   * 任何工具结果都可裁，不受最近 5 个与未消费保护 —— 否则请求根本发不出去。
   *
   * 两条路径都不碰这三类：仍在有效等待的结果（内容还会变）、清理未确认的结果
   * （它本身就不是可信输出）、状态不明的结果（不知道跑没跑完）。这类判断只认结构化事实，
   * 不从结果正文猜。
   */
  private microcompactCandidates(includeUnconsumed: boolean): MicrocompactCandidate[] {
    const requiresRecord = this.host.recordMicrocompact !== undefined;
    const eligible: MicrocompactCandidate[] = [];
    for (const message of this.messages) {
      if (message.role !== "tool") continue;
      const state = this.toolResultState.get(message);
      if (state?.waiting === true || state?.cleanupUnverified === true) continue;
      if (state !== undefined && state.state === "unknown") continue;
      if (!includeUnconsumed) {
        if (state === undefined || state.state !== "completed" || state.isError) continue;
        if (!MICROCOMPACT_TOOL_NAMES.has(state.toolName)) continue;
        if (this.unconsumedResults.has(message)) continue;
      }
      const resultUuid = state?.identity.uuid;
      // 没有持久身份的结果无法写成可重放记录；有会话记录时不能假装清理过。
      if (requiresRecord && resultUuid === undefined) continue;
      const ref = this.prunedSources.get(message);
      const contentChars = String(message.content ?? "").length;
      eligible.push({
        message,
        key: message.tool_call_id ?? "result",
        resultUuid,
        ref,
        // 原始正文长度只认记录里的那个数；没有记录时当前正文就是原文。
        originalChars: ref?.chars ?? contentChars,
        // 有原文引用且正文已经变短，说明这条结果此前被清理过：正文不再是完整原文。
        alreadyCleared: ref !== undefined && contentChars < ref.chars,
      });
    }
    if (includeUnconsumed) return eligible;
    // 合格调用按消息顺序排列；最后 5 个是刚跑完、最可能被下一步依赖的。
    return eligible.slice(0, Math.max(0, eligible.length - MICROCOMPACT_KEEP_RECENT_CALLS));
  }

  /**
   * 折叠旧历史：选一段安全范围 → 确认原文可恢复 → 让模型写一份合并摘要 → 验证 → 一次性替换。
   *
   * 任何一步不成立都返回 false 并保持原上下文不变：摘要失败、取消、原文不可读、
   * 候选不合法、没有实际缩小 —— 全都是「这次不压」，不是「压一半」。
   * 设计文档 §10 把这条写成了硬要求：模型没写出合格摘要，就不能提交一份替换它的东西。
   *
   * 两条提交路径共用同一个候选验证与替换点：
   *   - **持久化 Auto**（有会话记录器、只处理旧的组）：摘要全部可安全移除的历史，写 `compact_boundary`；
   *   - **内存兼容**（无记录器）：保留最近若干已完成批次/摘要继续在内存里替换，
   *     没有记录器时才把原文另存外部存档。非溢出路径**保留原有字符预算语义**：
   *     只移除足够达到目标、且值得为它写摘要的段落，不把纯放大窗口不足拖字数的任务也全量摘要。
   *
   * 摘要落在 system 之后的一条 user 消息里，不是拼进 system：它替换的是历史，
   * 指令等级必须留在数据那一档（设计文档 §8.4）。
   *
   * `keepRecentSteps` 只对字符兼容路径生效：当前轮里保留不动的已完成批次数；溢出恢复时传 0，压得更狠。
   * Reactive 恢复走的是同一个语义摘要流程，并明确写 `trigger=reactive`；模型写不出摘要就明确失败，
   * 不把确定性折叠冒充语义摘要（原文仍有 Microcompact 存档与 JSONL 可定位）。
   */
  private async compactHistory(
    tools: readonly ToolDefinition[],
    target: number,
    keepRecentSteps: number,
    options: { trigger?: "reactive"; manual?: { instructions?: string; scope?: CompactScope } } = {},
  ): Promise<boolean> {
    const manual = options.manual;
    const reactive = options.trigger === "reactive";
    // 连续失败与快速回填共用一份 Run 内状态，只对 Auto/Reactive 的语义摘要生效。
    // 手动压缩有独立配额，不消耗也不清零这两个 guard；取消、无可压缩内容、未达压缩线
    // 都不会走到这里，因此不会被误记成失败。
    let prospectiveRapidRefills = 0;
    if (manual === undefined) {
      if (this.runSummaryFailures >= MAX_SUMMARY_FAILURES_PER_RUN) {
        this.lastCompactionError = "failure_breaker_open: too many consecutive compaction failures in this run";
        this.lastBreakerReason = this.lastCompactionError;
        return false;
      }
      if (this.lastCompactBoundaryId !== null && this.turnsSinceCompact < RAPID_REFILL_LIMIT) {
        prospectiveRapidRefills = this.consecutiveRapidRefills + 1;
        if (prospectiveRapidRefills >= RAPID_REFILL_LIMIT) {
          this.lastCompactionError = RAPID_REFILL_ERROR;
          this.lastBreakerReason = this.lastCompactionError;
          return false;
        }
      }
    }
    const canAskModel = this.runSummaryFailures < MAX_SUMMARY_FAILURES_PER_RUN && this.host.canSummarize();
    // 熔断/预算不允许摘要时直接放弃：不靠确定性折叠冒充语义压缩。
    if (!canAskModel) return false;
    const units = collectRemovableUnits(this.messages, this.unconsumedResults, this.summaryMessage);
    if (units.length === 0) return false;

    const stepStarts = units.filter((unit) => unit.kind === "step").map((unit) => unit.start);
    const keep = new Set(stepStarts.slice(Math.max(0, stepStarts.length - keepRecentSteps)));

    // 全量 Auto 需要同时能写边界、能核对持久身份；只给一半的记录器不构成持久化会话。
    const full = this.host.recordCompactBoundary !== undefined && this.host.compactState !== undefined;
    // 部分压缩的摘要插在**被总结段起点**：
    //   - `up_to` 总结锚点之前 → 摘要从第 1 条开始，即 `summaryInsertAt = 0`；
    //   - `from` 保留锚点及其之前 → 摘要紧接保留前缀，即锚点的下标。
    // 不能把 from 的摘要放在更靠后的第一个可移除组：锚点和之间的非候选消息会留在摘要**前**，
    // 变成「摘要夹在历史中间」的形状，恢复时无法解释。
    // 整段 / up_to 压缩的摘要紧跟 system，所以初始为 1（this.messages 里 system 的下标是 0）。
    let summaryInsertAt = 1;
    let scopeAnchor: number | undefined;
    let scope: CompactScope | undefined;
    if (manual !== undefined && manual.scope !== undefined) {
      const state = this.host.compactState?.();
      // 范围锚点必须能落到当前有效视图里的**真实消息**：没有持久身份时无法证明
      // 「用户选中的那条」在提交时仍然存在，宁可明确拒绝，也不按一个可能已经变化的下标去压。
      const anchorIndex = state === undefined ? -1 : state.messageUuids.indexOf(manual.scope.anchorUuid);
      // messageUuids 只含 system 之后的消息，this.messages[i] 对应 messageUuids[i - 1]。
      const anchorMessage = anchorIndex < 0 ? undefined : this.messages[anchorIndex + 1];
      // 摘要承载消息是对派生结果的包装，不是可选锚点：对它再压一次没有可解释的语义。
      if (anchorMessage === undefined || isCompactSummaryMessage(anchorMessage)) {
        this.lastCompactionError = "compaction anchor is not a message in the current effective view";
        return false;
      }
      if (manual.scope.direction === "from" && anchorIndex + 1 >= this.messages.length - 1) {
        this.lastCompactionError =
          "from-compaction needs history after the anchor; the anchor is already the latest message";
        return false;
      }
      scopeAnchor = anchorIndex + 1;
      scope = manual.scope;
      if (scope.direction === "from") summaryInsertAt = scopeAnchor;
    }
    const budget = this.contextBudget();
    let chars = this.measureBytes(tools);
    let removedChars = 0;
    const selected: RemovableUnit[] = [];
    for (const unit of units) {
      if (keep.has(unit.start)) continue;
      // 只选整体落在被总结一侧的段；锚点与保留侧原样留下。范围判断用下标做，
      // 但下标是由稳定 UUID 解析出来的，锚点失效时上面已经拒绝。
      if (scope !== undefined) {
        if (scope.direction === "up_to" ? unit.end > scopeAnchor! : unit.start < scopeAnchor!) continue;
      }
      // 两个停止条件都要满足才停：已经压到目标线，**并且**这一段大到值得为它写摘要。
      // 只满足前一条时继续多折一段 —— 反正摘要钱已经要花了，折少了等于白花。
      // 手动压缩是显式维护操作：不要求达到压缩线，历史有足量内容即可压。
      if (!full && !manual && this.sizeFromBytes(chars) <= target && removedChars >= MIN_SUMMARY_WORTH_CHARS) break;
      const size = unitChars(this.messages, unit);
      chars -= size;
      removedChars += size;
      selected.push(unit);
    }
    if (selected.length === 0) return false;
    if (removedChars < MIN_SUMMARY_WORTH_CHARS) {
      // 可折的东西太少：摘要比原文还长，压缩只会让请求变大。明确记下原因，不要白请一次模型。
      this.lastCompactionError =
        `removable history is too small to summarize (${removedChars} chars, minimum ${MIN_SUMMARY_WORTH_CHARS})`;
      return false;
    }

    const removedIndexes = new Set<number>();
    for (const unit of selected) {
      for (let index = unit.start; index < unit.end; index++) removedIndexes.add(index);
    }
    // 摘要承载消息本身不是用户轮次，也不在可移除段里。被总结一侧的旧摘要必须一起并入新摘要：
    // 它们描述的历史正好在这次替换范围内，留着就会在新视图里出现两份摘要。
    //   - 整段压缩：所有旧摘要都在被总结侧，全部合并；
    //   - `up_to`：锚点之前的旧摘要合并，锚点之后（保留段）的保持原样；
    //   - `from`：锚点**之后**的旧摘要合并，锚点之前（保留前缀）的保持原样。
    const summarizedSummaryIndexes: number[] = [];
    let previousSummary = "";
    for (let index = 1; index < this.messages.length; index++) {
      const message = this.messages[index]!;
      if (!isCompactSummaryMessage(message)) continue;
      const onSummarizedSide = scope === undefined ||
        (scope.direction === "up_to" ? index < scopeAnchor! : index >= scopeAnchor!);
      if (!onSummarizedSide) continue;
      summarizedSummaryIndexes.push(index);
      const text = compactSummaryText(message) ?? "";
      previousSummary = previousSummary === "" ? text : `${previousSummary}\n${text}`;
    }
    const removeIndexes = new Set(removedIndexes);
    for (const index of summarizedSummaryIndexes) removeIndexes.add(index);
    // `from` 的摘要必须正好落在被替换段起点：候选只能整组取舍，锚点若落在某个组中间，
    // 覆盖段就会从更靠后的位置开始，写出「保留、摘要、保留、覆盖」这种恢复会整条拒绝的形状
    // —— 内存视图换了、磁盘视图没换，跨进程恢复会得到另一份历史。组之间也可能有不能动的
    // 当前任务，覆盖段不连续时同样表达不出来。宁可在花摘要请求之前明确拒绝，也不静默挪动范围。
    // `up_to` 不需要这条：摘要在最前面，被覆盖段即使不连续也能用一条边界表达。
    if (scope !== undefined && scope.direction === "from") {
      const coveredList = [...removeIndexes].sort((left, right) => left - right);
      const first = coveredList[0]!;
      const last = coveredList[coveredList.length - 1]!;
      if (first !== scopeAnchor || last - first + 1 !== coveredList.length) {
        this.lastCompactionError =
          "from-compaction anchor must start one complete removable segment; choose a turn or tool-batch boundary";
        return false;
      }
    }
    const removed = this.messages.filter((_, index) => removeIndexes.has(index));
    /** 规划开始时的磁盘身份；摘要请求期间历史变了就不能拿旧候选提交。 */
    const plannedIdentity = this.host.recordCompactBoundary === undefined ? undefined : this.host.compactState?.();
    // 正常 Auto Compact 不做语义替换；走到这里说明本次规划已描述另一版历史，直接放弃。
    if (plannedIdentity !== undefined && (plannedIdentity.messageCount !== this.messages.length - 1 ||
        plannedIdentity.activeBoundaryUuid !== (this.summaryIdentity?.uuid ?? null))) {
      this.lastCompactionError = "compact boundary source view changed before planning";
      return false;
    }

    // 原文先落盘
    const groups = selected.map((unit) => formatSummaryGroup(this.messages.slice(unit.start, unit.end)));
    // 当前真实任务是唯一不会被摘要替换、又值得作为交接背景的消息；
    // 保留的未消费批次不塞进辅助请求，否则它自己就可能撑爆摘要窗口。
    const currentTask = this.messages.findLast((message) =>
      message.role === "user" && !isCompactSummaryMessage(message));
    const keptContext = currentTask === undefined ? "" : formatSummaryGroup([currentTask]);

    // 原文先落盘：摘要可能漏，存档不能漏。存不下就不提交依赖它的有损替换。
    const sourceFile = this.host.compactSourceFile;
    let ref: ContextArchiveRef | undefined;
    try {
      if (sourceFile === undefined) {
        ref = await this.archive.save("history", `history-${this.compactions + 1}`, JSON.stringify(removed, null, 2));
      } else {
        await access(sourceFile, constants.R_OK);
      }
    } catch (error) {
      this.archiveFailures++;
      this.lastCompactionError = `archive failed: ${describeError(error)}`;
      return false;
    }

    // 从这里到提交完成，任何一条路径不成立，这份刚写的存档都没有引用者 —— 既不在 system 的清单里，
    // 也没有任何消息指向它。留着它就是一份没人发现、却含完整历史（可能有密钥与源码）的孤儿文件，
    // 所以「没提交就回滚」。`committed` 只在提交块的最后一行置位：它之前的每一条 return / throw
    // 都会走 finally 把文件删掉。
    let committed = false;
    /** 边界已写盘时，即使内存切换失败也不能把这次存档当孤儿删除。 */
    let recordCommitted = false;
    try {
      // 摘要长度跟着被替换内容走：要求它不超过原文的一半，压缩才一定真的变小。
      const summaryBudget = Math.max(1_000, Math.min(MAX_SUMMARY_CHARS, Math.floor(removedChars / 2)));
      const source = sourceFile ?? ref!.path;
      const result = canAskModel
        ? await this.summarizeRemoved(source, summaryBudget, groups, keptContext, previousSummary, manual?.instructions ?? "")
        : undefined;
      // 没有合格摘要就整次放弃。折叠预览会冒充语义摘要，也让恢复后的视图与 JSONL 边界对不上。
      const nextSummary = result?.text;
      if (nextSummary === undefined) return false;

      this.host.checkCancelled();
      // 清单和历史组成同一个候选，验证通过之前没有会话状态需要回滚。
      const candidate = this.messages.filter((_, index) => !removeIndexes.has(index));
      candidate[0] = { ...candidate[0]!, content: this.composeSystemPrompt(ref === undefined ? [] : [ref], sourceFile !== undefined) };
      // 摘要以 user 角色承载：它替换的是历史，不是系统规则。
      // 位置规则只有一条：放在被替换段的起点（`summaryInsertAt`）。整段 / up_to 从第 1 条开始，
      // 所以紧跟 system；`from` 保留前缀，摘要落在锚点之后。这样新视图里不会再出现
      // 第二份描述同一段历史的摘要。
      const summaryMessage: Message = compactSummaryMessage(nextSummary);
      // 候选下标 = 原视图下标减去它前面被移除的消息数（system 永远保留，只算 1 之后）。
      const removedBefore = (at: number): number => {
        let count = 0;
        for (const index of removeIndexes) if (index < at) count++;
        return count;
      };
      candidate.splice(Math.max(1, summaryInsertAt - removedBefore(summaryInsertAt)), 0, summaryMessage);
      // 先计算候选视图自己的恢复附件，再验证/提交；不等下一次模型响应才补上下文。
      const currentViewBytes = this.measureViewBytes(tools);
      const recoveryLimit = reactive ? target : undefined;
      let nextAttachments = this.recoveryProvider === undefined
        ? this.attachments.effective()
        : this.collectRecovery(candidate, this.baseAttachments, tools, true, this.pendingTransient, recoveryLimit);
      let nextTransient = this.pendingTransient;
      const candidateView = this.viewWithAttachments(candidate, nextAttachments, nextTransient);
      const candidateViewBytes = requestBytes(candidateView, tools);
      // 压缩决策与落盘估算共用同一把固定的尺子：同一决策前后不重读校准密度。
      const scale = estimatorFor({ usesTokens: this.contextBudget().usesTokens, ...(this.calibration === undefined ? {} : { calibration: this.calibration }) });
      const preTokens = scale(currentViewBytes);
      const postTokens = scale(candidateViewBytes);
      // 持久化 Auto 候选必须回到压缩线以下；只有内存压缩的兼容路径保持原有的「净缩小」门槛。
      // 可选附件把候选顶在压缩线之上时先按既有准入把它们丢掉（它们是最后让步的一方），
      // 不能因此拒绝一次本来成立的基础历史压缩 —— 否则每轮都会白花一次摘要请求。
      let acceptedPost = postTokens;
      let rejection = this.verifyCandidate(candidate, candidateViewBytes, currentViewBytes, postTokens, preTokens, full);
      let droppedBase = false;
      if (rejection !== undefined && (nextAttachments.length > 0 || nextTransient !== undefined)) {
        // 预算不足先让可选记忆/文件让步；仍保留真实任务状态，并在实际候选请求上复核。
        const retryAttachments = this.recoveryProvider === undefined ? []
          : this.collectRecovery(candidate, [], tools, true, undefined, recoveryLimit, true);
        const retryBytes = requestBytes(this.viewWithAttachments(candidate, retryAttachments), tools);
        const retryPost = scale(retryBytes);
        const retryRejection = this.verifyCandidate(candidate, retryBytes, currentViewBytes, retryPost, preTokens, full);
        if (retryRejection === undefined) {
          acceptedPost = retryPost;
          rejection = undefined;
          nextAttachments = retryAttachments;
          nextTransient = undefined;
          droppedBase = true;
        }
      }
      if (rejection !== undefined) {
        this.recordSummaryFailure(rejection);
        return false;
      }
      // 摘要请求和候选验证都过了：先写完整边界并等待确认，再切换内存视图。
      // 覆盖下标相对 system 之后的消息数组；Session 用自己真实的记录 UUID 生成有序 viewRefs。
      let boundaryUuid: string | undefined;
      // 被合并的旧摘要消息在合并前视图里的下标（它们是边界记录，不是普通消息）。
      const summarizedSummaryViewIndexes = summarizedSummaryIndexes.map((index) => index - 1);
      // 走到这里的摘要一定来自模型：确定性折叠在持久会话里根本不会发生。
      if (this.host.recordCompactBoundary !== undefined && plannedIdentity !== undefined) {
        const covered = new Set<number>();
        // 候选里新建的摘要不属于被覆盖的原始视图，所以 covered 要用**合并前**的
        // removedIndexes（普通消息）加被合并的旧摘要。用去掉摘要后的集合会让
        // 「up_to 合并旧摘要」漏记那条旧摘要，恢复时同时出现两份摘要。
        for (const index of removedIndexes) {
          if (index > 0) covered.add(index - 1);
        }
        for (const index of summarizedSummaryViewIndexes) covered.add(index);
        const coveredIndexes = [...covered].sort((left, right) => left - right);
        const omittedIndexes = selected.slice(0, result?.omittedGroups ?? 0).flatMap((unit) =>
          Array.from({ length: unit.end - unit.start }, (_, offset) => unit.start + offset - 1));
        const attachments = nextAttachments.map((item) => ({
          type: item.type,
          sourceKey: item.sourceKey,
          revision: item.revision,
          chars: utf8Bytes(item.content),
        }));
        this.host.checkCancelled();
        try {
          const recorded = await this.host.recordCompactBoundary({
            trigger: reactive ? "reactive" : manual === undefined ? "auto" : "manual",
            summary: nextSummary,
            preTokens,
            postTokens: acceptedPost,
            coveredIndexes,
            omittedIndexes,
            // 摘要落在被替换段起点：整段/up_to 为 0，from 为保留前缀长度。
            summaryInsertAt: Math.max(0, summaryInsertAt - 1),
            ...(manual?.instructions === undefined ? {} : { userContext: manual.instructions.trim() }),
            ...(scope === undefined ? {} : { scope: { direction: scope.direction, anchorUuid: scope.anchorUuid } }),
            expectedMessageCount: plannedIdentity.messageCount,
            expectedSourceLeafUuid: plannedIdentity.sourceLeafUuid,
            expectedBoundaryUuid: plannedIdentity.activeBoundaryUuid,
            expectedMicrocompactRevision: plannedIdentity.microcompactRevision,
            attachments,
          });
          boundaryUuid = recorded.uuid;
        } catch (error) {
          if (error instanceof SessionCommitUncertainError) recordCommitted = true;
          throw error;
        }
        recordCommitted = true;
      }
      // 提交块：从 rememberArchive() 到 committed = true 之间没有 await、不发请求、不读文件，
      // 只有普通字段赋值和一次 ≤ MAX_ARCHIVE_INDEX 个元素的数组 push。这里只有两种可能：
      //   - push 抛（数组被冻住 / 内存耗尽）：它排在最前面，后面的状态一个都还没动，
      //     finally 看到 committed 仍为 false，把文件删掉 —— 那时它确实没人引用；
      //   - push 成功：剩下的语句都是普通字段赋值，不会抛，所以不存在「已经登记、
      //     却把文件删了」的中间态，也不会留下「messages 已换、旗标还没置」的窗口。
      try {
        if (ref !== undefined) this.rememberArchive(ref);
        this.compactedSummary = nextSummary;
        this.summaryMessage = summaryMessage;
        if (boundaryUuid !== undefined) this.summaryIdentity = { uuid: boundaryUuid, message: summaryMessage };
        this.messages = candidate;
        // 候选提交成功才替换待发附件；失败保留旧有效视图及其来源。
        if (droppedBase) {
          this.dropPendingAttachments();
          this.dropPendingTransient();
          this.baseAttachments = [];
        }
        const previouslyHadAttachments = this.pendingAttachments !== undefined;
        this.attachments.replace(nextAttachments);
        this.pendingAttachments = renderAttachment(this.attachments.effective());
        this.pendingTransient = nextTransient;
        if (!previouslyHadAttachments && this.pendingAttachments !== undefined) this.transientRequests++;
        // 压缩重写了历史：旧锚点描述的是另一份内容，绝对 token 不能再沿用。
        this.anchor.reset();
        this.compactions++;
        // 只有整次替换真正提交了才算「这次摘要成功了」：格式合格但候选被拒（没缩小、
        // 配对断了）仍是一次失败，计数必须留在失败那边，否则配额永远填不满。
        this.runSummaryFailures = 0;
        this.lastBreakerReason = "";
        if (manual === undefined && boundaryUuid !== undefined) {
          // 只有本 Run 内成功提交的语义压缩才建立快速回填链；手动压缩是空闲操作，
          // 不伪造业务 Run，也不重置已结束 Run 的 guard 状态。
          this.lastCompactBoundaryId = boundaryUuid;
          this.consecutiveRapidRefills = prospectiveRapidRefills;
          this.turnsSinceCompact = 0;
        }
        // 成功了就清掉上次的失败原因：诊断字段说的是「现在到底卡在哪」，不是历史。
        this.lastCompactionError = "";
        committed = true;
      } catch (error) {
        if (recordCommitted) {
          throw new SessionCommitUncertainError(
            `compact boundary was committed but the in-memory view could not be updated: ${describeError(error)}`,
            error,
          );
        }
        throw error;
      }
      return true;
    } finally {
      if (ref !== undefined && !committed && !recordCommitted) await this.archive.discard(ref);
    }
  }

  /** 辅助请求失败、摘要不合格和候选被拒都消耗同一份失败配额。 */
  private recordSummaryFailure(reason: string): void {
    this.runSummaryFailures++;
    this.sessionSummaryFailures++;
    this.lastCompactionError = reason;
    if (this.runSummaryFailures >= MAX_SUMMARY_FAILURES_PER_RUN) {
      this.lastBreakerReason =
        `failure_breaker_open: ${MAX_SUMMARY_FAILURES_PER_RUN} consecutive compaction failures in this run; last: ${reason}`;
    }
  }

  /**
   * 发一次摘要请求并校验回复。
   *
   * 计数、取消检查与结构校验只在这里做一次，首发和纠正重试共用，避免两份请求代码走偏。
   * 不合格和请求异常都不在这里记账：失败配额按「一次尝试」记一笔，由调用方决定。
   *
   * `limit` 是这次摘要的硬上限。纠正重试传的仍是首发请求的上限 —— 收紧的只是提示词里
   * 要求的长度，实际能接受多长没有放宽（见 summarizeRemoved）。
   */
  private async requestSummary(
    messages: readonly Message[],
    limit: number,
    maxOutputTokens: number | undefined,
  ): Promise<SummaryReply> {
    this.host.checkCancelled();
    this.summaryRequestsThisRun++;
    this.sessionSummaryRequests++;
    const response = await this.host.summarize(messages, maxOutputTokens);
    // 取消可能发生在摘要请求返回之后：此时不提交、不继续发新请求。
    // 这一句在 try 之外，所以它抛出的取消不会被记成一次「请求失败」。
    this.host.checkCancelled();
    // 辅助请求的 usage 只记在这里：它属于压缩账单，不计入业务 Run 的请求数或 Step。
    if (response.usage === undefined) {
      this.compactionUsage.unknown++;
    } else {
      this.compactionUsage.reported++;
      this.compactionUsage.promptTokens += response.usage.prompt_tokens ?? 0;
      this.compactionUsage.completionTokens += response.usage.completion_tokens ?? 0;
      this.compactionUsage.totalTokens += response.usage.total_tokens;
    }
    const text = (response.message.content ?? "").trim();
    const rejection = validateSummary(text, limit);
    return rejection === undefined ? { text, chars: text.length } : { rejection, chars: text.length };
  }

  /**
   * 一次语义压缩的摘要请求循环：输入装不下和输出过长共用「首发 + 最多三次重试」。
   *
   * 历史按完整消息组从最旧端省略，省略数只增不减；当前任务始终作为只读背景附带。
   * 输出上限同时写进提示词并交给真实请求的 `max_tokens`，不能只靠模型自觉。
   * 任一路径成功就返回摘要与已省略的组数；失败返回 undefined 由调用方记一次。
   * 取消向上抛，不计入摘要失败统计。
   */
  private async summarizeRemoved(
    source: string,
    summaryBudget: number,
    groups: readonly string[],
    keptContext: string,
    previousSummary: string,
    userContext = "",
  ): Promise<{ text: string; omittedGroups: number } | undefined> {
    // 没有持久边界可写的兼容路径才允许截断最新一组；持久化路径只送完整组，
    // 否则边界里的 covered 会把「模型只看了一部分」说成「整组都摘要过」。
    const allowTruncate = this.host.recordCompactBoundary === undefined;
    const previous = previousSummary.trim();
    const budget = this.contextBudget();
    const bytesPerToken = this.calibration?.bytes !== undefined && this.calibration.tokens > 0
      ? this.calibration.bytes / this.calibration.tokens
      : DEFAULT_BYTES_PER_TOKEN;
    // 摘要正文上限：跟着被替换内容走，但不超过「本 Run 预留的输出」与合法九节下限的较大者。
    // 预留为 0 时退回九节结构下限，否则提示词会变成「写满九节但不超过 120 字符」这种自相矛盾。
    const reserveChars = bytesForTokens(this.outputTokenReserve, this.calibration);
    const outputLimit = Math.max(
      MIN_SUMMARY_STRUCTURE_CHARS,
      Math.min(summaryBudget, reserveChars || MIN_SUMMARY_STRUCTURE_CHARS),
    );
    // 输出预算必须真正作用于请求：`outputLimit` 是字符数，按当前密度折成 `max_tokens`。
    // 字符预算路径没有 token 承诺（`maxTranscriptChars` 只约束 transcript），不发 `max_tokens`。
    const maxOutputTokens = budget.usesTokens
      ? Math.max(1, Math.ceil(outputLimit / bytesPerToken))
      : undefined;
    // 输入上限是这次摘要请求的字节预算，与 `fitSummaryGroups()` 的测量同一单位。
    //   - 已知窗口：`hardLimit` 已扣掉业务输出预留，只需再减去「本次输出比预留多出的量」，
    //     不能重复扣一遍 `outputLimit`（否则输出被算两次，小窗口会误判装不下）。
    //   - 未知窗口：没有窗口承诺，不拿 transcript 的字符预算限制辅助请求；沿用兼容上限。
    let inputLimit = budget.usesTokens
      ? Math.max(0, bytesForTokens(budget.hardLimit, this.calibration) -
        Math.max(0, outputLimit - reserveChars))
      : Math.max(SUMMARY_INPUT_MAX_CHARS, this.measureViewBytes(this.currentTools));
    let omittedGroups = 0;
    let outputTarget = outputLimit;
    let corrected = false;
    let failure: string | undefined;
    for (let attempt = 0; attempt < MAX_SUMMARY_REQUESTS_PER_COMPACTION; attempt++) {
      this.host.checkCancelled();
      if (!this.host.canSummarize()) break;
      const messagesFor = (history: string) =>
        buildSummaryMessages(previous, history, outputTarget, keptContext, source, userContext);
      const bytesOf = (history: string) => requestBytes(messagesFor(history), []);
      const fit = fitSummaryGroups(groups, source, omittedGroups, bytesOf, inputLimit, allowTruncate);
      if (fit === undefined) {
        failure ??= "context window is too small for a safe summary with a complete history group";
        break;
      }
      omittedGroups = fit.omittedGroups;
      const history = fit.history;
      const inputBytes = fit.bytes;
      // 摘要输入太短时，写出来的东西只会是猜的；不值得提交。
      if (history.length < MIN_SUMMARY_INPUT_CHARS) {
        failure ??= `context window is too small for a safe summary (${history.length} chars fit for history, ` +
          `minimum ${MIN_SUMMARY_INPUT_CHARS}; a legal summary needs ${outputLimit} chars of output)`;
        // 头尾截断已保留到极限：兼容路径可退一步按完整组发送，让上游给真实结论；
        // 持久化路径不允许截断，直接报失败（覆盖记录不能把截断说成整组摘要过）。
        const truncated = inputLimit < bytesOf(groups[fit.omittedGroups] ?? "");
        if (!allowTruncate || !truncated) break;
        inputLimit = bytesOf(groups[groups.length - 1] ?? "");
        continue;
      }
      let tighter: number;
      try {
        const reply = await this.requestSummary(messagesFor(history), outputLimit, maxOutputTokens);
        if (!("rejection" in reply)) return { text: reply.text, omittedGroups };
        failure = reply.rejection;
        if (!reply.rejection.startsWith("summary is too long (")) break;
        tighter = Math.floor(outputLimit * (outputLimit / reply.chars) * 0.95);
      } catch (error) {
        // 先留下真实失败原因，再判断取消：两者同时发生时，取消照常向上抛，
        // 但诊断里必须还看得到「请求本身为什么坏了」。
        failure = describeError(error);
        this.lastCompactionError = failure;
        // 取消不是摘要失败：向上抛，不计入失败配额。
        this.host.checkCancelled();
        // 上游明确说「输入装不下」：先按已知差额收紧输入上限重试；有界，绝不无限重试。
        if (groups.length > 0 && isContextOverflowError(error)) {
          // 收紧后的上限必须明显低于上一次尝试的真实体积，否则下一次还会被拒。
          // 已知差额优先；没有差额证据时减半（溢出通常远大于 20%）。
          const excess = summaryOverflowExcess(failure);
          const excessBytes = excess === undefined
            ? Math.max(1, Math.ceil(inputBytes * 0.5))
            : bytesForTokens(excess, this.calibration);
          const tightened = Math.max(0, Math.min(inputLimit - 1, inputBytes - Math.max(1, excessBytes)));
          if (tightened < inputLimit) {
            inputLimit = tightened;
            continue;
          }
          // 已经压到 0 还装不下：只能再删一组（至少保留最新一组）。
          const remaining = groups.length - 1 - omittedGroups;
          if (remaining <= 0) break;
          omittedGroups += Math.min(remaining, Math.max(1,
            omittedGroupsForBytes(groups, omittedGroups, inputBytes, inputLimit,
              bytesForTokens(excess ?? 0, this.calibration)) - omittedGroups));
          continue;
        }
        if (!isTruncatedSummary(error)) break;
        tighter = Math.floor(outputLimit * 0.6);
      }
      tighter = Math.max(MIN_SUMMARY_STRUCTURE_CHARS, tighter);
      if (corrected || tighter >= outputTarget) break;
      outputTarget = tighter;
      corrected = true;
    }
    if (failure !== undefined) this.recordSummaryFailure(failure);
    return undefined;
  }

  /**
   * 候选上下文的提交门槛。返回拒绝原因；合格返回 undefined。
   *
   * 结构检查只能证明「没把消息配对弄断」，证明不了「摘要没漏掉关键事实」——
   * 所以还要靠原文存档和长任务回放测试，不能只凭这几条就宣称语义无损。
   */
  private verifyCandidate(
    candidate: readonly Message[],
    viewBytes: number,
    currentBytes: number,
    postSize: number,
    preSize: number,
    auto: boolean,
  ): string | undefined {
    const system = candidate[0];
    if (system?.role !== "system") return "candidate lost its system message";
    if (!hasCompleteToolPairs(candidate.slice(1))) return "candidate breaks a tool call / result pair";
    if (candidate[candidate.length - 1] !== this.messages[this.messages.length - 1]) {
      return "candidate dropped the latest message";
    }
    const currentTask = this.messages.findLast((message) =>
      message.role === "user" && !isCompactSummaryMessage(message));
    if (currentTask !== undefined && !candidate.includes(currentTask)) return "candidate dropped the current task";
    if (viewBytes >= currentBytes || postSize >= preSize) return "compaction did not shrink the request";
    const budget = this.contextBudget();
    if (auto && atOrAboveCompact(postSize, budget)) {
      return "compacted request is still at or above the compaction line";
    }
    return undefined;
  }

  /**
   * 最近一次 Reactive 恢复的诊断：只读；没有发生时 `attempted` 为 false。
   *
   * 记录服务端错误与本地估算的差额、采用的恢复手段、摘要是否真的提交（trigger=reactive），
   * 以及减量后是否成功重发。错误与取消时保留最后原因，不把失败伪装成「无需恢复」。
   */
  get reactiveCompactStats(): {
    attempted: boolean;
    trigger: "reactive" | null;
    reducedBytes: number;
    committed: boolean;
    resent: boolean;
    lastReason: string;
  } {
    return { ...this.reactiveStats };
  }

  /**
   * 上下文超限后的恢复：先丢瞬态、再决定是否压缩历史，并确认请求真的变小了。
   *
   * 不做网络重试、不重跑工具 —— 只是把同一批消息重新装一次。瞬态消息**不重新求值**：
   * 同一个 Step 的重发必须复用同一条，否则模型会看到两份不同的记忆。
   *
   * 服务端已经明确说「装不下」时，本地预算不再是可信的准入依据：本地窗口可能高估了上游容量，
   * 记忆块也可能正是被拒的原因。所以第一步无条件丢掉待发瞬态并重新量基础 Transcript；
   * 只要真的丢过瞬态，就不能再拿本地 limit 当「够小」的证据：服务端实际拒绝的是
   * 「基础 + 瞬态」，保守目标要先扣掉瞬态体积再取本地目标的较小值并留余量；
   * 否则一个巨大的记忆块会把目标抬到接近完整请求。基础落在该目标内才直接重发；
   * 极小基础（小于最小 Transcript 预算）不做无意义的历史压缩，直接重试。
   * 没有瞬态可丢时沿用既有本地准入，不改变纯历史溢出的恢复语义。
   *
   * 返回恢复后实际要发的实测字符数；无法变小时抛出带窗口诊断的错误。
   */
  async recoverFromOverflow(tools: readonly ToolDefinition[], rejectedChars: number, cause: unknown): Promise<number> {
    // 恢复只处理真正的输入窗口超限：配置错误、媒体过大、输出 token 限制等都救不了。
    // 不当成超限时不碰历史；可选内容结算为 dropped，避免生命周期悬空。
    if (!isContextOverflowError(cause)) {
      this.lastCompactionError = "not a context input overflow; no reactive compaction attempted";
      this.finishRequestFailed();
      throw cause;
    }
    const rejectedBytes = this.measureViewBytes(tools);
    this.reactiveStats = {
      attempted: true,
      trigger: "reactive",
      reducedBytes: Math.max(0, rejectedBytes - rejectedChars),
      committed: false,
      resent: false,
      lastReason: describeError(cause),
    };
    const budget = this.contextBudget();
    // 第一步永远是丢掉待发的可选内容并重新量基础：服务端已经拒绝过，记忆不能先逼着历史压缩。
    // 记忆在真实装配里走附件通道（`attachments`），所以两条来源都要看 —— 只看瞬态会让
    // 「服务端拒绝 → 原样再发一遍同样的记忆」成为常态。
    const transientBytes = this.lastTransientChars;
    const previous = this.attachments.effective();
    this.finishRequestFailed();
    const droppedAttachments = this.dropOptionalAttachments(previous);
    if (!droppedAttachments && previous.length > 0) this.attachments.replace(previous);
    const droppedTransient = this.pendingTransient !== undefined || droppedAttachments;
    if (this.pendingTransient !== undefined) this.dropPendingTransient();
    if (droppedTransient) this.transientDisabledForRun = true;
    let chars = this.measureViewBytes(tools);
    // 只扣真正撤下的内容，待办与后台状态仍占用重试窗口。
    const retainedBytes = chars - this.measureBytes(tools);
    const droppedTransientChars = droppedTransient ? Math.max(0, transientBytes - retainedBytes) : 0;
    // 服务端实际拒绝的是「基础 + 瞬态」；先把瞬态体积扣掉，避免一个巨大的记忆块把
    // 保守目标抬高到和完整请求一样大。目标仍然同时受本地目标约束，并留 0.6 的余量。
    const rejectedBaseChars = Math.max(0, rejectedChars - droppedTransientChars);
    const retryTarget = Math.max(
      1,
      Math.floor(Math.min(budget.target, this.sizeFromBytes(rejectedBaseChars)) * 0.6),
    );
    // 丢过瞬态时不能用本地 limit 作为「够小」的证据：服务端刚拒绝了更大的请求。
    // 但极小基础（小于最小 Transcript 预算）不值得为它压缩历史；直接重试更便宜，也保住
    // 「巨大瞬态 + 很小基础」的既有行为。没有瞬态时沿用既有本地准入。
    const retryLimit = droppedTransient ? retryTarget : budget.hardLimit;
    const fitsRetryTarget = (sizeInChars: number): boolean =>
      this.sizeFromBytes(sizeInChars) <= retryLimit ||
      (droppedTransient && sizeInChars <= MIN_TRANSCRIPT_CHARS);
    // 基础已经落在重试目标内，且比被拒请求小：直接重发，不压缩历史、不写摘要。
    if (fitsRetryTarget(chars) && chars < rejectedChars) {
      this.noteSentTransient(this.measureBytes(tools), chars);
      return chars;
    }

    // 只有基础确实还需要收缩时才动历史。目标沿用同一个保守重试目标，避免「本地装得下就发」。
    // 走 Microcompact 的应急契约：未消费批次也可以裁，但原文仍然先存档。
    await this.microcompactToolResults(tools, retryTarget, {
      includeUnconsumed: true,
      bypassMinSavings: true,
    });
    chars = this.measureViewBytes(tools);
    // 逐级恢复：每一级之后重新量完整请求，够小就停，不为已经够用的请求白花摘要钱。
    if (!fitsRetryTarget(chars)) {
      const boundariesBefore = this.compactions;
      await this.compactHistory(tools, retryTarget, 0, { trigger: "reactive" });
      this.reactiveStats.committed = this.compactions > boundariesBefore;
      chars = this.measureViewBytes(tools);
      this.reactiveStats.lastReason = this.lastCompactionError || "compaction did not shrink the request";
    }
    // 两件事同时成立才算恢复成功：请求真的变小，而且确实准备好了重发。
    if (fitsRetryTarget(chars) && chars < rejectedChars) {
      this.reactiveStats.reducedBytes = Math.max(0, rejectedBytes - chars);
      this.reactiveStats.resent = true;
      this.reactiveStats.lastReason = "";
      this.noteSentTransient(this.measureBytes(tools), chars);
      return chars;
    }
    if (this.reactiveStats.lastReason === "") {
      this.reactiveStats.lastReason = "context window exceeded and reactive compaction could not shrink the request";
    }
    throw new Error(
      `context window exceeded and could not be reduced: ${describeError(cause)}. ` +
        `The request is still ${chars} chars (${this.sizeFromBytes(chars)} against ` +
        `${droppedTransient ? `a conservative ${retryTarget} retry target, local limit ${budget.hardLimit}` : `a ${budget.hardLimit} budget`}); ` +
        `shrink the task, the project instructions, or the tool set, or configure a larger context window`,
    );
  }

  /**
   * 压缩诊断快照：已提交的历史替换次数、存档失败次数、最近一次压缩没成的原因。
   *
   * 只读诊断口，不参与任何决策。宿主据此判断「上下文是不是靠降级路径撑住的」，
   * 而不是从日志里猜。
   */
  get compactionStats(): {
    compactions: number;
    summaryRequests: number;
    summaryFailures: number;
    archiveFailures: number;
    lastError: string;
  } {
    return {
      compactions: this.compactions,
      summaryRequests: this.sessionSummaryRequests,
      summaryFailures: this.sessionSummaryFailures,
      archiveFailures: this.archiveFailures,
      lastError: this.lastCompactionError,
    };
  }

  /**
   * Microcompact 诊断快照：提交次数、被替换结果数、实际节省字节与最近一次未提交原因。
   *
   * `savedBytes` 是序列化后的实际差量（含存档清单开销），不是估算 Token；
   * 它与窗口预算分开，避免把「释放了多少字节」和「账单省了多少 Token」混为一谈。
   */
  get microcompactStats(): {
    compactions: number;
    results: number;
    savedBytes: number;
    lastError: string;
  } {
    return {
      compactions: this.microcompactions,
      results: this.microcompactedResults,
      savedBytes: this.microcompactedBytes,
      lastError: this.lastMicrocompactError,
    };
  }

  /**
   * 瞬态上下文诊断快照：有效提供次数、实际发出的记忆正文字符、因预算丢弃的块数与正文字符、
   * 提供方输出无效次数。`requests` 数的是 prepare（每个 Step 一次），不是 HTTP 重试。
   *
   * 只读诊断口，不参与任何决策；宿主据此判断记忆是否真的进了请求、是不是一直装不下。
   */
  /** 同前缀真实用量锚点快照；只读诊断口。 */
  get anchorSnapshot() {
    return this.anchor.snapshot;
  }

  /** 锚点命中/未命中计数；只读诊断口，用来区分「真的沿用了」和「退回整段估算」。 */
  get anchorStats() {
    return this.anchor.stats;
  }

  /** 动态附件诊断快照：当前有效数、被替换次数、去重次数、无效提供次数。 */
  get attachmentStats(): { effective: number; replaced: number; deduped: number; invalid: number } {
    return { ...this.attachments.stats, invalid: this.attachmentInvalid };
  }

  get transientContextStats(): {
    requests: number;
    chars: number;
    dropped: number;
    droppedChars: number;
    invalid: number;
  } {
    return {
      requests: this.transientRequests,
      chars: this.transientChars,
      dropped: this.transientDropped,
      droppedChars: this.transientDroppedChars,
      invalid: this.transientInvalid,
    };
  }
}
