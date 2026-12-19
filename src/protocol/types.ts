/**
 * 文件目的：定义程序内部与模型之间交换的固定数据形状 —— 整个仓库最底层的词汇表。
 *
 * 为什么单独一个文件：
 *   1. 核心循环只认「能聊天的客户端」这个约定，不管背后是真发网络请求还是测试里的假货，
 *      所以测试不用联网、不用密钥。
 *   2. 字段名直接照抄模型服务通用的那套写法，收发时不用来回改名 ——
 *      少一层翻译，就少一类难查的错。
 *
 * 文件职责：只定义类型，不含逻辑、不含运行时值。
 * 不负责校验（那是 `Llm` 与 `ToolRegistry` 的事）、不负责发请求、不负责存状态。
 *
 * 内容目录：
 *   - `Role`：对话的四种角色（system / user / assistant / tool）。
 *   - `ToolCall`：模型发起的一次工具调用，也就是 function calling 里的那一次 call。
 *   - `Message`：一条消息；`messages` 数组就是全部「记忆」，含 `reasoning_content` 的硬约束。
 *   - `ToolProgress`：一次调用中途的真实进度；只给界面看，不是结果，不进入 Transcript。
 *   - `ToolExecutionContext`：一次调用的宿主上下文（线上 id、宿主身份、取消信号、进度出口）。
 *   - `Tool` / `ToolDefinition`：工具的完整定义，以及只发给模型看的那份说明书。
 *   - `TokenUsage`：一次请求的真实账单；端点没给就是未知，不能补 0。
 *   - `ChatResponse`：一次 `chat()` 的结果（模型消息 + 这一轮用量）。
 *   - `ChatOptions`：`chat()` 的可选参数：流式回调、单次输出上限、单次取消信号。
 *   - `ChatClient`：Agent 唯一依赖的模型接口；生产是 `Llm`，测试是脚本化的假客户端。
 *
 * 模块关系：不依赖任何模块，是依赖图的叶子。
 * 被 `protocol/errors.ts`、`core/`、`tools/`、`model/`、`ui/` 与 `cli.ts` 全线引用。
 */

/** 对话里的四种角色。 */
export type Role =
  | "system" // 规则与约束，通常只有一条，永远排在最前面
  | "user" // 用户这一轮交代的任务
  | "assistant" // 模型说的话，或者它发起的工具调用
  | "tool"; // 工具的返回结果，必须能对应到某一次 tool_call

/**
 * 模型发起的一次工具调用 —— 也就是 **function calling** 里的那一次 call。
 *
 * 注意 arguments 是「JSON 字符串」而不是对象：
 * 模型是一个 token 一个 token 往外吐文本的，它没法直接产出一个 JS 对象。
 * 把这段文本解析成对象、校验字段类型，是宿主程序（也就是我们）的责任。
 */
export interface ToolCall {
  /** 调用 id。回灌结果时原样带回，API 靠它把「这次请求」和「这条结果」配对。 */
  id: string;
  /** 目前只有 "function" 一种；保留字段是为了和协议结构完全对齐。 */
  type: "function";
  function: {
    /** 工具名，必须能在 tools 数组里找到同名项。 */
    name: string;
    /** 参数，JSON 文本。可能是空串，也可能是模型写错的半截 JSON。 */
    arguments: string;
  };
}

/**
 * 一条消息。这些内容会被原样发给模型，所以 messages 数组就是我们全部的「记忆」。
 */
export interface Message {
  role: Role;
  /** 文本内容。带 tool_calls 的 assistant 消息，content 通常是 null。 */
  content: string | null;
  /** 只有 assistant 消息会带：这一轮它想调用哪些工具（可能多个）。 */
  tool_calls?: ToolCall[];
  /** 只有 tool 消息会带：这条结果在回应哪一次调用。 */
  tool_call_id?: string;
  /**
   * 只有 assistant 消息可能带：思考模式下的思维链（DeepSeek 的 `reasoning_content`）。
   *
   * 硬约束：请求里带了 `tools` 时，它必须原样回传给 API，缺了就 400。
   * 所以整条消息原样入栈、原样发回 —— 不要为了「精简字段」把它过滤掉。
   */
  reasoning_content?: string;
}

/**
 * 工具执行的宿主侧状态。content 会回灌给模型；isError 只供 Agent / UI 判断状态，
 * 绝不序列化进协议 Message，避免把文件正文中的 "ERROR:" 当成失败信号。
 */
export interface FileReadEvidence {
  /** 已实际读取的规范路径、版本与请求范围；正文仍由真实 tool-result 唯一保存。 */
  file: string;
  version: string;
  range: string;
}

export interface ToolExecutionResult {
  content: string;
  isError: boolean;
  /** 宿主侧证据，不进入模型消息。 */
  readEvidence?: FileReadEvidence;
  /**
   * 工具明确表示本次调用是**有效等待**：它真的等待过、没有拿到新输出、任务仍在运行。
   *
   * 三个条件缺一不可 —— `wait: 0` 的立即读取、拿到新输出的读取、任务已结束的读取都不算。
   * 整批结果都是有效等待时，Agent 才豁免重复批次检测（仍受 `maxSteps` 约束）。
   * 这个标记必须来自工具的结构化状态，不能靠解析 `content` 文本推断：
   * 文本是给模型看的，格式和内容都会变，不能同时充当行为契约。
   */
  isWaiting?: boolean;
  /**
   * 宿主侧的去重键：只在结果被截断时存在，值是**完整原文**的摘要，不发给模型。
   *
   * 为什么要它：截断说明里带着「完整原文存到哪」的路径，每次调用的路径都不同。
   * 若拿整段 `content` 逐字比较，同一个超长结果重复出现也会被当成「结果变了」，
   * 于是 ADR-0030 的无进展检测永远认不出死循环，只能等 `maxSteps` 兜底。
   * 有它之后：同一份原文 → 同一个键 → 仍然判定为重复；不同原文 → 不同键 → 照常继续。
   */
  dedupeKey?: string;
}

/**
 * 一个工具的完整定义（function calling 里的那份函数定义）。
 *
 * description 和 parameters（JSON Schema）是写给模型看的「说明书」：
 * 模型靠它们决定调不调、传什么参数。run 才是真正干活的代码。
 * 说明书写得含糊，模型就会调错、传错 —— 这一层的文案质量直接决定 agent 的表现。
 */
/**
 * 一次调用中途的真实进度：只供界面显示，不改变工具结果、不进入 Transcript。
 *
 * 规矩只有两条：数字必须是真量出来的（没有真实总量就不要给 `total`，更不要凑一个百分比），
 * 而且这是**可丢弃**的旁路事件 —— 界面慢、报错、丢事件都不影响工具执行。
 */
export interface ToolProgress {
  /** 一句话进度，例如「已扫描 300 个文件」。宿主会裁剪长度并限频。 */
  message: string;
  /** 已完成的真实计数；量不出来就省略。 */
  completed?: number;
  /** 真实总量；未知就省略，不要用 0 或估算值假冒。 */
  total?: number;
}

export interface ToolExecutionContext {
  /**
   * 本次调用的**线上** id（模型给的 `tool_call.id`）。
   * 回灌结果时用的就是它；它在同一批调用里唯一，但不承诺跨 Run / Step / 请求重试全局唯一，
   * 因此不能拿它当宿主的长期身份（例如缓存键）。
   */
  readonly callId: string;
  /**
   * 宿主的内部调用身份：由执行器按「批次 + 原始位置」生成，跨 Run / Step / 请求重试唯一。
   * 进度、界面关联、诊断应该用它；和模型的 wire id 分开，避免重试或跨批次撞号。
   */
  readonly invocationId: string;
  /** 本次调用的取消信号（Run 信号的子信号）。工具必须配合停止；信号本身不证明资源已清理。 */
  readonly signal: AbortSignal;
  /**
   * 进度出口。工具可以在真的量到进展时调用；不调用、调用失败都不影响结果。
   * 宿主负责限频、裁剪和隔离观察者异常。
   */
  readonly reportProgress?: (progress: ToolProgress) => void;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * true 时，模型多传的未声明参数直接报错，而不是被静默忽略。
   *
   * 默认 false：多余字段仍交给具体工具自己决定（既有行为不变）。
   * 为什么要有这个开关：`read` 曾经收到 `offset` 却当没看见，模型以为在翻页、
   * 实际每次拿回同一段开头，反复重试直到预算耗尽 —— 静默忽略比报错危险得多。
   * 需要「参数写错必须让模型知道」的工具自己打开它，不做全局收紧。
   */
  strictArguments?: boolean;
  /**
   * 宿主可信元数据：这次调用与**同批其他调用**并发是否安全。默认 false = 独占。
   *
   * 它不是模型能填的东西（`ToolDefinition` 里没有这个字段），所以模型不能给自己「批并发」。
   * 判定必须覆盖完整生命周期：前置 Hook、工具本体、后置 Hook、观察回调。
   * 只读工具也不自动获得许可 —— 图片预览、Hook、共享状态都要单独审计过才配打开它。
   */
  concurrencySafe?: boolean;
  run(args: Record<string, unknown>, context: ToolExecutionContext): Promise<string | ToolExecutionResult>;
}

/**
 * 工具的「说明书」部分：name / description / parameters，不含 run。
 *
 * 发请求时只序列化这些字段；run 是宿主侧的代码，模型看不见也不需要知道。
 * 名字用 `ToolDefinition`，因为 OpenAI、Anthropic、MCP 的文档里都叫 tool definition。
 *
 * 刻意用 `Pick` 而不是 `Omit<Tool, "run">`：`strictArguments`、`concurrencySafe` 是**宿主**元数据，
 * 模型既看不到也不需要知道。类型上就排除掉，才不会有人以为「发出去的说明书里带着它」。
 */
export type ToolDefinition = Pick<Tool, "name" | "description" | "parameters">;

/**
 * 一次模型请求的 token 用量，字段沿用 chat/completions 的 `usage`。
 *
 * 这是**账单**，不是估算：端点没返回 usage 时，这一轮就是未知（`undefined`），
 * 不能补 0 —— 0 的意思是「没花钱」，和「不知道花了多少」是两件事。
 */
export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** 缓存命中的输入 Token；端点未报告时保持 undefined，不伪装成 0。 */
  cached_prompt_tokens?: number;
}

/**
 * 一次 `chat()` 的完整结果：模型消息 + 这一轮的用量。
 *
 * 为什么 usage 不挂在 Message 上：Message 会被原样序列化进下一次请求，
 * 多一个字段就会被发给 API；用量是宿主侧的账，不属于协议消息。
 */
export interface ChatResponse {
  message: Message;
  /** 端点没给 usage 时是 undefined —— 未知，不是 0。 */
  usage?: TokenUsage;
}

/**
 * 一次 chat() 的可选参数。
 *
 * 这些参数只作用于**这一次**请求，不改变 `Llm` 实例的默认行为：
 *   - 流式回调：传了它，实现可以在生成过程中把正文增量交出来；不传就等完整响应。
 *   - 单次输出上限：覆盖实例的 `maxOutputTokens`，用来给辅助请求或临时调用降额。
 *   - 单次取消信号：和实例信号、实例超时合并，谁先到谁生效。
 * 回调只负责「显示」，最终消息仍以返回值里的 Message 为准 ——
 * 拼装、校验、记账都不能依赖增量回调的执行时机。
 */
export interface ChatOptions {
  /** 收到一段正文增量时回调一次。可能被调用很多次，也可能一次都不调用。 */
  onDelta?: (text: string) => void;
  /** 这一次请求的输出上限；不传就沿用 `Llm` 实例的 `maxOutputTokens`。 */
  maxOutputTokens?: number;
  /**
   * 本次请求自己的取消信号（通常是 Run 级子信号），与实例信号合并：任一先到都会中断请求。
   *
   * 为什么请求也要分层：只取消「当前这一轮」时，进行中的 HTTP 请求必须能断，
   * 否则用户按了停止，界面却还在收 token。
   */
  signal?: AbortSignal;
}

/**
 * Agent 唯一依赖的模型接口。
 *
 * 刻意做成接口而不是类，因为跨这条缝真的有两种实现：
 * 生产是 Llm（发 HTTP 请求），测试是按脚本回放的假客户端。
 * 只有一种实现时不必开这个口子 —— 那是为将来预留的空缝。
 */
export interface ChatClient {
  chat(messages: readonly Message[], tools: readonly ToolDefinition[], options?: ChatOptions): Promise<ChatResponse>;
}
