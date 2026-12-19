#!/usr/bin/env node
/**
 * 文件目的：程序的入口 —— 读配置，把各个零件装到一起，然后跑一次任务或进入全屏界面。
 *
 * 这里是唯一直接碰 `process` 的地方：命令行参数、环境变量、信号、退出码都收在这一层，
 * 所以内核与界面都不需要知道「自己是被谁启动的」。
 *
 * 文件职责：负责组装与收尾 —— 解析参数与环境变量、创建 `Workspace` / `ToolRegistry` /
 * `Llm` / `Agent` / `Tui` 与 `TodoManager`、装观察回调、把致命错误变成一句人话加非零退出码。
 * 不负责循环逻辑、不负责工具实现、不负责渲染细节。完整的参数与环境变量表在 `README.md`，这里不重复。
 *
 * 内容目录：
 *   - `Config` / `CliArgs` / `AgentCallbacks` / `SessionCommand`：装配用到的几种形状。
 *   - `parseArgs()`：命令行参数；`--permission` / `--repl` 已移除，传入即报错。
 *   - `loadConfig()`：环境变量 → `Config`；占位 API Key 在发请求前就拒绝。
 *   - `createMemorySession()`：按配置装出一次性的 `MemorySession`；初始化失败只提示并关闭记忆，
 *     主任务照常继续。`createAgent()` 接收它，但子 Agent 永远不传。
 *   - `createAgent()`：把客户端、工具注册表、系统提示、预算、回调，以及可选的工具调用日志 Hook
 *     装成一个 `Agent`；`role` 决定装成主 Agent、只读调查子 Agent 还是可写执行子 Agent。
 *     系统提示是函数，每次请求前重新读 `AGENTS.md` 与技能目录；记忆只追加可信规则。
 *     可选复用已有 `Workspace`，让 TUI `/reset` 不丢失后台任务表。
 *   - `runSubagent()`：跑一次委派 —— 新建子 Agent、跑一次 Run、只把最终结果和统计交回来。
 *     子 Agent 的 token 上限由父任务本 Run 的剩余额度决定。
 *   - prepareTurnMemory() 统一两入口的预取等待，runTurn() 跑一次任务，printUsage() 打印账单。
 *   - `tuiSession()`：TUI 会话，含 `/help`、`/reset` 等命令的分发与记忆生命周期。
 *   - `describeForUser()`：把模型类错误翻成「标题 + 建议 + 详情」三段。
 *   - 文件末尾：顶层入口 —— 决定进 TUI 还是单次任务，接 SIGINT / SIGTERM，设置退出码。
 *
 * 模块关系：依赖 `core/`（`Agent`、`ToolRegistry`）、`tools/`（`Workspace`、`createWorkspaceTools`、
 * `tools/subagent.ts`）、`model/`（`Llm`、项目指令、技能目录）、`tools/todo.ts`（任务计划）、
 * `memory/`（`MemorySession`）、`ui/`（`Tui`、`RunPresenter`）、`protocol/`。
 * 由 `bin/agent.mjs`（`npm link` 后的全局命令）与 `test/cli.test.mjs` 启动。
 */
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "./protocol/chat-request.ts";
import { Agent, DEFAULT_MAX_STEPS, DEFAULT_MAX_TOOL_CALLS, DEFAULT_SYSTEM_PROMPT } from "./core/agent.ts";
import { DEFAULT_MAX_TOOL_CONCURRENCY } from "./core/tool-executor.ts";
import { ContextArchive } from "./core/context-archive.ts";
import {
  RECOVERY_MAX_FILES,
  RECOVERY_MAX_SKILLS,
  RECOVERY_SUBAGENT_CHARS,
  recoveryBudget,
  renderRecoveryBlock,
  selectRecoveryGroups,
} from "./core/context-recovery.ts";
import type { RecoveryBudget, RecoveryCandidate } from "./core/context-recovery.ts";
import { DEFAULT_MAX_TRANSCRIPT_CHARS } from "./core/session-context.ts";
import type { AgentStats } from "./core/agent.ts";
import type { CompactScope } from "./core/session-context.ts";
import { RunPresenter } from "./ui/cli-presenter.ts";
import { escapeControlCharacters } from "./ui/text.ts";
import type { AgentView, AgentVoice } from "./ui/cli-presenter.ts";
import { ModelConfigError, ModelHttpError, describeError, modelFailure } from "./protocol/errors.ts";
import { Llm } from "./model/llm.ts";
import { ToolRegistry } from "./core/tool-registry.ts";
import { ToolHooks } from "./core/tool-hooks.ts";
import { createToolLogHooks } from "./core/tool-log.ts";
import { Tui, parseTuiColorMode, parseTuiTheme, resolveTranscriptAnchor, uiLanguageFromLocale } from "./ui/tui.ts";
import type { FileReadEvidence, Message, ToolCall, ToolProgress } from "./protocol/types.ts";
import type { SessionRecorder } from "./protocol/session.ts";
import { Workspace, captureReadVersion, createWorkspaceTools, sameReadVersion } from "./tools/workspace.ts";
import { TodoManager, createTodoTool, TODO_PLANNING_GUIDANCE } from "./tools/todo.ts";
import {
  SUBAGENT_GUIDANCE,
  SUBAGENT_MAX_STEPS,
  SUBAGENT_MAX_TOOL_CALLS,
  SUBAGENT_MAX_TOTAL_TOKENS,
  WORKER_SUBAGENT_GUIDANCE,
  createExplorerSystemPrompt,
  createSubagentTool,
  subagentWorkspaceContext,
  throwIfProcessesUnverified,
  toolsForSubagentRole,
} from "./tools/subagent.ts";
import type { SubagentMode, SubagentOutcome, SubagentRequest, SubagentStats } from "./tools/subagent.ts";
import { ContextSnapshotCache } from "./model/context-snapshot.ts";
import type { ContextOptions, RecoveryAttachmentInput } from "./core/session-context.ts";
import type { ContextAttachment } from "./core/context-attachments.ts";
import { MemorySession } from "./memory/session.ts";
import type { MemoryStats } from "./memory/session.ts";
import { Session, openSession, listSessions } from "./session/session.ts";
import { resolveSessionDir } from "./session/paths.ts";

/**
 * `--resume <id>` 的空格写法只接受完整 UUID。
 *
 * 裸 `--resume` 后面几乎任何单词都满足会话 ID 的宽松形状；若照单全收，
 * `agent --resume "fix the build"` 会把任务吞成 ID。显式 ID 请用 `--resume=<id>`。
 */
const UUID_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 取第一个 trim 后非空的值；空白的 API_KEY 不能挡住后面的回退。 */
function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim() ?? "";
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** 读一个整数环境变量；低于 minimum 就抛错，由最外层的 catch 统一收尾。minimum 为 0 表示关闭这一项限制。 */
function intFromEnv(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    // 中文对照：「{name} 的值 "{raw}" 不合法（需要 ≥ {minimum} 的整数）」
    throw new Error(`invalid ${name}: "${raw}" (expected an integer >= ${minimum})`);
  }
  return value;
}

/** 读一个布尔环境变量；只接受文档里写明的几组写法，其它值明确报错，不当成「默认开」。 */
function booleanFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const normalized = raw.toLowerCase();
  if (normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no") return false;
  if (normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes") return true;
  // 中文对照：{name} 的值 "{raw}" 不合法（需要 1/0、true/false、on/off、yes/no）。
  throw new Error(`invalid ${name}: "${raw}" (expected 0/1, true/false, on/off, yes/no)`);
}

/** 一次进程的环境配置。读一次、校验一次，TUI 会话里每轮复用。 */
interface Config {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** 仅标注外部 Mock 演示，不自动启动模拟模型或绕过模型配置。 */
  demo: boolean;
  root: string;
  /** Auto Memory 是否启用；目录本身不在这里解析，交给 `MemorySession`。 */
  memory: boolean;
  /** Auto Dream 是否自动触发；默认关闭，手动 `/dream` 不受它影响。 */
  autoDream: boolean;
  /** 会话保留天数；0 = 不按期限自动清理（GC 仍需显式调用）。 */
  sessionRetentionDays: number;
  /** 会话 JSONL 是否启用；目录解析交给 `session/session.ts`。 */
  session: boolean;
  maxSteps: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  maxOutputTokens: number;
  /** 模型上下文窗口（token）；0 = 未知，压缩退回字符预算。 */
  contextWindowTokens: number;
  /** 原文存档目录；空串 = 用系统临时目录下的默认位置。 */
  contextArchiveDir: string;
  toolTimeoutMs: number;
  /**
   * 一批里同时最多跑几个「并发安全」的只读工具。默认 4；写、shell、子 Agent 始终独占。
   * 配置成 1 就等于旧版串行行为，方便做「串行 vs 并发」的对照。
   */
  maxToolConcurrency: number;
  view: AgentView;
  voice: AgentVoice;
}

/** 角色语气只属于 CLI 展示；输入写错明确报错，不影响模型权限策略。 */
function voiceFromEnv(): AgentVoice {
  const voice = process.env.AGENT_VOICE?.trim() || "balanced";
  switch (voice) {
    case "balanced":
    case "energetic":
    case "playful":
    case "tsundere":
    case "curious":
    case "gentle":
    case "confident":
      return voice;
    default:
      // 中文对照：AGENT_VOICE 的值不合法。
      throw new Error('invalid AGENT_VOICE: "' + voice + '"');
  }
}

function viewFromEnv(): AgentView {
  const view = process.env.AGENT_VIEW?.trim() || "compact";
  if (view === "compact" || view === "detailed") return view;
  // 中文对照：AGENT_VIEW 必须是 compact 或 detailed。
  throw new Error('invalid AGENT_VIEW: "' + view + '" (expected compact or detailed)');
}

function loadConfig(details: boolean, allowMissingModel = false, cwd?: string): Config {
  // 先 trim 再判空：API_KEY="   " 等于没填，应该继续回退到 OPENAI_API_KEY。
  const candidateKeys = [process.env.API_KEY, process.env.OPENAI_API_KEY];
  const apiKey = firstNonEmpty(...candidateKeys.filter((value) =>
    value?.trim() !== "sk-your-key-here" && value?.trim() !== "your-api-key"));
  if (!apiKey && !allowMissingModel) {
    // 非交互 CLI 仍在请求前显式失败；真实 TUI 显示“未配置模型”，不得产生模型请求。
    throw new ModelConfigError("missing API_KEY (or OPENAI_API_KEY); replace the .env.example placeholder with a real key");
  }

  return {
    apiKey,
    baseUrl: process.env.BASE_URL ?? "https://api.openai.com/v1",
    model: process.env.MODEL?.trim() || "gpt-4o-mini",
    // 显式演示标记仅供外部 Mock 服务展示；不提供内置模拟端点。
    demo: process.env.AGENT_DEMO === "1",
    // 工作区根目录固定成绝对路径，后面所有相对路径都相对它解析。
    // 优先级：--cwd（显式打开的目录）> WORKDIR（环境变量）> 当前目录。
    root: path.resolve(cwd ?? process.env.WORKDIR ?? process.cwd()),
    // 默认开启；目录解析在 MemorySession 里做，loadConfig 不碰文件系统。
    memory: booleanFromEnv("AGENT_MEMORY", true),
    // 自动 Dream 默认关闭：它会产生低频但真实的模型费用，必须显式开启。
    autoDream: booleanFromEnv("AGENT_AUTO_DREAM", false),
    // 0 = 不按期限自动清理；GC 还需要显式调用，期限只是候选条件。
    sessionRetentionDays: intFromEnv("AGENT_SESSION_RETENTION_DAYS", 0, 0),
    // 会话持久化默认开启；关闭后行为与以前一致（不写会话文件、不支持 --resume）。
    session: booleanFromEnv("AGENT_SESSION", true),
    maxSteps: intFromEnv("MAX_STEPS", DEFAULT_MAX_STEPS, 1),
    maxToolCalls: intFromEnv("MAX_TOOL_CALLS", DEFAULT_MAX_TOOL_CALLS, 1),
    maxTotalTokens: intFromEnv("MAX_TOTAL_TOKENS", 500_000, 0),
    maxOutputTokens: intFromEnv("MAX_OUTPUT_TOKENS", DEFAULT_MAX_OUTPUT_TOKENS, 1),
    // 0 是默认值：窗口大小是模型服务的属性，内核不按模型名字猜。没配就用字符预算，
    // 配了才按 token 估算 —— 压缩阈值必须建立在可信数字上。
    contextWindowTokens: intFromEnv("CONTEXT_WINDOW_TOKENS", 0, 0),
    // 存档可能含敏感内容：默认落系统临时目录，宿主可以指到别处，但绝不默认写进项目仓库。
    contextArchiveDir: process.env.AGENT_CONTEXT_ARCHIVE?.trim() ?? "",
    toolTimeoutMs: intFromEnv("TOOL_TIMEOUT_MS", 120_000, 1),
    // 默认值与 `DEFAULT_MAX_TOOL_CONCURRENCY` 一致；设为 1 就退回串行语义。
    maxToolConcurrency: intFromEnv("AGENT_TOOL_CONCURRENCY", DEFAULT_MAX_TOOL_CONCURRENCY, 1),
    view: details ? "detailed" : viewFromEnv(),
    voice: voiceFromEnv(),
  };
}

/** 一次进程的启动参数。和 Config 分开：命令行是输入，Config 是校验后的运行配置。 */
interface CliArgs {
  help: boolean;
  tui: boolean;
  details: boolean;
  /** 已解析成绝对路径的工作区根目录；没给就是 undefined，回落到 WORKDIR / 当前目录。 */
  cwd?: string;
  /** `--resume <session-id>` 或 `--resume`（取最近一次会话）。 */
  resume?: string;
  task: string;
  error?: string;
}

/** 只判断「是不是一个已存在的目录」：完全访问不设路径边界，这里只管启动参数写没写对。 */
function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析命令行：`--cwd` 支持空格和等号两种写法，剩下的位置参数拼成任务文本。
 *
 * 不用现成的参数解析库：运行时零依赖，而且这里只有几个选项。
 * 已移除的选项（`--permission` / `--repl`）在解析时就报错，不会被当成任务文本。
 */
function parseArgs(argv: readonly string[]): CliArgs {
  let help = false;
  let tui = false;
  let details = false;
  let cwd: string | undefined;
  let resume: string | undefined;
  const taskParts: string[] = [];

  const result = (error?: string): CliArgs => ({
    help,
    tui,
    details,
    cwd,
    ...(resume === undefined ? {} : { resume }),
    task: taskParts.join(" ").trim(),
    error,
  });

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--tui") {
      tui = true;
      continue;
    }
    if (arg === "--details") {
      details = true;
      continue;
    }
    // 恢复会话：`--resume <id>` 指定，`--resume` 单独出现时取最近一次。
    if (arg === "--resume" || arg.startsWith("--resume=")) {
      let raw: string | undefined;
      if (arg.startsWith("--resume=")) {
        raw = arg.slice("--resume=".length);
      } else {
        const next = argv[index + 1];
        // 只有「看起来像会话 ID」的下一个参数才被当成 ID；否则单独 --resume 表示「最近一次」，
        // 后面的文字是任务文本。`agent --resume "fix the build"` 不能被吞成 ID。
        if (next !== undefined && UUID_SESSION_ID.test(next)) {
          raw = next;
          index++;
        }
      }
      if (raw !== undefined && raw.trim() === "") {
        return result("missing value for --resume (expected a session id)");
      }
      resume = raw === undefined ? "latest" : raw.trim();
      continue;
    }
    // 权限模式已经移除：现在只有 Full Access。显式传入要报错，不能把它当成任务文本，
    // 否则用户以为在限制权限，实际只是把 "--permission" 当成任务发给了模型。
    if (arg === "--permission" || arg.startsWith("--permission=")) {
      return result("--permission was removed; agent-Kernel always runs with full access");
    }
    // 这就是 Claude Code / Codex 的「打开某个目录」：从本仓库启动，但把工作区根目录指向别处。
    // 不这么做就只能把整个 agent 复制到目标目录里跑，源码和 .env 会被一起带过去。
    if (arg === "--cwd" || arg === "-C" || arg.startsWith("--cwd=")) {
      let raw: string | undefined;
      if (arg.startsWith("--cwd=")) {
        raw = arg.slice("--cwd=".length);
      } else {
        index++;
        raw = argv[index];
      }
      if (raw === undefined || raw === "" || raw.startsWith("--")) {
        return result("missing value for --cwd (expected a directory)");
      }
      // 启动前就解析成绝对路径并确认存在：写错目录名时立刻报错，而不是等第一次工具调用才炸。
      const resolved = path.resolve(raw);
      if (!isDirectory(resolved)) {
        return result(`--cwd is not a directory: ${raw}`);
      }
      cwd = resolved;
      continue;
    }
    // --repl 已经移除。不能把它当普通任务文本吞下去：那会拿 "--repl" 当任务发给模型，
    // 用户以为进了会话，实际是一次莫名其妙的请求。
    if (arg === "--repl" || arg.startsWith("--repl=")) {
      return result("--repl was removed; the full-screen TUI is the only interactive mode (run without a task, or pass --tui)");
    }
    // 其余位置参数保留原样：任务文本里可以有空格，最后统一 join。
    taskParts.push(arg);
  }

  // AGENT_PERMISSION 也已移除：配置残留不能被静默忽略，否则用户会以为它还在生效。
  if (process.env.AGENT_PERMISSION !== undefined && process.env.AGENT_PERMISSION !== "") {
    return result("AGENT_PERMISSION was removed; agent-Kernel always runs with full access");
  }

  return result();
}

/** TUI 需要 stdin / stdout 都是 TTY：没有输出终端没法画，没有输入终端没法交互。 */
function hasInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/** 非 TUI 错误也提供简短解决方向，原始详情保留在同一行供日志检索。 */
function describeForUser(error: unknown): string {
  const failure = modelFailure(error, "en");
  return failure === undefined ? describeError(error)
    : `${failure.title}: ${failure.advice} [detail: ${failure.detail}]`;
}

/** 取消异常本身已经带有 `cancelled:`，展示层只保留一次状态前缀。 */
function describeCancellation(error: unknown): string {
  return describeError(error).replace(/^cancelled:\s*/i, "");
}

/** 一次只显示一个普通 CLI Run；TUI 通过 callbacks 走自己的展示层。 */
let activePresenter: RunPresenter | undefined;

/**
 * 交互壳可以替换的三个显示回调。默认实现写 console / stdout（一次性任务）；
 * TUI 传入自己的版本，让同一份 Agent 装配逻辑不直接绑定输出方式。
 */
/**
 * 只对聊天式 TUI 的可见进度说明提供轻量引导；不新增请求或修改 Agent 循环。
 *
 * 措辞沿用 Claude Code 后台任务提示词的两句（「动手前一句说明做法；每完成一批说清发生了什么、
 * 下一步做什么」，见 ADR-0032），再加上本仓库原有的「别逐个工具播报、不暴露推理」。
 */
const TUI_PROGRESS_GUIDANCE = [
  // 动手前用一句话说明你打算怎么做。
  "One line on your approach before acting.",
  // 每完成一批工作，说明发生了什么、下一步做什么。
  "After each chunk: what happened, what's next.",
  // 用用户的语言，每次只说一句；合并相关操作，不逐个工具播报。
  "Keep each visible progress update to one short sentence in the user's language; group related operations instead of narrating every tool.",
  // 工具已经打印过结果，也要用自己的话再说清结果。
  "State results in your own text even if a tool already printed them.",
  // 只说有证据的事实和计划；不伪造结果，也不暴露模型内部推理。
  "Only describe verified facts and plans, never invent results or reveal private chain-of-thought.",
  // 正式回答与临时进度说明分开。
  "Keep the final response separate from these progress updates.",
].join(" ");

interface AgentCallbacks {
  onRequestStart?: (step: number) => void;
  onToolCall?: (call: ToolCall, confirmedContent: string | null) => void;
  onToolResult?: (call: ToolCall, result: string, isError: boolean) => void;
  onToolProgress?: (call: ToolCall, progress: ToolProgress) => void;
  onDelta?: (text: string) => void;
  onRetry?: (error: unknown, attempt: number, maxRetries: number) => void;
}

/**
 * 子 Agent 的显示回调：全部是空操作。
 *
 * 为什么不能「什么都不传」：`createAgent` 会给缺省回调填上写 `console` 或 `activePresenter` 的实现，
 * 子 Agent 的流式正文和工具进度就会混进主 Agent 的输出。显式给空函数，
 * 才是真的「子 Agent 静默执行」—— 它的过程只体现在父 Agent 的那一条工具结果里。
 * 顺带一个效果：没有 `onRetry`，子 Agent 的模型重试就是关的（第一版如此）。
 */
const SILENT_CALLBACKS: AgentCallbacks = {
  onRequestStart: () => {},
  onToolCall: () => {},
  onToolResult: () => {},
  onToolProgress: () => {},
  onDelta: () => {},
};

/** 装成哪种 Agent：主 Agent，或两种子 Agent 角色之一。 */
type AgentRole = "main" | SubagentMode;

/**
 * 用户级技能目录（`~/.agents/skills`）：跨项目复用的个人技能。
 *
 * 读不到用户主目录时返回 undefined，只保留项目级技能 —— 技能是可选的，
 * 拿不到个人目录不该让整个 agent 起不来。
 *
 * 两层防护各管一件事：`homedir()` 在 `HOME` / `USERPROFILE` 都为空时**抛**
 * `ERR_SYSTEM_ERROR`（本机实测，不是返回空串），由 catch 兜住；空串判断是纵深防御 ——
 * 一旦它返回空串，`path.join("", ".agents", "skills")` 会退化成相对路径，
 * 把「当前目录下的 `.agents/skills`」错当成用户级技能扫进来。
 */
function userSkillsRoot(): string | undefined {
  try {
    const home = homedir().trim();
    return home === "" ? undefined : path.join(home, ".agents", "skills");
  } catch {
    return undefined;
  }
}

/**
 * 会话有恢复历史时，把它作为 `restoredHistory` 传给 Agent；新会话返回空对象。
 *
 * 工具结果同时带上结构化身份（工具名、完成状态、失败标记、结果 UUID 与已有原文引用）：
 * Microcompact 只按这些事实选候选，不能从恢复后的正文猜工具类型或是否完成。
 * 最新一批尚未被成功响应消费的结果单独标记，恢复后的第一次清理继续保护它们。
 */
function restoredHistoryOption(session: SessionRecorder | undefined): ContextOptions {
  if (!(session instanceof Session)) return {};
  const view = session.view;
  if (view.messages.length === 0) return {};
  return {
    restoredHistory: view.messages,
    ...(view.compactBoundary === undefined
      ? {}
      : { restoredCompactBoundary: view.compactBoundary }),
    ...(view.toolResults.length === 0
      ? {}
      : {
        restoredToolResults: view.toolResults.map((item) => ({
          index: item.messageIndex,
          uuid: item.resultUuid,
          toolName: item.toolName,
          state: item.state,
          isError: item.isError,
          waiting: item.waiting,
          cleanupUnverified: item.cleanupUnverified,
          ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
        })),
      }),
    ...(view.unconsumedResultUuids.length === 0
      ? {}
      : { restoredUnconsumedUuids: view.unconsumedResultUuids }),
  };
}

/**
 * 把 `--resume` 的原始值解析成真实会话 ID。
 *
 * `"latest"` 取最近一份结构完整的会话；找不到就明确报错，不能悄悄开新会话。
 * 会话关闭时传 `--resume` 也是配置错误，直接拒绝，而不是忽略用户意图。
 */
async function resolveResumeTarget(config: Config, resume: string | undefined): Promise<string | undefined> {
  if (resume === undefined) return undefined;
  if (!config.session) {
    throw new Error("--resume requires session history; AGENT_SESSION is disabled");
  }
  if (resume !== "latest") return resume;
  const directory = await resolveSessionDir({ root: config.root });
  const recent = await listSessions(directory);
  const target = recent.find((item) => !item.damaged);
  if (target === undefined) throw new Error("--resume: no usable session found");
  return target.sessionId;
}

/**
 * 装一次性的 Auto Memory 会话：开关、两个非流式客户端、目录初始化。
 *
 * 为什么选择器和抽取器共用一个 `Llm`：它们只是两种受限调用，模型/地址/Key/输出上限完全相同；
 * 上下文由 `MemorySession` 拼好再传进来，客户端本身不需要任何记忆知识（也不该有）。
 *
 * 失败策略：构造或初始化失败只往 stderr 写一行，返回 `undefined`，主任务继续跑。
 * `MemorySession.initialize()` 自己也会把目录错误折成「关闭记忆」，这里把这种关闭同样当成初始化失败，
 * 让用户看得到原因，也不把半坏的会话交给 `createAgent`。
 */
async function createMemorySession(
  config: Config,
  signal: AbortSignal,
  currentSessionId?: string,
): Promise<MemorySession | undefined> {
  if (!config.memory) return undefined;
  try {
    const client = new Llm({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: config.model,
      maxOutputTokens: config.maxOutputTokens,
      signal,
      stream: false,
    });
    const memory = new MemorySession({
      root: config.root,
      env: process.env,
      selectorClient: client,
      extractorClient: client,
      signal,
      ...(currentSessionId === undefined ? {} : { currentSessionId }),
      autoDream: { enabled: config.autoDream },
    });
    await memory.initialize();
    const stats = memory.stats();
    if (!stats.enabled) {
      process.stderr.write(escapeControlCharacters(`[memory] disabled: ${stats.lastError ?? "initialization failed"}\n`));
      return undefined;
    }
    return memory;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(escapeControlCharacters(`[memory] disabled: ${reason}\n`));
    return undefined;
  }
}

/**
 * 组装一个 Agent。TUI 的 /reset 也走这里 —— 换一个全新的 Agent，
 * 但复用同一份配置和取消信号（Ctrl-C 应该停掉整个进程，而不是只停一轮）。
 *
 * signal 是这次会话唯一的取消源：同一个 controller 交给 Agent、Llm、Workspace，
 * 三处各自响应 —— 循环停手、HTTP 断开、进程树被杀。取消链上没有第二个管理器。
 * 子 Agent 用的是同一个 signal，所以父 Agent 被取消时，子 Agent 的模型请求和 shell 一起停。
 *
 * `announce: false` 只给 TUI 用：TUI 头部/页脚已经显示模型/工作区，不再往运行记录里
 * 打一遍启动 banner。
 *
 * `role` 决定装成谁：`main` 有全部工具加 `run_subagent`；`explore` 只有四个只读工具；
 * `execute` 多出写、改、前台 shell 和它自己的任务清单。子 Agent 一律另建 `Workspace`，
 * 不共享父 Agent 的后台任务状态 —— 但文件系统是同一个，这一点不会被隔离。
 */
function createAgent(
  config: Config,
  signal: AbortSignal,
  options: { announce?: boolean; callbacks?: AgentCallbacks; narrateProgress?: boolean;
    role?: AgentRole; silent?: boolean;
    onEditCommitted?: (path: string, before: string, after: string, callId?: string) => void;
    onWriteCommitted?: (
      path: string,
      before: string | undefined,
      after: string | undefined,
      created: boolean,
      callId?: string,
    ) => void;
    onImageRead?: (path: string, bytes: Buffer, callId?: string) => void;
    /**
     * 复用已有工作区。TUI `/reset` 换 Agent 但不换 Workspace：
     * 后台任务表在 Workspace 里，换掉它会让仍在跑的后台进程失去管理入口。
     */
    workspace?: Workspace;
    /** 新建 Workspace 时把它交回给调用方，供下一次 reset 复用。 */
    onWorkspace?: (workspace: Workspace) => void;
    /** 子 Agent 的 token 上限由父任务剩余额度决定；主 Agent 忽略这一项。 */
    tokenBudgetCap?: number;
    /** 会话记录器；主会话与子会话各自独立，未传时不记录。 */
    sessionRecorder?: SessionRecorder } = {},
  // 只给主 Agent：子 Agent 既不该拿到记忆工具，也不该看到记忆规则或被注入记忆正文。
  memory?: MemorySession,
  // 会话记录器与子会话目录；子 Agent 创建时不传（它们有自己的子会话）。
  sessionRecorder?: SessionRecorder,
  sessionDirectory?: string,
): Agent {
  const role: AgentRole = options.role ?? "main";
  // 记忆只属于主 Agent：子 Agent 的工具、提示与请求视图都不接受这层能力。
  const activeMemory = role === "main" ? memory : undefined;
  // 子 Agent 是独立实例，它的用量不会自动并进父 Agent 的账。若每次都给它「用户配置上限」的
  // 完整额度，连续几次委派就能把整个任务的预算顶穿。这里记一本**当前 Run** 的委派账：
  // 下一次委派的额度 = 任务上限 - 父 Agent 本 Run 已用（含缺 usage 的估算）- 已派出的已知 token。
  // 账本只收「已知」子 Agent 用量；子 Agent 有 unknownUsage 时账本偏松，这里不把未知猜成精确值。
  let owner: Agent | undefined;
  const delegation = { run: -1, spentTokens: 0 };
  const subagentTokensLeft = (): number | undefined => {
    const cap = config.maxTotalTokens;
    if (cap === 0) return undefined;
    const run = owner?.sessionStats.runs ?? 0;
    if (delegation.run !== run) {
      delegation.run = run;
      delegation.spentTokens = 0;
    }
    const used = owner?.stats.usage;
    return cap - (used?.totalTokens ?? 0) - (used?.estimatedTokens ?? 0) - delegation.spentTokens;
  };
  // 技能目录的两级根：项目级跟着工作区走（`--cwd` 换项目就换目录），用户级跟着账号走。
  const skillsRoots = { projectRoot: config.root, userRoot: userSkillsRoot() };
  // 规则与技能目录的会话级快照：元数据未变就返回 undefined，systemPrompt 沿用上次正文，
  // 稳定前缀不会被无谓改写；真实修改/删除会在下一次请求被检测到并立即生效。
  const contextSnapshot = new ContextSnapshotCache(skillsRoots);
  // 工具调用日志：设了 AGENT_TOOL_LOG 才登记 Hook，不设就完全没变化（空执行器）。
  // 它挂在唯一的执行入口上，所以所有内置工具自动全部记到，不用逐个接线。
  // 子 Agent 各建一份：同一个日志文件，但它自己的注册表与 Hook。
  const toolLogPath = process.env.AGENT_TOOL_LOG?.trim() ?? "";
  // Agent 构造完成前日志 Hook 已经存在；用可变引用让 Hook 在追加时读当前 Run 的 runId。
  let agentRef: Agent | undefined;
  // 并发声明放在**组装点**，不跟着 `createToolLogHooks()` 的返回值一起传播：
  // 日志 Hook 本身是同步单次追加（耐受并发），但「这一组 Hook 是否都耐受」只有这里知道。
  // 往下面再加一个第三方 Hook 时，必须一起重新判断这一项，而不是顺手继承 true。
  const hooks = toolLogPath === "" ? undefined : new ToolHooks({
    ...createToolLogHooks(toolLogPath, () => ({
      runId: agentRef?.runId,
      role,
    })),
    concurrencySafe: true,
    // 工具日志是同步写一行的审计 Hook：工具确实跑过，取消也要留下记录。
    runPostHooksWhenCancelled: true,
  });

  const workspace = options.workspace ?? new Workspace({ root: config.root, timeoutMs: config.toolTimeoutMs, signal,
    onEditCommitted: options.onEditCommitted, onWriteCommitted: options.onWriteCommitted,
    onImageRead: options.onImageRead });
  options.onWorkspace?.(workspace);
  const workspaceTools = createWorkspaceTools(workspace, role === "main");
  // Todo 和后台任务状态在压缩后必须能原样恢复：它们来自真实运行状态，不是历史消息。
  // 只在确实发生过压缩后才注入 —— 没有压缩时这些状态本来就在 Transcript 里，
  // 每个请求再附一份只会重复占预算。只给主 Agent：子 Agent 有自己的清单和任务表。
  // 这里只提供只读快照；Context Engine 自己按 sourceKey/revision 去重、失效和预算准入。
  const mainTodo = role === "main" ? new TodoManager() : undefined;
  /**
   * 只缓存真实成功 read 的有界预览及来源版本；恢复时复核路径、版本、保留消息。
   * 文件变化/删除只提供重新读取定位，不把旧正文冒充当前文件。恢复不执行业务工具。
   */
  const recentReads = new Map<string, FileReadEvidence & { requested: string; callId: string; result: string }>();
  const subagentReports: { callId: string; content: string }[] = [];
  const recentReadPath = (requested: string, callId: string, result: string, evidence: FileReadEvidence): void => {
    // 同一规范路径只保留最近一次读取；真实分页范围和原工具输出仍在记录里。
    recentReads.delete(evidence.file);
    recentReads.set(evidence.file, { ...evidence, requested, callId, result });
    const cap = RECOVERY_MAX_FILES + RECOVERY_MAX_SKILLS;
    while (recentReads.size > cap) {
      const oldest = recentReads.keys().next().value;
      if (oldest === undefined) break;
      recentReads.delete(oldest);
    }
  };
  const rememberRecoveryResult = (call: ToolCall, result: string, evidence?: FileReadEvidence): void => {
    try {
      if (call.function.name === "read" && evidence !== undefined) {
        const args = JSON.parse(call.function.arguments) as { path?: unknown };
        if (typeof args.path === "string") recentReadPath(args.path, call.id, result, evidence);
      }
      if (call.function.name === "run_subagent" && result.startsWith("[Subagent completed]")) {
        subagentReports.unshift({ callId: call.id, content: result });
        if (subagentReports.length > RECOVERY_MAX_FILES) subagentReports.length = RECOVERY_MAX_FILES;
      }
    } catch { /* 不把无效证据当作成功读取。 */ }
  };
  const restored = role === "main" && sessionRecorder instanceof Session ? sessionRecorder.view : undefined;
  for (const item of restored?.recoveryTools ?? []) {
    if (item.call.function.name === "todo_write") {
      try { mainTodo?.update(JSON.parse(item.call.function.arguments).todos); }
      catch { /* 无法验证的旧状态不重新执行业务工具。 */ }
    } else {
      rememberRecoveryResult(item.call, item.result, item.readEvidence);
    }
  }
  const recoveryBudgetNow = (): RecoveryBudget => recoveryBudget({
    ...(config.contextWindowTokens === 0 ? {} : { contextWindowTokens: config.contextWindowTokens }),
    outputTokenReserve: config.maxOutputTokens,
    charBudget: DEFAULT_MAX_TRANSCRIPT_CHARS,
  });
  const isSkillRead = (file: string): boolean =>
    /(^|\/)\.agents\/skills\/[^/]+\/SKILL\.md$/i.test(file.replaceAll("\\", "/"));
  const runtimeAttachments = (input: RecoveryAttachmentInput): ContextAttachment[] => {
    if (role !== "main" || !input.compacted) return [];
    const result: ContextAttachment[] = [];
    const todo = mainTodo?.contextAttachment();
    if (todo !== undefined) result.push(todo);
    const jobs = workspace.contextAttachment();
    if (jobs !== undefined) result.push({ type: "background-jobs", ...jobs });
    if (input.budgetBytes <= 0) return result;

    // 部分压缩保留的实际工具结果不能再重复注入；微压缩后的短预览不等于原结果。
    const retained = new Set(input.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.stringify([message.tool_call_id, message.content])));
    const hasResult = (callId: string, content: string): boolean =>
      retained.has(JSON.stringify([callId, content]));
    const recent = [...recentReads.values()].reverse()
      .filter((item) => !hasResult(item.callId, item.result));
    const candidate = (item: typeof recent[number], kind: string): RecoveryCandidate => {
      const current = captureReadVersion(path.resolve(config.root, item.requested));
      const valid = sameReadVersion(current, item);
      const preview = valid
        ? `Read preview (${item.range}; original bounded result):\n${item.result}`
        : "File changed, was removed, or cannot be verified since the original read; read the current file if needed. Old content omitted.";
      return { sourceKey: `${kind}:${item.file}`, content: `### ${item.file}\n${preview}` };
    };
    const budget = recoveryBudgetNow();
    const [skills, files, reports] = selectRecoveryGroups({ ...budget, bytes: Math.min(budget.bytes, input.budgetBytes) }, [
      { candidates: recent.filter((item) => isSkillRead(item.requested) || isSkillRead(item.file)).map((item) => candidate(item, "skill")),
        limit: RECOVERY_MAX_SKILLS, label: "skill" },
      { candidates: recent.filter((item) => !isSkillRead(item.requested) && !isSkillRead(item.file)).map((item) => candidate(item, "file")),
        limit: RECOVERY_MAX_FILES, label: "recent file" },
      { candidates: subagentReports.filter((item) => !hasResult(item.callId, item.content)).map((item) => ({
          sourceKey: `subagent/${item.callId}`, content: item.content,
        })), limit: RECOVERY_MAX_FILES, label: "subagent result", itemBytes: RECOVERY_SUBAGENT_CHARS },
    ]);
    const revision = (content: string): string => createHash("sha256").update(content).digest("hex");
    if (skills !== undefined && skills.selected.length > 0) {
      const content = renderRecoveryBlock("Skills actually read in this conversation",
        skills.selected.map((item) => item.content));
      result.push({ type: "skills", sourceKey: "skills/invoked", revision: revision(content), content });
    }
    if (files !== undefined && files.selected.length > 0) {
      const content = renderRecoveryBlock("Recently read files (version-checked, read-only preview)",
        files.selected.map((item) => item.content));
      result.push({ type: "file-reference", sourceKey: "files/recent", revision: revision(content), content });
    }
    for (const report of reports?.selected ?? []) {
      result.push({ type: "subagent-result", sourceKey: report.sourceKey,
        revision: revision(report.content), content: report.content });
    }
    return result;
  };
  // 结果被截断时必须能找回完整原文：复用上下文压缩那套 ContextArchive，
  // 落盘位置与存档格式一致，模型用同一个 `read` 就能读回来。
  //
  // 目录归属：显式 `AGENT_CONTEXT_ARCHIVE` 优先；否则有会话时落在会话自己的
  // `artifacts/` 下（`<sessions>/<session-id>/artifacts/`），引用路径跟着会话走、
  // 能被一起审计和清理；没有会话时才退回系统临时目录。子 Agent 各建一个实例，互不覆盖。
  const archiveRoot = config.contextArchiveDir !== ""
    ? config.contextArchiveDir
    : sessionRecorder instanceof Session
      ? path.join(sessionRecorder.artifactsDirectory, "artifacts")
      : path.join(tmpdir(), "agent-kernel-context");
  const resultArchive = new ContextArchive(archiveRoot);
  const registryOptions = {
    archiveResult: async (content: string, label: string) => (await resultArchive.save("tool", label, content)).path,
  };
  const tools = role === "main"
    ? new ToolRegistry([
      ...workspaceTools,
      createTodoTool(mainTodo ?? new TodoManager()),
      // 把这次调用的取消信号传进子 Agent：父 Agent 被取消时，子 Agent 的循环和 shell 一起停。
      createSubagentTool(async (request, callSignal) => {
        const remaining = subagentTokensLeft();
        const outcome = await runSubagent(
          config, callSignal, request, remaining,
          sessionDirectory, sessionRecorder?.sessionId,
        );
        if (delegation.run === (owner?.sessionStats.runs ?? -1)) {
          delegation.spentTokens += outcome.stats.tokens;
        }
        return outcome;
      }),
      // 记忆工具只加在主 Agent 的工具表里；子 Agent 的数组保持原样。
      ...(activeMemory?.createMainTools() ?? []),
    ], hooks, registryOptions)
    : new ToolRegistry([
      // 按角色挑工具；Worker 的 shell 在这里被改成纯前台（Schema 里没有 background）。
      ...toolsForSubagentRole(workspaceTools, role),
      // Worker 有自己的一份任务清单，和父 Agent 的清单互不相干。
      ...(role === "execute" ? [createTodoTool(new TodoManager())] : []),
    ], hooks, registryOptions);

  if (options.announce !== false) {
    // 中文对照：默认目录：… ／ 模型：… ／ 访问级别：… ／ 工具：…
    console.log(`workspace: ${config.root}`);
    console.log(`model:     ${config.model}`);
    if (config.demo) console.log("mode:      demo (external mock; connection not verified)");
    console.log(`access:    full-access (no approvals, no workspace sandbox)`);
    console.log(`tools:     ${tools.definitions.map((tool) => tool.name).join(", ")}`);
    if (hooks !== undefined) console.log(`tool log:  ${toolLogPath}`);
    console.log("");
  }

  const callbacks = options.silent === true ? SILENT_CALLBACKS : options.callbacks;
  // 现有的工具结果展示回调：TUI/CLI 各一份，记忆只在它之前旁路记录一次。
  const uiOnToolResult = callbacks?.onToolResult ??
    ((call: ToolCall, result: string, isError: boolean) => activePresenter?.toolResult(call, result, isError));

  const agent = new Agent({
    llm: new Llm({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: config.model,
      maxOutputTokens: config.maxOutputTokens,
      signal,
      // 交互式 CLI 用流式：模型一开口就能看到字，不必等整段生成完。
      // 子 Agent 不往主界面输出，走非流式：少一条解析路径，也不会误把增量递出去。
      stream: role === "main",
    }),
    tools,
    // 函数在每次请求前求值：快照未变返回 undefined，systemPrompt 沿用上次正文。
    systemPrompt: () => {
      // 规则与技能目录走会话级快照：元数据未变就复用，稳定前缀不被无谓改写；
      // AGENTS.md 或技能目录真实变化时，下一次请求立即看到新内容。
      const snapshot = contextSnapshot.read();
      if (snapshot === undefined) return undefined;
      // 快照已经拼好规则段落（含标题与不可信声明），这里不再重复读文件。
      const projectBlock = snapshot.projectBlock === "" ? "" : `\n\n${snapshot.projectBlock}`;
      // 技能目录：只列名字、用途和文件位置，正文由模型自己用 `read` 取。
      // 没有技能时为空串，整段不出现 —— 不装技能的机器看到的提示与以前一致。
      // 三种角色都带：子 Agent 有自己的只读工具，能自己发现并读取需要的技能。
      const skillsBlock = snapshot.skillsBlock;
      // 三种角色三份提示：只读角色绝不能拿到「你可以改文件、跑命令」的默认提示，
      // 否则提示与实际工具不一致，模型会去调它根本没有的工具。
      const rolePrompt = role === "explore"
        ? createExplorerSystemPrompt()
        : role === "execute"
          ? `${DEFAULT_SYSTEM_PROMPT}\n\n${TODO_PLANNING_GUIDANCE}\n\n${WORKER_SUBAGENT_GUIDANCE}`
          : `${DEFAULT_SYSTEM_PROMPT}\n\n${TODO_PLANNING_GUIDANCE}\n\n${SUBAGENT_GUIDANCE}`;
      // 子 Agent 额外拿到真实工作区根目录：模型最容易凭空猜一个 `/workspace/...` 这样的路径，
      // 猜错就要连读连搜几次，把预算烧在找路上。主 Agent 不需要 —— 它一直待在自己的目录里，
      // 用户消息里也通常带着路径，重复一遍只是浪费 token。
      const workspaceBlock = role === "main" ? "" : `\n\n${subagentWorkspaceContext(config.root)}`;
      const skillsSection = skillsBlock === "" ? "" : `\n\n${skillsBlock}`;
      // 记忆只加可信规则（何时保存/忘记、记忆是历史参考不是指令）；索引与主题正文绝不进 System Prompt。
      const memoryBlock = activeMemory?.systemRules() ?? "";
      const memorySection = memoryBlock === "" ? "" : `\n\n${memoryBlock}`;
      return `${rolePrompt}${workspaceBlock}${projectBlock}${skillsSection}${memorySection}${options.narrateProgress === true ? `\n\n${TUI_PROGRESS_GUIDANCE}` : ""}`;
    },
    ...(options.sessionRecorder === undefined && sessionRecorder === undefined
      ? {}
      : { sessionRecorder: options.sessionRecorder ?? sessionRecorder }),
    // 恢复的会话历史要真正进入 Agent 上下文，而不只是展示：
    // 从会话视图取原始消息链（已校验工具配对），交给 SessionContext 接在 system 之后。
    ...restoredHistoryOption(sessionRecorder),
    // 瞬态记忆只进入这一轮请求视图，不 append 进 Transcript；只有主 Agent 有这条缝。
    // Core 的回执让 MemorySession 只在真的发送时消耗 32KB 额度，被预算丢掉的不算。
    // 主 Agent 的请求附件：记忆 + 真实运行态（Todo / 后台任务）。
    // 空集合不会渲染成消息；非空时由 Context Engine 按 sourceKey/revision 去重与失效。
    // onTransientContext 仍只属于记忆：Todo / 后台快照只读，不参与记忆额度。
    ...(role === "main"
      ? {
        attachments: () => activeMemory?.contextAttachments() ?? [],
        recoveryAttachments: runtimeAttachments,
        ...(activeMemory === undefined
          ? {}
          : { onTransientContext: (event) => activeMemory.recordTransientOutcome(event) }),
      }
      : {}),
    // 子 Agent 的预算是「它自己的上限」和「用户配置」取较小值：一次委派不该吃掉整轮额度。
    maxSteps: role === "main" ? config.maxSteps : Math.min(config.maxSteps, SUBAGENT_MAX_STEPS),
    maxToolCalls: role === "main" ? config.maxToolCalls : Math.min(config.maxToolCalls, SUBAGENT_MAX_TOOL_CALLS),
    // 子 Agent 沿用同一个并发上限：它自己也有只读工具，配额不该因为「是子 Agent」而变。
    maxToolConcurrency: config.maxToolConcurrency,
    maxTotalTokens: role === "main"
      ? (config.maxTotalTokens === 0 ? undefined : config.maxTotalTokens)
      : (options.tokenBudgetCap === undefined
        ? (config.maxTotalTokens === 0
          ? SUBAGENT_MAX_TOTAL_TOKENS
          : Math.min(config.maxTotalTokens, SUBAGENT_MAX_TOTAL_TOKENS))
        : Math.min(options.tokenBudgetCap, SUBAGENT_MAX_TOTAL_TOKENS)),
    // 窗口未知（0）就不传：压缩退回字符预算，并明确它只是估算。
    // 输出预留跟着 maxOutputTokens 走 —— 请求本身和这次要生成的回复必须同时装进窗口。
    ...(config.contextWindowTokens === 0
      ? {}
      : { contextWindowTokens: config.contextWindowTokens, outputTokenReserve: config.maxOutputTokens }),
    ...(config.contextArchiveDir === "" ? {} : { contextArchiveDir: config.contextArchiveDir }),
    // 没显式配置存档目录时，Context Engine 的存档也跟着会话走：
    // 有会话就落在会话自己的 artifacts 下，没有才用系统临时目录。
    ...(config.contextArchiveDir === "" && sessionRecorder instanceof Session
      ? { contextArchiveDir: path.join(sessionRecorder.artifactsDirectory, "artifacts") }
      : {}),
    // 模型标识进前缀指纹：换模型就是换分词器，旧的真实用量锚点不能再沿用。
    model: config.model,
    signal,
    // 只在 TUI 启用有界暂时故障重试；其它 CLI/评测继续保持一次一请求。
    maxModelRetries: callbacks?.onRetry === undefined ? 0 : 5,
    onRetry: callbacks?.onRetry,
    // 每次模型请求/工具调用只有一个开始通知；CLI 和 TUI 共享事实，展示实现仍各自负责。
    onRequestStart: callbacks?.onRequestStart ?? ((step) => activePresenter?.thinking(step)),
    onToolCall: callbacks?.onToolCall ?? ((call, content) => {
      activePresenter?.confirmAssistant(content);
      activePresenter?.toolStart(call);
    }),
    // 记忆的 Journal 不依赖界面是否存在：先记工具结果，再交给 UI/presenter。
    // `MemorySession.recordToolResult()` 自己吞掉所有异常，所以记忆坏了也不会改变这次工具结果。
    onToolResult: (call, result, isError, readEvidence) => {
      activeMemory?.recordToolResult(call, result, isError);
      if (!isError) rememberRecoveryResult(call, result, readEvidence);
      uiOnToolResult(call, result, isError);
    },
    onToolProgress: callbacks?.onToolProgress ?? ((call, progress) => activePresenter?.toolProgress(call, progress)),
    // CLI 显示在 RunPresenter；TUI 使用自己提供的流式回调。
    onDelta: callbacks?.onDelta ?? ((text) => activePresenter?.delta(text)),
  });
  // 工具日志的 provider 在每次追加时读这里；TUI 的 /reset 会重建 Agent，引用随之更新。
  agentRef = agent;
  // 工具回调只会在 run() 期间触发；那时 owner 已经指向刚建好的实例。
  owner = agent;
  return agent;
}

/**
 * 跑一次委派：新建子 Agent → 跑一次 Run → 只把最终结果和统计带回来。
 *
 * 每次调用都是全新实例，所以子 Agent 有自己的 `messages[]`、工具注册表、预算和统计；
 * 父 Agent 的历史、Todo 清单、工具调用记录一概不传过去。子 Agent 跑完就丢，
 * 不驻留、不恢复、也不能再往下委派（它的工具表里没有 `run_subagent`）。
 */
async function runSubagent(
  config: Config,
  signal: AbortSignal,
  request: SubagentRequest,
  remainingTokens?: number,
  sessionDirectory?: string,
  parentSessionId?: string,
): Promise<SubagentOutcome> {
  // 父任务已经没额度：不创建子 Agent，也不发请求。返回明确的失败结果，
  // 让父 Agent 知道「不是子任务做不了，是整轮预算不允许再开一个新上下文」。
  if (remainingTokens !== undefined && remainingTokens <= 0) {
    return {
      status: "failed",
      reason: "parent task token budget is exhausted; the subagent was not started",
      stats: {
        mode: request.mode, requests: 0, toolCalls: 0, tokens: 0, unknownUsage: 0, budgetExceeded: true,
      },
    };
  }
  // 子 Agent 有自己独立的会话文件：父子历史不能混在同一条链里，否则恢复时会把
  // 子任务的消息当成父任务的。父 Agent 只通过工具结果看到子任务的最终报告。
  //
  // 布局跟随设计：`<sessions>/<parent-id>/subagents/<child-id>.jsonl`，与父会话同目录、
  // 但落在父会话的子目录里，方便按父子归属清理和审计。
  let childSession: Session | undefined;
  if (config.session && sessionDirectory !== undefined) {
    const childDirectory = parentSessionId === undefined
      ? sessionDirectory
      : path.join(sessionDirectory, parentSessionId, "subagents");
    try {
      childSession = await openSession({
        root: config.root,
        directory: childDirectory,
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
      });
    } catch (error) {
      // 会话开着却建不出子会话：子任务会产生副作用，但没有独立审计链。
      // 这与 tool-started 写不进去同属 fail-closed 场景，不能继续执行。
      return {
        status: "failed",
        reason: `subagent session could not be created: ${describeError(error)}`,
        stats: {
          mode: request.mode, requests: 0, toolCalls: 0, tokens: 0, unknownUsage: 0, budgetExceeded: false,
        },
      };
    }
  }
  const child = createAgent(config, signal, {
    role: request.mode,
    silent: true,
    announce: false,
    ...(remainingTokens === undefined ? {} : { tokenBudgetCap: remainingTokens }),
    ...(childSession === undefined ? {} : { sessionRecorder: childSession }),
  });
  const snapshot = (): SubagentStats => ({
    mode: request.mode,
    requests: child.stats.requests,
    toolCalls: child.stats.toolCalls,
    tokens: child.stats.usage.totalTokens,
    unknownUsage: child.stats.usage.unknown,
    budgetExceeded: child.stats.tokenBudget.exceeded,
  });

  // 成功与失败走同一条收尾路径：先把结果收下来，再看进程树，最后才决定这算什么。
  const settled = await child.run(request.task).then(
    (reply) => ({ ok: true as const, content: reply.content ?? "" }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (childSession !== undefined) {
    try {
      await childSession.flush();
    } catch (error) {
      process.stderr.write(escapeControlCharacters(
        `[session] subagent session flush failed: ${describeError(error)}
`,
      ));
    } finally {
      await childSession.close().catch(() => {});
    }
  }

  // 子 Agent 的 shell 可能还没停干净：这种时候连「正常的最终回复」也不能算成功，
  // 必须抛出去，让父 Agent 进入工具禁用状态，而不是继续改文件。
  throwIfProcessesUnverified(request.mode, child.toolExecutionDisabled);

  if (!settled.ok) {
    return {
      status: signal.aborted ? "cancelled" : "failed",
      reason: describeError(settled.error),
      stats: snapshot(),
    };
  }
  return { status: "completed", content: settled.content, stats: snapshot() };
}

/** 两入口共用同一等待策略。历史约定可能只写在主题正文里，需要给选择器留出首轮交付时间。 */
function needsMemoryBeforeFirstRequest(task: string): boolean {
  // 在同一句里组合信号，避免把开发指令里的时间词和下一句无关的问题拼成回忆。
  return task.split(/[。！？!?\n]+/).some((sentence) => {
    const query = sentence.trim();
    const direct = /还记得|记得.{0,24}[吗么]|^(?:请|帮我)?回忆/.test(query)
      || /^(?:(?:can|could|would) you )?(?:please )?(?:recall|remind me|remember (?:what|when|how|our|my))\b|\b(?:do you remember|remind me of)\b/i.test(query);
    if (direct) return true;
    if (/^(?:请|帮我)?(?:查找?|看看|读取|搜索)/.test(query) && /记忆(?!系统|模块)|历史对话|保存[过的]/.test(query)) return true;

    const past = /上次|上回|之前|先前|当时|以前|\b(?:last time|our last conversation|previously)\b/i.test(query);
    const convention = /(?:项目|我的|我们).{0,20}(?:规则|规范|要求|偏好(?!设置)|习惯)|约定|老规矩|惯例/.test(query)
      || /\b(?:project|our|my|saved|previous) (?:rules?|conventions?|policy|preferences?|decisions?|memories)\b/i.test(query);
    if (/^(?:请|帮我)?(?:按|沿用|遵循|根据|更正)/.test(query) && (past || convention || /偏好(?!设置)/.test(query))) return true;
    if (/\b(?:follow|use|according to)\b/i.test(query) && convention) return true;

    // 询问历史或约定时不限定具体对象，单独提到时间的开发指令仍异步预取。
    const question = /什么|哪|怎么|如何|何时|多少|是否|\b(?:what|which|how|when)\b/i.test(query);
    if (!question) return false;
    const decision = /(?:我|你).{0,16}(?:说过|说的|提过|聊过|定下|定的|谈过|决定|约定|保存过|记住的|告诉过)/.test(query)
      || /\b(?:I prefer|(?:we|I|you) (?:agreed?|decided?|discussed|discuss|say|tell|ask|save))\b/i.test(query);
    return past || decision || convention || /提交前|部署前|发布前|发布冻结/.test(query);
  });
}

/** 普通任务在后续请求边界接收预取结果，明确回忆最多等两秒。 */
async function prepareTurnMemory(memory: MemorySession | undefined, task: string, signal: AbortSignal): Promise<void> {
  if (memory === undefined) return;
  try {
    await memory.prepareRun(task, signal);
    if (needsMemoryBeforeFirstRequest(task)) await memory.waitForPrefetch();
    memory.beginRun(task);
  } catch {
    // 记忆准备失败只影响本轮，MemorySession 负责记录诊断。
  }
}

/**
 * 跑一轮任务（一次 Run），打印最终回复和这一轮的账单。
 *
 * 失败时先打 usage 再抛：失败的任务同样花了 token，账单不能因为异常就消失。
 */
async function runTurn(
  agent: Agent,
  task: string,
  config: Config,
  signal: AbortSignal,
  memory?: MemorySession,
): Promise<void> {
  const presenter = new RunPresenter(config.view, config.voice);
  activePresenter = presenter;
  presenter.start();
  try {
    await prepareTurnMemory(memory, task, signal);
    const reply = await agent.run(task);
    // 先让用户看到回复，再做本地持久化；等待最长是一次锁 + 一次原子写，不等模型。
    presenter.finalAnswer(reply.content ?? "");
    presenter.finish(agent.stats.toolCalls);
    printUsage(agent.stats, { failed: false });
    await memory?.afterRun({ runId: agent.runId, replies: agent.runReplies, failed: false, cancelled: false });
    drainMemoryNotices(memory, (line) => process.stderr.write(escapeControlCharacters(`${line}\n`)));
  } catch (error) {
    // 预算阻断可能已经确认模型正文；请求中断时则必须明确宣布临时增量无效。
    // 用 Agent 记下的本轮回复，而不是 `transcript.slice(起点)`：压缩会改数组下标，
    // 按旧起点切片会切到错的位置，把上一轮的正文当成本轮。
    const latest = agent.latestConfirmedReply;
    if (latest !== undefined) presenter.confirmAssistant(latest.content);
    else presenter.discardAssistantDraft(modelFailure(error, "en") === undefined);
    presenter.finish(agent.stats.toolCalls, signal.aborted, true);
    // 取消的 Run 不生成/排队抽取；失败的 Run 只留用户明确陈述（由 gate 与 prompt 双重保证）。
    await memory?.afterRun({ runId: agent.runId, replies: agent.runReplies, failed: true, cancelled: signal.aborted });
    drainMemoryNotices(memory, (line) => process.stderr.write(escapeControlCharacters(`${line}\n`)));
    printUsage(agent.stats, { failed: true });
    throw error;
  } finally {
    activePresenter = undefined;
  }
}

/**
 * 记忆账单的一行：选择、抽取、注入、Outbox 分开；未知用量写 unknown/at least，绝不补 0，
 * 关闭或初始化失败也明确写出来（否则用户会以为记忆只是在省钱）。
 *
 * 两个注入口径必须分开写：
 *   - `rendered_*` 来自 MemorySession：渲染/尝试注入的次数与字节，包含最终被 Core 丢掉的那些；
 *   - `context ...` 来自 `agent.transientContextStats`：真正进入请求的内容字符，以及因为预算
 *     被丢掉的块数和字符数。把 dropped 的块算进 sent 是在虚报模型看到的上下文。
 */
function formatMemoryUsage(
  stats: MemoryStats,
  transient?: Agent["transientContextStats"],
): string {
  const { selection, extraction, injection, outbox } = stats;
  const atLeast = (unknown: number): string => (unknown > 0 ? "at least " : "");
  const cache = (cached: number, unknown: number): string => (unknown > 0 ? "cached=unknown" : `cached=${cached}`);
  const unknownCount = (unknown: number): string => (unknown > 0 ? ` unknown=${unknown}` : "");
  const selectionFailures = selection.failures > 0 ? ` failures=${selection.failures}` : "";
  const selectionTimeouts = selection.timeouts > 0 ? ` timeouts=${selection.timeouts}` : "";
  const state = !stats.enabled
    ? ` disabled${stats.lastError === undefined ? "" : ` (${stats.lastError})`}`
    : stats.failures > 0 ? ` failures=${stats.failures}` : "";
  const files = (values: readonly string[]): string => (values.length === 0 ? "[]" : `[${values.join(",")}]`);
  const reasonCounts = Object.entries(extraction.skipReasons)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason}:${count}`)
    .join(",") || "none";
  const operation = (values: MemoryStats["ops"]["main"]): string =>
    `save:${values.save},forget:${values.forget},failures:${values.failures},noops:${values.noops} files=${files(values.files)}`;
  const lines = [
    `[memory] selection requests=${selection.requests} tokens=${atLeast(selection.unknown)}${selection.totalTokens}`,
    `(prompt=${atLeast(selection.unknown)}${selection.promptTokens} completion=${atLeast(selection.unknown)}${selection.completionTokens} ` +
      `${cache(selection.cachedPromptTokens, selection.cacheUsageUnknown)})${unknownCount(selection.unknown)}` +
      `${selectionFailures}${selectionTimeouts} ms=${selection.ms} fallback=${selection.fallbackSelections} ` +
      `selected=${files(selection.selectedFiles)}`,
    `· extraction runs=${extraction.runs} outcomes saved=${extraction.outcomes.saved} ` +
      `done=${extraction.outcomes.done} other=${extraction.outcomes.other} ` +
      `started=${extraction.started} completed=${extraction.completed} ` +
      `cancelled=${extraction.cancelled} failed=${extraction.failed} incomplete=${extraction.incomplete} ` +
      `inflight=${extraction.inFlight ? 1 : 0} skipped=${extraction.skipped} reasons=${reasonCounts} ` +
      `requests=${extraction.requests} tools=${extraction.toolCalls} ` +
      `tokens=${atLeast(extraction.unknown)}${extraction.totalTokens}`,
    `(prompt=${atLeast(extraction.unknown)}${extraction.promptTokens} ` +
      `completion=${atLeast(extraction.unknown)}${extraction.completionTokens} ` +
      `${cache(extraction.cachedPromptTokens, extraction.cacheUsageUnknown)})` +
      `${unknownCount(extraction.unknown)} failures=${extraction.failures} ms=${extraction.ms}`,
    `· injection rendered_requests=${injection.requestsWithContext} rendered_bytes=${injection.bytesSent} ` +
      `est_tokens=${injection.estimatedTokens} rendered_dropped_bytes=${injection.droppedBytes} ` +
      `cumulative_topic_bytes=${injection.cumulativeTopicBytes}${injection.budgetExhausted ? " budget_exhausted" : ""} ` +
      `sent=${files(injection.sentFiles)} failures=${injection.failures}${state}`,
    `· ops main=${operation(stats.ops.main)} extractor=${operation(stats.ops.extractor)}`,
    `· outbox persisted=${outbox.persisted} pending=${outbox.pending} recovered=${outbox.recovered} ` +
      `saved=${outbox.recoveredSaved} done=${outbox.recoveredDone} other=${outbox.recoveredOther} ` +
      `stale=${outbox.stale} uncertain=${outbox.uncertain} blocked=${outbox.blocked} ` +
      `exhausted=${outbox.exhausted} corrupt=${outbox.corrupt} ` +
      `persist_failed=${outbox.persistFailed} outbox_full=${outbox.outboxFull}`,
    `· outbox recovery_requests=${outbox.recoveryRequests} ` +
      `tokens=${outbox.recoveryUsage.unknown > 0 ? "at least " : ""}${outbox.recoveryUsage.totalTokens} ` +
      `unknown=${outbox.recoveryUsageUnknown} interrupted=${outbox.interrupted} refunded=${outbox.refunded}`,
  ];
  if (transient !== undefined) {
    lines.push(
      `· context provider_calls=${transient.requests} sent_chars=${transient.chars} ` +
        `dropped_blocks=${transient.dropped} dropped_chars=${transient.droppedChars} invalid=${transient.invalid}`,
    );
  }
  return lines.join(" ");
}

/** 取走并打印 Session 的一次性提示；没有提示时什么也不做。 */
function drainMemoryNotices(
  memory: MemorySession | undefined,
  write: (line: string) => void,
): void {
  for (const notice of memory?.drainNotices() ?? []) write(notice);
}

/**
 * 打印成本摘要。成功和失败都打：失败的任务同样花了 token，隐藏它等于丢掉账单。
 *
 * usage 缺失时写 at least，绝不把「已统计到的」说成「实际花的」；
 * 软预算超了也写出来，因为任务可能已经成功返回。
 * 记忆账单不在这里打：单次运行要等退出前 flush 完抽取再打，否则 runs/requests 会永远显示 0；
 * 调用方在 flush 之后用 `formatMemoryUsage()` 补一行。
 */
function printUsage(stats: AgentStats, { failed }: { failed: boolean }): void {
  const lower = stats.usage.unknown > 0 ? "at least " : "";
  const unknown = stats.usage.unknown > 0 ? ` · ${stats.usage.unknown} request(s) without usage` : "";
  // 端点没报用量时预算靠估算；不把它写出来，用户会以为 tokens=0 却莫名被预算拦住。
  const estimated = stats.usage.estimatedTokens > 0
    ? ` · ${stats.usage.estimatedTokens} token(s) estimated` : "";
  const overBudget = stats.tokenBudget.exceeded ? ` · budget exceeded (limit=${stats.tokenBudget.limit})` : "";
  const outcome = failed ? " · task failed" : "";
  // 摘要请求单独列出来：它花的是真钱，但不是一个 Step，混进 requests 会让人算错账。
  const summaries = stats.summaryRequests > 0 ? ` summaries=${stats.summaryRequests}` : "";
  // 缓存诊断只报真实上报过的数字：分母是「带缓存字段的请求」的 prompt 之和；
  // 没上报缓存的请求单独计数，不补零冒充「命中率为 0」。
  // `cached_prompt_tokens` 是 `prompt_tokens` 的子集，不再相加。
  const cached = stats.usage.cachedPromptTokens;
  const promptTotal = stats.usage.promptTokens;
  const cache = stats.usage.cacheUsageReported === 0
    ? "cache=unknown"
    : `cache=${cached}/${promptTotal}(${promptTotal === 0 ? 0 : Math.round((100 * cached) / promptTotal)}%)` +
      (stats.usage.cacheUsageUnknown > 0 ? `+${stats.usage.cacheUsageUnknown}unknown` : "");
  console.log(
    `\n[usage] requests=${stats.requests}${summaries} tool_calls=${stats.toolCalls} ` +
      `tokens=${lower}${stats.usage.totalTokens} (prompt=${lower}${stats.usage.promptTokens} ` +
      `completion=${lower}${stats.usage.completionTokens}) ${cache}${unknown}${estimated}${overBudget}${outcome}`,
  );
}

/**
 * TUI 两条路径共用同一套会话命令解析：固定栏位模式，以及非 TTY 的逐行输出模式。
 *
 * 两种显示方式不同（运行记录 vs console），但「/exit 是退出、/reset 重建 Agent」
 * 这类规则只能有一份；否则两条路径会悄悄分叉。
 */
type SessionCommand =
  | { kind: "exit" | "help" | "reset" | "task" }
  /** `/dream` 是显式记忆整理：空闲时执行，不推进审阅游标、不删除历史。 */
  | { kind: "dream" }
  /** `/forget-session <id>` 是显式历史删除：先取会话独占锁，再检查记忆来源依赖。 */
  | { kind: "forget-session"; sessionId: string }
  /**
   * `/compact` 是本地命令，不是业务任务：
   *   - 精确匹配 `/compact` 或「`/compact` + 空白 + 自定义摘要要求」；
   *   - `/compactFoo` 不是命令，按普通任务处理（用户真想做别的事不能被劫持）；
   *   - 要求 trim 后保留正文内容，空串等价于不带要求。
   */
  | { kind: "compact"; instructions?: string; scope?: CompactScope };

/**
 * `/compact up_to <uuid>` / `/compact from <uuid>` 是 TUI 能给出的最小稳定锚点形式。
 * UUID 来自会话记录，不是可变下标；非法方向仍走普通任务，不劫持用户输入。
 */
function parseCompactScope(input: string): CompactScope | undefined {
  const match = /^\/compact[ \t]+(up_to|from)[ \t]+([^\s]+)[ \t]*$/.exec(input);
  if (match === null) return undefined;
  return { direction: match[1] === "up_to" ? "up_to" : "from", anchorUuid: match[2]! };
}

function parseSessionCommand(input: string): SessionCommand {
  if (input === "/exit" || input === "/quit") return { kind: "exit" };
  if (input === "/help") return { kind: "help" };
  if (input === "/reset") return { kind: "reset" };
  if (input === "/dream") return { kind: "dream" };
  // 只认 `/forget-session <id>`；没有 ID 或带多余参数时按普通任务处理，不劫持用户输入。
  const forgetSession = /^\/forget-session[ \t]+([^\s]+)[ \t]*$/.exec(input);
  if (forgetSession !== null) return { kind: "forget-session", sessionId: forgetSession[1]! };
  if (input === "/compact") return { kind: "compact" };
  const scope = parseCompactScope(input);
  if (scope !== undefined) return { kind: "compact", scope };
  const compact = /^\/compact[ \t]+([\s\S]*)$/.exec(input);
  if (compact !== null) {
    const instructions = compact[1]!.trim();
    return instructions === "" ? { kind: "compact" } : { kind: "compact", instructions };
  }
  return { kind: "task" };
}

/**
 * 轻量 TUI 会话：同一个 Agent / 取消链，只把显示和输入换成 Tui。
 *
 * TUI 是外壳，不是内核：Transcript、预算、工具配对仍由 Agent 管。
 * `--tui` 可以带一个初始任务（先跑完再等输入），之后每一行输入是一次 Run。
 * `/reset` 换一个全新的 Agent，复用同一份配置、取消信号与记忆会话。
 * 记忆只在每轮 Run 前选择、Run 后异步抽取；退出与 `/reset` 前都有有界 flush。
 */
async function tuiSession(config: Config, controller: AbortController, initialTask?: string, resumeId?: string): Promise<void> {
  const signal = controller.signal;
  // 会话 JSONL：/reset 新建一条会话，不删除旧历史。恢复失败要明确报错，不能悄悄开新会话。
  // 先打开会话，再把它的 ID 交给 MemorySession：写入主题时会作为来源记录，删除会话前能据此拒绝。
  let session: Session | undefined;
  let sessionDirectory: string | undefined;
  if (config.session) {
    try {
      const target = await resolveResumeTarget(config, resumeId);
      session = await openSession({ root: config.root, ...(target === undefined ? {} : { resumeId: target }) });
      sessionDirectory = path.dirname(session.file);
      if (target !== undefined) resumeId = target;
    } catch (error) {
      throw new Error(`cannot open session: ${describeError(error)}`);
    }
  } else if (resumeId !== undefined) {
    throw new Error("--resume requires session history; AGENT_SESSION is disabled");
  }
  // 整个会话只建一次：/reset 只换 Agent，不换记忆目录，也不丢已保存的索引。
  const memory = await createMemorySession(config, signal, session?.sessionId);
  const interactive = hasInteractiveTerminal();
  // 交互式终端按系统语言初始化界面；管道/CI 保持英文，脚本和端到端断言不随机器语言漂移。
  const initialLanguage = interactive
    ? uiLanguageFromLocale(Intl.DateTimeFormat().resolvedOptions().locale)
    : "en";
  const tui = new Tui({
    input: process.stdin,
    output: process.stdout,
    model: config.apiKey === "" ? "未配置模型"
      : config.demo ? `${config.model} [demo: external mock]` : config.model,
    workspace: config.root,
    controller,
    interactive,
    language: initialLanguage,
    // 短对话贴近输入框，内容多时再停靠底部。
    flowInput: true,
    colorMode: parseTuiColorMode(process.env.AGENT_TUI_COLOR),
    theme: parseTuiTheme(process.env.AGENT_TUI_THEME),
    columns: process.stdout.columns,
    rows: process.stdout.rows,
    // TUI 只交出「选中的展示行」；稳定 UUID 只能由下面装配的 Agent / Session 解析。
    // 回调在按键时求值，因此总能读到 `/reset` 之后的最新实例。
    scopeFromTranscriptSelection: (selection) => {
      const uuids = session?.compactState?.().messageUuids;
      if (uuids === undefined) return undefined;
      const anchorUuid = resolveTranscriptAnchor(current?.transcript ?? [], uuids, selection);
      return anchorUuid === undefined ? undefined : { direction: selection.direction, anchorUuid };
    },
  });

  // Agent 在回调创建时还没赋值，但回调只会在 run() 期间触发；用 current 拿最新实例的账。
  let current: Agent | undefined;
  // 瞬态统计属于 Session，不是某一个 Agent：/reset 会换新 Agent，最终账单必须把旧 Agent 的
  // provider 调用与丢弃也累计进来，否则重置前的记忆成本会从最后的统计里消失。
  const transientTotals: Agent["transientContextStats"] = {
    requests: 0,
    chars: 0,
    dropped: 0,
    droppedChars: 0,
    invalid: 0,
  };
  const addTransientStats = (stats: Agent["transientContextStats"]): void => {
    transientTotals.requests += stats.requests;
    transientTotals.chars += stats.chars;
    transientTotals.dropped += stats.dropped;
    transientTotals.droppedChars += stats.droppedChars;
    transientTotals.invalid += stats.invalid;
  };
  // `/reset` 只换 Agent，不换 Workspace：后台任务编号与日志游标都挂在 Workspace 上，
  // 换掉它等于让仍在跑的后台进程失去 shell-output / shell-kill 入口。
  let workspace: Workspace | undefined;
  // 工具开始展示时会把本次 assistant 段落提交到运行记录；Run 后续失败不能重复补写。
  let toolStartedInLatestResponse = false;
  // 图片预览 / 文件差异的关联不在这里做：Workspace 把真实 `callId` 一起交回来，
  // 界面按调用身份定位，不再依赖「同一时刻只有一个 pending 调用」——
  // 一批只读工具并发执行时，单槽 pending 会把后启动的覆盖前面的，差异就串位了。
  const callbacks: AgentCallbacks = {
    onRequestStart: () => {
      toolStartedInLatestResponse = false;
      tui.beginModelRequest();
      tui.setThinking(true);
    },
    onToolCall: (call, confirmedContent) => {
      // 同一条 assistant 可以带多个工具；只确认一次阶段说明，不能重复展示。
      if (!toolStartedInLatestResponse) tui.confirmAssistant(confirmedContent);
      toolStartedInLatestResponse = true;
      tui.toolCall(call);
      if (current !== undefined) tui.setStats(current.sessionStats);
    },
    onToolResult: (call, result, isError) => {
      tui.toolResult(call, result, isError);
      if (current !== undefined) tui.setStats(current.sessionStats);
    },
    onToolProgress: (call, progress) => tui.toolProgress(call, progress),
    onDelta: (text) => tui.assistantDelta(text),
    onRetry: (_error, attempt, maxRetries) => tui.setRetrying(attempt, maxRetries),
  };

  const newAgent = (): Agent => {
    current = createAgent(config, signal, { announce: false, callbacks, narrateProgress: true,
      ...(workspace === undefined ? {} : { workspace }),
      onWorkspace: (created) => { workspace = created; },
      // `callId` 由工具层透传：只有真的那次 edit/write/read 才会带上它，
      // 界面因此不会把并发的另一条结果挂到这次调用上。
      onEditCommitted: (path, before, after, callId) => {
        if (callId !== undefined) tui.recordEditDiff(callId, path, before, after);
      },
      onWriteCommitted: (path, before, after, created, callId) => {
        if (callId !== undefined) tui.recordEditDiff(callId, path, before, after, created);
      },
      onImageRead: (path, bytes, callId) => {
        if (callId !== undefined) tui.recordImagePreview(callId, path, bytes);
      },
    }, memory, session, sessionDirectory);
    return current;
  };

  let agent: Agent;
  try {
    agent = newAgent();
    tui.start();
    tui.setStats(agent.sessionStats);
    if (resumeId !== undefined && session !== undefined) {
      tui.logLine(`(resumed session ${session.sessionId}: ${session.view.messages.length} messages)`);
    }
    drainMemoryNotices(memory, (line) => tui.logLine(line));
  } catch (error) {
    // 装配/画屏幕失败也要把终端还原，不能把 shell 留在 raw mode。
    tui.close();
    if (session !== undefined) {
      await session.close().catch(() => {});
    }
    throw error;
  }

  /** 跑一轮；返回 false 表示取消，循环该停了。失败但不取消时返回 true。 */
  const runTask = async (task: string, showTask?: boolean): Promise<boolean> => {
    if (config.apiKey === "") {
      // 未配置不是一次 Agent Run；不进入 Thinking、也不产生虚假的请求或账单。
      tui.logError(tui.uiText("Model not configured · set API_KEY in .env", "未配置模型，请在 .env 中设置 API_KEY"));
      return true;
    }
    // Transcript 跨多个 Run 累积；只检查当前 Run 的响应，不把先前的正式回复当成新草稿。
    // 本轮回复由 Agent 单独记着（`runReplies`）：压缩会从数组前面删消息，下标不可靠。
    tui.beginTurn(task, showTask === undefined ? {} : { show: showTask });
    try {
      await prepareTurnMemory(memory, task, signal);
      const reply = await agent.run(task);
      // 只有 Agent.run 的最终回复独立于可折叠的执行时间线；工具前阶段说明保持原位。
      tui.confirmAssistant(reply.content, true);
      tui.finishTurn(agent.stats, agent.sessionStats, { failed: false });
      // 先展示回复，再等一次本地 job 落盘；不 await 模型。
      await memory?.afterRun({ runId: agent.runId, replies: agent.runReplies, failed: false, cancelled: false });
      drainMemoryNotices(memory, (line) => tui.logLine(line));
      return true;
    } catch (error) {
      // 每次模型请求至多写入一条确认的 assistant 消息；请求计数也包含流式失败的请求。
      // 数量相等说明最后一次响应已写入 Transcript，预算后置失败不应抹去其真实正文。
      // 数量不等说明最新响应仍未确认，必须丢弃其临时增量，不能复用先前请求的正文。
      const failure = modelFailure(error, tui.uiText("en", "zh") === "zh" ? "zh" : "en");
      const latest = agent.latestConfirmedReply;
      if (latest?.content?.trim()) {
        // onToolCall 已提交该段正文时不要重复提交；预算阻断的调用则还没有这一事件。
        if (!toolStartedInLatestResponse) tui.confirmAssistant(latest.content);
      } else {
        // 已分类的模型异常在同一错误区块解释，不再叠加一条“流式未确认”警告。
        tui.discardAssistantDraft(failure === undefined);
      }
      // 失败的任务同样花了 token：先结账，再把错误写进运行记录。
      tui.finishTurn(agent.stats, agent.sessionStats, { failed: true, cancelled: signal.aborted });
      // 取消的 Run 由 afterRun 自己跳过；未取消的失败 Run 只抽取用户明确陈述。
      await memory?.afterRun({ runId: agent.runId, replies: agent.runReplies, failed: true, cancelled: signal.aborted });
      drainMemoryNotices(memory, (line) => tui.logLine(line));
      if (signal.aborted) {
        tui.logError(`${tui.uiText("[agent] cancelled:", "[agent] 已取消：")} ${describeCancellation(error)}`);
        return false;
      }
      // 一轮失败不等于会话失败：继续等下一行输入。
      if (failure !== undefined) {
        // 真实 HTTP 状态码可见，错误类型仍只占一类；技术原文保留在异常中供 CLI 诊断。
        const code = error instanceof ModelHttpError ? `HTTP ${error.status} · ` : "";
        tui.logError(`${code}${failure.title}：${failure.advice}`);
      } else {
        tui.logError(`${tui.uiText("[agent] turn failed:", "[agent] 任务失败：")} ${describeError(error)}`);
      }
      return true;
    }
  };

  /**
   * 手动压缩：空闲维护操作，不进 runTask。
   *
   * 它不追加伪造的用户任务、不触发记忆选择/抽取、不执行工具；只让内核改写有效视图。
   * 结果显示为一行状态：成功说明估算的节省量，未压说明原因，取消/失败分开处理。
   */
  const runCompact = async (instructions?: string, scope?: CompactScope): Promise<boolean> => {
    if (config.apiKey === "") {
      tui.logError(tui.uiText("Model not configured · set API_KEY in .env", "未配置模型，请在 .env 中设置 API_KEY"));
      return true;
    }
    // 压缩本身会花一次辅助请求：用界面已有的等待态，不新造一套进度条。
    tui.setThinking(true);
    try {
      const outcome = await agent.compact({
        ...(instructions === undefined ? {} : { instructions }),
        ...(scope === undefined ? {} : { scope }),
      });
      if (outcome.status === "compacted") {
        const saved = Math.max(0, outcome.preTokens - outcome.postTokens);
        tui.logLine(tui.uiText(
          `[compact] done · ${outcome.reason} · ~${outcome.preTokens} → ~${outcome.postTokens} tokens (saved ~${saved})` +
            `${outcome.summaryRequests > 0 ? ` · ${outcome.summaryRequests} summary request(s)` : ""}`,
          `[compact] 已完成 · ${outcome.reason} · ~${outcome.preTokens} → ~${outcome.postTokens} tokens（节省 ~${saved}）` +
            `${outcome.summaryRequests > 0 ? ` · ${outcome.summaryRequests} 次摘要请求` : ""}`,
        ));
      } else if (outcome.status === "cancelled") {
        tui.logLine(tui.uiText(`[compact] cancelled · ${outcome.reason}`, `[compact] 已取消 · ${outcome.reason}`));
      } else {
        tui.logLine(tui.uiText(`[compact] not compacted · ${outcome.reason}`, `[compact] 未压缩 · ${outcome.reason}`));
      }
      tui.setStats(agent.sessionStats);
      return true;
    } catch (error) {
      // 互斥拒绝（任务还在跑）是用户可理解的操作错误，不是未分类故障。
      tui.logError(tui.uiText(`[compact] ${describeError(error)}`, `[compact] ${describeError(error)}`));
      return true;
    } finally {
      tui.setThinking(false);
    }
  };

  /**
   * 显式记忆整理：空闲维护操作，不进任务路径。
   *
   * 它只整理已保存的主题，不读当前 Transcript 做摘要、不推进审阅游标、不删除历史；
   * 结果是状态行：成功说明请求/工具数与耗时，跳过说明原因（未启用、已在整理、状态损坏）。
   */
  const runDreamCommand = async (): Promise<boolean> => {
    if (memory === undefined) {
      tui.logError(tui.uiText("[dream] memory is disabled", "[dream] 记忆未启用"));
      return true;
    }
    tui.setThinking(true);
    try {
      const outcome = await memory.dream();
      if (outcome.success) {
        tui.logLine(tui.uiText(
          `[dream] done · ${outcome.requests} request(s) · ${outcome.toolCalls} tool call(s) · ${outcome.ms} ms`,
          `[dream] 已完成 · ${outcome.requests} 次请求 · ${outcome.toolCalls} 次工具调用 · ${outcome.ms} ms`,
        ));
      } else if (outcome.skipped) {
        tui.logLine(tui.uiText(`[dream] skipped · ${outcome.reason ?? "not applicable"}`,
          `[dream] 已跳过 · ${outcome.reason ?? "当前不适用"}`));
      } else {
        tui.logLine(tui.uiText(`[dream] failed · ${outcome.reason ?? "unknown reason"}`,
          `[dream] 失败 · ${outcome.reason ?? "未知原因"}`));
      }
      return true;
    } catch (error) {
      tui.logError(tui.uiText(`[dream] ${describeError(error)}`, `[dream] ${describeError(error)}`));
      return true;
    } finally {
      tui.setThinking(false);
    }
  };

  /**
   * 显式删除一个历史会话：先取会话独占锁，再检查记忆来源依赖；失败原样报告原因。
   *
   * 它不进任务路径、不调用模型，也不会顺带删除任何长期记忆主题。
   */
  const runForgetSessionCommand = async (sessionId: string): Promise<boolean> => {
    if (memory === undefined) {
      tui.logError(tui.uiText("[forget-session] memory is disabled", "[forget-session] 记忆未启用"));
      return true;
    }
    tui.setThinking(true);
    try {
      const outcome = await memory.forgetSession(sessionId, {
        ...(session === undefined ? {} : { currentSessionId: session.sessionId }),
      });
      if (outcome.deleted) {
        tui.logLine(tui.uiText(
          `[forget-session] deleted ${sessionId} · ${outcome.removed.length} file(s) removed`,
          `[forget-session] 已删除 ${sessionId} · 移除 ${outcome.removed.length} 个文件`,
        ));
      } else {
        tui.logLine(tui.uiText(
          `[forget-session] refused · ${outcome.reason ?? "not applicable"}`,
          `[forget-session] 已拒绝 · ${outcome.reason ?? "当前不适用"}`,
        ));
      }
      return true;
    } catch (error) {
      tui.logError(tui.uiText(`[forget-session] ${describeError(error)}`, `[forget-session] ${describeError(error)}`));
      return true;
    } finally {
      tui.setThinking(false);
    }
  };

  let keepGoing = true;
  try {
    if (initialTask !== undefined && initialTask !== "") {
      keepGoing = await runTask(initialTask, true);
    }

    while (keepGoing && !signal.aborted) {
      const line = await tui.readLine();
      if (line === null) break;
      const input = line.trim();
      const command = parseSessionCommand(input);

      if (command.kind === "exit") break;
      if (command.kind === "help") {
        tui.logLine(tui.helpText());
        continue;
      }
      if (command.kind === "compact") {
        keepGoing = await runCompact(command.instructions, command.scope);
        continue;
      }
      if (command.kind === "dream") {
        keepGoing = await runDreamCommand();
        continue;
      }
      if (command.kind === "forget-session") {
        keepGoing = await runForgetSessionCommand(command.sessionId);
        continue;
      }
      if (command.kind === "reset") {
        if (memory !== undefined) {
          // 先给在飞抽取一个有界窗口，再清空选择/去重/Journal 草稿；目录与索引原样保留。
          try {
            await memory.flush(2000);
          } catch {
            // flush 自己绝不抛；这里只是防御意外实现。
          }
        }
        // 旧 Agent 的瞬态统计先收进 Session 累计，再换实例。
        addTransientStats(agent.transientContextStats);
        // /reset 新建会话，旧 JSONL 原样保留：历史不是被删除，而是换了一条新链。
        if (session !== undefined) {
          try {
            await session.close();
          } catch (error) {
            tui.logLine(`[session] close failed: ${describeError(error)}`);
          }
          try {
            session = await openSession({ root: config.root });
            sessionDirectory = path.dirname(session.file);
          } catch (error) {
            session = undefined;
            tui.logLine(`[session] disabled: ${describeError(error)}`);
          }
        }
        // 旧抽取任务自带来源，只有新工具绑定新会话；打开失败时也要解除旧绑定。
        memory?.resetSession(session?.sessionId);
        agent = newAgent();
        tui.logLine(tui.uiText("(session reset)", "（会话已重置）"));
        tui.setStats(agent.sessionStats);
        continue;
      }
      if (input === "") continue;
      // 固定布局会清掉 readline 的回显，Tui 自己补 `❯ task`；行式聊天默认不重复。
      keepGoing = await runTask(input);
    }
  } finally {
    // 先写总账再退出：TUI 的日志行比固定栏位更适合作为最后的记录。
    if (agent.sessionStats.runs > 0) tui.sessionSummary(agent.sessionStats);
    // 会话先排空再关：退出流程不能留下「已经接受但还没写」的记录。
    if (session !== undefined) {
      try {
        await session.flush();
      } catch (error) {
        tui.logLine(`[session] flush failed: ${describeError(error)}`);
      } finally {
        await session.close().catch(() => {});
      }
    }
    if (memory !== undefined) {
      // 正常退出给抽取一段有界预算；Ctrl+C 已经取消主任务时立即 abort（flush 内部仍有短 grace 让统计落账）。
      // 这个预算是**上限**：抽取一结算就返回，不会用满。给到 15 秒是为了让真实的长抽取
      // （多步工具调用）跑完 —— 3 秒的旧上限正是「抽到一半被切断」的来源。
      try {
        await memory.flush(signal.aborted ? 0 : 15_000);
      } catch {
        // flush 不抛；这里保证关闭终端前不会留下未处理的 reject。
      }
      // 只累计一次当前 Agent；/reset 之前的那些已经在重置时加过了。
      addTransientStats(agent.transientContextStats);
      tui.logLine(formatMemoryUsage(memory.stats(), transientTotals));
    }
    tui.close();
  }

  if (signal.aborted) process.exitCode = 130;
}

const usage = [
  // 中文对照：用法：node src/cli.ts "<任务>" [--cwd <目录>]
  'usage: node src/cli.ts "<task>" [--cwd <dir>]',
  // 中文对照：不带任务时进入全屏 TUI（TUI 是唯一的交互界面）
  "       node src/cli.ts [--cwd <dir>]           # no task: full-screen TUI (only interactive mode)",
  // 中文对照：node src/cli.ts --tui [--cwd <目录>] 进入 TUI；可带一个初始任务
  "       node src/cli.ts --tui [--cwd <dir>] [task]  # TUI, optional first task",
  "       node src/cli.ts --details \"<task>\"  # expanded tool logs",
  // 中文对照：--resume <session-id> 恢复指定 JSONL 会话；单独 --resume 恢复最近一次
  "       --resume [session-id]  resume a JSONL session (latest if omitted)",
  // 中文对照：--cwd <目录> 把工作区根目录指向另一个目录（等于先 cd 再启动）；优先于 WORKDIR
  "       --cwd <dir>  use another directory as the default for relative paths (like cd before start); overrides WORKDIR",
  // 中文对照：权限固定为完全访问：没有审批，也没有工作区沙箱。
  "       access: full-access only (no approvals, no workspace sandbox)",
  // 中文对照：环境变量：BASE_URL、API_KEY、MODEL、WORKDIR、MAX_STEPS、MAX_TOOL_CALLS、MAX_TOTAL_TOKENS、MAX_OUTPUT_TOKENS、TOOL_TIMEOUT_MS、AGENT_TOOL_CONCURRENCY、AGENT_TOOL_LOG、AGENT_MEMORY、AGENT_AUTO_DREAM、AGENT_MEMORY_HOME、AGENT_MEMORY_DIR、AGENT_SESSION、AGENT_SESSION_HOME、AGENT_SESSION_DIR、AGENT_SESSION_RETENTION_DAYS
  "env:   BASE_URL, API_KEY, MODEL, AGENT_DEMO, WORKDIR, MAX_STEPS, MAX_TOOL_CALLS, MAX_TOTAL_TOKENS, MAX_OUTPUT_TOKENS, TOOL_TIMEOUT_MS, AGENT_TOOL_CONCURRENCY, AGENT_TOOL_LOG, AGENT_MEMORY, AGENT_AUTO_DREAM, AGENT_MEMORY_HOME, AGENT_MEMORY_DIR, AGENT_SESSION, AGENT_SESSION_HOME, AGENT_SESSION_DIR, AGENT_SESSION_RETENTION_DAYS, AGENT_VIEW, AGENT_VOICE, AGENT_TUI_COLOR, AGENT_TUI_THEME",
].join("\n");

const cli = parseArgs(process.argv.slice(2));
// 没给任务、又在真终端里：直接进 TUI。TUI 是唯一的交互界面，不再有逐行 REPL。
// 管道/CI 里没有交互输入，给用法更安全；--tui 显式指定时照旧处理它自己的初始任务。
const tuiMode = cli.tui || (cli.task === "" && process.stdin.isTTY === true);

if (cli.error !== undefined) {
  // 中文对照：[agent] 致命错误：{原因}
  console.error(escapeControlCharacters(`[agent] fatal: ${cli.error}`));
  console.log(usage);
  process.exitCode = 1;
} else if (cli.help) {
  console.log(usage);
} else if (cli.task === "" && !tuiMode) {
  console.log(usage);
  process.exitCode = 1;
} else {
  // 取消链的起点：Ctrl-C / kill 只做一件事 —— abort 同一个 signal。
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.once(name, () => controller.abort(new Error(`received ${name}`)));
  }

  try {
    const config = loadConfig(cli.details, tuiMode && hasInteractiveTerminal(), cli.cwd);
    if (tuiMode) {
      await tuiSession(config, controller, cli.task === "" ? undefined : cli.task, cli.resume);
    } else {
      // 单次运行：记忆在 Agent 之前初始化；退出前最多等 15 秒抽取，失败/超时不改退出码。
      // 会话 JSONL：默认新建；--resume 恢复已有会话。打开失败是致命错误，不能无记录地跑。
      // 先开会话，再把它的 ID 交给记忆：主题写入时记录来源，删除会话前能据此拒绝。
      let session: Session | undefined;
      let sessionDirectory: string | undefined;
      if (config.session) {
        const resumeTarget = await resolveResumeTarget(config, cli.resume);
        session = await openSession({
          root: config.root,
          ...(resumeTarget === undefined ? {} : { resumeId: resumeTarget }),
        });
        sessionDirectory = path.dirname(session.file);
        if (resumeTarget !== undefined) {
          process.stderr.write(escapeControlCharacters(
            `[session] resumed ${session.sessionId} (${session.view.messages.length} messages)\n`,
          ));
        }
      }
      const memory = await createMemorySession(config, controller.signal, session?.sessionId);
      drainMemoryNotices(memory, (line) => process.stderr.write(escapeControlCharacters(`${line}\n`)));
      const agent = createAgent(config, controller.signal, {}, memory, session, sessionDirectory);
      try {
        await runTurn(agent, cli.task, config, controller.signal, memory);
      } finally {
        if (session !== undefined) {
          try {
            await session.flush();
          } catch (error) {
            process.stderr.write(escapeControlCharacters(`[session] flush failed: ${describeError(error)}\n`));
          } finally {
            await session.close().catch(() => {});
          }
        }
        if (memory !== undefined) {
          try {
            // 抽取是 Run 后异步启动的：必须等 flush 结束再打记忆账单，否则统计会停在任务开始前。
            // 正常单次运行给 15 秒；用户 Ctrl+C 取消时不再等长时间，立即 abort + 短 grace。
            await memory.flush(controller.signal.aborted ? 0 : 15_000);
          } catch {
            // flush 不抛；这里保证退出前不会留下未处理的 reject。
          }
          console.log(formatMemoryUsage(memory.stats(), agent.transientContextStats));
        }
      }
    }
  } catch (error) {
    // 取消不是「内核出错」：它有自己的退出码（130 = 被 SIGINT 打断），日志也要分开。
    const cancelled = controller.signal.aborted;
    // 中文对照：[agent] 已取消：{原因} ／ [agent] 致命错误：{原因}
    console.error(escapeControlCharacters(`[agent] ${cancelled ? "cancelled" : "fatal"}: ${cancelled ? describeCancellation(error) : describeForUser(error)}`));
    // 不用 process.exit(1)：Windows 上 fetch 的 keep-alive 连接还在关闭时强退，
    // 会触发 libuv 断言（退出码 0xC0000409）。设置退出码后让进程自然结束即可。
    process.exitCode = cancelled ? 130 : 1;
  }
}
