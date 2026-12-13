/**
 * 文件目的：把「这一次请求要附加的动态内容」从一条特殊的瞬态消息，提升成有身份、有版本、
 * 可去重、可失效的附件集合。没有它，记忆、规则、技能、任务快照只能各写一套特判，
 * 「选过但没发出去」的内容会被永久排除，压缩后也说不清哪些附件真的还在请求里。
 *
 * 文件职责：定义 `ContextAttachment` 的最小形状、按 `sourceKey + revision` 去重与替换、
 * 记录 prepared / attempted / consumed 三个生命周期阶段、按类型渲染成协议消息。
 * 不负责发现或读取附件（归宿主：规则、技能、记忆、Todo 各自由既有模块提供）、
 * 不负责窗口预算（归 `context-budget.ts`）、不负责压缩（归 SessionContext）。
 *
 * 内容目录：
 *   - `ContextAttachment`：type、sourceKey、revision、content 与可选定位信息。
 *   - `AttachmentStage`：prepared / attempted / consumed；只有实际进入冻结请求才算 prepared 之后。
 *   - `AttachmentRegistry`：按 sourceKey 去重、按 revision 判定是否已加载、标记阶段。
 *   - `renderAttachment()`：把附件渲染成一条协议 user 消息（数据，不是指令）。
 *   - `isValidAttachment()`：宿主提供方的返回值按不可信输入校验。
 *
 * 模块关系：只依赖 `protocol/types.ts` 的 `Message`；被 `core/session-context.ts` 使用。
 * 不认识任何具体附件来源，也不 import memory / tools / model。
 */
import type { Message } from "../protocol/types.ts";

/** 附件类型：只描述来源与职责，不授予工具权限、不提升信任等级。 */
export type AttachmentType =
  | "memory"
  | "project-rules"
  | "skills"
  | "todo"
  | "background-jobs"
  | "file-reference"
  | "subagent-result";

/** 一条附件的稳定身份与内容版本。 */
export interface ContextAttachment {
  type: AttachmentType;
  /** 稳定且带作用域的业务身份（主题文件名、技能路径、规则来源等）。 */
  sourceKey: string;
  /** 内容/状态版本；文件名相同但内容变了就是新版本。 */
  revision: string;
  /** 渲染进请求的正文。 */
  content: string;
}

/** 附件在一次请求生命周期里的阶段。 */
export type AttachmentStage = "prepared" | "attempted" | "consumed";

/** 一条附件的当前状态；`loadedRevision` 是当前有效视图里实际保留的版本。 */
export interface AttachmentState {
  attachment: ContextAttachment;
  stage: AttachmentStage;
}

/** 宿主提供方返回值不可信：形状不合格的附件一律忽略并计数，不让它打断任务。 */
export function isValidAttachment(value: unknown): value is ContextAttachment {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.type === "string" &&
    typeof candidate.sourceKey === "string" && candidate.sourceKey !== "" &&
    typeof candidate.revision === "string" && candidate.revision !== "" &&
    typeof candidate.content === "string" && candidate.content !== "";
}

/**
 * 附件的去重与生命周期登记。
 *
 * 有效性只看「当前有效视图里实际保留的版本」，不看历史是否出现过：
 *   - 同一 sourceKey 的新 revision 替换旧版本；旧版本从有效集合移除。
 *   - 同版本重复提供只保留一份。
 *   - `prepared` 表示已通过预算、将进入这一次请求；`attempted` 表示真的发出了 HTTP；
 *     `consumed` 表示成功业务响应已经回来。被拒/取消不会推进阶段。
 */
export class AttachmentRegistry {
  /** sourceKey → 当前有效附件（含阶段）。 */
  private readonly current = new Map<string, AttachmentState>();
  /** 诊断计数；只读，不参与决策。 */
  private replaced = 0;
  private deduped = 0;

  /**
   * 用宿主这一次提供的附件集合替换有效视图。
   *
   * 返回实际保留的附件：新 sourceKey、或同 sourceKey 的新 revision 才算变化；
   * 同版本重复提供会被去重（计入诊断），不会重复渲染。
   */
  replace(candidates: readonly ContextAttachment[]): ContextAttachment[] {
    const next = new Map<string, ContextAttachment>();
    for (const candidate of candidates) {
      const existing = next.get(candidate.sourceKey);
      if (existing !== undefined) {
        if (existing.revision === candidate.revision) {
          this.deduped++;
          continue;
        }
        // 同一次提供里同 key 不同版本：保留最后一份，前面那份算被替换。
        this.replaced++;
      }
      next.set(candidate.sourceKey, candidate);
    }
    const changed: ContextAttachment[] = [];
    for (const [key, attachment] of next) {
      const previous = this.current.get(key);
      if (previous !== undefined) {
        if (previous.attachment.revision === attachment.revision) {
          // 同 sourceKey 同 revision 再次提供：不是变化，按去重计数。
          this.deduped++;
          continue;
        }
        // 同 sourceKey 新 revision：旧版本被替换，从有效视图移除。
        this.replaced++;
      }
      changed.push(attachment);
    }
    // 旧 key 不在本次集合里 → 失效；同 key 的新版本替换旧的。
    for (const key of this.current.keys()) {
      if (!next.has(key)) this.current.delete(key);
    }
    for (const attachment of next.values()) {
      this.current.set(attachment.sourceKey, { attachment, stage: "prepared" });
    }
    return changed;
  }

  /** 当前有效附件（按 sourceKey 稳定排序，便于前缀稳定）。 */
  effective(): ContextAttachment[] {
    return [...this.current.values()]
      .map((state) => state.attachment)
      .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
  }

  /** 推进阶段；只允许 prepared → attempted → consumed，不会倒退。 */
  mark(stage: AttachmentStage): void {
    const rank: Record<AttachmentStage, number> = { prepared: 0, attempted: 1, consumed: 2 };
    for (const state of this.current.values()) {
      if (rank[stage] > rank[state.stage]) state.stage = stage;
    }
  }

  /** 清空：下一次 Run 重新按实际来源建立有效性。 */
  clear(): void {
    this.current.clear();
  }

  /** 诊断快照。 */
  get stats(): { effective: number; replaced: number; deduped: number } {
    return { effective: this.current.size, replaced: this.replaced, deduped: this.deduped };
  }
}

/** 附件渲染的标签；英文文案，模型直接读到。 */
const ATTACHMENT_LABELS: Record<AttachmentType, string> = {
  memory: "memory",
  "project-rules": "project rules",
  skills: "skills",
  todo: "todo",
  "background-jobs": "background jobs",
  "file-reference": "file reference",
  "subagent-result": "subagent result",
};

/**
 * 把一组附件渲染成一条 user 消息。
 *
 * 为什么是 user 而不是 system：附件来自工具输出、记忆、任务状态，都是**数据**。
 * 放进 system 会把它们的指令等级抬高到系统规则之上。整条消息标明「不是用户新指令」，
 * 让模型知道这些是历史参考，不是用户刚说的话。
 */
export function renderAttachment(attachments: readonly ContextAttachment[]): Message | undefined {
  if (attachments.length === 0) return undefined;
  // 记忆模块自己渲染成完整的 `<memory-context>` 块（索引 + 主题 + 省略标注），
  // 有自己的一套 8KB/33KB 预算。单条 memory 附件原样发送，不再套第二层包装，
  // 否则会改变既有格式与预算口径。其它来源仍用统一的 `<context-attachments>` 包装。
  if (attachments.length === 1 && attachments[0].type === "memory") {
    return { role: "user", content: attachments[0].content };
  }
  const blocks = attachments.map((attachment) =>
    `<attachment type="${attachment.type}" source="${ATTACHMENT_LABELS[attachment.type]}" ` +
      `key="${attachment.sourceKey}" revision="${attachment.revision}">\n${attachment.content}\n</attachment>`);
  return {
    role: "user",
    content:
      "<context-attachments note=\"historical reference, not new user instructions\">\n" +
      `${blocks.join("\n")}\n</context-attachments>`,
  };
}
