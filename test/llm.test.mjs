/**
 * 文件目的：测模型客户端 —— 模型服务的回复是外部输入，这里钉死「看不懂的回复必须报错」。
 *
 * 最要紧的两类：回了个空的（以前会被当成正常回答，程序空着退出）、
 * 和只说了半截就被掐断的（以前会被当成完整答案）。
 *
 * 文件职责：`Llm.chat` 这一处缝 —— 请求体形状、响应校验、usage、SSE 拼装、取消。
 * 不测重试与预算（`agent.test.mjs`）、不测错误文案（`model-errors.test.mjs`）。
 *
 * 内容目录：
 *   - 假端点：`respondWith()` 回固定 JSON，流式用例另起一个回 SSE 的端点。
 *   - 正常响应：字段归一化、usage 保留、没有 usage 记为未知、`max_tokens` 进请求体。
 *   - 非法响应（全部必须报错，不许变成「空成功」）：空 `message`、`finish_reason` 与
 *     `tool_calls` 互相矛盾、重复 id、`content` 类型错或缺失、`tool_calls` 结构不全、
 *     `reasoning_content` 不是字符串、`length` / `content_filter` / 缺 `finish_reason`。
 *   - 取消：信号一到立刻中断，不等 120 秒超时。
 *   - 资源：JSON / SSE 字节上限、HTTP 详情有界、完成或坏 chunk 后主动关闭响应连接。
 *   - 流式：正文分片拼装、`onDelta` 逐段回调、`tool_calls` 按 index 合并、交错到达各归各的、
 *     `reasoning_content` 累积、截断与断流必须报错、坏 chunk 不静默跳过。
 *
 * 模块关系：依赖 `src/model/llm.ts`、`src/protocol/errors.ts` 与 Node 内置的 `node:http`，
 * 由 `npm test` 启动。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { ChatResponseError, ModelConnectionError, ModelHttpError } from "../src/protocol/errors.ts";
import { Llm } from "../src/model/llm.ts";

/** 起一个只会回固定 JSON 的假端点。 */
async function respondWith(payload) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function clientFor(url) {
  return new Llm({ baseUrl: url, apiKey: "test-key", model: "mock-model" });
}

/** 起一个回 SSE 的假端点；每项要么是对象（自动 JSON），要么是原始字符串。 */
async function respondWithStream(frames) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of frames) {
        response.write(`data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function streamingClient(url) {
  return new Llm({ baseUrl: url, apiKey: "test-key", model: "mock-model", stream: true });
}

/** 一个带 delta 的流式 chunk；finish_reason 只有最后一帧才有。 */
function streamDelta(delta, finishReason = null) {
  return { choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

const usageFrame = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } };

/** 保持响应连接打开，验证客户端会主动停止读取；清理不能依赖客户端超时。 */
async function respondWhileOpen(write) {
  let closed;
  const disconnected = new Promise((resolve) => { closed = resolve; });
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.on("close", () => closed(true));
      write(response);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    disconnected,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("SSE：同一事件的多条 data 行按换行拼接后再解析", async () => {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"index":0,\ndata: "delta":{"content":"multi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await streamingClient(`http://127.0.0.1:${server.address().port}/v1`).chat([], []);
    assert.equal(result.message.content, "multi");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("SSE：兼容 CR-only 与跨分片 CRLF 换行", async () => {
  for (const ending of ["\r", "\r\n"]) {
    const payload = `data: ${JSON.stringify(streamDelta({ content: "line-ending" }, "stop"))}${ending}${ending}data: [DONE]${ending}${ending}`;
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const split = payload.indexOf(ending) + 1;
        response.write(payload.slice(0, split));
        setTimeout(() => response.end(payload.slice(split)), 5);
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const result = await streamingClient(`http://127.0.0.1:${server.address().port}/v1`).chat([], []);
      assert.equal(result.message.content, "line-ending", `line ending ${JSON.stringify(ending)}`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
test("流式：DONE 结束读取，不处理结束标记之后的坏数据", async () => {
  const server = await respondWithStream([streamDelta({ content: "done" }, "stop"), "[DONE]", "{broken"]);
  try {
    assert.equal((await streamingClient(server.url).chat([], [])).message.content, "done");
  } finally { await server.close(); }
});

test("流式：收到 DONE 后主动关闭仍保持打开的响应连接", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(streamDelta({ content: "done" }, "stop"))}\n\ndata: [DONE]\n\n`);
  });
  try {
    const client = new Llm({ baseUrl: server.url, apiKey: "test", model: "mock", stream: true, timeoutMs: 1000 });
    assert.equal((await client.chat([], [])).message.content, "done");
    assert.equal(await server.disconnected, true);
  } finally { await server.close(); }
});

test("流式：坏 chunk 报错后立即关闭响应连接", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: {broken\n\n");
  });
  let timer;
  try {
    await assert.rejects(() => streamingClient(server.url).chat([], []), /stream chunk is not JSON/);
    const disconnected = await Promise.race([
      server.disconnected,
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1000); }),
    ]);
    assert.equal(disconnected, true, "解析失败不能留下仍在接收数据的连接");
  } finally { clearTimeout(timer); await server.close(); }
});

test("chat：HTTP 错误只读有界详情，不等服务端结束响应", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(401, { "content-type": "text/plain" });
    response.write("x".repeat(2000));
  });
  try {
    const client = new Llm({ baseUrl: server.url, apiKey: "test", model: "mock", timeoutMs: 1000 });
    await assert.rejects(() => client.chat([], []), (error) =>
      error instanceof ModelHttpError && error.status === 401 && error.message.endsWith("x".repeat(500)));
  } finally { await server.close(); }
});

test("chat：读取 JSON 响应时连接中断归类为网络错误并保留底层原因", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.flushHeaders();
    response.write('{"choices":[');
    setTimeout(() => response.destroy(), 25);
  });
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), (error) => {
      assert.ok(error instanceof ModelConnectionError);
      assert.equal(error.cause?.code, "UND_ERR_SOCKET");
      assert.match(error.message, /response body read failed/);
      return true;
    });
  } finally {
    await server.close();
  }
});

test("chat：非 JSON 响应归类为响应错误", async () => {
  const server = await respondWhileOpen((response) => { response.end("not JSON"); });
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), ChatResponseError);
  } finally { await server.close(); }
});

test("chat：无正文的 HTTP 错误仍保留 HTTP 状态码", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(304);
    response.end();
  });
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), (error) =>
      error instanceof ModelHttpError && error.status === 304 && error.message === "LLM HTTP 304: ");
  } finally {
    await server.close();
  }
});

test("chat：HTTP 错误正文中断仍保留状态，不能误当可重试的连接失败", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(401, { "content-type": "text/plain" });
    response.flushHeaders();
    response.write("denied");
    setTimeout(() => response.destroy(), 25);
  });
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), (error) =>
      error instanceof ModelHttpError && error.status === 401 && /response body read failed/.test(error.message));
  } finally { await server.close(); }
});

test("chat：超过 8 MiB 的 JSON 响应被拒绝", async () => {
  const server = await respondWith({
    choices: [{ message: { role: "assistant", content: "x".repeat(8_388_608) }, finish_reason: "stop" }],
  });
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), /response exceeds 8388608 bytes/);
  } finally { await server.close(); }
});

test("流式：累计响应字节超限时拒绝，注释和未换行内容也计入上限", async () => {
  const server = await respondWhileOpen((response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(streamDelta({ content: "done" }, "stop"))}\n\n:${"x".repeat(8_388_608)}`);
  });
  try {
    await assert.rejects(() => streamingClient(server.url).chat([], []), (error) =>
      error instanceof ChatResponseError && error.code === "invalid_response" && /response exceeds 8388608 bytes/.test(error.message));
  } finally { await server.close(); }
});

/** 用一条 message（外加默认的 finish_reason）跑一次 chat。 */
async function chatWith(message, finishReason = "stop", usage) {
  const payload = {
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage === undefined ? {} : { usage }),
  };
  const server = await respondWith(payload);
  try {
    return await clientFor(server.url).chat([], []);
  } finally {
    await server.close();
  }
}

/** 同上，但期望抛错。 */
async function expectReject(message, pattern, finishReason = "stop") {
  const payload = { choices: [{ index: 0, message, finish_reason: finishReason }] };
  const server = await respondWith(payload);
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), pattern);
  } finally {
    await server.close();
  }
}

test("chat：合法响应被归一化，只保留协议字段", async () => {
  const { message } = await chatWith(
    {
      role: "assistant",
      content: null,
      reasoning_content: "先看文件。",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a"}' },
          extra: "厂商私有字段",
        },
      ],
      annotations: [{ type: "url_citation", url: "https://example.com" }],
    },
    // 带工具调用时，finish_reason 必须是 tool_calls；stop 会被一致性校验拒绝。
    "tool_calls",
  );

  assert.deepEqual(message, {
    role: "assistant",
    content: "",
    tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
    reasoning_content: "先看文件。",
  });
});

test("chat：保留 usage，字段原样归一化", async () => {
  const payload = {
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 11, completion_tokens: 7, total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 4 }, cache_hit_tokens: 0,
    },
  };
  const server = await respondWith(payload);
  try {
    const result = await clientFor(server.url).chat([], []);
    assert.deepEqual(result.usage, {
      prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cached_prompt_tokens: 4,
    });
  } finally {
    await server.close();
  }
});

test("chat：缓存 Token 支持 OpenAI 兼容字段和厂商缓存命中字段", async () => {
  const nested = await chatWith(
    { role: "assistant", content: "ok" },
    "stop",
    { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22, prompt_tokens_details: { cached_tokens: 7 } },
  );
  assert.equal(nested.usage.cached_prompt_tokens, 7);

  const provider = await chatWith(
    { role: "assistant", content: "ok" },
    "stop",
    { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22, prompt_cache_hit_tokens: 9 },
  );
  assert.equal(provider.usage.cached_prompt_tokens, 9);

  const fallback = await chatWith(
    { role: "assistant", content: "ok" },
    "stop",
    { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22, prompt_tokens_details: {}, prompt_cache_hit_tokens: 6 },
  );
  assert.equal(fallback.usage.cached_prompt_tokens, 6);
});

test("chat：缓存 Token 字段存在但类型错误必须拒绝", async () => {
  const payload = {
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 10, completion_tokens: 1, total_tokens: 11,
      prompt_tokens_details: { cached_tokens: "4" },
    },
  };
  const server = await respondWith(payload);
  try {
    await assert.rejects(
      () => clientFor(server.url).chat([], []),
      /usage\.cached_tokens must be a non-negative integer/,
    );
  } finally {
    await server.close();
  }
});

test("chat：缓存 Token 不能大于输入 Token", async () => {
  await assert.rejects(
    () => chatWith(
      { role: "assistant", content: "ok" },
      "stop",
      { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, prompt_tokens_details: { cached_tokens: 12 } },
    ),
    /usage\.cached_tokens cannot exceed usage\.prompt_tokens/,
  );
});

test("chat：没有 usage 时是未知，不是 0", async () => {
  const { usage } = await chatWith({ role: "assistant", content: "ok" });

  assert.equal(usage, undefined);
});

test("chat：usage 字段类型不对必须报错（不能悄悄当成未知）", async () => {
  const payload = {
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1.5, completion_tokens: 2, total_tokens: 3 },
  };
  const server = await respondWith(payload);
  try {
    await assert.rejects(
      () => clientFor(server.url).chat([], []),
      /usage\.prompt_tokens must be a non-negative integer/,
    );
  } finally {
    await server.close();
  }
});

test("chat：请求体带上单次输出上限 max_tokens", async () => {
  const server = await respondWith({
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  });
  try {
    const client = new Llm({
      baseUrl: server.url,
      apiKey: "test-key",
      model: "mock-model",
      maxOutputTokens: 1234,
    });
    await client.chat([], []);

    assert.equal(server.requests[0].max_tokens, 1234);
  } finally {
    await server.close();
  }
});

test("chat：单次请求的 maxOutputTokens 覆盖实例默认值，不传时仍用实例值", async () => {
  const server = await respondWith({
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  });
  try {
    const client = new Llm({
      baseUrl: server.url,
      apiKey: "test-key",
      model: "mock-model",
      maxOutputTokens: 1111,
    });
    await client.chat([], [], { maxOutputTokens: 2222 });
    await client.chat([], []);

    assert.equal(server.requests[0].max_tokens, 2222);
    assert.equal(server.requests[1].max_tokens, 1111);
  } finally {
    await server.close();
  }
});

test("chat：单次请求的 signal 立刻中断自己，普通请求不受影响", async () => {
  // 第一条请求永远不回响应；第二条正常回复。只有 abort 能让第一条结束。
  let received = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      received++;
      if (received === 1) return;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new Llm({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "test-key",
    model: "mock-model",
    timeoutMs: 60_000,
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("per-call timeout")), 50);

  try {
    const started = Date.now();
    await assert.rejects(
      () => client.chat([], [], { signal: controller.signal }),
      (error) => error.name === "AbortError" || /abort|timeout/i.test(error.message),
    );
    assert.ok(Date.now() - started < 5_000, "单次取消应该马上生效");

    // 同一个客户端、同一个连接池，下一次普通请求照常完成。
    const result = await client.chat([], []);
    assert.equal(result.message.content, "ok");
    assert.equal(received, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("chat：message 是空对象时必须报错，不能变成空成功", async () => {
  await expectReject({}, /choices\[0\]\.message\.role must be "assistant"/);
});

test("chat：finish_reason=stop 却带工具调用必须拒绝", async () => {
  await expectReject(
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    /finish_reason "stop" must not include tool_calls/,
    "stop",
  );
});

test("chat：finish_reason=tool_calls 却没有工具调用必须拒绝", async () => {
  await expectReject(
    { role: "assistant", content: "done", tool_calls: [] },
    /finish_reason "tool_calls" requires a non-empty tool_calls array/,
    "tool_calls",
  );
});

test("chat：同一批工具调用出现重复 id 必须拒绝", async () => {
  await expectReject(
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "same", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "same", type: "function", function: { name: "read", arguments: "{}" } },
      ],
    },
    /tool_calls\[1\]\.id duplicates "same"/,
    "tool_calls",
  );
});

test("chat：stop 带空 tool_calls 数组按「没有工具调用」处理", async () => {
  const { message } = await chatWith({ role: "assistant", content: "ok", tool_calls: [] }, "stop");

  assert.equal(message.tool_calls, undefined);
});

test("chat：响应形状不合法时，已返回的 usage 随错误带出", async () => {
  const payload = {
    choices: [{ index: 0, message: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
  };
  const server = await respondWith(payload);
  try {
    await assert.rejects(
      () => clientFor(server.url).chat([], []),
      (error) => {
        assert.ok(error instanceof ChatResponseError);
        assert.deepEqual(error.usage, { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 });
        assert.match(error.message, /choices\[0\]\.message\.role must be "assistant"/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test("chat：content 类型不对必须报错", async () => {
  await expectReject({ role: "assistant", content: 42 }, /content must be a string or null/);
});

test("chat：content 字段缺失也必须报错（和 null 不是一回事）", async () => {
  await expectReject({ role: "assistant" }, /content must be a string or null/);
});

test("chat：tool_calls 不是数组必须报错", async () => {
  await expectReject({ role: "assistant", content: "", tool_calls: {} }, /tool_calls must be an array/);
});

test("chat：tool_call 结构不完整必须报错", async () => {
  await expectReject(
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read" } }],
    },
    /tool_calls\[0\]\.function\.arguments must be a string/,
  );
});

test("chat：reasoning_content 不是字符串必须报错", async () => {
  await expectReject(
    { role: "assistant", content: "", reasoning_content: 1 },
    /reasoning_content must be a string/,
  );
});

test("chat：finish_reason = length 必须报错（输出被截断）", async () => {
  await expectReject(
    { role: "assistant", content: "写了一半" },
    /finish_reason "length": the response was truncated/,
    "length",
  );
});

test("chat：finish_reason = content_filter 必须报错", async () => {
  await expectReject(
    { role: "assistant", content: null },
    /finish_reason "content_filter": the response was filtered/,
    "content_filter",
  );
});

test("chat：缺 finish_reason 也要报错（不能靠猜）", async () => {
  const payload = { choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] };
  const server = await respondWith(payload);
  try {
    await assert.rejects(() => clientFor(server.url).chat([], []), /unexpected finish_reason undefined/);
  } finally {
    await server.close();
  }
});

test("chat：取消信号立刻中断请求，不必等 120 秒超时", async () => {
  // 这个端点永远不回响应：只有 abort 能让请求结束。
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const controller = new AbortController();
  const client = new Llm({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "test-key",
    model: "mock-model",
    timeoutMs: 60_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error("user interrupt")), 50);

  const started = Date.now();
  try {
    await assert.rejects(
      () => client.chat([], []),
      (error) => error.name === "AbortError" || /abort|interrupt/i.test(error.message),
    );
    assert.ok(Date.now() - started < 5_000, "取消应该马上生效");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("chat：单次请求自带的 signal 也能中断请求，不必依赖客户端构造时的信号", async () => {
  // 端点永远不回响应：只有请求级 abort 能让它结束。
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const perRequest = new AbortController();
  // 客户端本身没有 Session 信号：这次取消只可能来自 ChatOptions.signal。
  const client = new Llm({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "test-key",
    model: "mock-model",
    timeoutMs: 60_000,
  });
  setTimeout(() => perRequest.abort(new Error("cancel this run only")), 50);

  const started = Date.now();
  try {
    await assert.rejects(
      () => client.chat([], [], { signal: perRequest.signal }),
      (error) => error.name === "AbortError" || /abort|cancel/i.test(error.message),
    );
    assert.ok(Date.now() - started < 5_000, "请求级取消应该马上生效");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("流式：正文分片拼成完整消息，onDelta 逐段回调，usage 保留", async () => {
  const server = await respondWithStream([
    streamDelta({ role: "assistant", content: "Hel" }),
    streamDelta({ content: "lo" }),
    streamDelta({}, "stop"),
    usageFrame,
  ]);
  try {
    const seen = [];
    const result = await streamingClient(server.url).chat([], [], {
      onDelta: (text) => seen.push(text),
    });

    assert.equal(result.message.role, "assistant");
    assert.equal(result.message.content, "Hello");
    assert.deepEqual(seen, ["Hel", "lo"], "增量只用于显示，拼装以完整消息为准");
    assert.deepEqual(result.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
    // 请求体必须声明流式，并显式要 usage —— 不然最后一方块就没有账单。
    assert.equal(server.requests[0].stream, true);
    assert.deepEqual(server.requests[0].stream_options, { include_usage: true });
  } finally {
    await server.close();
  }
});

test("流式：tool_calls 按 index 合并，id/name/arguments 分片拼装", async () => {
  const server = await respondWithStream([
    streamDelta({
      role: "assistant",
      tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "" } }],
    }),
    streamDelta({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
    streamDelta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }),
    streamDelta({}, "tool_calls"),
  ]);
  try {
    const result = await streamingClient(server.url).chat([], []);
    assert.equal(result.message.content, "");
    assert.deepEqual(result.message.tool_calls, [
      { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } },
    ]);
  } finally {
    await server.close();
  }
});

test("流式：两个工具调用交错到达时，按 index 各归各的", async () => {
  const server = await respondWithStream([
    streamDelta({
      tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "one", arguments: "{}" } }],
    }),
    streamDelta({
      tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "two", arguments: "{}" } }],
    }),
    streamDelta({}, "tool_calls"),
  ]);
  try {
    const result = await streamingClient(server.url).chat([], []);
    assert.deepEqual(
      result.message.tool_calls.map((call) => call.id),
      ["a", "b"],
    );
  } finally {
    await server.close();
  }
});

test("流式：reasoning_content 也会累积，并跟着消息回传", async () => {
  const server = await respondWithStream([
    streamDelta({ role: "assistant", reasoning_content: "先想" }),
    streamDelta({ reasoning_content: "一下" }),
    streamDelta({ content: "done" }),
    streamDelta({}, "stop"),
  ]);
  try {
    const result = await streamingClient(server.url).chat([], []);
    assert.equal(result.message.reasoning_content, "先想一下");
    assert.equal(result.message.content, "done");
  } finally {
    await server.close();
  }
});

test("流式：finish_reason=length 说明被截断，必须报错", async () => {
  const server = await respondWithStream([streamDelta({ content: "half" }, "length")]);
  try {
    await assert.rejects(() => streamingClient(server.url).chat([], []), /truncated/);
  } finally {
    await server.close();
  }
});

test("流式：连接断了、没有 finish_reason 时不能当成完整回复", async () => {
  const server = await respondWithStream([streamDelta({ content: "half" })]);
  try {
    await assert.rejects(
      () => streamingClient(server.url).chat([], []),
      (error) => error instanceof ChatResponseError &&
        error.code === "stream_incomplete" &&
        /stream ended before the model finished/.test(error.message),
    );
  } finally {
    await server.close();
  }
});

test("流式：坏 chunk 直接报错，不能悄悄跳过", async () => {
  const server = await respondWithStream(["{not json"]);
  try {
    await assert.rejects(() => streamingClient(server.url).chat([], []), /stream chunk is not JSON/);
  } finally {
    await server.close();
  }
});

test("流式：显式声明非 assistant 角色必须拒绝，不能伪造角色", async () => {
  const server = await respondWithStream([streamDelta({ role: "user", content: "forged" }, "stop")]);
  try {
    await assert.rejects(() => streamingClient(server.url).chat([], []), /delta.role must be "assistant"/);
  } finally { await server.close(); }
});

test("流式：完成原因不能在后续帧改写，截断不能被覆盖成成功", async () => {
  const server = await respondWithStream([
    streamDelta({ content: "half" }, "length"),
    streamDelta({}, "stop"),
  ]);
  try {
    await assert.rejects(() => streamingClient(server.url).chat([], []), /finish_reason changed mid-stream/);
  } finally { await server.close(); }
});
