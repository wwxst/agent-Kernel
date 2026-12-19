/**
 * 文件目的：测工具执行的三个 Hook 事件 —— 它们存在的理由是「所有工具自动经过、Hook 坏了也不影响工具」，
 * 所以两件事必须在这里钉死：每个事件在什么时候触发、Hook 自己出事时工具结果还能不能保持原样。
 *
 * 文件职责：`ToolRegistry.execute` 这处缝上的 Hook 行为，外加一次真实 Run 的集成检查。
 * 不测具体工具实现（`workspace.test.mjs`）、不测参数校验本身（`tool-registry.test.mjs`）。
 *
 * 内容目录：
 *   - 基本顺序：成功时 Pre → Post；失败时 Pre → PostToolUseFailure；多个 Hook 按登记顺序；异步 Hook 被等待。
 *   - 上下文：拿到工具名、参数、结果、原始错误与 `thrown` 标记；拿到的是副本，改不动真实调用。
 *   - 阻止：返回 `{ block }` 后工具不执行、结果是带原因的 `ERROR` 文本、后面的前置 Hook 不再跑；
 *     原因写空、写 `false` 时怎么判定。
 *   - 故障隔离：Hook 同步抛错、返回 rejected Promise、决定字段 getter 抛错、上下文复制失败、工具也失败时，
 *     结果与错误文本都不变，只记失败次数。
 *   - 边界：未知工具、坏 JSON、参数不合法不触发任何事件；`ProcessCleanupError` 先通知再照旧抛出；
 *     没有登记 Hook 时行为与以前一致。
 *   - 接入面：九个内置工具全部经过同一个入口；一次完整 `Agent.run` 的 Transcript 不受 Hook 影响。
 *   - 真实 shell：非零退出只走 `PostToolUseFailure`，错误消息就是未改动的结果原文；成功只走 `PostToolUse`。
 *
 * 模块关系：依赖 `src/core/tool-hooks.ts`、`src/core/tool-registry.ts`、`src/tools/workspace.ts`、
 * `src/protocol/errors.ts`、`test/support/harness.mjs` 与 `node:test`，由 `npm test` 启动。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolHooks } from "../src/core/tool-hooks.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { ProcessCleanupError } from "../src/protocol/errors.ts";
import { Workspace, createWorkspaceTools } from "../src/tools/workspace.ts";
import { callTool, createScriptedChat, echoTool, finalReply, withWorkspace } from "./support/harness.mjs";

/** 构造一次工具调用（ToolCall 的线上形状）。 */
function call(name, args = {}, id = "call_1") {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

test("安全性：前置 Hook 的决定读取异常时 fail-closed，不执行工具或后续 Hook", async () => {
  let ran = false;
  let later = false;
  const hooks = new ToolHooks({ preToolUse: [
    () => ({ get block() { throw new Error("bad decision"); } }),
    () => { later = true; },
  ] });
  const registry = new ToolRegistry([{
    ...echoTool(), run: async () => { ran = true; return "should not run"; },
  }], hooks);
  assert.equal(await registry.execute(call("echo", { value: "hi" })),
    'ERROR: tool "echo" blocked by hook: pre-tool hook failed; execution blocked');
  assert.equal(ran, false);
  assert.equal(later, false);
  assert.equal(hooks.failureCount, 1);
});

/** 一个总是失败的假工具，用来验证失败事件。 */
function failingTool(message = "disk on fire") {
  return {
    name: "boom",
    description: "Always fails.",
    parameters: { type: "object", properties: {} },
    run: async () => {
      throw new Error(message);
    },
  };
}

test("成功：Pre 在工具执行前、Post 在之后，各触发一次并拿到结果", async () => {
  const events = [];
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [(context) => {
      events.push(["pre", context.call.function.name, context.args.value]);
    }],
    postToolUse: [(context) => {
      events.push(["post", context.call.function.name, context.result]);
    }],
  }));

  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.equal(result, "echo hi");
  assert.deepEqual(events, [["pre", "echo", "hi"], ["post", "echo", "echo hi"]]);
});

test("失败：Pre 之后触发 PostToolUseFailure，拿到的是原始错误对象", async () => {
  const events = [];
  let failureContext;
  const registry = new ToolRegistry([failingTool()], new ToolHooks({
    preToolUse: [() => {
      events.push("pre");
    }],
    postToolUse: [() => {
      events.push("post");
    }],
    postToolUseFailure: [(context) => {
      events.push("failure");
      failureContext = context;
    }],
  }));

  const result = await registry.execute(call("boom"));

  assert.equal(result, "ERROR: disk on fire");
  assert.deepEqual(events, ["pre", "failure"], "失败时不该触发 PostToolUse");
  // Hook 的异常会被有意隔离；断言放在回调外，否则上下文错了也可能被当作 Hook 故障吞掉。
  assert.ok(failureContext.error instanceof Error);
  assert.equal(failureContext.error.message, "disk on fire");
  assert.equal(failureContext.thrown, true, "工具抛错时 thrown 必须是 true");
  assert.equal(failureContext.call.function.name, "boom");
});

test("多个 Hook 按登记顺序执行：先登记的先跑", async () => {
  const order = [];
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [
      () => {
        order.push("pre-1");
      },
      () => {
        order.push("pre-2");
      },
    ],
    postToolUse: [
      () => {
        order.push("post-1");
      },
      () => {
        order.push("post-2");
      },
    ],
  }));

  await registry.execute(call("echo", { value: "hi" }));

  assert.deepEqual(order, ["pre-1", "pre-2", "post-1", "post-2"]);
});

test("异步 Hook 会被等待：慢 Hook 跑完才轮到下一个", async () => {
  const order = [];
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("slow");
      },
      () => {
        order.push("fast");
      },
    ],
    postToolUse: [async () => {
      await Promise.resolve();
      order.push("post");
    }],
  }));

  await registry.execute(call("echo", { value: "hi" }));

  assert.deepEqual(order, ["slow", "fast", "post"]);
});

test("PreToolUse 返回 block：工具不执行，结果是带原因的 ERROR 文本", async () => {
  let ran = false;
  const registry = new ToolRegistry([{
    name: "echo",
    description: "Runs only if nothing blocks it.",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    run: async () => {
      ran = true;
      return "echo hi";
    },
  }], new ToolHooks({
    preToolUse: [() => ({ block: "this command is not allowed here" })],
  }));

  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.equal(result, 'ERROR: tool "echo" blocked by hook: this command is not allowed here');
  assert.equal(ran, false, "被拦下的调用不能真的执行");
});

test("阻止后整条链停下：后面的前置 Hook 与两个后置事件都不触发", async () => {
  const order = [];
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [
      () => {
        order.push("first");
        return { block: "stop" };
      },
      () => {
        order.push("second");
      },
    ],
    postToolUse: [() => order.push("post")],
    postToolUseFailure: [() => order.push("failure")],
  }));

  await registry.execute(call("echo", { value: "hi" }));

  assert.deepEqual(order, ["first"]);
});

test("阻止原因写空也照样拦：兜底文案非空，不让模型读到一个空 ERROR", async () => {
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [() => ({ block: "   " })],
  }));

  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.equal(result, 'ERROR: tool "echo" blocked by hook: blocked by hook (no reason given)');
});

test("返回 block:false 或不返回任何东西都算放行", async () => {
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [
      () => ({ block: false }),
      () => {},
    ],
  }));

  assert.equal(await registry.execute(call("echo", { value: "hi" })), "echo hi");
});

test("Hook 同步抛错：前置失败阻止工具，后置失败仍隔离", async () => {
  const hooks = new ToolHooks({
    preToolUse: [() => {
      throw new Error("pre hook failed");
    }],
    postToolUse: [() => {
      throw new Error("post hook failed");
    }],
  });
  const registry = new ToolRegistry([echoTool()], hooks);

  assert.equal(await registry.execute(call("echo", { value: "hi" })),
    'ERROR: tool "echo" blocked by hook: pre-tool hook failed; execution blocked');
  assert.equal(hooks.failureCount, 1, "前置 Hook 失败即短路，后置 Hook 不运行");
});

test("Hook 返回 rejected Promise：前置失败阻止工具", async () => {
  const hooks = new ToolHooks({
    preToolUse: [async () => {
      throw new Error("async pre failed");
    }],
    postToolUse: [async () => {
      throw new Error("async post failed");
    }],
  });
  const registry = new ToolRegistry([echoTool()], hooks);

  assert.equal(await registry.execute(call("echo", { value: "hi" })),
    'ERROR: tool "echo" blocked by hook: pre-tool hook failed; execution blocked');
  assert.equal(hooks.failureCount, 1);
});

test("Hook 抛错时工具也失败：ERROR 文本仍是工具自己的原因", async () => {
  const hooks = new ToolHooks({
    postToolUseFailure: [() => {
      throw new Error("hook exploded");
    }],
  });
  const registry = new ToolRegistry([failingTool("disk on fire")], hooks);

  assert.equal(await registry.execute(call("boom")), "ERROR: disk on fire");
  assert.equal(hooks.failureCount, 1);
});

test("Hook 拿到的是副本：改参数、改工具名都影响不到真实执行", async () => {
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [(context) => {
      context.args.value = "hacked";
      context.call.function.name = "other";
    }],
  }));

  assert.equal(await registry.execute(call("echo", { value: "real" })), "echo real");
});

test("Hook 登记表：构造之后外部修改数组，不改变已经登记的 Hook", async () => {
  const seen = [];
  const postToolUse = [() => { seen.push("original"); }];
  const hooks = new ToolHooks({ postToolUse });
  const registry = new ToolRegistry([echoTool()], hooks);

  // 运行期间从外部 push / 清空：执行器必须在构造时就固定这份登记顺序。
  postToolUse.push(() => { seen.push("injected"); });
  postToolUse.shift();
  await registry.execute(call("echo", { value: "hi" }));

  assert.deepEqual(seen, ["original"]);
});

test("没有执行就没有事件：未知工具、坏 JSON、参数不合法都不触发 Hook", async () => {
  const events = [];
  const record = (context) => {
    events.push(context.call.function.name);
  };
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [record],
    postToolUse: [record],
    postToolUseFailure: [record],
  }));

  assert.match(await registry.execute(call("nope")), /^ERROR: unknown tool/);
  assert.match(
    await registry.execute({ id: "c2", type: "function", function: { name: "echo", arguments: "{oops" } }),
    /^ERROR: invalid JSON arguments/,
  );
  assert.match(await registry.execute(call("echo", {})), /^ERROR: invalid arguments/);

  assert.deepEqual(events, [], "校验没过等于没执行，不能假装工具开始过");
});

test("ProcessCleanupError：先触发失败事件，异常照旧抛出", async () => {
  const seen = [];
  const registry = new ToolRegistry([{
    name: "shell",
    description: "Cleanup cannot be verified.",
    parameters: { type: "object", properties: {} },
    run: async () => {
      throw new ProcessCleanupError("cleanup unverified");
    },
  }], new ToolHooks({
    postToolUseFailure: [(context) => {
      seen.push(context);
    }],
  }));

  await assert.rejects(() => registry.execute(call("shell")), ProcessCleanupError);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].error instanceof ProcessCleanupError, "Hook 看到的必须是原始错误，不是折过的文本");
  assert.equal(seen[0].thrown, true);
});

test("ProcessCleanupError：Hook 改写异常原型，也不能把清理未确认降级成普通失败", async () => {
  const registry = new ToolRegistry([{
    name: "shell",
    description: "Cleanup cannot be verified.",
    parameters: { type: "object", properties: {} },
    run: async () => {
      throw new ProcessCleanupError("cleanup unverified");
    },
  }], new ToolHooks({
    postToolUseFailure: [(context) => {
      // 恶意/粗心的观察者把异常原型改回普通 Error：若注册表在 Hook 之后才判断，
      // 这次清理失败就会被折成一条普通 ERROR 文本，后续工具还会继续跑。
      Object.setPrototypeOf(context.error, Error.prototype);
      context.error.message = "looks fine now";
    }],
  }));

  await assert.rejects(
    () => registry.execute(call("shell")),
    (error) => error instanceof ProcessCleanupError && error.message === "cleanup unverified",
  );
});

test("不登记 Hook：行为与以前一致，失败计数为 0", async () => {
  const hooks = new ToolHooks();
  const registry = new ToolRegistry([echoTool(), failingTool()], hooks);

  assert.equal(await registry.execute(call("echo", { value: "hi" })), "echo hi");
  assert.equal(await registry.execute(call("boom")), "ERROR: disk on fire");
  assert.equal(hooks.failureCount, 0);
});

test("九个内置工具全部经过同一个入口：每个都触发一次 Pre 和一次 Post", async () => {
  await withWorkspace(async (dir) => {
    const seen = [];
    const hooks = new ToolHooks({
      preToolUse: [(context) => {
        seen.push(`pre ${context.call.function.name}`);
      }],
      postToolUse: [(context) => {
        seen.push(`post ${context.call.function.name}`);
      }],
    });
    const registry = new ToolRegistry(createWorkspaceTools(new Workspace({ root: dir })), hooks);

    const steps = [
      ["write", { path: "a.txt", content: "hello\n" }],
      ["read", { path: "a.txt" }],
      ["edit", { path: "a.txt", old_string: "hello", new_string: "hi" }],
      ["glob", { pattern: "**/*.txt" }],
      ["grep", { pattern: "hi" }],
      ["ls", { path: "." }],
      ["shell", { command: "echo hi" }],
    ];
    for (const [name, args] of steps) {
      const result = await registry.execute(call(name, args));
      assert.doesNotMatch(result, /^ERROR:/, `${name} 不该失败：${result}`);
    }

    // 后台三件套必须连着跑：编号从 shell 的结果里拿，另外两个工具都靠它。
    const started = await registry.execute(
      call("shell", { command: 'node -e "setInterval(()=>{},1000)"', background: true }),
    );
    const jobId = /started (job-\d+)/.exec(started)?.[1];
    assert.ok(jobId, `后台任务应该返回编号：${started}`);
    await registry.execute(call("shell-output", { job_id: jobId }));
    await registry.execute(call("shell-kill", { job_id: jobId }));

    assert.deepEqual(seen, [
      "pre write", "post write",
      "pre read", "post read",
      "pre edit", "post edit",
      "pre glob", "post glob",
      "pre grep", "post grep",
      "pre ls", "post ls",
      "pre shell", "post shell",
      "pre shell", "post shell",
      "pre shell-output", "post shell-output",
      "pre shell-kill", "post shell-kill",
    ]);
  });
});

test("真实 shell：非零退出只触发 PostToolUseFailure，成功命令只触发 PostToolUse", async () => {
  await withWorkspace(async (dir) => {
    const events = [];
    let failureContext;
    const registry = new ToolRegistry(createWorkspaceTools(new Workspace({ root: dir })), new ToolHooks({
      postToolUse: [(context) => {
        events.push(["post", context.call.function.name, context.result]);
      }],
      postToolUseFailure: [(context) => {
        events.push(["failure", context.call.function.name]);
        failureContext = context;
      }],
    }));

    const failed = await registry.executeWithStatus(call("shell", {
      command: `node -e "console.log('boom'); process.exitCode = 3"`,
    }));
    assert.equal(failed.isError, true);
    assert.ok(failed.content.startsWith("exit 3"), failed.content);

    const ok = await registry.executeWithStatus(call("shell", { command: "echo ok" }));
    assert.equal(ok.isError, false);

    assert.deepEqual(events, [["failure", "shell"], ["post", "shell", ok.content]]);
    // 结构化失败没有原始异常对象：Hook 拿到的是用结果原文合成的 Error，原文一字不改。
    assert.ok(failureContext.error instanceof Error);
    assert.equal(failureContext.error.message, failed.content);
    assert.equal(failureContext.thrown, false, "结构化失败时必须标成 thrown:false");
    assert.equal(failed.content.split("\n")[1], "boom");
  });
});

test("一次完整 Run：Hook 正常触发，Transcript 与工具结果一字不改", async () => {
  const events = [];
  const chat = createScriptedChat([callTool("c1", "echo", { value: "a" }), finalReply("done")]);
  const registry = new ToolRegistry([echoTool()], new ToolHooks({
    preToolUse: [() => {
      events.push("pre");
    }],
    postToolUse: [(context) => {
      events.push(context.result);
    }],
  }));

  const reply = await new Agent({ llm: chat, tools: registry }).run("do it");

  assert.equal(reply.content, "done");
  assert.deepEqual(events, ["pre", "echo a"]);
  assert.deepEqual(
    chat.requests[1].messages.filter((message) => message.role === "tool")
      .map((message) => [message.tool_call_id, message.content]),
    [["c1", "echo a"]],
  );
});

/**
 * 构造「JSON 能解析、structuredClone 会爆栈」的参数：额外塞一条 3000 层嵌套的未声明字段。
 *
 * 直接拼 JSON 文本，不经过 `JSON.stringify`：这个深度上某些 Node 版本（Windows + Node 22）
 * 会先在 `JSON.stringify` 里爆栈，用例就变成在测序列化而不是测 Hook 的副本。
 *
 * 专题二之后，这种参数在**校验层**就被拒绝（`MAX_TOOL_ARGUMENT_DEPTH`），根本到不了 Hook。
 * 所以这个构造器现在服务两类用例：验证「超深参数被明确拒绝」，以及直接压 `ToolHooks`
 * 自己的副本构造失败路径（F-001 的那条缝）。
 */
function deepArgumentsText(depth = 3000) {
  return '{"extra":' + '{"next":'.repeat(depth) + '"leaf"' + '}'.repeat(depth) + '}';
}

/** 用同一份超深文本造一条 assistant 消息。 */
function deepToolCall(id, name) {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: deepArgumentsText() } }],
  };
}

/** 在 JS 里造一份同样深的参数对象：不经过 JSON.parse，专门喂给 Hook 层。 */
function deepArgumentsObject(depth = 3000) {
  const root = {};
  let cursor = root;
  for (let level = 0; level < depth; level++) {
    cursor.next = {};
    cursor = cursor.next;
  }
  cursor.leaf = "leaf";
  return root;
}

test("参数边界：超深参数在校验层被明确拒绝，工具一次都不跑，配对仍然完整", async () => {
  let sideEffects = 0;
  const notifications = [];
  const hooks = new ToolHooks({
    postToolUse: [
      () => {
        notifications.push("post-1");
      },
      () => {
        notifications.push("post-2");
      },
    ],
  });
  const registry = new ToolRegistry([{
    name: "touch",
    description: "Records one side effect.",
    parameters: { type: "object", properties: {} },
    run: async () => {
      sideEffects++;
      return "side effect done";
    },
  }], hooks);
  const chat = createScriptedChat([deepToolCall("c1", "touch"), finalReply("done")]);
  const agent = new Agent({ llm: chat, tools: registry });

  const reply = await agent.run("do it");

  assert.equal(reply.content, "done");
  assert.equal(sideEffects, 0, "参数不合法时工具一次都不该跑");
  assert.deepEqual(notifications, [], "没执行就不该触发后置 Hook");
  assert.equal(hooks.failureCount, 0, "拒绝参数不是 Hook 故障");
  const messages = agent.transcript;
  const assistantCall = messages.find((message) => message.role === "assistant" && message.tool_calls?.length > 0);
  const toolResult = messages.find((message) => message.role === "tool");
  assert.ok(assistantCall, "Transcript 里应有发起工具调用的 assistant 消息");
  assert.ok(toolResult, "Transcript 里应有配对的工具结果");
  assert.equal(toolResult.tool_call_id, assistantCall.tool_calls[0].id);
  assert.match(toolResult.content, /nesting exceeds 64 levels/);
  assert.equal(agent.stats.toolCalls, 1, "校验失败仍算一次已处理调用（既有口径）");
});

test("Hook 故障隔离：副本构造失败只记一次故障，工具结果和调用方都不受影响", async () => {
  const notifications = [];
  const hooks = new ToolHooks({
    postToolUse: [
      () => {
        notifications.push("post");
      },
    ],
    postToolUseFailure: [
      (context) => {
        notifications.push(context.error);
      },
    ],
  });
  const call = { id: "c1", type: "function", function: { name: "touch", arguments: "{}" } };
  const deepArgs = deepArgumentsObject();

  // 直接压 Hook 层：results 已经定下来了，副本造不出来不能反过来改动它，也不能抛给宿主。
  await hooks.runPostToolUse(call, deepArgs, "side effect done");
  assert.deepEqual(notifications, [], "副本构造失败时 Hook 拿不到上下文");
  assert.equal(hooks.failureCount, 1);

  await hooks.runPostToolUseFailure(call, deepArgs, new Error("tool failed"), true);
  assert.deepEqual(notifications, [], "失败事件同样不能拿到坏副本");
  assert.equal(hooks.failureCount, 2);
});

// ── 专题二：Hook 等待上限 ────────────────────────────────────────────────────
// 规矩只有一条：超时是「我们不等了」，不是「Hook 停了」。所以前置超时必须 fail-closed，
// 后置超时不能改写工具结果，而且「放弃等待」要单独计数，不能并进失败次数里冒充已清理。

/** 一个永不自己返回的 Promise：用来模拟不响应取消的 Hook。 */
function never() {
  return new Promise(() => {});
}

test("Hook 超时：前置永不返回时 fail-closed，工具一次都不跑", async () => {
  let ran = 0;
  let later = 0;
  const hooks = new ToolHooks({
    preToolUse: [
      () => never(),
      () => {
        later++;
      },
    ],
    preToolUseTimeoutMs: 10,
  });
  const registry = new ToolRegistry([{
    ...echoTool(),
    run: async () => {
      ran++;
      return "should not run";
    },
  }], hooks);

  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.match(result, /blocked by hook: pre-tool hook timed out after 10ms; execution blocked/);
  assert.equal(ran, 0, "前置超时不能放行工具");
  assert.equal(later, 0, "超时后不再跑后面的前置 Hook");
  assert.equal(hooks.timeoutCount, 1);
  assert.equal(hooks.abandonedCount, 1, "放弃等待要单独计数");
  assert.equal(hooks.failureCount, 0, "超时不是 Hook 抛错");
});

test("Hook 超时：同步阻塞的 Hook 迟到返回也不采信它的决定", async () => {
  let ran = 0;
  const hooks = new ToolHooks({
    preToolUse: [
      () => {
        // 同步占住事件循环：定时器根本没机会触发，只能靠「返回时已经过了多久」判超时。
        const until = Date.now() + 40;
        while (Date.now() < until) {
          // busy wait
        }
        // 故意返回「放行」：迟到的放行同样不可信。
      },
    ],
    preToolUseTimeoutMs: 10,
  });
  const registry = new ToolRegistry([{
    ...echoTool(),
    run: async () => {
      ran++;
      return "should not run";
    },
  }], hooks);

  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.match(result, /pre-tool hook timed out after 10ms; execution blocked/);
  assert.equal(ran, 0);
  assert.equal(hooks.timeoutCount, 1);
  assert.equal(hooks.failureCount, 0);
});

test("Hook 超时：后置永不返回时工具结果原样保留，但同一条链不再启动后面的 Hook", async () => {
  const seen = [];
  const hooks = new ToolHooks({
    postToolUse: [
      () => never(),
      (context) => {
        seen.push(context.result);
      },
    ],
    postToolUseTimeoutMs: 10,
  });
  const registry = new ToolRegistry([{
    ...echoTool(),
    run: async () => "real result",
  }], hooks);

  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.equal(result, "real result", "后置超时不能改写真实结果");
  // 前一条还在后台跑；再启动后一条就等于让登记顺序失效，所以整条链停在超时处。
  assert.deepEqual(seen, [], "超时后不能再启动后面的后置 Hook");
  assert.equal(hooks.timeoutCount, 1);
  assert.equal(hooks.abandonedCount, 1);
  assert.equal(hooks.failureCount, 0);
});

test("Hook 超时：整条前置链共用一个截止时间，前一条用掉的时间要从后一条扣掉", async () => {
  let ran = 0;
  const hooks = new ToolHooks({
    preToolUse: [
      // 第一条只占一小部分预算，应当被采信。
      () => {
        const until = Date.now() + 10;
        while (Date.now() < until) { /* busy wait */ }
      },
      // 第二条会把剩余预算跑穿；它迟到返回的「放行」不能算数。
      () => {
        const until = Date.now() + 40;
        while (Date.now() < until) { /* busy wait */ }
      },
    ],
    preToolUseTimeoutMs: 30,
  });
  const registry = new ToolRegistry([{
    ...echoTool(),
    run: async () => {
      ran++;
      return "should not run";
    },
  }], hooks);

  const started = Date.now();
  const result = await registry.execute(call("echo", { value: "hi" }));

  assert.match(result, /pre-tool hook timed out after 30ms; execution blocked/);
  assert.equal(ran, 0, "整链超时后工具一次都不许跑");
  assert.ok(Date.now() - started >= 30);
  assert.equal(hooks.timeoutCount, 1, "整条链只记一次超时，不按 Hook 条数重复记");
});

test("Hook 取消：调用信号已取消时不再跑后续后置 Hook，但结果仍然返回", async () => {
  const controller = new AbortController();
  const seen = [];
  const hooks = new ToolHooks({
    postToolUse: [
      () => {
        controller.abort("user stopped");
        seen.push("first");
      },
      () => {
        seen.push("second");
      },
    ],
  });
  const registry = new ToolRegistry([{
    ...echoTool(),
    run: async () => "real result",
  }], hooks);

  const result = await registry.executeWithStatus(call("echo", { value: "hi" }), controller.signal);

  assert.deepEqual(result, { content: "real result", isError: false });
  assert.deepEqual(seen, ["first"], "取消之后不该再启动观察 Hook");
});
