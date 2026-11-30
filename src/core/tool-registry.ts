/**
 * 文件目的：管住「模型能用哪些工具，以及怎么执行一次调用」。
 *
 * 这里最关键的一条规矩：工具出错不许让程序崩，只能变成一句「错误：原因」交回去。
 * 区别在哪：崩了，整轮就结束，用户得从头再来；交回一句话，模型下一轮读到它，
 * 就能自己换个路径、换个参数再试 —— 这才是它该有的样子。
 * 一次调用成没成，只有一个宿主侧事实：`ToolExecutionResult.isError`。它由
 * `executeWithStatus()` 产出，`execute()` 只把内容交出去，不再让调用方从文本里猜。
 *
 * 文件职责：负责工具查找、注册时体检、参数校验、执行、把失败折成文本，
 * 以及围着 `tool.run()` 触发三个 Hook 事件（`PreToolUse` / `PostToolUse` / `PostToolUseFailure`）。
 * 不负责定义具体工具（那是 `tools/workspace.ts`）、不负责跟模型对话（那是 `core/agent.ts`）、
 * 不负责 Hook 的登记与执行顺序（那是 `core/tool-hooks.ts`）。
 *
 * 内容目录：
 *   - `ToolRegistry`：注册表本体，构造时先挡掉形状不合格的工具，再挡掉重名与不支持的 Schema。
 *   - `ToolRegistry.definitions`：发给模型的说明书副本，没有执行函数，也不能改写注册后的校验规则。
 *   - `ToolRegistry.executeWithStatus()`：**唯一权威的执行入口**，按名字执行一次调用并返回宿主侧
 *     `{ content, isError }`；所有失败分支都折成 `ERROR:` 文本（包括工具返回非法的执行结果形状），
 *     结构化失败（`isError:true`）用 `Error(content)` 并以 `thrown:false` 通知 `PostToolUseFailure`，
 *     工具抛出的错误则把原始错误对象以 `thrown:true` 交给 Hook。
 *   - `ToolRegistry.execute()`：兼容旧调用方的包装层，只返回 `content`，把 `isError` 丢掉。
 *   - 内部：`assertToolShape()` 注册时先查基本形状（对象、非空名字、description、run）、
 *     `assertSupportedSchema()` 注册时体检、`assertObjectSchema()` 根对象与嵌套对象
 *     共用的一套字段体检、`validateArguments()` 按 Schema 校验参数（并对声明了
 *     `strictArguments` 的工具额外拒绝未声明字段）、`findUnknownArguments()` 列出多传的字段、
 *     `SUPPORTED_PARAMETER_TYPES` 校验器真正认识的那几种类型。
 *
 * 模块关系：依赖 `protocol/types.ts`（`Tool` / `ToolCall` / `ToolDefinition`）、
 * `protocol/errors.ts`（`describeError`、`ProcessCleanupError`）与 `core/tool-hooks.ts`（`ToolHooks`）。
 * 由 `cli.ts` 装配、`core/agent.ts` 每轮调用；`test/support/harness.mjs` 也用它搭测试夹具。
 */
import { describeError, ProcessCleanupError } from "../protocol/errors.ts";
import type { Tool, ToolCall, ToolDefinition, ToolExecutionResult } from "../protocol/types.ts";
import { ToolHooks } from "./tool-hooks.ts";

/** 校验器真正支持的类型；注册时就把超出范围的 Schema 挡掉。 */
const SUPPORTED_PARAMETER_TYPES = new Set(["string", "number", "boolean", "array", "object"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 注册是工具的外部接缝，先把基本形状错误变成可定位的装配错误。 */
function assertToolShape(value: unknown, index: number): asserts value is Tool {
  if (!isRecord(value)) {
    // 中文对照：工具列表中的第 {index} 项必须是对象。
    throw new Error(`tool at index ${index} must be an object`);
  }
  if (typeof value.name !== "string" || value.name.trim() === "") {
    // 中文对照：工具列表中的第 {index} 项必须有非空名称。
    throw new Error(`tool at index ${index} must have a non-empty name`);
  }
  if (typeof value.description !== "string") {
    // 中文对照：工具 {name} 的 description 必须是字符串。
    throw new Error(`tool "${value.name}": description must be a string`);
  }
  if (typeof value.run !== "function") {
    // 中文对照：工具 {name} 的 run 必须是函数。
    throw new Error(`tool "${value.name}": run must be a function`);
  }
}

/**
 * 注册时的 Schema 体检：只接受「这个注册表真的会校验」的形状。
 *
 * JSON 数组和对象必须逐层校验；数组缺少 items、对象 required 引用未知字段时
 * 在注册期拒绝，避免「看起来校验过，实际上没有检查」的安全假象。
 */
function assertPropertySchema(toolName: string, path: string, schema: unknown): void {
  if (!isRecord(schema) || typeof schema.type !== "string") {
    throw new Error(`tool "${toolName}": parameter "${path}" must declare a type`);
  }
  if (!SUPPORTED_PARAMETER_TYPES.has(schema.type)) {
    throw new Error(`tool "${toolName}": parameter "${path}" has unsupported type "${schema.type}"; ` +
      `supported types: ${[...SUPPORTED_PARAMETER_TYPES].join(", ")}`);
  }
  if (schema.type === "array") {
    if (!Object.hasOwn(schema, "items")) {
      throw new Error(`tool "${toolName}": parameter "${path}" must declare array items`);
    }
    assertPropertySchema(toolName, `${path}[]`, schema.items);
  }
  if (schema.type === "object") {
    assertObjectSchema(toolName, path, schema);
  }
}

/**
 * 对象 Schema 的体检：根对象（`parameters`）和嵌套对象共用这一套规则。
 *
 * 规则只有四条：`properties` 必须是对象、每个字段递归体检、`required` 必须是字符串数组、
 * `required` 里的名字必须真的声明过。两处只有「怎么称呼这个位置」不同：根对象叫
 * `parameters`、用点号接字段；嵌套对象叫 `parameter "cfg"`、用空格接字段。
 * 这些字面量是既有输出，改了会动到注册期报错文案，别顺手统一。
 *
 * `path` 为空串表示根对象；否则是嵌套位置的路径（如 `cfg`、`items[]`）。
 */
function assertObjectSchema(toolName: string, path: string, schema: Record<string, unknown>): void {
  const isRoot = path === "";
  const label = isRoot ? "parameters" : `parameter "${path}"`;
  const separator = isRoot ? "." : " ";
  const declaredSuffix = isRoot ? " in parameters.properties" : "";
  const childPath = (key: string) => (isRoot ? key : `${path}.${key}`);

  const properties = schema.properties ?? {};
  if (!isRecord(properties)) {
    throw new Error(`tool "${toolName}": ${label}${separator}properties must be an object`);
  }
  for (const [key, child] of Object.entries(properties)) {
    assertPropertySchema(toolName, childPath(key), child);
  }

  const required = schema.required;
  if (required === undefined) return;
  // 根对象把「不是数组」和「元素不是字符串」分成两句报；嵌套对象并成一句（既有行为）。
  if (!Array.isArray(required) || (!isRoot && !required.every((key) => typeof key === "string"))) {
    throw new Error(`tool "${toolName}": ${label}${separator}required must be an array of strings`);
  }
  for (const key of required) {
    if (typeof key !== "string") {
      throw new Error(`tool "${toolName}": ${label}${separator}required must contain only strings`);
    }
    if (!Object.hasOwn(properties, key)) {
      throw new Error(`tool "${toolName}": required parameter "${childPath(key)}" is not declared${declaredSuffix}`);
    }
  }
}

function assertSupportedSchema(tool: Tool): void {
  const schema: unknown = tool.parameters;
  if (!isRecord(schema)) {
    throw new Error(`tool "${tool.name}": parameters must be a JSON Schema object`);
  }
  if (schema.type !== "object") {
    throw new Error(`tool "${tool.name}": parameters.type must be "object"`);
  }
  assertObjectSchema(tool.name, "", schema);
}

/**
 * 按工具自己的 JSON Schema 校验参数（只覆盖工具定义里真正用到的子集）。
 *
 * 为什么必须做：模型会漏字段、也会给错类型。漏了 `content` 就直接执行 `write`，
 * 结果是把文件清空 —— 一次「看起来成功」的静默破坏，比报错危险得多。
 * 校验放在 execute() 里，和「失败折成文本」同一条路，任何工具都躲不过去。
 *
 * 支持基本类型和嵌套 array / object；不支持的 Schema 类型在注册时拒绝。
 * 未声明的多余字段保留现有行为，由具体工具决定是否接受。
 */
function validateValue(schema: Record<string, unknown>, value: unknown, path: string): string | undefined {
  if (schema.type === "string") return typeof value === "string" ? undefined : `argument "${path}" must be a string`;
  if (schema.type === "number") {
    return typeof value === "number" && Number.isFinite(value) ? undefined : `argument "${path}" must be a finite number`;
  }
  if (schema.type === "boolean") return typeof value === "boolean" ? undefined : `argument "${path}" must be a boolean`;
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `argument "${path}" must be an array`;
    const items = schema.items as Record<string, unknown>;
    for (let index = 0; index < value.length; index++) {
      const problem = validateValue(items, value[index], `${path}[${index}]`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (!isRecord(value)) return `argument "${path}" must be an object`;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (schema.required ?? []) as string[];
  for (const key of required) {
    if (!Object.hasOwn(value, key)) return `missing required argument "${path === "" ? key : `${path}.${key}`}"`;
  }
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) continue;
    const problem = validateValue(properties[key], child, path === "" ? key : `${path}.${key}`);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * 参数里有没有工具根本没声明过的字段。
 *
 * 只对声明了 `strictArguments` 的工具生效：静默忽略一个 `offset` 会让模型以为
 * 「它照我说的读了」，然后基于错的内容继续干活 —— 那比一条明确的报错贵得多。
 * 默认不开启，是因为有些工具（例如被包了一层、刻意吞掉 `background` 的 shell）
 * 依赖「多余字段不报错」这个行为。
 */
function findUnknownArguments(tool: Tool, args: Record<string, unknown>): string | undefined {
  const properties = (tool.parameters as Record<string, unknown>).properties;
  const declared = isRecord(properties) ? Object.keys(properties) : [];
  const unknown = Object.keys(args).filter((key) => !declared.includes(key));
  if (unknown.length === 0) return undefined;
  const names = unknown.map((key) => `"${key}"`).join(", ");
  // 把可用参数列出来，模型才知道下一步该怎么改。
  return `unknown argument${unknown.length > 1 ? "s" : ""} ${names}; ` +
    `this tool accepts: ${declared.length === 0 ? "(none)" : declared.join(", ")}`;
}

function validateArguments(tool: Tool, args: Record<string, unknown>): string | undefined {
  if (tool.strictArguments === true) {
    const unknown = findUnknownArguments(tool, args);
    if (unknown !== undefined) return unknown;
  }
  return validateValue(tool.parameters, args, "");
}

export class ToolRegistry {
  private readonly tools: readonly Tool[];

  /** 围着工具执行的那三个事件；不传就是空执行器，行为与没有 Hook 时完全一致。 */
  private readonly hooks: ToolHooks;

  /**
   * 装配时就把不合法的工具挡掉：重名会让「按名字找工具」有歧义，
   * 不支持的 Schema 类型会让参数校验静默失效。两者都不该等到模型调用时才暴露。
   */
  constructor(tools: readonly Tool[], hooks: ToolHooks = new ToolHooks()) {
    const seen = new Set<string>();
    for (let index = 0; index < tools.length; index++) {
      const tool: unknown = tools[index];
      assertToolShape(tool, index);
      if (seen.has(tool.name)) {
        throw new Error(`duplicate tool name "${tool.name}"`);
      }
      seen.add(tool.name);
      assertSupportedSchema(tool);
    }
    // 复制调用方提供的工具定义，避免注册后再修改原对象而改变参数校验规则。
    this.tools = Object.freeze(tools.map((tool) => Object.freeze({
      ...tool,
      parameters: structuredClone(tool.parameters),
    })));
    this.hooks = hooks;
  }

  /** 工具箱成员 definitions（工具说明书）：发给模型的那一半，只有说明书，没有执行函数。 */
  get definitions(): ToolDefinition[] {
    // Schema 也要复制：浅拷贝会让调用方通过说明书删掉 required 或改掉嵌套类型，绕过注册时校验。
    return this.tools.map(({ name, description, parameters }) => ({ name, description, parameters: structuredClone(parameters) }));
  }

  /**
   * 工具箱方法 execute（执行工具）：按名字执行一次工具调用，只返回文本。
   *
   * 这是**兼容包装**：它丢掉 `executeWithStatus()` 给出的宿主侧 `isError`，
   * 失败与否只剩文本可看。需要知道这次调用成没成的宿主代码，一律用 `executeWithStatus()`。
   */
  async execute(call: ToolCall): Promise<string> {
    return (await this.executeWithStatus(call)).content;
  }

  /**
   * 工具箱方法 executeWithStatus（带状态执行）：**唯一权威的执行入口**。
   *
   * 普通工具失败折成 ERROR 文本，让模型继续纠正；但进程树清理未确认时，
   * 后代进程可能还在产生副作用，必须抛 ProcessCleanupError 阻断后续工具。
   *
   * 返回值里的 `isError` 是宿主侧唯一的失败信号，不会序列化进发给模型的 Message。
   * 通知 Hook 时分两条路，不能混：
   *   - 工具正常返回 `{ isError: true }`（例如前台 shell 非零退出）：这是结构化失败，
   *     没有原始异常对象，用 `new Error(content)` 把结果原文交给 `PostToolUseFailure`，并标 `thrown:false`；
   *   - 工具抛出错误：折成 `ERROR:` 文本回灌模型，同时把**原始错误对象**交给 Hook、标 `thrown:true`，
   *     Hook 看到的不是折过的文本（`ProcessCleanupError` 在通知之后仍原样抛出）。
   *
   * 这里是唯一的执行入口，所以 Hook 也只需要挂在这里：所有工具自动经过它，
   * 不用逐个工具接线（见 `docs/adr/0020-tool-hooks-live-in-the-registry.md`）。
   */
  async executeWithStatus(call: ToolCall, signal: AbortSignal = new AbortController().signal): Promise<ToolExecutionResult> {
    const failed = (content: string): ToolExecutionResult => ({ content, isError: true });
    if (signal.aborted) return failed("ERROR: not run: task cancelled");
    const name = call.function.name;
    const tool = this.tools.find((candidate) => candidate.name === name);
    if (!tool) {
      const available = this.tools.map((candidate) => candidate.name).join(", ");
      return failed(`ERROR: unknown tool "${name}" (available: ${available})`);
    }

    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || "{}");
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return failed(`ERROR: arguments must be a JSON object, got ${JSON.stringify(parsed)}`);
      }
      args = parsed as Record<string, unknown>;
    } catch (error) {
      return failed(`ERROR: invalid JSON arguments: ${describeError(error)}`);
    }

    const problem = validateArguments(tool, args);
    if (problem !== undefined) return failed(`ERROR: invalid arguments: ${problem}`);

    const blocked = await this.hooks.runPreToolUse(call, args, signal);
    // 前置 Hook 可能异步等待；取消之后绝不能从这里启动工具。
    if (signal.aborted) return failed("ERROR: not run: task cancelled");
    if (blocked !== undefined) return failed(`ERROR: tool "${name}" blocked by hook: ${blocked}`);

    try {
      const raw = await tool.run(args, { callId: call.id, signal });
      let result: ToolExecutionResult;
      if (typeof raw === "string") result = { content: raw, isError: false };
      else if (isRecord(raw) && typeof raw.content === "string" && typeof raw.isError === "boolean" &&
          (raw.isWaiting === undefined || typeof raw.isWaiting === "boolean")) {
        result = {
          content: raw.content,
          isError: raw.isError,
          ...(raw.isWaiting === true ? { isWaiting: true } : {}),
        };
      } else {
        throw new Error("tool returned an invalid execution result");
      }
      if (result.isError) {
        await this.hooks.runPostToolUseFailure(call, args, new Error(result.content), false);
      } else {
        await this.hooks.runPostToolUse(call, args, result.content);
      }
      return result;
    } catch (error) {
      const content = `ERROR: ${describeError(error)}`;
      await this.hooks.runPostToolUseFailure(call, args, error, true);
      if (error instanceof ProcessCleanupError) throw error;
      return failed(content);
    }
  }
}
