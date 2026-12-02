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
   * 已存在时先判断能否安全回收：同主机 + PID 不存在才删。任何不确定的情况都抛
   * `SessionLockError`，调用方应把它当成「另一个进程正在使用」并停止。
   */
  async acquire(): Promise<void> {
    const record: LockRecord = {
      token: this.token,
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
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
        if (attempt === 1 || !(await this.reclaimIfDead())) {
          throw new SessionLockError(
            `session is locked by another process: ${this.file}`,
          );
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
   */
  private async reclaimIfDead(): Promise<boolean> {
    let record: Partial<LockRecord>;
    try {
      record = JSON.parse(await readFile(this.file, "utf8")) as Partial<LockRecord>;
    } catch {
      return false;
    }
    if (typeof record.pid !== "number" || record.hostname !== hostname()) return false;
    if (processAlive(record.pid)) return false;
    try {
      await unlink(this.file);
      return true;
    } catch {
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
