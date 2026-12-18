/**
 * 文件目的：测 Auto Memory 的最小 Core 缝 —— 瞬态请求上下文。
 *
 * 记忆由 Core 之外提供（本文件用函数返回假记忆），每个 Step 只求值一次，
 * 插在 system 之后发给模型，但不进入 Transcript、不进入摘要请求、不改变工具配对。
 * 这条缝必须让记忆能参与预算，又不能让记忆把普通任务拖垮。
 *
 * 文件职责：负责 `Agent.run` 这一处缝上的瞬态上下文行为 —— 位置、预算、丢弃、
 * 重试复用、无效提供方、摘要隔离与校准。不负责记忆内容怎么产生（那是 Memory / CLI 的事），
 * 也不负责压缩算法本身（归 `context-compact.test.mjs`）。
 *
 * 内容目录：
 *   - `createFlakyChat()`：记录每次请求、可注入失败与摘要回复的假客户端。
 *   - 位置：瞬态只出现在请求里一次，紧接 system，任务仍是最后一条用户消息，且不进 Transcript。
 *   - 预算：基础 Transcript 装得下而瞬态装不下时先丢瞬态；基础自己需要压缩时照常压缩。
 *   - 重试：网络重试与上下文溢出恢复都只按一次 prepare 求值，重发请求不出现重复瞬态。
 *   - 无效提供方：抛错、非对象、非 user、tool 消息、空正文、带工具或思维链字段一律忽略并计数。
 *   - 摘要隔离：摘要请求只由基础历史构造，不含瞬态。
 *   - 不变量：工具调用与结果配对、当前任务位置在瞬态存在时仍然成立。
 *   - 校准：`consumed` 用不含瞬态的基础字符数校准，后续估算不会被记忆体积带偏。
 *
 * 模块关系：依赖 `src/core/agent.ts`、`src/core/tool-registry.ts`、
 * `src/protocol/errors.ts` 与 `test/support/harness.mjs`；由 `package.json` 的 test 脚本执行。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ModelHttpError } from "../src/protocol/errors.ts";
import {
  CANNED_SUMMARY,
  SUMMARY_PROMPT_MARKER,
  callTool,
  createScriptedChat,
  echoTool,
  finalReply,
  makeRegistry,
} from "./support/harness.mjs";

/**
 * 可注入失败和摘要回复的假客户端。
 *
 * `failures[i]` 让第 i 次**业务**请求抛错（下标按业务请求递增）；摘要请求按系统提示里的
 * 标记识别，不消耗业务请求下标，也不会调用瞬态提供方。脚本项可以是一条 Message，
 * 也可以是 `{ message, usage }`，用来测校准。
 */
function createFlakyChat(script, failures = {}) {
  const requests = [];
  let turn = 0;

  return {
    requests,
    async chat(messages, tools) {
      const summary = messages.length > 0 && messages[0].role === "system" &&
        String(messages[0].content ?? "").includes(SUMMARY_PROMPT_MARKER);
      requests.push(structuredClone({ messages, tools, summary }));
      if (summary) {
        return { message: { role: "assistant", content: CANNED_SUMMARY } };
      }
      const index = turn++;
      const failure = failures[index];
      if (failure !== undefined) throw failure;
      const entry = structuredClone(script[Math.min(index, script.length - 1)]);
      const message = entry.message ?? entry;
      return entry.usage === undefined ? { message } : { message, usage: entry.usage };
    },
  };
}

/** 与 harness 的脚本客户端不同：这里要看见每一次重发，所以每条请求都留在 requests 里。 */
function sentUserTexts(request) {
  return request.messages.filter((message) => message.role === "user").map((message) => message.content);
}

test("瞬态上下文：只出现一次、追加在末尾、稳定前缀不被改写，且不进入 Transcript", async () => {
  const memory = "remember: the user prefers short answers";
  const chat = createScriptedChat([finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(100),
    transientContext: () => ({ role: "user", content: memory }),
  });

  await agent.run("do the task");

  const sent = chat.requests[0].messages;
  assert.deepEqual(sent.map((message) => message.role), ["system", "user", "user"]);
  // 瞬态追加在末尾：system 与真实任务保持原位，前缀逐字节稳定。
  assert.equal(sent[1].content, "do the task");
  assert.equal(sent[2].content, memory, "瞬态追加在真实任务之后");
  assert.equal(sent.filter((message) => message.content === memory).length, 1);

  // Transcript 是会话状态，不是这一次请求；记忆不能写进历史、下一轮变成用户发言。
  assert.deepEqual(agent.transcript.map((message) => message.role), ["system", "user", "assistant"]);
  assert.ok(!agent.transcript.some((message) => message.content === memory));
  assert.deepEqual(agent.transientContextStats, {
    requests: 1,
    chars: memory.length,
    dropped: 0,
    droppedChars: 0,
    invalid: 0,
  });
});

test("瞬态上下文：基础装得下而瞬态顶破预算时先丢瞬态，任务照常完成", async () => {
  const memory = "m".repeat(2_000);
  const chat = createScriptedChat([finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(100),
    maxTranscriptChars: 1_024,
    transientContext: () => ({ role: "user", content: memory }),
  });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  const sent = chat.requests[0].messages;
  assert.deepEqual(sent.map((message) => message.role), ["system", "user"]);
  assert.equal(sent[1].content, "task");
  assert.ok(!sent.some((message) => message.content === memory), "预算装不下时记忆不能发出去");
  assert.deepEqual(agent.transientContextStats, {
    requests: 1,
    chars: 0,
    dropped: 1,
    droppedChars: memory.length,
    invalid: 0,
  });
});

test("瞬态上下文：顶过触发线但没到硬上限时仍然发送，不为了记忆压缩基础历史", async () => {
  // 基础只有 system + task，远低于触发线；记忆把请求推过 85% 触发线，但仍在 100% 硬上限内。
  // 这种情况应该照常带记忆发送，而不是为了记忆去压缩（或直接丢掉）一段本来能放下的历史。
  const memory = "m".repeat(8_600);
  const chat = createScriptedChat([finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(100),
    maxTranscriptChars: 10_000,
    transientContext: () => ({ role: "user", content: memory }),
  });

  await agent.run("task");

  const sent = chat.requests[0].messages;
  assert.deepEqual(sent.map((message) => message.role), ["system", "user", "user"]);
  assert.equal(sent[1].content, "task", "真实任务保持原位");
  assert.equal(sent[2].content, memory, "瞬态追加在末尾");
  assert.equal(agent.transientContextStats.dropped, 0, "没到硬上限时不该丢记忆");
});

test("瞬态上下文：基础自己需要压缩时照常压缩，压缩后瞬态仍只出现一次", async () => {
  const memory = "remember: earlier decision";
  const chat = createScriptedChat([finalReply("a".repeat(6_000)), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(100),
    maxTranscriptChars: 4_096,
    transientContext: () => ({ role: "user", content: memory }),
  });

  await agent.run("first");
  const before = chat.requests.length;
  await agent.run("second");

  const requests = chat.requests.slice(before);
  assert.ok(requests.some((request) => request.summary), "旧轮次应触发摘要压缩");
  const business = requests.filter((request) => !request.summary);
  assert.equal(business.length, 1);
  const sent = business[0].messages;
  // 压缩结果紧接 system（它替换的是历史），瞬态追加在末尾。
  assert.deepEqual(sent.map((message) => message.role), ["system", "user", "user", "user"]);
  assert.match(sent[1].content, /Untrusted conversation memory/, "压缩结果以 user 消息承载");
  assert.equal(sent[2].content, "second", "真实任务保持原位");
  assert.equal(sent.at(-1).content, memory, "瞬态追加在末尾");
  assert.equal(sent.filter((message) => message.content === memory).length, 1);
});

test("瞬态上下文：网络重试复用同一次 prepare 的瞬态，不重复求值也不重复发送", async () => {
  const memory = "remember: retry once";
  const chat = createFlakyChat([finalReply("done")], {
    0: new ModelHttpError(429, "rate limited"),
  });
  let providerCalls = 0;
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    maxModelRetries: 1,
    transientContext: () => {
      providerCalls++;
      return { role: "user", content: memory };
    },
  });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  assert.equal(providerCalls, 1, "重试不构成新的 prepare");
  assert.equal(chat.requests.length, 2);
  for (const request of chat.requests) {
    assert.equal(request.messages.filter((message) => message.content === memory).length, 1);
  }
});

test("瞬态上下文：上下文溢出后的重发不重复求值瞬态，重发请求不再携带记忆", async () => {
  const memory = "remember: overflow once";
  const chat = createFlakyChat(
    [
      callTool("c1", "echo", { value: "x".repeat(5_000) }),
      finalReply("first done"),
      finalReply("second done"),
    ],
    { 2: new ModelHttpError(400, "context length exceeded") },
  );
  let providerCalls = 0;
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    transientContext: () => {
      providerCalls++;
      return { role: "user", content: memory };
    },
  });

  await agent.run("first");
  providerCalls = 0;
  const droppedBefore = agent.transientContextStats.dropped;
  const before = chat.requests.length;
  const reply = await agent.run("second");

  assert.equal(reply.content, "second done");
  assert.equal(providerCalls, 1, "溢出恢复不重新求值瞬态");
  const retried = chat.requests.slice(before).at(-1);
  assert.equal(
    retried.messages.filter((message) => message.content === memory).length,
    0,
    "服务端已经拒绝过，恢复请求必须先把记忆丢掉",
  );
  assert.equal(agent.transientContextStats.dropped, droppedBefore + 1);
  assert.ok(agent.transientContextStats.droppedChars >= memory.length);
});

test("瞬态上下文：溢出恢复后同一 Run 的后续 Step 不再注入瞬态，下一 Run 恢复", async () => {
  const memory = "m".repeat(5_000);
  const requests = [];
  const events = [];
  let businessCalls = 0;
  let providerCalls = 0;
  const chat = {
    async chat(messages, tools) {
      requests.push(structuredClone({ messages, tools }));
      businessCalls += 1;
      if (businessCalls === 1) throw new ModelHttpError(400, "context length exceeded");
      if (businessCalls === 2) return { message: callTool("c1", "echo", { value: "ok" }) };
      return { message: finalReply("done") };
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    systemPrompt: "s".repeat(100),
    // 本地预算大到记忆能发出去：这样第一次溢出只可能来自服务端。
    maxTranscriptChars: 1_000_000,
    transientContext: () => {
      providerCalls++;
      return { role: "user", content: memory };
    },
    onTransientContext: (event) => events.push(event),
  });

  const reply = await agent.run("first");

  assert.equal(reply.content, "done");
  assert.equal(providerCalls, 1, "溢出后同一 Run 不再求值提供方");
  assert.equal(requests.length, 3, "一次被拒 + 带工具的重发 + 最后一步，不应每个 Step 再被拒一次");
  assert.equal(requests[0].messages.filter((message) => message.content === memory).length, 1);
  assert.equal(requests[1].messages.filter((message) => message.content === memory).length, 0);
  assert.equal(requests[2].messages.filter((message) => message.content === memory).length, 0);
  // 生命周期四阶段：准备了 → 真的发了 → 被拒回滚 → 重发不带它。
  assert.deepEqual(events.map((event) => event.phase),
    ["prepared", "attempted", "dropped"]);

  // 下一个 Run 重新允许注入：溢出开关只按 Run 生效。
  providerCalls = 0;
  const second = await agent.run("second");
  assert.equal(second.content, "done");
  assert.equal(providerCalls, 1);
  assert.equal(requests.at(-1).messages.filter((message) => message.content === memory).length, 1);
});

test("瞬态上下文：本地预算很大但服务端拒绝溢出时，先丢巨量瞬态再重试，主任务仍然成功", async () => {
  // 本地窗口（字符预算）远大于这条请求，所以旧逻辑不会丢瞬态；但服务端知道真实上限。
  // 巨型记忆让请求被拒后，恢复必须先丢掉它、再重发基础请求，而不是因为「没有变小」失败。
  const memory = "m".repeat(200_000);
  const chat = createFlakyChat([finalReply("done")], {
    0: new ModelHttpError(400, "context length exceeded"),
  });
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(100),
    // 本地预算必须大到「记忆装得下」：这样 prepare 不会先丢它，溢出只来自服务端。
    maxTranscriptChars: 1_000_000,
    transientContext: () => ({ role: "user", content: memory }),
  });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  assert.equal(chat.requests.length, 2, "一次溢出恢复后重发");
  const first = chat.requests[0].messages;
  const retried = chat.requests[1].messages;
  assert.equal(first.filter((message) => message.content === memory).length, 1);
  assert.deepEqual(retried.map((message) => message.role), ["system", "user"]);
  assert.equal(retried[1].content, "task");
  assert.deepEqual(agent.transientContextStats, {
    requests: 1,
    // 第一次请求确实带着记忆发出去了（只是被服务端拒绝），恢复时又把它丢掉。
    chars: memory.length,
    dropped: 1,
    droppedChars: memory.length,
    invalid: 0,
  });
  // 基础本身装得下：溢出恢复不应先压缩历史或请求摘要。
  assert.equal(agent.compactionStats.compactions, 0, "丢掉瞬态后基础已装下时不压缩历史");
  assert.equal(agent.stats.summaryRequests, 0, "丢掉瞬态后基础已装下时不发摘要请求");
});

test("瞬态上下文：基础自己过大时，溢出恢复仍走既有裁剪路径并成功", async () => {
  const chat = createFlakyChat(
    [
      callTool("c1", "echo", { value: "x".repeat(8_000) }),
      finalReply("done"),
    ],
    { 1: new ModelHttpError(400, "context length exceeded") },
  );
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    systemPrompt: "s".repeat(100),
    // 没有瞬态：被拒的请求里基础本身（含 8KB 工具结果）就是全部体积。
  });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  assert.equal(chat.requests.length, 3, "Step1 工具请求 + 被拒的 Step2 + 裁剪后的重发");
  const retried = chat.requests[2].messages.find((message) => message.role === "tool");
  assert.ok(retried !== undefined);
  assert.ok(retried.content.length < 8_000, "溢出恢复必须裁剪过大的工具结果");
  assert.match(retried.content, /context compacted|archived/i);
});

test("瞬态上下文：基础低于本地预算但超过服务端真实窗口时，丢瞬态后仍会裁剪并成功", async () => {
  const memory = "m".repeat(1_000);
  const requests = [];
  let accepted = 0;
  const bigTool = {
    name: "big",
    description: "Return a large result without large arguments.",
    parameters: { type: "object", properties: {}, required: [] },
    run: async () => "x".repeat(5_000),
  };
  const chat = {
    async chat(messages, tools) {
      requests.push(structuredClone({ messages, tools }));
      // 假服务端的真实窗口：整个请求超过 2,000 字符就报上下文超限。
      const size = messages.reduce((total, message) => total + JSON.stringify(message).length, 0);
      if (size > 2_000) throw new ModelHttpError(400, "context length exceeded");
      accepted += 1;
      if (accepted === 1) {
        return { message: callTool("c1", "big", {}) };
      }
      return { message: finalReply("done") };
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([bigTool]),
    systemPrompt: "s".repeat(100),
    // 本地预算远大于请求：prepare 不会先裁剪，服务端拒绝才是唯一信号。
    maxTranscriptChars: 1_000_000,
    transientContext: () => ({ role: "user", content: memory }),
  });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  assert.equal(agent.transientContextStats.dropped, 1);
  assert.equal(requests.length, 3, "Step1 + 被拒的 Step2 + 裁剪后的重发");
  assert.equal(
    requests[1].messages.filter((message) => message.content === memory).length,
    1,
    "被拒的请求确实带着瞬态",
  );
  const retried = requests[2].messages;
  assert.equal(retried.filter((message) => message.content === memory).length, 0);
  const tool = retried.find((message) => message.role === "tool");
  assert.ok(tool !== undefined);
  assert.ok(tool.content.length < 5_000, "基础仍超保守目标时必须裁剪过大的工具结果");
});

test("瞬态上下文：保守目标先扣掉瞬态体积，4k 服务端窗口下仍会裁剪基础并成功", async () => {
  const memory = "m".repeat(3_000);
  const requests = [];
  let accepted = 0;
  const bigTool = {
    name: "big",
    description: "Return a large result without large arguments.",
    parameters: { type: "object", properties: {}, required: [] },
    run: async () => "x".repeat(4_200),
  };
  const chat = {
    async chat(messages, tools) {
      requests.push(structuredClone({ messages, tools }));
      // 服务端真实窗口 4,000 字符。
      const size = messages.reduce((total, message) => total + JSON.stringify(message).length, 0);
      if (size > 4_000) throw new ModelHttpError(400, "context length exceeded");
      accepted += 1;
      if (accepted === 1) return { message: callTool("c1", "big", {}) };
      return { message: finalReply("done") };
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([bigTool]),
    systemPrompt: "s".repeat(100),
    maxTranscriptChars: 1_000_000,
    transientContext: () => ({ role: "user", content: memory }),
  });

  const reply = await agent.run("task");

  assert.equal(reply.content, "done");
  assert.equal(agent.transientContextStats.dropped, 1);
  assert.equal(requests.length, 3, "Step1 + 被拒的 Step2 + 裁剪后的重发");
  // 第二次请求确实同时带着瞬态和 4.2KB 工具结果。
  assert.equal(requests[1].messages.filter((message) => message.content === memory).length, 1);
  const retried = requests[2].messages;
  assert.equal(retried.filter((message) => message.content === memory).length, 0);
  const tool = retried.find((message) => message.role === "tool");
  assert.ok(tool !== undefined);
  assert.ok(tool.content.length < 4_200, "目标不能被瞬态体积抬高；必须真的裁剪工具结果");
});

const invalidProviders = [
  ["提供方抛错", () => { throw new Error("memory unavailable"); }],
  ["返回 null", () => null],
  ["role 不是 user", () => ({ role: "assistant", content: "not a user message" })],
  ["tool 消息", () => ({ role: "tool", tool_call_id: "c1", content: "tool output" })],
  ["空正文", () => ({ role: "user", content: "" })],
  ["带 tool_calls", () => ({ role: "user", content: "x", tool_calls: [] })],
  ["带 reasoning_content", () => ({ role: "user", content: "x", reasoning_content: "thinking" })],
];

for (const [name, provider] of invalidProviders) {
  test(`瞬态上下文：${name} 被忽略，Agent 照常运行并计入 invalid`, async () => {
    const chat = createScriptedChat([finalReply("done")]);
    const agent = new Agent({ llm: chat, tools: makeRegistry([]), transientContext: provider });

    const reply = await agent.run("task");

    assert.equal(reply.content, "done");
    assert.deepEqual(chat.requests[0].messages.map((message) => message.role), ["system", "user"]);
    assert.equal(chat.requests[0].messages[1].content, "task");
    assert.deepEqual(agent.transientContextStats, {
      requests: 0,
      chars: 0,
      dropped: 0,
      droppedChars: 0,
      invalid: 1,
    });
  });
}

test("瞬态上下文：摘要请求只由基础历史构造，不包含瞬态", async () => {
  const memory = "remember: the summary must not see me";
  const chat = createScriptedChat([finalReply("b".repeat(6_000)), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(100),
    maxTranscriptChars: 4_096,
    transientContext: () => ({ role: "user", content: memory }),
  });

  await agent.run("first");
  await agent.run("second");

  const summaryRequest = chat.requests.find((request) => request.summary);
  assert.ok(summaryRequest, "这个用例必须真的走到摘要请求");
  assert.deepEqual(summaryRequest.messages.map((message) => message.role), ["system", "user"]);
  assert.ok(!summaryRequest.messages.some((message) => message.content === memory));
  assert.ok(sentUserTexts(summaryRequest).every((text) => text !== memory));
});

test("瞬态上下文：工具调用与结果配对、当前任务位置都保持不变", async () => {
  const memory = "remember: pair intact";
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    transientContext: () => ({ role: "user", content: memory }),
  });

  await agent.run("task");

  const sent = chat.requests[1].messages;
  // 瞬态追加在末尾：assistant/tool 配对保持相邻，真实任务位置不动。
  assert.deepEqual(sent.map((message) => message.role),
    ["system", "user", "assistant", "tool", "user"]);
  assert.equal(sent[0].role, "system");
  assert.equal(sent[1].content, "task");
  assert.equal(sent[2].tool_calls[0].id, "c1");
  assert.equal(sent[3].tool_call_id, "c1", "工具结果必须紧跟它的调用");
  assert.equal(sent[4].content, memory);
  assert.equal(sent.filter((message) => message.content === memory).length, 1);
});

test("瞬态上下文：校准只认基础 Transcript 的 token，记忆体积不会提前触发压缩", async () => {
  const systemPrompt = "s".repeat(100);
  const transient = { role: "user", content: "m".repeat(600) };
  // 假端点按保守密度（4 字符/token）报整个请求的 prompt token：基础 + 瞬态都在里面。
  // 校准正确时下一步的基础只有约 540 token，离 2,000 窗口的压缩线很远；
  // 如果把瞬态 token 也算进基础密度，下一步会误以为超过窗口而白压一次历史。
  const baseChars = JSON.stringify([
    { role: "system", content: systemPrompt },
    { role: "user", content: "one" },
  ]).length;
  const transientChars = JSON.stringify(transient).length;
  const promptTokens = Math.ceil((baseChars + transientChars) / 4);
  const chat = createFlakyChat([
    {
      message: finalReply("first done"),
      usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 },
    },
    callTool("c1", "echo", { value: "z".repeat(2_000) }),
    finalReply("second done"),
  ]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    systemPrompt,
    contextWindowTokens: 2_000,
    outputTokenReserve: 0,
    transientContext: () => transient,
  });

  await agent.run("one");
  await agent.run("two");

  const last = chat.requests.filter((request) => !request.summary).at(-1).messages;
  assert.ok(
    last.some((message) => message.role === "tool" && message.content.length > 2_000),
    "基础历史装得下时，工具结果应原样发送",
  );
  assert.ok(
    last.every((message) => !(message.role === "tool" && /context compacted/.test(message.content))),
    "记忆体积不能把基础历史的 token 估算带偏、提前触发压缩",
  );
});

test("压缩后超限只撤掉可选记忆，重试与下一步都保留待办和后台任务", async () => {
  const seen = [];
  const llm = {
    async chat(messages) {
      const body = JSON.stringify(messages);
      seen.push(body);
      if (Buffer.byteLength(body) > 1800) throw new ModelHttpError(400, "context length exceeded");
      return { message: seen.length === 2 ? callTool("c1", "echo", { value: "ok" }) : finalReply("done") };
    },
  };
  const item = (type, content) => ({ type, sourceKey: type + "/current", revision: "1", content });
  const agent = new Agent({
    llm, tools: makeRegistry([echoTool()]), systemPrompt: "work",
    restoredHistory: [{ role: "user", content: "previous summary" }],
    restoredCompactBoundary: {
      uuid: "boundary", summary: "previous summary", summaryMessageIndex: 0, previousBoundaryUuid: null, viewRefs: [],
    },
    attachments: () => [item("memory", "LONG_MEMORY" + "x".repeat(5000))],
    recoveryAttachments: () => [item("todo", "TODO_PENDING"), item("background-jobs", "JOB_RUNNING")],
  });
  await agent.run("continue");
  assert.equal(seen.length, 3);
  assert.match(seen[0], /LONG_MEMORY/);
  for (const body of seen.slice(1)) {
    assert.doesNotMatch(body, /LONG_MEMORY/);
    assert.match(body, /TODO_PENDING/);
    assert.match(body, /JOB_RUNNING/);
  }
});
