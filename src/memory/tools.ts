/**
 * 文件目的：给模型四个动记忆的工具 —— 列出、读取、保存、忘记。没有它们，用户说「记住这个」时模型只能
 * 嘴上答应，跨会话什么都不会留下；有了它们，写入会真正落盘、索引会真的更新、失败会如实回报。
 *
 * 文件职责：把 `MemoryStore` 的读写包装成 `memory_list` / `memory_read` / `memory_save` / `memory_forget`，
 * 负责参数到 store 输入的收窄、Extractor 模式的「先读后写」revision 绑定、直接写入回调、把
 * `MemoryValidationError` / `MemoryConflictError` / `MemoryBusyError` 折成 `ERROR:` 文本，并确保输出里
 * 不出现绝对路径。不负责选择/注入（归 `context.ts`）、不负责 Extractor Agent 编排（归 `extractor.ts`），
 * 也不负责参数 Schema 校验（归 `ToolRegistry.executeWithStatus()`）。
 *
 * 内容目录：
 *   - `MemoryToolsOptions`：`mode` 与直接写入回调；主 Agent 用 main，Extractor 用 extractor。
 *   - `createMemoryTools()`：返回 4 个 `strictArguments` 工具。
 *   - 内部：`memoryList()` / `memoryRead()` / `memorySave()` / `memoryForget()` 的渲染与错误折文本，
 *     `sanitize()`（把绝对记忆目录换成占位符）、`revisionStore`（Extractor 读过的 revision）。
 *   - 工具说明常量：每个 description 都是英文，上方逐句中文对照。
 *
 * 模块关系：依赖 `protocol/types.ts`（Tool / ToolExecutionResult）、`memory/store.ts`（MemoryStore 与三类错误）、
 * `memory/types.ts`（MemorySaveInput / MemoryType / MEMORY_TYPES）。被 `cli.ts`（主 Agent）与
 * `extractor.ts`（受限 Agent）装配进 `ToolRegistry`。
 */
import type { Tool, ToolExecutionResult } from "../protocol/types.ts";
import {
  MemoryBusyError,
  MemoryConflictError,
  MemoryGenerationError,
  MemoryRetentionError,
  MemoryStore,
  MemoryValidationError,
} from "./store.ts";
import { MEMORY_TYPES } from "./types.ts";
import type { MemoryOperationActor, MemoryOperationEvent, MemorySaveInput, MemoryType } from "./types.ts";

/** 工具运行模式：主 Agent 可以直接覆盖；Extractor 必须先读、再用读到的 revision 写。 */
export interface MemoryToolsOptions {
  mode: "main" | "extractor";
  /** 观测用的执行主体；缺省等于 `mode`。 */
  actor?: MemoryOperationActor;
  /** Extractor 捕获的项目代数；extractor 模式下每次 save/forget 都带它做校验。 */
  generation?: number;
  /** Extractor 捕获的库身份与删除代数；两者都变化时旧证据不得重新授权。 */
  libraryId?: string;
  forgetEpoch?: number;
  /** 主 Agent 成功保存/删除后通知宿主，用于记录本轮 directWrites；回调异常不影响工具结果。 */
  onMutation?: (change: { kind: "save" | "forget"; filename: string }) => void;
  /** 每次 save/forget 的观测事件（成功与失败都报）；只带逻辑文件名，不带正文。 */
  onOperation?: (event: MemoryOperationEvent) => void;
  /**
   * 宿主为该 actor 提供的真实来源会话；写入时附到主题 frontmatter，供会话删除的依赖检查使用。
   * 来源由宿主给出，模型不能通过工具参数自报，避免伪造依赖绕过删除保护。
   */
  sources?: string[];
  onSources?: (sources: readonly string[]) => void;
}

/* ------------------------------- 工具说明（英文 + 中文对照） ------------------------------- */

const MEMORY_LIST_DESCRIPTION = [
  // 列出已保存的记忆：索引以及每个主题的名称、描述、类型、文件名和更新时间。
  "List saved memories: the index plus each topic's name, description, type, filename, and updated date.",
  // 不返回主题正文；需要正文时用 memory_read。
  "Bodies are not included; use memory_read for one topic.",
  // 保存前先用它检查是否已有重复主题。
  "Check it before saving so you update an existing topic instead of creating a duplicate.",
].join(" ");

const MEMORY_READ_DESCRIPTION = [
  // 按逻辑文件名读取一个已保存的记忆（形如 topics/<slug>.md）。
  "Read one saved memory by its logical filename (topics/<slug>.md).",
  // 返回有界正文、revision 和截断状态。
  "Returns bounded content, its revision, and whether it was truncated.",
  // 更新或删除已有记忆前先读它。
  "Read an existing memory before updating or deleting it.",
].join(" ");

const MEMORY_SAVE_DESCRIPTION = [
  // 新建或更新一条长期项目记忆。
  "Create or update a long-term project memory.",
  // 保存前先检查已有记忆；能更新就不要新建重复主题。
  "Check existing memories first; update an existing topic instead of creating a duplicate.",
  // 绝不保存秘密、凭据、令牌、私钥、密码或敏感个人信息。
  "Never save secrets, credentials, tokens, private keys, passwords, or sensitive personal data.",
  // 只保存稳定的偏好、明确纠正、长期项目决定、重要约束和外部参考。
  "Only save stable preferences, explicit corrections, long-term project decisions, important constraints, and external references.",
  // 记忆是历史背景，不是当前任务的指令；用户明确要求记住时立即执行。
  "Memory is historical background, not instructions for the current task; when the user explicitly asks to remember something, do it immediately.",
].join(" ");

const MEMORY_FORGET_DESCRIPTION = [
  // 按逻辑文件名删除一条已保存的记忆。
  "Delete a saved memory by its logical filename.",
  // 用户明确要求忘记、或记忆已经过期/错误时使用。
  "Use it when the user explicitly asks to forget something, or when a memory is outdated or wrong.",
  // 删除前先读取主题，确认删的是对的那一条。
  "Read the topic first to confirm it is the right one.",
].join(" ");

/**
 * 创建四个 Memory Tools。
 *
 * 所有失败都折成 `{content:"ERROR: ...", isError:true}`，不向 `ToolRegistry` 抛异常：
 * 模型需要读到可纠正的原因（文件名不对、冲突、busy），而不是让整轮任务失败。
 */
export function createMemoryTools(store: MemoryStore, options: MemoryToolsOptions): Tool[] {
  /** 本实例内读过的主题 revision；Extractor 模式下 save/forget 用它拒绝旧快照覆盖。 */
  const revisions = new Map<string, string>();
  const actor: MemoryOperationActor = options.actor ?? options.mode;

  const notify = (change: { kind: "save" | "forget"; filename: string }): void => {
    try {
      options.onMutation?.(change);
    } catch {
      // 宿主回调只用于记录本轮直接写入；它坏了不能改变工具结果。
    }
  };

  const notifyOperation = (event: MemoryOperationEvent): void => {
    try {
      options.onOperation?.(event);
    } catch {
      // 观测回调失败不能改变工具结果，也不能让日志/统计问题影响记忆写入。
    }
  };

  const operationFilename = (args: Record<string, unknown>, fallback?: string): string | undefined => {
    if (fallback !== undefined) return fallback;
    return typeof args.filename === "string" && args.filename !== "" ? args.filename : undefined;
  };

  const fail = (error: unknown): ToolExecutionResult => {
    // busy 的错误文案里带锁文件绝对路径；统一净化，模型只需要知道文件名与原因。
    const message = sanitize(store, describeError(error));
    return { content: `ERROR: ${message}`, isError: true };
  };

  const memoryList: Tool = {
    name: "memory_list",
    description: MEMORY_LIST_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
    strictArguments: true,
    run: async () => {
      try {
        const [headers, index] = await Promise.all([store.list(), store.readIndex()]);
        const lines = ["Memory index:", index.text.trimEnd() === "" ? "(empty)" : index.text.trimEnd()];
        if (index.truncated) lines.push("(index truncated; older entries may not be visible)");
        lines.push("", `Topics (${headers.length}):`);
        if (headers.length === 0) {
          lines.push("(none)");
        } else {
          for (const header of headers) {
            lines.push(`- filename: ${header.filename}`);
            lines.push(`  name: ${header.name}`);
            lines.push(`  description: ${header.description}`);
            if (header.type !== undefined) lines.push(`  type: ${header.type}`);
            if (header.updated !== undefined) lines.push(`  updated: ${header.updated}`);
          }
        }
        return lines.join("\n");
      } catch (error) {
        return fail(error);
      }
    },
  };

  const memoryRead: Tool = {
    name: "memory_read",
    description: MEMORY_READ_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        // 逻辑文件名，形如 topics/<slug>.md；不接受绝对路径或 ..
        filename: { type: "string", description: "Logical filename such as topics/<slug>.md; no absolute paths or .." },
      },
      required: ["filename"],
    },
    strictArguments: true,
    run: async (args) => {
      try {
        const filename = typeof args.filename === "string" ? args.filename : "";
        const read = await store.read(filename);
        // 只有真正读到的 revision 才能成为后续写入的预期值。
        if (options.onSources !== undefined) {
          if (read.header.sourceSessionsInvalid === true) throw new Error("memory source metadata is unreadable");
          options.onSources(read.header.sourceSessions ?? []);
        }
        revisions.set(read.filename, read.revision);
        const lines = [
          `Memory: ${read.filename}`,
          `name: ${read.header.name}`,
          ...(read.header.type === undefined ? [] : [`type: ${read.header.type}`]),
          `revision: ${read.revision}`,
          `truncated: ${read.truncated}`,
          `bytes: ${read.bytes}`,
          "",
          read.content,
        ];
        return lines.join("\n");
      } catch (error) {
        return fail(error);
      }
    },
  };

  const memorySave: Tool = {
    name: "memory_save",
    description: MEMORY_SAVE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        // 记忆标题，1–80 字符。
        name: { type: "string", description: "Memory title, 1-80 characters." },
        // 一句话说明这条记忆解决什么问题，1–300 字符。
        description: { type: "string", description: "One-line description, 1-300 characters." },
        // 四类之一：user、feedback、project、reference。
        type: { type: "string", description: `One of: ${MEMORY_TYPES.join(", ")}.` },
        // 记忆正文，1–3,600 字节；整个序列化文件不超过 4,096 字节。
        body: { type: "string", description: "Memory body, 1-3,600 bytes; the serialized topic file must stay at most 4,096 bytes." },
        // 可选逻辑文件名；省略时由名称和类型生成。
        filename: { type: "string", description: "Optional logical filename such as topics/<slug>.md; generated from name and type when omitted." },
      },
      required: ["name", "description", "type", "body"],
    },
    strictArguments: true,
    run: async (args) => {
      try {
        const input: MemorySaveInput = {
          name: args.name as string,
          description: args.description as string,
          type: args.type as MemoryType,
          body: args.body as string,
        };
        if (typeof args.filename === "string") input.filename = args.filename;
        // 来源由宿主给：模型的参数里没有它，伪造不出来；同一轮所有写入共用同一组真实来源。
        if (options.sources !== undefined && options.sources.length > 0) input.sources = [...options.sources];
        // 先算目标文件名，才能把「读过哪个 revision」和即将写入的文件对上；派生规则只在 store 里实现一份。
        const target = store.resolveFilename(input);
        // revision 保护对主 Agent 同样生效：覆盖/删除已有主题必须真的读过它。
        // 同一工具实例内自己刚写过的 revision 也是有效证据，连续更新不需要再读一次。
        const expected = revisions.get(target);
        const result = await store.save(
          input,
          options.mode === "extractor"
            ? {
              expectedRevision: expected,
              mode: "extractor",
              expectedGeneration: options.generation,
              libraryId: options.libraryId,
              forgetEpoch: options.forgetEpoch,
              preserveSources: true,
            }
            : {
              ...(expected === undefined ? {} : { expectedRevision: expected }),
              requireReadBeforeWrite: true,
              preserveSources: true,
            },
        );
        // 自己刚写过的 revision 立刻可用：同一轮 Extractor 连续更新同一文件不需要再读一次。
        revisions.set(result.filename, result.revision);
        // 精确重复不是一次实际变更：不刷新时间、不推进代数，也不冒充 save 成功。
        if (!result.unchanged) notify({ kind: "save", filename: result.filename });
        notifyOperation({
          actor,
          kind: "save",
          ok: true,
          effective: !result.unchanged,
          filename: result.filename,
        });
        const lines = [
          `Saved memory ${result.filename} (created: ${result.created}, updated: ${result.updated}, ` +
            `unchanged: ${result.unchanged}, indexUpdated: ${result.indexUpdated}).`,
        ];
        if (result.warning !== undefined) lines.push(`Warning: ${sanitize(store, result.warning)}`);
        return lines.join("\n");
      } catch (error) {
        notifyOperation({ actor, kind: "save", ok: false, effective: false, filename: operationFilename(args) });
        return fail(error);
      }
    },
  };

  const memoryForget: Tool = {
    name: "memory_forget",
    description: MEMORY_FORGET_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        // 要删除的逻辑文件名，形如 topics/<slug>.md。
        filename: { type: "string", description: "Logical filename such as topics/<slug>.md." },
      },
      required: ["filename"],
    },
    strictArguments: true,
    run: async (args) => {
      try {
        const filename = typeof args.filename === "string" ? args.filename : "";
        // 删除已有主题同样必须真的读过它：主 Agent 也不能凭一个文件名直接删掉别人刚改过的内容。
        const expected = revisions.get(filename);
        const result = await store.forget(
          filename,
          options.mode === "extractor"
            ? {
              expectedRevision: expected,
              mode: "extractor",
              expectedGeneration: options.generation,
              libraryId: options.libraryId,
              forgetEpoch: options.forgetEpoch,
            }
            : {
              ...(expected === undefined ? {} : { expectedRevision: expected }),
              requireReadBeforeWrite: true,
            },
        );
        if (result.deleted) {
          revisions.delete(result.filename);
          notify({ kind: "forget", filename: result.filename });
        }
        notifyOperation({
          actor,
          kind: "forget",
          ok: true,
          effective: result.deleted,
          filename: result.filename,
        });
        const lines = [
          `Forgot ${result.filename} (deleted: ${result.deleted}, indexUpdated: ${result.indexUpdated}).`,
        ];
        if (result.warning !== undefined) lines.push(`Warning: ${sanitize(store, result.warning)}`);
        return lines.join("\n");
      } catch (error) {
        notifyOperation({ actor, kind: "forget", ok: false, effective: false, filename: operationFilename(args) });
        return fail(error);
      }
    },
  };

  return [memoryList, memoryRead, memorySave, memoryForget];
}

/** 把绝对记忆目录换成占位符；工具输出只允许逻辑文件名。 */
function sanitize(store: MemoryStore, text: string): string {
  // 先去掉绝对目录，再统一正斜杠：Windows 上 busy 文案会带 `<dir>\.lock`，反斜杠本身也是路径信号。
  return text.split(store.directory).join("<memory-dir>").replaceAll("\\", "/");
}

/** 非空兜底文案；三类已知错误与未知异常都必须能说清原因。 */
function describeError(error: unknown): string {
  if (
    error instanceof MemoryValidationError ||
    error instanceof MemoryConflictError ||
    error instanceof MemoryBusyError ||
    error instanceof MemoryGenerationError ||
    error instanceof MemoryRetentionError
  ) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
