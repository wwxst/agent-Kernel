/**
 * 文件目的：测「评测工具」自己 —— 检查器里如果有个异步任务没等就跑了，
 * 必须把整轮判成「工具坏了」，而不是在成绩单上留一个假的「通过」。
 *
 * 文件职责：验证一轮评测的错误分类与收尾；异步错误隔离通过子进程跑真实夹具验证。
 * 不测具体任务的判分、不测模型表现。
 *
 * 内容目录：
 *   - `runFixture()`：用子进程跑 `test/support/eval-floating-check.mjs`，读它最后一行 JSON。
 *   - `withRoundFixture()`：临时任务与假 HTTP 端点，验证并发校验、首错收尾、网络分类和夹具清理。
 *   - 付费 token 预算：上限用完后不再启动新任务、记录 `budgetStop`、非法值在发请求前拒绝；
 *     预算充足时正常路径不变。
 *   - 入口别名：通过符号链接启动脚本，确保真实路径判断不会漏掉 CLI 执行。
 *   - `withSummaryFixture()`：隔离的汇总输入，验证轮数及完整任务集合校验。
 *   - 装配与分组：`EVAL_TOOL_CONCURRENCY` 真的交给 Agent；汇总不混合不同工具并发上限的轮次。
 *   - 异步错误：没有泄漏时整轮通过；有泄漏时任务虽过、整轮仍判失败。
 *
 * 模块关系：依赖 `eval/run.mjs`、`test/support/eval-floating-check.mjs`（夹具）与 Node 内置模块，
 * 由 `npm test` 启动，不调用真实模型。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentOptionsForTask, EVAL_SUITE_VERSION, runRound, summarize } from "../eval/run.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = path.join(projectRoot, "test", "support", "eval-floating-check.mjs");

/** 真 HTTP + 临时任务，验证并发池的收尾和网络错误归属，始终离线运行。 */
async function withRoundFixture(run) {
  const tasksDir = await mkdtemp(path.join(tmpdir(), "agent-round-test-"));
  let requests = 0;
  let finished = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests++;
      setTimeout(() => {
        finished++;
        response.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          // 每条任务一次请求，固定 110 tokens；预算测试靠这个累计值判断何时停止。
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }));
      }, 80);
    });
  });
  try {
    for (const name of ["first", "queued"]) {
      await mkdir(path.join(tasksDir, name, "files"), { recursive: true });
      await writeFile(path.join(tasksDir, name, "task.md"), "noop");
      await writeFile(path.join(tasksDir, name, "check.mjs"), "export default async function check() {}\n");
    }
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await run({ tasksDir, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "mock" }, {
      server, requests: () => requests, finished: () => finished,
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(tasksDir, { recursive: true, force: true });
  }
}

/** 在临时目录复制一份最小评测项目，供子进程 CLI 测试使用。 */
async function stageEvalProject(tasksDir) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-eval-project-"));
  await cp(path.join(projectRoot, "src"), path.join(root, "src"), { recursive: true });
  await mkdir(path.join(root, "eval"));
  for (const file of [
      "run.mjs", "selfcheck.mjs", "diagnostics.mjs", "cost.mjs",
      "compare.mjs", "ab.mjs", "checker-helpers.mjs",
    ]) {
    await copyFile(path.join(projectRoot, "eval", file), path.join(root, "eval", file));
  }
  await cp(tasksDir, path.join(root, "eval", "tasks"), { recursive: true });
  await copyFile(path.join(projectRoot, "package.json"), path.join(root, "package.json"));
  await copyFile(path.join(projectRoot, "package-lock.json"), path.join(root, "package-lock.json"));
  return root;
}

/** 在临时项目里跑真实 CLI，返回退出码与输出；预算变量默认清空，避免宿主环境影响用例。 */
function runEvalCli(root, baseUrl, env = {}) {
  const child = spawn(process.execPath, [path.join(root, "eval", "run.mjs"), "--jobs", "1"], {
    cwd: root,
    env: {
      ...process.env, EVAL_BUDGET_TOKENS: "", BASE_URL: baseUrl, API_KEY: "test", OPENAI_API_KEY: "", MODEL: "mock",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("评测记录：每轮都写入当前评测套件版本", () => {
  const record = summarize({
    results: [{
      ok: true,
      requests: 2,
      toolCalls: 3,
      tokens: { total: 10, unknownResponses: 0, cachedPromptTokens: 0, cacheUsageUnknown: 0 },
    }],
    elapsed: 1.25,
    model: "test-model",
    commit: "test-commit",
    infra: [],
  });
  assert.equal(record.suiteVersion, EVAL_SUITE_VERSION);
  assert.equal(record.suiteVersion, "2026-11-28-eval-system-v7");
});

test("评测：并发任务报错后停止领取，等待已经启动的任务收尾再拒绝", async () => {
  await withRoundFixture(async (options, endpoint) => {
    await assert.rejects(() => runRound({ ...options, names: ["first", "missing", "queued"], jobs: 2 }), /ENOENT/);
    assert.equal(endpoint.finished(), 1, "返回失败之前必须等正在执行的任务完成");
    assert.equal(endpoint.requests(), 1, "出错后不能启动队列中的下一项");
    const count = endpoint.requests();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(endpoint.requests(), count, "轮次退出后不能再产生模型请求");
  });
});

test("评测：非法并发数在启动任务前拒绝，不能留下未执行的稀疏结果", async () => {
  await withRoundFixture(async (options, endpoint) => {
    for (const jobs of [0, -1, 0.5, NaN, Infinity]) {
      await assert.rejects(() => runRound({ ...options, names: ["first"], jobs }), /jobs must be a positive safe integer/);
    }
    assert.equal(endpoint.requests(), 0);
  });
});

test("评测：非法付费 token 上限在启动任务前拒绝", async () => {
  await withRoundFixture(async (options, endpoint) => {
    for (const budgetTokens of [0, -1, 0.5, NaN, Infinity]) {
      await assert.rejects(
        () => runRound({ ...options, names: ["first"], jobs: 1, budgetTokens }),
        /budgetTokens must be a positive safe integer/,
      );
    }
    assert.equal(endpoint.requests(), 0);
  });
});

test("评测：付费 token 达到上限后不再启动新任务，并记录停止证据", async () => {
  await withRoundFixture(async (options, endpoint) => {
    const round = await runRound({ ...options, names: ["first", "queued"], jobs: 1, budgetTokens: 100 });
    assert.deepEqual(round.results.map((result) => result.name), ["first"],
      "第一个任务跑完就到上限，后面的任务不能再启动");
    assert.deepEqual(round.budgetStop, { cap: 100, spent: 110, stoppedBefore: "queued" });
    assert.equal(endpoint.requests(), 1, "未启动的任务不能发出模型请求");
    assert.equal(endpoint.finished(), 1, "已经在跑的任务要跑完");

    // 少跑了任务的轮次不能被当成完整轮次：results.length 小于任务数时 summary 会跳过它。
    const record = summarize({
      results: round.results,
      elapsed: round.elapsed,
      model: "mock",
      commit: "test-commit",
      infra: round.infra,
      metadata: { taskNames: ["first", "queued"] },
      budgetStop: round.budgetStop,
    });
    assert.equal(record.ok, false);
    assert.equal(record.total, 1);
    assert.deepEqual(record.budgetStop, round.budgetStop);
  });
});

test("评测：预算充足时照常跑完所有任务且没有停止记录", async () => {
  await withRoundFixture(async (options) => {
    const round = await runRound({ ...options, names: ["first", "queued"], jobs: 1, budgetTokens: 10_000 });
    assert.deepEqual(round.results.map((result) => result.name), ["first", "queued"]);
    assert.equal(round.budgetStop, undefined);
    const record = summarize({
      results: round.results,
      elapsed: round.elapsed,
      model: "mock",
      commit: "test-commit",
      infra: round.infra,
      budgetStop: round.budgetStop,
    });
    assert.equal(record.ok, true);
    assert.equal("budgetStop" in record, false);
  });
});

test("评测入口：通过符号链接路径启动仍执行 CLI", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-eval-entrypoint-"));
  try {
    const alias = path.join(root, "run.mjs");
    await symlink(path.join(projectRoot, "eval", "run.mjs"), alias);
    const result = spawnSync(process.execPath, [alias], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, API_KEY: "", OPENAI_API_KEY: "" },
    });

    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /missing API_KEY/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("评测：EVAL_OUTPUT_FILE 指定结果路径并写入完整记录", async () => {
  await withRoundFixture(async (options) => {
    const root = await stageEvalProject(options.tasksDir);
    try {
      const outputFile = "eval/results/experiments/test-run.json";
      const { code, stderr } = await runEvalCli(root, options.baseUrl, { EVAL_OUTPUT_FILE: outputFile });
      assert.equal(code, 0, stderr);
      const record = JSON.parse(await readFile(path.join(root, outputFile), "utf8"));
      assert.equal(record.model, "mock");
      assert.deepEqual(record.taskNames, ["first", "queued"]);
      assert.equal(record.results.length, 2);
      assert.equal(record.budgetTokens, null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("评测：成绩文件保存失败必须非零退出", async () => {
  await withRoundFixture(async (options) => {
    const root = await stageEvalProject(options.tasksDir);
    try {
      // 只在临时副本制造 ENOTDIR，不触碰仓库原有成绩。
      await writeFile(path.join(root, "eval", "results"), "blocking file");
      const { code, stderr } = await runEvalCli(root, options.baseUrl, {
        EVAL_OUTPUT_FILE: "eval/results/custom.json",
      });
      assert.match(stderr, /could not write results/);
      assert.equal(code, 1, "任务全过也不能把成绩保存失败伪装成成功退出");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("评测：预算停止时 CLI 非零退出并写入 budgetStop 与 budgetTokens", async () => {
  await withRoundFixture(async (options) => {
    const root = await stageEvalProject(options.tasksDir);
    try {
      const { code, stdout, stderr } = await runEvalCli(root, options.baseUrl, {
        EVAL_BUDGET_TOKENS: "100",
        EVAL_OUTPUT_FILE: "eval/results/budget-stop.json",
      });
      assert.equal(code, 1, stderr);
      assert.match(stdout, /付费 token 预算停止/);
      const record = JSON.parse(await readFile(path.join(root, "eval/results/budget-stop.json"), "utf8"));
      assert.equal(record.budgetTokens, 100);
      assert.deepEqual(record.budgetStop, { cap: 100, spent: 110, stoppedBefore: "queued" });
      assert.equal(record.results.length, 1);
      assert.equal(record.taskNames.length, 2);
      assert.equal(record.ok, false, "少跑任务的轮次不能看起来像完整轮次");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("评测：CLI 收到非法 EVAL_BUDGET_TOKENS 时在发请求前非零退出", async () => {
  await withRoundFixture(async (options, endpoint) => {
    const root = await stageEvalProject(options.tasksDir);
    try {
      const { code, stderr } = await runEvalCli(root, options.baseUrl, { EVAL_BUDGET_TOKENS: "0" });
      assert.equal(code, 1, stderr);
      assert.match(stderr, /invalid EVAL_BUDGET_TOKENS/);
      assert.equal(endpoint.requests(), 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/** 汇总脚本在独立目录里读虚构记录，不碰用户原有的 eval/results。 */
async function withSummaryFixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-summary-test-"));
  try {
    const script = path.join(root, "summary.mjs");
    await copyFile(path.join(projectRoot, "eval", "summary.mjs"), script);
    await mkdir(path.join(root, "tasks", "first"), { recursive: true });
    await mkdir(path.join(root, "tasks", "second"));
    await mkdir(path.join(root, "results"));
    await writeFile(path.join(root, "results", "1.json"), JSON.stringify({
      total: 2, passed: 2, infraErrors: [],
      results: [{ name: "first", requests: 1, seconds: 1, ok: true }],
    }));
    await run(script, path.join(root, "results", "1.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("评测汇总：非法轮数明确拒绝", async () => {
  await withSummaryFixture(async (script) => {
    for (const count of ["0", "-1", "0.5", "NaN", "Infinity"]) {
      const result = spawnSync(process.execPath, [script, count], { encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 1, `非法轮数 ${count} 必须非零退出`);
      assert.match(result.stderr, /round count must be a positive safe integer/);
    }
  });
});

test("评测汇总：缺少任务结果的记录不能算完整轮次", async () => {
  await withSummaryFixture(async (script) => {
    const result = spawnSync(process.execPath, [script, "3"], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /还没有完整跑过全部 2 个任务的记录/);
    assert.doesNotMatch(result.stdout, /100%|2\/2/);
  });
});

test("评测汇总：任务集合和通过数必须自洽，合法完整轮次仍计入", async () => {
  await withSummaryFixture(async (script, recordFile) => {
    const first = { name: "first", requests: 1, seconds: 1, ok: true };
    const second = { name: "second", requests: 1, seconds: 1, ok: false };
    for (const record of [
      { total: 2, passed: 2, results: [first, first] },
      { total: 2, passed: 2, results: [first, second] },
      { total: 2, passed: 1, results: [first, null] },
    ]) {
      await writeFile(recordFile, JSON.stringify(record));
      const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /还没有完整跑过全部 2 个任务的记录/);
    }
    await writeFile(recordFile, JSON.stringify({ total: 2, passed: 1, results: [first, second] }));
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /合计：1\/2 个任务（50.0%）/);
  });
});

test("评测汇总：不同套件版本、模型和提交必须分组统计", async () => {
  await withSummaryFixture(async (script, recordFile) => {
    const makeRun = (suiteVersion, model, commit, passed) => ({
      suiteVersion,
      model,
      commit,
      total: 2,
      passed,
      elapsed: 2,
      at: new Date().toISOString(),
      infraErrors: [],
      results: [
        { name: "first", ok: true, requests: 1, seconds: 1 },
        { name: "second", ok: passed === 2, requests: 1, seconds: 1 },
      ],
    });

    const resultsDir = path.dirname(recordFile);
    await writeFile(recordFile, JSON.stringify(makeRun(1, "old-model", "old-commit", 2)));
    await writeFile(path.join(resultsDir, "2.json"), JSON.stringify(makeRun("2026-11-19-checkers-v2", "current-model", "old-commit", 2)));
    await writeFile(path.join(resultsDir, "3.json"), JSON.stringify(makeRun("2026-11-19-checkers-v2", "other-model", "current-commit", 2)));
    await writeFile(path.join(resultsDir, "4.json"), JSON.stringify(makeRun("2026-11-19-checkers-v2", "current-model", "current-commit", 2)));
    await writeFile(path.join(resultsDir, "5.json"), JSON.stringify(makeRun("2026-11-19-checkers-v2", "current-model", "current-commit", 1)));

    const result = spawnSync(process.execPath, [script, "3"], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /评测套件：2026-11-19-checkers-v2/);
    assert.match(result.stdout, /模型：current-model/);
    assert.match(result.stdout, /提交：current/);
    assert.match(result.stdout, /最近 2 轮完整评测/);
    assert.match(result.stdout, /合计：3\/4 个任务（75\.0%）/);
    assert.match(result.stdout, /已跳过 3 轮不同评测配置/);
    assert.doesNotMatch(result.stdout, /old-model|other-model|old-commit/);
  });
});

test("评测装配：EVAL_TOOL_CONCURRENCY 必须真的传给 Agent，而不是只写进结果元数据", () => {
  const options = agentOptionsForTask({
    maxSteps: 7,
    maxToolCalls: 8,
    maxToolConcurrency: 2,
    maxTotalTokens: 9,
    contextWindowTokens: 10,
    outputTokenReserve: 11,
    maxTranscriptChars: 12,
  });
  assert.equal(options.maxToolConcurrency, 2);
  assert.equal(options.maxSteps, 7);
  assert.equal(options.contextWindowTokens, 10);

  // 没设置环境变量时不能凭空塞一个值：Agent 会用自己的默认并发。
  const defaults = agentOptionsForTask({
    maxSteps: 7, maxToolCalls: 8, maxTotalTokens: 9,
    contextWindowTokens: null, outputTokenReserve: 11, maxTranscriptChars: 12,
  });
  assert.equal(Object.hasOwn(defaults, "maxToolConcurrency"), false);
});

test("评测汇总：工具并发上限不同必须分组统计", async () => {
  await withSummaryFixture(async (script, recordFile) => {
    const makeRun = (toolConcurrency) => ({
      suiteVersion: "suite-v1", model: "mock", commit: "commit", jobs: 1, toolConcurrency,
      endpointHost: "api.example.test", endpointPath: "/v1",
      environment: { node: "v22", platform: "linux", arch: "x64", osRelease: "kernel", timezone: "UTC" },
      promptSha256: "prompt", toolDefinitionsSha256: "tools", runtimeSourceSha256: "runtime",
      evalHarnessSha256: "harness", taskSuiteSha256: "tasks", pricingSha256: "pricing",
      trace: false, keep: false, workingTreeClean: true,
      experiment: { id: "experiment-1", variant: "A", factor: "tool-concurrency" },
      total: 2, passed: 2, elapsed: 2, at: "2026-11-21T00:00:00.000Z", infraErrors: [],
      results: [
        { name: "first", ok: true, requests: 1, seconds: 1 },
        { name: "second", ok: true, requests: 1, seconds: 1 },
      ],
    });
    await writeFile(recordFile, JSON.stringify(makeRun(1)));
    await writeFile(path.join(path.dirname(recordFile), "2.json"), JSON.stringify(makeRun(4)));

    const result = spawnSync(process.execPath, [script, "3"], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /最近 1 轮完整评测/);
    assert.match(result.stdout, /已跳过 1 轮不同评测配置/);
    assert.match(result.stdout, /工具并发：4/);
  });
});

test("评测汇总：分别报告输入和输出 Token 中位数", async () => {
  await withSummaryFixture(async (script, recordFile) => {
    const makeRun = (promptTokens, completionTokens) => ({
      suiteVersion: "suite-v1", model: "mock", commit: "commit", jobs: 1,
      endpointHost: "api.example.test", endpointPath: "/v1",
      environment: { node: "v22", platform: "linux", arch: "x64", osRelease: "kernel", timezone: "UTC" },
      promptSha256: "prompt", toolDefinitionsSha256: "tools", runtimeSourceSha256: "runtime",
      evalHarnessSha256: "harness", taskSuiteSha256: "tasks", pricingSha256: "pricing",
      trace: false, keep: false, workingTreeClean: true,
      experiment: { id: "experiment-1", variant: "B", factor: "system-prompt" },
      total: 2, passed: 2, elapsed: 2, at: "2026-11-21T00:00:00.000Z", infraErrors: [],
      totals: {
        requests: 2, summaryRequests: 0, promptTokens, completionTokens,
        tokens: promptTokens + completionTokens, unknownResponses: 0,
        cachedPromptTokens: 0, cacheUsageUnknown: 0,
        cost: { amount: null, currency: null, complete: false },
      },
      results: [
        { name: "first", ok: true, requests: 1, seconds: 1 },
        { name: "second", ok: true, requests: 1, seconds: 1 },
      ],
    });
    await writeFile(recordFile, JSON.stringify(makeRun(80, 20)));
    await writeFile(path.join(path.dirname(recordFile), "2.json"), JSON.stringify(makeRun(100, 30)));
    const result = spawnSync(process.execPath, [script, "3"], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /输入 Token：中位数 90/);
    assert.match(result.stdout, /输出 Token：中位数 25/);
    assert.match(result.stdout, /实验：experiment-1 \/ system-prompt \/ B/);
  });
});

test("评测汇总：不同实验身份和时区必须分组统计", async () => {
  await withSummaryFixture(async (script, recordFile) => {
    const makeRun = (experimentId, timezone) => ({
      suiteVersion: "suite-v1", model: "mock", commit: "commit", jobs: 1,
      endpointHost: "api.example.test", endpointPath: "/v1",
      environment: { node: "v22", platform: "linux", arch: "x64", osRelease: "kernel", timezone },
      promptSha256: "prompt", toolDefinitionsSha256: "tools", runtimeSourceSha256: "runtime",
      evalHarnessSha256: "harness", taskSuiteSha256: "tasks", pricingSha256: "pricing",
      trace: false, keep: false, workingTreeClean: true,
      experiment: { id: experimentId, variant: "B", factor: "system-prompt" },
      total: 2, passed: 2, elapsed: 2, at: "2026-11-21T00:00:00.000Z", infraErrors: [],
      results: [
        { name: "first", ok: true, requests: 1, seconds: 1 },
        { name: "second", ok: true, requests: 1, seconds: 1 },
      ],
    });
    await writeFile(recordFile, JSON.stringify(makeRun("experiment-old", "UTC")));
    await writeFile(path.join(path.dirname(recordFile), "2.json"), JSON.stringify(makeRun("experiment-new", "Asia/Tokyo")));
    const result = spawnSync(process.execPath, [script, "3"], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /实验：experiment-new/);
    assert.match(result.stdout, /最近 1 轮完整评测/);
    assert.match(result.stdout, /已跳过 1 轮不同评测配置/);
  });
});

test("评测：模型连接失败记录为 environment，不污染任务能力成绩", async () => {
  await withRoundFixture(async (options, endpoint) => {
    const baseUrl = options.baseUrl;
    await new Promise((resolve) => endpoint.server.close(resolve));
    const round = await runRound({ ...options, baseUrl, names: ["first"], jobs: 1 });
    assert.equal(round.results[0].failure, "environment");
    assert.equal(round.results[0].ok, false);
  });
});

test("评测：夹具复制失败时清理已经创建的临时工作区", async () => {
  await withRoundFixture(async (options) => {
    const name = `broken-${path.basename(options.tasksDir)}`;
    await mkdir(path.join(options.tasksDir, name));
    await writeFile(path.join(options.tasksDir, name, "task.md"), "noop");
    const leftovers = async () => (await readdir(tmpdir())).filter((entry) => entry.startsWith(`agent-eval-${name}-`));
    try {
      await assert.rejects(() => runRound({ ...options, names: [name], jobs: 1 }), /ENOENT/);
      assert.deepEqual(await leftovers(), []);
    } finally {
      for (const entry of await leftovers()) {
        const target = path.resolve(tmpdir(), entry);
        assert.equal(path.dirname(target), path.resolve(tmpdir()));
        await rm(target, { recursive: true, force: true });
      }
    }
  });
});

/** 跑夹具，返回它最后一行 JSON 结论。 */
function runFixture(env = {}) {
  const child = spawn(process.execPath, [fixture], {
    cwd: projectRoot,
    env: { ...process.env, ...env },
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));

  return new Promise((resolve) => {
    child.on("close", (code) => {
      const lastLine = stdout.trim().split("\n").at(-1) ?? "";
      resolve({ code, stderr, result: JSON.parse(lastLine) });
    });
  });
}

test("评测：没有未处理 rejection 时，一轮任务全过就算通过", async () => {
  const { code, stderr, result } = await runFixture({ FLOATING: "0" });

  assert.equal(code, 0, stderr);
  assert.equal(result.taskOk, true);
  assert.deepEqual(result.infraErrors, []);
  assert.equal(result.ok, true);
});

test("评测：检查器留下未处理 rejection 时，整轮判为基础设施失败", async () => {
  const { code, stderr, result } = await runFixture({ FLOATING: "1" });

  assert.equal(code, 0, stderr);
  assert.equal(result.taskOk, true, "任务本身确实通过了");
  assert.equal(result.infraErrors.length, 1);
  assert.match(result.infraErrors[0], /floating checker failure/);
  assert.equal(result.ok, false, "有基础设施错误时不能只看任务表就判通过");
});
