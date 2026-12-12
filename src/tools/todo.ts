/**
 * 文件目的：让编码 Agent 用可更新的任务清单跟踪复杂工作的进度，而不是只靠模型临时记忆。
 *
 * 文件职责：校验完整的 TodoWrite 清单、原子替换当前计划、把进度渲染成工具结果；
 * 不负责调度任务、自动认定任务完成、跨进程持久化或终端界面（分别由模型、后续课程与 UI 负责）。
 *
 * 内容目录：
 *   - `TodoManager`：在同一个 Agent 会话中保留并更新计划，拒绝不合法的整体替换。
 *   - `createTodoTool()`：为现有 ToolRegistry 暴露 `todo_write` 的结构化工具说明书。
 *   - `TODO_PLANNING_GUIDANCE`：告诉模型复杂任务何时写计划、何时更新，简单任务无需硬套。
 *
 * 模块关系：只依赖 `protocol/types.ts` 的 Tool 类型；由 `cli.ts` 每次创建 Agent 时装配，
 * `ToolRegistry.execute()` 负责参数校验、Hooks 和错误折文本，模型通过工具结果获知最新计划。
 */
import type { Tool } from "../protocol/types.ts";

const MAX_TODOS = 20;
const MAX_CONTENT_CHARS = 200;
const VALID_STATUSES = new Set(["pending", "in_progress", "done"]);

type TodoStatus = "pending" | "in_progress" | "done";
interface Todo { content: string; status: TodoStatus }

/** 对模型输入进行原子校验；拒绝后保留上一份有效计划。 */
export class TodoManager {
  private todos: Todo[] = [];

  update(input: unknown): string {
    if (!Array.isArray(input)) throw new Error('todos must be an array');
    if (input.length > MAX_TODOS) throw new Error(`todos must contain at most ${MAX_TODOS} items`);

    const next: Todo[] = [];
    const seen = new Set<string>();
    let active = 0;
    for (const [index, raw] of input.entries()) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`todos[${index}] must be an object`);
      }
      const item = raw as Record<string, unknown>;
      if (typeof item.content !== "string") throw new Error(`todos[${index}].content must be a string`);
      // 检查原始文本，再清理普通首尾空白；不能让 trim() 吞掉换行或 Unicode 行分隔符。
      // C0/C1 控制字符（含 DEL、U+0085）和 Unicode 行/段分隔符（U+2028、U+2029）一律拒绝。
      if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(item.content)) {
        throw new Error("todos[" + index + "].content must be a single line without control characters or line separators");
      }
      const content = item.content.trim();
      if (content === "") throw new Error("todos[" + index + "].content must not be blank");
      if (content.length > MAX_CONTENT_CHARS) {
        throw new Error("todos[" + index + "].content must be at most " + MAX_CONTENT_CHARS + " characters");
      }
      if (seen.has(content)) throw new Error(`duplicate todo: ${content}`);
      seen.add(content);
      if (typeof item.status !== "string" || !VALID_STATUSES.has(item.status)) {
        throw new Error(`todos[${index}].status must be pending, in_progress, or done`);
      }
      const status = item.status as TodoStatus;
      if (status === "in_progress") active++;
      next.push({ content, status });
    }
    if (active > 1) throw new Error("only one todo may be in_progress");

    this.todos = next;
    return this.render();
  }

  /** 返回当前计划的只读文本快照；供模型获得状态，不能通过引用改写内部数组。 */
  render(): string {
    if (this.todos.length === 0) return "Todo list cleared (0 tasks).";
    const done = this.todos.filter((todo) => todo.status === "done").length;
    const symbols: Record<TodoStatus, string> = { pending: " ", in_progress: "~", done: "x" };
    return `Todo list (${done}/${this.todos.length} done):\n` +
      this.todos.map((todo, index) => `${index + 1}. [${symbols[todo.status]}] ${todo.content} (${todo.status})`).join("\n");
  }

  /**
   * 压缩后恢复用的只读快照：内容是当前真实计划，不改状态、不触发工具。
   * 空清单返回 undefined，避免把「已清空」伪装成仍有一项待办。
   */
  contextAttachment(): { type: "todo"; sourceKey: string; revision: string; content: string } | undefined {
    if (this.todos.length === 0) return undefined;
    const content = this.render();
    return { type: "todo", sourceKey: "todo/current", revision: content, content };
  }
}

/** 只暴露一个完整清单写入工具；没有独立的任务调度或持久存储。 */
export function createTodoTool(manager: TodoManager): Tool {
  return {
    name: "todo_write",
    // 写入当前任务计划的完整列表，状态用 pending、in_progress 或 done 表示。
    // 最多 20 项，同一时刻最多一项处于 in_progress；每次调用都会替换整个列表。
    // 措辞沿用 Claude Code 的 task 工具说明（见 ADR-0032）：它帮模型规划工作、也帮用户看到进度。
    description: "Use this tool to plan and track work; it helps the user follow your progress. " +
      "Write the full task plan with pending, in_progress, or done statuses. " +
      "Mark each task completed as soon as it's done; don't batch up multiple tasks before marking them completed. " +
      "At most 20 tasks and at most one in_progress. Each call replaces the whole list.",
    parameters: {
      type: "object",
      properties: {
        // 当前计划的完整清单；传空数组会清除计划。
        todos: {
          type: "array", description: "Complete task list; an empty array clears it.",
          items: {
            type: "object",
            properties: {
              // 一个具体、可验证的任务步骤，200 字符以内，单行。
              content: { type: "string", description: "Concrete, verifiable step (max 200 characters; single line)." },
              // 任务的三个状态之一：待执行、进行中或已完成。
              status: { type: "string", description: "One of: pending, in_progress, done." },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
    run: async (args) => manager.update(args.todos),
  };
}

/**
 * 只装进实际提供了 todo_write 的 CLI Agent 提示词，避免影响独立的 Agent 单元测试。
 *
 * 资料包里没有 TodoWrite 的独立提示词（2.1.304 已换成 task 工具），所以这里复用
 * Claude Code「Using your tools」一节里关于计划工具的几句话（见 ADR-0032），
 * 再加上本仓库「同一时刻最多一项进行中」的约束。
 */
export const TODO_PLANNING_GUIDANCE = [
  // 用 todo_write 计划和跟踪工作，它帮用户看清进行到哪一步。
  "Use todo_write to plan and track your work; it helps the user follow your progress.",
  // 多步骤任务在动手前先列一份简明、可验证的计划。
  "For multi-step tasks, break the work into a concise, verifiable plan before doing it.",
  // 每完成一步立刻把状态改成 done，不要攒一批再改。
  "Mark each task completed as soon as it's done; don't batch up multiple tasks before marking them completed.",
  // 同一时刻最多一项进行中；没验证过的一步不要标 done。
  "Keep no more than one item in_progress, and mark a step done only after verifying it.",
  // 简单的单步请求不需要计划。
  "Skip the plan for simple single-step requests.",
].join("\n");
