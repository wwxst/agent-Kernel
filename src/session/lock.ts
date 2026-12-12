/**
 * 文件目的：保证同一个会话文件在同一时刻只有一个写入进程，防止两个进程 resume 同一会话时互相覆盖历史。
 *
 * 为什么需要独占锁：JSONL 的「单写者顺序追加」只有在单写者时成立。两个进程同时追加，
 * 记录会交错，parentUuid 链断掉；崩溃恢复也会把同一批 tool-result 补两遍。
 *
 * 文件职责：用 `wx` 原子创建一个 `<session>.lock` 文件（0600），写入 pid/hostname/时间；
 * 释放时只删除自己创建的锁。锁已存在时一律拒绝，不做自动回收 —— 回收存在无法关闭的竞态，
 * 宁可让用户确认后手工删锁，也不冒两个写者的风险。
 * 不负责会话内容、不负责 writer 生命周期（归 `session.ts`）。
 *
 * 内容目录：
 *   - `SessionLockError`：拿到锁失败时抛出，文案带锁路径与原因。
 *   - `SessionLock`：`acquire()` 用 `wx` 原子建锁、`release()` 只删自己的锁。
 *
 * 模块关系：只依赖 Node 内置模块；由 `session.ts` 在打开已有会话时使用。
 */
import { hostname } from "node:os";
import { open, readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";

/** 锁内容；只是诊断与存活判断用，不参与业务。 */
interface LockRecord {
  token: string;
  pid: number;
  hostname: string;
  startedAt: string;
}

/** 获取会话锁失败。 */
export class SessionLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionLockError";
  }
}

export class SessionLock {
  private readonly file: string;
  private readonly token = randomUUID();
  private held = false;

  constructor(file: string) {
    this.file = file;
  }

  /**
   * 尝试拿锁。
   *
   * 采用 `wx` 原子创建：内核保证同名文件只有一个创建者成功，这是本模块唯一依赖的互斥原语。
   * 已存在时**不做自动回收**：任何「读内容 → 判断 PID 死了 → 删除」都存在
   * 「判断之后、删除之前另一个进程已经接管」的窗口，rename/unlink 都关不掉它。
   * 锁冲突一律报 `SessionLockError`，由用户显式处理（确认没有其他进程后删锁）。
   *
   * 代价：进程被 SIGKILL 后锁会残留，需要人工删除。这是明确的取舍：
   * 宁可让用户看到「会话被锁」，也不能在两个写者之间产生静默的历史损坏。
   */
  async acquire(): Promise<void> {
    const record: LockRecord = {
      token: this.token,
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
    };
    try {
      const handle = await open(this.file, "wx", 0o600);
      try {
        await handle.write(JSON.stringify(record));
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.held = true;
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const detail = await describeHolder(this.file);
        throw new SessionLockError(
          `session is locked by another process: ${this.file}${detail === "" ? "" : ` (${detail})`}; ` +
            "if you are sure no other process is using it, delete the lock file",
        );
      }
      throw error;
    }
  }

  /** 只删除自己创建的锁；不是自己的一律不动。 */
  async release(): Promise<void> {
    if (!this.held) return;
    this.held = false;
    try {
      const current = JSON.parse(await readFile(this.file, "utf8")) as Partial<LockRecord>;
      if (current.token !== this.token) return;
    } catch {
      // 读不出就不删：可能已经是别人的锁，删掉会让两个写者同时存在。
      return;
    }
    await unlink(this.file).catch(() => {});
  }
}

/** 锁内容的诊断摘要：只报持有者身份，不参与任何回收判断。 */
async function describeHolder(file: string): Promise<string> {
  try {
    const record = JSON.parse(await readFile(file, "utf8")) as Partial<LockRecord>;
    const pid = typeof record.pid === "number" ? record.pid : "unknown";
    const host = typeof record.hostname === "string" ? record.hostname : "unknown";
    return `pid ${pid} on ${host}`;
  } catch {
    return "";
  }
}
