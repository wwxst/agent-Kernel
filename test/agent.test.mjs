/**
 * 文件目的：测核心循环 —— 用假的模型客户端驱动一整轮，看它有没有按顺序做事。
 *
 * 只看外面能看到的结果：消息顺序、一问一答能不能对上、预算到上限会停、
 * 出错的话有没有把原因说回去。循环内部怎么写的，这里不管。
 *
 * 文件职责：`Agent.run` 这一处缝的全部行为。
 * 不测工具实现（`workspace.test.mjs`）、不测工具箱折文本（`tool-registry.test.mjs`）。
 *
 * 内容目录：
 *   - 基本流程：工具结果在下一轮前入栈并配对 `tool_call_id`；多个调用串行；没有调用就收尾；
 *     工具失败折成 `ERROR` 后模型继续；空回复必须报错。
 *   - 观察回调：四种回调的顺序与次数、回调抛错或返回 rejected Promise 时异常隔离、
 *     `onToolCall` 能拿到已确认的正文、回调不能篡改执行参数。
 *   - 配置与三个预算：无效上限在构造期拒绝；步数上限（最后一批工具不执行）、工具调用预算（整批不执行、跨批累计）、
 *     token 预算（软预算，顶穿时最终答复仍成功但状态可见）。
 *   - 取消：开始前已 abort、中途 abort 后剩余调用留 `not run`、取消后仍返回的答案不提交。
 *   - 会话：第二个 Run 继承 transcript、长历史压缩、当前工具批次在模型读取前不被压缩、返回值不能篡改历史、预算按 Run 重算、并发被拒、失败后可继续。
 *   - 记账：usage 累加、缺失记 unknown 不补 0、成功但缺 usage 时按体积估算并计入预算、请求失败也记账。
 *   - 系统提示词：默认一条、可替换、函数每次请求前求值、关键约定文案不变。
 *   - 重试：429 计入真实请求与未知成本且 Step 不重复；401 不重试、取消时退避立即停。
 *
 * 模块关系：依赖 `src/core/agent.ts`、`src/core/tool-registry.ts`、`src/protocol/errors.ts`，
 * 以及 `test/support/harness.mjs` 的脚本化假客户端。由 `npm test` 启动。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, DEFAULT_SYSTEM_PROMPT } from "../src/core/agent.ts";
import { ChatResponseError, ModelHttpError, ProcessCleanupError } from "../src/protocol/errors.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { callTool, createScriptedChat, echoTool, finalReply, makeRegistry } from "./support/harness.mjs";

/** 只要角色序列，消息内容在别的断言里单独看。 */
function roles(messages) {
  return messages.map((message) => message.role);
}

test("Agent 配置：拒绝无效的循环与预算上限", () => {
  const options = { llm: {}, tools: makeRegistry([]) };
  assert.throws(() => new Agent({ ...options, maxSteps: 0 }), /invalid maxSteps/);
  assert.throws(() => new Agent({ ...options, maxToolCalls: -1 }), /invalid maxToolCalls/);
  assert.throws(() => new Agent({ ...options, maxTotalTokens: Number.NaN }), /invalid maxTotalTokens/);
  assert.throws(() => new Agent({ ...options, maxModelRetries: 1.5 }), /invalid maxModelRetries/);
  assert.throws(() => new Agent({ ...options, outputTokenReserve: -1 }), /invalid outputTokenReserve/);
});

test("Agent 配置：字符预算低于下限或不是整数时明确拒绝，不静默换成默认值", () => {
  const options = { llm: {}, tools: makeRegistry([]) };
  // 这三种输入以前都会被静默替换成默认的 120000 字符：配置写了，但等于没写。
  assert.throws(
    () => new Agent({ ...options, maxTranscriptChars: 500 }),
    /invalid maxTranscriptChars: 500 \(expected an integer >= 1024\)/,
  );
  assert.throws(() => new Agent({ ...options, maxTranscriptChars: 2_048.5 }), /invalid maxTranscriptChars/);
  assert.throws(() => new Agent({ ...options, maxTranscriptChars: Number.NaN }), /invalid maxTranscriptChars/);
  // 下限本身和「不传」都必须继续可用。
  assert.doesNotThrow(() => new Agent({ ...options, maxTranscriptChars: 1_024 }));
  assert.doesNotThrow(() => new Agent(options));
});

test("Agent 配置：非法 contextWindowTokens 在构造期拒绝，不留到第一次请求", () => {
  const options = { llm: {}, tools: makeRegistry([]), outputTokenReserve: 100 };
  // 三种坏值都必须当场拒绝：0 与非整数无法当窗口用；等于输出预留时输入空间为 0。
  assert.throws(
    () => new Agent({ ...options, contextWindowTokens: 0 }),
    /contextWindowTokens \(0\) must be an integer larger than outputTokenReserve \(100\)/,
  );
  assert.throws(() => new Agent({ ...options, contextWindowTokens: 100.5 }), /must be an integer larger than/);
  assert.throws(() => new Agent({ ...options, contextWindowTokens: 100 }), /must be an integer larger than/);
  // 不传窗口是合法路径（退回字符预算）；比预留多一个也算够用。
  assert.doesNotThrow(() => new Agent(options));
  assert.doesNotThrow(() => new Agent({ ...options, contextWindowTokens: 101 }));
});

test("会话：修改 run 返回值不能改写下一轮的 Transcript", async () => {
  const chat = createScriptedChat([finalReply("original"), finalReply("next")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]) });
  const reply = await agent.run("first");
  reply.role = "tool";
  reply.content = "tampered";
  reply.tool_call_id = "orphan";
  reply.tool_calls.push({ id: "injected" });
  await agent.run("second");
  assert.deepEqual(chat.requests[1].messages[2], {
    role: "assistant", content: "original", tool_calls: [],
  });
});

test("一轮工具调用：结果在下一轮请求前入栈，且带对了 tool_call_id", async () => {
  const chat = createScriptedChat([
    callTool("c1", "echo", { value: "a" }),
    finalReply("done"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]) });

  const reply = await agent.run("do it");

  assert.equal(reply.content, "done");
  assert.equal(chat.requests.length, 2);

  // 第一次请求：system 在最前，然后是任务
  assert.deepEqual(roles(chat.requests[0].messages), ["system", "user"]);

  // 第二次请求：模型能看到刚才那次调用的结果
  const second = chat.requests[1].messages;
  assert.deepEqual(roles(second), ["system", "user", "assistant", "tool"]);
  assert.equal(second[3].tool_call_id, "c1");
  assert.equal(second[3].content, "echo a");

  // 循环结束后，记录里应该停在模型那句最终回复上
  assert.deepEqual(roles(agent.transcript), ["system", "user", "assistant", "tool", "assistant"]);
});

test("一轮多个工具调用：按模型给出的顺序串行执行", async () => {
  const chat = createScriptedChat([
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "echo", arguments: JSON.stringify({ value: "first" }) } },
        { id: "c2", type: "function", function: { name: "echo", arguments: JSON.stringify({ value: "second" }) } },
      ],
    },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]) });

  await agent.run("do it");

  const tools = chat.requests[1].messages.filter((message) => message.role === "tool");
  assert.deepEqual(tools.map((message) => message.tool_call_id), ["c1", "c2"]);
  assert.deepEqual(tools.map((message) => message.content), ["echo first", "echo second"]);
});

test("工具失败不会打断循环：ERROR 文本进历史，模型继续收尾", async () => {
  const broken = {
    name: "boom",
    description: "Always fails.",
    parameters: { type: "object", properties: {} },
    run: async () => {
      throw new Error("kaboom");
    },
  };
  const chat = createScriptedChat([callTool("c1", "boom", {}), finalReply("recovered")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([broken]) });

  const reply = await agent.run("do it");

  assert.equal(reply.content, "recovered");
  const toolMessage = chat.requests[1].messages.find((message) => message.role === "tool");
  assert.equal(toolMessage.content, "ERROR: kaboom");
});

test("步数上限：模型一直要调工具时抛错，最后一批工具不执行", async () => {
  const chat = createScriptedChat([callTool("loop", "echo", { value: "x" })]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxSteps: 2 });

  await assert.rejects(
    () => agent.run("never finishes"),
    /step limit 2 reached after executing 1 tool call\(s\); the final model response asked for 1 more/,
  );
  assert.equal(chat.requests.length, 2);
  // 失败也要留下全过程，方便事后调试；最后一条 tool 消息写明「没跑」。
  assert.deepEqual(roles(agent.transcript), ["system", "user", "assistant", "tool", "assistant", "tool"]);
  assert.equal(agent.transcript.at(-1).content, "ERROR: not run: no model request left to verify the result");
});

test("最后一步按空工具表计算窗口，超大工具说明不妨碍收尾", async () => {
  const chat = createScriptedChat([finalReply("done")]);
  const agent = new Agent({
    llm: chat, tools: makeRegistry([{ ...echoTool(), description: "x".repeat(60_000) }]),
    maxSteps: 1, contextWindowTokens: 4_000, outputTokenReserve: 500,
  });
  assert.equal((await agent.run("finish")).content, "done");
  assert.deepEqual(chat.requests[0].tools, []);
});

test("工具额度用尽后模型读结果收尾，下一次 Run 重新获得工具", async () => {
  const chat = createScriptedChat([callTool("a", "echo", { value: "proof" }), finalReply("done"), finalReply("ok")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxToolCalls: 1 });
  await agent.run("first");
  await agent.run("second");
  assert.deepEqual(chat.requests.map(request => request.tools.map(tool => tool.name)), [["echo"], [], ["echo"]]);
  assert.equal(chat.requests[1].messages.at(-1).content, "echo proof");
});

test("没有工具调用就立刻收尾，不会多发请求", async () => {
  const chat = createScriptedChat([finalReply("no tools needed")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]) });

  const reply = await agent.run("just answer");

  assert.equal(reply.content, "no tools needed");
  assert.equal(chat.requests.length, 1);
});

test("四种展示回调同步抛错：两条工具仍执行并完整配对，模型可继续收尾", async () => {
  const scripted = createScriptedChat([
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "first", type: "function", function: { name: "echo", arguments: '{"value":"a"}' } },
        { id: "second", type: "function", function: { name: "echo", arguments: '{"value":"b"}' } },
      ],
    },
    finalReply("recovered"),
  ]);
  // 假客户端主动发送 delta：流式展示故障不应被误判为模型请求失败。
  const chat = {
    requests: scripted.requests,
    async chat(messages, tools, options) {
      options?.onDelta?.("partial");
      return scripted.chat(messages, tools);
    },
  };
  const broken = () => {
    throw new Error("display renderer failed");
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    onRequestStart: broken,
    onToolCall: broken,
    onToolResult: broken,
    onDelta: broken,
  });

  const reply = await agent.run("do it");

  assert.equal(reply.content, "recovered");
  assert.equal(agent.stats.requests, 2);
  assert.equal(agent.stats.toolCalls, 2);
  assert.equal(agent.observerFailureCount, 8, "每个请求/工具开始仅通知一次");
  assert.deepEqual(roles(agent.transcript), ["system", "user", "assistant", "tool", "tool", "assistant"]);
  assert.deepEqual(
    agent.transcript.filter((message) => message.role === "tool").map((message) => [message.tool_call_id, message.content]),
    [["first", "echo a"], ["second", "echo b"]],
  );
  assert.deepEqual(roles(chat.requests[1].messages), ["system", "user", "assistant", "tool", "tool"]);
  assert.equal(JSON.stringify(chat.requests[1]).includes("display renderer failed"), false);
});

test("展示回调返回 rejected Promise：不产生未处理拒绝，工具结果仍可继续回灌", async () => {
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    onToolResult: async () => {
      throw new Error("async renderer failed");
    },
  });

  const reply = await agent.run("do it");
  await Promise.resolve();

  assert.equal(reply.content, "done");
  assert.equal(agent.observerFailureCount, 1);
  assert.deepEqual(roles(agent.transcript), ["system", "user", "assistant", "tool", "assistant"]);
  assert.equal(chat.requests[1].messages[3].content, "echo a");
});

test("onToolResult 对每条工具结果各回调一次", async () => {
  const seen = [];
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    onToolResult: (call, result, isError) => seen.push([call.id, result, isError]),
  });

  await agent.run("do it");

  assert.deepEqual(seen, [["c1", "echo a", false]]);
});

test("onToolResult：ERROR: 文件正文不会被误报为工具失败", async () => {
  const seen = [];
  const tool = {
    name: "read", description: "Read file text.", parameters: { type: "object", properties: {} },
    run: async () => "ERROR: this line is part of the file",
  };
  const chat = createScriptedChat([callTool("read-1", "read", {}), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([tool]),
    onToolResult: (_call, result, isError) => seen.push({ result, isError }),
  });
  await agent.run("read it");
  assert.deepEqual(seen, [{ result: "ERROR: this line is part of the file", isError: false }]);
  assert.equal(chat.requests[1].messages[3].content, "ERROR: this line is part of the file");
});

test("onToolCall 在工具真正执行前回调，顺序是 call → run → result", async () => {
  const events = [];
  const tool = {
    ...echoTool(),
    run: async (args) => {
      events.push("run");
      return `echo ${String(args.value)}`;
    },
  };
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([tool]),
    onToolCall: (call) => events.push(`call:${call.id}`),
    onToolResult: (call) => events.push(`result:${call.id}`),
  });

  await agent.run("do it");

  assert.deepEqual(events, ["call:c1", "run", "result:c1"]);
});

test("onRequestStart 在每个 Step 的模型请求前各回调一次", async () => {
  const events = [];
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    onRequestStart: (step) => events.push(`request:${step}`),
    onToolCall: () => events.push("tool"),
    onToolResult: () => events.push("result"),
  });

  await agent.run("do it");

  // 第一个 Step 请求后调工具，第二个 Step 再请求一次。
  assert.deepEqual(events, ["request:1", "tool", "result", "request:2"]);
});

test("onRequestStart step 在每个 Run 从 1 重新开始，而不是累积 Session 请求数", async () => {
  const steps = [];
  const chat = createScriptedChat([finalReply("one"), finalReply("two")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    onRequestStart: (step) => steps.push(step),
  });

  await agent.run("first");
  await agent.run("second");

  assert.deepEqual(steps, [1, 1]);
  assert.equal(agent.sessionStats.requests, 2);
});

test("进程树清理未确认：跳过同批后续工具，把错误交回模型而不是毁掉整轮", async () => {
  let touched = false;
  const cleanup = {
    name: "broken_shell", description: "simulated cleanup failure",
    parameters: { type: "object", properties: {} },
    run: async () => { throw new ProcessCleanupError("process tree cleanup unverified"); },
  };
  const write = {
    name: "write", description: "side effect",
    parameters: { type: "object", properties: {} },
    run: async () => { touched = true; return "wrote"; },
  };
  const calls = [
    { id: "shell", type: "function", function: { name: "broken_shell", arguments: "{}" } },
    { id: "write", type: "function", function: { name: "write", arguments: "{}" } },
  ];
  const chat = createScriptedChat([{ role: "assistant", content: null, tool_calls: calls }, finalReply("unsafe success")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([cleanup, write]) });

  // 一次命令超时不该毁掉前面所有工作：错误回灌给模型，由它收尾报告。
  const reply = await agent.run("do it");
  assert.equal(reply.content, "unsafe success");
  assert.equal(touched, false, "清理未确认后严禁执行有副作用的后续工具");
  assert.equal(chat.requests.length, 2, "把错误交回模型，让它决定怎么收尾");
  assert.deepEqual(roles(agent.transcript), ["system", "user", "assistant", "tool", "tool", "assistant"]);
  const results = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(results.map((message) => message.tool_call_id), ["shell", "write"]);
  assert.match(results[0].content, /cleanup unverified/);
  assert.match(results[1].content, /ERROR: not run: process tree cleanup unverified/);
  assert.equal(agent.stats.toolCalls, 1);
});


test("进程树清理未确认后：后续模型轮次和后续 Run 都不能再执行工具", async () => {
  let touched = 0;
  const cleanup = {
    name: "broken_shell", description: "simulated cleanup failure",
    parameters: { type: "object", properties: {} },
    run: async () => { throw new ProcessCleanupError("process tree cleanup unverified"); },
  };
  const write = {
    name: "write", description: "side effect",
    parameters: { type: "object", properties: {} },
    run: async () => { touched++; return "wrote"; },
  };
  const chat = createScriptedChat([
    callTool("shell", "broken_shell", {}),
    callTool("write-after-cleanup", "write", {}),
    finalReply("cleanup failed; no more tools were run"),
    callTool("write-next-run", "write", {}),
    finalReply("the session remains tool-disabled"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([cleanup, write]) });

  await agent.run("first task");
  const reply = await agent.run("second task");

  assert.equal(reply.content, "the session remains tool-disabled");
  assert.equal(touched, 0, "进程树清理未确认后，后续 Run 也不能启动副作用");
  assert.deepEqual(chat.requests.map((request) => request.tools.length), [2, 0, 0, 0, 0]);
  const results = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(results.map((message) => message.tool_call_id), [
    "shell", "write-after-cleanup", "write-next-run",
  ]);
  assert.match(results[1].content, /tool execution remains disabled for this Agent session/);
  assert.match(results[2].content, /tool execution remains disabled for this Agent session/);
  assert.equal(agent.stats.toolCalls, 0, "第二个 Run 没有实际执行工具");
  assert.equal(agent.sessionStats.toolCalls, 1, "只统计首次进入 ToolRegistry 的失败调用");
});

test("展示回调可改自己的工具对象，不能篡改执行参数或 transcript 配对", async () => {
  let executed = "";
  const tool = {
    ...echoTool(),
    run: async (args) => { executed = String(args.value); return "ok"; },
  };
  const agent = new Agent({
    llm: createScriptedChat([callTool("stable-id", "echo", { value: "original" }), finalReply("done")]),
    tools: makeRegistry([tool]),
    onToolCall: (call) => {
      call.id = "spoof-id";
      call.function.name = "unknown";
      call.function.arguments = JSON.stringify({ value: "tampered" });
    },
    onToolResult: (call) => { call.id = "changed-after-run"; },
  });

  const reply = await agent.run("do it");
  assert.equal(reply.content, "done");
  assert.equal(executed, "original");
  const assistant = agent.transcript.find((message) => message.role === "assistant" && message.tool_calls?.length);
  const result = agent.transcript.find((message) => message.role === "tool");
  assert.equal(assistant.tool_calls[0].id, "stable-id");
  assert.equal(assistant.tool_calls[0].function.arguments, '{"value":"original"}');
  assert.equal(result.tool_call_id, "stable-id");
  assert.equal(result.content, "ok");
});

test("模型在取消后仍返回完整答案：只记实际 usage，不提交成功的 assistant", async () => {
  const controller = new AbortController();
  const client = { async chat() {
    controller.abort(new Error("user canceled"));
    return { message: finalReply("should not succeed"), usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } };
  } };
  const agent = new Agent({ llm: client, tools: makeRegistry([]), signal: controller.signal });

  await assert.rejects(() => agent.run("do it"), /cancelled/);
  assert.equal(agent.stats.requests, 1);
  assert.equal(agent.stats.usage.totalTokens, 5);
  assert.deepEqual(roles(agent.transcript), ["system", "user"]);
});

test("onToolCall 回调触发取消：工具不执行，调用与结果仍配对", async () => {
  const controller = new AbortController();
  let executed = false;
  const tool = {
    ...echoTool(),
    run: async () => { executed = true; return "unexpected"; },
  };
  const agent = new Agent({
    llm: createScriptedChat([callTool("c1", "echo", { value: "x" })]),
    tools: makeRegistry([tool]),
    signal: controller.signal,
    onToolCall: () => controller.abort(new Error("stop now")),
  });

  await assert.rejects(() => agent.run("task"), /cancelled/);
  assert.equal(executed, false);
  assert.deepEqual(roles(agent.transcript), ["system", "user", "assistant", "tool"]);
  assert.match(agent.transcript.at(-1).content, /ERROR: not run: task cancelled/);
});

test("onToolCall 同时传确认的模型正文，供工具前置说明纠正流式草稿", async () => {
  const seen = [];
  const chat = createScriptedChat([{
    role: "assistant", content: "confirmed plan",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "echo", arguments: '{"value":"x"}' } },
      { id: "c2", type: "function", function: { name: "echo", arguments: '{"value":"y"}' } },
    ],
  }, finalReply("done")]);
  const agent = new Agent({
    llm: chat, tools: makeRegistry([echoTool()]),
    onToolCall: (call, content) => seen.push([call.id, content]),
  });
  await agent.run("task");
  assert.deepEqual(seen, [["c1", "confirmed plan"], ["c2", "confirmed plan"]]);
});

test("系统提示词：默认放一条 system 消息，也可以整条替换", async () => {
  const defaults = createScriptedChat([finalReply("ok")]);
  await new Agent({ llm: defaults, tools: makeRegistry([]) }).run("task");
  assert.equal(defaults.requests[0].messages[0].content, DEFAULT_SYSTEM_PROMPT);

  const custom = createScriptedChat([finalReply("ok")]);
  await new Agent({ llm: custom, tools: makeRegistry([]), systemPrompt: "be terse" }).run("task");
  assert.equal(custom.requests[0].messages[0].content, "be terse");
});

test("系统提示词：函数在每次请求前求值，变化后不重复 system 消息", async () => {
  const chat = createScriptedChat([finalReply("first"), finalReply("second")]);
  let prompt = "prompt: first";
  const agent = new Agent({ llm: chat, tools: makeRegistry([]), systemPrompt: () => prompt });

  await agent.run("first");
  prompt = "prompt: second";
  await agent.run("second");

  assert.equal(chat.requests[0].messages[0].content, "prompt: first");
  assert.equal(chat.requests[1].messages[0].content, "prompt: second");
  assert.equal(chat.requests[1].messages.filter((message) => message.role === "system").length, 1);
  assert.equal(agent.transcript.filter((message) => message.role === "system").length, 1);
  assert.deepEqual(
    chat.requests[1].messages.map((message) => message.role),
    ["system", "user", "assistant", "user"],
  );
});

test("系统提示词：同一个 Run 的后续 Step 也使用最新提示", async () => {
  const requests = [];
  let prompt = "prompt: old";
  const chat = {
    async chat(messages) {
      requests.push(structuredClone({ messages }));
      if (requests.length === 1) {
        prompt = "prompt: new";
        return { message: callTool("c1", "echo", { value: "a" }) };
      }
      return { message: finalReply("done") };
    },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), systemPrompt: () => prompt });

  await agent.run("task");

  assert.equal(requests[0].messages[0].content, "prompt: old");
  assert.equal(requests[1].messages[0].content, "prompt: new");
  assert.equal(requests[1].messages.filter((message) => message.role === "system").length, 1);
});

test("发给模型的工具清单只有说明书，没有 run", async () => {
  const chat = createScriptedChat([finalReply("ok")]);
  await new Agent({ llm: chat, tools: makeRegistry([echoTool()]) }).run("task");

  const [spec] = chat.requests[0].tools;
  assert.equal(spec.name, "echo");
  assert.equal("run" in spec, false);
});

test("transcript 返回深拷贝：改消息内容和嵌套的 tool_calls 都不影响内部记录", async () => {
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]) });

  await agent.run("task");

  const snapshot = agent.transcript;
  snapshot.push({ role: "user", content: "spoof" });
  snapshot[2].content = "tampered";
  snapshot[2].tool_calls[0].function.name = "evil";

  const after = agent.transcript;
  assert.equal(after.length, snapshot.length - 1, "push 不该改到内部数组");
  assert.notEqual(after[2].content, "tampered", "改 Message 不该改到内部记录");
  assert.equal(after[2].tool_calls[0].function.name, "echo", "改嵌套的 tool_calls 也不该改到内部记录");
});

test("空回复不算完成：模型什么都没说时必须报错", async () => {
  const chat = createScriptedChat([finalReply("   ")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]) });

  await assert.rejects(() => agent.run("task"), /model returned an empty final answer/);
});

test("取消：信号在任务开始前已 abort 时，一次模型请求都不发", async () => {
  const controller = new AbortController();
  controller.abort(new Error("stop now"));
  const chat = createScriptedChat([finalReply("never")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), signal: controller.signal });

  await assert.rejects(() => agent.run("task"), /cancelled: stop now/);
  assert.equal(chat.requests.length, 0);
  assert.deepEqual(roles(agent.transcript), ["system"], "取消发生在 user 消息入栈之前");
});

test("取消：中途 abort 后不再执行工具，剩下的调用留下 not run 结果", async () => {
  const controller = new AbortController();
  const chat = createScriptedChat([
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "echo", arguments: JSON.stringify({ value: "a" }) } },
        { id: "c2", type: "function", function: { name: "echo", arguments: JSON.stringify({ value: "b" }) } },
      ],
    },
  ]);
  const interruptAfterFirst = {
    ...echoTool(),
    run: async (args) => {
      controller.abort(new Error("user interrupt"));
      return `echo ${String(args.value)}`;
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([interruptAfterFirst]),
    signal: controller.signal,
  });

  await assert.rejects(() => agent.run("task"), /cancelled: user interrupt/);
  assert.equal(chat.requests.length, 1, "取消后不能再发模型请求");

  // 配对必须完整：c2 没跑，但也要有一条 tool 结果说明它没跑。
  const toolMessages = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["c1", "c2"]);
  assert.equal(toolMessages[0].content, "echo a");
  assert.equal(toolMessages[1].content, "ERROR: not run: task cancelled");
});

test("工具预算：一批调用会超限时整批都不执行", async () => {
  const chat = createScriptedChat([
    {
      role: "assistant",
      content: null,
      tool_calls: ["a", "b", "c"].map((value, index) => ({
        id: `c${index + 1}`,
        type: "function",
        function: { name: "echo", arguments: JSON.stringify({ value }) },
      })),
    },
  ]);
  const executed = [];
  const tool = {
    ...echoTool(),
    run: async (args) => {
      executed.push(args.value);
      return `echo ${String(args.value)}`;
    },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxToolCalls: 2 });

  await assert.rejects(
    () => agent.run("task"),
    /tool call budget 2 exceeded: 0 already executed in this Run, this batch asks for 3; none of them were run/,
  );
  assert.deepEqual(executed, [], "执行到一半才发现超限就太晚了");
  assert.equal(chat.requests.length, 1);

  const toolMessages = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["c1", "c2", "c3"]);
  assert.ok(toolMessages.every((message) => message.content === "ERROR: not run: tool call budget 2 would be exceeded"));
});

test("工具预算：maxToolCalls=0 只发一次空工具表请求，仍能拿到最终答复", async () => {
  // 两个「0」语义不同，但都不该崩：
  //   - 工具调用预算 0 = 这一轮不许用工具，模型仍可以只回一句话；
  //   - token 预算 0 = 一分钱都不许花，所以连第一个请求都不发（见下一条用例）。
  const chat = createScriptedChat([finalReply("answered without tools")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxToolCalls: 0 });

  const reply = await agent.run("answer only");

  assert.equal(reply.content, "answered without tools");
  assert.equal(chat.requests.length, 1, "仍发一次请求：模型可以只给最终答复");
  assert.equal(chat.requests[0].tools.length, 0, "预算为 0 时不把工具表发给模型");
  assert.equal(agent.stats.toolCalls, 0);
  assert.equal(agent.stats.requests, 1);
});

test("工具预算：跨批次累计，超限后不再启动新批次", async () => {
  const chat = createScriptedChat([
    callTool("c1", "echo", { value: "a" }),
    callTool("c2", "echo", { value: "b" }),
    finalReply("done"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxToolCalls: 1 });

  await assert.rejects(
    () => agent.run("task"),
    /tool call budget 1 exceeded: 1 already executed in this Run, this batch asks for 1; none of them were run/,
  );
  assert.equal(chat.requests.length, 2);

  const toolMessages = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["c1", "c2"]);
  assert.equal(toolMessages[0].content, "echo a");
  assert.equal(toolMessages[1].content, "ERROR: not run: tool call budget 1 would be exceeded");
});

test("最后一步：模型仍要工具时不执行无法验证的副作用", async () => {
  let ran = 0;
  const tool = {
    ...echoTool(),
    run: async () => {
      ran += 1;
      return "ran";
    },
  };
  const chat = createScriptedChat([callTool("c1", "echo", { value: "x" }), finalReply("done")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 1 });

  await assert.rejects(() => agent.run("task"), /step limit 1 reached after executing 0 tool call\(s\)/);
  assert.equal(ran, 0, "没有后续请求验证的工具不该执行");
  assert.equal(chat.requests.length, 1);
});

test("会话：最新批次完整交给模型，被读过的旧结果才压缩，配对始终完整", async () => {
  // 工具名用 `read`：D1 的普通 Microcompact 只清理只读工具（read / grep / glob / ls）和
  // 已完成的 shell 输出。`echo` 是测试用的通用替身，不在普通候选里。
  //
  // 一批 12 个结果而不是 1 个：D1 保护最近 5 个合格已消费调用。只有 1 个结果时它自己就在
  // 保护窗口里，普通清理无从下手；这条用例要验的是「最旧的那几份被换成预览、最近 5 份保持完整」。
  const largeTool = {
    ...echoTool(),
    name: "read",
    run: async () => "tool-output-" + "x".repeat(1_200),
  };
  const calls = Array.from({ length: 12 }, (_, index) => ({
    id: `compact-${index + 1}`,
    type: "function",
    function: { name: "read", arguments: JSON.stringify({ value: String(index + 1) }) },
  }));
  // 预算 20000：第一次请求约 16000 字符，这一批结果装得下，所以必须完整发送。
  const chat = createScriptedChat([
    { role: "assistant", content: null, tool_calls: calls },
    finalReply("first answer"),
    finalReply("second answer " + "s".repeat(1_200)),
    finalReply("third answer " + "t".repeat(1_200)),
    finalReply("fourth answer " + "f".repeat(1_200)),
  ]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([largeTool]),
    // 预算按「旧默认提示」的体积调：换个短提示，这条用例测的才是压缩策略本身。
    systemPrompt: "t".repeat(1_086),
    maxTranscriptChars: 20_000,
  });

  const fullResult = "tool-output-" + "x".repeat(1_200);
  await agent.run("first task with important context");
  const afterToolRequest = chat.requests[1].messages;
  const results = afterToolRequest.filter((message) => message.role === "tool");
  assert.equal(results.length, 12, "当前批次结果必须先完整交给模型，不能在模型读取前压缩");
  assert.ok(results.every((message) => message.content === fullResult),
    "未消费的整批结果一条都不能被裁剪");

  // 后面几轮把总量顶过预算：先裁剪已经读过的最旧结果，而不是急着请模型写摘要。
  await agent.run("second task");
  await agent.run("third task");
  await agent.run("fourth task");
  const finalResults = chat.requests.at(-1).messages.filter((message) => message.role === "tool");
  assert.equal(finalResults.length, 12, "被裁剪的结果仍要留在上下文里，只是变短");
  const cleared = finalResults.filter((message) => /context compacted/.test(message.content));
  assert.ok(cleared.length >= 1, "模型已经读取过的旧工具结果可以在后续请求前压缩");
  assert.ok(cleared.every((message) => /full text: /.test(message.content)),
    "每一份预览都必须给出可读原文的路径");
  assert.ok(cleared.every((message) => message.content.length < 1_500), "预览必须明显变短");
  assert.ok(finalResults.slice(-5).every((message) => message.content === fullResult),
    "最近 5 个合格调用必须保持完整");
  assert.equal(agent.compactionStats.archiveFailures, 0, "有损裁剪必须先成功存档");

  const transcript = agent.transcript;
  for (let index = 1; index < transcript.length; index++) {
    const message = transcript[index];
    if (message.role !== "assistant" || message.tool_calls === undefined) continue;
    for (const call of message.tool_calls) {
      const result = transcript[index + 1];
      assert.equal(result?.role, "tool");
      assert.equal(result?.tool_call_id, call.id, "compaction must never orphan a tool result");
      index++;
    }
  }
});

test("会话：当前批次超过六个工具时，模型先看到每个工具的完整结果", async () => {
  const calls = Array.from({ length: 7 }, (_, index) => ({
    id: `batch-${index + 1}`,
    type: "function",
    function: { name: "echo", arguments: JSON.stringify({ value: String(index + 1) }) },
  }));
  const tool = {
    ...echoTool(),
    run: async (args) => `${args.value}:` + "x".repeat(1_200),
  };
  const chat = createScriptedChat([
    { role: "assistant", content: null, tool_calls: calls },
    finalReply("done"),
  ]);
  // 预算 20000：七条结果（约 8400 字符）装得下，就不该有任何一条被「只保留最近 N 条」误删。
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxTranscriptChars: 20_000 });

  await agent.run("执行这一批七个工具");

  const nextRequest = chat.requests[1].messages;
  for (let index = 0; index < calls.length; index++) {
    const result = nextRequest.find((message) =>
      message.role === "tool" && message.tool_call_id === calls[index].id);
    assert.ok(result, `缺少第 ${index + 1} 个工具结果`);
    assert.equal(result.content, `${index + 1}:` + "x".repeat(1_200), "当前批次结果不能在模型读取前被压缩");
  }
});

test("会话：第二个 Run 继承 transcript，stats 只描述本次 Run", async () => {
  const chat = createScriptedChat([finalReply("first"), finalReply("second")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]) });

  await agent.run("first task");
  await agent.run("second task");

  assert.equal(chat.requests.length, 2);
  // 第二次请求能看到第一轮的全部历史：system → user → assistant → 新的 user。
  assert.deepEqual(
    chat.requests[1].messages.map((message) => message.role),
    ["system", "user", "assistant", "user"],
  );
  assert.equal(agent.stats.requests, 1, "stats 是本次 Run 的账");
  assert.equal(agent.sessionStats.runs, 2);
  assert.equal(agent.sessionStats.requests, 2);
  assert.equal(agent.transcript.length, 5);
});

test("会话：预算按 Run 重新计算，第二轮不继承第一轮的花费", async () => {
  const chat = createScriptedChat([
    callTool("c1", "echo", { value: "a" }),
    finalReply("first"),
    callTool("c2", "echo", { value: "b" }),
    finalReply("second"),
  ]);
  // 一次 Run 只允许一个工具：第二轮如果继承了第一轮的计数，这里就会抛错。
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxToolCalls: 1 });

  await agent.run("one");
  await agent.run("two");

  assert.equal(agent.stats.toolCalls, 1);
  assert.equal(agent.sessionStats.toolCalls, 2);
});

test("会话：token 预算也只算本次 Run", async () => {
  const usage = { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 };
  const chat = createScriptedChat([
    { message: finalReply("first"), usage },
    { message: finalReply("second"), usage },
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]), maxTotalTokens: 100 });

  await agent.run("one");
  await agent.run("two");

  assert.equal(agent.stats.usage.totalTokens, 70);
  assert.equal(agent.sessionStats.usage.totalTokens, 140);
  assert.equal(agent.stats.tokenBudget.exceeded, false);
});

test("token 预算：maxTotalTokens=0 时第一个请求都不发，直接报预算用尽", async () => {
  const chat = createScriptedChat([finalReply("never sent")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]), maxTotalTokens: 0 });

  await assert.rejects(() => agent.run("answer only"), /token budget 0 reached/);

  assert.equal(chat.requests.length, 0, "预算为 0 时一次请求都不能发");
  assert.equal(agent.stats.requests, 0);
  assert.equal(agent.stats.tokenBudget.exceeded, true, "状态要说清是「预算已尽」，不是「任务失败」");
});

test("生命周期：并发 run() 时后一个立刻被拒绝", async () => {
  const chat = createScriptedChat([finalReply("ok")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]) });

  const first = agent.run("first");
  const second = agent.run("second");

  await assert.rejects(second, /already running/);
  await first;
  assert.equal(chat.requests.length, 1);
});

test("生命周期：任务失败后会话还能继续，失败的历史留在 transcript 里", async () => {
  const chat = createScriptedChat([finalReply("   "), finalReply("recovered")]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]) });

  await assert.rejects(() => agent.run("fail"), /empty final answer/);
  const failedLength = agent.transcript.length;

  const reply = await agent.run("retry");
  assert.equal(reply.content, "recovered");
  assert.equal(agent.transcript.length > failedLength, true);
  assert.equal(agent.sessionStats.runs, 2);
});

test("token 统计：累计 prompt / completion / total 与请求数", async () => {
  const chat = createScriptedChat([
    {
      message: callTool("c1", "echo", { value: "a" }),
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    },
    {
      message: finalReply("done"),
      usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
    },
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]) });

  await agent.run("task");

  assert.deepEqual(agent.stats, {
    runId: agent.runId,
    requests: 2,
    summaryRequests: 0,
    overflowRetries: 0,
    toolCalls: 1,
    usage: {
      promptTokens: 150, completionTokens: 15, totalTokens: 165,
      cachedPromptTokens: 0, cacheUsageReported: 0, cacheUsageUnknown: 2, reported: 2,
      estimatedTokens: 0, unknown: 0,
    },
    tokenBudget: { limit: undefined, exceeded: false },
  });
  assert.equal(typeof agent.runId, "string");
  assert.ok(agent.runId !== undefined);
});

test("token 统计：usage 缺失时标记 unknown，不补 0", async () => {
  const chat = createScriptedChat([
    {
      message: callTool("c1", "echo", { value: "a" }),
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]) });

  await agent.run("task");

  assert.equal(agent.stats.usage.totalTokens, 11);
  assert.equal(agent.stats.usage.reported, 1);
  assert.equal(agent.stats.usage.unknown, 1, "缺 usage 的那一轮必须单独计数");
  assert.ok(agent.stats.usage.estimatedTokens > 0, "缺 usage 时必须留下估算值，预算不能当它没花钱");
});

test("token 预算：端点从不返回 usage 时，用序列化体积估算并在下一次请求前停住", async () => {
  const chat = createScriptedChat([
    // 第一条回复没有 usage：预算唯一能抓住的是请求与回复的序列化体积。
    callTool("c1", "echo", { value: "a" }),
    finalReply("should not happen"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxTotalTokens: 20 });

  await assert.rejects(() => agent.run("x".repeat(400)), /token budget 20 reached/);
  assert.equal(chat.requests.length, 1, "估算已经超预算，不能再发下一次请求");
  assert.equal(agent.stats.usage.unknown, 1);
  assert.equal(agent.stats.usage.totalTokens, 0);
  assert.ok(agent.stats.usage.estimatedTokens > 20);
  assert.equal(agent.stats.tokenBudget.exceeded, true);
  const toolMessage = agent.transcript.filter((message) => message.role === "tool").at(-1);
  assert.match(toolMessage.content, /ERROR: not run: token budget 20 reached/);
});

test("token 预算：已知合计达到上限时不再发请求，也不执行未验证的工具", async () => {
  const chat = createScriptedChat([
    {
      message: callTool("c1", "echo", { value: "a" }),
      usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
    },
    finalReply("should not happen"),
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([echoTool()]), maxTotalTokens: 100 });

  await assert.rejects(
    () => agent.run("task"),
    /token budget 100 reached: 100 tokens counted over 1 request\(s\) with usage/,
  );
  assert.equal(chat.requests.length, 1);
  const toolMessage = agent.transcript.filter((message) => message.role === "tool").at(-1);
  assert.equal(toolMessage.content, "ERROR: not run: token budget 100 reached");
});

test("token 预算：usage 未知时只声称「已统计到多少」", async () => {
  const chat = createScriptedChat([
    callTool("c1", "echo", { value: "a" }),
    {
      message: callTool("c2", "echo", { value: "b" }),
      usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
    },
  ]);
  const agent = new Agent({
    llm: chat, tools: makeRegistry([echoTool()]), maxTotalTokens: 200,
    // 空系统提示让「第一笔未知用量」的估算远小于上限；否则估算本身就会先触发预算，
    // 这个用例就测不到「未知 + 已报 100」的混合统计。
    systemPrompt: "",
  });

  await assert.rejects(
    () => agent.run("task"),
    /token budget 200 reached: at least 100 tokens counted over 1 request\(s\) with usage; 1 request\(s\) have no usage/,
  );
  assert.equal(agent.stats.usage.unknown, 1);
  assert.equal(agent.stats.tokenBudget.exceeded, true);
});

test("token 预算：软预算 —— 最终答复顶穿上限时仍返回成功，但状态可见", async () => {
  const chat = createScriptedChat([
    {
      message: finalReply("done"),
      usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
    },
  ]);
  const agent = new Agent({ llm: chat, tools: makeRegistry([]), maxTotalTokens: 100 });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  assert.equal(chat.requests.length, 1);
  assert.deepEqual(agent.stats.tokenBudget, { limit: 100, exceeded: true });
});

test("token 统计：请求失败但带回 usage 时也要记账", async () => {
  const llm = {
    async chat() {
      throw new ChatResponseError("invalid response", {
        prompt_tokens: 7,
        completion_tokens: 3,
        total_tokens: 10,
      });
    },
  };
  const agent = new Agent({ llm, tools: makeRegistry([]) });

  await assert.rejects(() => agent.run("task"), /invalid response/);
  assert.equal(agent.stats.requests, 1);
  assert.deepEqual(agent.stats.usage, {
    promptTokens: 7,
    completionTokens: 3,
    totalTokens: 10,
    cachedPromptTokens: 0,
    cacheUsageReported: 0,
    cacheUsageUnknown: 1,
    reported: 1,
    estimatedTokens: 0,
    unknown: 0,
  });
});

test("token 统计：请求失败且没有 usage 时记为未知，不丢账", async () => {
  const llm = {
    async chat() {
      throw new Error("network down");
    },
  };
  const agent = new Agent({ llm, tools: makeRegistry([]) });

  await assert.rejects(() => agent.run("task"), /network down/);
  assert.equal(agent.stats.requests, 1);
  assert.equal(agent.stats.usage.reported, 0);
  assert.equal(agent.stats.usage.unknown, 1);
  assert.equal(agent.stats.usage.totalTokens, 0);
});

test("系统提示词：分节沿用 Claude 的口径，关键歧义可以问，禁止编造验证结果，shell 一次一条", () => {
  // 分节结构：按资料里的 # Doing tasks / # Executing actions with care / # Using your tools 组织。
  assert.match(DEFAULT_SYSTEM_PROMPT, /# Doing tasks/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /# Executing actions with care/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /# Using your tools/);
  // 歧义只在「不同理解会导致实质不同的工作」时才停下来问。
  assert.match(DEFAULT_SYSTEM_PROMPT, /check in only when different readings would lead to materially different work/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /Never claim to have run a command or test that you did not run/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /Run one shell command per call with simple syntax/);
  assert.equal(DEFAULT_SYSTEM_PROMPT.includes("Do not ask questions"), false);
});

test("TUI 级别的可恢复 HTTP 429 重试计入真实请求与未知成本，Step 不重复", async () => {
  let calls = 0;
  const retries = [];
  const steps = [];
  const llm = {
    chat: async () => {
      calls++;
      if (calls < 3) throw new ModelHttpError(429, "busy");
      return {
        message: finalReply("recovered"),
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      };
    },
  };
  const agent = new Agent({
    llm,
    tools: makeRegistry([]),
    maxModelRetries: 2,
    onRequestStart: (step) => steps.push(step),
    onRetry: (error, attempt, maxRetries) => retries.push([error.status, attempt, maxRetries]),
  });
  const reply = await agent.run("hello");
  assert.equal(reply.content, "recovered");
  assert.equal(calls, 3);
  assert.equal(agent.stats.requests, 3, "每次 HTTP 尝试都要计账");
  assert.equal(agent.retryAttempts, 2);
  assert.deepEqual(steps, [1], "重试不得伪造新的 Agent Step");
  assert.deepEqual(retries, [[429, 1, 2], [429, 2, 2]]);
  assert.equal(agent.stats.usage.unknown, 2, "429 的 token 费用不能假装为零");
  assert.equal(agent.stats.usage.reported, 1);
  assert.equal(agent.stats.usage.totalTokens, 5);
  assert.equal(agent.transcript.filter((m) => m.role === "assistant").length, 1);
});

test("重试：默认 maxModelRetries=0，可重试的故障也不额外发请求", async () => {
  // 所有显式配了正数的用例，`>=` 写成 `>` 都能通过（它们本来就会重试）。
  // 只有默认值这一档能区分：默认必须是「一次都不重试」，否则配置没写的人会静默多付一次钱。
  let calls = 0;
  const agent = new Agent({
    llm: { chat: async () => { calls++; throw new ModelHttpError(503, "unavailable"); } },
    tools: makeRegistry([]),
  });

  await assert.rejects(() => agent.run("hello"), /LLM HTTP 503: unavailable/);

  assert.equal(calls, 1, "默认不重试：多打一次就是多花一次钱");
  assert.equal(agent.stats.requests, 1);
  assert.equal(agent.retryAttempts, 0);
  assert.equal(agent.stats.usage.unknown, 1, "失败的那次仍然可能已经产生费用");
});

test("HTTP 401 不重试；收到取消时等待退避会立即停手", async () => {
  let calls = 0;
  const auth = new Agent({
    llm: { chat: async () => { calls++; throw new ModelHttpError(401, "unauthorized"); } },
    tools: makeRegistry([]),
    maxModelRetries: 5,
  });
  await assert.rejects(auth.run("hello"), /401/);
  assert.equal(calls, 1);
  assert.equal(auth.retryAttempts, 0);

  const controller = new AbortController();
  let networkCalls = 0;
  const interrupted = new Agent({
    llm: { chat: async () => { networkCalls++; throw new ModelHttpError(503, "unavailable"); } },
    tools: makeRegistry([]),
    signal: controller.signal,
    maxModelRetries: 5,
    onRetry: () => controller.abort(new Error("stop during backoff")),
  });
  // 退避期间取消也要走同一个取消出口：带上 signal 上的原因，而不是裸的 AbortError。
  await assert.rejects(interrupted.run("hello"), /cancelled: stop during backoff/);
  assert.equal(networkCalls, 1, "取消后不得发起第二次请求");
  assert.equal(interrupted.stats.requests, 1);
  assert.equal(interrupted.retryAttempts, 0, "等待期间取消尚未发出的重试不得计数");
});


test("工具清单契约：默认提示不再维护一份静态工具名", async () => {
  const chat = createScriptedChat([finalReply("ok")]);
  await new Agent({ llm: chat, tools: makeRegistry([echoTool()]) }).run("task");
  assert.equal(chat.requests[0].tools.length, 1);
  assert.equal(chat.requests[0].tools[0].name, "echo");
  assert.doesNotMatch(chat.requests[0].messages[0].content, /Tools: read, write, edit/);
  assert.match(chat.requests[0].messages[0].content, /provided in this request/);
});

test("无进展检测：超大结果被截断后仍然认得出「同一份原文」，不会拖到步数上限", async () => {
  // 这条守的是截断说明带来的假差异：说明里每次都写「完整原文存到哪」，路径每次不同。
  // 若拿整段文本逐字比较，同一份超大结果会被当成「结果变了」，无进展检测永远不触发。
  const big = "x".repeat(70_000);
  let executions = 0;
  let archives = 0;
  const registry = new ToolRegistry([{
    name: "echo", description: "returns a huge constant result",
    parameters: { type: "object", properties: { value: { type: "string" } } },
    run: async () => {
      executions++;
      return big;
    },
  }], undefined, {
    archiveResult: async () => {
      archives++;
      return `/archive/result-${archives}.txt`;
    },
  });
  const chat = createScriptedChat([
    callTool("c1", "echo", { value: "same" }),
    callTool("c2", "echo", { value: "same" }),
    callTool("c3", "echo", { value: "same" }),
    callTool("c4", "echo", { value: "same" }),
    finalReply("done"),
  ]);
  const agent = new Agent({ llm: chat, tools: registry, maxSteps: 10 });

  await assert.rejects(() => agent.run("完成任务"), /identical tool batches.*no progress/);
  assert.equal(executions, 3, "三次就停，不该跑到步数上限");
  assert.ok(archives >= 3, "每次截断都要留下找回入口");
});

test("无进展循环：相同工具批次连续重复三次后停止并保留配对", async () => {
  const chat = createScriptedChat([
    callTool("c1", "echo", { value: "same" }),
    callTool("c2", "echo", { value: "same" }),
    callTool("c3", "echo", { value: "same" }),
    callTool("c4", "echo", { value: "same" }),
  ]);
  let executions = 0;
  const tool = { ...echoTool(), run: async () => { executions++; return "unchanged"; } };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  await assert.rejects(() => agent.run("完成任务"), /identical tool batches.*no progress/);
  assert.equal(chat.requests.length, 4);
  assert.equal(executions, 3);
  const last = agent.transcript.filter((message) => message.role === "tool").at(-1);
  assert.match(last.content, /repeated identical tool batch made no progress/);
  const transcript = agent.transcript;
  for (let index = 0; index < transcript.length; index++) {
    const assistant = transcript[index];
    if (assistant.role !== "assistant" || assistant.tool_calls === undefined) continue;
    for (const call of assistant.tool_calls) {
      assert.equal(transcript[++index]?.tool_call_id, call.id, "重复检测不能破坏 assistant / tool 配对");
    }
  }
});

test("无进展检测：工具结果变化时连续轮询不会被误判", async () => {
  const chat = createScriptedChat([
    callTool("poll-1", "echo", { value: "status" }),
    callTool("poll-2", "echo", { value: "status" }),
    callTool("poll-3", "echo", { value: "status" }),
    finalReply("ready"),
  ]);
  let executions = 0;
  const tool = {
    ...echoTool(),
    run: async () => {
      executions++;
      return executions < 3 ? "state-stable" : "state-ready";
    },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  const reply = await agent.run("轮询直到状态变化");

  assert.equal(reply.content, "ready");
  assert.equal(executions, 3);
  assert.equal(chat.requests.length, 4);
});

test("无进展检测：后台任务仍在运行时允许继续轮询到完成", async () => {
  const chat = createScriptedChat([
    callTool("poll-1", "shell-output", { job_id: "job-1", wait: 1_000 }),
    callTool("poll-2", "shell-output", { job_id: "job-1", wait: 1_000 }),
    callTool("poll-3", "shell-output", { job_id: "job-1", wait: 1_000 }),
    callTool("poll-4", "shell-output", { job_id: "job-1", wait: 1_000 }),
    callTool("poll-5", "shell-output", { job_id: "job-1", wait: 1_000 }),
    finalReply("ready"),
  ]);
  let executions = 0;
  const tool = {
    name: "shell-output",
    description: "Read a background shell job.",
    parameters: {
      type: "object", properties: { job_id: { type: "string" }, wait: { type: "number" } },
      required: ["job_id"],
    },
    run: async () => {
      executions++;
      return executions < 5
        ? { content: "job-1 (running, pid 42) ran: node server.js\n(no new output)", isError: false, isWaiting: true }
        : { content: "job-1 (exited with code 0, pid 42) ran: node server.js\nready", isError: false };
    },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  const reply = await agent.run("等待后台任务完成");

  assert.equal(reply.content, "ready");
  assert.equal(executions, 5);
  assert.equal(chat.requests.length, 6);
});

test("无进展检测：同一调用链出现普通结果后，等待豁免不会因后续结果变化恢复", async () => {
  const chat = createScriptedChat(Array.from({ length: 6 }, (_, index) =>
    callTool(`poll-${index + 1}`, "shell-output", { job_id: "job-1", wait: 1_000 }),
  ));
  let executions = 0;
  const tool = {
    name: "shell-output",
    description: "Read a background shell job.",
    parameters: {
      type: "object", properties: { job_id: { type: "string" }, wait: { type: "number" } },
      required: ["job_id"],
    },
    run: async () => {
      executions++;
      // 先有效等待，再出现普通结果，随后又回到等待；后半段不能重新获得豁免。
      return executions === 2
        ? { content: "stable", isError: false }
        : { content: "stable", isError: false, isWaiting: true };
    },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  await assert.rejects(() => agent.run("轮询后台任务"), /identical tool batches.*no progress/);

  assert.equal(executions, 5, "第六批必须在执行前被拦下");
  assert.equal(chat.requests.length, 6);
});

test("无进展检测：交替使用空串与空对象时，按实际工具结果重新计数", async () => {
  const results = ["", "changed", "", "", "", ""];
  const script = results.map((_, index) => {
    const message = callTool(String(index), "poll", {});
    message.tool_calls[0].function.arguments = index % 2 === 0 ? "" : "{}";
    return message;
  });
  const chat = createScriptedChat([...script, finalReply("done")]);
  let executions = 0;
  const tool = {
    name: "poll", description: "Poll for output.", parameters: { type: "object" },
    run: () => results[executions++],
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]) });

  await assert.rejects(() => agent.run("poll"), /identical tool batches.*no progress/);
  assert.equal(executions, 5);
  assert.equal(chat.requests.length, 6);
  assert.equal(agent.transcript.at(-1).tool_call_id, "5");
  assert.match(agent.transcript.at(-1).content, /not run/);
});

test("无进展检测：参数键顺序规范化且不依赖 tool_call_id", async () => {
  const chat = createScriptedChat([
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "first", type: "function", function: {
        name: "echo", arguments: JSON.stringify({ first: "a", second: "b" }),
      } }],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "second", type: "function", function: {
        name: "echo", arguments: JSON.stringify({ second: "b", first: "a" }),
      } }],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "third", type: "function", function: {
        name: "echo", arguments: JSON.stringify({ first: "a", second: "b" }),
      } }],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "fourth", type: "function", function: {
        name: "echo", arguments: JSON.stringify({ second: "b", first: "a" }),
      } }],
    },
  ]);
  let executions = 0;
  const tool = {
    name: "echo",
    description: "Echo the value back.",
    parameters: {
      type: "object",
      properties: { first: { type: "string" }, second: { type: "string" } },
      required: ["first", "second"],
    },
    run: async () => { executions++; return "unchanged"; },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  await assert.rejects(() => agent.run("停止重复调用"), /identical tool batches.*no progress/);

  assert.equal(executions, 3);
  assert.equal(chat.requests.length, 4);
});

test("无进展检测：每次 Run 重新计数，不继承上一轮的重复状态", async () => {
  const chat = createScriptedChat([
    callTool("run-1-a", "echo", { value: "same" }),
    callTool("run-1-b", "echo", { value: "same" }),
    finalReply("first done"),
    callTool("run-2-a", "echo", { value: "same" }),
    callTool("run-2-b", "echo", { value: "same" }),
    finalReply("second done"),
  ]);
  let executions = 0;
  const tool = { ...echoTool(), run: async () => { executions++; return "unchanged"; } };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  assert.equal((await agent.run("第一轮")).content, "first done");
  assert.equal((await agent.run("第二轮")).content, "second done");
  assert.equal(executions, 4);
  assert.equal(chat.requests.length, 6);
});

test("无进展检测：shell-output 的 wait 为 0 时立即读取，重复调用会停止", async () => {
  const chat = createScriptedChat([
    ...Array.from({ length: 4 }, (_, index) => callTool(`output-${index + 1}`, "shell-output", {
      job_id: "job-1", wait: 0,
    })),
  ]);
  let executions = 0;
  const tool = {
    name: "shell-output",
    description: "Read background output.",
    parameters: { type: "object", properties: {}, additionalProperties: true },
    run: async () => {
      executions++;
      return "job-1 (running, pid 123) ran: command\n(no new output)";
    },
  };
  const agent = new Agent({ llm: chat, tools: makeRegistry([tool]), maxSteps: 10 });

  await assert.rejects(() => agent.run("检查后台任务"), /identical tool batches.*no progress/);
  assert.equal(executions, 3);
  assert.equal(chat.requests.length, 4);
});
