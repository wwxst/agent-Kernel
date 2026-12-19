/**
 * 文件目的：整体测试 —— 真的启动一个程序，用一个本地假服务冒充模型。
 *
 * 这一层只验证「零件装得对不对」：配置读到了没有、程序正常退出没有、
 * 屏幕上有没有进度、发给模型的请求格式对不对。内部的细节留给各自的单元测试。
 *
 * 文件职责：`src/cli.ts` 这一处缝 —— 环境变量、参数、退出码、stdout、请求体形状、TUI 组装。
 * 不测循环、工具、客户端本身的行为（各有单元测试）。
 *
 * 内容目录：
 *   - 假服务：`startMock()` 按脚本回放，可模拟 usage、中断、SSE 未完成、HTTP 状态码。
 *   - 配置与参数：占位 Key 不发请求、空白 Key 回退、缺 Key 直接失败、`--cwd` 生效与报错、
 *     `--help` 不提已移除的开关、`--permission` / `--repl` / `AGENT_PERMISSION` 传入即报错。
 *   - 端到端：写文件 → 读回 → 收尾，请求体是 OpenAI 兼容形状；工作区外绝对路径可读。
 *   - 失败路径：步数上限、token 预算、Shell 非零退出、流式中断撤销草稿，都带 usage 与非零退出码。
 *   - TUI 组装：状态栏、运行记录、统计、会话命令、初始任务、语言切换、重试状态、无 TTY 行为。
 *   - 展示细节：阶段提示、台词不影响请求、精简/详细模式、控制字符只显示转义文本。
 *   - 项目指令：工作区有 `AGENTS.md` 时注入系统提示，没有就不注入。
 *   - 技能：`.agents/skills` 的目录进系统提示、目录里的路径真能被 `read` 打开、`--cwd` 换项目时跟着换、
 *     用户级与项目级同名时的优先级、长技能文件读出来会明确报告截断、增删改后下一轮就更新、
 *     三种角色都发现技能且子 Agent 不继承父 Agent 读过的正文。
 *   - TodoWrite 会话：跨 Run 保留计划记录，/reset 清空旧会话并允许创建新计划；
 *     /reset 复用 Workspace，后台任务仍可被 shell-output / shell-kill 接管。
 *   - 委派（run_subagent）：子 Agent 用独立上下文、只回一条结果；两种角色拿到的工具与提示不同；
 *     Worker 的 shell 没有 background；子 Agent 预算取「配置与上限的较小值」。
 *
 * 模块关系：以子进程启动 `src/cli.ts`，依赖 `test/support/harness.mjs` 造消息与临时工作区，
 * 由 `npm test` 启动。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CANNED_SUMMARY, callTool, finalReply, withWorkspace } from "./support/harness.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliPath = path.join(projectRoot, "src", "cli.ts");

/**
 * 每个进程一个空的主目录：用户级技能（`~/.agents/skills`）会进系统提示，
 * 跑测试的人本机装了什么技能不该改变断言结果。要测用户级技能的用例自己传 HOME。
 */
const isolatedHome = mkdtempSync(path.join(tmpdir(), "agent-home-"));
after(() => rmSync(isolatedHome, { recursive: true, force: true }));

/** 启动 mock 服务，按脚本回放模型的响应；请求次数超出脚本时重复最后一条。 */
async function startMock(script, { usage, interruptAtTurn, incompleteAtTurns = [], httpStatus = 200,
  httpErrorMessage = "mock provider rejected request", summary } = {}) {
  const requests = [];
  const summaryIndexes = new Set();
  let turn = 0;

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const requestBody = JSON.parse(body);
      // 摘要请求（上下文压缩让模型写交接摘要）单独认：它带摘要专用的系统提示。
      // 这类请求不消耗脚本项，否则「第几次业务请求回什么」会被它挤掉，测试就变成在数请求。
      const isSummary = Array.isArray(requestBody.messages) && requestBody.messages[0]?.role === "system" &&
        String(requestBody.messages[0].content ?? "").includes("create a detailed summary of the conversation so far");
      if (isSummary) summaryIndexes.add(requests.length);
      requests.push(requestBody);
      if (isSummary) {
        const content = summary ?? CANNED_SUMMARY;
        if (requestBody.stream === true) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        }));
        return;
      }
      const currentTurn = turn++;
      const message = script[Math.min(currentTurn, script.length - 1)];

      const status = Array.isArray(httpStatus) ? httpStatus[Math.min(currentTurn, httpStatus.length - 1)] : httpStatus;
      if (status !== 200) {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: httpErrorMessage } }));
        return;
      }

      // CLI 走流式：把同一条 message 包装成 SSE，让端到端测试也经过真实的解析路径。
      if (JSON.parse(body).stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const frame = (delta, finish_reason = null, extra = {}) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`;
        // 先吐合法增量再给损坏的帧：验证请求失败时正文尚未被 Agent 确认。
        if (currentTurn === interruptAtTurn) {
          response.write(frame({ content: "UNCONFIRMED_SECOND_REQUEST" }));
          response.end("data: {broken-json}\n\n");
          return;
        }
        if (incompleteAtTurns.includes(currentTurn)) {
          response.write(frame({ content: "UNCONFIRMED_CHUNK" }));
          response.end("data: [DONE]\n\n");
          return;
        }
        // 一条完整的 delta 就够 CLI 用；分片拼装由 llm.test.mjs 单独覆盖。
        const turnUsage = Array.isArray(usage) ? usage[Math.min(currentTurn, usage.length - 1)] : usage;
        response.write(frame({ ...message }));
        response.write(frame({}, message.tool_calls?.length ? "tool_calls" : "stop"));
        if (turnUsage !== undefined) response.write(`data: ${JSON.stringify({ choices: [], usage: turnUsage })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }

      response.writeHead(200, { "content-type": "application/json" });
      const payload = {
        choices: [
          // finish_reason 必须和 tool_calls 一致：带调用就是 tool_calls，否则是 stop。
          { index: 0, message, finish_reason: message.tool_calls?.length ? "tool_calls" : "stop" },
        ],
      };
      const turnUsage = Array.isArray(usage) ? usage[Math.min(currentTurn, usage.length - 1)] : usage;
      if (turnUsage !== undefined) payload.usage = turnUsage;
      response.end(JSON.stringify(payload));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    /** 只挑出摘要请求：它的下标不算在脚本轮次里。 */
    summaryRequests: () => requests.filter((_, index) => summaryIndexes.has(index)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 拉起一个 agent 进程，返回退出码与两路输出。 */
function runCli(env, { args = ["do the task"], input } = {}) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    // API_KEY 给个假值：测试里没有真实网络请求（缺 Key 的用例会显式覆盖它）。
    // AGENT_PERMISSION 显式清空：本机 shell 或 .env 里若残留它，启动会直接报错；
    // 要测「已移除」的用例自己传值。
    // HOME / USERPROFILE 指向空目录：用户级技能目录不跟着开发机的安装情况漂移（见 isolatedHome）。
    env: {
      ...process.env,
      API_KEY: "test-key",
      OPENAI_API_KEY: "",
      AGENT_PERMISSION: "",
      // 现有 CLI 用例默认关闭 Auto Memory：不开记忆目录、不发选择/抽取请求。
      // 专项记忆生命周期测试显式开启并给隔离的 AGENT_MEMORY_DIR。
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

test("TUI：.env.example 占位 Key 不能冒充已配置模型，也不能发出请求", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("not reached")]);
    try {
      const run = await runCli(
        { API_KEY: "sk-your-key-here", OPENAI_API_KEY: "", BASE_URL: mock.url, MODEL: "mock-demo", WORKDIR: workdir },
        { args: ["--tui", "hello"], input: "/exit\n" },
      );
      assert.equal(run.code, 1);
      assert.match(run.stderr, /Model not configured/);
      assert.match(run.stderr, /missing API_KEY/);
      assert.equal(mock.requests.length, 0, "占位配置不能发起模型调用");
      assert.doesNotMatch(run.stdout, /Thinking|Failed|请求|tokens/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：显式外部 Mock 演示有标识，不能仅凭 mock-demo 模型名宣称连接成功", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("demo answer")]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-demo", AGENT_DEMO: "1", WORKDIR: workdir },
        { args: ["--tui", "hello"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /mock-demo \[demo: external mock\]/);
      assert.match(run.stdout, /demo answer/);
      assert.equal(mock.requests.length, 1);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：SSE 无完成标记分类为模型回复中断，英文/中文各只展示一条错误摘要", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("never confirmed")], { incompleteAtTurns: [0, 1] });
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-demo", WORKDIR: workdir },
        { args: ["--tui"], input: "hello\n你好\n/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.equal(mock.requests.length, 2);
      assert.equal((run.stdout.match(/Model service unavailable/g) ?? []).length, 1);
      assert.equal((run.stdout.match(/模型服务不可用/g) ?? []).length, 1);
      assert.match(run.stdout, /previously shown preview is discarded|previously shown preview is discarded/i);
      assert.match(run.stdout, /此前显示的草稿已作废/);
      assert.doesNotMatch(run.stdout, /技术详情：|Technical details：/);
      assert.doesNotMatch(run.stdout, /\[stream interrupted: unconfirmed text discarded\]/);
      assert.doesNotMatch(run.stdout, /【流式响应中断：未确认正文已丢弃】/);
      assert.doesNotMatch(run.stdout, /model: never confirmed/);
      assert.match(run.stdout, /请求=2/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：401 明确提示鉴权失败，不误报为 SSE 中断", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("ignored")], { httpStatus: 401 });
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        { args: ["--tui", "hello"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /Model authentication failed/);
      assert.match(run.stdout, /HTTP 401/);
      assert.doesNotMatch(run.stdout, /Model response interrupted|stream interrupted/);
      assert.equal(mock.requests.length, 1);
    } finally {
      await mock.close();
    }
  });
});

/** 顺手把 CLI 会话写出的 JSONL 解析出来，用来取 `/compact` 需要的稳定消息 UUID。 */
function sessionRecords(file) {
  return readFile(file, "utf8").then((text) => text.split("\n")
    .filter((line) => line.trim() !== "").map((line) => JSON.parse(line)));
}

test("TUI：/compact 是本地命令，不进任务路径；自定义要求进入摘要请求", async () => {
  await withWorkspace(async (workdir) => {
    const long = "C".repeat(12_000);
    const mock = await startMock([
      finalReply("first long answer " + long),
      finalReply("second long answer " + long),
    ]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        {
          args: ["--tui"],
          // /compact 后跟自定义要求；末尾还有一个普通任务，确认命令没有把后续输入吃掉。
          input: "first task\nsecond task\n/compact keep the deploy checklist\n/compactFoo is a task\n/exit\n",
        },
      );
      assert.equal(run.code, 0, run.stderr);
      // 命令本身只产生一行压缩状态，不认识成用户任务。
      assert.match(run.stdout, /\[compact\] done/);
      // 只有精确的 /compact（可带参数）是命令；`/compactFoo ...` 仍是普通任务。
      assert.doesNotMatch(run.stdout, /you: \/compact(?: |$)/m);
      assert.match(run.stdout, /you: \/compactFoo is a task/);
      // 摘要请求真的带上了自定义要求；它只出现在摘要输入里。
      const summary = mock.summaryRequests()[0];
      assert.ok(summary !== undefined, "手动压缩必须发摘要请求");
      assert.match(String(summary.messages[1]?.content ?? ""), /keep the deploy checklist/);
      // 摘要请求不带工具。
      assert.equal(summary.tools?.length ?? 0, 0);
      // 未知命令 /compactFoo 仍是普通任务，会真的发一次业务请求。
      assert.match(run.stdout, /you: \/compactFoo is a task/);
      // 统计行把摘要请求单独列出，不混进 requests。
      assert.match(run.stdout, /summaries=1/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：/compact up_to <uuid> 把稳定锚点交给 Agent，范围压缩不进任务路径", async () => {
  await withWorkspace(async (workdir) => {
    const sessions = await mkdtemp(path.join(tmpdir(), "agent-cli-compact-sessions-"));
    const mock = await startMock([
      finalReply("first long answer " + "C".repeat(12_000)),
      finalReply("second long answer " + "C".repeat(12_000)),
    ]);
    try {
      // 先跑一轮业务任务，让会话 JSONL 里有真实的消息 UUID 可用。
      const seed = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir,
          AGENT_SESSION: "1", AGENT_SESSION_DIR: sessions },
        { args: ["--tui", "seed task"], input: "/exit\n" },
      );
      assert.equal(seed.code, 0, seed.stderr);
      const files = (await import("node:fs/promises")).readdir(sessions);
      const jsonl = path.join(sessions, (await files)[0]);
      const userRecord = (await sessionRecords(jsonl)).find((record) =>
        record.type === "assistant" && String(record.message?.content ?? "").startsWith("first long answer"));
      assert.ok(userRecord?.uuid, "需要真实消息 UUID 才能测部分压缩");

      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir,
          AGENT_SESSION: "1", AGENT_SESSION_DIR: sessions },
        { args: ["--tui"], input: `/compact up_to ${userRecord.uuid}\n/compact sideways ${userRecord.uuid}\n/exit\n` },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /\[compact\] (?:done|not compacted)/);
      assert.doesNotMatch(run.stdout, /you: \/compact up_to /m);
      // 非法方向不劫持用户输入，按普通任务处理。
      assert.match(run.stdout, /no removable history to summarize/);
      assert.equal(mock.summaryRequests().length, 0, "锚点没有可移除历史时不花摘要请求");
    } finally {
      await mock.close();
      await rm(sessions, { recursive: true, force: true });
    }
  });
});

test("TUI：transcript 选择器交给 CLI 的锚点来自真实会话记录，而不是视图下标", async () => {
  await withWorkspace(async (workdir) => {
    const sessions = await mkdtemp(path.join(tmpdir(), "agent-cli-select-sessions-"));
    // 选择器把「展示行」交给 CLI；这里验证 CLI 使用的解析器会把同一展示行映射回
    // 种子会话里的真实记录 UUID。界面自身的按键流由 test/tui.test.mjs 覆盖。
    const mock = await startMock([
      finalReply("first answer"),
      finalReply("second answer"),
    ]);
    try {
      const seed = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir,
          AGENT_SESSION: "1", AGENT_SESSION_DIR: sessions },
        { args: ["--tui", "seed task"], input: "/exit\n" },
      );
      assert.equal(seed.code, 0, seed.stderr);
      const files = await readdir(sessions);
      const jsonl = path.join(sessions, files[0]);
      const records = await sessionRecords(jsonl);
      const assistant = records.find((record) =>
        record.type === "assistant" && String(record.message?.content ?? "").startsWith("first answer"));
      assert.ok(assistant?.uuid, "种子会话里要有真实 assistant 记录");

      // 纯映射：CLI 与 TUI 共用 resolveTranscriptAnchor。这里用种子会话的视图验证：
      // 选中「first answer」这条展示行时，解析出的正是它的记录 UUID。
      const { resolveTranscriptAnchor } = await import("../src/ui/tui.ts");
      const { openSession } = await import("../src/session/session.ts");
      // openSession 默认新建会话；这里必须按种子文件的会话 ID 恢复，才能看到同一条记录。
      const sessionId = path.basename(jsonl, ".jsonl");
      const reopened = await openSession({ root: workdir, directory: sessions, resumeId: sessionId, batchDelayMs: 0 });
      try {
        const state = reopened.compactState();
        const view = reopened.view;
        // `view.messages` 不含 system；解析器的输入是 Agent Transcript（system 在最前）。
        const transcript = [{ role: "system", content: "sys" }, ...view.messages];
        const index = state.messageUuids.indexOf(assistant.uuid);
        assert.ok(index >= 0, "种子 assistant 仍在有效视图里");
        const firstLine = String(transcript[index + 1].content).split("\n")[0];
        assert.equal(resolveTranscriptAnchor(
          transcript,
          state.messageUuids,
          { role: "assistant", messageText: firstLine, occurrence: 0 },
        ), assistant.uuid, "解析结果必须是真实记录 UUID，不能是下标");
      } finally {
        await reopened.close();
      }
    } finally {
      await mock.close();
      await rm(sessions, { recursive: true, force: true });
    }
  });
});

test("完整跑通：写文件 → 读回 → 收尾，请求体是 OpenAI 兼容形状", async () => {
  await withWorkspace(async (workdir) => {
    // 思考模式下模型会带回 reasoning_content：请求里带了 tools 时，它必须原样回传，否则 API 会 400。
    const firstTurn = callTool("call_write", "write", { path: "hello.txt", content: "hello from agent\n" });
    firstTurn.reasoning_content = "先写文件，再读回来确认。";
    // 厂商私有字段不认识，不该被原样转发回 API。
    firstTurn.annotations = [{ type: "url_citation", url: "https://example.com" }];

    const mock = await startMock([
      firstTurn,
      callTool("call_read", "read", { path: "hello.txt" }),
      finalReply("done: created hello.txt"),
    ]);

    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, `agent exited with ${run.code}\n${run.stderr}`);

      // 文件真的落盘了，最终回复也打印出来了
      assert.equal(await readFile(path.join(workdir, "hello.txt"), "utf8"), "hello from agent\n");
      assert.match(run.stdout, /done: created hello\.txt/);
      assert.match(run.stdout, /wrote 17 chars to hello\.txt/);
      // 只有一种权限：完全访问。
      assert.match(run.stdout, /access: +full-access/);

      // 第一次请求：system 在最前，四个工具按协议格式发过去
      const first = mock.requests[0];
      assert.equal(first.messages[0].role, "system");
      assert.match(first.messages[0].content, /full access/);
      assert.equal(first.messages[1].role, "user");
      assert.equal(first.max_tokens, 8192, "单次输出上限要随请求发出去");
      assert.deepEqual(
        first.tools.map((tool) => tool.function.name),
        ["read", "write", "edit", "glob", "grep", "ls", "shell", "shell-output", "shell-kill", "todo_write", "run_subagent"],
      );

      // mock 不回 usage：成本摘要必须写 at least，不能把「已统计到 0」说成「只花了 0」。
      assert.match(run.stdout, /\[usage\] requests=3 tool_calls=2 tokens=at least 0/);
      assert.match(run.stdout, /3 request\(s\) without usage/);

      // 第三次请求：assistant 与 tool 严格交替，结果靠 tool_call_id 配对
      const third = mock.requests[2].messages;
      assert.deepEqual(
        third.map((message) => message.role),
        ["system", "user", "assistant", "tool", "assistant", "tool"],
      );
      // 思维链跟着 assistant 消息一起回传了（漏了它，真实 API 会 400）
      assert.equal(third[2].reasoning_content, "先写文件，再读回来确认。");
      // 但不认识的厂商字段被丢掉，不会原样转发（严格端点会因此 400）
      assert.equal(third[2].annotations, undefined);
      const readResult = third.filter((message) => message.role === "tool").at(-1);
      assert.equal(readResult.tool_call_id, "call_read");
      assert.match(readResult.content, /hello from agent/);
    } finally {
      await mock.close();
    }
  });
});

test("CLI：模型流式请求中断时声明草稿失效，不冒充已确认回复", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("ignored")], { interruptAtTurn: 0 });
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.notEqual(run.code, 0);
      assert.match(run.stdout, /UNCONFIRMED_SECOND_REQUEST/);
      assert.doesNotMatch(run.stdout, /\[stream interrupted: unconfirmed text discarded\]/);
      assert.match(run.stderr, /Model service unavailable/);
      assert.match(run.stderr, /preview is discarded/);
      assert.doesNotMatch(run.stdout, /model \(confirmed\): UNCONFIRMED_SECOND_REQUEST/);
    } finally {
      await mock.close();
    }
  });
});

test("工作区外路径：绝对路径可以直接读取，不再当作越界", async () => {
  await withWorkspace(async (workdir) => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), "agent-kernel-outside-"));
    const outsideFile = path.join(outsideDir, "outside.txt");
    await writeFile(outsideFile, "outside content\n");
    const mock = await startMock([
      callTool("call_1", "read", { path: outsideFile }),
      finalReply("read outside file"),
    ]);

    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, `agent exited with ${run.code}\n${run.stderr}`);
      assert.match(run.stdout, /read outside file/);

      const toolMessage = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.match(toolMessage.content, /outside content/);
      assert.doesNotMatch(toolMessage.content, /ERROR/);
    } finally {
      await mock.close();
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

test("步数上限：退出码 1，stderr 说明原因，失败路径仍输出 usage", async () => {
  await withWorkspace(async (workdir) => {
    // 只有一条脚本，且永远是工具调用：不设上限就会无限循环。
    const mock = await startMock([callTool("call_loop", "ls", { path: "." })], {
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    });

    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir, MAX_STEPS: "2" });
      assert.equal(run.code, 1);
      assert.match(run.stderr, /step limit 2 reached/);
      assert.equal(mock.requests.length, 2, "should stop after exactly MAX_STEPS model calls");
      // 第 1 次的工具执行了，第 2 次是收尾请求、工具没跑；两次请求的花费都要算。
      assert.match(run.stdout, /\[usage\] requests=2 tool_calls=1 tokens=220 \(prompt=200 completion=20\)/);
      assert.match(run.stdout, /task failed/);
    } finally {
      await mock.close();
    }
  });
});

test("失败路径：token 预算超限时也输出 usage 与超预算状态", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([callTool("call_1", "ls", { path: "." })], {
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    });

    try {
      const run = await runCli({
        BASE_URL: mock.url,
        MODEL: "mock-model",
        WORKDIR: workdir,
        MAX_TOTAL_TOKENS: "100",
      });

      assert.equal(run.code, 1);
      assert.match(run.stderr, /token budget 100 reached/);
      assert.match(run.stdout, /\[usage\] requests=1 tool_calls=0 tokens=110/);
      assert.match(run.stdout, /budget exceeded \(limit=100\) · task failed/);
    } finally {
      await mock.close();
    }
  });
});

test("缺少 API Key：不联网，直接以退出码 1 结束", async () => {
  const run = await runCli({ API_KEY: "" });

  assert.equal(run.code, 1);
  assert.match(run.stderr, /missing API_KEY/);
});

test("API Key：空白值算没填，回退到 OPENAI_API_KEY", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("fallback ok")]);
    try {
      const run = await runCli({
        API_KEY: "   ",
        OPENAI_API_KEY: "fallback-key",
        BASE_URL: mock.url,
        MODEL: "mock-model",
        WORKDIR: workdir,
      });

      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /fallback ok/);
    } finally {
      await mock.close();
    }
  });
});

test("API Key：只有空白值时按缺失处理", async () => {
  const run = await runCli({ API_KEY: "   ", OPENAI_API_KEY: "" });

  assert.equal(run.code, 1);
  assert.match(run.stderr, /missing API_KEY/);
});

test("--permission 已移除：明确报错，不调用模型", async () => {
  const mock = await startMock([finalReply("should not be reached")]);
  try {
    const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model" }, { args: ["--permission", "read-only", "do the task"] });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /--permission was removed/);
    assert.match(run.stdout, /usage:/);
    assert.equal(mock.requests.length, 0, "被移除的开关不能产生模型调用");
  } finally {
    await mock.close();
  }
});

test("shell：无 TTY 也能直接执行，不需要审批", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("call_shell", "shell", { command: "echo shell-ran" }),
      finalReply("shell done"),
    ]);

    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });

      assert.equal(run.code, 0, run.stderr);
      const toolMessage = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.match(toolMessage.content, /shell-ran/);
      assert.doesNotMatch(toolMessage.content, /approval|permission denied/);
      assert.doesNotMatch(run.stdout, /\[permission\]|allow once/);
    } finally {
      await mock.close();
    }
  });
});

test("--cwd：工作区指向另一个目录，项目本身不用搬过去", async () => {
  await withWorkspace(async (target) => {
    const mock = await startMock([
      callTool("call_write", "write", { path: "opened.txt", content: "hello" }),
      finalReply("done"),
    ]);

    try {
      // 进程仍然从项目目录启动（runCli 的 cwd 就是 projectRoot），工作区却落在 target：
      // 这就是「像 Claude Code 那样打开一个目录」——工具看到的是 target，不是仓库。
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: "" },
        { args: ["--cwd", target, "写个文件"] },
      );

      assert.equal(run.code, 0, run.stderr);
      assert.ok(run.stdout.includes(`workspace: ${target}`));
      assert.equal(await readFile(path.join(target, "opened.txt"), "utf8"), "hello");
      // 文件只能落在被打开的目录里：仓库根目录不该多出任何东西。
      await assert.rejects(readFile(path.join(projectRoot, "opened.txt"), "utf8"));
    } finally {
      await mock.close();
    }
  });
});

test("--cwd：目录不存在时立刻报错并给用法", async () => {
  const run = await runCli({}, { args: ["--cwd", path.join(projectRoot, "no-such-dir-for-cwd"), "task"] });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /--cwd is not a directory/);
  assert.match(run.stdout, /usage:/);
});

test("--help：不再介绍已移除的权限开关，并说明固定完全访问", async () => {
  const run = await runCli({}, { args: ["--help"] });

  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /usage:/);
  assert.match(run.stdout, /full-access/);
  assert.doesNotMatch(run.stdout, /--permission|AGENT_PERMISSION|read-only|workspace-write|modes:/);
});

test("--repl 已移除：明确报错并给用法，不能变成一次模型请求", async () => {
  const mock = await startMock([finalReply("should not be reached")]);
  try {
    const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model" }, { args: ["--repl"] });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /--repl was removed/);
    assert.match(run.stdout, /usage:/);
    // 关键：不能被当成普通位置参数吞下去，那会拿 "--repl" 当任务发给模型。
    assert.equal(mock.requests.length, 0, "被移除的开关不能产生模型调用");
  } finally {
    await mock.close();
  }
});

test("TUI：状态栏、运行记录、统计与会话命令", async () => {
  await withWorkspace(async (workdir) => {
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    const mock = await startMock(
      [
        callTool("call_write", "write", { path: "hello.txt", content: "hello" }),
        finalReply("tui first done"),
        finalReply("tui second done"),
      ],
      { usage },
    );

    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        {
          args: ["--tui"],
          input: "first task\n/help\n/reset\nsecond task\n/exit\n",
        },
      );

      assert.equal(run.code, 0, run.stderr);
      // 顶部状态栏（非 TTY 退化成三行）
      assert.match(run.stdout, /model: mock-model/);
      assert.ok(run.stdout.includes(`workspace: ${workdir}`));
      assert.match(run.stdout, /access: full-access/);

      // 中间运行记录：用户任务、工具调用、成功结果、模型回复
      assert.match(run.stdout, /you: first task/);
      assert.match(run.stdout, /→ write path=hello\.txt/);
      assert.match(run.stdout, /✓ write \[ok\] wrote 5 chars to hello\.txt/);
      assert.match(run.stdout, /model: tui first done/);
      // 第一轮两次请求，各 110 tokens
      assert.match(run.stdout, /\[stats\] requests=2 tool_calls=1 tokens=220/);

      // 会话命令：帮助、reset；权限固定，没有可切换的模式
      assert.doesNotMatch(run.stdout, /\/permission|unknown permission mode/);
      assert.match(run.stdout, /commands: \/exit/);
      assert.match(run.stdout, /\(session reset\)/);
      assert.match(run.stdout, /model: tui second done/);
      assert.match(run.stdout, /\[session\] runs=1 requests=1 tool_calls=0 tokens=110/);

      // reset 换 Agent 但不换配置：第二次请求回到 system + user。
      const secondRequest = mock.requests[2];
      assert.deepEqual(
        secondRequest.messages.map((message) => message.role),
        ["system", "user"],
      );
      assert.match(secondRequest.messages[0].content, /full access/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI 过程概述：仅交互式 TUI 给模型可见进度指导，不新增请求或污染普通 CLI", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("finished")]);
    try {
      const env = { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir };
      const tui = await runCli(env, { args: ["--tui", "inspect"], input: "/exit\n" });
      assert.equal(tui.code, 0, tui.stderr);
      assert.equal(mock.requests.length, 1);
      assert.match(mock.requests[0].messages[0].content, /One line on your approach before acting/);
      assert.match(mock.requests[0].messages[0].content, /never invent results/);
      assert.match(tui.stdout, /model: finished/);

      const ordinary = await runCli(env, { args: ["inspect"] });
      assert.equal(ordinary.code, 0, ordinary.stderr);
      assert.equal(mock.requests.length, 2, "进度说明不引入额外的模型请求");
      assert.doesNotMatch(mock.requests[1].messages[0].content, /interactive TUI|progress update/);
      assert.match(ordinary.stdout, /finished/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：--tui 带初始任务时先跑完再等输入", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("initial task done")]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        { args: ["--tui", "do", "the", "initial", "task"], input: "/exit\n" },
      );

      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /you: do the initial task/);
      assert.match(run.stdout, /model: initial task done/);
      assert.match(run.stdout, /\[stats\] requests=1 tool_calls=0 tokens=at least 0/);
      assert.match(run.stdout, /\[session\] runs=1 requests=1/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：中文任务后 /help 反馈显示中文，权限固定为完全访问", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("检查完成")]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        { args: ["--tui", "请检查项目文件"], input: "/help\n/exit\n" },
      );

      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /access: full-access/);
      assert.match(run.stdout, /命令：\/exit/);
      assert.doesNotMatch(run.stdout, /\/permission/);
      assert.equal(mock.requests.length, 1);
      assert.match(mock.requests[0].messages[0].content, /full access/,
        "界面翻译不能修改模型收到的真实运行模式");
    } finally {
      await mock.close();
    }
  });
});

test("TUI：最后一步模型已确认说明但工具未执行，保留正文并标注 Run 失败", async () => {
  await withWorkspace(async (workdir) => {
    const response = callTool("pending_read", "read", { path: "unread.txt" });
    response.content = "CONFIRMED_STEP_EXPLANATION";
    const mock = await startMock([response]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir, MAX_STEPS: "1" },
        { args: ["--tui", "inspect"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /model: CONFIRMED_STEP_EXPLANATION/);
      assert.doesNotMatch(run.stdout, /unconfirmed text discarded/);
      assert.match(run.stdout, /turn failed: step limit 1 reached/);
      assert.match(run.stdout, /were not run/);
      assert.equal(mock.requests[0].tools, undefined);
      assert.equal(mock.requests[0].tool_choice, undefined);
      assert.equal(mock.requests.length, 1);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：有效响应随后触发 Token 预算，也保留已确认说明", async () => {
  await withWorkspace(async (workdir) => {
    const response = callTool("pending_read", "read", { path: "unread.txt" });
    response.content = "CONFIRMED_TOKEN_EXPLANATION";
    const mock = await startMock([response], {
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir, MAX_STEPS: "3", MAX_TOTAL_TOKENS: "2" },
        { args: ["--tui", "inspect"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /model: CONFIRMED_TOKEN_EXPLANATION/);
      assert.doesNotMatch(run.stdout, /unconfirmed text discarded/);
      assert.match(run.stdout, /turn failed: token budget 2 reached/);
      assert.equal(mock.requests.length, 1);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：前一次说明已确认但下一次流式失败，只撤销新请求的草稿", async () => {
  await withWorkspace(async (workdir) => {
    const response = callTool("read_1", "read", { path: "missing.txt" });
    response.content = "CONFIRMED_FIRST_STEP";
    const mock = await startMock([response, finalReply("not reached")], { interruptAtTurn: 1 });
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir },
        { args: ["--tui", "inspect"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /model: CONFIRMED_FIRST_STEP/);
      assert.equal((run.stdout.match(/model: CONFIRMED_FIRST_STEP/g) ?? []).length, 1);
      assert.match(run.stdout, /UNCONFIRMED_SECOND_REQUEST/);
      assert.doesNotMatch(run.stdout, /unconfirmed text discarded/);
      assert.match(run.stdout, /Model service unavailable/);
      assert.match(run.stdout, /preview is discarded/);
      assert.equal(mock.requests.length, 2);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：无 TTY 时 shell 直接执行，不出现审批提示", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("call_shell", "shell", { command: "echo shell-ran-in-tui" }),
      finalReply("shell ran in tui"),
    ]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        { args: ["--tui", "do it"], input: "/exit\n" },
      );

      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /→ shell echo shell-ran-in-tui/);
      assert.match(run.stdout, /shell-ran-in-tui/);
      assert.doesNotMatch(run.stdout, /\[permission\]|allow once|permission denied/);
      assert.match(run.stdout, /model: shell ran in tui/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：旧 AGENT_TUI_SCREEN 不再影响模式，非 TTY 仍能正常退出", async () => {
  const run = await runCli(
    { AGENT_TUI_SCREEN: "never" },
    { args: ["--tui"], input: "/exit\n" },
  );
  assert.equal(run.code, 0, run.stderr);
  assert.doesNotMatch(run.stdout + run.stderr, /Terminal compatibility mode|终端兼容模式/);
});

test("AGENT_PERMISSION 已移除：退出码 1，不静默忽略残留配置", async () => {
  const run = await runCli({ AGENT_PERMISSION: "read-only" });

  assert.equal(run.code, 1);
  assert.match(run.stderr, /AGENT_PERMISSION was removed/);
  assert.match(run.stdout, /usage:/);
});

test(
  "SIGINT：取消正在等待的模型请求，退出码 130",
  { skip: process.platform === "win32" && "Windows 上 node 不能向另一个进程投递 SIGINT" },
  async () => {
    // 这个端点永远不回响应：进程会停在等模型上，正好用来验证取消链。
    let started;
    const requested = new Promise((resolve) => {
      started = resolve;
    });
    const server = createServer(() => started());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    const child = spawn(process.execPath, [cliPath, "do the task"], {
      cwd: projectRoot,
      env: {
        ...process.env,
        API_KEY: "test-key",
        OPENAI_API_KEY: "",
        // 这个用例只测取消链，不启动记忆选择/抽取（也不在真实 home 下建记忆目录）。
        AGENT_MEMORY: "0",
      AGENT_SESSION: "0",
        BASE_URL: `http://127.0.0.1:${port}/v1`,
        MODEL: "mock-model",
      },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));

    try {
      await requested;
      child.kill("SIGINT");
      const code = await new Promise((resolve) => child.on("close", resolve));

      assert.equal(code, 130);
      assert.match(stderr, /\[agent\] cancelled: received SIGINT/);
      assert.doesNotMatch(stderr, /\[agent\] cancelled: cancelled:/);
    } finally {
      child.kill();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);


test("CLI Shell 非零退出显示失败，但模型处理错误后整个 Run 仍可完成", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("call_shell", "shell", { command: 'node -e "process.exit(7)"' }),
      finalReply("handled shell failure"),
    ]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir },
        { args: ["do the task"] },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /↳ shell ✗ exit 7/);
      assert.doesNotMatch(run.stdout, /↳ shell ✓/);
      assert.match(run.stdout, /✓ Completed/);
      assert.match(run.stdout, /handled shell failure/);
      assert.equal(mock.requests.length, 2);
      const result = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.equal(result.tool_call_id, "call_shell");
      assert.match(result.content, /^exit 7\n/);
    } finally {
      await mock.close();
    }
  });
});

test("CLI 读取以 exit 7 开头的文件仍显示成功，不把正文当成 Shell 状态", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "status.txt"), "exit 7\nordinary file content\n");
    const mock = await startMock([
      callTool("call_read", "read", { path: "status.txt" }),
      finalReply("file read done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /↳ read ✓ exit 7/);
      assert.match(run.stdout, /✓ Completed/);
    } finally {
      await mock.close();
    }
  });
});

test("TodoWrite 会话：TUI 连续两轮复用计划并保留前一轮工具结果", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("todo-first", "todo_write", { todos: [
        { content: "inspect code", status: "in_progress" },
        { content: "run tests", status: "pending" },
      ] }),
      finalReply("first plan recorded"),
      callTool("todo-second", "todo_write", { todos: [
        { content: "inspect code", status: "done" },
        { content: "run tests", status: "in_progress" },
      ] }),
      finalReply("second plan recorded"),
    ]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir },
        { args: ["--tui"], input: "create plan\ncontinue plan\n/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.equal(mock.requests.length, 4);
      const firstResult = mock.requests[1].messages.find((message) => message.tool_call_id === "todo-first");
      assert.equal(firstResult?.content, "Todo list (0/2 done):\n1. [~] inspect code (in_progress)\n2. [ ] run tests (pending)");

      // 第二个 Run 仍在同一会话，第一轮的调用和结果不能丢。
      const secondRun = mock.requests[2].messages;
      assert.deepEqual(secondRun.map((message) => message.role),
        ["system", "user", "assistant", "tool", "assistant", "user"]);
      assert.equal(secondRun.find((message) => message.tool_call_id === "todo-first")?.content, firstResult.content);
      assert.equal(secondRun.at(-1)?.content, "continue plan");

      const secondResult = mock.requests[3].messages.find((message) => message.tool_call_id === "todo-second");
      assert.equal(secondResult?.content,
        "Todo list (1/2 done):\n1. [x] inspect code (done)\n2. [~] run tests (in_progress)");
    } finally {
      await mock.close();
    }
  });
});

test("TodoWrite 会话：TUI 执行 /reset 后不继承旧计划记录，仍能使用新计划", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("todo-before-reset", "todo_write", { todos: [
        { content: "old session plan", status: "in_progress" },
      ] }),
      finalReply("before reset complete"),
      callTool("todo-after-reset", "todo_write", { todos: [
        { content: "new session plan", status: "pending" },
      ] }),
      finalReply("after reset complete"),
    ]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir },
        { args: ["--tui"], input: "before reset\n/reset\nafter reset\n/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.equal(mock.requests.length, 4);
      assert.ok(run.stdout.includes("(session reset)"));

      // /reset 重新构造 Agent + TodoManager；新请求只有 system 和当前用户输入。
      const freshRequest = mock.requests[2];
      assert.deepEqual(freshRequest.messages.map((message) => message.role), ["system", "user"]);
      assert.equal(freshRequest.messages[1].content, "after reset");
      assert.equal(JSON.stringify(freshRequest.messages).includes("old session plan"), false);
      assert.ok(freshRequest.tools.some((tool) => tool.function?.name === "todo_write"));

      const newResult = mock.requests[3].messages.find((message) => message.tool_call_id === "todo-after-reset");
      assert.equal(newResult?.content, "Todo list (0/1 done):\n1. [ ] new session plan (pending)");
      assert.equal(JSON.stringify(mock.requests[3].messages).includes("old session plan"), false);
    } finally {
      await mock.close();
    }
  });
});

test("TUI /reset：后台任务仍由同一个 Workspace 管理，不会变成未知编号", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("bg", "shell", { command: 'node -e "setTimeout(()=>{},10000)"', background: true }),
      finalReply("background started"),
      callTool("out", "shell-output", { job_id: "job-1" }),
      finalReply("job read"),
      callTool("kill", "shell-kill", { job_id: "job-1" }),
      finalReply("job stopped"),
    ]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, WORKDIR: workdir },
        { args: ["--tui"], input: "start a background job\n/reset\nread the job\nstop the job\n/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.ok(run.stdout.includes("(session reset)"));

      // `/reset` 换的是 Agent，不是 Workspace：后台任务编号与日志游标还在，
      // 所以新会话的 shell-output / shell-kill 仍能接管旧任务。
      const output = mock.requests[3].messages.find((message) => message.tool_call_id === "out");
      assert.match(output?.content ?? "", /job-1 \(running/);
      assert.doesNotMatch(output?.content ?? "", /unknown background job/);

      const killed = mock.requests[5].messages.find((message) => message.tool_call_id === "kill");
      assert.match(killed?.content ?? "", /stopped job-1/);
    } finally {
      await mock.close();
    }
  });
});

test("CLI TodoWrite：模型拿到结构化计划工具，更新结果进入下一轮", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("plan-1", "todo_write", { todos: [
        { content: "检查代码", status: "done" }, { content: "运行测试", status: "in_progress" },
      ] }),
      finalReply("plan recorded"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /todo_write/);
      assert.equal(mock.requests.length, 2);
      const declared = mock.requests[0].tools.find((tool) => tool.function?.name === "todo_write");
      assert.equal(declared?.function.parameters.properties.todos.type, "array");
      const result = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.equal(result.tool_call_id, "plan-1");
      assert.ok(result.content.startsWith("Todo list (1/2 done):"));
      assert.match(mock.requests[0].messages[0].content, /For multi-step tasks, break the work into a concise, verifiable plan/);
    } finally {
      await mock.close();
    }
  });
});

test("压缩后恢复：真实 Todo 与后台任务快照在压缩后的请求里，且不消耗输出游标", async () => {
  await withWorkspace(async (workdir) => {
    // 每一步都带一段长正文、工具结果却很小：只有折叠历史才能腾出空间，
    // 否则微压缩剪不动，压缩线永远不会被真正触发。
    const longStep = (id, name, args) => ({
      role: "assistant",
      content: "recovery reasoning " + "n".repeat(4_000),
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });
    // 每一步读一个不同的文件：参数与结果都不同，不会被「连续相同批次」当成原地打转。
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(path.join(workdir, `${name}.txt`), `content of ${name}.txt\n`);
    }
    const mock = await startMock([
      callTool("plan", "todo_write", { todos: [
        { content: "keep the deploy checklist", status: "in_progress" },
        { content: "verify rollback", status: "pending" },
      ] }),
      longStep("bg", "shell", {
        command: 'node -e "console.log(\'job-ready\')"', background: true,
      }),
      longStep("step-1", "read", { path: "a.txt" }),
      longStep("step-2", "read", { path: "b.txt" }),
      longStep("step-3", "read", { path: "c.txt" }),
      longStep("step-4", "read", { path: "d.txt" }),
      longStep("read-job", "shell-output", { job_id: "job-1" }),
      finalReply("recovered state is visible"),
    ]);
    try {
      const run = await runCli(
        {
          BASE_URL: mock.url,
          MODEL: "mock-model",
          WORKDIR: workdir,
          // 窗口压到「装得下提示与工具表、但几步之后就必然压缩」的区间。
          CONTEXT_WINDOW_TOKENS: "12000",
          MAX_OUTPUT_TOKENS: "1000",
        },
      );
      assert.equal(run.code, 0, run.stderr);
      // 1) 真的压缩过：摘要请求不带工具，且这次业务 Run 继续跑完了。
      assert.ok(mock.summaryRequests().length >= 1, "应该触发过语义压缩");
      assert.match(run.stdout, /recovered state is visible/);

      // 2) 压缩后的业务请求里带一条运行态附件：当前 Todo 与后台任务状态。
      //    它不是历史消息的重放，而是压缩后重新从真实运行状态取的只读快照。
      const withAttachments = mock.requests.filter((request) => !mock.summaryRequests().includes(request) &&
        request.messages.some((message) => String(message.content ?? "").includes("<context-attachments")));
      assert.ok(withAttachments.length >= 1, "压缩后的请求应该带运行态附件");
      const attachmentMessage = withAttachments[0].messages.at(-1);
      const rendered = String(attachmentMessage?.content ?? "");
      assert.match(rendered, /<attachment type="todo" source="todo" key="todo\/current"/);
      assert.match(rendered, /keep the deploy checklist/);
      assert.match(rendered, /<attachment type="background-jobs" source="background jobs" key="background-jobs\/current"/);
      assert.match(rendered, /job-1 \((?:running|exited with code 0), pid \d+\)/);
      // 附件是数据消息，不是用户新任务；位置在末尾，system 与已有历史不变。
      assert.equal(withAttachments[0].messages[0].role, "system");
      assert.equal(attachmentMessage?.role, "user");
      assert.match(rendered, /^<context-attachments note="historical reference/);

      // 3) 恢复不消耗 shell-output 的输出游标：快照只报状态与命令，不读日志。
      //    模型第一次真的读输出时仍拿到完整的 `job-ready`，而不是「没有新输出」。
      const readJob = mock.requests.at(-1).messages.find((message) => message.tool_call_id === "read-job");
      assert.match(String(readJob?.content ?? ""), /job-1 \((?:running|exited with code 0), pid \d+\)/);
      assert.match(String(readJob?.content ?? ""), /job-ready/, "快照不能偷偷把输出标记成已读");
    } finally {
      await mock.close();
    }
  });
});

test("压缩后恢复：没有发生压缩时不重复注入运行态，避免每轮白占预算", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("plan", "todo_write", { todos: [{ content: "short task", status: "in_progress" }] }),
      finalReply("done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      // 历史本来就在 Transcript 里；没有压缩时再附一份只是重复占预算。
      assert.doesNotMatch(JSON.stringify(mock.requests), /context-attachments/);
      assert.doesNotMatch(JSON.stringify(mock.requests), /todo\/current/);
    } finally {
      await mock.close();
    }
  });
});

// 持久会话只保留未消费批次，内存模式还保留最近一个已消费批次。
// 用相同窗口分别验证恢复和空间不足时的让步，不改动开发机上的会话。
const recoverySession = { AGENT_SESSION: "1", AGENT_SESSION_HOME: isolatedHome, AGENT_SESSION_DIR: "" };

test("压缩后恢复：内存模式保留的批次占满可选额度时，省略文件预览并继续任务", async () => {
  await withWorkspace(async (workdir) => {
    for (const name of ["old", "recent", "latest"]) {
      await writeFile(path.join(workdir, name), "file-" + name);
    }
    const mock = await startMock([
      ...["old", "recent", "latest"].map((name) => ({
        ...callTool(name, "read", { path: name }),
        content: "n".repeat(4_500),
      })),
      finalReply("done with retained results"),
    ]);
    try {
      const run = await runCli({
        BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir, AGENT_SESSION: "0",
        CONTEXT_WINDOW_TOKENS: "12000", MAX_OUTPUT_TOKENS: "1000",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /done with retained results/);
      assert.equal(mock.summaryRequests().length, 1);
      const messages = mock.requests.at(-1).messages;
      assert.ok(messages.some((message) => String(message.content).includes("## Primary Request and Intent")));
      assert.deepEqual(messages.filter((message) => message.role === "tool").map((message) => message.content),
        ["file-recent", "file-latest"]);
      assert.doesNotMatch(JSON.stringify(messages), /file-old|<context-attachments/);
    } finally {
      await mock.close();
    }
  });
});

test("压缩后恢复：最近读取的文件与已读技能正文在压缩后按预算重新注入，且不重复未压缩内容", async () => {
  await withWorkspace(async (workdir) => {
    // 造一个技能：模型会按系统提示里的相对路径读到它的正文。
    const skillDir = path.join(workdir, ".agents", "skills", "hello");
    await mkdirSync(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"),
      '---\nname: hello\ndescription: "Greet people the house way."\n---\n\n# Hello\n\nSKILL_BODY_MARKER\n');
    // 每一步都带一段长正文、工具结果却很小：只有折叠历史才能腾出空间，否则微压缩剪不动。
    const longStep = (id, name, args) => ({
      role: "assistant",
      content: "recovery reasoning " + "n".repeat(4_000),
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(path.join(workdir, `${name}.txt`), `CONTENT_OF_${name.toUpperCase()}\n`);
    }
    await writeFile(path.join(workdir, "stale.txt"), "STALE_FILE_MARKER\n");
    // 同一个 assistant 工具批次是不可拆的压缩单元：技能和普通文件同时被移除。
    const first = longStep("read-skill", "read", { path: ".agents/skills/hello/SKILL.md" });
    first.tool_calls.push(
      { id: "read-a", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) } },
      { id: "read-stale", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "stale.txt" }) } },
    );
    const mock = await startMock([
      first,
      longStep("change-stale", "write", { path: "stale.txt", content: "REPLACED_CONTENT_WITH_DIFFERENT_SIZE\n" }),
      longStep("step-2", "read", { path: "b.txt" }),
      longStep("step-3", "read", { path: "c.txt" }),
      longStep("step-4", "read", { path: "d.txt" }),
      finalReply("recovered files and skill are visible"),
    ]);
    try {
      const run = await runCli({
        ...recoverySession,
        BASE_URL: mock.url,
        MODEL: "mock-model",
        WORKDIR: workdir,
        // 窗口压到「装得下提示与工具表、但几步之后必然压缩」的区间。
        CONTEXT_WINDOW_TOKENS: "12000",
        MAX_OUTPUT_TOKENS: "1000",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.ok(mock.summaryRequests().length >= 1, "应该触发过语义压缩");
      assert.match(run.stdout, /recovered files and skill are visible/);

      const firstSummaryIndex = mock.requests.indexOf(mock.summaryRequests()[0]);
      const firstAfterCompact = mock.requests.slice(firstSummaryIndex + 1).find((request) => !mock.summaryRequests().includes(request));
      assert.ok(firstAfterCompact);
      assert.match(String(firstAfterCompact.messages.at(-1)?.content ?? ""), /<context-attachments/, "首次压缩后业务请求必须已有恢复内容");
      // 检查所有压缩后业务请求；已保留正文不能再注入。
      const withAttachments = mock.requests.filter((request) => !mock.summaryRequests().includes(request) &&
        request.messages.some((message) => String(message.content ?? "").includes("<context-attachments")));
      assert.ok(withAttachments.length >= 1, "压缩后的请求应该带恢复附件");
      const rendered = withAttachments.map((request) => String(request.messages.at(-1)?.content ?? "")).join("\n");
      for (const request of withAttachments) {
        const attachment = String(request.messages.at(-1)?.content ?? "");
        for (const marker of ["SKILL_BODY_MARKER", "CONTENT_OF_A", "CONTENT_OF_B", "CONTENT_OF_C", "CONTENT_OF_D"]) {
          if (!attachment.includes(marker)) continue;
          assert.equal(request.messages.some((message) => message.role === "tool" &&
            String(message.content ?? "").includes(marker)), false, "保留消息已有原文，不得重复恢复 " + marker);
        }
        assert.doesNotMatch(attachment, /STALE_FILE_MARKER/, "修改后不得恢复旧正文");
      }
      assert.match(rendered, /stale\.txt/);
      assert.match(rendered, /Old content omitted/);
      // 最近读取的文件：正文按 key="files/recent" 注入，且至少一个文件的内容真回来了。
      assert.match(rendered, /<attachment type="file-reference" source="file reference" key="files\/recent"/);
      assert.match(rendered, /CONTENT_OF_[ABCD]/, "最近读取文件的正文应被恢复");
      assert.match(rendered, /Recently read files/);
      // 已读技能正文单独一类注入（被识别为技能，而不是普通文件）。
      assert.match(rendered, /<attachment type="skills" source="skills" key="skills\/invoked"/);
      assert.match(rendered, /SKILL_BODY_MARKER/, "已读技能的正文应被恢复");
      // 恢复内容是只读快照，不是用户新指令。
      assert.match(rendered, /read-only snapshots restored after context compaction/);
    } finally {
      await mock.close();
    }
  });
});

test("压缩后恢复：压缩之后才读取的内容不重复恢复（它本来就在保留消息里）", async () => {
  await withWorkspace(async (workdir) => {
    const longStep = (id, name, args) => ({
      role: "assistant",
      content: "recovery reasoning " + "n".repeat(4_000),
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });
    for (const name of ["w", "x", "y", "z"]) {
      await writeFile(path.join(workdir, `${name}.txt`), `CONTENT_OF_${name.toUpperCase()}\n`);
    }
    // 先读 w/x/y/z 把历史撑到压缩线，压缩后再读 fresh.txt；fresh 属于保留消息，不该被二次恢复。
    await writeFile(path.join(workdir, "fresh.txt"), "CONTENT_OF_FRESH\n");
    const mock = await startMock([
      longStep("step-w", "read", { path: "w.txt" }),
      longStep("step-x", "read", { path: "x.txt" }),
      longStep("step-y", "read", { path: "y.txt" }),
      longStep("step-z", "read", { path: "z.txt" }),
      longStep("step-fresh", "read", { path: "fresh.txt" }),
      finalReply("ok"),
    ]);
    try {
      const run = await runCli({
        BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir,
        CONTEXT_WINDOW_TOKENS: "12000", MAX_OUTPUT_TOKENS: "1000",
      });
      assert.equal(run.code, 0, run.stderr);
      // 找到压缩之后（含）的请求里，凡是带恢复附件的，都不应把 fresh.txt 再塞进恢复块。
      const withAttachments = mock.requests.filter((request) => !mock.summaryRequests().includes(request) &&
        request.messages.some((message) => String(message.content ?? "").includes("<context-attachments")));
      for (const request of withAttachments) {
        const rendered = String(request.messages.at(-1)?.content ?? "");
        assert.doesNotMatch(rendered, /CONTENT_OF_FRESH/, "压缩后才读的 fresh.txt 已在新历史里，不该再恢复");
      }
    } finally {
      await mock.close();
    }
  });
});

test("压缩后恢复：压缩前完成的子 Agent 结果按只读快照重新注入，且不重跑子 Agent", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "note.txt"), "auth lives in src/auth/index.ts\n");
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(path.join(workdir, `${name}.txt`), `CONTENT_OF_${name.toUpperCase()}\n`);
    }
    const longStep = (id, name, args) => ({
      role: "assistant",
      content: "recovery reasoning " + "n".repeat(4_000),
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });
    const mock = await startMock([
      // 父：先委派一次只读调查；子 Agent 读一个文件后返回带标记的结论。
      callTool("call-sub", "run_subagent", { task: "Read note.txt and report where auth lives.", mode: "explore" }),
      callTool("child-read", "read", { path: "note.txt" }),
      finalReply("SUBAGENT_REPORT_MARKER: auth lives in src/auth/index.ts"),
      // 父接着读四个文件，把历史撑过压缩线（压缩后子 Agent 结果应被恢复）。
      longStep("step-1", "read", { path: "a.txt" }),
      longStep("step-2", "read", { path: "b.txt" }),
      longStep("step-3", "read", { path: "c.txt" }),
      longStep("step-4", "read", { path: "d.txt" }),
      finalReply("parent done"),
    ]);
    try {
      const run = await runCli({
        ...recoverySession,
        BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir,
        CONTEXT_WINDOW_TOKENS: "12000", MAX_OUTPUT_TOKENS: "1000",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.ok(mock.summaryRequests().length >= 1, "父 Agent 应该触发过压缩");
      const withAttachments = mock.requests.filter((request) => !mock.summaryRequests().includes(request) &&
        request.messages.some((message) => String(message.content ?? "").includes("<context-attachments")));
      assert.ok(withAttachments.length >= 1, "压缩后的请求应带恢复附件");
      const subagentMessages = withAttachments.filter((request) =>
        request.messages.some((message) => String(message.content ?? "").includes('type="subagent-result"')));
      assert.ok(subagentMessages.length >= 1, "压缩后应恢复子 Agent 结果");
      const rendered = String(subagentMessages.at(-1).messages.at(-1)?.content ?? "");
      assert.match(rendered, /<attachment type="subagent-result" source="subagent result"/);
      assert.match(rendered, /SUBAGENT_REPORT_MARKER/, "子 Agent 的结论应被恢复");
      // 不重跑：压缩之后没有任何一次再发起 run_subagent 的模型请求。
      const compactionIndex = mock.requests.indexOf(withAttachments[0]);
      const laterCalls = mock.requests.slice(compactionIndex).some((request) =>
        request.messages.some((message) => Array.isArray(message.tool_calls) &&
          message.tool_calls.some((toolCall) => toolCall.function?.name === "run_subagent")) &&
        // 只数父 Agent 的请求（子 Agent 的系统提示不是 file search specialist）。
        !String(request.messages[0]?.content ?? "").includes("file search specialist"));
      assert.equal(laterCalls, false, "恢复子 Agent 结果时不能重跑子 Agent");
    } finally {
      await mock.close();
    }
  });
});

test("CLI 阶段：思考、工具开始与结果、回答和完成都有真实状态", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("call_1", "ls", { path: "." }),
      finalReply("all done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir, AGENT_VOICE: "balanced" });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /◇ Preparing/);
      assert.match(run.stdout, /✻ Thinking\.\.\. · step 1/);
      assert.match(run.stdout, /⚙ Tool #1 · ls/);
      assert.match(run.stdout, /↳ ls ✓/);
      assert.match(run.stdout, /✻ Thinking\.\.\. · step 2/);
      assert.match(run.stdout, /✎ Answering\.\.\./);
      assert.match(run.stdout, /all done/);
      assert.match(run.stdout, /✓ Completed · 用时 \d+秒 · 1 次工具调用/);
      assert.ok(run.stdout.indexOf("⚙ Tool #1") < run.stdout.indexOf("↳ ls ✓"));
      assert.ok(run.stdout.indexOf("↳ ls ✓") < run.stdout.indexOf("✓ Completed"));
      // 模型的请求和工具调用数不因展示变化。
      assert.match(run.stdout, /\[usage\] requests=2 tool_calls=1/);
      assert.equal(mock.requests.length, 2);
    } finally {
      await mock.close();
    }
  });
});

test("CLI 台词：指定傲娇语气只修改展示，不进入模型请求", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("plain answer")]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir, AGENT_VOICE: "tsundere" });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /哼，这点准备工作难不倒我/);
      assert.match(run.stdout, /才、才不是在发呆/);
      assert.match(run.stdout, /plain answer/);
      assert.equal(mock.requests.length, 1);
      assert.equal(JSON.stringify(mock.requests[0]).includes("才、才不是在发呆"), false);
    } finally {
      await mock.close();
    }
  });
});

test("CLI 精简与详细模式：工具摘要一直可见，详细模式独立展开多行结果", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "lines.txt"), "first line\nsecond line\nthird line\n");
    const mock = await startMock([
      callTool("call_1", "read", { path: "lines.txt" }),
      finalReply("compact done"),
      callTool("call_2", "read", { path: "lines.txt" }),
      finalReply("detailed done"),
    ]);
    try {
      const compact = await runCli({ BASE_URL: mock.url, WORKDIR: workdir, AGENT_VIEW: "compact" });
      const detailed = await runCli({ BASE_URL: mock.url, WORKDIR: workdir }, { args: ["--details", "do the task"] });
      assert.equal(compact.code, 0, compact.stderr);
      assert.equal(detailed.code, 0, detailed.stderr);
      assert.match(compact.stdout, /↳ read ✓ first line/);
      assert.doesNotMatch(compact.stdout, /┌ result/);
      assert.match(detailed.stdout, /↳ read ✓ first line/);
      assert.match(detailed.stdout, /┌ result/);
      assert.match(detailed.stdout, /│ second line/);
      assert.match(detailed.stdout, /└ end/);
      assert.match(detailed.stdout, /detailed done/);
    } finally {
      await mock.close();
    }
  });
});

test("CLI 模型正文与工具结果里的 ESC、bidi 字符只显示转义文本", async () => {
  await withWorkspace(async (workdir) => {
    const dangerous = "before" + String.fromCharCode(27) + "[31m" + String.fromCharCode(0x202e) + "spoofed";
    await writeFile(path.join(workdir, "unsafe.txt"), dangerous + "\n");
    const mock = await startMock([
      callTool("call_read", "read", { path: "unsafe.txt" }),
      finalReply(dangerous),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.doesNotMatch(run.stdout, /[\x1b\u202e]/);
      assert.match(run.stdout, /\\u001b/);
      assert.match(run.stdout, /\\u202e/);
      assert.match(run.stdout, /✓ Completed/);
      assert.equal(mock.requests.length, 2);
    } finally {
      await mock.close();
    }
  });
});

test("CLI 模型 HTTP 错误详情里的控制字符、bidi 字符只显示转义文本", async () => {
  await withWorkspace(async (workdir) => {
    // JSON.stringify 会转义 C0，所以用 U+009B（C1 CSI）与 bidi 验证原始 HTTP 文本路径。
    const unsafe = "denied" + String.fromCharCode(0x009b) + "2J" + String.fromCharCode(0x202e) + "spoofed";
    const mock = await startMock([finalReply("ignored")], { httpStatus: 401, httpErrorMessage: unsafe });
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 1);
      assert.match(run.stderr, /HTTP 401/);
      assert.doesNotMatch(run.stderr, /[\u009b\u202e]/);
      assert.match(run.stderr, /\\u009b/);
      assert.match(run.stderr, /\\u202e/);
    } finally { await mock.close(); }
  });
});

test("CLI 配置：未知语气和显示模式明确报错", async () => {
  const voice = await runCli({ AGENT_VOICE: "unknown" });
  assert.equal(voice.code, 1);
  assert.match(voice.stderr, /invalid AGENT_VOICE/);
  const view = await runCli({ AGENT_VIEW: "unknown" });
  assert.equal(view.code, 1);
  assert.match(view.stderr, /invalid AGENT_VIEW/);
});

test("TUI：HTTP 429 真的重试一次并统一显示重连状态，累计真实请求次数", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("after reconnect")], { httpStatus: [429, 200] });
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        { args: ["--tui", "hello"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.equal(mock.requests.length, 2, "第 2 次请求才真正成功");
      assert.match(run.stdout, /Reconnecting\.\.\. 1\/5/);
      assert.match(run.stdout, /after reconnect/);
      assert.match(run.stdout, /requests=2/);
      assert.doesNotMatch(run.stdout, /Model authentication failed/);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：HTTP 404 不触发自动重连，展示统一类别并保留实际 HTTP 码", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("no")], { httpStatus: 404 });
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir },
        { args: ["--tui", "hello"], input: "/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.equal(mock.requests.length, 1);
      assert.match(run.stdout, /HTTP 404 · Model service unavailable/);
      assert.doesNotMatch(run.stdout, /Reconnecting\.\.\./);
    } finally {
      await mock.close();
    }
  });
});

test("项目指令：工作区的 AGENTS.md 注入系统提示，没有该文件时不注入", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "AGENTS.md"), "# 项目规范\n\n- 提交前必须跑 npm run check\n");
    const mock = await startMock([finalReply("ok")]);
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      const system = mock.requests[0].messages[0];
      assert.equal(system.role, "system");
      assert.match(system.content, /Project instructions \(AGENTS\.md\)/, "注入时必须标明来源");
      assert.match(system.content, /提交前必须跑 npm run check/, "项目规范正文要原样进入提示");
    } finally {
      await mock.close();
    }
  });

  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("ok")]);
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.doesNotMatch(mock.requests[0].messages[0].content, /Project instructions/);
    } finally {
      await mock.close();
    }
  });
});

test("项目指令：工具更新 AGENTS.md 后，下一次模型请求立即看到新规范", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "AGENTS.md"), "OLD_PROJECT_RULE");
    const mock = await startMock([
      callTool("update-rules", "write", { path: "AGENTS.md", content: "NEW_PROJECT_RULE" }),
      finalReply("rules updated"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.match(mock.requests[0].messages[0].content, /OLD_PROJECT_RULE/);
      assert.match(mock.requests[1].messages[0].content, /NEW_PROJECT_RULE/);
      assert.doesNotMatch(mock.requests[1].messages[0].content, /OLD_PROJECT_RULE/);
    } finally { await mock.close(); }
  });
});

test("技能：工作区的技能进系统提示目录，模型用目录里的路径读到正文", async () => {
  await withWorkspace(async (workdir) => {
    const skillDir = path.join(workdir, ".agents", "skills", "hello");
    await mkdirSync(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"),
      '---\nname: hello\ndescription: "Greet people the house way."\n---\n\n# Hello\n\nSKILL_BODY_MARKER\n');
    const mock = await startMock([
      callTool("read-skill", "read", { path: ".agents/skills/hello/SKILL.md" }),
      finalReply("done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      const system = mock.requests[0].messages[0].content;
      assert.match(system, /^- hello \[project\] \.agents\/skills\/hello\/SKILL\.md — Greet people the house way\.$/m);
      assert.doesNotMatch(system, /SKILL_BODY_MARKER/, "目录只给位置，不带正文");
      // 目录里写的那条路径必须真能打开：模型不该为了读技能去猜路径。
      const toolMessage = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.match(toolMessage.content, /SKILL_BODY_MARKER/);
    } finally {
      await mock.close();
    }
  });
});

test("技能：没有安装技能时不加技能段落，行为与以前一致", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("ok")]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.doesNotMatch(mock.requests[0].messages[0].content, /^# Skills$/m);
    } finally {
      await mock.close();
    }
  });
});

test("技能：--cwd 打开别的项目时发现那个项目的技能，不是本仓库的", async () => {
  await withWorkspace(async (workdir) => {
    const skillDir = path.join(workdir, ".agents", "skills", "alpha");
    await mkdirSync(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), '---\nname: alpha\ndescription: "Project alpha skill."\n---\n');
    const mock = await startMock([finalReply("ok")]);
    try {
      const run = await runCli({ BASE_URL: mock.url }, { args: ["--cwd", workdir, "do the task"] });
      assert.equal(run.code, 0, run.stderr);
      const system = mock.requests[0].messages[0].content;
      assert.match(system, /- alpha \[project\]/);
      // 不这么做就只能把 agent-Kernel 自己的技能带进别人的项目。
      assert.doesNotMatch(system, /- code-review \[project\]/);
    } finally {
      await mock.close();
    }
  });
});

test("技能：用户级技能可用，与项目级同名时项目级优先", async () => {
  await withWorkspace(async (workdir) => {
    const home = path.join(workdir, "home");
    const userSkills = path.join(home, ".agents", "skills");
    await mkdirSync(path.join(userSkills, "shared"), { recursive: true });
    await writeFile(path.join(userSkills, "shared", "SKILL.md"),
      '---\nname: shared\ndescription: "USER_LEVEL_SHARED"\n---\n');
    await mkdirSync(path.join(userSkills, "solo"), { recursive: true });
    await writeFile(path.join(userSkills, "solo", "SKILL.md"),
      '---\nname: solo\ndescription: "USER_LEVEL_SOLO"\n---\n');
    await mkdirSync(path.join(workdir, ".agents", "skills", "shared"), { recursive: true });
    await writeFile(path.join(workdir, ".agents", "skills", "shared", "SKILL.md"),
      '---\nname: shared\ndescription: "PROJECT_LEVEL_SHARED"\n---\n');

    // 用户级技能在工作区外，目录里给的是绝对路径；模型会原样拿它去 read，必须真的打得开。
    const userSoloPath = path.join(userSkills, "solo", "SKILL.md").split(path.sep).join("/");
    const mock = await startMock([
      callTool("read-user-skill", "read", { path: userSoloPath }),
      finalReply("ok"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir, HOME: home, USERPROFILE: home });
      assert.equal(run.code, 0, run.stderr);
      const system = mock.requests[0].messages[0].content;
      assert.match(system, /PROJECT_LEVEL_SHARED/);
      assert.doesNotMatch(system, /USER_LEVEL_SHARED/);
      assert.match(system, /- solo \[user\]/);
      const toolMessage = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.match(toolMessage.content, /USER_LEVEL_SOLO/);
    } finally {
      await mock.close();
    }
  });
});

test("技能：技能文件较长时，读取结果明确说明被截断", async () => {
  await withWorkspace(async (workdir) => {
    const skillDir = path.join(workdir, ".agents", "skills", "long");
    await mkdirSync(skillDir, { recursive: true });
    // 20k 字符：超过单次 read 的 8000 字符输出上限，模型必须能看出自己没读全。
    await writeFile(path.join(skillDir, "SKILL.md"),
      `---\nname: long\ndescription: "A long skill."\n---\n\n${"LONG_SKILL_LINE\n".repeat(1500)}`);
    const mock = await startMock([
      callTool("read-long", "read", { path: ".agents/skills/long/SKILL.md" }),
      finalReply("done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      const toolMessage = mock.requests[1].messages.find((message) => message.role === "tool");
      assert.match(toolMessage.content, /\[truncated \d+ chars\]/, "截断必须写明，不能伪装成完整文件");
    } finally {
      await mock.close();
    }
  });
});

test("技能：新增、修改、删除技能后，下一轮模型请求就更新目录", async () => {
  await withWorkspace(async (workdir) => {
    // 同一个 Run 里的连续请求：每次请求前重扫，所以三次改动都能在下一轮看到。
    // 中间三步都是工具调用 —— 一次 final reply 就结束这个 Run 了。
    const mock = await startMock([
      callTool("add-skill", "write", {
        path: ".agents/skills/fresh/SKILL.md",
        content: '---\nname: fresh\ndescription: "FRESH_V1"\n---\n',
      }),
      callTool("edit-skill", "edit", {
        path: ".agents/skills/fresh/SKILL.md",
        old_string: "FRESH_V1",
        new_string: "FRESH_V2",
      }),
      callTool("drop-skill", "shell", {
        // 用 node 删目录：`rm -rf` 在 Windows 的 shell 里不通用。
        command: `node -e "require('node:fs').rmSync('.agents/skills/fresh',{recursive:true,force:true})"`,
      }),
      finalReply("done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.doesNotMatch(mock.requests[0].messages[0].content, /^# Skills$/m, "一开始没有技能");
      assert.match(mock.requests[1].messages[0].content, /FRESH_V1/, "新增之后下一轮就能看到");
      assert.match(mock.requests[2].messages[0].content, /FRESH_V2/, "改了描述下一轮就是新描述");
      assert.doesNotMatch(mock.requests[2].messages[0].content, /FRESH_V1/);
      assert.doesNotMatch(mock.requests[3].messages[0].content, /^# Skills$/m, "删掉之后下一轮就不再出现");
    } finally {
      await mock.close();
    }
  });
});

test("技能：main、explore、execute 三种角色都能发现技能，子 Agent 不继承父 Agent 读过的正文", async () => {
  await withWorkspace(async (workdir) => {
    const skillDir = path.join(workdir, ".agents", "skills", "house-style");
    await mkdirSync(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"),
      '---\nname: house-style\ndescription: "Write in the house style."\n---\n\nPARENT_READ_BODY_MARKER\n');
    const mock = await startMock([
      callTool("parent-read", "read", { path: ".agents/skills/house-style/SKILL.md" }),
      callTool("call-explore", "run_subagent", { task: "Look around.", mode: "explore" }),
      finalReply("explored"),
      callTool("call-execute", "run_subagent", { task: "Change one file.", mode: "execute" }),
      finalReply("executed"),
      finalReply("done"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.match(mock.requests[0].messages[0].content, /^- house-style \[project\]/m, "主 Agent 有目录");

      // 子 Agent 的第一次请求：目录照样在，但父 Agent 读过的正文不在。
      for (const index of [2, 4]) {
        const child = mock.requests[index];
        assert.match(child.messages[0].content, /^- house-style \[project\]/m, "子 Agent 也该自己发现技能");
        assert.doesNotMatch(JSON.stringify(child.messages), /PARENT_READ_BODY_MARKER/,
          "父 Agent 读过的技能正文不能自动复制给子 Agent");
      }
      // 只读角色不能因为技能而多出工具：它仍然只有四个只读工具。
      assert.deepEqual(mock.requests[2].tools.map((tool) => tool.function.name), ["read", "glob", "grep", "ls"]);
    } finally {
      await mock.close();
    }
  });
});

test("委派：主 Agent 调用 run_subagent，子 Agent 用独立上下文只回一条结果", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "note.txt"), "auth lives in src/auth/index.ts\n");
    const mock = await startMock([
      callTool("call-sub", "run_subagent", {
        task: "Find where auth is implemented. Report the file path.",
        mode: "explore",
      }),
      callTool("child-read", "read", { path: "note.txt" }),
      finalReply("AUTH_REPORT: auth lives in src/auth/index.ts"),
      finalReply("parent summary: AUTH_REPORT: auth lives in src/auth/index.ts"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /parent summary: AUTH_REPORT/);

      // 子 Agent 的第一次请求：只有自己的 system 和自己的任务。
      const childFirst = mock.requests[1];
      assert.deepEqual(childFirst.messages.map((message) => message.role), ["system", "user"]);
      assert.equal(childFirst.messages[1].content, "Find where auth is implemented. Report the file path.");
      // 父 Agent 的任务原文、工具历史都不能被复制过去。
      assert.doesNotMatch(JSON.stringify(childFirst.messages), /do the task/);
      // 只读角色拿到的是调查提示，不是「你可以改文件、跑命令」的默认提示。
      assert.match(childFirst.messages[0].content, /file search specialist/);
      assert.doesNotMatch(childFirst.messages[0].content, /You may read, create, modify, and delete files/);
      // 真实工作区根目录必须写进提示：这是防「凭空猜 /workspace 路径」的那道防线。
      assert.match(childFirst.messages[0].content, /The workspace root for this task is "/);
      assert.ok(
        childFirst.messages[0].content.includes(path.basename(workdir)),
        `子 Agent 的提示里必须带上真实工作区路径，实际是：\n${childFirst.messages[0].content.slice(0, 400)}`,
      );
      // 工具表只有四个只读工具：没有写、没有 shell，也没有 run_subagent。
      assert.deepEqual(
        childFirst.tools.map((tool) => tool.function.name),
        ["read", "glob", "grep", "ls"],
      );

      // 父 Agent 的最后一次请求里，子任务只留下一条工具结果。
      const parentFinal = mock.requests[3].messages;
      assert.equal(parentFinal.length, 4, "父 Agent 不该看到子 Agent 的内部轮次");
      const subResults = parentFinal.filter((message) => message.role === "tool" && message.tool_call_id === "call-sub");
      assert.equal(subResults.length, 1);
      assert.match(subResults[0].content, /^\[Subagent completed\]/);
      assert.match(subResults[0].content, /mode: explore/);
      assert.match(subResults[0].content, /requests: 2/);
      assert.match(subResults[0].content, /tool_calls: 1/);
      assert.match(subResults[0].content, /AUTH_REPORT: auth lives in src\/auth\/index\.ts/);
      // 子 Agent 自己的统计不能混进父 Agent 的 [usage] 行，免得被当成合计。
      assert.match(run.stdout, /\[usage\] requests=2 tool_calls=1/);
    } finally {
      await mock.close();
    }
  });
});

test("委派：子 Agent 在自己的装配路径上压缩，不污染父 Agent 的上下文", async () => {
  await withWorkspace(async (workdir) => {
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(path.join(workdir, `${name}.txt`), `content of ${name}.txt\n`);
    }
    // 子 Agent 每一步都带一段长正文、工具结果却很小：只有折叠历史才能腾出空间，
    // 光剪工具结果是没用的。这样才真的会走到摘要那条路。
    const childStep = (id, file) => ({
      role: "assistant",
      content: "child reasoning " + "n".repeat(6_000),
      tool_calls: [{ id, type: "function", function: { name: "read", arguments: JSON.stringify({ path: file }) } }],
    });
    const mock = await startMock([
      callTool("call-sub", "run_subagent", {
        task: "Read the four notes and report one line.",
        mode: "explore",
      }),
      childStep("child-1", "a.txt"),
      childStep("child-2", "b.txt"),
      childStep("child-3", "c.txt"),
      childStep("child-4", "d.txt"),
      finalReply("CHILD_DONE"),
      finalReply("parent summary: CHILD_DONE"),
    ]);
    try {
      const run = await runCli({
        BASE_URL: mock.url,
        MODEL: "mock-model",
        WORKDIR: workdir,
        // 窗口压小，子 Agent 几步之后就必须压缩；父 Agent 的历史短，碰不到这条线。
        // 8000 是「装得下主 Agent 的新默认提示与工具表」的下限，再小的话主请求一开始就超窗。
        CONTEXT_WINDOW_TOKENS: "8000",
        MAX_OUTPUT_TOKENS: "1000",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /parent summary: CHILD_DONE/);

      // 1) 子 Agent 确实在自己的装配路径上发过摘要请求：不带工具，带摘要专用提示。
      const summaries = mock.summaryRequests();
      assert.ok(summaries.length >= 1, "子 Agent 应该触发过压缩");
      assert.equal(summaries[0].tools, undefined, "摘要请求省略工具字段");
      assert.equal(summaries[0].tool_choice, undefined);
      assert.match(summaries[0].messages[0].content, /detailed summary of the conversation/);

      // 2) 摘要落进了子 Agent 自己的上下文，而且是 system 之后那条 user 消息。
      const childAfterSummary = mock.requests.find((request) =>
        String(request.messages[0]?.content ?? "").includes("file search specialist") &&
        String(request.messages[1]?.content ?? "").includes("conversation memory"));
      assert.ok(childAfterSummary !== undefined, "子 Agent 的后续请求里应该能看到自己的摘要");
      assert.equal(childAfterSummary.messages[1].role, "user", "摘要不能挤进 system 消息");

      // 3) 父 Agent 完全没被污染：还是主提示、没有摘要、只有一条子任务结果。
      const parentFinal = mock.requests.at(-1);
      const parentSystem = String(parentFinal.messages[0].content);
      assert.match(parentSystem, /You are an agent working with the user toward their goals/);
      assert.doesNotMatch(parentSystem, /file search specialist/);
      assert.doesNotMatch(JSON.stringify(parentFinal.messages), /conversation memory/);
      assert.equal(parentFinal.messages.length, 4, "父 Agent 只看到一条子任务结果");
      // 子 Agent 的摘要请求与花销都不进父 Agent 的账单。
      assert.match(run.stdout, /\[usage\] requests=2 tool_calls=1/);
    } finally {
      await mock.close();
    }
  });
});

test("委派：execute 模式的子 Agent 能改文件、能前台跑命令，但没有后台工具", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([
      callTool("call-sub", "run_subagent", {
        task: "Create out.txt containing the word written-by-child.",
        mode: "execute",
      }),
      callTool("child-write", "write", { path: "out.txt", content: "written-by-child\n" }),
      finalReply("created out.txt"),
      finalReply("parent summary: created out.txt"),
    ]);
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      // 子 Agent 真的改了文件：这就是 execute 与 explore 的区别。
      assert.equal(await readFile(path.join(workdir, "out.txt"), "utf8"), "written-by-child\n");

      const childFirst = mock.requests[1];
      assert.match(childFirst.messages[0].content, /worker agent executing a task assigned by the parent agent/);
      // Worker 同样要拿到真实工作区路径，否则它也会去猜路径。
      assert.match(childFirst.messages[0].content, /The workspace root for this task is "/);
      assert.ok(childFirst.messages[0].content.includes(path.basename(workdir)));
      assert.deepEqual(
        childFirst.tools.map((tool) => tool.function.name),
        ["read", "write", "edit", "glob", "grep", "ls", "shell", "todo_write"],
      );
      // 模型真正收到的 shell 说明书里没有 background：后台任务这一版不开放。
      const shell = childFirst.tools.find((tool) => tool.function.name === "shell");
      assert.equal(Object.hasOwn(shell.function.parameters.properties, "background"), false);
      assert.doesNotMatch(shell.function.description, /background/i);
    } finally {
      await mock.close();
    }
  });
});

test("委派：子 Agent 的预算取用户配置与上限的较小值，超了就是明确的失败结果", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "note.txt"), "note\n");
    const mock = await startMock([
      callTool("call-sub", "run_subagent", { task: "keep reading forever", mode: "explore" }),
      callTool("child-read-1", "read", { path: "note.txt" }),
      callTool("child-read-2", "read", { path: "note.txt" }),
      finalReply("parent saw the failure"),
    ]);
    try {
      // MAX_STEPS=2 比子 Agent 的 20 更小，所以生效的是 2 —— 这就是「取较小值」。
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir, MAX_STEPS: "2" });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /parent saw the failure/);

      const parentFinal = mock.requests[3].messages;
      const failed = parentFinal.find((message) => message.role === "tool" && message.tool_call_id === "call-sub");
      assert.match(failed.content, /^\[Subagent failed\]/);
      assert.match(failed.content, /step limit 2 reached/);
      assert.match(failed.content, /requests: 2/);
      assert.match(failed.content, /does not roll back the file changes/);
      // CLI 必须把它当失败展示：修复前这里是 ✓，正文却写着 failed。
      assert.match(run.stdout, /run_subagent ✗/);
      assert.doesNotMatch(run.stdout, /run_subagent ✓/);
    } finally {
      await mock.close();
    }
  });
});

test("委派：子 Agent 的 token 额度先扣掉父任务已花掉的部分，不能每次都用满整轮预算", async () => {
  await withWorkspace(async (workdir) => {
    await writeFile(path.join(workdir, "note.txt"), "note\n");
    const usage = (total) => ({ prompt_tokens: total - 10, completion_tokens: 10, total_tokens: total });
    const mock = await startMock([
      callTool("call-sub", "run_subagent", { task: "read forever", mode: "explore" }),
      callTool("child-read-1", "read", { path: "note.txt" }),
      // 固定额度下的旧行为会让子 Agent 在这里拿到最终答复、把预算失败变成成功；
      // 修复后父 Agent 在这一轮直接拿最终答复。
      finalReply("parent final"),
      finalReply("parent final fallback"),
    ], {
      // 父请求 40；MAX_TOTAL_TOKENS=50 只剩 10 给子 Agent，子 Agent 一次就要 30。
      usage: [usage(40), usage(30), usage(30), usage(30)],
    });
    try {
      const run = await runCli({ BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir, MAX_TOTAL_TOKENS: "50" });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /parent final/);
      assert.equal(mock.requests.length, 3, "子 Agent 用光剩余额度后，父 Agent 只再发一次收尾请求");
      const parentFinal = mock.requests[2].messages;
      const result = parentFinal.find((message) => message.role === "tool" && message.tool_call_id === "call-sub");
      assert.match(result.content, /^\[Subagent failed\]/);
      assert.match(result.content, /token budget 10 reached/, "子 Agent 只能用父任务剩下的 10 token");
      assert.match(result.content, /requests: 1/);
    } finally {
      await mock.close();
    }
  });
});

test("usage：缓存只报真实上报的数字，未上报的请求单独计数", async () => {
  await withWorkspace(async (workdir) => {
    // 带 cached_tokens：命中 60 / prompt 100 → 60%，另一项是未命中部分。
    const withCache = await startMock([finalReply("done")], {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 60 },
      },
    });
    try {
      const run = await runCli({ BASE_URL: withCache.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      // cached 是 prompt 的子集：60 / 100 = 60%。
      assert.match(run.stdout, /cache=60\/100\(60%\)/,
        `缓存命中率必须来自真实字段（stdout: ${run.stdout}）`);
    } finally {
      await withCache.close();
    }

    // 完全没有缓存字段：不能补零冒充「命中率 0」。
    const noCache = await startMock([finalReply("done")], {
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    });
    try {
      const run = await runCli({ BASE_URL: noCache.url, MODEL: "mock-model", WORKDIR: workdir });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /cache=unknown/, "未上报缓存必须说 unknown，不说 0%");
    } finally {
      await noCache.close();
    }
  });
});

test("TUI：/dream 是本地命令，不进任务路径；记忆关闭时明确说明", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("unused")]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir, AGENT_MEMORY: "0" },
        { args: ["--tui"], input: "/dream\n/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      // 命令本身不产生业务请求，也不被当成用户任务。
      assert.doesNotMatch(run.stdout, /you: \/dream/m);
      assert.match(run.stdout, /\[dream\] memory is disabled/);
      assert.equal(mock.requests.length, 0);
    } finally {
      await mock.close();
    }
  });
});

test("TUI：/forget-session 是本地命令，不进任务路径；记忆关闭时明确说明", async () => {
  await withWorkspace(async (workdir) => {
    const mock = await startMock([finalReply("unused")]);
    try {
      const run = await runCli(
        { BASE_URL: mock.url, MODEL: "mock-model", WORKDIR: workdir, AGENT_MEMORY: "0" },
        { args: ["--tui"], input: "/forget-session 11111111-1111-4111-8111-000000000001\n/exit\n" },
      );
      assert.equal(run.code, 0, run.stderr);
      assert.doesNotMatch(run.stdout, /you: \/forget-session/m);
      assert.match(run.stdout, /\[forget-session\] memory is disabled/);
      assert.equal(mock.requests.length, 0);
    } finally {
      await mock.close();
    }
  });
});


test("重启恢复：持久化 Todo、已读文件版本和技能证据，首个续接请求不重跑工具", async () => {
  await withWorkspace(async (workdir) => {
    const sessions = await mkdtemp(path.join(tmpdir(), "agent-cli-recovery-resume-"));
    const skill = path.join(workdir, ".agents", "skills", "resume-test");
    await mkdirSync(skill, { recursive: true });
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: resume-test\ndescription: Resume test\n---\nSKILL_RESUME_MARKER\n");
    await writeFile(path.join(workdir, "resume.txt"), "FILE_RESUME_MARKER\n");
    const longStep = (id, name, args) => ({
      role: "assistant", content: "reason " + "x".repeat(4000),
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });
    const seed = await startMock([
      longStep("todo", "todo_write", { todos: [{ content: "RESUME_TODO_MARKER", status: "in_progress" }] }),
      longStep("file", "read", { path: "resume.txt" }),
      longStep("skill", "read", { path: ".agents/skills/resume-test/SKILL.md" }),
      // 再压一次，把已读技能也移出保留段。随后用短回复推进，避免连续回填触发熔断。
      longStep("extra-1", "write", { path: "extra1.txt", content: "1" }),
      ...[2, 3, 4].map((n) => callTool("extra-" + n, "write", { path: "extra" + n + ".txt", content: String(n) })),
      finalReply("seed finished"),
    ]);
    const resume = await startMock([finalReply("resume finished")]);
    try {
      const env = { MODEL: "mock-model", WORKDIR: workdir, AGENT_SESSION: "1", AGENT_SESSION_DIR: sessions,
        CONTEXT_WINDOW_TOKENS: "12000", MAX_OUTPUT_TOKENS: "1000" };
      const first = await runCli({ ...env, BASE_URL: seed.url });
      assert.equal(first.code, 0, first.stderr);
      assert.ok(seed.summaryRequests().length > 0, "种子会话必须真的压缩过");
      const names = (await readdir(sessions)).filter((name) => name.endsWith(".jsonl"));
      assert.equal(names.length, 1);
      const records = await sessionRecords(path.join(sessions, names[0]));
      assert.ok(records.some((record) => record.type === "tool-result" && record.outcome?.readEvidence?.file.endsWith("resume.txt")));
      const id = path.basename(names[0], ".jsonl");
      const second = await runCli({ ...env, BASE_URL: resume.url }, { args: ["--resume=" + id, "continue"] });
      assert.equal(second.code, 0, second.stderr);
      const request = resume.requests.find((entry) => !resume.summaryRequests().includes(entry));
      assert.ok(request);
      // 只查恢复附件，避免保留消息中的旧正文让测试误通过。
      const rendered = String(request.messages.at(-1)?.content ?? "");
      assert.match(rendered, /<attachment type="todo"/);
      assert.match(rendered, /RESUME_TODO_MARKER/);
      assert.match(rendered, /<attachment type="file-reference"/);
      assert.match(rendered, /FILE_RESUME_MARKER/);
      assert.match(rendered, /<attachment type="skills"/);
      assert.match(rendered, /SKILL_RESUME_MARKER/);
      assert.equal(resume.requests.filter((entry) => !resume.summaryRequests().includes(entry)).length, 1,
        "恢复不重跑业务工具");
    } finally {
      await seed.close();
      await resume.close();
      await rm(sessions, { recursive: true, force: true });
    }
  });
});
