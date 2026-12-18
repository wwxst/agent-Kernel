/**
 * 文件目的：测工具箱 —— 它是「工具出错必须变成一句错误话」这条规矩唯一的执行点，
 * 所以每个出错分支都要在这里钉死：漏一个，程序就会被一个异常打断。
 *
 * 文件职责：测注册时的体检、参数校验、执行成功与四种失败折文本、以及那条不可折的例外。
 * 不测具体工具的实现（那是 `workspace.test.mjs`）。
 *
 * 内容目录：
 *   - `call()`：造一次工具调用；`recordingTool()`：记录收到的参数的假工具。
 *   - `definitions`：只投影说明书字段，`run` 不外泄；修改说明书不能绕过参数校验。
 *   - `execute` 正常路径：命中就执行、参数齐全才真的执行、空 `arguments` 当空对象。
 *   - `executeWithStatus` 结果形状：字符串与合法结构化结果是成功；非法形状一律折成 ERROR 并只执行一次，
 *     失败 Hook 收到 `thrown:true`；结构化失败走失败 Hook 且 `thrown` 为 false。
 *   - `execute` 失败分支：未知工具、坏 JSON、参数非对象、缺必填（只认对象自身字段）、类型不对、
 *     工具抛任何东西，一律折成非空的 `ERROR:` 文本；只有 `ProcessCleanupError` 必须继续往外抛。
 *   - 未知参数：声明 `strictArguments` 的工具拒绝并列出可用参数；未声明的仍按老规矩忽略。
 *   - 真实 shell：前台非零退出 / 超时是 `isError:true`、内容原文不变，后台启动不是失败。
 *   - 注册体检：工具基本形状、重名、`array` / `object` 参数、非法 schema、`required` 未声明、缺类型。
 *   - Schema 能力（专题二）：integer / enum / 数值范围 / 字符串长度 / 数组条数 / `additionalProperties`；
 *     不实现的关键字在注册期拒绝；参数大小与嵌套深度上限；单次结果上限与「截断后仍能区分不同原文」。
 *
 * 模块关系：依赖 `src/protocol/errors.ts`、`src/tools/workspace.ts`、`test/support/harness.mjs` 与
 * `node:test`，由 `npm test` 启动。
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { ProcessCleanupError } from "../src/protocol/errors.ts";
import {
  MAX_SCHEMA_DEPTH,
  MAX_TOOL_ARGUMENT_DEPTH,
  MAX_TOOL_ARGUMENTS_CHARS,
  MAX_TOOL_RESULT_CHARS,
  ToolRegistry,
} from "../src/core/tool-registry.ts";
import { ToolHooks } from "../src/core/tool-hooks.ts";
import { Workspace, createWorkspaceTools } from "../src/tools/workspace.ts";
import { echoTool, makeRegistry, withWorkspace } from "./support/harness.mjs";

/** 构造一次工具调用（ToolCall 的线上形状）。 */
function call(name, rawArguments = "{}", id = "call_1") {
  return { id, type: "function", function: { name, arguments: rawArguments } };
}

test("注册：工具基本形状错误在装配期明确拒绝", () => {
  assert.throws(() => new ToolRegistry([null]), /tool at index 0 must be an object/);
  assert.throws(() => new ToolRegistry([{ name: "", description: "", parameters: {}, run: async () => "ok" }]), /non-empty name/);
  assert.throws(() => new ToolRegistry([{ name: "broken", description: "", parameters: {}, run: "nope" }]), /run must be a function/);
});

/** 一个记录收到什么参数的假工具。 */
function recordingTool() {
  const seen = [];
  return {
    seen,
    tool: {
      name: "record",
      description: "Record its arguments.",
      parameters: { type: "object", properties: {} },
      run: async (args) => {
        seen.push(args);
        return `ok ${JSON.stringify(args)}`;
      },
    },
  };
}

test("definitions：只投影说明书字段，run 不外泄", () => {
  const registry = makeRegistry([echoTool()]);

  const [definition] = registry.definitions;

  assert.deepEqual(Object.keys(definition).sort(), ["description", "name", "parameters"]);
  assert.equal(definition.name, "echo");
});

test("注册：外部修改原始 Tool Schema 不改变注册后的校验规则", async () => {
  const tool = {
    name: "guarded",
    description: "Guarded tool.",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    run: async () => "ran",
  };
  const registry = makeRegistry([tool]);
  tool.parameters.required.length = 0;
  tool.parameters.properties.value.type = "number";
  assert.deepEqual(registry.definitions[0].parameters.required, ["value"]);
  assert.match(await registry.execute(call("guarded", "{}")), /missing required argument "value"/);
  assert.equal(await registry.execute(call("guarded", `{"value":"ok"}`)), "ran");
});

test("definitions：修改嵌套 Schema 不影响后续说明书与参数校验", async () => {
  const registry = makeRegistry([echoTool()]);
  const [definition] = registry.definitions;
  definition.parameters.required.length = 0;
  definition.parameters.properties.value.type = "object";

  assert.deepEqual(registry.definitions[0].parameters, {
    type: "object", properties: { value: { type: "string" } }, required: ["value"],
  });
  assert.equal(await registry.execute(call("echo", "{}")),
    'ERROR: invalid arguments: missing required argument "value"');
  assert.equal(await registry.execute(call("echo", '{"value":{}}')),
    'ERROR: invalid arguments: argument "value" must be a string');
});

test("executeWithStatus：文件正文以 ERROR: 开头仍是成功结果", async () => {
  const registry = makeRegistry([{
    name: "read", description: "Read text.", parameters: { type: "object", properties: {} },
    run: async () => "ERROR: this is literal file content",
  }]);
  const outcome = await registry.executeWithStatus(call("read"));
  assert.deepEqual(outcome, { content: "ERROR: this is literal file content", isError: false });
  assert.equal((await registry.executeWithStatus(call("missing"))).isError, true);
});

test("executeWithStatus：工具返回非法执行结果一律折成 ERROR，isError 为 true，且只执行一次", async () => {
  const invalidShapes = [
    undefined,
    null,
    42,
    { content: 123 },
    { content: "x", isError: "yes" },
    { content: "x", isError: false, isWaiting: "yes" },
  ];

  for (const shape of invalidShapes) {
    let runs = 0;
    const failureContexts = [];
    const registry = new ToolRegistry([{
      name: "odd",
      description: "Returns an invalid execution result.",
      parameters: { type: "object", properties: {} },
      run: async () => {
        runs++;
        return shape;
      },
    }], new ToolHooks({
      postToolUseFailure: [(context) => {
        failureContexts.push(context);
      }],
    }));

    const outcome = await registry.executeWithStatus(call("odd"));

    assert.deepEqual(outcome, {
      content: "ERROR: tool returned an invalid execution result",
      isError: true,
    });
    assert.equal(runs, 1, "工具只执行一次，不因结果形状非法重跑");
    assert.equal(failureContexts.length, 1, "非法结果内部抛错，必须走失败 Hook");
    assert.equal(failureContexts[0].thrown, true);
  }
});

test("executeWithStatus：字符串与合法结构化结果仍然成功，isWaiting 原样保留", async () => {
  const cases = [
    ["plain text", { content: "plain text", isError: false }],
    [{ content: "structured", isError: false }, { content: "structured", isError: false }],
    [{ content: "waiting", isError: false, isWaiting: true }, { content: "waiting", isError: false, isWaiting: true }],
  ];

  for (const [raw, expected] of cases) {
    const failures = [];
    const registry = new ToolRegistry([{
      name: "ok",
      description: "Returns a valid execution result.",
      parameters: { type: "object", properties: {} },
      run: async () => raw,
    }], new ToolHooks({
      postToolUseFailure: [() => failures.push("failure")],
    }));

    assert.deepEqual(await registry.executeWithStatus(call("ok")), expected);
    assert.deepEqual(failures, []);
  }
});

test("executeWithStatus：结构化失败走失败 Hook，thrown 为 false，错误文本就是结果原文", async () => {
  const failureContexts = [];
  const registry = new ToolRegistry([{
    name: "structured-failure",
    description: "Returns a structured failure.",
    parameters: { type: "object", properties: {} },
    run: async () => ({ content: "exit 3\nboom", isError: true }),
  }], new ToolHooks({
    postToolUseFailure: [(context) => {
      failureContexts.push(context);
    }],
  }));

  const outcome = await registry.executeWithStatus(call("structured-failure"));

  assert.deepEqual(outcome, { content: "exit 3\nboom", isError: true });
  assert.equal(failureContexts.length, 1);
  assert.equal(failureContexts[0].thrown, false);
  assert.equal(failureContexts[0].error.message, "exit 3\nboom");
});

test("executeWithStatus：前台 shell 非零退出与超时是失败，后台启动不是失败", async () => {
  await withWorkspace(async (dir) => {
    const registry = new ToolRegistry(createWorkspaceTools(new Workspace({ root: dir })));

    const ok = await registry.executeWithStatus(call("shell", JSON.stringify({ command: "echo ok" })));
    assert.equal(ok.isError, false);
    assert.ok(ok.content.startsWith("exit 0"), ok.content);

    const failed = await registry.executeWithStatus(call("shell", JSON.stringify({
      command: `node -e "console.log('boom'); process.exitCode = 3"`,
    })));
    assert.equal(failed.isError, true);
    assert.ok(failed.content.startsWith("exit 3"), failed.content);
    assert.equal(failed.content.split("\n")[1], "boom");

    const timedOut = await registry.executeWithStatus(call("shell", JSON.stringify({
      command: `node -e "setTimeout(()=>{}, 5000)"`,
      timeout: 1000,
    })));
    assert.equal(timedOut.isError, true);
    assert.ok(timedOut.content.split("\n")[0].startsWith("timeout after"), timedOut.content);

    const started = await registry.executeWithStatus(call("shell", JSON.stringify({
      command: `node -e "setInterval(()=>{}, 1000)"`,
      background: true,
    })));
    assert.equal(started.isError, false);
    const jobId = /started (job-\d+)/.exec(started.content)?.[1];
    assert.ok(jobId, started.content);
    const killed = await registry.executeWithStatus(call("shell-kill", JSON.stringify({ job_id: jobId })));
    assert.equal(killed.isError, false, killed.content);
  });
});

test("execute：命中工具就执行它", async () => {
  const registry = makeRegistry([echoTool()]);

  assert.equal(await registry.execute(call("echo", JSON.stringify({ value: "hi" }))), "echo hi");
});

test("execute：未知工具返回 ERROR，并列出可用工具", async () => {
  const registry = makeRegistry([echoTool()]);

  const result = await registry.execute(call("rm_rf", "{}"));

  assert.match(result, /^ERROR: unknown tool "rm_rf"/);
  assert.match(result, /available: echo/);
});

test("execute：坏 JSON 返回 ERROR，而不是抛异常", async () => {
  const registry = makeRegistry([echoTool()]);

  const result = await registry.execute(call("echo", "{not valid json"));

  assert.match(result, /^ERROR: invalid JSON arguments/);
});

test("execute：参数不是 JSON 对象时返回 ERROR", async () => {
  const registry = makeRegistry([echoTool()]);

  assert.match(await registry.execute(call("echo", "[]")), /arguments must be a JSON object/);
  assert.match(await registry.execute(call("echo", "42")), /arguments must be a JSON object/);
  assert.match(await registry.execute(call("echo", "null")), /arguments must be a JSON object/);
});

test("execute：空 arguments 当作空对象", async () => {
  const { tool, seen } = recordingTool();
  const registry = makeRegistry([tool]);

  assert.equal(await registry.execute(call("record", "")), "ok {}");
  assert.deepEqual(seen, [{}]);
});

test("进程树清理未确认不可折成可恢复 ERROR：传播不可恢复异常", async () => {
  const registry = makeRegistry([{
    name: "shell", description: "test",
    parameters: { type: "object", properties: {} },
    run: async () => { throw new ProcessCleanupError("cleanup unverified"); },
  }]);
  await assert.rejects(() => registry.execute(call("shell")), ProcessCleanupError);
});

test("execute：工具抛 Error 折成 ERROR 文本", async () => {
  const registry = makeRegistry([
    {
      name: "boom",
      description: "fails",
      parameters: { type: "object", properties: {} },
      run: async () => {
        throw new Error("disk on fire");
      },
    },
  ]);

  assert.equal(await registry.execute(call("boom")), "ERROR: disk on fire");
});

test("execute：工具抛非 Error 也能折成文本", async () => {
  const registry = makeRegistry([
    {
      name: "weird",
      description: "throws a string",
      parameters: { type: "object", properties: {} },
      run: async () => {
        throw 42;
      },
    },
  ]);

  assert.equal(await registry.execute(call("weird")), "ERROR: 42");
});

test("execute：缺少必填参数直接报错，不会带着空值去执行工具", async () => {
  const received = [];
  const registry = makeRegistry([
    {
      name: "write",
      description: "write a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
      run: async (args) => {
        received.push(args);
        return "ok";
      },
    },
  ]);

  const result = await registry.execute(call("write", JSON.stringify({ path: "a.txt" })));

  assert.match(result, /^ERROR: invalid arguments: missing required argument "content"/);
  assert.deepEqual(received, [], "工具不该被调用 —— 少了 content 就等于清空文件");
});

test("execute：参数类型不对也直接报错", async () => {
  const registry = makeRegistry([
    {
      name: "read",
      description: "read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      run: async () => "ok",
    },
  ]);

  const result = await registry.execute(call("read", JSON.stringify({ path: 42 })));

  assert.match(result, /^ERROR: invalid arguments: argument "path" must be a string/);
});

test("execute：参数齐全才真的执行", async () => {
  const received = [];
  const registry = makeRegistry([
    {
      name: "write",
      description: "write a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
      run: async (args) => {
        received.push(args);
        return "ok";
      },
    },
  ]);

  const result = await registry.execute(call("write", JSON.stringify({ path: "a.txt", content: "" })));

  assert.equal(result, "ok");
  assert.deepEqual(received, [{ path: "a.txt", content: "" }], "空串是合法内容，缺字段不是");
});

test("execute：required 只接受对象自身字段，不接受原型链继承", async () => {
  for (const key of ["constructor", "toString"]) {
    const rootSeen = [];
    const rootRegistry = makeRegistry([{
      name: "root", description: "root required field",
      parameters: { type: "object", properties: { [key]: { type: "string" } }, required: [key] },
      run: async (args) => { rootSeen.push(args); return "ok"; },
    }]);

    assert.equal(
      await rootRegistry.execute(call("root", "{}")),
      "ERROR: invalid arguments: missing required argument \"" + key + "\"",
    );
    assert.deepEqual(rootSeen, [], "缺少自有字段时不能执行根对象工具");
    assert.equal(await rootRegistry.execute(call("root", JSON.stringify({ [key]: "present" }))), "ok");
    assert.equal(rootSeen.length, 1);

    const nestedSeen = [];
    const nestedRegistry = makeRegistry([{
      name: "nested", description: "nested required field",
      parameters: {
        type: "object",
        properties: {
          cfg: {
            type: "object",
            properties: { [key]: { type: "string" } },
            required: [key],
          },
        },
        required: ["cfg"],
      },
      run: async (args) => { nestedSeen.push(args); return "ok"; },
    }]);

    assert.equal(
      await nestedRegistry.execute(call("nested", "{\"cfg\":{}}")),
      "ERROR: invalid arguments: missing required argument \"cfg." + key + "\"",
    );
    assert.deepEqual(nestedSeen, [], "缺少嵌套自有字段时不能执行工具");
    assert.equal(
      await nestedRegistry.execute(call("nested", JSON.stringify({ cfg: { [key]: "present" } }))),
      "ok",
    );
    assert.equal(nestedSeen.length, 1);
  }
});

test("execute：空错误消息也不能变成空的 ERROR", async () => {
  const registry = makeRegistry([
    {
      name: "boom",
      description: "throws an Error with no message",
      parameters: { type: "object", properties: {} },
      run: async () => {
        throw new Error("");
      },
    },
  ]);

  assert.equal(await registry.execute(call("boom")), "ERROR: Error");
});

test("execute：抛空字符串也有兜底文案", async () => {
  const registry = makeRegistry([
    {
      name: "boom",
      description: "throws a blank string",
      parameters: { type: "object", properties: {} },
      run: async () => {
        throw "   ";
      },
    },
  ]);

  assert.equal(await registry.execute(call("boom")), "ERROR: Unknown error (empty string thrown)");
});

test("execute：抛 undefined 也有兜底文案", async () => {
  const registry = makeRegistry([
    {
      name: "boom",
      description: "throws undefined",
      parameters: { type: "object", properties: {} },
      run: async () => {
        throw undefined;
      },
    },
  ]);

  assert.equal(await registry.execute(call("boom")), "ERROR: Unknown error (undefined)");
});

/** 一个只有 Schema、没有行为的工具：注册期校验用。 */
function schemaTool(parameters) {
  return { name: "t", description: "test", parameters, run: async () => "ok" };
}

test("注册：重名工具直接拒绝", () => {
  assert.throws(() => makeRegistry([echoTool(), echoTool()]), /duplicate tool name "echo"/);
});

test("注册：array 缺 items 或对象必填字段未声明时拒绝", () => {
  assert.throws(() => makeRegistry([schemaTool({
    type: "object", properties: { tags: { type: "array" } },
  })]), /parameter "tags" must declare array items/);
  assert.throws(() => makeRegistry([schemaTool({
    type: "object", properties: { cfg: { type: "object", properties: {}, required: ["missing"] } },
  })]), /required parameter "cfg.missing" is not declared/);
  assert.throws(() => makeRegistry([schemaTool({
    type: "object", properties: { tags: { type: "array", items: { type: "null" } } },
  })]), /parameter "tags\[\]" has unsupported type "null"/);
});

test("execute：嵌套 array/object 必填及字段类型校验", async () => {
  const seen = [];
  const registry = makeRegistry([{
    name: "batch", description: "nested schema test",
    parameters: { type: "object", properties: { items: { type: "array", items: {
      type: "object", properties: { label: { type: "string" }, status: { type: "string" } },
      required: ["label", "status"],
    } } }, required: ["items"] },
    run: async (args) => { seen.push(args); return "ok"; },
  }]);
  assert.match(await registry.execute(call("batch", '{"items":{}}')), /argument "items" must be an array/);
  assert.match(await registry.execute(call("batch", '{"items":[null]}')), /argument "items\[0\]" must be an object/);
  assert.match(await registry.execute(call("batch", '{"items":[{"label":"a"}]}')),
    /missing required argument "items\[0\].status"/);
  assert.match(await registry.execute(call("batch", '{"items":[{"label":1,"status":"done"}]}')),
    /argument "items\[0\].label" must be a string/);
  assert.equal(seen.length, 0);
  assert.equal(await registry.execute(call("batch", '{"items":[{"label":"a","status":"done"}]}')), "ok");
  assert.equal(seen.length, 1);
});

test("注册：parameters 必须是 object schema", () => {
  assert.throws(
    () => makeRegistry([schemaTool({ type: "array", properties: {} })]),
    /parameters\.type must be "object"/,
  );
  assert.throws(
    () => makeRegistry([schemaTool({ properties: {} })]),
    /parameters\.type must be "object"/,
  );
});

test("注册：required 必须声明在 properties 里，且是字符串数组", () => {
  assert.throws(
    () => makeRegistry([schemaTool({ type: "object", properties: { a: { type: "string" } }, required: ["b"] })]),
    /required parameter "b" is not declared/,
  );
  assert.throws(
    () => makeRegistry([schemaTool({ type: "object", properties: {}, required: "a" })]),
    /parameters\.required must be an array of strings/,
  );
});

test("注册：对象 Schema 的 properties / required 形状不对时，报错带位置名", () => {
  // 根对象与嵌套对象共用一套字段体检，但文案的称呼不同：根叫 parameters，嵌套叫 parameter "cfg"。
  assert.throws(
    () => makeRegistry([schemaTool({ type: "object", properties: "nope" })]),
    /parameters\.properties must be an object/,
  );
  assert.throws(
    () => makeRegistry([schemaTool({
      type: "object", properties: { a: { type: "string" } }, required: ["a", 1],
    })]),
    /parameters\.required must contain only strings/,
  );
  assert.throws(
    () => makeRegistry([schemaTool({ type: "object", properties: { cfg: { type: "object", properties: "nope" } } })]),
    /parameter "cfg" properties must be an object/,
  );
  assert.throws(
    () => makeRegistry([schemaTool({
      type: "object", properties: { cfg: { type: "object", properties: {}, required: "a" } },
    })]),
    /parameter "cfg" required must be an array of strings/,
  );
});

test("注册：每个参数都必须声明受支持的类型", () => {
  assert.throws(
    () => makeRegistry([schemaTool({ type: "object", properties: { a: {} } })]),
    /parameter "a" must declare a type/,
  );
});

test("execute：number 参数拒绝 Infinity，boolean 参数拒绝字符串", async () => {
  const registry = makeRegistry([
    {
      name: "num",
      description: "number",
      parameters: {
        type: "object",
        properties: { n: { type: "number" }, flag: { type: "boolean" } },
        required: ["n"],
      },
      run: async (args) => `got ${String(args.n)} ${String(args.flag)}`,
    },
  ]);

  assert.match(
    await registry.execute(call("num", '{"n": 1e999}')),
    /invalid arguments: argument "n" must be a finite number/,
  );
  assert.match(
    await registry.execute(call("num", '{"n": 1, "flag": "true"}')),
    /argument "flag" must be a boolean/,
  );
  assert.equal(await registry.execute(call("num", '{"n": 1, "flag": true}')), "got 1 true");
});

// ── 未知参数：默认宽松，需要时逐个工具收紧 ────────────────────────────────────
// 为什么要有这组：`read` 曾经收到 `offset` 却当没看见，模型以为在翻页、实际每次拿回
// 同一段开头，反复重试直到预算耗尽。静默忽略比一条明确的报错危险得多；
// 但全局收紧会打断「刻意吞掉某个参数」的工具（例如 Worker 的 shell 包装层）。

test("参数：声明 strictArguments 的工具拒绝未声明的参数，并列出可用参数", async () => {
  const registry = makeRegistry([{ ...echoTool(), strictArguments: true }]);

  const result = await registry.execute(call("echo", JSON.stringify({ value: "x", start: 2 })));
  assert.equal(result, 'ERROR: invalid arguments: unknown argument "start"; this tool accepts: value');
});

test("参数：未声明 strictArguments 的工具保持「多余字段忽略」的既有行为", async () => {
  const registry = makeRegistry([echoTool()]);

  assert.equal(await registry.execute(call("echo", JSON.stringify({ value: "x", start: 2 }))), "echo x");
});

// ── 专题二：Schema 能力与边界 ────────────────────────────────────────────────
// 这一组守的是「说明书里写了什么，代码就真的检查什么」。核心失败方式是
// 「注册时收下了一个没实现的关键字」：模型按说明书传参，内核其实没看，安全假象比报错更贵。

/** 有 Schema、会把收到的参数回显成 JSON 的工具：用来验证合法值真的能过。 */
function argsTool(parameters) {
  return { name: "t", description: "test", parameters, run: async (args) => JSON.stringify(args) };
}

/** 注册期断言：只认「错误消息里含这段文字」，避免为异常文案再写一份正则。 */
function throwsWith(fn, fragment) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
    assert.ok(error.message.includes(fragment),
      `expected message to include ${JSON.stringify(fragment)}, got: ${error.message}`);
    return true;
  });
}

test("专题二 Schema：不实现的关键字在注册期拒绝，而不是收下装作支持", () => {
  for (const keyword of ["format", "pattern", "oneOf", "anyOf", "allOf", "not", "$ref", "default",
    "minProperties", "maxProperties", "uniqueItems", "contains", "const"]) {
    throwsWith(
      () => makeRegistry([schemaTool({ type: "object", properties: { a: { type: "string", [keyword]: "x" } } })]),
      `uses unsupported keyword "${keyword}"`,
    );
  }
});

test("专题二 Schema：关键字用错类型时拒绝，避免「写了但永远不会被检查」", () => {
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { n: { type: "number", minLength: 1 } } })]),
    'declares "minLength" but its type is "number"',
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { s: { type: "string", minItems: 1 } } })]),
    'declares "minItems" but its type is "string"',
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { s: { type: "string", properties: {} } } })]),
    'declares "properties" but its type is "string"',
  );
  // enum 只按原始值比较：声明在数组/对象上永远不可能命中，属于「写了但查不出」。
  throwsWith(
    () => makeRegistry([schemaTool({
      type: "object", properties: { list: { type: "array", items: { type: "integer" }, enum: [1, 2] } },
    })]),
    'declares "enum" but its type is "array"',
  );
});

test("专题二 Schema：约束自身的形状不对时在注册期拒绝", () => {
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { s: { type: "string", enum: [] } } })]),
    "enum must be a non-empty array",
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { s: { type: "string", enum: [{ a: 1 }] } } })]),
    "enum values must be strings, numbers or booleans",
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { s: { type: "string", minLength: -1 } } })]),
    "minLength must be a non-negative integer",
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { s: { type: "string", minLength: 5, maxLength: 2 } } })]),
    "minLength must not exceed maxLength",
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { n: { type: "number", minimum: "1" } } })]),
    "minimum must be a finite number",
  );
  throwsWith(
    () => makeRegistry([schemaTool({ type: "object", properties: { o: { type: "object", additionalProperties: {} } } })]),
    "additionalProperties must be a boolean",
  );
});

test("注册：Schema 嵌套深度超过上限时装配期拒绝", () => {
  const build = (levels) => {
    let schema = { type: "object", properties: { leaf: { type: "string" } } };
    for (let level = 0; level < levels; level++) {
      schema = { type: "object", properties: { child: schema } };
    }
    return schema;
  };
  // 根对象算第 1 层，叶子对象的字段再占一层；明显在上限内的必须能注册。
  assert.ok(makeRegistry([schemaTool(build(MAX_SCHEMA_DEPTH - 3))]));
  throwsWith(
    () => makeRegistry([schemaTool(build(MAX_SCHEMA_DEPTH + 5))]),
    `nests deeper than ${MAX_SCHEMA_DEPTH} levels`,
  );
});

test("参数：integer 只接受整数，浮点与字符串都拒绝", async () => {
  const registry = makeRegistry([argsTool({
    type: "object", properties: { n: { type: "integer" } }, required: ["n"],
  })]);
  assert.equal(await registry.execute(call("t", '{"n":3}')), '{"n":3}');
  assert.match(await registry.execute(call("t", '{"n":3.5}')), /argument "n" must be an integer/);
  assert.match(await registry.execute(call("t", '{"n":"3"}')), /argument "n" must be an integer/);
});

test("参数：enum 命中通过，未命中时把允许值列给模型", async () => {
  const registry = makeRegistry([argsTool({
    type: "object", properties: { mode: { type: "string", enum: ["explore", "execute"] } }, required: ["mode"],
  })]);
  assert.equal(await registry.execute(call("t", '{"mode":"explore"}')), '{"mode":"explore"}');
  assert.match(await registry.execute(call("t", '{"mode":"write"}')),
    /argument "mode" must be one of "explore", "execute", got "write"/);
});

test("参数：数值范围、字符串长度、数组条数都按声明检查", async () => {
  const registry = makeRegistry([argsTool({
    type: "object",
    properties: {
      n: { type: "number", minimum: 1, maximum: 10 },
      s: { type: "string", minLength: 2, maxLength: 4 },
      items: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 2 },
    },
  })]);
  assert.equal(await registry.execute(call("t", '{"n":5,"s":"abc","items":[1,2]}')),
    '{"n":5,"s":"abc","items":[1,2]}');
  assert.match(await registry.execute(call("t", '{"n":0}')), /argument "n" must be >= 1/);
  assert.match(await registry.execute(call("t", '{"n":11}')), /argument "n" must be <= 10/);
  assert.match(await registry.execute(call("t", '{"s":"a"}')), /argument "s" must be at least 2 characters/);
  assert.match(await registry.execute(call("t", '{"s":"abcde"}')), /argument "s" must be at most 4 characters/);
  assert.match(await registry.execute(call("t", '{"items":[]}')), /argument "items" must have at least 1 items/);
  assert.match(await registry.execute(call("t", '{"items":[1,2,3]}')), /argument "items" must have at most 2 items/);
  assert.match(await registry.execute(call("t", '{"items":[1,"x"]}')), /argument "items\[1\]" must be an integer/);
});

test("参数：additionalProperties:false 拒绝未声明字段，缺省或 true 仍然接受", async () => {
  const strict = makeRegistry([argsTool({
    type: "object", properties: { path: { type: "string" } }, additionalProperties: false,
  })]);
  assert.equal(await strict.execute(call("t", '{"path":"a"}')), '{"path":"a"}');
  assert.match(await strict.execute(call("t", '{"path":"a","extra":1}')),
    /unknown argument "extra"; this schema does not allow extra properties/);

  const loose = makeRegistry([argsTool({ type: "object", properties: { path: { type: "string" } } })]);
  assert.equal(await loose.execute(call("t", '{"path":"a","extra":1}')), '{"path":"a","extra":1}');
});

test("参数：超过大小上限的 JSON 文本不解析、不执行，直接拒绝", async () => {
  let ran = 0;
  const registry = makeRegistry([{
    name: "t", description: "test", parameters: { type: "object", properties: {} },
    run: async () => { ran++; return "ok"; },
  }]);
  const oversized = '{"a":"' + "x".repeat(MAX_TOOL_ARGUMENTS_CHARS) + '"}';
  assert.match(await registry.execute(call("t", oversized)),
    new RegExp(`exceed the ${MAX_TOOL_ARGUMENTS_CHARS} limit`));
  assert.equal(ran, 0, "超大参数不该被执行");
});

test("参数：嵌套深度到上限可以执行，超过上限明确拒绝", async () => {
  const registry = makeRegistry([{
    name: "t", description: "test", parameters: { type: "object", properties: {} },
    run: async () => "ok",
  }]);
  // 根对象算第 1 层：levels 条边 → 深度 levels + 1。
  const nested = (levels) => '{"a":'.repeat(levels) + "null" + "}".repeat(levels);
  assert.equal(await registry.execute(call("t", nested(MAX_TOOL_ARGUMENT_DEPTH - 1))), "ok");
  assert.match(await registry.execute(call("t", nested(MAX_TOOL_ARGUMENT_DEPTH))),
    new RegExp(`nesting exceeds ${MAX_TOOL_ARGUMENT_DEPTH} levels`));
});

test("结果：超过单次上限时截断，并附上完整原文摘要（不同原文不会变成同一段）", async () => {
  const huge = (fill) => "z".repeat(MAX_TOOL_RESULT_CHARS + 500) + fill;
  const registry = makeRegistry([{
    name: "t", description: "test", parameters: { type: "object", properties: {} },
    run: async (args) => huge(String(args.fill)),
  }]);

  const first = (await registry.executeWithStatus(call("t", '{"fill":"A"}'))).content;
  const second = (await registry.executeWithStatus(call("t", '{"fill":"B"}'))).content;

  assert.ok(first.length < MAX_TOOL_RESULT_CHARS + 400, "结果必须有界");
  // 没有存档能力时必须明说，不能让「原文去哪了」变成无解。
  assert.match(first, /tool result truncated: \d+ chars omitted; not archived: no result archiver configured; full-result sha256:[0-9a-f]{16}/);
  const digestOf = (text) => /full-result sha256:([0-9a-f]{16})/.exec(text)?.[1];
  assert.notEqual(digestOf(first), digestOf(second), "不同原文的摘要必须不同");
});

test("结果：有存档时，截断说明给出可直接读取的绝对路径，原文完整落盘", async () => {
  await withWorkspace(async (root) => {
    const saved = [];
    const registry = new ToolRegistry([{
      name: "t", description: "test", parameters: { type: "object", properties: {} },
      run: async (args) => "q".repeat(MAX_TOOL_RESULT_CHARS + 200) + String(args.fill),
    }], undefined, {
      // 存档器是宿主注入的：这里用真实文件，验证说明里的路径真能读回完整原文。
      archiveResult: async (content, label) => {
        const file = path.join(root, `${label}.txt`);
        await writeFile(file, content, "utf8");
        saved.push(file);
        return file;
      },
    });

    const result = (await registry.executeWithStatus(call("t", '{"fill":"tail"}'))).content;
    assert.match(result, /full result saved to /);
    assert.equal(saved.length, 1);
    assert.equal(await readFile(saved[0], "utf8"),
      "q".repeat(MAX_TOOL_RESULT_CHARS + 200) + "tail",
      "存档必须是完整原文，不是截断后的预览");
  });
});

test("结果：存档失败时显式报告，不把失败伪装成已保存", async () => {
  const registry = new ToolRegistry([{
    name: "t", description: "test", parameters: { type: "object", properties: {} },
    run: async () => "w".repeat(MAX_TOOL_RESULT_CHARS + 10),
  }], undefined, {
    archiveResult: async () => {
      throw new Error("disk full");
    },
  });

  const result = (await registry.executeWithStatus(call("t"))).content;
  assert.match(result, /archive failed: disk full/);
  assert.match(result, /full-result sha256:[0-9a-f]{16}/, "存档失败也要保留可区分性");
});
