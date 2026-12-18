/**
 * 文件目的：定义 Auto Memory 各层共用的数据形状 —— 主题类型、索引/读取/写入结果，以及逻辑文件名之外没有
 * 别的东西。没有这些类型，selector、tools、extractor 就会各自发明一套字段名，最后读出来的结果对不上。
 *
 * 文件职责：只放类型与共享的运行时常量/工厂（`MEMORY_TYPES`、`emptyMemoryUsage()`）；不放路径计算
 * （归 `paths.ts`）、不放文件读写（归 `store.ts`）、不放选择/注入/抽取逻辑（归 context/extractor/session）。
 *
 * 内容目录：
 *   - `MemoryType` / `MEMORY_TYPES`：四类记忆的联合类型与固定顺序，索引排序也按这个顺序。
 *   - `MemoryHeader`：扫描主题得到的元数据，不含正文。
 *   - `MemoryIndex`：`MEMORY.md` 的有界读取结果。
 *   - `MemoryRead`：单个主题的有界读取结果。
 *   - `MemorySaveInput` / `MemorySaveResult`：保存输入与「实际发生了什么」。
 *   - `MemoryForgetResult`：删除结果。
 *   - `MemoryWriteOptions`：revision 预期与主 Agent / Extractor 两种写入模式。
 *   - `MemoryUsage` / `emptyMemoryUsage()`：选择与抽取各自的 token 账；未知用量单独计数，不补 0。
 *   - `JournalEntry` / `RunJournal`：一次 Run 的有界记录，交给 Extractor；不含 system、摘要与思维链。
 *
 * 模块关系：被 `paths.ts`、`store.ts` 以及后续的 memory tools/context/extractor 依赖；它本身不依赖任何模块，
 * 是 memory 目录里的叶子。
 */

/** 记忆主题的四类。顺序是索引展示顺序，也是类型校验的唯一口径。 */
export type MemoryType = "user" | "feedback" | "project" | "reference";

/** 四类记忆的固定顺序：索引先按它排序，再按名称排序。 */
export const MEMORY_TYPES: readonly MemoryType[] = ["user", "feedback", "project", "reference"];

/**
 * 扫描主题得到的头部信息。`filename` 是逻辑文件名（`topics/<slug>.md`），不是磁盘绝对路径；
 * `bytes` 是文件总字节数，即使用户只读到前 4KB。
 *
 * `sourceSessions` 是主题声明的来源会话；删除会话前必须据此确认没有主题依赖它。
 * `sourceSessionsInvalid` 表示 frontmatter 里的来源元数据无法解析 —— 这种主题让 GC 保守跳过。
 */
export interface MemoryHeader {
  filename: string;
  name: string;
  description: string;
  type?: MemoryType;
  updated?: string;
  mtimeMs: number;
  bytes: number;
  /** 前 4KB（与 `read()` 同口径）的 SHA-256；Outbox 基线指纹用它判断主题是否变过。 */
  revision: string;
  /** 该主题依赖的会话 ID；删除这些会话会失去原文核实能力，所以删除前必须拒绝。 */
  sourceSessions?: string[];
  /** 来源元数据存在但无法解析；删除判断遇到它必须保守跳过。 */
  sourceSessionsInvalid?: boolean;
}

/** `MEMORY.md` 的有界读取结果。`bytes` 是磁盘文件总大小，`lines` 是返回文本的行数。 */
export interface MemoryIndex {
  text: string;
  lines: number;
  bytes: number;
  truncated: boolean;
}

/** 单个主题的有界读取结果。`content` 是去掉 frontmatter 后的正文，可能被字节/行数上限截断。 */
export interface MemoryRead {
  filename: string;
  header: MemoryHeader;
  content: string;
  revision: string;
  truncated: boolean;
  bytes: number;
}

/** 保存一个主题所需的输入。`filename` 省略时由名称和类型生成。 */
export interface MemorySaveInput {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
  filename?: string;
  /** 该主题依赖的真实会话 ID；删除这些会话前必须据此拒绝，避免主题失去原文核实能力。 */
  sources?: string[];
}

/** 保存后实际发生的结果；索引失败时 `indexUpdated` 必须如实为 false，并带 warning。 */
export interface MemorySaveResult {
  filename: string;
  created: boolean;
  updated: boolean;
  /**
   * 规范化内容与磁盘上的主题完全一致：不写文件、不刷新更新时间、不重建索引、不推进普通代数。
   *
   * 只有「本次提供的内容、类型、名称、描述与来源」都与现有有效主题相同才为 true；
   * `updated` 在此时为 false。用户明确 forget 是独立意图，由 `forgetWithAuthorization()`
   * 记录，不会被这个 no-op 优化吞掉。
   */
  unchanged: boolean;
  indexUpdated: boolean;
  warning?: string;
  revision: string;
}

/** 删除结果；主题本来就不存在时 `deleted` 为 false。 */
export interface MemoryForgetResult {
  filename: string;
  deleted: boolean;
  indexUpdated: boolean;
  warning?: string;
}

/**
 * 写入时的并发选项。`expectedRevision` 来自 `read()`，用于拒绝覆盖别人刚改过/刚删掉的主题；
 * `expectedGeneration` 来自捕获时的项目代数，Extractor 写入必须提供并在短锁内校验；
 * `mode` 区分主 Agent/用户写入（会推进代数）与 Extractor 的读后写入（只校验不推进）。
 */
export interface MemoryWriteOptions {
  expectedRevision?: string;
  expectedGeneration?: number;
  mode?: "main" | "extractor";
  /** 后台 actor 捕获的库身份；主 Actor 不需要显式提供。 */
  libraryId?: string;
  /** 后台 actor 捕获的删除代数；旧证据不得借新 epoch 重新授权。 */
  forgetEpoch?: number;
  /** 审阅操作结果：重复写入按 unchanged 处理，不再次推进普通代数。 */
  unchanged?: boolean;
  /**
   * 模型可触达的写入：覆盖/删除已有主题必须先读过它（带 `expectedRevision`），主模式同样生效。
   * 宿主内部生命周期调用（会话删除、GC 等）不设此标记，仍按条件守卫处理。
   */
  requireReadBeforeWrite?: boolean;
  /** 模型写入保留旧主题来源并合并新证据；显式宿主迁移可替换来源。 */
  preserveSources?: boolean;
}

/**
 * 选择器与 Extractor 各自的 token 账。
 *
 * `unknown` 不是装饰：端点没返回 usage、或请求中途失败时，那几个数只能算「已报告部分」，
 * 不能补 0 冒充「没花钱」。`cacheUsageUnknown` 单独统计缓存字段缺失的请求。
 */
export interface MemoryUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  cacheUsageReported: number;
  cacheUsageUnknown: number;
  /** 端点报告了 usage 的请求数。 */
  reported: number;
  /** 没有 usage 的请求数（失败或端点未返回）。 */
  unknown: number;
}

/** 一份全零的用量；每次新对象，避免调用方共享可变状态。 */
export function emptyMemoryUsage(): MemoryUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    cacheUsageReported: 0,
    cacheUsageUnknown: 0,
    reported: 0,
    unknown: 0,
  };
}

/** 执行记忆写入的主体：主 Agent 的直接工具调用，或 Run 后的受限 Extractor。 */
export type MemoryOperationActor = "main" | "extractor";

/** 记忆变更的类型；只用于观测计数，不改变写入语义。 */
export type MemoryOperationKind = "save" | "forget";

/**
 * 一次 memory_save/memory_forget 的观测事件。
 *
 * 只带逻辑文件名与成败，不带正文、描述或索引内容；`filename` 在参数不可用时可以缺省。
 * `ok` 表示工具没有报错；`effective` 表示操作真的改变了存储（forget 未命中时 ok=true 但 effective=false）。
 */
export interface MemoryOperationEvent {
  actor: MemoryOperationActor;
  kind: MemoryOperationKind;
  ok: boolean;
  effective: boolean;
  filename?: string;
}

/** Journal 里的一条记录；`toolArguments` 只保留前 200 字符，供 Extractor 判断调用了什么。 */export interface JournalEntry {
  kind: "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
  toolCallId?: string;
  toolArguments?: string;
  isError?: boolean;
}

/**
 * 一次 Run 的 Journal。
 *
 * 它由 Host 用 task + `agent.runReplies` + 工具结果回调合成，不依赖 Transcript，
 * 所以压缩删掉旧消息也不会让抽取漏掉本轮内容。`cancelled` 为 true 时根本不生成 Journal。
 */
export interface RunJournal {
  task: string;
  entries: JournalEntry[];
  failed: boolean;
  cancelled: boolean;
  /** 本轮主 Agent 已经直接写过的主题文件名；Extractor 不再重复处理这些文件。 */
  directWrites: string[];
  /** Journal 收集时的项目代数；Extractor 的每次写入都必须匹配它，否则整批作废。 */
  generation: number;
  startedAt: number;
  /** 主 Run 的真实终态；缺省为 success，兼容旧 Outbox job 与直接构造的测试 Journal。 */
  runStatus?: "success" | "failed";
  /** 本次审阅覆盖的固定来源范围（原始 JSONL 的 UUID/位置），不含派生摘要或记忆工具输出。 */
  evidenceRange?: string[];
  /** Run 捕获的库身份与 epoch；后台写入必须带着它复核。 */
  authorization?: { libraryId: string; forgetEpoch: number };
}

/** 持久化审阅位置的一次推进；`status` 区分真正的审阅与保护排除。 */
export interface MemoryReviewRecord {
  reviewId: string;
  fromExclusive: string | null;
  through: string;
  status: "reviewed" | "skipped-no-evidence" | "retention-excluded" | "deferred" | "blocked";
  reason?: string;
  operations: { saved: number; unchanged: number; deleted: number };
  createdAt: string;
}

/** 每会话审阅游标的状态；只有连续推进的记录才会改变 settledThrough。 */
export interface MemoryReviewState {
  sessionId: string;
  settledThrough: string | null;
  counts: { reviewed: number; skippedNoEvidence: number; retentionExcluded: number; pending: number };
  consecutiveFailures: number;
  pausedUntil?: string;
  records: MemoryReviewRecord[];
}

/* ------------------------------- Outbox ------------------------------- */

/** Job 来源：本进程 Run 产生，或启动恢复；只用于调度资格与诊断。 */
export type OutboxJobKind = "live" | "recovery";

/** Job 状态；`pending`/`running` 可恢复，其余是终态。 */
export type OutboxJobState =
  | "pending"
  | "running"
  | "applied"
  | "partial"
  | "failed"
  | "stale"
  | "uncertain"
  | "exhausted"
  | "blocked"
  | "corrupt"
  | "expired";

/** 落盘的最小抽取输入：assistant 文本 + 工具元数据，不含工具正文/参数。 */
export interface OutboxJobEntry {
  kind: "assistant" | "tool";
  /** 仅 assistant 条目允许；≤400 字符。 */
  content?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

/** 一次待抽取任务的持久化记录；字段收窄见 `outbox.ts`。 */
export interface OutboxJobRecord {
  /** 入队时的来源。null 表示明确关闭历史，缺字段的旧任务不能借用回放者身份。 */
  sourceSessionId?: string | null;
  runId?: string;
  version: 1;
  jobId: string;
  kind: OutboxJobKind;
  createdAt: string;
  expiresAt: string;
  generation: number;
  /** 捕获时的库身份与 epoch；缺失表示旧 job，恢复时按 fail-closed 处理。 */
  libraryId?: string;
  forgetEpoch?: number;
  runStartedAt: number;
  /** 原始 Run 的真实终态；恢复时用它决定哪些证据可以当事实。 */
  runStatus: "success" | "failed";
  task: string;
  /** 上次 job 没有原始证据时用它判断恢复是否必须 fail-closed。 */
  failed: boolean;
  /** 原始 Run 覆盖的连续证据范围；用户陈述不能被压缩摘要冒充。 */
  evidenceRange: string[];
  directWrites: string[];
  entries: OutboxJobEntry[];
  /** 明确记录工具输出未落盘；恢复 prompt 会据此提示模型。 */
  omittedToolOutput: true;
  truncated: boolean;
  redacted: boolean;
  state: OutboxJobState;
  attempts: number;
  preRequestStarts: number;
  baselineFingerprint: string | null;
  baselineComplete: boolean;
  lastAttemptAt: string | null;
  lastOutcome: "applied" | "done" | "other" | "partial" | "failed" | null;
  lastError: string | null;
  blockedReason: string | null;
}

/** 正在执行的租约；只含调度元数据，不含任务正文。 */
export interface OutboxClaimRecord {
  version: 1;
  jobId: string;
  token: string;
  pid: number;
  hostname: string;
  startedAt: string;
  attempt: number;
}

/** Outbox 会话统计；与 extraction 分账，恢复任务的 usage 不重复计入 extraction。 */
export interface MemoryOutboxStats {
  enabled: boolean;
  persisted: number;
  persistFailed: number;
  outboxFull: number;
  pending: number;
  claimed: number;
  interrupted: number;
  refunded: number;
  preRequestExhausted: number;
  blockedRemote: number;
  blocked: number;
  baselineInvalid: number;
  recovered: number;
  recoveredSaved: number;
  recoveredDone: number;
  recoveredOther: number;
  uncertain: number;
  stale: number;
  exhausted: number;
  corrupt: number;
  expired: number;
  recoveryRequests: number;
  recoveryUsage: MemoryUsage;
  recoveryUsageUnknown: number;
  lastError?: string;
}

/**
 * Outbox 需要的底层能力；由 `MemoryStore` 实现，避免 outbox 反向依赖 store 的写路径，
 * 也避免把 `writeFileAtomic` 之类的内部函数扩成公共 API。
 */
export interface MemoryOutboxHost {
  readonly memoryDir: string;
  withLock<T>(operation: () => Promise<T>, timeoutMs?: number): Promise<T>;
  writeAtomic(target: string, data: string, mode: number): Promise<void>;
  readBoundedText(
    target: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean; size: number }>;
  ensureDir(dir: string, label: string): Promise<void>;
  /** POSIX 目录 fsync；Windows 上是 no-op。 */
  fsyncDir(dir: string): Promise<void>;
}
