/**
 * 文件目的：守住 Auto Memory 在真实 CLI/TUI 里的生命周期 —— 开关、初始化、每轮选择、请求注入、
 * Run 后抽取、`/reset`、退出前有界 flush，以及初始化失败时主任务仍能完成。
 *
 * 为什么单独一个文件：`memory-*` 单元测试证明各个零件能用；这里证明 `src/cli.ts` 真的把它们接上了。
 * 仍用本地假 HTTP 服务冒充模型（不联网、不花钱），通过请求体/日志断言「模型实际看到了什么」。
 *
 * 内容目录：
 *   - `startMemoryMock()`：按系统提示区分主请求、选择器请求、抽取器请求；主请求走 SSE，后两者走 JSON。
 *   - `runCli()`：拉起 `src/cli.ts` 子进程；默认 `AGENT_MEMORY=0`，用例自己显式开启。
 *   - 关闭：无记忆工具、无 `<memory-context>`、不创建目录；非法 `AGENT_MEMORY` 在请求前失败。
 *   - 开启：保存后下一轮请求在 system 之后、任务之前注入索引+正文；system 只有规则；日志索引落盘。
 *   - `/reset`：保留目录/索引，清空选择状态，下一轮重新选择并重新注入。
 *   - 退出：CLI 单次运行会等待在飞抽取（有界）；初始化目录非法时关闭记忆、任务仍成功。
 *   - 首次请求：纯寒暄省略辅助调用，普通任务不等选择，明确回忆等主题正文。
 *   - 直接装配：`agent.transcript` 不含 `<memory-context>`，证明注入只存在于请求视图。
 *
 * 模块关系：以子进程启动 `src/cli.ts`；直接装配用例依赖 `src/memory/session.ts`、`src/memory/store.ts`、
 * `src/core/agent.ts`、`src/core/tool-registry.ts`、`test/support/harness.mjs` 与 Node 内置模块。
 * 由 `npm test` 启动。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Agent } from "../src/core/agent.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { MemorySession } from "../src/memory/session.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { callTool, createScriptedChat, finalReply, withWorkspace } from "./support/harness.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliPath = path.join(projectRoot, "src", "cli.ts");

const SELECTOR_MARKER = "You are selecting memories that will be useful";
const EXTRACTOR_MARKER = "You are the memory extraction subagent";

/** 每个进程一个空主目录：用户级技能与默认记忆目录都不跟开发机漂移。 */
const isolatedHome = mkdtempSync(path.join(tmpdir(), "agent-memory-home-"));
after(() => rm(isolatedHome, { recursive: true, force: true }));

/** 隔离的记忆目录：只在这个用例内存在，结束后删掉。 */
async function withMemoryDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-memory-dir-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/**
 * 记忆生命周期专用假服务。
 *
 * 三类请求分开数：主请求消耗脚本项并走 SSE；选择器/抽取器请求走普通 JSON，不消耗主脚本。
 * 这样断言的是「第几轮主请求」，而不是被辅助请求挤乱的下标。
 */
async function startMemoryMock({
  mainScript,
  selectorSelections = [],
  selectorDelayMs = 0,
  overlapSelection = false,
  extractorReply = "DONE",
  extractorScript,
  extractorDelayMs = 0,
  extractorTailDelayMs = 0,
  mainDelayMs = 0,
} = {}) {
  const requests = [];
  let mainTurn = 0;
  let selectorTurn = 0;
  let extractorTurn = 0;
  // 普通任务的主请求与选择请求必须能同时在途。超时只负责让失败用例退出。
  const mainArrived = Promise.withResolvers();
  const selectorArrived = Promise.withResolvers();

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const requestBody = JSON.parse(body);
      const system = String(requestBody.messages?.[0]?.content ?? "");

      if (system.includes(SELECTOR_MARKER)) {
        const selected = selectorSelections.length === 0
          ? []
          : selectorSelections[Math.min(selectorTurn, selectorSelections.length - 1)];
        selectorTurn++;
        requests.push({ kind: "selector", body: requestBody });
        if (overlapSelection) {
          selectorArrived.resolve();
          await Promise.race([mainArrived.promise, new Promise((resolve) => setTimeout(resolve, 1000).unref())]);
        }
        if (selectorDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, selectorDelayMs));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{
            index: 0,
            message: { role: "assistant", content: JSON.stringify({ selected_memories: selected }) },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
        return;
      }

      if (system.includes(EXTRACTOR_MARKER)) {
        extractorTurn += 1;
        requests.push({ kind: "extractor", body: requestBody });
        // 只延迟第一次抽取请求：足够复现「旧 3 秒 flush 提前退出」，又不让多步抽取把测试拖长。
        if (extractorDelayMs > 0 && extractorTurn === 1) {
          await new Promise((resolve) => setTimeout(resolve, extractorDelayMs));
        }
        if (extractorTailDelayMs > 0 && extractorTurn >= 2) {
          await new Promise((resolve) => setTimeout(resolve, extractorTailDelayMs));
        }
        const entry = extractorScript === undefined
          ? { role: "assistant", content: extractorReply }
          : extractorScript[Math.min(extractorTurn - 1, extractorScript.length - 1)];
        const message = entry.message ?? entry;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{
            index: 0,
            message,
            finish_reason: message.tool_calls?.length ? "tool_calls" : "stop",
          }],
          usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
        }));
        return;
      }

      const currentTurn = mainTurn++;
      const message = mainScript[Math.min(currentTurn, mainScript.length - 1)];
      requests.push({ kind: "main", body: requestBody });
      if (overlapSelection) {
        mainArrived.resolve();
        await Promise.race([selectorArrived.promise, new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
      }
      // 预取是异步的：主请求先发出，选择结果在它之后才就绪。
      // 测试要断言「下一轮注入」时，让这一轮主请求多等一会儿，模拟真实的长任务。
      if (mainDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mainDelayMs));

      if (requestBody.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const frame = (delta, finishReason = null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
        response.write(frame({ ...message }));
        response.write(frame({}, message.tool_calls?.length ? "tool_calls" : "stop"));
        response.end("data: [DONE]\n\n");
        return;
      }

      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ index: 0, message, finish_reason: message.tool_calls?.length ? "tool_calls" : "stop" }],
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    ofKind: (kind) => requests.filter((entry) => entry.kind === kind),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 拉起一个 agent 进程；默认关闭记忆，要测记忆的用例显式传 AGENT_MEMORY=1 + 隔离目录。 */
function runCli(env, { args = ["do the task"], input } = {}) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    env: {
      ...process.env,
      API_KEY: "test-key",
      OPENAI_API_KEY: "",
      AGENT_PERMISSION: "",
      AGENT_MEMORY: "0",
      AGENT_SESSION: "0",
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      ...env,
    },
  });

  if (input !== undefined) child.stdin.end(input);

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));

  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** 第一轮主请求的工具表里是否有四个记忆工具。 */
function memoryToolNames(body) {
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  return names.filter((name) => String(name).startsWith("memory_"));
}

test("AGENT_MEMORY=0：没有记忆工具、没有 <memory-context>，也不会创建记忆目录", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const mock = await startMemoryMock({ mainScript: [finalReply("plain answer")] });
      try {
        const run = await runCli({
          AGENT_MEMORY: "0",
      AGENT_SESSION: "0",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        });

        assert.equal(run.code, 0, run.stderr);
        assert.equal(mock.requests.length, 1, "关闭记忆后不应有选择/抽取请求");
        const [main] = mock.requests;
        assert.equal(main.kind, "main");
        assert.deepEqual(memoryToolNames(main.body), []);
        assert.doesNotMatch(JSON.stringify(main.body.messages), /<memory-context>/);
        // memoryDir 是测试自己建的；记忆关闭时不应该往里写任何东西（连子目录也不建）。
        await assert.rejects(() => stat(path.join(memoryDir, "projects")), /ENOENT/);
        await assert.rejects(() => stat(path.join(memoryDir, "MEMORY.md")), /ENOENT/);
      } finally {
        await mock.close();
      }
    });
  });
});

test("非法 AGENT_MEMORY：发请求前明确报错，退出码 1", async () => {
  const mock = await startMemoryMock({ mainScript: [finalReply("not reached")] });
  try {
    const run = await runCli({ AGENT_MEMORY: "maybe", BASE_URL: mock.url, MODEL: "mock-model" });
    assert.equal(run.code, 1);
    assert.match(run.stderr, /invalid AGENT_MEMORY/);
    assert.equal(mock.requests.length, 0, "配置错误不能先发请求");
  } finally {
    await mock.close();
  }
});

test("TUI 多轮：保存后下一轮在 system 之后注入索引+正文；system 只有规则没有正文", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const body = "Testing rule body: always run the real database.";
      const mock = await startMemoryMock({
        mainScript: [
          callTool("call_memory_save", "memory_save", {
            name: "Testing rule",
            description: "Always test against the real database.",
            type: "feedback",
            body,
            filename: "topics/testing-rule.md",
          }),
          finalReply("done"),
          // 第二轮先调一个工具：异步预取在首个请求期间完成，下一次请求边界才交付。
          callTool("call_memory_list", "memory_list", {}),
          finalReply("second answer"),
        ],
        selectorSelections: [["topics/testing-rule.md"]],
        mainDelayMs: 100,
      });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, {
          args: ["--tui"],
          input: "remember the testing rule\nsecond task about testing\n/exit\n",
        });

        assert.equal(run.code, 0, run.stderr);
        const mainRequests = mock.ofKind("main");
        assert.equal(mainRequests.length, 4, "第一轮保存 + 收尾，第二轮工具 + 收尾");
        assert.equal(mock.ofKind("selector").length, 1, "第二轮开始前才需要选择器");

        // 第一轮主请求真的拿到了记忆工具。
        assert.deepEqual(memoryToolNames(mainRequests[0].body).sort(), [
          "memory_forget", "memory_list", "memory_read", "memory_save",
        ]);

        // 第二轮第二次请求：system、第一轮历史、真实任务、<memory-context>（末尾）。
        // 关键是不变量：记忆块追加在末尾（稳定前缀不被改写），且整条请求里只有一份。
        const second = mainRequests[3].body.messages;
        assert.equal(second[0].role, "system");
        assert.equal(second[1].role, "user");
        assert.equal(second.at(-1).role, "user");
        assert.match(String(second.at(-1).content), /^<memory-context/);
        const context = String(second.at(-1).content);
        assert.match(context, /^<memory-context/);
        assert.equal(
          second.filter((message) => String(message.content ?? "").includes("<memory-context")).length,
          1,
          "注入块不能重复",
        );
        assert.match(context, /topics\/testing-rule\.md/);
        assert.ok(context.includes(body), "选中的正文应该进入请求视图");
        assert.match(String(second[0].content), /cross-session memory/);
        assert.ok(!String(second[0].content).includes(body), "记忆正文绝不能进 system prompt");

        // 注入块只存在于请求视图，不会被 TUI 当成 transcript 正文打印出来。
        assert.doesNotMatch(run.stdout, /<memory-context>/);

        // 记忆目录里真的有索引与主题；索引由 Store 生成。
        const index = await readFile(path.join(memoryDir, "MEMORY.md"), "utf8");
        assert.match(index, /topics\/testing-rule\.md/);
        const topic = await readFile(path.join(memoryDir, "topics", "testing-rule.md"), "utf8");
        assert.ok(topic.includes(body));
      } finally {
        await mock.close();
      }
    });
  });
});

test("/reset：保留记忆目录与索引，清空选择状态，下一轮重新注入", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const body = "Reset keeps the saved topic.";
      const mock = await startMemoryMock({
        mainScript: [
          callTool("call_memory_save", "memory_save", {
            name: "Reset rule",
            description: "This topic must survive /reset.",
            type: "project",
            body,
            filename: "topics/reset-rule.md",
          }),
          finalReply("done"),
          // 两个后续 Run 都先调工具：异步预取在首个请求期间完成，下一次请求边界才交付。
          callTool("call_memory_list", "memory_list", {}),
          finalReply("first answer"),
          callTool("call_memory_list_2", "memory_list", {}),
          finalReply("second answer"),
        ],
        selectorSelections: [["topics/reset-rule.md"]],
        mainDelayMs: 100,
      });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, {
          args: ["--tui"],
          input: "remember the reset rule\nfirst task about reset\n/reset\nsecond task about reset\n/exit\n",
        });

        assert.equal(run.code, 0, run.stderr);
        assert.match(run.stdout, /\(session reset\)/);

        const mainRequests = mock.ofKind("main");
        assert.equal(mainRequests.length, 6);
        // 第二个 Run 与 /reset 后的第三个 Run 都注入同一份记忆（追加在末尾，不改写前缀）。
        assert.match(String(mainRequests[3].body.messages.at(-1).content), /^<memory-context/);
        assert.match(String(mainRequests[5].body.messages.at(-1).content), /^<memory-context/);
        assert.match(String(mainRequests[5].body.messages.at(-1).content), /topics\/reset-rule\.md/);
        assert.ok(String(mainRequests[5].body.messages.at(-1).content).includes(body));
        assert.equal(mock.ofKind("selector").length, 2, "reset 清空去重状态后会重新选择");

        // 目录与索引不被 reset 删除。
        const index = await readFile(path.join(memoryDir, "MEMORY.md"), "utf8");
        assert.match(index, /topics\/reset-rule\.md/);
        assert.ok((await stat(path.join(memoryDir, "topics", "reset-rule.md"))).isFile());
      } finally {
        await mock.close();
      }
    });
  });
});

test("CLI 单次运行：退出前等待在飞抽取，进程退出码仍为 0", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const mock = await startMemoryMock({
        mainScript: [finalReply("noted")],
        extractorDelayMs: 150,
      });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, { args: ["remember that we never mock the database"] });

        assert.equal(run.code, 0, run.stderr);
        assert.ok(mock.ofKind("extractor").length >= 1, "flush 应该给抽取一个有界窗口");
        const memoryLine = run.stdout.split(/\r?\n/).find((line) => line.startsWith("[memory]"));
        assert.ok(memoryLine !== undefined, "退出前应打印记忆账单");
        // 账单必须在 flush 之后打印：延迟 150ms 的抽取已经结束，runs/requests 不能还是 0。
        assert.match(memoryLine, /extraction runs=1/);
        assert.match(memoryLine, /extraction runs=1 outcomes saved=0 done=1 other=0 started=1 completed=1 cancelled=0 failed=0 incomplete=0 inflight=0 skipped=0 reasons=none requests=\d+/);
        assert.doesNotMatch(memoryLine, /extraction runs=0 /);
      } finally {
        await mock.close();
      }
    });
  });
});

test("CLI 单次运行：延迟超过旧 3 秒的抽取在退出前完成并保存主题", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const mock = await startMemoryMock({
        mainScript: [finalReply("收到")],
        extractorScript: [
          callTool("extractor-save", "memory_save", {
            name: "提交前 typecheck",
            description: "提交前先跑 typecheck",
            type: "feedback",
            body: "以后提交前先跑 typecheck。\n",
            filename: "topics/commit-typecheck.md",
          }),
          finalReply("DONE"),
        ],
        extractorDelayMs: 4_000,
      });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, { args: ["以后提交前先跑 typecheck，只回复收到"] });

        assert.equal(run.code, 0, run.stderr);
        assert.ok(mock.ofKind("extractor").length >= 2, "延迟的抽取必须真的跑完两步");
        assert.equal(
          (await stat(path.join(memoryDir, "topics", "commit-typecheck.md"))).isFile(),
          true,
          "Extractor 保存的主题必须真的落盘",
        );

        const memoryLine = run.stdout.split(/\r?\n/).find((line) => line.startsWith("[memory]"));
        assert.ok(memoryLine !== undefined);
        assert.match(memoryLine, /extraction runs=1 outcomes saved=1 done=0 other=0 started=1 completed=1/);
        assert.match(memoryLine, /cancelled=0 failed=0 incomplete=0/);
        assert.match(memoryLine, /ops main=save:0,forget:0,failures:0,noops:0 files=\[\] extractor=save:1/);
      } finally {
        await mock.close();
      }
    });
  });
});

test("CLI 单次运行：注入被预算丢掉时，账单分别显示 rendered 与真实发送/丢弃", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      // 大量长描述把 MEMORY.md 推到接近 25KB；选中主题后渲染块远超请求硬上限。
      const topicsDir = path.join(memoryDir, "topics");
      await mkdir(topicsDir, { recursive: true });
      const description = "很长的描述".repeat(60);
      for (let index = 0; index < 80; index += 1) {
        const filename = `bulk-${String(index).padStart(3, "0")}.md`;
        await writeFile(
          path.join(topicsDir, filename),
          "---\n" +
            `name: ${JSON.stringify(`bulk-${index}`)}\n` +
            `description: ${JSON.stringify(description)}\n` +
            "metadata:\n  type: feedback\n  updated: 2026-01-01\n---\n\n" +
            `bulk body ${index}\n`,
          "utf8",
        );
      }
      const mock = await startMemoryMock({
        mainScript: [finalReply("done")],
        selectorSelections: [["topics/bulk-000.md"]],
      });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          CONTEXT_WINDOW_TOKENS: "10000",
          MAX_OUTPUT_TOKENS: "100",
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, { args: ["回忆上次的项目约定"] });

        assert.equal(run.code, 0, run.stderr);
        const [main] = mock.ofKind("main");
        assert.doesNotMatch(JSON.stringify(main.body.messages), /<memory-context>/);

        const memoryLine = run.stdout.split(/\r?\n/).find((line) => line.startsWith("[memory]"));
        assert.ok(memoryLine !== undefined, "退出前应打印记忆账单");
        const rendered = Number(/rendered_bytes=(\d+)/.exec(memoryLine)?.[1] ?? 0);
        const dropped = Number(/dropped_chars=(\d+)/.exec(memoryLine)?.[1] ?? 0);
        assert.ok(rendered > 0, "渲染层确实尝试注入过");
        assert.match(memoryLine, /dropped_blocks=1/);
        assert.ok(dropped > 0, "账单必须显示被 Core 丢掉的字符数");
        // 已丢掉的块不能算成已发送，也不能扣 32KB 额度。
        assert.match(memoryLine, /sent_chars=0/);
        assert.match(memoryLine, /cumulative_topic_bytes=0/);
        assert.match(memoryLine, /provider_calls=1/);
        assert.match(memoryLine, /selected=\[topics\/bulk-000\.md\]/);
        assert.match(memoryLine, /sent=\[\]/);
        assert.match(memoryLine, /ops main=save:0,forget:0,failures:0,noops:0/);
      } finally {
        await mock.close();
      }
    });
  });
});

test("TUI /reset：最终账单累计重置前 Agent 的瞬态统计，不把丢弃清零", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const topicsDir = path.join(memoryDir, "topics");
      await mkdir(topicsDir, { recursive: true });
      const description = "很长的描述".repeat(60);
      for (let index = 0; index < 80; index += 1) {
        const filename = `bulk-${String(index).padStart(3, "0")}.md`;
        await writeFile(
          path.join(topicsDir, filename),
          "---\n" +
            `name: ${JSON.stringify(`bulk-${index}`)}\n` +
            `description: ${JSON.stringify(description)}\n` +
            "metadata:\n  type: feedback\n  updated: 2026-01-01\n---\n\n" +
            `bulk body ${index}\n`,
          "utf8",
        );
      }
      const mock = await startMemoryMock({
        mainScript: [finalReply("done")],
        selectorSelections: [["topics/bulk-000.md"]],
      });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          CONTEXT_WINDOW_TOKENS: "10000",
          MAX_OUTPUT_TOKENS: "100",
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, { args: ["--tui"], input: "first task\n/reset\n/exit\n" });

        assert.equal(run.code, 0, run.stderr);
        const memoryLine = run.stdout.split(/\r?\n/).find((line) => line.startsWith("[memory]"));
        assert.ok(memoryLine !== undefined, "退出前应打印记忆账单");
        // 丢弃发生在 /reset 之前；最终 Agent 的统计是 0，账单必须保留旧 Agent 的那 1 次。
        assert.match(memoryLine, /dropped_blocks=1/);
        assert.match(memoryLine, /provider_calls=1/);
      } finally {
        await mock.close();
      }
    });
  });
});

test("记忆初始化失败：目录在 workspace 内时关闭记忆，任务仍然成功", async () => {
  await withWorkspace(async (workdir) => {
    const inside = path.join(workdir, "memory-inside-workspace");
    const mock = await startMemoryMock({ mainScript: [finalReply("task still works")] });
    try {
      const run = await runCli({
        AGENT_MEMORY: "1",
        AGENT_MEMORY_DIR: inside,
        BASE_URL: mock.url,
        MODEL: "mock-model",
        WORKDIR: workdir,
      });

      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /task still works/);
      assert.match(run.stderr, /\[memory\] disabled:.*outside the workspace/);
      const [main] = mock.ofKind("main");
      assert.deepEqual(memoryToolNames(main.body), []);
      assert.doesNotMatch(JSON.stringify(main.body.messages), /<memory-context>/);
      await assert.rejects(() => stat(inside), /ENOENT/);
    } finally {
      await mock.close();
    }
  });
});

/** 用只存在于主题正文的值区分索引与真正的选择结果。 */
async function runWithTopic(task, { tui = false, overlapSelection = false } = {}) {
  return withWorkspace(async (workdir) => withMemoryDir(async (memoryDir) => {
    const store = new MemoryStore(memoryDir);
    await store.initialize();
    const saved = await store.save({
      name: "Testing rule",
      type: "feedback",
      description: "Integration tests",
      body: "Use test-cluster-42.",
    });
    const mock = await startMemoryMock({
      mainScript: [finalReply("好的")],
      selectorSelections: [[saved.filename]],
      overlapSelection,
      selectorDelayMs: 50,
    });
    try {
      const run = await runCli({
        WORKDIR: workdir,
        AGENT_MEMORY: "1",
        AGENT_MEMORY_DIR: memoryDir,
        BASE_URL: mock.url,
        MODEL: "mock-model",
      }, tui ? { args: ["--tui"], input: task + "\n/exit\n" } : { args: [task] });
      assert.equal(run.code, 0, run.stderr);
      return mock.requests;
    } finally {
      await mock.close();
    }
  }));
}

test("纯寒暄：有候选也只发主请求，混合指令仍做选择和抽取", async () => {
  for (const task of ["  你好！ ", "谢谢。", "THANK YOU!"]) {
    const requests = await runWithTopic(task);
    assert.deepEqual(requests.map(({ kind }) => kind), ["main"], task);
  }
  const requests = await runWithTopic("你好，记得上次的约定吗？请更正测试规则");
  assert.deepEqual(requests.map(({ kind }) => kind), ["selector", "main", "extractor"]);
});

test("普通 CLI 首请求不等慢选择器，明确回忆两入口都能拿到正文", async () => {
  const ordinary = await runWithTopic("解释这段代码", { overlapSelection: true });
  assert.ok(ordinary.some(({ kind }) => kind === "selector"));
  const first = ordinary.find(({ kind }) => kind === "main");
  assert.doesNotMatch(JSON.stringify(first.body.messages), /test-cluster-42/);

  for (const [task, tui] of [
    ["这个项目对 mock 的规则是什么？", false],
    ["按项目约定，运行检查应该用哪条命令？", true],
    ["What did we agree on last time?", false],
    ["Recall the testing rules", true],
  ]) {
    const requests = await runWithTopic(task, { tui });
    const main = requests.find(({ kind }) => kind === "main");
    assert.match(String(main.body.messages.at(-1).content), /test-cluster-42/, task);
  }
});

test("中英文显式回忆：查询历史决定、偏好或保存的规则，首请求须有正文", async () => {
  for (const [task, tui] of [
    ["我们定下的测试命令是什么？", false],
    ["上次的测试命令是什么？", true],
    ["我们上次选了哪个数据库？", false],
    ["之前用哪种方式发布", true],
    ["我们当时是怎么定的测试策略？", false],
    ["请回忆测试策略", true],
    ["帮我查一下我保存过的测试规则", true],
    ["What did I tell you about database tests?", false],
    ["Which test setup do I prefer?", true],
  ]) {
    const requests = await runWithTopic(task, { tui });
    assert.deepEqual(requests.map(({ kind }) => kind), ["selector", "main", "extractor"], task);
    assert.match(String(requests[1].body.messages.at(-1).content), /test-cluster-42/, task);
  }
});

test("普通开发任务：提到记忆、提交顺序、既有实现或召回指标也不阻塞首请求", async () => {
  for (const [task, tui] of [
    ["优化记忆系统，提交前运行测试", false],
    ["修复之前版本的偏好设置页面", true],
    ["修复上次提交引入的错误", false],
    ["更新我们之前约定的测试脚本", true],
    ["测试命令是什么？", false],
    ["修复上次的错误。怎么运行测试？", true],
    ["查看记忆模块的测试覆盖率", false],
    ["Refactor the existing rules parser and run the earlier tests", false],
    ["Improve recall for our memory cache", true],
  ]) {
    const requests = await runWithTopic(task, { tui, overlapSelection: true });
    assert.deepEqual(requests.map(({ kind }) => kind).sort(), ["extractor", "main", "selector"], task);
    const main = requests.find(({ kind }) => kind === "main");
    assert.doesNotMatch(JSON.stringify(main.body.messages), /test-cluster-42/, task);
  }
});

test("没有候选记忆：不调用选择器模型", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const mock = await startMemoryMock({ mainScript: [finalReply("no memory yet")] });
      try {
        const run = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        });

        assert.equal(run.code, 0, run.stderr);
        assert.equal(mock.ofKind("selector").length, 0, "空记忆目录不该发选择器请求");
        assert.equal(mock.ofKind("main").length, 1);
      } finally {
        await mock.close();
      }
    });
  });
});

test("直接装配：记忆只存在于请求视图，不进入 agent.transcript；system 只有规则", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const body = "DIRECT_BODY_SECRET: prefer the real database.";
      const store = new MemoryStore(memoryDir);
      await store.initialize();
      await store.save({
        name: "Direct rule",
        description: "Directly assembled memory.",
        type: "feedback",
        body,
        filename: "topics/direct-rule.md",
      });

      let selectionCalls = 0;
      const selector = {
        async chat() {
          selectionCalls++;
          return {
            message: {
              role: "assistant",
              content: JSON.stringify({ selected_memories: ["topics/direct-rule.md"] }),
            },
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          };
        },
      };
      const signal = new AbortController().signal;
      const memory = new MemorySession({
        root: workdir,
        env: { AGENT_MEMORY_DIR: memoryDir },
        selectorClient: selector,
        extractorClient: selector,
        signal,
      });
      await memory.initialize();
      assert.equal(memory.stats().enabled, true);
      await memory.prepareRun("tell me about the direct rule");
      await memory.waitForPrefetch();

      const chat = createScriptedChat([finalReply("ok")]);
      const agent = new Agent({
        llm: chat,
        tools: new ToolRegistry(memory.createMainTools()),
        systemPrompt: `BASE PROMPT\n\n${memory.systemRules()}`,
        transientContext: () => memory.contextMessage(),
      });
      await agent.run("tell me about the direct rule");

      assert.equal(selectionCalls, 1);
      const request = chat.requests[0].messages;
      assert.equal(request[0].role, "system");
      assert.match(String(request[0].content), /cross-session memory/);
      assert.ok(!String(request[0].content).includes(body), "记忆正文不能进 system");
      // 真实任务保持原位；记忆块追加在末尾，稳定前缀不被改写。
      assert.equal(request[1].role, "user");
      assert.equal(request[1].content, "tell me about the direct rule");
      assert.equal(request[2].role, "user");
      assert.match(String(request[2].content), /^<memory-context/);
      assert.ok(String(request[2].content).includes(body));

      const transcript = JSON.stringify(agent.transcript);
      assert.doesNotMatch(transcript, /<memory-context>/);
      assert.ok(!transcript.includes(body), "注入块不能进 transcript");
    });
  });
});

/** 拉起 CLI 但不等待退出；用于在请求进行中强杀。 */
function startCli(env, args) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    env: {
      ...process.env,
      API_KEY: "test-key",
      OPENAI_API_KEY: "",
      AGENT_PERMISSION: "",
      AGENT_MEMORY: "0",
      AGENT_SESSION: "0",
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

/** 轮询一个确定性事件（mock 请求到达/主题文件出现），不靠固定 sleep 猜时序。 */
async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error("timed out waiting for test event");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("真实 CLI：抽取请求中被 SIGKILL，下一次启动恢复并只写一次", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const history = path.join(memoryDir, "sessions");
      const firstMock = await startMemoryMock({
        mainScript: [finalReply("收到")],
        extractorDelayMs: 30_000,
      });
      try {
        const cli = startCli({
          AGENT_MEMORY: "1", AGENT_SESSION: "1", AGENT_SESSION_DIR: history,
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: firstMock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, ["以后提交前先跑 typecheck，只回复收到"]);
        await waitFor(() => firstMock.ofKind("extractor").length >= 1);
        process.kill(cli.child.pid, "SIGKILL");
        await cli.done;

        const records = await readdir(path.join(memoryDir, "outbox"));
        assert.ok(
          records.some((name) => name.endsWith(".json")),
          "被强杀后 Outbox 必须留下 job 记录",
        );
      } finally {
        await firstMock.close();
      }

      const [first] = (await readdir(history)).filter((name) => name.endsWith(".jsonl"));
      const secondMock = await startMemoryMock({
        mainScript: [finalReply("收到")],
        extractorScript: [
          callTool("recover-save", "memory_save", {
            name: "提交前 typecheck（恢复）",
            description: "从 Outbox 恢复的长期决定",
            type: "feedback",
            body: "以后提交前先跑 typecheck。\n",
            filename: "topics/recovered-typecheck.md",
          }),
          finalReply("DONE"),
        ],
      });
      try {
        const second = await runCli({
          AGENT_MEMORY: "1", AGENT_SESSION: "1", AGENT_SESSION_DIR: history,
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: secondMock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, { args: ["以后提交前先跑 typecheck，只回复收到"] });
        assert.equal(second.code, 0, second.stderr);
        assert.ok(secondMock.ofKind("extractor").length >= 1, "第二次启动必须真的恢复");
        assert.equal(
          (await stat(path.join(memoryDir, "topics", "recovered-typecheck.md"))).isFile(),
          true,
        );
        const saved = await readFile(path.join(memoryDir, "topics", "recovered-typecheck.md"), "utf8");
        assert.ok(saved.includes(first.slice(0, -6)), "恢复任务的来源必须是原始会话");
        const topics = (await readdir(path.join(memoryDir, "topics")))
          .filter((name) => name.endsWith(".md"));
        assert.equal(topics.filter((name) => name.includes("typecheck")).length, 1);
        const memoryLine = second.stdout.split(/\r?\n/).find((line) => line.startsWith("[memory]"));
        assert.ok(memoryLine !== undefined);
        assert.match(memoryLine, /outbox .*recovered=1/);
        assert.match(memoryLine, /pending=0/);
      } finally {
        await secondMock.close();
      }
    });
  });
});

test("真实 CLI：保存成功后 SIGKILL，下一次启动拒绝重放、不制造重复主题", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const firstMock = await startMemoryMock({
        mainScript: [finalReply("收到")],
        extractorScript: [
          callTool("save-before-crash", "memory_save", {
            name: "崩溃前保存",
            description: "保存成功后进程被杀",
            type: "project",
            body: "只应保存一次。\n",
            filename: "topics/crash-once.md",
          }),
          finalReply("DONE"),
        ],
        extractorTailDelayMs: 1_000,
      });
      try {
        const cli = startCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: firstMock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, ["记住这条项目决定，只回复收到"]);
        await waitFor(async () => {
          try {
            return (await stat(path.join(memoryDir, "topics", "crash-once.md"))).isFile();
          } catch {
            return false;
          }
        });
        process.kill(cli.child.pid, "SIGKILL");
        await cli.done;
      } finally {
        await firstMock.close();
      }

      const secondMock = await startMemoryMock({
        mainScript: [finalReply("收到")],
        extractorReply: "DONE",
      });
      try {
        const second = await runCli({
          AGENT_MEMORY: "1",
          AGENT_MEMORY_DIR: memoryDir,
          BASE_URL: secondMock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
        }, { args: ["hi"] });
        assert.equal(second.code, 0, second.stderr);
        assert.equal(
          secondMock.ofKind("extractor").length,
          0,
          "基线已变时不能重放整个 job",
        );
        const topics = (await readdir(path.join(memoryDir, "topics")))
          .filter((name) => name.endsWith(".md"));
        assert.equal(topics.filter((name) => name === "crash-once.md").length, 1);
        const memoryLine = second.stdout.split(/\r?\n/).find((line) => line.startsWith("[memory]"));
        assert.ok(memoryLine !== undefined);
        assert.match(memoryLine, /outbox .*uncertain=1/);
      } finally {
        await secondMock.close();
      }
    });
  });
});

test("真实 CLI：重置后新主题只引用新会话，删除保护跟随来源", async () => {
  await withWorkspace(async (workdir) => {
    await withMemoryDir(async (memoryDir) => {
      const history = path.join(memoryDir, "sessions");
      const mock = await startMemoryMock({
        mainScript: [finalReply("hi"), callTool("save", "memory_save", {
          name: "Rule", description: "Project rule", type: "project",
          body: "Run typecheck before commit.", filename: "topics/rule.md",
        }), finalReply("done")],
      });
      const env = {
        AGENT_MEMORY: "1", AGENT_MEMORY_DIR: memoryDir, AGENT_SESSION: "1", AGENT_SESSION_DIR: history,
        BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir,
      };
      try {
        const result = await runCli(env, { args: ["--tui"], input: "hello\n/reset\nremember typecheck\n/exit\n" });
        assert.equal(result.code, 0, result.stderr);
        const files = (await readdir(history)).filter((name) => name.endsWith(".jsonl"));
        assert.equal(files.length, 2);
        const topic = await readFile(path.join(memoryDir, "topics/rule.md"), "utf8");
        for (const file of files) {
          const source = (await readFile(path.join(history, file), "utf8")).includes("remember typecheck");
          const id = file.slice(0, -6);
          assert.equal(topic.includes(id), source);
          const forget = await runCli(env, { args: ["--tui"], input: "/forget-session " + id + "\n/exit\n" });
          assert.equal(forget.code, 0, forget.stderr);
          assert.equal((await readdir(history)).includes(file), source);
        }
      } finally {
        await mock.close();
      }
    });
  });
});
