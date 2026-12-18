/**
 * 文件目的：守住「流式增量只是显示，执行必须等整条响应确认」这条边界，
 * 以及「一批没收敛之前不许发下一次模型请求」。
 *
 * 为什么单独一个文件：这两件事都是跨层的 —— 模型层负责拼装，Agent 层负责准入。
 * 任何一层「顺手提前」一点点，都会造成「工具跑了但模型没看见结果」的副作用，
 * 而这种错误在单层测试里完全看不出来。当前协议是 chat/completions 兼容流，
 * 它只有增量与整轮结束语义，没有「单次调用已完成」的保证，所以真实提前执行保持禁用
 * （设计文档第 5 节的硬门槛）。
 *
 * 模块关系：依赖 `src/core/agent.ts`、`src/core/tool-registry.ts`、
 * `test/support/harness.mjs` 与 `node:test`。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { finalReply } from "./support/harness.mjs";

function call(id, name = "probe") {
  return { id, type: "function", function: { name, arguments: "{}" } };
}

/** 一个「已经能解析、但流还没结束」的 tool_calls 增量：标准模式也绝不能据此执行。 */
const COMPLETE_LOOKING_DELTA = '[{"index":0,"id":"a","type":"function","function":{"name":"probe","arguments":"{}"}}]';

test("流式边界：增量里已经有可解析的完整 tool_call，也不提前执行", async () => {
  const events = [];
  const tools = new ToolRegistry([{
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    run: async () => {
      events.push("tool");
      return "ok";
    },
  }]);
  let turn = 0;
  const llm = {
    requests: [],
    async chat(messages, _tools, options) {
      this.requests.push(structuredClone(messages));
      events.push("request");
      if (turn++ === 0) {
        // 模拟 SSE 增量：先交出「看起来完整」的那一段，再结束整轮。
        options?.onDelta?.(COMPLETE_LOOKING_DELTA);
        events.push("delta");
        return { message: { role: "assistant", content: null, tool_calls: [call("a")] } };
      }
      return { message: finalReply("done") };
    },
  };
  const agent = new Agent({ llm, tools, onDelta: () => events.push("onDelta") });

  assert.equal((await agent.run("go")).content, "done");

  // 顺序说明一切：请求 → 增量（只显示）→ 工具执行。增量之后、返回值之前没有执行点。
  assert.deepEqual(events, ["request", "onDelta", "delta", "tool", "request"]);
  assert.equal(llm.requests.length, 2);
});

test("批次收敛：第一个工具还在跑时，不会发出下一次模型请求", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let requestsWhileRunning;
  const tools = new ToolRegistry([
    {
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: {} },
      concurrencySafe: true,
      run: async () => {
        // 这一刻模型请求数必须还是 1：整批没收敛就不许进入下一轮。
        requestsWhileRunning = llm.requests.length;
        await gate;
        return "ok";
      },
    },
  ]);
  let turn = 0;
  const llm = {
    requests: [],
    async chat(messages) {
      this.requests.push(structuredClone(messages));
      if (turn++ === 0) {
        return { message: { role: "assistant", content: null, tool_calls: [call("a"), call("b")] } };
      }
      return { message: finalReply("done") };
    },
  };
  const agent = new Agent({ llm, tools });

  const running = agent.run("go");
  while (requestsWhileRunning === undefined) await new Promise((done) => setTimeout(done, 5));
  assert.equal(requestsWhileRunning, 1, "批次没收敛前不许发下一次请求");
  release();
  assert.equal((await running).content, "done");
  assert.equal(llm.requests.length, 2);

  // 两条结果都在下一次请求之前落进 Transcript，且顺序与模型给出的调用顺序一致。
  const secondRequest = llm.requests[1];
  const toolMessages = secondRequest.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ["a", "b"]);
});
