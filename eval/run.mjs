#!/usr/bin/env node
/**
 * 文件目的：评测集 —— 拿真实模型跑一组小任务，记录成功率、花了多少、用了多久。
 *
 * 为什么需要它：单元测试只能证明「代码没坏」，证明不了「模型变强了」。
 * 改提示词、改工具说明、改预算，最终都要在这里判分。用法见 README。
 *
 * 失败分四类，别混着看：任务没做完（步数或工具次数用光）、交卷了但没通过（断言没过）、
 * 检查器自己坏了（写错、依赖缺失、有异步任务没等就跑）、环境问题（网络或服务超时）。
 * 最后一类不代表某个任务失败，而是「这一轮成绩整体不可信」—— 任务可能已经通过，
 * 但后台还有东西在跑、最后才炸。这种轮次整轮作废。
 *
 * 文件职责：负责跑任务、判分、统计、写结果文件。
 * 不负责判断「任务初始状态是否真的会失败」（那是 `selfcheck.mjs`）、
 * 不负责诊断单次运行的细节（那是 `diagnostics.mjs`）、不负责汇总跨天结果（那是 `summary.mjs`）。
 *
 * 内容目录：
 *   - `runRound()`：跑一轮（可并发），返回每条任务的记录与整体汇总；
 *     `EVAL_BUDGET_TOKENS` 用完后不再启动新任务，并记录 `budgetStop`。
 *   - `runTask()`：单条任务 —— 复制到临时目录、起 Agent、跑断言、收拾现场。
 *   - `agentOptionsForTask()`：把任务配置折成 Agent 构造参数，保证并发上限真的传下去。
 *   - `summarize()`：把一轮结果压成成功率、请求数、工具调用、token、耗时。
 *   - `runPool()`：有并发上限的任务池，启动新任务前检查付费 token 预算（含缺 usage 的估算）；
 *     `classifyRunFailure()`：把失败分到上面四类。
 *   - `readBudgetTokens()`：读取并校验 `EVAL_BUDGET_TOKENS`；`cli()`：命令行入口；
 *     `report()`：逐条打印；`currentCommit()`：记下跑的是哪个提交。
 *
 * 模块关系：依赖 `src/` 的 `Agent`、`Llm`、`ToolRegistry`、`Workspace` 与 `createWorkspaceTools`，
 * 以及同目录的 `diagnostics.mjs`、`selfcheck.mjs`。被 `test/support/eval-floating-check.mjs` 引用。
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { arch, platform, release, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Agent, DEFAULT_SYSTEM_PROMPT } from "../src/core/agent.ts";
import { ModelConnectionError } from "../src/protocol/errors.ts";
import { createEvalDiagnostics } from "./diagnostics.mjs";
import { Llm } from "../src/model/llm.ts";
import { ToolRegistry } from "../src/core/tool-registry.ts";
import { Workspace, createWorkspaceTools } from "../src/tools/workspace.ts";
import { isExpectedFailure } from "./selfcheck.mjs";
import { estimateCost, loadPricingConfig } from "./cost.mjs";

const run = promisify(execFile);

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultTasksDir = path.join(here, "tasks");
const resultsDir = path.join(here, "results");

/** 未处理的 rejection 最多等这么久再结算；检查器里的后台任务通常在这之前就会炸。 */
const INFRA_SETTLE_MS = 20;

// 修改任务提示、夹具或检查器的验收语义时递增；不同版本的成绩不能直接混算。
export const EVAL_SUITE_VERSION = "2026-11-28-eval-system-v7";

/** 直接运行检测比较真实路径，避免 macOS 的 /var 与 /private/var 等符号链接别名造成漏判。 */
function sameFilePath(left, right) {
  try {
    return realpathSync.native(left) === realpathSync.native(right);
  } catch {
    // 文件已被移走等异常情况下保留原来的词法比较；正常启动时两个路径都应存在。
    return path.resolve(left) === path.resolve(right);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && sameFilePath(process.argv[1], fileURLToPath(import.meta.url));

/**
 * 并发对照实验开关：`EVAL_TOOL_CONCURRENCY=1|2|4|8`。
 *
 * 不设就走 Agent 的默认值（4）；设了必须是 >= 1 的整数。它只影响「已验证并发安全的只读工具」
 * 在一批里的同时执行数量，不改变预算、步数或串行工具的先后关系。
 * 值写错直接报错，不能悄悄退回默认值 —— 那会让「串行基线」被当成真的串行。
 *
 * 位置必须在本文件顶部、任何调用之前：它是 `const`，函数里能提升，绑定不能。
 */
const toolConcurrency = (() => {
  const raw = process.env.EVAL_TOOL_CONCURRENCY?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`invalid EVAL_TOOL_CONCURRENCY: ${raw} (expected an integer >= 1)`);
  }
  return value;
})();

if (invokedDirectly) {
  await cli();
}

async function cli() {
  const args = process.argv.slice(2);
  const keep = args.includes("--keep");
  const trace = args.includes("--trace");
  const filters = [];
  let jobs = 4;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--keep" || arg === "--trace") continue;
    if (arg === "--jobs") {
      jobs = Number(args[(index += 1)]);
      continue;
    }
    if (arg.startsWith("-")) continue;
    filters.push(arg);
  }

  // 先 trim 再判空：API_KEY="   " 等于没填，应该继续回退到 OPENAI_API_KEY。
  const apiKey = firstNonEmpty(process.env.API_KEY, process.env.OPENAI_API_KEY);
  if (!apiKey) {
    console.error("missing API_KEY (or OPENAI_API_KEY); see .env.example");
    process.exitCode = 1;
    return;
  }

  // 预算配错了必须在发出第一个请求之前报出来，不能等跑了一半才发现。
  let budgetTokens;
  try {
    budgetTokens = readBudgetTokens();
  } catch (error) {
    console.error(describe(error));
    process.exitCode = 1;
    return;
  }

  const baseUrl = process.env.BASE_URL ?? "https://api.openai.com/v1";
  const model = process.env.MODEL ?? "gpt-4o-mini";
  const pricing = process.env.EVAL_PRICING_FILE
    ? await loadPricingConfig(path.resolve(process.env.EVAL_PRICING_FILE))
    : undefined;
  const git = await currentGitState();
  const commit = git.commit;
  const toolDefinitions = new ToolRegistry(
    createWorkspaceTools(new Workspace({ root: defaultTasksDir })),
  ).definitions;
  const toolDefinitionsJson = JSON.stringify(toolDefinitions);

  const names = (await readdir(defaultTasksDir))
    .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
    .sort();

  if (names.length === 0) {
    console.error("no tasks matched");
    process.exitCode = 1;
    return;
  }

  console.log(`model:  ${model}`);
  console.log(`commit: ${commit}`);
  console.log(
    `tasks:  ${names.length}  并发: ${Math.min(jobs, names.length)}` +
      `${budgetTokens === undefined ? "" : `  付费 token 上限: ${budgetTokens}`}\n`,
  );

  const startedAt = Date.now();
  const { results, elapsed, infra, budgetStop } = await runRound({
    tasksDir: defaultTasksDir,
    names,
    baseUrl,
    apiKey,
    model,
    jobs,
    keep,
    trace,
    pricing,
    budgetTokens,
  });

  const metadata = {
    runId: randomUUID(),
    startedAt: new Date(startedAt).toISOString(),
    branch: git.branch,
    workingTreeClean: git.workingTreeClean,
    endpointHost: endpointHost(baseUrl),
    environment: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "unknown",
    },
    jobs,
    taskNames: names,
    budgetTokens: budgetTokens ?? null,
    trace,
    keep,
    promptSha256: createHash("sha256").update(DEFAULT_SYSTEM_PROMPT).digest("hex"),
    promptChars: DEFAULT_SYSTEM_PROMPT.length,
    toolDefinitionsSha256: createHash("sha256").update(toolDefinitionsJson).digest("hex"),
    toolDefinitionsChars: toolDefinitionsJson.length,
    runtimeSourceSha256: await runtimeSourceFingerprint(path.resolve(here, "..", "src")),
    evalHarnessSha256: await fingerprintFiles(here, [
      "run.mjs", "diagnostics.mjs", "cost.mjs", "compare.mjs", "ab.mjs",
      "selfcheck.mjs", "checker-helpers.mjs", "../package.json", "../package-lock.json",
    ]),
    taskSuiteSha256: await taskSuiteFingerprint(defaultTasksDir, names),
    pricingSha256: createHash("sha256").update(JSON.stringify(pricing ?? null)).digest("hex"),
    endpointPath: endpointPath(baseUrl),
    pricing: pricing === undefined
      ? { configured: false }
      : { configured: true, version: pricing.version, currency: pricing.currency },
    experiment: {
      id: process.env.EVAL_EXPERIMENT_ID ?? null,
      variant: process.env.EVAL_VARIANT ?? null,
      factor: process.env.EVAL_EXPERIMENT_FACTOR ?? "unspecified",
    },
    // 并发对照实验的配置必须进元数据：不然「同一基准不同设置」会被当成可比的两次结果。
    toolConcurrency: toolConcurrency ?? null,
    // 进程级资源账：串行与并发的 CPU / 峰值内存对比要有同一把尺子。
    // maxRSS 在部分平台（Windows）可能为 0，读的时候要说明，不能当成「用了 0 内存」。
    resource: (() => {
      const usage = process.resourceUsage();
      return {
        userCpuMs: Math.round(usage.userCPUTime / 1000),
        systemCpuMs: Math.round(usage.systemCPUTime / 1000),
        maxRssKb: usage.maxRSS,
        platform: process.platform,
      };
    })(),
  };
  await report(summarize({ results, elapsed, model, commit, infra, metadata, budgetStop }), process.env.EVAL_OUTPUT_FILE);
}

/** 跑一轮：并发执行任务，并在结算窗口内收集检查器留下的未处理 rejection。 */
export async function runRound({
  tasksDir, names, baseUrl, apiKey, model, jobs = 4, keep = false, trace = false, pricing, budgetTokens,
}) {
  // 非法并发数会让任务池生成零个 runner，留下从未执行的稀疏结果；必须在启动前拒绝。
  if (!Number.isSafeInteger(jobs) || jobs <= 0) throw new Error("jobs must be a positive safe integer");
  if (budgetTokens !== undefined &&
      (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0)) {
    throw new Error("budgetTokens must be a positive safe integer");
  }
  const infra = [];
  const onUnhandled = (reason) => {
    infra.push(describe(reason));
    console.error(`  [infra] unhandled rejection: ${describe(reason)}`);
  };

  process.on("unhandledRejection", onUnhandled);
  const startedAt = Date.now();
  try {
    // 预算按已完成任务累计；达到上限后池子不再领取新任务，已经在跑的不打断。
    const budget = budgetTokens === undefined ? undefined : { cap: budgetTokens, spent: 0 };
    let results;
    let stoppedBefore;
    try {
      ({ results, stoppedBefore } = await runPool(
        names,
        jobs,
        (name) => runTask(name, { tasksDir, baseUrl, apiKey, model, keep, trace, pricing }),
        budget,
      ));
    } finally {
      // 池失败也先等已启动任务结束，再留一个窗口收集检查器没 await 的 promise。
      // 更晚才炸的 rejection 仍走 Node 默认行为，不能静默通过。
      await new Promise((resolve) => setTimeout(resolve, INFRA_SETTLE_MS));
    }

    const budgetStop = stoppedBefore === undefined
      ? undefined
      : { cap: budget.cap, spent: budget.spent, stoppedBefore };
    return { results, elapsed: (Date.now() - startedAt) / 1000, infra, budgetStop };
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

/** 把一轮的原始结果折成可落盘的记录；`ok` 同时要求任务全过、没有基础设施错误且没有因预算提前停止。 */
export function summarize({ results, elapsed, model, commit, infra, metadata = {}, budgetStop }) {
  const requests = results.reduce((total, result) => total + result.requests, 0);
  const toolCalls = results.reduce((total, result) => total + result.toolCalls, 0);
  const summaryRequests = results.reduce((total, result) => total + (result.summaryRequests ?? 0), 0);
  const promptTokens = results.reduce((total, result) => total + (result.tokens.prompt ?? 0), 0);
  const completionTokens = results.reduce((total, result) => total + (result.tokens.completion ?? 0), 0);
  const tokens = results.reduce((total, result) => total + result.tokens.total, 0);
  const estimatedTokens = results.reduce((total, result) => total + (result.tokens.estimated ?? 0), 0);
  const unknown = results.reduce((total, result) => total + result.tokens.unknownResponses, 0);
  const cachedPromptTokens = results.reduce((total, result) => total + (result.tokens.cachedPromptTokens ?? 0), 0);
  const cacheUsageUnknown = results.reduce((total, result) => total + (result.tokens.cacheUsageUnknown ?? 0), 0);
  const passed = results.filter((result) => result.ok).length;
  const costs = results.map((result) => result.cost);
  const priced = costs.filter((cost) => cost?.amount !== null && cost?.amount !== undefined);
  const costCurrency = priced[0]?.currency ?? costs.find((cost) => cost?.currency)?.currency ?? null;
  const costTotal = priced.reduce((total, cost) => total + cost.amount, 0);
  const allPriced = priced.length === results.length && results.length > 0;
  const costComplete = allPriced && costs.every((cost) => cost.complete);

  return {
    at: new Date().toISOString(),
    suiteVersion: EVAL_SUITE_VERSION,
    model,
    commit,
    ...metadata,
    ok: infra.length === 0 && passed === results.length && budgetStop === undefined,
    passed,
    total: results.length,
    elapsed: Number(elapsed.toFixed(1)),
    totals: {
      requests, summaryRequests, allModelRequests: requests + summaryRequests,
      toolCalls, promptTokens, completionTokens, tokens, estimatedTokens, unknownResponses: unknown,
      cachedPromptTokens, cacheUsageUnknown,
      cost: {
        currency: costCurrency,
        amount: allPriced ? Number(costTotal.toFixed(10)) : null,
        complete: costComplete,
        pricedTasks: priced.length,
        totalTasks: results.length,
      },
    },
    infraErrors: infra,
    ...(budgetStop === undefined ? {} : { budgetStop }),
    results,
  };
}

/**
 * 首错后不再领取任务；付费 token 达到上限后也不再启动新任务，已启动任务全部收尾。
 * 结果按原顺序返回，并给出第一个没启动的任务名（没有预算停止时为空）。
 */
async function runPool(items, limit, worker, budget) {
  const results = new Array(items.length);
  let cursor = 0;
  let failed = false;
  let failure;
  let stoppedBefore;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && cursor < items.length) {
      // 只看已完成任务累计的 token；达到上限就停止领取，正在跑的任务不打断。
      if (budget !== undefined && budget.spent >= budget.cap) {
        stoppedBefore ??= items[cursor];
        return;
      }
      const index = cursor;
      cursor += 1;
      try {
        const result = await worker(items[index]);
        results[index] = result;
        // 估算用量也计入付费预算：端点不报 usage 时，只看 report 值等于不设上限。
        if (budget !== undefined) budget.spent += result.tokens.total + (result.tokens.estimated ?? 0);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  });

  await Promise.all(runners);
  if (failed) throw failure;
  // 预算停止时后面是空位，只返回真正跑过的任务。
  return { results: results.filter((result) => result !== undefined), stoppedBefore };
}

/**
 * 把任务配置折成 `Agent` 构造参数；工具并发上限必须从这里真的交下去。
 *
 * 为什么单独成函数：`EVAL_TOOL_CONCURRENCY` 曾经只写进结果元数据，却没传给 Agent，
 * 于是标着「串行」的轮次实际仍按默认并发跑，评测数字不可信。这条接线只有一个出口，
 * 测试就能直接钉住它，而不是靠读 `new Agent({...})` 的字面量。
 */
export function agentOptionsForTask(settings) {
  return {
    maxSteps: settings.maxSteps,
    maxToolCalls: settings.maxToolCalls,
    ...(settings.maxToolConcurrency === undefined ? {} : { maxToolConcurrency: settings.maxToolConcurrency }),
    maxTotalTokens: settings.maxTotalTokens,
    ...(settings.contextWindowTokens === null ? {} : { contextWindowTokens: settings.contextWindowTokens }),
    outputTokenReserve: settings.outputTokenReserve,
    maxTranscriptChars: settings.maxTranscriptChars,
  };
}

/** 跑一个任务：复制夹具 → 真跑一遍 → 跑检查 → 清理。 */
async function runTask(name, { tasksDir, baseUrl, apiKey, model, keep, trace, pricing }) {
  const taskDir = path.join(tasksDir, name);
  const prompt = (await readFile(path.join(taskDir, "task.md"), "utf8")).trim();
  const taskConfig = await readTaskConfig(taskDir);
  const settings = {
    maxSteps: taskConfig.maxSteps ?? 30,
    maxToolCalls: taskConfig.maxToolCalls ?? 60,
    ...(toolConcurrency === undefined ? {} : { maxToolConcurrency: toolConcurrency }),
    maxTotalTokens: taskConfig.maxTotalTokens ?? 200_000,
    contextWindowTokens: taskConfig.contextWindowTokens ?? null,
    outputTokenReserve: taskConfig.outputTokenReserve ?? 8_192,
    maxTranscriptChars: taskConfig.maxTranscriptChars ?? 120_000,
    tags: taskConfig.tags ?? [],
  };
  const workdir = await mkdtemp(path.join(tmpdir(), `agent-eval-${name}-`));
  try {
    await cp(path.join(taskDir, "files"), workdir, { recursive: true });

    const llm = new Llm({ baseUrl, apiKey, model });
    const tools = new ToolRegistry(createWorkspaceTools(new Workspace({ root: workdir })));
    const diagnostics = trace
      ? await createEvalDiagnostics({ llm, tools, workdir, model, pricing })
      : undefined;
    const toolCallNames = [];
    const shellCommands = [];
    const successfulToolCallNames = [];
    const successfulShellCommands = [];
    const agent = new Agent({
      llm: diagnostics?.llm ?? llm,
      tools,
      systemPrompt: () => DEFAULT_SYSTEM_PROMPT,
      onToolCall: (call) => {
        toolCallNames.push(call.function.name);
        if (call.function.name === "shell") {
          try {
            const args = JSON.parse(call.function.arguments);
            if (typeof args.command === "string") shellCommands.push(args.command);
          } catch {
            // 参数无效本身会由 ToolRegistry 反馈；评测记录不重复解释。
          }
        }
      },
      onToolResult: (call, result, isError) => {
        diagnostics?.onToolResult(call, result, isError);
        if (isError) return;
        if (call.function.name === "shell") {
          // Shell 会把真实退出状态放在第一行。只记录已完成、退出码为零的前台测试命令，
          // 不把 onToolCall 的“准备执行”或非零退出误当作已执行成功。
          if (!/^exit 0(?:\r?\n|$)/.test(result)) return;
          try {
            const args = JSON.parse(call.function.arguments);
            if (args.background === true || typeof args.command !== "string") return;
            successfulShellCommands.push(args.command);
          } catch {
            return;
          }
        }
        successfulToolCallNames.push(call.function.name);
      },
      ...agentOptionsForTask(settings),
    });

    const started = Date.now();
    let error;
    let failure;
    try {
      await agent.run(prompt);
    } catch (failureOfTask) {
      error = failureOfTask;
      failure = classifyRunFailure(failureOfTask);
    }

    const traceRecord = diagnostics ? await diagnostics.finish() : undefined;

    if (error === undefined) {
      try {
        const check = (await import(pathToFileURL(path.join(taskDir, "check.mjs")).href)).default;
        await check(workdir, {
          compactionStats: agent.compactionStats,
          toolCallNames: [...toolCallNames],
          shellCommands: [...shellCommands],
          successfulToolCallNames: [...successfulToolCallNames],
          successfulShellCommands: [...successfulShellCommands],
        });
      } catch (failureOfCheck) {
        error = failureOfCheck;
        failure = isExpectedFailure(failureOfCheck) ? "check" : "infra";
      }
    }

    const seconds = (Date.now() - started) / 1000;
    const stats = agent.stats;
    const result = {
      name,
      ok: error === undefined,
      failure,
      requests: stats.requests,
      summaryRequests: agent.compactionStats.summaryRequests,
      toolCalls: stats.toolCalls,
      settings,
      tokens: {
        prompt: stats.usage.promptTokens,
        completion: stats.usage.completionTokens,
        total: stats.usage.totalTokens,
        // 端点没报 usage 时 Agent 按序列化体积估算的部分：预算用它，但账单不能把它当实测值。
        estimated: stats.usage.estimatedTokens,
        cachedPromptTokens: stats.usage.cachedPromptTokens,
        cacheUsageReported: stats.usage.cacheUsageReported,
        cacheUsageUnknown: stats.usage.cacheUsageUnknown,
        unknownResponses: stats.usage.unknown,
      },
      cost: estimateCost(stats.usage, pricing, model),
      compaction: agent.compactionStats,
      observerFailures: agent.observerFailureCount,
      seconds: Number(seconds.toFixed(1)),
      error: error === undefined ? undefined : describe(error),
      workdir: keep ? workdir : undefined,
      ...(traceRecord === undefined ? {} : { trace: traceRecord }),
    };

    const mark = result.ok ? "PASS" : "FAIL";
    const detail = result.ok ? "" : `  [${result.failure}] ${result.error.split("\n")[0]}`;
    console.log(
      `  ${mark}  ${name.padEnd(28)} ${String(result.requests).padStart(3)} req  ` +
        `${String(result.toolCalls).padStart(3)} tool  ${String(result.seconds).padStart(6)}s  ` +
        `${String(result.tokens.total).padStart(6)} tok${detail}`,
    );

    return result;
  } finally {
    if (!keep) await rm(workdir, { recursive: true, force: true });
  }
}

/**
 * 判断失败属于「任务没做完」还是「环境不对」。
 *
 * 这是个启发式：只认明确的网络错误码和超时。端点返回 HTTP 4xx/5xx 时不在这里猜，
 * 归到 task —— 记录里保留了原始错误文本，复盘时能看出来。
 */
function classifyRunFailure(error) {
  if (error instanceof ModelConnectionError) return "environment";
  const code = error?.cause?.code ?? error?.code;
  if (
    ["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(code)
  ) {
    return "environment";
  }
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "environment";
  return "task";
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 只认正整数的付费 token 上限；没设置或为空表示不设上限。 */
function readBudgetTokens() {
  const raw = process.env.EVAL_BUDGET_TOKENS;
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`invalid EVAL_BUDGET_TOKENS: ${JSON.stringify(raw)} (expected a positive integer)`);
  }
  return value;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const trimmed = value?.trim() ?? "";
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** 记录提交、分支和工作区状态；API Key、完整端点 URL 与本地环境变量绝不写入结果。 */
async function currentGitState() {
  const git = async (args, fallback) => {
    try {
      const { stdout } = await run("git", args, { cwd: here });
      return stdout.trim();
    } catch {
      return fallback;
    }
  };
  const [commit, branch, status] = await Promise.all([
    git(["rev-parse", "HEAD"], "unknown"),
    git(["rev-parse", "--abbrev-ref", "HEAD"], "unknown"),
    git(["status", "--porcelain"], "unknown"),
  ]);
  return { commit, branch, workingTreeClean: status === "" };
}

function endpointHost(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "unknown";
  }
}

function endpointPath(baseUrl) {
  try {
    let pathname = new URL(baseUrl).pathname;
    while (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
    return pathname;
  } catch {
    return "unknown";
  }
}

async function taskSuiteFingerprint(tasksDir, names) {
  const hash = createHash("sha256");
  async function walk(directory, relativeRoot) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, entry.name);
      const relative = path.join(relativeRoot, entry.name).split(path.sep).join("/");
      if (entry.isSymbolicLink()) throw new Error("task suite must not contain symlinks: " + relative);
      if (entry.isDirectory()) await walk(full, relative);
      else if (entry.isFile()) {
        hash.update(relative).update("\\0").update(await readFile(full)).update("\\0");
      }
    }
  }
  for (const name of [...names].sort()) await walk(path.join(tasksDir, name), name);
  return hash.digest("hex");
}

async function fingerprintFiles(root, files) {
  const hash = createHash("sha256");
  for (const relative of [...files].sort()) {
    const content = await readFile(path.join(root, relative));
    hash.update(relative.split(path.sep).join("/")).update("\\0").update(content).update("\\0");
  }
  return hash.digest("hex");
}

async function runtimeSourceFingerprint(srcDir) {
  const hash = createHash("sha256");
  async function walk(directory, relativeRoot = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = relativeRoot === "" ? entry.name : path.join(relativeRoot, entry.name);
      const normalized = relative.split(path.sep).join("/");
      if (entry.isSymbolicLink()) throw new Error("source tree must not contain symlinks: " + normalized);
      if (entry.isDirectory()) {
        await walk(path.join(directory, entry.name), relative);
      } else if (entry.isFile() && normalized !== "core/default-system-prompt.ts") {
        hash.update(normalized).update("\\0").update(await readFile(path.join(directory, entry.name))).update("\\0");
      }
    }
  }
  await walk(srcDir);
  return hash.digest("hex");
}

async function readTaskConfig(taskDir) {
  let config;
  try {
    config = JSON.parse(await readFile(path.join(taskDir, "task.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error(`invalid task config for ${path.basename(taskDir)}: ${describe(error)}`);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`invalid task config for ${path.basename(taskDir)}: expected an object`);
  }
  for (const key of ["maxSteps", "maxToolCalls", "maxTotalTokens", "contextWindowTokens", "outputTokenReserve", "maxTranscriptChars"]) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < 0)) {
      throw new Error(`invalid task config ${key}: expected a non-negative safe integer`);
    }
  }
  if (config.contextWindowTokens !== undefined && config.contextWindowTokens < 1) {
    throw new Error("invalid task config contextWindowTokens: expected an integer >= 1");
  }
  if (config.maxTranscriptChars !== undefined && config.maxTranscriptChars < 1_024) {
    throw new Error("invalid task config maxTranscriptChars: expected an integer >= 1024");
  }
  if (config.maxSteps !== undefined && config.maxSteps < 1) {
    throw new Error("invalid task config maxSteps: expected an integer >= 1");
  }
  if (config.tags !== undefined && (!Array.isArray(config.tags) || !config.tags.every((tag) => typeof tag === "string"))) {
    throw new Error("invalid task config tags: expected an array of strings");
  }
  return config;
}

async function report(record, outputFile) {
  const { passed, total, totals, elapsed, results, infraErrors, ok, budgetStop } = record;
  const unknown = totals.unknownResponses;
  const estimated = totals.estimatedTokens ?? 0;
  const busy = results.reduce((sum, result) => sum + result.seconds, 0);
  const planned = Array.isArray(record.taskNames) ? record.taskNames.length : total;

  // 并发跑时「任务耗时之和」会大于墙钟，两个都写出来，避免误读。
  // usage 有缺失时 tokens 前加 at least：那是已统计到的下限，不是实际账单。
  console.log(
    `\n${passed}/${total} 通过 · ${totals.requests} 次业务请求 + ${totals.summaryRequests} 次摘要请求 · ${totals.toolCalls} 次工具调用 · ` +
      `${unknown > 0 ? "at least " : ""}${totals.tokens} tokens` +
      `${estimated > 0 ? `（含估算 ${estimated}）` : ""}` +
      `${unknown > 0 ? `（${unknown} 个请求没有 usage）` : ""}` +
      ` · 缓存命中 ${totals.cacheUsageUnknown > 0 ? "at least " : ""}${totals.cachedPromptTokens} tokens` +
      `${totals.cacheUsageUnknown > 0 ? `（${totals.cacheUsageUnknown} 个请求缓存用量未知）` : ""}` +
      `${totals.cost.amount === null ? "" : ` · 费用小计 ${totals.cost.amount} ${totals.cost.currency}${totals.cost.complete ? "" : "（不完整）"}`}` +
      ` · 墙钟 ${elapsed.toFixed(1)}s` +
      `（任务耗时合计 ${busy.toFixed(1)}s）`,

  );

  if (passed < total) {
    const kinds = [
      ["task", "任务失败"],
      ["check", "检查未通过"],
      ["infra", "评测基础设施错误"],
      ["environment", "环境 / 网络错误"],
    ];
    for (const [kind, label] of kinds) {
      const failed = results.filter((result) => !result.ok && result.failure === kind);
      if (failed.length === 0) continue;
      console.log(`\n${label}（${failed.length}）：`);
      for (const result of failed) console.log(`  - ${result.name}: ${result.error ?? "?"}`);
    }
  }

  // 预算停止是「主动少跑」而不是任务失败：必须单独说明，不能看起来像跑完了。
  if (budgetStop !== undefined) {
    console.log(
      `\n付费 token 预算停止：EVAL_BUDGET_TOKENS ${budgetStop.cap} 已累计 ${budgetStop.spent} tokens，` +
        `从 ${budgetStop.stoppedBefore} 起不再启动新任务；这一轮只跑了 ${results.length}/${planned} 个任务，不是完整轮次。`,
    );
    process.exitCode = 1;
  }

  if (infraErrors.length > 0) {
    console.log(`\n评测基础设施错误（${infraErrors.length}）：未处理的 promise rejection，这一轮不能算通过`);
    for (const message of infraErrors) console.log(`  - ${message.split("\n")[0]}`);
  }

  try {
    const destination = outputFile
      ? path.resolve(process.cwd(), outputFile)
      : path.join(resultsDir, `${Date.now()}.json`);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, JSON.stringify(record, null, 2), "utf8");
  } catch (error) {
    console.error(`could not write results: ${describe(error)}`);
    process.exitCode = 1;
  }

  if (!ok) process.exitCode = 1;
}
