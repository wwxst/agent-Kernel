/**
 * 文件目的：保证同一个会话文件在同一时刻只有一个写入进程，防止两个进程 resume 同一会话时互相覆盖历史。
 *
 * 为什么需要独占锁：JSONL 的「单写者顺序追加」只有在单写者时成立。两个进程同时追加，
 * 记录会交错，parentUuid 链断掉；崩溃恢复也会把同一批 tool-result 补两遍。
 *
 * 文件职责：用 `wx` 原子创建一个 `<session>.lock` 文件（0600），写入 pid/hostname/时间；
 * 释放时只删除自己创建的锁。锁文件已存在时，只有「同主机且 PID 已死」才回收 ——
 * 远端主机、活进程、读不出的锁一律拒绝，宁可让用户等，也不冒两个写者的风险。
 * 不负责会话内容、不负责 writer 生命周期（归 `session.ts`）。
 *
 * 内容目录：
 *   - `SessionLockError`：拿到锁失败时抛出，文案带锁路径与原因。
 *   - `SessionLock`：`acquire()` 建锁、`release()` 删自己的锁、`reclaimIfDead()` 回收已死进程的锁。
 *
 * 模块关系：只依赖 Node 内置模块；由 `session.ts` 在打开已有会话时使用。
 */
import { hostname } from "node:os";
import { open, readFile, rename, unlink } from "node:fs/promises";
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
   * 已存在时先判断能否安全回收：同主机 + PID 不存在才尝试。回收**不能直接 unlink**：
   * 读完死锁内容到删除之间，另一个进程可能已经回收并写入了自己的新锁；直接删会把
   * 活锁删掉，两个写者同时存在。这里先把旧锁 rename 到一个私有临时名再检查内容，
   * 内容仍是「刚读到的死锁」才删除，否则原样放回。
   *
   * 任何不确定的情况都抛 `SessionLockError`，调用方应把它当成「另一个进程正在使用」。
   */
  async acquire(): Promise<void> {
    const record: LockRecord = {
      token: this.token,
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 3; attempt++) {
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
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!(await this.reclaimIfDead())) {
          throw new SessionLockError(`session is locked by another process: ${this.file}`);
        }
      }
    }
    throw new SessionLockError(`session is locked by another process: ${this.file}`);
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

  /**
   * 锁属于本机且 PID 已死时回收；返回是否回收成功。
   *
   * `process.kill(pid, 0)` 抛 ESRCH 才是「确定不存在」；EPERM 说明进程活着但属于别人，
   * 同样不能抢。远端主机名不匹配、内容损坏、PID 就是自己，全部按「活锁」处理。
   *
   * 回收竞态：先用 rename 把旧锁挪到私有临时名。rename 是原子的，且只移动「那一刻
   * 路径上的那个文件」；如果另一个进程在这之前已经替换了锁，移动到的就是它的新锁 ——
   * 此时内容不是我们读到的死锁，必须原样 rename 回去，绝不能删。
   */
  private async reclaimIfDead(): Promise<boolean> {
    let stale: LockRecord;
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
      stale = JSON.parse(raw) as LockRecord;
    } catch {
      return false;
    }
    if (typeof stale.pid !== "number" || stale.hostname !== hostname()) return false;
    if (processAlive(stale.pid)) return false;

    const parked = `${this.file}.reclaim-${this.token}`;
    try {
      await rename(this.file, parked);
    } catch {
      // 另一个进程刚好先一步处理了；交给下一轮 acquire 重试。
      return true;
    }
    try {
      const moved = await readFile(parked, "utf8");
      if (moved !== raw) {
        // 挪走的是别人的新锁：原样放回。放回失败也不删，宁可让下次 acquire 报锁占用。
        await rename(parked, this.file).catch(() => {});
        return false;
      }
      await unlink(parked).catch(() => {});
      return true;
    } catch {
      // 读不到临时文件：保守放回，避免误删。
      await rename(parked, this.file).catch(() => {});
      return false;
    }
  }
}

/** 进程是否存在；ESRCH 才算确定死亡，其他错误按「可能活着」处理。 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
