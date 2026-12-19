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
 * 还负责两种边界：**参数**（大小与嵌套深度）和**结果**（单次结果长度，截断时附完整原文摘要）。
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
 *   - `ToolRegistry.isConcurrencySafe()`：宿主侧并发许可的唯一判定入口（工具元数据 + Hook 声明）。
 *   - 内部：`assertToolShape()` 注册时先查基本形状（对象、非空名字、description、run）、
 *     `assertSupportedSchema()` 注册时体检、`assertObjectSchema()` 根对象与嵌套对象
 *     共用的一套字段体检、`assertSupportedKeywords()` 拒绝没实现的校验关键字、
 *     `validateArguments()` 按 Schema 校验参数（并对声明了 `strictArguments` 的工具额外拒绝未声明字段）、
 *     `boundToolResult()` 给单次结果封顶并用原文摘要保住「不同结果不会长得一样」。
 *
 * 模块关系：依赖 `protocol/types.ts`（`Tool` / `ToolCall` / `ToolDefinition` / `ToolExecutionContext`）、
 * `protocol/errors.ts`（`describeError`、`ProcessCleanupError`）、`protocol/text-boundaries.ts`
 * （代理对安全的截断）与 `core/tool-hooks.ts`（`ToolHooks`）。
 * 由 `cli.ts` 装配、`core/agent.ts` 每轮通过 `core/tool-executor.ts` 调用；
 * `test/support/harness.mjs` 也用它搭测试夹具。
 */
import { createHash } from "node:crypto";
import { describeError, ProcessCleanupError } from "../protocol/errors.ts";
import { takeUtf16Prefix } from "../protocol/text-boundaries.ts";
import type { Tool, ToolCall, ToolDefinition, ToolExecutionContext, ToolExecutionResult, ToolProgress } from "../protocol/types.ts";
import { ToolHooks } from "./tool-hooks.ts";

/** 校验器真正支持的类型；注册时就把超出范围的 Schema 挡掉。 */
const SUPPORTED_PARAMETER_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object"]);

/**
 * 校验器真正实现的关键字。注册时不认识的关键字直接拒绝 ——
 * 让一个没实现的约束静静躺在 Schema 里，等于对模型和后续维护者说谎：
 * 说明书说有，代码却没查。
 */
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  // 形状与注释：注释不参与校验，但允许写，模型看得懂。
  "type", "description", "title",
  // 对象
  "properties", "required", "additionalProperties",
  // 数组
  "items", "minItems", "maxItems",
  // 通用约束
  "enum",
  // 数值
  "minimum", "maximum",
  // 字符串
  "minLength", "maxLength",
]);

/** 这些关键字只对特定类型有意义；放错位置就等于「声明了但永远不会被检查」。 */
const KEYWORD_APPLIES_TO: Readonly<Record<string, readonly string[]>> = {
  properties: ["object"],
  required: ["object"],
  additionalProperties: ["object"],
  items: ["array"],
  minItems: ["array"],
  maxItems: ["array"],
  minimum: ["number", "integer"],
  maximum: ["number", "integer"],
  minLength: ["string"],
  maxLength: ["string"],
  // enum 只按原始值比较（includes），数组/对象永远不可能命中，所以不允许声明在它们上面。
  enum: ["string", "number", "integer", "boolean"],
};

/** 单次调用的参数 JSON 文本上限。超过它的参数不解析、不校验，直接拒绝。 */
export const MAX_TOOL_ARGUMENTS_CHARS = 262_144;

/** 参数嵌套深度上限。极深结构会让递归校验和 Hook 的 structuredClone 一起爆栈。 */
export const MAX_TOOL_ARGUMENT_DEPTH = 64;

/** Schema 节点嵌套上限。注册期就挡住病态 Schema，避免校验时递归失控。 */
export const MAX_SCHEMA_DEPTH = 32;

/** 单次工具结果的长度上限（UTF-16 代码单元）。 */
export const MAX_TOOL_RESULT_CHARS = 65_536;

/** 一批工具结果累计长度上限；由 `core/tool-executor.ts` 在提交前执行。 */
export const MAX_BATCH_RESULT_CHARS = 262_144;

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
  if (value.concurrencySafe !== undefined && typeof value.concurrencySafe !== "boolean") {
    throw new Error(`tool "${value.name}": concurrencySafe must be a boolean when present`);
  }
}

/** 位置名统一从这里出：根对象叫 `parameters`，其余叫 `parameter "<path>"`。 */
function describeLabel(path: string): string {
  return path === "" ? "parameters" : `parameter "${path}"`;
}

function assertSupportedKeywords(toolName: string, path: string, schema: Record<string, unknown>): void {
  for (const key of Object.keys(schema)) {
    if (SUPPORTED_SCHEMA_KEYWORDS.has(key)) continue;
    throw new Error(`tool "${toolName}": ${describeLabel(path)} uses unsupported keyword "${key}"; ` +
      `supported keywords: ${[...SUPPORTED_SCHEMA_KEYWORDS].join(", ")}`);
  }
}

/** 关键字必须用在它真正检查的那种类型上，否则就是「写了但没查」。 */
function assertKeywordApplicability(toolName: string, path: string, schema: Record<string, unknown>): void {
  const type = schema.type;
  for (const [keyword, types] of Object.entries(KEYWORD_APPLIES_TO)) {
    if (!Object.hasOwn(schema, keyword)) continue;
    if (typeof type === "string" && types.includes(type)) continue;
    throw new Error(`tool "${toolName}": ${describeLabel(path)} declares "${keyword}" ` +
      `but its type is "${String(type)}"; this keyword only applies to ${types.join(" / ")}`);
  }
}

function assertConstraintShape(toolName: string, path: string, schema: Record<string, unknown>): void {
  const label = describeLabel(path);
  const enumValues = schema.enum;
  if (enumValues !== undefined) {
    // 只支持原始值枚举：对象/数组的枚举要深比较，本内核没有这种需求，别装作支持了。
    if (!Array.isArray(enumValues) || enumValues.length === 0) {
      throw new Error(`tool "${toolName}": ${label} enum must be a non-empty array`);
    }
    for (const value of enumValues) {
      const primitive = typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value));
      if (!primitive) {
        throw new Error(`tool "${toolName}": ${label} enum values must be strings, numbers or booleans`);
      }
    }
  }
  for (const keyword of ["minimum", "maximum"]) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`tool "${toolName}": ${label} ${keyword} must be a finite number`);
    }
  }
  for (const keyword of ["minLength", "maxLength", "minItems", "maxItems"]) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`tool "${toolName}": ${label} ${keyword} must be a non-negative integer`);
    }
  }
  const minLength = schema.minLength;
  const maxLength = schema.maxLength;
  if (typeof minLength === "number" && typeof maxLength === "number" && minLength > maxLength) {
    throw new Error(`tool "${toolName}": ${label} minLength must not exceed maxLength`);
  }
  const minItems = schema.minItems;
  const maxItems = schema.maxItems;
  if (typeof minItems === "number" && typeof maxItems === "number" && minItems > maxItems) {
    throw new Error(`tool "${toolName}": ${label} minItems must not exceed maxItems`);
  }
  const minimum = schema.minimum;
  const maximum = schema.maximum;
  if (typeof minimum === "number" && typeof maximum === "number" && minimum > maximum) {
    throw new Error(`tool "${toolName}": ${label} minimum must not exceed maximum`);
  }
  const additional = schema.additionalProperties;
  if (additional !== undefined && typeof additional !== "boolean") {
    // 本内核只实现「允不允许多余字段」这一种含义；Schema 形式传进来就不接。
    throw new Error(`tool "${toolName}": ${label} additionalProperties must be a boolean`);
  }
}

/**
 * 注册时的 Schema 体检：只接受「这个注册表真的会校验」的形状。
 *
 * JSON 数组和对象必须逐层校验；数组缺少 items、对象 required 引用未知字段时
 * 在注册期拒绝，避免「看起来校验过，实际上没有检查」的安全假象。
 * 没实现的关键字、用错类型的关键字、形状不对的约束同样在注册期拒绝。
 */
function assertPropertySchema(toolName: string, path: string, schema: unknown, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`tool "${toolName}": ${describeLabel(path)} nests deeper than ${MAX_SCHEMA_DEPTH} levels`);
  }
  if (!isRecord(schema) || typeof schema.type !== "string") {
    throw new Error(`tool "${toolName}": ${describeLabel(path)} must declare a type`);
  }
  assertSupportedKeywords(toolName, path, schema);
  if (!SUPPORTED_PARAMETER_TYPES.has(schema.type)) {
    throw new Error(`tool "${toolName}": ${describeLabel(path)} has unsupported type "${schema.type}"; ` +
      `supported types: ${[...SUPPORTED_PARAMETER_TYPES].join(", ")}`);
  }
  assertKeywordApplicability(toolName, path, schema);
  assertConstraintShape(toolName, path, schema);
  if (schema.type === "array") {
    if (!Object.hasOwn(schema, "items")) {
      throw new Error(`tool "${toolName}": parameter "${path}" must declare array items`);
    }
    assertPropertySchema(toolName, `${path}[]`, schema.items, depth + 1);
  }
  if (schema.type === "object") {
    // 同一层对象只占一层：这里若再加一，`object` 属性会按两层算深度，上限就变成「实际一半」。
    assertObjectSchema(toolName, path, schema, depth);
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
function assertObjectSchema(toolName: string, path: string, schema: Record<string, unknown>, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`tool "${toolName}": ${describeLabel(path)} nests deeper than ${MAX_SCHEMA_DEPTH} levels`);
  }
  const isRoot = path === "";
  const label = isRoot ? "parameters" : `parameter "${path}"`;
  const separator = isRoot ? "." : " ";
  const declaredSuffix = isRoot ? " in parameters.properties" : "";
  const childPath = (key: string) => (isRoot ? key : `${path}.${key}`);

  assertSupportedKeywords(toolName, path, schema);
  assertKeywordApplicability(toolName, path, schema);
  assertConstraintShape(toolName, path, schema);

  const properties = schema.properties ?? {};
  if (!isRecord(properties)) {
    throw new Error(`tool "${toolName}": ${label}${separator}properties must be an object`);
  }
  for (const [key, child] of Object.entries(properties)) {
    assertPropertySchema(toolName, childPath(key), child, depth + 1);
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
  assertObjectSchema(tool.name, "", schema, 1);
}

/** 参数嵌套深度：迭代计算，不能用递归量一个本身可能很深的输入。 */
function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop() as { value: unknown; depth: number };
    if (current.depth > limit) return true;
    if (Array.isArray(current.value)) {
      for (const item of current.value) stack.push({ value: item, depth: current.depth + 1 });
      continue;
    }
    if (current.value !== null && typeof current.value === "object") {
      for (const child of Object.values(current.value as Record<string, unknown>)) {
        stack.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

function describeAllowedValues(values: readonly unknown[]): string {
  return values.map((value) => JSON.stringify(value) ?? String(value)).join(", ");
}

/**
 * 按工具自己的 JSON Schema 校验参数（只覆盖工具定义里真正用到的子集）。
 *
 * 为什么必须做：模型会漏字段、也会给错类型。漏了 `content` 就直接执行 `write`，
 * 结果是把文件清空 —— 一次「看起来成功」的静默破坏，比报错危险得多。
 * 校验放在 execute() 里，和「失败折成文本」同一条路，任何工具都躲不过去。
 *
 * 支持基本类型、整数、枚举、数值范围、字符串与数组长度、嵌套 array / object，
 * 以及 `additionalProperties: false`；不支持的 Schema 写法在注册时拒绝。
 */
function validateValue(schema: Record<string, unknown>, value: unknown, path: string): string | undefined {
  const at = path === "" ? "" : `argument "${path}" `;
  const type = schema.type;

  if (type === "string") {
    if (typeof value !== "string") return `argument "${path}" must be a string`;
  } else if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `argument "${path}" must be a finite number`;
  } else if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return `argument "${path}" must be an integer`;
  } else if (type === "boolean") {
    if (typeof value !== "boolean") return `argument "${path}" must be a boolean`;
  } else if (type === "array") {
    if (!Array.isArray(value)) return `argument "${path}" must be an array`;
  } else if (!isRecord(value)) {
    return `argument "${path}" must be an object`;
  }

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && !enumValues.includes(value)) {
    return `${at}must be one of ${describeAllowedValues(enumValues)}, got ${JSON.stringify(value) ?? String(value)}`;
  }

  if (type === "string") {
    const text = value as string;
    const minLength = schema.minLength;
    if (typeof minLength === "number" && text.length < minLength) {
      return `${at}must be at least ${minLength} characters`;
    }
    const maxLength = schema.maxLength;
    if (typeof maxLength === "number" && text.length > maxLength) {
      return `${at}must be at most ${maxLength} characters`;
    }
    return undefined;
  }

  if (type === "number" || type === "integer") {
    const numeric = value as number;
    const minimum = schema.minimum;
    if (typeof minimum === "number" && numeric < minimum) return `${at}must be >= ${minimum}`;
    const maximum = schema.maximum;
    if (typeof maximum === "number" && numeric > maximum) return `${at}must be <= ${maximum}`;
    return undefined;
  }

  if (type === "boolean") return undefined;

  if (type === "array") {
    const items = value as unknown[];
    const minItems = schema.minItems;
    if (typeof minItems === "number" && items.length < minItems) {
      return `${at}must have at least ${minItems} items`;
    }
    const maxItems = schema.maxItems;
    if (typeof maxItems === "number" && items.length > maxItems) {
      return `${at}must have at most ${maxItems} items`;
    }
    const itemSchema = schema.items as Record<string, unknown>;
    for (let index = 0; index < items.length; index++) {
      const problem = validateValue(itemSchema, items[index], `${path}[${index}]`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (schema.required ?? []) as string[];
  for (const key of required) {
    if (!Object.hasOwn(record, key)) return `missing required argument "${path === "" ? key : `${path}.${key}`}"`;
  }
  for (const [key, child] of Object.entries(record)) {
    if (!Object.hasOwn(properties, key)) continue;
    const problem = validateValue(properties[key], child, path === "" ? key : `${path}.${key}`);
    if (problem !== undefined) return problem;
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(record)) {
      if (Object.hasOwn(properties, key)) continue;
      const where = path === "" ? key : `${path}.${key}`;
      return `unknown argument "${where}"; this schema does not allow extra properties`;
    }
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

/**
 * 给一段结果封顶。超出预算时截断，并把这些都写清楚：丢了几个字符、完整原文存到哪、
 * 以及完整原文的摘要。
 *
 * 为什么必须附摘要：结果会被拿去比对「连续批次是不是没有进展」。如果两段真正不同的
 * 大结果都被截成同一个前缀，它们就会被误判成相同结果，从而错误地触发无进展熔断。
 * 摘要让「不同的原文」在截断后仍然不同。
 *
 * 为什么还返回 `dedupeKey`：截断说明里的存档路径每次都不一样，逐字比较会把
 * 「同一份原文重复出现」也当成结果变了，无进展检测就永远认不出死循环。
 * 把完整原文的摘要作为去重键，才能既保住「不同原文可区分」，又保住「相同原文可识别」。
 *
 * 为什么必须存档：截断就是丢数据。没有存档时模型再也看不到被省掉的那部分，
 * 只能重跑一遍可能带副作用的命令。所以有存档就存，存不了就明说 —— 不静默丢。
 */
async function boundToolResult(
  content: string,
  budget: number,
  archive: ResultArchiver | undefined,
  label: string,
): Promise<{ content: string; dedupeKey?: string }> {
  if (content.length <= budget) return { content };
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const kept = takeUtf16Prefix(content, budget);
  const omitted = content.length - kept.length;
  let archiveNote: string;
  if (archive === undefined) {
    archiveNote = "not archived: no result archiver configured";
  } else {
    try {
      archiveNote = `full result saved to ${await archive(content, label)}`;
    } catch (error) {
      // 存档失败必须显式报告：模型至少要能判断「这段结果不完整，而且找不回原文」。
      archiveNote = `archive failed: ${describeError(error)}`;
    }
  }
  return {
    content: `${kept}\n\n[... tool result truncated: ${omitted} chars omitted; ${archiveNote}; ` +
      `full-result sha256:${digest}]`,
    dedupeKey: `sha256:${digest}`,
  };
}

/**
 * 把「即将被截断的完整结果」落盘，返回一条能直接交给 `read` 的绝对路径。
 *
 * 由宿主注入（CLI 用 `ContextArchive`）。没有它时截断说明里会写明「没有存档」，
 * 存档失败时写明原因 —— 两种情况都不允许静默丢数据。
 */
export type ResultArchiver = (content: string, label: string) => Promise<string>;

/** 一次调用的宿主附加信息；执行器提供，直接调用注册表的旧路径可以省略。 */
export interface ToolCallExtras {
  /** 宿主内部调用身份；省略时退回线上 callId（只够兼容旧调用方）。 */
  invocationId?: string;
  /** 进度出口；由执行器限频、裁剪并隔离异常。 */
  reportProgress?: (progress: ToolProgress) => void;
}

/** 注册表的可选装配项。 */
export interface ToolRegistryOptions {
  /** 结果被截断时保存完整原文；不传表示这个宿主没有存档能力。 */
  archiveResult?: ResultArchiver;
}

export class ToolRegistry {
  private readonly tools: readonly Tool[];

  /** 围着工具执行的那三个事件；不传就是空执行器，行为与没有 Hook 时完全一致。 */
  private readonly hooks: ToolHooks;

  /** 名字 → 工具，避免每次调用都线性扫一遍。注册后工具表不变，所以可以安全缓存。 */
  private readonly byName: ReadonlyMap<string, Tool>;

  /** 结果截断时的原文存档；没有就明说没有。 */
  private readonly archiveResult?: ResultArchiver;

  /**
   * 装配时就把不合法的工具挡掉：重名会让「按名字找工具」有歧义，
   * 不支持的 Schema 类型会让参数校验静默失效。两者都不该等到模型调用时才暴露。
   */
  constructor(tools: readonly Tool[], hooks: ToolHooks = new ToolHooks(), options: ToolRegistryOptions = {}) {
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
    this.archiveResult = options.archiveResult;
    this.byName = new Map(this.tools.map((tool) => [tool.name, tool]));
  }

  /**
   * 给一段结果封顶（含原文存档）。执行器也用它做批次累计上限：
   * 两处共用同一个实现，截断文案和存档行为才不会各写一套。
   * 截断时同时返回去重键（完整原文摘要），让无进展检测仍能认出「同一份原文」。
   */
  async boundResult(content: string, budget: number, label: string): Promise<{ content: string; dedupeKey?: string }> {
    return boundToolResult(content, budget, this.archiveResult, label);
  }

  /** 工具箱成员 definitions（工具说明书）：发给模型的那一半，只有说明书，没有执行函数。 */
  get definitions(): ToolDefinition[] {
    // Schema 也要复制：浅拷贝会让调用方通过说明书删掉 required 或改掉嵌套类型，绕过注册时校验。
    // 只挑三个字段：concurrencySafe 这类宿主元数据不进说明书，模型无法给自己「批并发」。
    return this.tools.map(({ name, description, parameters }) => ({ name, description, parameters: structuredClone(parameters) }));
  }

  /**
   * 工具箱方法 isConcurrencySafe（能否与同批其他调用并发）：宿主侧的唯一判定入口。
   *
   * 两个条件必须同时成立：
   *   1. 工具自己带 `concurrencySafe: true` 的宿主元数据（默认没有 = 独占）；
   *   2. 已登记的 Hook 声明过耐受并发（`ToolHooks.allowsConcurrentToolCalls`）。
   * 未知工具一律独占：还没找到工具就先假装它能并发，等于给一条错误路径开绿灯。
   */
  isConcurrencySafe(name: string): boolean {
    const tool = this.byName.get(name);
    if (tool === undefined) return false;
    return tool.concurrencySafe === true && this.hooks.allowsConcurrentToolCalls;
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
   *     `ProcessCleanupError` 在通知之后仍以同类型、同消息抛出（重新构造，防止 Hook 改原型后失效）。
   *
   * 这里是唯一的执行入口，所以 Hook 也只需要挂在这里：所有工具自动经过它，
   * 不用逐个工具接线（见 `docs/adr/0020-tool-hooks-live-in-the-registry.md`）。
   */
  async executeWithStatus(
    call: ToolCall,
    signal: AbortSignal = new AbortController().signal,
    extras: ToolCallExtras = {},
  ): Promise<ToolExecutionResult> {
    const failed = (content: string): ToolExecutionResult => ({ content, isError: true });
    if (signal.aborted) return failed("ERROR: not run: task cancelled");
    const name = call.function.name;
    const tool = this.byName.get(name);
    if (!tool) {
      const available = this.tools.map((candidate) => candidate.name).join(", ");
      return failed(`ERROR: unknown tool "${name}" (available: ${available})`);
    }

    const argumentsText = call.function.arguments;
    if (argumentsText.length > MAX_TOOL_ARGUMENTS_CHARS) {
      return failed(
        `ERROR: invalid arguments: ${argumentsText.length} characters exceed the ${MAX_TOOL_ARGUMENTS_CHARS} limit`,
      );
    }
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(argumentsText || "{}");
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return failed(`ERROR: arguments must be a JSON object, got ${JSON.stringify(parsed)}`);
      }
      if (exceedsDepth(parsed, MAX_TOOL_ARGUMENT_DEPTH)) {
        return failed(`ERROR: invalid arguments: nesting exceeds ${MAX_TOOL_ARGUMENT_DEPTH} levels`);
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

    const context: ToolExecutionContext = {
      callId: call.id,
      invocationId: extras.invocationId ?? call.id,
      signal,
      ...(extras.reportProgress === undefined
        ? {}
        : { reportProgress: (progress) => extras.reportProgress?.(progress) }),
    };

    try {
      const raw = await tool.run(args, context);
      let result: ToolExecutionResult;
      if (typeof raw === "string") result = { content: raw, isError: false };
      else if (isRecord(raw) && typeof raw.content === "string" && typeof raw.isError === "boolean" &&
          (raw.isWaiting === undefined || typeof raw.isWaiting === "boolean")) {
        result = {
          content: raw.content,
          isError: raw.isError,
          ...(raw.isWaiting === true ? { isWaiting: true } : {}),
          ...(!raw.isError && tool.name === "read" && isRecord(raw.readEvidence) &&
            typeof raw.readEvidence.file === "string" && raw.readEvidence.file.length <= 32768 &&
            typeof raw.readEvidence.version === "string" && raw.readEvidence.version.length <= 512 &&
            typeof raw.readEvidence.range === "string" && raw.readEvidence.range.length <= 512
            ? { readEvidence: { file: raw.readEvidence.file, version: raw.readEvidence.version,
                range: raw.readEvidence.range } } : {}),
        };
      } else {
        throw new Error("tool returned an invalid execution result");
      }
      // 先把结果的最终形状定下来（含封顶与存档），再通知 Hook：
      // Hook 看到的就是模型将看到的那一条。
      const bounded = await this.boundResult(result.content, MAX_TOOL_RESULT_CHARS, call.id);
      result = {
        ...result,
        content: bounded.content,
        ...(bounded.dedupeKey === undefined ? {} : { dedupeKey: bounded.dedupeKey }),
      };
      if (result.isError) {
        await this.hooks.runPostToolUseFailure(call, args, new Error(result.content), false, signal);
      } else {
        await this.hooks.runPostToolUse(call, args, result.content, signal);
      }
      return result;
    } catch (error) {
      // 清理未确认是**宿主侧事实**，必须在通知 Hook 之前就定下来：Hook 拿到的是原始错误
      // 对象，它可以改原型、改 message。等 Hook 跑完再 `instanceof`，等于让旁观者改写
      // 「进程是否已经停干净」的判断 —— 那会把安全故障降级成一条普通失败文本。
      const cleanupUnverified = error instanceof ProcessCleanupError;
      const cleanupMessage = cleanupUnverified
        ? ((error as ProcessCleanupError).message.trim() || "process tree cleanup unverified")
        : "";
      const bounded = await this.boundResult(`ERROR: ${describeError(error)}`, MAX_TOOL_RESULT_CHARS, call.id);
      await this.hooks.runPostToolUseFailure(call, args, error, true, signal);
      if (cleanupUnverified) {
        // 重新构造而不是把原对象抛回去：原对象的原型可能已经被 Hook 改过，
        // 下游的 `instanceof ProcessCleanupError` 会因此失效，清理未确认就被吞掉了。
        throw new ProcessCleanupError(cleanupMessage);
      }
      return {
        content: bounded.content,
        isError: true,
        ...(bounded.dedupeKey === undefined ? {} : { dedupeKey: bounded.dedupeKey }),
      };
    }
  }
}
