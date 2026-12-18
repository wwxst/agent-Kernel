/**
 * 文件目的：Auto Memory 自动抽取的本地持久化 Outbox —— 让“已经通过 gate、但进程在抽取完成前退出”
 * 的任务在下次启动时仍有恢复来源。没有它，Journal 只活在 `MemorySession` 的闭包里，崩溃/被杀/
 * 15s 超时之后就永久消失。
 *
 * 文件职责：job/claim 的序列化与校验、配额、FIFO 领取、原子写与目录 fsync、过期/终态清理、
 * 损坏隔离、终态正文清理。不负责选择/注入（`context.ts`）、不负责抽取（`extractor.ts`）、
 * 不负责调度（`session.ts`）——本模块只回答“磁盘上有什么、能不能安全领取、结果怎么写回”。
 *
 * 内容目录：
 *   - 常量：配额、TTL、尝试/无请求重试上限。
 *   - `MemoryOutboxFullError`：配额满；调用方必须 fail-closed 并告警。
 *   - `MemoryOutbox`：open/scan/put/claimOldestEligible/markRunning/complete/release/
 *     invalidateGeneration/note* 统计。
 *   - `fingerprintHeaders()`：A 方案的基线指纹（与 `store.snapshot()` 同一次扫描）。
 *   - 内部：路径、校验、租约存活、终态清理、隔离、正文清空。
 *
 * 模块关系：只依赖 `types.ts`、`redact.ts` 与 Node 内置模块；通过 `MemoryOutboxHost`
 * 复用 `MemoryStore` 的短锁/原子写/有界读/目录 fsync，不改写记忆主题的写路径。
 */
import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir, rename, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { redactSecrets } from "./redact.ts";
import { emptyMemoryUsage } from "./types.ts";
import type {
  MemoryHeader,
  MemoryOutboxHost,
  MemoryOutboxStats,
  OutboxClaimRecord,
  OutboxJobEntry,
  OutboxJobKind,
  OutboxJobRecord,
  OutboxJobState,
} from "./types.ts";

/** job/claim 格式版本；未知版本不执行、直接隔离。 */
export const OUTBOX_VERSION = 1;
/** 一个 job 最多启动几次（有成本或不可退还的尝试）。 */
export const MAX_ATTEMPTS = 3;
/** 允许“未发请求”的免费重试次数；超过后不再退还 attempts。 */
export const MAX_PRE_REQUEST_STARTS = 3;
/** pending + running 数量上限。 */
export const MAX_PENDING_JOBS = 8;
/** 目录总字节上限（pending 768KiB + 终态/隔离 256KiB）。 */
export const MAX_OUTBOX_BYTES = 1024 * 1024;
/** 单 job 序列化上限。 */
export const MAX_JOB_BYTES = 96 * 1024;
/** 单文件读取上限；必须大于 MAX_JOB_BYTES。 */
export const MAX_JOB_READ_BYTES = 128 * 1024;
/** 一次扫描最多看多少个目录项；1 MiB 配额下正常远达不到，超限会记诊断。 */
const MAX_SCAN_ENTRIES = 8_192;
/** 终态/隔离文件保留时长。 */
export const JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 损坏隔离只保留 24 小时：它可能含未脱敏的用户文本，不应成为第二份长期存储。 */
const QUARANTINE_TTL_MS = 24 * 60 * 60 * 1000;
/** 隔离目录自己的字节上限。 */
const MAX_QUARANTINE_BYTES = 256 * 1024;
/** 无法证明 claim owner 已死时的兜底终止时间。 */
const BLOCKED_TTL_MS = 10 * 60 * 1000;
/** put 的锁等待上限；不把另一个进程 2s 的写锁等待转嫁给主任务。 */
const PUT_LOCK_TIMEOUT_MS = 500;
const LOCK_TIMEOUT_MS = 2_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGICAL_FILENAME = /^topics\/[A-Za-z0-9._/-]+\.md$/;
const TERMINAL_STATES: ReadonlySet<OutboxJobState> = new Set([
  "applied",
  "partial",
  "failed",
  "stale",
  "uncertain",
  "exhausted",
  "blocked",
  "corrupt",
  "expired",
]);
const ALL_STATES: ReadonlySet<string> = new Set([
  "pending",
  "running",
  ...TERMINAL_STATES,
]);

/** 配额满：调用方必须 fail-closed，不能静默淘汰未过期的 pending。 */
export class MemoryOutboxFullError extends Error {
  readonly code = "outbox-full";

  constructor(message = "memory outbox is full") {
    super(message);
    this.name = "MemoryOutboxFullError";
  }
}

/** 一条 claim 的存活判定。`unknown` 只允许终止，绝不允许转成执行。 */
type ClaimLiveness = "alive" | "dead" | "unknown";

/** 领取结果；token 由 `claimOldestEligible` 创建，`startJob` 只使用、不重建。 */
export interface OutboxClaim {
  job: OutboxJobRecord;
  token: string;
}

/** 恢复/调度需要的 job 过滤条件。 */
export interface ClaimOptions {
  kinds: readonly OutboxJobKind[];
  exclude: ReadonlySet<string>;
  /** 只领取早于该 ISO 时间创建的 job；启动恢复用它避开“扫描期间新产生的 live job”。 */
  createdBefore?: string;
}

/** 把主题头变成 A 方案的基线指纹；header 顺序无关，指纹内部排序。 */
export function fingerprintHeaders(headers: readonly MemoryHeader[]): string {
  const lines = headers
    .map((header) =>
      `${header.filename}\0${header.mtimeMs}\0${header.bytes}\0${header.revision}`)
    .sort();
  return createHash("sha256").update(lines.join("\0")).digest("hex");
}

/** 一份全零的 Outbox 统计；每次新对象，避免调用方共享可变状态。 */
export function emptyOutboxStats(): MemoryOutboxStats {
  return {
    enabled: false,
    persisted: 0,
    persistFailed: 0,
    outboxFull: 0,
    pending: 0,
    claimed: 0,
    interrupted: 0,
    refunded: 0,
    preRequestExhausted: 0,
    blockedRemote: 0,
    blocked: 0,
    baselineInvalid: 0,
    recovered: 0,
    recoveredSaved: 0,
    recoveredDone: 0,
    recoveredOther: 0,
    uncertain: 0,
    stale: 0,
    exhausted: 0,
    corrupt: 0,
    expired: 0,
    recoveryRequests: 0,
    recoveryUsage: emptyMemoryUsage(),
    recoveryUsageUnknown: 0,
  };
}

/**
 * Outbox 的磁盘实现。
 *
 * 并发约定：
 *   - 所有读—改—写都由 `host.withLock()` 串行化；模型请求期间不持锁。
 *   - claim 由 `claimOldestEligible` 创建；job 的 `running` 在 claim 之后写，崩溃在两者之间只会留下
 *     `pending` + 可回收 claim（0 请求、0 写入）。
 *   - job 一旦持久化，只有 applied/终态/过期/GC 能删除；绝不因“有更新的 Run”删除。
 */
export class MemoryOutbox {
  private readonly host: MemoryOutboxHost;

  private readonly directory: string;

  private readonly quarantineDirectory: string;

  private readonly state: MemoryOutboxStats = emptyOutboxStats();

  constructor(host: MemoryOutboxHost) {
    this.host = host;
    this.directory = path.join(host.memoryDir, "outbox");
    this.quarantineDirectory = path.join(this.directory, "quarantine");
  }

  /** 建目录并标记可用；失败只关闭持久化恢复，不关闭记忆本身。 */
  async open(): Promise<void> {
    await this.host.ensureDir(this.directory, "memory outbox directory");
    await this.host.ensureDir(this.quarantineDirectory, "memory outbox quarantine directory");
    this.state.enabled = true;
    this.state.pending = await this.countJobFiles();
  }

  /** 只数 `.json` 记录（不解析）；启动 notice 用它，避免把解析放进关键路径。 */
  async countJobFiles(): Promise<number> {
    try {
      const entries = await readdir(this.directory, { withFileTypes: true });
      return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  /** 统计快照；usage 是副本，调用方改不到内部账本。 */
  stats(): MemoryOutboxStats {
    return {
      ...this.state,
      recoveryUsage: { ...this.state.recoveryUsage },
    };
  }

  /** 恢复成功的结果分类；由 session 在 apply 之后调用。 */
  noteRecovery(outcome: "saved" | "done" | "other"): void {
    this.state.recovered += 1;
    if (outcome === "saved") this.state.recoveredSaved += 1;
    else if (outcome === "done") this.state.recoveredDone += 1;
    else this.state.recoveredOther += 1;
  }

  /** 恢复任务真实发生的请求与用量；未知 usage 单独计，不补 0。 */
  noteRecoveryUsage(requests: number, usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedPromptTokens: number;
    cacheUsageReported: number;
    cacheUsageUnknown: number;
    reported: number;
    unknown: number;
  }): void {
    this.state.recoveryRequests += requests;
    const target = this.state.recoveryUsage;
    target.promptTokens += usage.promptTokens;
    target.completionTokens += usage.completionTokens;
    target.totalTokens += usage.totalTokens;
    target.cachedPromptTokens += usage.cachedPromptTokens;
    target.cacheUsageReported += usage.cacheUsageReported;
    target.cacheUsageUnknown += usage.cacheUsageUnknown;
    target.reported += usage.reported;
    target.unknown += usage.unknown;
    this.state.recoveryUsageUnknown += usage.unknown;
  }

  /** 被退出 flush / 取消截断的恢复次数。 */
  noteInterrupted(): void {
    this.state.interrupted += 1;
  }

  /** 基线不完整/缺失导致拒绝重放。 */
  noteBaselineInvalid(): void {
    this.state.baselineInvalid += 1;
  }

  /** 无法判断远端/损坏 claim 的存活而暂时跳过。 */
  noteBlockedRemote(): void {
    this.state.blockedRemote += 1;
  }

  /** 写一个 job；成功后才算“已持久化”。语义见类注释。 */
  async put(job: OutboxJobRecord): Promise<OutboxJobRecord> {
    if (!UUID.test(job.jobId)) {
      throw new Error("memory outbox job id must be a UUID");
    }
    const prepared = prepareJobForDisk(job);
    const serialized = JSON.stringify(prepared);
    if (Buffer.byteLength(serialized, "utf8") > MAX_JOB_BYTES) {
      throw new MemoryOutboxFullError(
        `memory outbox job exceeds ${MAX_JOB_BYTES} bytes after serialization`,
      );
    }
    try {
      return await this.host.withLock(async () => {
        const jobs = await this.loadAllUnderLock();
        const pending = this.state.pending;
        if (pending >= MAX_PENDING_JOBS) {
          throw new MemoryOutboxFullError(
            `memory outbox is full (${pending}/${MAX_PENDING_JOBS} pending jobs)`,
          );
        }
        const bytes = Buffer.byteLength(serialized, "utf8");
        await this.makeRoomUnderLock(jobs, bytes);
        const total = await this.totalBytesUnderLock();
        if (total + bytes > MAX_OUTBOX_BYTES) {
          throw new MemoryOutboxFullError(
            `memory outbox is full (${total + bytes} > ${MAX_OUTBOX_BYTES} bytes)`,
          );
        }
        await this.writeJobUnderLock(prepared, serialized);
        this.state.persisted += 1;
        this.state.pending += 1;
        return prepared;
      }, PUT_LOCK_TIMEOUT_MS);
    } catch (error) {
      this.state.persistFailed += 1;
      if (error instanceof MemoryOutboxFullError) this.state.outboxFull += 1;
      this.state.lastError = describeError(error);
      throw error;
    }
  }

  /** 有界扫描：解析/隔离/过期/终态 GC；返回仍可恢复的数量。 */
  async scan(): Promise<number> {
    return this.host.withLock(async () => {
      await this.loadAllUnderLock();
      return this.state.pending;
    }, LOCK_TIMEOUT_MS);
  }

  /**
   * 按 createdAt 旧→新领取第一个可执行 job；claim 在返回前已持久化。
   *
   * 只有同主机 PID ESRCH 才证明 owner 已死。活/远端/损坏 claim 一律不执行：
   * 同主机活进程超过 BLOCKED_TTL 转 `blocked`；远端/损坏同样只终止，不抢占。
   */
  async claimOldestEligible(options: ClaimOptions): Promise<OutboxClaim | undefined> {
    return this.host.withLock(async () => {
      const jobs = await this.loadAllUnderLock();
      const sorted = jobs
        .slice()
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      const now = Date.now();
      for (const job of sorted) {
        if (options.exclude.has(job.jobId)) continue;
        if (!options.kinds.includes(job.kind)) continue;
        if (options.createdBefore !== undefined && job.createdAt >= options.createdBefore) {
          // 启动恢复只处理“启动前已经存在”的记录；新 live job 由 finally 的 scheduleNext 接走。
          continue;
        }
        if (TERMINAL_STATES.has(job.state)) continue;
        if (Date.parse(job.expiresAt) <= now) {
          await this.terminateUnderLock(job, "expired", "job expired before execution");
          continue;
        }
        if (job.attempts >= MAX_ATTEMPTS) {
          await this.terminateUnderLock(job, "exhausted", "maximum attempts reached");
          continue;
        }
        // 没有来源字段的旧任务保留至正常过期。不占用本次恢复名额，也不消耗重试次数。
        if (job.sourceSessionId === undefined || job.runId === undefined) {
          this.state.lastError = "pending memory job has no confirmed origin";
          continue;
        }
        const claim = await this.readClaimUnderLock(job.jobId);
        const claimInfo = claim === undefined
          ? await this.claimFileInfoUnderLock(job.jobId)
          : undefined;
        if (claim === undefined && claimInfo !== undefined) {
          // claim 文件存在但读不出：不能当成“没有 claim”直接执行。
          if (now - claimInfo.mtimeMs > BLOCKED_TTL_MS) {
            await this.quarantineFileUnderLock(this.claimPath(job.jobId), "invalid-claim");
            await this.terminateUnderLock(job, "blocked", "claim is unreadable");
          } else {
            this.state.blockedRemote += 1;
          }
          continue;
        }
        if (job.state === "running" && claim === undefined) {
          // claim 先于 running 写入；正常路径不会到这里，只可能是遗留/损坏状态。
          await this.terminateUnderLock(job, "blocked", "running without a claim");
          continue;
        }
        if (claim !== undefined) {
          const liveness = this.claimLiveness(claim);
          if (liveness !== "dead") {
            if (liveness === "unknown") this.state.blockedRemote += 1;
            const age = now - Date.parse(claim.startedAt);
            if (!Number.isFinite(age) || age > BLOCKED_TTL_MS) {
              await this.terminateUnderLock(
                job,
                "blocked",
                liveness === "unknown"
                  ? "claim owner liveness cannot be proven"
                  : "claim owner is still alive",
              );
            }
            continue;
          }
          await this.removeClaimUnderLock(job.jobId, claim.token);
        }
        const token = randomUUID();
        const record: OutboxClaimRecord = {
          version: OUTBOX_VERSION,
          jobId: job.jobId,
          token,
          pid: process.pid,
          hostname: hostname(),
          startedAt: new Date(now).toISOString(),
          attempt: job.attempts + 1,
        };
        await this.writeClaimUnderLock(record);
        this.state.claimed += 1;
        return { job, token };
      }
      return undefined;
    }, LOCK_TIMEOUT_MS);
  }

  /**
   * 在 claim 之后、首个模型请求之前写 `running` + attempts+1 + 基线。
   * 返回 undefined 表示 job 已不可执行（终态/被别的 token 接手/代数变化）。
   */
  async markRunning(
    jobId: string,
    token: string,
    baseline: { fingerprint: string; complete: boolean },
    currentGeneration: number,
    currentRetention?: { libraryId: string | undefined; forgetEpoch: number },
  ): Promise<OutboxJobRecord | undefined> {
    return this.host.withLock(async () => {
      const job = await this.readJobUnderLock(jobId);
      if (job === undefined || TERMINAL_STATES.has(job.state)) return undefined;
      if (job.generation !== currentGeneration) {
        await this.terminateUnderLock(job, "stale", "generation changed before execution");
        return undefined;
      }
      if (currentRetention !== undefined &&
        (job.libraryId !== currentRetention.libraryId || job.forgetEpoch !== currentRetention.forgetEpoch)) {
        await this.terminateUnderLock(job, "stale", "memory retention state changed before execution");
        return undefined;
      }
      const claim = await this.readClaimUnderLock(jobId);
      if (claim === undefined || claim.token !== token) return undefined;
      if (job.attempts >= MAX_ATTEMPTS) {
        await this.terminateUnderLock(job, "exhausted", "maximum attempts reached");
        return undefined;
      }
      job.attempts += 1;
      job.state = "running";
      job.baselineFingerprint = baseline.fingerprint;
      job.baselineComplete = baseline.complete;
      job.lastAttemptAt = new Date().toISOString();
      await this.writeJobUnderLock(job, JSON.stringify(job));
      await this.writeClaimUnderLock({ ...claim, attempt: job.attempts });
      return job;
    }, LOCK_TIMEOUT_MS);
  }

  /**
   * 结果 settle 后的终态写入：先持久化 job 状态，再按 token 释放 claim。
   * `applied` 写完后再 unlink；unlink 失败时保留，下次启动按 applied 直接 GC。
   */
  async complete(
    jobId: string,
    token: string,
    state: "applied" | "partial" | "failed" | "stale" | "uncertain" | "exhausted" | "blocked",
    detail?: string,
    outcome?: "saved" | "done" | "other",
  ): Promise<boolean> {
    return this.host.withLock(async () => {
      const job = await this.readJobUnderLock(jobId);
      if (job === undefined || TERMINAL_STATES.has(job.state)) return false;
      const claim = await this.readClaimUnderLock(jobId);
      if (claim === undefined || claim.token !== token) return false;
      job.state = state;
      job.lastOutcome = outcome === undefined
        ? job.lastOutcome
        : outcome === "saved" ? "applied" : outcome;
      job.lastError = detail === undefined ? job.lastError : redactDiagnostic(detail);
      this.applyTerminalStats(state);
      if (state === "applied") {
        // 抽取已经完成，job 正文不再需要；先清再 unlink，避免 unlink 失败时留下用户文本。
        purgeJobText(job);
        await this.writeJobUnderLock(job, JSON.stringify(job));
        await this.removeFileUnderLock(this.jobPath(jobId));
      } else {
        purgeJobText(job);
        await this.writeJobUnderLock(job, JSON.stringify(job));
      }
      await this.removeClaimUnderLock(jobId, token);
      this.state.pending = Math.max(0, this.state.pending - 1);
      return true;
    }, LOCK_TIMEOUT_MS);
  }

  /**
   * 结果 settle 后的可重试失败：写回 pending（或 exhausted），再释放 claim。
   * 只有 `requests === 0` 且免费重试额度未用尽才退还 attempts。
   */
  async release(
    jobId: string,
    token: string,
    info: { requests: number; attemptCounted?: boolean },
  ): Promise<OutboxJobRecord | undefined> {
    return this.host.withLock(async () => {
      const job = await this.readJobUnderLock(jobId);
      if (job === undefined || TERMINAL_STATES.has(job.state)) return undefined;
      const claim = await this.readClaimUnderLock(jobId);
      if (claim === undefined || claim.token !== token) return undefined;
      if (info.requests === 0) {
        if (job.preRequestStarts < MAX_PRE_REQUEST_STARTS) {
          if (info.attemptCounted !== false) {
            job.attempts = Math.max(0, job.attempts - 1);
            this.state.refunded += 1;
          }
          job.preRequestStarts += 1;
        } else {
          // 免费重试额度用尽；如果这次根本没走到 markRunning，就由 release 记一次有成本尝试。
          if (info.attemptCounted === false) {
            job.attempts = Math.min(MAX_ATTEMPTS, job.attempts + 1);
          }
          this.state.preRequestExhausted += 1;
        }
      }
      if (job.attempts >= MAX_ATTEMPTS) {
        job.state = "exhausted";
        job.lastError = redactDiagnostic(
          `maximum attempts reached after ${job.attempts} start(s)`,
        );
        purgeJobText(job);
        this.applyTerminalStats("exhausted");
        this.state.pending = Math.max(0, this.state.pending - 1);
      } else {
        job.state = "pending";
        job.lastAttemptAt = new Date().toISOString();
      }
      await this.writeJobUnderLock(job, JSON.stringify(job));
      await this.removeClaimUnderLock(jobId, token);
      return job;
    }, LOCK_TIMEOUT_MS);
  }

  /**
   * 把所有旧代数的 pending job 标成 stale 并清空正文。
   * 用户 forget/save 推进 generation 后调用；活跃 claim 留给 runJob 自己发现并终止。
   */
  async invalidateGeneration(currentGeneration: number): Promise<void> {
    await this.host.withLock(async () => {
      const jobs = await this.loadAllUnderLock();
      for (const job of jobs) {
        if (TERMINAL_STATES.has(job.state)) continue;
        if (job.generation === currentGeneration) continue;
        const claim = await this.readClaimUnderLock(job.jobId);
        if (claim !== undefined && this.claimLiveness(claim) === "alive") continue;
        await this.terminateUnderLock(
          job,
          "stale",
          `generation changed from ${job.generation} to ${currentGeneration}`,
        );
      }
    }, LOCK_TIMEOUT_MS);
  }

  /* ------------------------------ 内部：加载与清理 ------------------------------ */

  /**
   * 在已持锁的上下文中加载所有 job：坏 JSON/版本未知 → 隔离；过期 → expired；
   * applied/终态过期 → unlink；pending/running 计入 pending。
   */
  private async loadAllUnderLock(): Promise<OutboxJobRecord[]> {
    await this.sweepExpiredUnderLock();
    let entries: Dirent[];
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state.pending = 0;
        return [];
      }
      throw error;
    }
    const jobs: OutboxJobRecord[] = [];
    let seen = 0;
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_SCAN_ENTRIES) {
        this.state.lastError = `outbox scan stopped after ${MAX_SCAN_ENTRIES} entries`;
        break;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = path.join(this.directory, entry.name);
      const jobId = entry.name.slice(0, -".json".length);
      if (!UUID.test(jobId)) {
        await this.quarantineFileUnderLock(file, "bad-name");
        continue;
      }
      const parsed = await this.readJobFileUnderLock(file, jobId);
      if (parsed === undefined) {
        await this.quarantineFileUnderLock(file, "invalid");
        this.state.corrupt += 1;
        await this.removeClaimUnderLock(jobId);
        continue;
      }
      if (Date.parse(parsed.expiresAt) <= Date.now()) {
        await this.terminateUnderLock(parsed, "expired", "job expired");
        continue;
      }
      if (TERMINAL_STATES.has(parsed.state)) {
        const age = Date.now() - Date.parse(parsed.createdAt);
        if (parsed.state === "applied" || !Number.isFinite(age) || age > JOB_TTL_MS) {
          await this.removeFileUnderLock(file);
          await this.removeClaimUnderLock(jobId);
        } else {
          // 终态也放进返回数组：put 的配额清理需要看到它们，否则永远无法按“先删终态”腾空间。
          jobs.push(parsed);
        }
        continue;
      }
      jobs.push(parsed);
    }
    this.state.pending = jobs.filter((job) => !TERMINAL_STATES.has(job.state)).length;
    return jobs;
  }

  private async readJobUnderLock(jobId: string): Promise<OutboxJobRecord | undefined> {
    return this.readJobFileUnderLock(this.jobPath(jobId), jobId);
  }

  private async readJobFileUnderLock(
    file: string,
    jobId: string,
  ): Promise<OutboxJobRecord | undefined> {
    try {
      const read = await this.host.readBoundedText(file, MAX_JOB_READ_BYTES);
      if (read.truncated) return undefined;
      const parsed: unknown = JSON.parse(read.text);
      return validateJob(parsed, jobId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      // JSON 解析失败/字段非法交给 validateJob → 隔离；权限等 I/O 错误必须上抛，
      // 不能被当成“文件不存在”静默跳过。
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  private async readClaimUnderLock(jobId: string): Promise<OutboxClaimRecord | undefined> {
    try {
      const read = await this.host.readBoundedText(this.claimPath(jobId), 8 * 1024);
      if (read.truncated) return undefined;
      const parsed: unknown = JSON.parse(read.text);
      return validateClaim(parsed, jobId);
    } catch {
      return undefined;
    }
  }

  /** claim 文件是否存在；用于区分“没有 claim”和“claim 坏了”。 */
  private async claimFileInfoUnderLock(
    jobId: string,
  ): Promise<{ mtimeMs: number } | undefined> {
    try {
      const info = await lstat(this.claimPath(jobId));
      return { mtimeMs: info.mtimeMs };
    } catch {
      return undefined;
    }
  }

  private async writeJobUnderLock(job: OutboxJobRecord, serialized: string): Promise<void> {
    await this.host.writeAtomic(this.jobPath(job.jobId), serialized, 0o600);
    await this.host.fsyncDir(this.directory);
  }

  private async writeClaimUnderLock(claim: OutboxClaimRecord): Promise<void> {
    await this.host.writeAtomic(this.claimPath(claim.jobId), JSON.stringify(claim), 0o600);
    await this.host.fsyncDir(this.directory);
  }

  private async removeClaimUnderLock(jobId: string, token?: string): Promise<void> {
    if (token !== undefined) {
      const current = await this.readClaimUnderLock(jobId);
      if (current === undefined || current.token !== token) return;
    }
    await this.removeFileUnderLock(this.claimPath(jobId));
  }

  private async removeFileUnderLock(file: string): Promise<void> {
    try {
      await unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.state.lastError = describeError(error);
      }
    }
  }

  /** 终态写入 + 正文清理；`blocked`/`stale` 等保留脱敏诊断，不保留 task/entries。 */
  private async terminateUnderLock(
    job: OutboxJobRecord,
    state: OutboxJobState,
    detail: string,
  ): Promise<void> {
    job.state = state;
    job.lastError = redactDiagnostic(detail);
    purgeJobText(job);
    this.applyTerminalStats(state);
    await this.writeJobUnderLock(job, JSON.stringify(job));
    await this.removeClaimUnderLock(job.jobId);
    this.state.pending = Math.max(0, this.state.pending - 1);
  }

  private applyTerminalStats(state: OutboxJobState): void {
    if (state === "stale") this.state.stale += 1;
    else if (state === "uncertain") this.state.uncertain += 1;
    else if (state === "exhausted") this.state.exhausted += 1;
    else if (state === "blocked") this.state.blocked += 1;
    else if (state === "corrupt") this.state.corrupt += 1;
    else if (state === "expired") this.state.expired += 1;
  }

  /** 隔离损坏文件；rename 失败时保留原文件并记诊断，不删除。 */
  private async quarantineFileUnderLock(file: string, reason: string): Promise<void> {
    const target = path.join(
      this.quarantineDirectory,
      `${path.basename(file, ".json")}.${reason}.${Date.now()}.json`,
    );
    try {
      await rename(file, target);
      await this.host.fsyncDir(this.directory);
      await this.host.fsyncDir(this.quarantineDirectory);
    } catch (error) {
      this.state.lastError = describeError(error);
    }
  }

  private async totalBytesUnderLock(): Promise<number> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch {
      return 0;
    }
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        total += (await lstat(path.join(this.directory, entry.name))).size;
      } catch {
        // 读不到大小不阻止写入判断；put 之后仍会 fsync。
      }
    }
    try {
      const quarantined = await readdir(this.quarantineDirectory, { withFileTypes: true });
      for (const entry of quarantined) {
        if (!entry.isFile()) continue;
        try {
          total += (await lstat(path.join(this.quarantineDirectory, entry.name))).size;
        } catch {
          // 同上。
        }
      }
    } catch {
      // quarantine 不存在不影响总配额判断。
    }
    return total;
  }

  /**
   * 与具体 job 状态无关的过期清理：按 mtime 删除超过 JOB_TTL 的 `.json`/`.claim`，
   * 隔离文件单独按 24 小时/256KiB 清理。它先于扫描执行，避免终态记录把扫描上限占满。
   */
  private async sweepExpiredUnderLock(): Promise<void> {
    const now = Date.now();
    try {
      const entries = await readdir(this.directory, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".json") && !entry.name.endsWith(".claim")) continue;
        const file = path.join(this.directory, entry.name);
        try {
          const info = await lstat(file);
          if (now - info.mtimeMs > JOB_TTL_MS) await this.removeFileUnderLock(file);
        } catch {
          // 并发删除/权限问题留给后续步骤报告。
        }
      }
    } catch {
      return;
    }
    try {
      const quarantined = await readdir(this.quarantineDirectory, { withFileTypes: true });
      let total = 0;
      const files: Array<{ name: string; mtimeMs: number; size: number }> = [];
      for (const entry of quarantined) {
        if (!entry.isFile()) continue;
        try {
          const info = await lstat(path.join(this.quarantineDirectory, entry.name));
          files.push({ name: entry.name, mtimeMs: info.mtimeMs, size: info.size });
          total += info.size;
        } catch {
          // 忽略并发删除。
        }
      }
      files.sort((left, right) => left.mtimeMs - right.mtimeMs);
      for (const file of files) {
        const expired = now - file.mtimeMs > QUARANTINE_TTL_MS;
        if (!expired && total <= MAX_QUARANTINE_BYTES) continue;
        await this.removeFileUnderLock(path.join(this.quarantineDirectory, file.name));
        total -= file.size;
      }
    } catch {
      // quarantine 不存在时没有可清理的。
    }
  }

  /**
   * 配额不足时只清理终态记录（最旧优先）；绝不删除未过期的 pending/running。
   * 清完仍放不下就让 put 失败，由上层明确告警。
   */
  private async makeRoomUnderLock(jobs: OutboxJobRecord[], incomingBytes: number): Promise<void> {
    let total = await this.totalBytesUnderLock();
    if (total + incomingBytes <= MAX_OUTBOX_BYTES) return;
    const terminal = jobs
      .filter((job) => TERMINAL_STATES.has(job.state))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    for (const job of terminal) {
      await this.removeFileUnderLock(this.jobPath(job.jobId));
      await this.removeClaimUnderLock(job.jobId);
      total = await this.totalBytesUnderLock();
      if (total + incomingBytes <= MAX_OUTBOX_BYTES) return;
    }
  }

  private claimLiveness(claim: OutboxClaimRecord): ClaimLiveness {
    if (typeof claim.hostname !== "string" || claim.hostname !== hostname()) return "unknown";
    if (!Number.isInteger(claim.pid) || claim.pid <= 0) return "unknown";
    try {
      process.kill(claim.pid, 0);
      return "alive";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
  }

  private jobPath(jobId: string): string {
    return path.join(this.directory, `${jobId}.json`);
  }

  private claimPath(jobId: string): string {
    return path.join(this.directory, `${jobId}.claim`);
  }
}

/* ------------------------------ 校验与清理 ------------------------------ */

/** 磁盘前的最后一道防线：脱敏 + 裁剪到硬上限；不改调用方的对象。 */
function prepareJobForDisk(job: OutboxJobRecord): OutboxJobRecord {
  const task = redactSecrets(job.task).text;
  const entries = job.entries.map((entry) => {
    if (entry.kind !== "assistant") {
      // 工具条目只允许元数据；即使调用方误传正文/参数，也不能写进磁盘。
      return {
        kind: "tool" as const,
        ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
        ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
        ...(entry.isError === undefined ? {} : { isError: entry.isError }),
      };
    }
    const content = redactSecrets(entry.content ?? "").text;
    return { ...entry, content: clip(content, 400) };
  });
  const next: OutboxJobRecord = {
    ...job,
    task: clip(task, 8_000),
    entries: entries.slice(0, 64),
    directWrites: job.directWrites.slice(0, 32),
    omittedToolOutput: true,
    redacted: job.redacted || task !== job.task ||
      entries.some((entry, index) =>
        entry.kind === "assistant" && entry.content !== job.entries[index]?.content),
    runStatus: job.runStatus,
    evidenceRange: (job.evidenceRange ?? []).slice(0, 64),
    libraryId: job.libraryId,
    forgetEpoch: job.forgetEpoch,
  };
  return next;
}

/** 清空待抽取正文，只保留脱敏诊断元数据。 */
function purgeJobText(job: OutboxJobRecord): void {
  job.task = "";
  job.entries = [];
  job.directWrites = [];
}

function validateJob(value: unknown, jobId: string): OutboxJobRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const job = value as Record<string, unknown>;
  if (job.version !== OUTBOX_VERSION) return undefined;
  if (job.jobId !== jobId || !UUID.test(jobId)) return undefined;
  if (job.sourceSessionId !== undefined && job.sourceSessionId !== null &&
    (typeof job.sourceSessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(job.sourceSessionId))) return undefined;
  if (job.runId !== undefined && (typeof job.runId !== "string" || !UUID.test(job.runId))) return undefined;
  if (job.kind !== "live" && job.kind !== "recovery") return undefined;
  if (typeof job.createdAt !== "string" || !Number.isFinite(Date.parse(job.createdAt))) return undefined;
  if (typeof job.expiresAt !== "string" || !Number.isFinite(Date.parse(job.expiresAt))) return undefined;
  if (!Number.isSafeInteger(job.generation) || (job.generation as number) < 0) return undefined;
  if (!Number.isFinite(job.runStartedAt)) return undefined;
  if (typeof job.task !== "string" || job.task.length > 8_000) return undefined;
  if (typeof job.failed !== "boolean") return undefined;
  if (!Array.isArray(job.directWrites) || job.directWrites.length > 32) return undefined;
  if (!job.directWrites.every((item) => typeof item === "string" && LOGICAL_FILENAME.test(item))) {
    return undefined;
  }
  if (!Array.isArray(job.entries) || job.entries.length > 64) return undefined;
  const entries: OutboxJobEntry[] = [];
  for (const raw of job.entries) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const entry = raw as Record<string, unknown>;
    if (entry.kind === "assistant") {
      if (typeof entry.content !== "string" || entry.content.length > 400) return undefined;
      entries.push({ kind: "assistant", content: entry.content });
      continue;
    }
    if (entry.kind !== "tool") return undefined;
    if (entry.content !== undefined || entry.toolArguments !== undefined) return undefined;
    if (entry.toolName !== undefined && typeof entry.toolName !== "string") return undefined;
    if (entry.toolCallId !== undefined && typeof entry.toolCallId !== "string") return undefined;
    if (entry.isError !== undefined && typeof entry.isError !== "boolean") return undefined;
    entries.push({
      kind: "tool",
      ...(entry.toolName === undefined ? {} : { toolName: entry.toolName as string }),
      ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId as string }),
      ...(entry.isError === undefined ? {} : { isError: entry.isError as boolean }),
    });
  }
  if (job.omittedToolOutput !== true) return undefined;
  if (typeof job.truncated !== "boolean" || typeof job.redacted !== "boolean") return undefined;
  if (typeof job.state !== "string" || !ALL_STATES.has(job.state)) return undefined;
  if (!Number.isSafeInteger(job.attempts) || (job.attempts as number) < 0 ||
    (job.attempts as number) > MAX_ATTEMPTS) return undefined;
  if (!Number.isSafeInteger(job.preRequestStarts) || (job.preRequestStarts as number) < 0 ||
    (job.preRequestStarts as number) > MAX_PRE_REQUEST_STARTS) return undefined;
  if (job.baselineFingerprint !== null &&
    (typeof job.baselineFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(job.baselineFingerprint))) {
    return undefined;
  }
  if (typeof job.baselineComplete !== "boolean") return undefined;
  if (job.lastAttemptAt !== null && typeof job.lastAttemptAt !== "string") return undefined;
  if (job.lastOutcome !== null && job.lastOutcome !== "applied" && job.lastOutcome !== "done" &&
    job.lastOutcome !== "other" && job.lastOutcome !== "partial" && job.lastOutcome !== "failed") {
    return undefined;
  }
  if (job.lastError !== null && (typeof job.lastError !== "string" || job.lastError.length > 200)) {
    return undefined;
  }
  if (job.blockedReason !== null && typeof job.blockedReason !== "string") return undefined;
  const runStatus = job.runStatus === undefined
    ? (job.failed === true ? "failed" : "success")
    : job.runStatus;
  if (runStatus !== "success" && runStatus !== "failed") return undefined;
  const evidenceRange = job.evidenceRange === undefined
    ? []
    : job.evidenceRange;
  if (!Array.isArray(evidenceRange) || evidenceRange.length > 64 ||
    !evidenceRange.every((item) => typeof item === "string")) return undefined;
  return {
    version: OUTBOX_VERSION,
    jobId,
    kind: job.kind,
    ...(job.sourceSessionId === undefined ? {} : { sourceSessionId: job.sourceSessionId }),
    ...(job.runId === undefined ? {} : { runId: job.runId }),
    createdAt: job.createdAt,
    expiresAt: job.expiresAt,
    generation: job.generation as number,
    runStartedAt: job.runStartedAt as number,
    task: job.task,
    failed: job.failed,
    directWrites: job.directWrites as string[],
    entries,
    omittedToolOutput: true,
    truncated: job.truncated,
    redacted: job.redacted,
    state: job.state as OutboxJobState,
    attempts: job.attempts as number,
    preRequestStarts: job.preRequestStarts as number,
    baselineFingerprint: job.baselineFingerprint as string | null,
    baselineComplete: job.baselineComplete,
    lastAttemptAt: (job.lastAttemptAt as string | null) ?? null,
    lastOutcome: (job.lastOutcome as OutboxJobRecord["lastOutcome"]) ?? null,
    lastError: (job.lastError as string | null) ?? null,
    blockedReason: (job.blockedReason as string | null) ?? null,
    runStatus,
    evidenceRange: evidenceRange as string[],
    libraryId: typeof job.libraryId === "string" ? job.libraryId : undefined,
    forgetEpoch: Number.isSafeInteger(job.forgetEpoch) && (job.forgetEpoch as number) >= 0
      ? (job.forgetEpoch as number)
      : undefined,
  };
}

function validateClaim(value: unknown, jobId: string): OutboxClaimRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const claim = value as Record<string, unknown>;
  if (claim.version !== OUTBOX_VERSION || claim.jobId !== jobId) return undefined;
  if (typeof claim.token !== "string" || !UUID.test(claim.token)) return undefined;
  if (!Number.isInteger(claim.pid) || (claim.pid as number) <= 0) return undefined;
  if (typeof claim.hostname !== "string" || claim.hostname === "") return undefined;
  if (typeof claim.startedAt !== "string" || !Number.isFinite(Date.parse(claim.startedAt))) {
    return undefined;
  }
  if (!Number.isSafeInteger(claim.attempt) || (claim.attempt as number) < 0) return undefined;
  return {
    version: OUTBOX_VERSION,
    jobId,
    token: claim.token,
    pid: claim.pid as number,
    hostname: claim.hostname,
    startedAt: claim.startedAt,
    attempt: claim.attempt as number,
  };
}

/** 按字符裁剪；空串原样。 */
function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** 诊断也要脱敏：模型/HTTP 错误正文可能带凭据，不能原样落盘。 */
function redactDiagnostic(text: string): string {
  return clip(redactSecrets(text).text, 200);
}

/** 非空兜底文案；诊断必须能说清是哪一步失败。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
