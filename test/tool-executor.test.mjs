import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolExecutor } from "../src/core/tool-executor.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { ToolHooks } from "../src/core/tool-hooks.ts";
import { ProcessCleanupError } from "../src/protocol/errors.ts";
import { createScriptedChat, finalReply } from "./support/harness.mjs";

function call(id) {
  return { id, type: "function", function: { name: "probe", arguments: "{}" } };
}
function probe(run) {
  return { name: "probe", description: "probe", parameters: { type: "object" }, run };
}
function recorder(events) {
  return {
    beforeCall: (c) => events.push("start:" + c.id),
    onResult: (c, result, fault) => events.push(["result", c.id, result.content, fault]),
  };
}

test("执行器基础：串行启动和按序结算，调用上下文传到工具", async () => {
  const events = [];
  const controller = new AbortController();
  const registry = new ToolRegistry([probe(async (_args, context) => {
    assert.equal(context.signal, controller.signal);
    events.push("run:" + context.callId);
    return context.callId;
  })]);
  const result = await new ToolExecutor(registry).executeBatch(
    [call("a"), call("b")], recorder(events), controller.signal);
  assert.deepEqual(events, [
    "start:a", "run:a", ["result", "a", "a", false],
    "start:b", "run:b", ["result", "b", "b", false],
  ]);
  assert.deepEqual(result.results.map((r) => r.content), ["a", "b"]);
});

test("执行器基础：进程清理未确认时结算真实失败，不再启动后续调用", async () => {
  const events = [];
  const registry = new ToolRegistry([probe(async () => {
    throw new ProcessCleanupError("cleanup unverified");
  })]);
  const result = await new ToolExecutor(registry).executeBatch([call("a"), call("b")], recorder(events));
  assert.equal(result.cleanupUnverifiedAt, 0);
  assert.equal(result.results[0].isError, true);
  assert.deepEqual(events, ["start:a", ["result", "a", "ERROR: cleanup unverified", true]]);
});

test("取消：前置 Hook 等待中取消，禁止后续 Hook 和实际工具启动", async () => {
  const controller = new AbortController();
  let entered;
  let release;
  const ready = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let later = 0;
  let ran = 0;
  const registry = new ToolRegistry([probe(async () => { ran++; return "ok"; })],
    new ToolHooks({ preToolUse: [
      async () => { entered(); await blocked; },
      () => { later++; },
    ] }));
  const execution = registry.executeWithStatus(call("a"), controller.signal);
  await ready;
  controller.abort();
  release();
  assert.deepEqual(await execution, { content: "ERROR: not run: task cancelled", isError: true });
  assert.equal(later, 0);
  assert.equal(ran, 0);
});

test("取消：进入 Registry 前已取消，不执行 Hook 或工具", async () => {
  const controller = new AbortController();
  let ran = 0;
  const registry = new ToolRegistry([probe(async () => { ran++; return "ok"; })],
    new ToolHooks({ preToolUse: [() => { ran++; }] }));
  controller.abort();
  assert.equal((await registry.executeWithStatus(call("a"), controller.signal)).isError, true);
  assert.equal(ran, 0);
});

test("Agent 集成：前置 Hook 取消后补齐所有结果，不启动后续调用", async () => {
  const controller = new AbortController();
  let ran = 0;
  const registry = new ToolRegistry([probe(async () => { ran++; return "ok"; })],
    new ToolHooks({ preToolUse: [async () => { controller.abort("user stopped"); }] }));
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, signal: controller.signal });
  await assert.rejects(agent.run("test"), /cancelled/);
  assert.equal(ran, 0);
  assert.equal(llm.requests.length, 1);
  const results = agent.transcript.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => m.tool_call_id), ["a", "b"]);
  assert.ok(results.every(m => m.content.includes("not run")));
  assert.equal(agent.stats.toolCalls, 1);
});
