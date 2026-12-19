/**
 * 文件目的：守住取消这条链 —— Session → Run → 单次工具调用。
 *
 * 为什么单独一个文件：取消的失败方式全是「看起来停了」，而不是报错。它可能
 * 在取消后又启动了一个工具、把已经发生的修改说成没跑、或者让 Session 永久报废、
 * 再也不能开始下一轮。这些都不会在单工具测试里露出来。
 *
 * 覆盖：
 *   - Run 级取消（`cancelRun`）：停止准入、保留真实结果、补齐 not run、Run 之后同一 Agent 还能再跑。
 *   - Session 级取消：子信号跟着取消，整轮结束，但 Run 之前与之后的状态不被污染。
 *   - 每次 Run 拿到的工具信号是各自的子信号，不是 Session 信号本身。
 *   - 工具级信号真的传进了 Workspace：只取消这一次调用也能停掉前台 shell 的进程树。
 *   - 子 Agent：`run_subagent` 把调用信号交给执行器，父 Agent 取消后子 Agent 也能看到。
 *
 * 模块关系：依赖 `src/core/agent.ts`、`src/core/tool-registry.ts`、`src/tools/workspace.ts`、
 * `src/tools/subagent.ts`、`src/protocol/errors.ts`、`test/support/harness.mjs` 与 `node:test`。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { Workspace } from "../src/tools/workspace.ts";
import { createSubagentTool } from "../src/tools/subagent.ts";
import { createScriptedChat, finalReply, withWorkspace } from "./support/harness.mjs";

/** 一次线上调用。 */
function call(id, name = "probe", args = {}) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/** 可并发声明的假工具；`run` 自己决定怎么响应信号。 */
function tool(name, run, { concurrencySafe = false } = {}) {
  return {
    name,
    description: `probe tool ${name}`,
    parameters: { type: "object", properties: {} },
    ...(concurrencySafe ? { concurrencySafe: true } : {}),
    run,
  };
}

/** 一个「一直跑，直到自己的信号被取消」的工具：验证取消真的传到了工具手里。 */
function untilCancelled() {
  let observed;
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  return {
    ready,
    get observed() { return observed; },
    run: async (_args, context) => {
      observed = context.signal;
      entered();
      while (!context.signal.aborted) await new Promise((done) => setTimeout(done, 5));
      return "stopped by its own signal";
    },
  };
}

test("Run 级取消：工具信号被取消、真实结果保留、Run 抛 cancelled", async () => {
  const worker = untilCancelled();
  const controller = new AbortController();
  const registry = new ToolRegistry([tool("probe", worker.run)]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, signal: controller.signal });

  const running = agent.run("go");
  await worker.ready;
  assert.equal(agent.cancelRun("user stopped this run"), true);
  await assert.rejects(running, /cancelled/);

  // 已经跑起来的那次保留真实结果；没启动的补 not run；配对必须完整。
  assert.equal(worker.observed.aborted, true);
  const assistant = agent.transcript.find((message) => message.role === "assistant" && message.tool_calls?.length > 0);
  const results = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(results.map((message) => message.tool_call_id), ["a", "b"]);
  assert.equal(results[0].content, "stopped by its own signal");
  assert.match(results[1].content, /not run: task cancelled/);
  assert.equal(agent.stats.toolCalls, 1, "没启动的调用不占工具额度");

  // 关键：只取消了 Run，Session 信号没被污染，同一个 Agent 还能跑下一轮。
  assert.equal(controller.signal.aborted, false);
  const reply = await agent.run("again");
  assert.equal(reply.content, "done");
  assert.equal(agent.cancelRun(), false, "没有在跑的 Run 时取消是空操作");
});

test("Run 级取消：等待队列里的调用不再启动", async () => {
  const first = untilCancelled();
  let secondRan = 0;
  const registry = new ToolRegistry([
    tool("probe", first.run),
    tool("later", async () => {
      secondRan++;
      return "should not run";
    }),
  ]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a", "probe"), call("b", "later")] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, maxToolConcurrency: 1 });

  const running = agent.run("go");
  await first.ready;
  agent.cancelRun("stop");
  await assert.rejects(running, /cancelled/);

  assert.equal(secondRan, 0, "取消之后不许再启动新的工具");
  const results = agent.transcript.filter((message) => message.role === "tool");
  assert.equal(results.length, 2, "两个调用都要有结果");
  assert.match(results[1].content, /not run: task cancelled/);
  assert.equal(agent.stats.toolCalls, 1);
});

test("Run 级取消：全部工具已启动后取消，批次标 cancelled 且真实结果与配对都保留", async () => {
  const gate = (() => {
    let release;
    const opened = new Promise((resolve) => { release = resolve; });
    return { opened, release };
  })();
  const started = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      started.push(context.callId);
      await gate.opened;
      return `done-${context.callId}`;
    }, { concurrencySafe: true }),
  ]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, maxToolConcurrency: 2 });

  const running = agent.run("go");
  while (started.length < 2) await new Promise((done) => setTimeout(done, 5));
  // 两个工具都已经进入 Registry，取消只能在它们运行中到达：这一批必须标成 cancelled，
  // 但已经产生的真实结果一条都不能丢，也不能让 Run 误以为批次正常完成。
  assert.equal(agent.cancelRun("stop after both started"), true);
  gate.release();
  await assert.rejects(running, /cancelled/);

  const assistant = agent.transcript.find((message) => message.role === "assistant" && message.tool_calls?.length > 0);
  const results = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(results.map((message) => message.tool_call_id), assistant.tool_calls.map((item) => item.id));
  assert.deepEqual(results.map((message) => message.content), ["done-a", "done-b"]);
  assert.equal(agent.stats.toolCalls, 2, "真正执行过的调用仍然要计数");
});

test("Session 级取消：仍然沿子信号传到工具，并且整轮结束", async () => {
  const worker = untilCancelled();
  const controller = new AbortController();
  const registry = new ToolRegistry([tool("probe", worker.run)]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a")] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, signal: controller.signal });

  const running = agent.run("go");
  await worker.ready;
  controller.abort("process is going down");
  await assert.rejects(running, /cancelled/);
  assert.equal(worker.observed.aborted, true);
  assert.equal(agent.transcript.filter((message) => message.role === "tool").length, 1);
});

test("取消链：每次 Run 的工具信号都是新的子信号，不是 Session 信号本身", async () => {
  const controller = new AbortController();
  const signals = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      signals.push(context.signal);
      return "ok";
    }),
  ]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a")] },
    finalReply("one"),
    { role: "assistant", content: null, tool_calls: [call("b")] },
    finalReply("two"),
  ]);
  const agent = new Agent({ llm, tools: registry, signal: controller.signal });

  assert.equal((await agent.run("first")).content, "one");
  assert.equal((await agent.run("second")).content, "two");

  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], controller.signal);
  assert.notEqual(signals[0], signals[1], "两个 Run 必须有各自的信号边界");
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, false);
});

test("工具级取消：调用自己的信号能停掉前台 shell 的进程树", async () => {
  await withWorkspace(async (root) => {
    // 工作区没有 Session 信号：这次取消只可能来自「调用级信号」这条通路。
    const workspace = new Workspace({ root, timeoutMs: 30_000 });
    const perCall = new AbortController();
    const marker = path.join(root, "marker.txt");

    setTimeout(() => perCall.abort(new Error("cancel this call only")), 300);
    const started = Date.now();
    const result = await workspace.run(
      `node -e "setTimeout(() => require('node:fs').writeFileSync('marker.txt', 'x'), 900)"`,
      { signal: perCall.signal },
    );
    const elapsed = Date.now() - started;

    assert.match(result, /^cancelled by signal/);
    assert.ok(elapsed < 5_000, `调用级取消应该很快返回，实际 ${elapsed}ms`);
    await new Promise((done) => setTimeout(done, 1_200));
    assert.equal(existsSync(marker), false, "取消后孙进程仍在运行");
  });
});

test("子 Agent：run_subagent 把调用信号交给执行器，父级取消后子执行器也能看到", async () => {
  const controller = new AbortController();
  let childSignal;
  const registry = new ToolRegistry([
    createSubagentTool(async (request, signal) => {
      childSignal = signal;
      // 子执行器一直等到父级信号取消，模拟「子 Agent 还在跑时被叫停」。
      while (!signal.aborted) await new Promise((done) => setTimeout(done, 5));
      return { status: "cancelled", reason: "parent cancelled", stats: {
        mode: request.mode, requests: 0, toolCalls: 0, tokens: 0, unknownUsage: 0, budgetExceeded: false,
      } };
    }),
  ]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("s", "run_subagent", { task: "look around" })] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, signal: controller.signal });

  const running = agent.run("delegate");
  while (childSignal === undefined) await new Promise((done) => setTimeout(done, 5));

  // 父级取消必须能传到子执行器手里；否则子 Agent 会继续改文件。
  controller.abort("stop everything");
  await assert.rejects(running, /cancelled/);
  assert.equal(childSignal.aborted, true);
});

test("取消：观察者在开始回调里取消时，这次调用不计入工具额度", async () => {
  const controller = new AbortController();
  let ran = 0;
  const registry = new ToolRegistry([
    tool("probe", async () => {
      ran++;
      return "should not run";
    }),
  ]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
    finalReply("done"),
  ]);
  const agent = new Agent({
    llm,
    tools: registry,
    signal: controller.signal,
    // 这正是「onToolCall 里按了停止」：调用已经宣布开始，但工具体一次都没进入。
    onToolCall: () => controller.abort("user stopped inside the observer"),
  });

  await assert.rejects(agent.run("go"), /cancelled/);

  assert.equal(ran, 0, "工具体一次都不该进入");
  assert.equal(agent.stats.toolCalls, 0, "没真正执行的调用不占工具额度");
  const results = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(results.map((message) => message.tool_call_id), ["a", "b"], "配对必须完整");
  assert.ok(results.every((message) => /not run: task cancelled/.test(message.content)));
});
