/**
 * 会话独占锁；Store/Dream 复用原子 owner 发布与陈旧锁回收互斥。
 * 先完整写入临时文件，再用原子 hardlink 发布，避免崩溃留下半条 owner。
 * 仅回收可证明已退出的本机 owner；SQLite 只提供回收临界区的 OS 文件锁，
 * 进程死亡自动释放，不存业务数据，也不在模型请求期间持有。
 */
import { hostname } from "node:os";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

interface LockRecord {
  token: string;
  pid: number;
  hostname: string;
  startedAt: string;
}

/** 先落盘完整 owner，再原子创建目标名；EEXIST 表示已有持有者。 */
export function publishOwnerLock(file: string, record: LockRecord): void {
  const temporary = file + ".owner-" + randomUUID();
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(record), "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    linkSync(temporary, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch { /* 不改变真实发布结果。 */ }
  }
}

/** 同目录回收者共用 OS 所有权；不能删除此数据库路径。 */
export async function withReclaimGuard<T>(file: string, operation: () => T): Promise<T | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path.join(path.dirname(file), ".agent-lock-reclaim.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout=0");
    try {
      database.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) return undefined;
      throw error;
    }
    try { return operation(); }
    finally { database.exec("ROLLBACK"); }
  } finally {
    database.close();
  }
}

function readOwner(file: string): Partial<LockRecord> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Partial<LockRecord> : undefined;
  } catch { return undefined; }
}

export function isDeadLocalOwner(holder: { token?: unknown; pid?: unknown; hostname?: unknown }): boolean {
  if (typeof holder.token !== "string" || holder.token === "" || holder.hostname !== hostname()) return false;
  const pid = holder.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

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
  constructor(file: string) { this.file = file; }

  async acquire(): Promise<void> {
    const record: LockRecord = {
      token: this.token, pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        publishOwnerLock(this.file, record);
        this.held = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = readOwner(this.file);
      if (holder === undefined || !isDeadLocalOwner(holder)) break;
      const reclaimed = await withReclaimGuard(this.file, () => {
        const current = readOwner(this.file);
        if (current?.token !== holder.token) return true;
        if (current === undefined || !isDeadLocalOwner(current)) return false;
        try { unlinkSync(this.file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        return true;
      });
      if (reclaimed !== true) break;
    }
    throw new SessionLockError("session is locked by another process: " + this.file +
      "; if ownership cannot be verified, confirm no process is using it before manual cleanup");
  }

  async release(): Promise<void> {
    if (!this.held) return;
    this.held = false;
    const current = readOwner(this.file);
    if (current?.token !== this.token) return;
    try { unlinkSync(this.file); } catch { /* 已死 owner 可安全回收。 */ }
  }
}
