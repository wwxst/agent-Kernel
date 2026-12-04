/**
 * 文件目的：Auto Memory 落盘前的秘密脱敏。Outbox 会把用户 task/assistant 文本写到磁盘，这些文本可能
 * 含 token、私钥或 `password=...`；没有这一层，恢复队列就会变成第二份凭据副本。
 *
 * 文件职责：只提供高置信秘密模式、`containsSecret()` 与 `redactSecrets()`；不负责路径、文件读写或
 * 记忆策略。`store.ts` 的主题校验与 `outbox.ts` 的 job 写入共用同一份模式，避免两处口径漂移。
 *
 * 内容目录：
 *   - `SECRET_PATTERNS`：私钥块、常见 token 前缀、字段名+值、Bearer/Basic。
 *   - `containsSecret()`：只判断是否命中，给 store 的拒绝路径用。
 *   - `redactSecrets()`：把所有命中替换为 `[redacted]`，返回是否发生过替换。
 *
 * 模块关系：memory 目录内部叶子；不依赖其它 memory 模块，也不依赖 Node 文件系统。
 */

/**
 * 高置信秘密的形态。口径与 ADR-0021 的「字段名 + token 前缀 + 私钥」一致；
 * 这里不 import `core/tool-log.ts`，存储层不反向依赖日志模块。
 */
export const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:github_pat_[A-Za-z0-9_]{8,}|ghp_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]{8,}|AKIA[A-Z0-9]{8,})/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie|credential|private[_-]?key|client[_-]?secret)\b\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s\n,;)]+)/i,
  /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
];

/** 文本是否命中任一高置信秘密模式；命中即拒绝写入主题。 */
export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 把所有命中替换为 `[redacted]`。
 *
 * 循环到稳定：一次替换可能把两段相邻秘密拼成新的命中（例如字段名恰好落在替换边界）。
 * 模式数量固定、替换文本变短，不会无限循环。
 */
export function redactSecrets(text: string): { text: string; redacted: boolean } {
  let current = text;
  let redacted = false;
  for (;;) {
    let next = current;
    for (const pattern of SECRET_PATTERNS) {
      next = next.replace(pattern, () => {
        redacted = true;
        return "[redacted]";
      });
    }
    if (next === current) return { text: current, redacted };
    current = next;
  }
}
