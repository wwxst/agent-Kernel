/**
 * 文件目的：守住「一批工具调用怎么一起跑」这条缝 —— 顺序、并发、独占屏障、取消、
 * 清理未确认、按原始顺序收敛、进度限频与累计输出上限。
 *
 * 为什么单独一个文件：`core/tool-executor.ts` 是专题二新增的唯一协调模块，
 * 它的失败方式（乱序提交、跳过独占工具、取消后继续启动、结果只结算一半）都不会在
 * 单工具测试里暴露。这里用可控的假工具精确制造「乱序完成」「并发峰值」「取消发生在队列里」。
 *
 * 内容目录：
 *   - 顺序：独占工具严格串行、按原始顺序提交；并发安全组乱序完成仍按序提交。
 *   - 并发：上限 1/2/4 下的真实峰值；未知工具与没有并发声明的工具一律独占。
 *   - 屏障：独占调用之前的必须先结算，之后的一个都不许提前启动；一组连续安全调用被屏障切开。
 *   - 取消：队列里取消不启动新调用、未启动补 not run；运行中取消保留真实结果；
 *     全部启动后取消仍标 cancelled，全部结算后取消仍是 complete。
 *   - 清理：ProcessCleanupError 结算真实失败、后续补 not run、状态为 cleanup-unverified。
 *   - 结算：每个下标最多回调一次；一批里混进失败不连累其他调用。
 *   - 进度：限频与裁剪、观察者异常不影响结果；累计输出封顶且不同原文不会被截成一样。
 *
 * 模块关系：依赖 `src/core/tool-executor.ts`、`src/core/tool-registry.ts`、
 * `src/core/tool-hooks.ts`、`src/protocol/errors.ts`、`src/core/agent.ts` 与 `node:test`。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { ToolExecutor } from "../src/core/tool-executor.ts";
import { ToolHooks } from "../src/core/tool-hooks.ts";
import { ToolRegistry, MAX_TOOL_RESULT_CHARS } from "../src/core/tool-registry.ts";
import { ProcessCleanupError } from "../src/protocol/errors.ts";
import { Workspace, createWorkspaceTools } from "../src/tools/workspace.ts";
import { createScriptedChat, finalReply, withWorkspace } from "./support/harness.mjs";

/** 一次线上调用。 */
function call(id, name = "probe", args = {}) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/**
 * 一个可并发声明的假工具。
 *
 * `gate` 用来精确控制完成顺序：拿到 release 之前它一直挂着，所以「谁先完成」由测试决定，
 * 而不是靠随机时序。`concurrencySafe` 默认 false，和真实默认值一致。
 */
function tool(name, run, { concurrencySafe = false } = {}) {
  return {
    name,
    description: `probe tool ${name}`,
    parameters: { type: "object", properties: {} },
    ...(concurrencySafe ? { concurrencySafe: true } : {}),
    run,
  };
}

/** 造一个「等我说好才返回」的闩。 */
function latch() {
  let release;
  const opened = new Promise((resolve) => { release = resolve; });
  return { opened, release };
}

/** 记录 beforeCall / onResult 的顺序。 */
function recorder(events) {
  return {
    beforeCall: (c) => events.push(`start:${c.id}`),
    onResult: (c, result, info) => events.push(["result", c.id, result.content, info.executed]),
  };
}

/** 让出若干次事件循环，好让已启动的 Promise 真正跑到它的下一个 await。 */
async function yieldTicks(count = 20) {
  for (let index = 0; index < count; index++) await Promise.resolve();
}

test("顺序：独占工具串行启动、按原始顺序提交，每次调用拿到自己的子信号", async () => {
  const events = [];
  const controller = new AbortController();
  const seenSignals = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      seenSignals.push(context.signal);
      events.push(`run:${context.callId}`);
      return context.callId;
    }),
  ]);
  const result = await new ToolExecutor(registry).executeBatch(
    [call("a"), call("b")], recorder(events), { signal: controller.signal });

  assert.deepEqual(events, [
    "start:a", "run:a", ["result", "a", "a", true],
    "start:b", "run:b", ["result", "b", "b", true],
  ]);
  assert.deepEqual(result.results.map((r) => r.content), ["a", "b"]);
  assert.equal(result.status, "complete");
  // 不是把 Session 信号原样塞给工具：每次调用有自己的子信号。
  assert.notEqual(seenSignals[0], controller.signal);
  assert.equal(seenSignals[0].aborted, false);
});

test("取消链：调用进行中时父信号取消会传到这次调用的子信号", async () => {
  const controller = new AbortController();
  const gate = latch();
  let observed;
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      observed = context.signal;
      gate.release();
      // 等到父信号取消为止：工具自己观察自己的信号，验证传播是真的。
      while (!context.signal.aborted) await Promise.resolve();
      return "stopped";
    }),
  ]);
  const execution = new ToolExecutor(registry).executeBatch([call("a")], recorder([]), {
    signal: controller.signal,
  });
  await gate.opened;
  await yieldTicks();
  controller.abort("stop");
  const result = await execution;
  assert.equal(observed.aborted, true);
  assert.deepEqual(result.results, [{ content: "stopped", isError: false }]);
});

test("并发：安全组乱序完成，结果仍按原始顺序提交，每个下标只结算一次", async () => {
  const events = [];
  const gates = { a: latch(), b: latch(), c: latch() };
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      await gates[context.callId].opened;
      return `done-${context.callId}`;
    }, { concurrencySafe: true }),
  ]);
  const execution = new ToolExecutor(registry).executeBatch(
    [call("a"), call("b"), call("c")], recorder(events));

  // 三个都该先启动（上限默认 4，且都是安全工具）。
  await yieldTicks();
  assert.deepEqual(events.filter((event) => typeof event === "string" && event.startsWith("start:")),
    ["start:a", "start:b", "start:c"]);
  assert.deepEqual(events.filter((event) => Array.isArray(event)), [], "谁都没结算前不该有结果");

  // 故意倒着放行：c 先完成，a 最后。
  gates.c.release();
  await yieldTicks();
  gates.b.release();
  await yieldTicks();
  gates.a.release();
  const result = await execution;

  assert.deepEqual(result.results.map((r) => r.content), ["done-a", "done-b", "done-c"]);
  const committed = events.filter((event) => Array.isArray(event)).map((event) => event[1]);
  assert.deepEqual(committed, ["a", "b", "c"], "提交顺序必须回到模型的原始调用顺序");
});

test("并发：上限决定真实峰值，1 就是完全串行", async () => {
  for (const limit of [1, 2, 4]) {
    let active = 0;
    let peak = 0;
    const registry = new ToolRegistry([
      tool("probe", async () => {
        active++;
        peak = Math.max(peak, active);
        await yieldTicks(30);
        active--;
        return "ok";
      }, { concurrencySafe: true }),
    ]);
    const calls = [call("a"), call("b"), call("c"), call("d"), call("e"), call("f")];
    await new ToolExecutor(registry, { maxConcurrency: limit }).executeBatch(calls, recorder([]));
    assert.equal(peak, Math.min(limit, calls.length), `并发上限 ${limit} 时的峰值`);
  }
});

test("并发：没有声明 concurrencySafe 的工具和未知工具都独占", async () => {
  let active = 0;
  let peak = 0;
  const registry = new ToolRegistry([
    tool("plain", async () => {
      active++;
      peak = Math.max(peak, active);
      await yieldTicks(30);
      active--;
      return "ok";
    }),
  ]);
  await new ToolExecutor(registry).executeBatch(
    [call("a", "plain"), call("b", "plain"), call("c", "no-such-tool")], recorder([]));
  assert.equal(peak, 1, "未声明的工具不能并发");
});

test("并发：Hook 没声明耐受时，即使工具声明了安全也保持独占", async () => {
  let active = 0;
  let peak = 0;
  const hooks = new ToolHooks({ postToolUse: [() => {}] });
  const registry = new ToolRegistry([
    tool("probe", async () => {
      active++;
      peak = Math.max(peak, active);
      await yieldTicks(30);
      active--;
      return "ok";
    }, { concurrencySafe: true }),
  ], hooks);
  await new ToolExecutor(registry).executeBatch([call("a"), call("b")], recorder([]));
  assert.equal(peak, 1, "并发许可必须覆盖 Hook，不只看工具名");

  const unsafeHooks = new ToolHooks({ postToolUse: [() => {}] });
  assert.equal(unsafeHooks.allowsConcurrentToolCalls, false);
  const safeHooks = new ToolHooks({ postToolUse: [() => {}], concurrencySafe: true });
  assert.equal(safeHooks.allowsConcurrentToolCalls, true);
  assert.equal(new ToolHooks().allowsConcurrentToolCalls, true, "没有 Hook 就没有 Hook 风险");
});

test("屏障：独占调用先 drain 前面的并发组，再独自跑，之后才轮到后面的组", async () => {
  const events = [];
  let active = 0;
  let peak = 0;
  const registry = new ToolRegistry([
    tool("read", async (_args, context) => {
      active++;
      peak = Math.max(peak, active);
      events.push(`read-start:${context.callId}`);
      await yieldTicks(20);
      events.push(`read-end:${context.callId}`);
      active--;
      return "read";
    }, { concurrencySafe: true }),
    tool("write", async (_args, context) => {
      active++;
      peak = Math.max(peak, active);
      events.push(`write:${context.callId}:active=${active}`);
      await yieldTicks(10);
      active--;
      return "write";
    }),
  ]);
  const calls = [
    call("r1", "read"), call("r2", "read"),
    call("w1", "write"),
    call("r3", "read"), call("r4", "read"),
  ];
  const result = await new ToolExecutor(registry).executeBatch(calls, recorder(events));

  assert.equal(peak, 2, "两个读工具本来就可以同时跑");
  const writes = events.filter((event) => typeof event === "string" && event.startsWith("write:"));
  assert.equal(writes.length, 1);
  assert.match(writes[0], /active=1$/, "独占期间不允许任何其他调用在跑");
  // 写必须在两个读都结束之后，后面的读必须在写之后。
  const writeIndex = events.indexOf(writes[0]);
  assert.ok(events.indexOf("read-end:r1") < writeIndex);
  assert.ok(events.indexOf("read-end:r2") < writeIndex);
  assert.ok(events.indexOf("read-start:r3") > writeIndex);
  assert.deepEqual(result.results.map((r) => r.content), ["read", "read", "write", "read", "read"]);
});

test("取消：队列等待期间取消，不启动新调用，未启动的补 not run", async () => {
  const events = [];
  const controller = new AbortController();
  const gate = latch();
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      await gate.opened;
      return `done-${context.callId}`;
    }),
  ]);
  const execution = new ToolExecutor(registry, { maxConcurrency: 1 }).executeBatch(
    [call("a"), call("b"), call("c")], recorder(events), { signal: controller.signal });

  await yieldTicks();
  const startedIds = () => events.filter((event) => typeof event === "string" && event.startsWith("start:"));
  assert.deepEqual(startedIds(), ["start:a"]);
  controller.abort("user stopped");
  gate.release();
  const result = await execution;

  assert.equal(result.status, "cancelled");
  assert.deepEqual(startedIds(), ["start:a"], "取消后不许启动新调用");
  // a 已经跑起来了，它的真实结果必须保留；b / c 没跑过，只能补 not run。
  assert.deepEqual(result.results.map((r) => r.content), [
    "done-a",
    "ERROR: not run: task cancelled",
    "ERROR: not run: task cancelled",
  ]);
  assert.deepEqual(events.filter((event) => Array.isArray(event)).map((event) => [event[1], event[3]]), [
    ["a", true], ["b", false], ["c", false],
  ]);
});

test("取消：工具运行中取消，保留真实执行结果而不是伪装成没跑", async () => {
  const controller = new AbortController();
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return context.signal.aborted ? "finished after cancel" : "finished";
    }),
  ]);
  const execution = new ToolExecutor(registry).executeBatch([call("a")], recorder([]), {
    signal: controller.signal,
  });
  await yieldTicks();
  controller.abort("stop");
  const result = await execution;
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.results, [{ content: "finished after cancel", isError: false }]);
});

test("取消：所有并发工具已启动后取消，仍按原序提交真实结果并报告 cancelled", async () => {
  const controller = new AbortController();
  const gate = latch();
  const allStarted = latch();
  const events = [];
  const started = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      started.push(context.callId);
      if (started.length === 3) allStarted.release();
      await gate.opened;
      assert.equal(context.signal.aborted, true);
      return `done-${context.callId}`;
    }, { concurrencySafe: true }),
  ]);
  const execution = new ToolExecutor(registry, { maxConcurrency: 4 }).executeBatch(
    [call("a"), call("b"), call("c")], recorder(events), { signal: controller.signal });
  await allStarted.opened;
  controller.abort("stop");
  gate.release();
  const result = await execution;
  assert.equal(result.status, "cancelled");
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.deepEqual(result.results.map((r) => r.content), ["done-a", "done-b", "done-c"]);
  assert.deepEqual(events.filter(Array.isArray), [
    ["result", "a", "done-a", true],
    ["result", "b", "done-b", true],
    ["result", "c", "done-c", true],
  ]);
});

test("取消：已经启动的工具清理未确认时，安全故障优先于普通取消", async () => {
  const controller = new AbortController();
  const gate = latch();
  const started = latch();
  const registry = new ToolRegistry([
    tool("probe", async () => {
      started.release();
      await gate.opened;
      throw new ProcessCleanupError("cleanup unverified");
    }),
  ]);
  const execution = new ToolExecutor(registry).executeBatch([call("a")], recorder([]), {
    signal: controller.signal,
  });
  await started.opened;
  controller.abort("stop");
  gate.release();
  const result = await execution;
  assert.equal(result.status, "cleanup-unverified");
  assert.deepEqual(result.results, [{ content: "ERROR: cleanup unverified", isError: true }]);
});

test("取消：全部结算之后才取消，批次不能被误标成 cancelled", async () => {
  const controller = new AbortController();
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => `done-${context.callId}`, { concurrencySafe: true }),
  ]);
  const result = await new ToolExecutor(registry, { maxConcurrency: 2 }).executeBatch(
    [call("a"), call("b")],
    {
      beforeCall: () => {},
      onResult: (c) => {
        // 最后一次结果已经提交，这时才按停止键：这一批的工作已经完整，
        // 不能因为取消信号晚到就把 complete 改成 cancelled。
        if (c.id === "b") controller.abort("too late to matter");
      },
    },
    { signal: controller.signal },
  );

  assert.equal(result.status, "complete");
  assert.deepEqual(result.results.map((item) => item.content), ["done-a", "done-b"]);
});

test("取消：启动回调里取消时该调用补 not run，批次标 cancelled", async () => {
  const controller = new AbortController();
  let ran = 0;
  const registry = new ToolRegistry([
    tool("probe", async () => {
      ran++;
      return "should not run";
    }),
  ]);
  const result = await new ToolExecutor(registry).executeBatch(
    [call("a")],
    {
      beforeCall: () => controller.abort("cancelled from observer"),
      onResult: () => {},
    },
    { signal: controller.signal },
  );

  assert.equal(ran, 0);
  assert.equal(result.status, "cancelled");
  assert.equal(result.results[0].content, "ERROR: not run: task cancelled");
});

test("清理：进程树清理未确认时结算真实失败，后续补 not run 且状态单独可辨", async () => {
  const events = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      if (context.callId === "a") throw new ProcessCleanupError("cleanup unverified");
      return "should not run";
    }),
  ]);
  const result = await new ToolExecutor(registry).executeBatch([call("a"), call("b")], recorder(events));

  assert.equal(result.status, "cleanup-unverified");
  assert.equal(result.results[0].isError, true);
  assert.equal(result.results[0].content, "ERROR: cleanup unverified");
  assert.match(result.results[1].content, /not run: process tree cleanup unverified/);
  assert.deepEqual(events, [
    "start:a",
    ["result", "a", "ERROR: cleanup unverified", true],
    ["result", "b", "ERROR: not run: process tree cleanup unverified; tool execution remains disabled for this Agent session", false],
  ]);
});

test("结算：一批里混进普通失败，不连累其他调用，结果仍是各自真实结果", async () => {
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      if (context.callId === "b") throw new Error("disk on fire");
      return `ok-${context.callId}`;
    }, { concurrencySafe: true }),
  ]);
  const result = await new ToolExecutor(registry).executeBatch([call("a"), call("b"), call("c")], recorder([]));
  assert.deepEqual(result.results.map((r) => r.content), ["ok-a", "ERROR: disk on fire", "ok-c"]);
  assert.deepEqual(result.results.map((r) => r.isError), [false, true, false]);
  assert.equal(result.status, "complete");
});

test("进度：限频、裁剪、观察者异常都不影响工具结果", async () => {
  const seen = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      // 第一条一定通过；紧随其后的几条会被限频丢掉。
      for (let index = 0; index < 5; index++) {
        context.reportProgress({ message: `${"x".repeat(400)}-${index}`, completed: index });
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
      context.reportProgress({ message: "later", completed: 99, total: 100 });
      return "ok";
    }),
  ]);
  let calls = 0;
  const result = await new ToolExecutor(registry).executeBatch([call("a")], {
    beforeCall: () => {},
    onResult: () => {},
    onProgress: (c, progress) => {
      calls++;
      if (calls === 1) throw new Error("observer exploded");
      seen.push([c.id, progress.message.length, progress.completed, progress.total]);
    },
  });
  assert.deepEqual(result.results, [{ content: "ok", isError: false }], "观察者异常不能改变结果");
  assert.equal(seen.length, 1, "同一 100ms 窗口里只放行一条进度");
  assert.ok(seen[0][1] <= 200, "进度消息要被裁剪");
  assert.equal(seen[0][2], 99);
  assert.equal(seen[0][3], 100);
});

test("累计输出：批次总量封顶，且被截断的不同原文不会被压成同一段文本", async () => {
  const big = (fill) => "y".repeat(MAX_TOOL_RESULT_CHARS + 10) + fill;
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => big(context.callId), { concurrencySafe: true }),
  ]);
  const result = await new ToolExecutor(registry).executeBatch(
    [call("a"), call("b"), call("c"), call("d"), call("e")], recorder([]));

  // 单次结果在注册表层已经被封顶；累计上限在这里继续收紧后面的结果。
  const total = result.results.reduce((sum, item) => sum + item.content.length, 0);
  assert.ok(total <= 262_144 + 5 * 200, "累计输出必须有界");
  const trimmed = result.results.filter((item) => item.content.includes("truncated"));
  assert.ok(trimmed.length > 0, "超出预算的结果必须写明被截断");
  const digests = new Set(trimmed.map((item) => /sha256:([0-9a-f]+)/.exec(item.content)?.[1]));
  assert.equal(digests.size, trimmed.length, "不同原文的摘要必须不同，否则会被误判成相同结果");
});

test("累计输出：正文里恰好出现截断标记，不能被误判成已截断而丢掉原文", async () => {
  // 真实工具输出可能包含这段字面量（例如读取了一个记录截断说明的日志）。
  // 只按文本找标记，就会跳过存档并剪掉正文；判定必须依赖 Registry 给出的结构化 dedupeKey。
  const full = "A".repeat(30_000) +
    "\n\n[... tool result truncated: this sentence is real tool output" +
    "B".repeat(30_000);
  const archived = [];
  const registry = new ToolRegistry([{
    name: "t",
    description: "returns output containing the truncation marker",
    parameters: { type: "object", properties: {} },
    concurrencySafe: true,
    run: async () => full,
  }], undefined, {
    archiveResult: async (content) => {
      archived.push(content.length);
      return `archive-${archived.length}`;
    },
  });

  const result = await new ToolExecutor(registry).executeBatch(
    ["a", "b", "c", "d", "e"].map((id) => call(id, "t")), recorder([]));

  assert.ok(archived.includes(full.length), "完整原文必须被存档，不能因为正文里有标记就跳过");
  assert.ok(
    result.results.some((item) => item.content.includes("full result saved to archive-")),
    "被批次预算截断的结果必须留下真正的找回入口",
  );
});

test("Agent 集成：并发结果按序进 Transcript，assistant / tool 配对完整", async () => {
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => `r-${context.callId}`, { concurrencySafe: true }),
  ]);
  const llm = createScriptedChat([
    { role: "assistant", content: null, tool_calls: [call("a"), call("b"), call("c")] },
    finalReply("done"),
  ]);
  const agent = new Agent({ llm, tools: registry, maxToolConcurrency: 4 });
  assert.equal((await agent.run("go")).content, "done");

  const assistant = agent.transcript.find((message) => message.role === "assistant" && message.tool_calls?.length > 0);
  const toolResults = agent.transcript.filter((message) => message.role === "tool");
  assert.deepEqual(toolResults.map((message) => message.tool_call_id), assistant.tool_calls.map((item) => item.id));
  assert.deepEqual(toolResults.map((message) => message.content), ["r-a", "r-b", "r-c"]);
  assert.equal(agent.stats.toolCalls, 3);
});

// ── 调用身份：内置工具把 callId 交回观察者 ──────────────────────────────────
// 并发之后「同一时刻只有一个 pending 调用」不再成立。图片预览和文件差异必须靠
// 调用身份关联，否则一批只读工具并行完成时，后启动的结果会挂到前一个调用上。

test("调用身份：read / edit / write 把真实 callId 交给观察者，不靠单槽 pending", async () => {
  await withWorkspace(async (root) => {
    const seen = [];
    const workspace = new Workspace({
      root,
      onImageRead: (path, bytes, callId) => seen.push(["image", path, bytes.length, callId]),
      onEditCommitted: (path, before, after, callId) => seen.push(["edit", path, callId]),
      onWriteCommitted: (path, before, after, created, callId) => seen.push(["write", path, created, callId]),
    });
    const registry = new ToolRegistry(createWorkspaceTools(workspace));
    // 图片回调只要求扩展名像图片；这里不验证解码，只验证身份是否跟着走。
    await workspace.write("pic.png", Buffer.alloc(16, 7).toString("binary"));

    await registry.executeWithStatus(call("c-read", "read", { path: "pic.png" }));
    await registry.executeWithStatus(call("c-write", "write", { path: "note.txt", content: "hello" }));
    await registry.executeWithStatus(call("c-edit", "edit",
      { path: "note.txt", old_string: "hello", new_string: "world" }));

    // 准备用的 workspace.write 没有 callId（它不是模型调用），不计入关联断言。
    const fromCalls = seen.filter((entry) => entry.at(-1) !== undefined);
    assert.deepEqual(fromCalls.map((entry) => [entry[0], entry.at(-1)]), [
      ["image", "c-read"],
      ["write", "c-write"],
      ["edit", "c-edit"],
    ]);
  });
});

// ── 宿主回调与清理状态：不能把执行器挂死，也不能晚一步停准入 ──────────────────

test("宿主回调抛错：批次不会挂死，结果仍按序结算，错误抛给宿主", async () => {
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => `ok-${context.callId}`, { concurrencySafe: true }),
  ]);
  const seen = [];
  await assert.rejects(
    () => new ToolExecutor(registry).executeBatch([call("a"), call("b")], {
      beforeCall: () => {},
      onResult: (c) => {
        seen.push(c.id);
        throw new Error("host callback boom");
      },
    }),
    /host callback boom/,
  );
  assert.deepEqual(seen, ["a", "b"], "回调失败不能打断按序提交，也不能把批次挂死");
});

test("清理未确认：结算后立刻停止启动，不等它排到提交队头", async () => {
  const started = [];
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      started.push(context.callId);
      if (context.callId === "a") {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return "slow";
      }
      throw new ProcessCleanupError("cleanup unverified");
    }, { concurrencySafe: true }),
  ]);
  // 并发上限 2：a 慢、b 立刻抛清理未确认。b 的结果要等 a 才能提交，
  // 但「停止启动」不能等提交 —— 否则 c 会被启动。
  const result = await new ToolExecutor(registry, { maxConcurrency: 2 }).executeBatch(
    [call("a"), call("b"), call("c"), call("d")], recorder([]));

  assert.equal(result.status, "cleanup-unverified");
  assert.deepEqual(started, ["a", "b"], "清理未确认之后一个都不许再启动");
  assert.equal(result.results.length, 4, "每个调用都必须有结果");
  assert.match(result.results[2].content, /not run: process tree cleanup unverified/);
});

test("进度：超长消息按代理对安全截断，不留下半个 emoji", async () => {
  let message;
  const registry = new ToolRegistry([
    tool("probe", async (_args, context) => {
      context.reportProgress({ message: "a".repeat(198) + "😀" + "b".repeat(10) });
      return "ok";
    }),
  ]);
  await new ToolExecutor(registry).executeBatch([call("a")], {
    beforeCall: () => {},
    onResult: () => {},
    onProgress: (_c, progress) => { message = progress.message; },
  });
  assert.ok(message !== undefined);
  assert.ok(message.length <= 200, "进度消息必须有界");
  assert.ok(!/[\uD800-\uDBFF]$/.test(message), "不能以孤立高位代理结尾");
});

test("调用身份：invocationId 跨批次、跨执行器唯一，和线上 call id 分开", async () => {
  const ids = [];
  const registry = new ToolRegistry([
    tool("probe", async () => "ok", { concurrencySafe: true }),
  ]);
  const onResult = (_c, _r, info) => ids.push(info.invocationId);
  for (let round = 0; round < 2; round++) {
    // 两个执行器实例：身份不能因为「换了个执行器」就重新从 1 开始。
    await new ToolExecutor(registry).executeBatch([call("same-id")], { beforeCall: () => {}, onResult });
  }
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1], "同一个线上 call id 在不同批次里必须有不同宿主身份");
  assert.ok(ids.every((id) => id.startsWith("inv-")));
});

// ── 两层截断叠加：不能把「完整原文在哪」这段说明剪掉 ────────────────────────
// 单次结果上限先截一次并存档；批次累计上限再封顶时，如果对「已经截断的文本」重新存档，
// 模型就会拿到一条指向截断副本的假路径，真正的原文反而没人指向。

test("累计输出：二次封顶保留上游的存档说明，绝不指向截断后的副本", async () => {
  const FULL = MAX_TOOL_RESULT_CHARS + 1000;
  const archives = new Map();
  let sequence = 0;
  const registry = new ToolRegistry([{
    name: "t",
    description: "returns a huge result",
    parameters: { type: "object", properties: {} },
    // 并发安全：让 5 条结果都能挤进同一批，把累计预算撑穿。
    concurrencySafe: true,
    run: async (args) => `${String(args.fill)}`.repeat(FULL),
  }], undefined, {
    archiveResult: async (content, label) => {
      const file = `archive-${++sequence}-${label}`;
      archives.set(file, content.length);
      return file;
    },
  });

  const calls = ["a", "b", "c", "d", "e"].map((id) => call(id, "t", { fill: id }));
  // 每条结果都是 ~64KB 的封顶文本；5 条一起超过批次累计上限。
  const result = await new ToolExecutor(registry).executeBatch(calls, recorder([]));

  const referenced = [];
  for (const item of result.results) {
    for (const match of item.content.matchAll(/full result saved to (archive-\d+-[a-z]+)/g)) {
      referenced.push(match[1]);
    }
  }
  assert.ok(referenced.length >= 5, "每条被截断的结果都要留下找回入口");
  for (const file of referenced) {
    assert.equal(archives.get(file), FULL, `说明指向的存档必须是完整原文：${file}`);
  }
  // 二次封顶只压正文：每条结果仍然保留自己的存档说明。
  for (const item of result.results) {
    assert.match(item.content, /full result saved to archive-/, "二次封顶不能把存档说明剪掉");
  }
});

test("累计输出：封顶失败不会把批次挂死，真实结果保留，错误抛给宿主", async () => {
  const registry = new ToolRegistry([{
    name: "t", description: "huge", parameters: { type: "object", properties: {} },
    concurrencySafe: true,
    // 60K：单条还没到 Registry 的封顶线（不会预先存档），但 5 条一起超过批次累计上限，
    // 所以一定会走到「批次封顶」这一步。
    run: async (args) => String(args.fill).repeat(60_000),
  }]);
  // 注入一个只在**批次**预算上抛错的封顶：单条结果照常通过，好让批次封顶这一步真的被走到。
  registry.boundResult = async (content, budget) => {
    if (budget >= MAX_TOOL_RESULT_CHARS) return { content };
    throw new Error("batch budget seam exploded");
  };

  await assert.rejects(
    () => new ToolExecutor(registry).executeBatch(
      // 5 条 ~64KB 的结果才会把批次预算撑穿，从而真的走到批次封顶这一步。
      ["a", "b", "c", "d", "e"].map((id) => call(id, "t", { fill: id })),
      recorder([])),
    /batch budget seam exploded/,
  );
});
