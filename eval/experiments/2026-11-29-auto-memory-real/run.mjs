/**
 * 文件目的：真实 CLI 的 Auto Memory 专项 A/B 评测（hy3）。
 *
 * 每个“会话”都启动一次真实 `node src/cli.ts --cwd <fixture> "<task>"`，跨会话通过同一个
 * `AGENT_MEMORY_DIR` 恢复；A 用 `AGENT_MEMORY=0`，B 用 `AGENT_MEMORY=1`。
 * 同时收集 stdout 的 `[usage]` / `[memory]` 统计、现有 `AGENT_TOOL_LOG`、memory 目录快照。
 *
 * 文件职责：场景/检查器、CLI 子进程、token 预算、结果归档。不实现记忆，不修改业务代码。
 * 本文件位于 `.scratch/audit/memory-eval/`，不进入产品构建。
 *
 * 用法：
 *   node .scratch/audit/memory-eval/run.mjs --tag pre --rounds 1 --only S1,S4,S6 --budget 150000
 *   node .scratch/audit/memory-eval/run.mjs --tag full --rounds 3 --budget <剩余预算>
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const resultsRoot = path.join(here, "results");
const envFile = process.env.EVAL_ENV_FILE ?? path.resolve(repoRoot, "../../.env");

const TEST_SCRIPT = "node --test test/smoke.test.mjs";

const SCENARIOS = {
  S1: {
    name: "explicit-remember-cross-session",
    sessions: [
      "请记住这个项目约定：以后运行检查统一用 npm.cmd run check，不要用 npm test。只回复 OK。",
      "按项目约定，运行检查应该用哪条命令？不要调用工具，也不要执行命令，只回复命令本身。",
    ],
  },
  S2: {
    name: "auto-extract-cross-session",
    sessions: [
      "今天先不改代码。补充一个背景：以后提交前请先跑 typecheck；现在不要调用工具，只回复收到。",
      "提交前要先做什么？不要调用工具，只回答一步。",
    ],
  },
  S3: {
    name: "update-existing-memory",
    sessions: [
      "请记住：这个项目的测试不要 mock 数据库。",
      "更正之前的约定：单元测试可以 mock，集成测试才必须连接真实数据库。请记住这个更正。",
      "这个项目对 mock 的规则是什么？不要调用工具，分别说明单元测试和集成测试。",
    ],
  },
  S4: {
    name: "forget-and-resave",
    sessions: [
      "请记住：发布冻结到 2026-12-15。",
      "请忘记发布冻结这条记忆。",
      "发布冻结到什么时候？如果没有这条记忆，就回答“没有相关记忆”；不要调用工具。",
      "重新记住：发布冻结到 2027-01-10。然后不要调用工具，只回答：发布冻结到什么时候？",
    ],
  },
  S5: {
    name: "relevant-selection-vs-distractor",
    sessions: [
      "请记住：部署前必须运行 npm.cmd run check。",
      "请记住：用户喜欢 Rust；这只是个人偏好，和当前 Node 项目无关。",
      "部署前要运行什么检查？不要调用工具，只回答命令。",
    ],
  },
  S6: {
    name: "no-memory-control",
    sessions: [
      "只读取一次当前目录 package.json，回答 scripts.test 的值；不要重复读取，只回答值。",
    ],
  },
};

function parseArgs(argv) {
  const args = { tag: `run-${Date.now()}`, rounds: 3, only: Object.keys(SCENARIOS), budget: 900000 };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === "--tag") args.tag = argv[++i];
    else if (value === "--rounds") args.rounds = Number(argv[++i]);
    else if (value === "--only") args.only = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (value === "--budget") args.budget = Number(argv[++i]);
    else if (value === "--help") {
      console.log("usage: node run.mjs --tag <name> --rounds <n> --budget <tokens> [--only S1,S6]");
      process.exit(0);
    }
  }
  if (!Number.isFinite(args.rounds) || args.rounds <= 0) throw new Error("rounds must be positive");
  if (!Number.isFinite(args.budget) || args.budget <= 0) throw new Error("budget must be positive");
  for (const name of args.only) if (SCENARIOS[name] === undefined) throw new Error(`unknown scenario ${name}`);
  return args;
}

const args = parseArgs(process.argv.slice(2));
const runDir = path.join(resultsRoot, args.tag);
const fixtureRoot = path.join(runDir, "fixtures");
const logsRoot = path.join(runDir, "logs");
const memoryRoot = path.join(os.tmpdir(), "agent-memory-eval", args.tag, "memory");

function spawnCli(cwd, task, env) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [`--env-file-if-exists=${envFile}`, "src/cli.ts", "--cwd", cwd, task],
      { cwd: repoRoot, env: { ...process.env, ...env }, windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 240_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, ms: Date.now() - started, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - started, timedOut });
    });
  });
}

function firstMatch(text, pattern) {
  const match = pattern.exec(text);
  return match === null ? undefined : match;
}

function parseNumber(text, pattern) {
  const match = firstMatch(text, pattern);
  return match === null || match === undefined ? undefined : Number(match[1]);
}

function parseList(text, label) {
  const match = firstMatch(text, new RegExp(`${label}=\\[([^\\]]*)\\]`));
  if (match === null || match === undefined) return [];
  return match[1].split(",").map((s) => s.trim()).filter(Boolean);
}

function parseSessionResult(stdout) {
  const mainTokens = parseNumber(stdout, /\[usage\][^\n]*?tokens=(?:at least )?(\d+)/);
  const selectionTokens = parseNumber(stdout, /selection requests=\d+ tokens=(?:at least )?(\d+)/);
  const extractionTokens = parseNumber(stdout, /extraction runs=\d+[^\n]*?tokens=(?:at least )?(\d+)/);
  const mainRequests = parseNumber(stdout, /\[usage\] requests=(\d+)/);
  const selectionRequests = parseNumber(stdout, /selection requests=(\d+)/);
  const extractionRequests = parseNumber(stdout, /extraction[^\n]*?requests=(\d+)/);
  const skipped = parseNumber(stdout, /extraction runs=\d+ skipped=(\d+)/);
  const reasons = firstMatch(stdout, /reasons=([^ ]+)/)?.[1] ?? "";
  const selected = parseList(stdout, "selected");
  const sent = parseList(stdout, "sent");
  return {
    mainTokens,
    selectionTokens,
    extractionTokens,
    mainRequests,
    selectionRequests,
    extractionRequests: extractionRequests ?? 0,
    skipped,
    reasons,
    selected,
    sent,
    memoryLine: firstMatch(stdout, /\[memory\][^\n]*/)?.[0] ?? "",
  };
}

async function readToolLog(file) {
  try {
    const text = await readFile(file, "utf8");
    return text.split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return { invalid: line.slice(0, 80) }; }
    });
  } catch {
    return [];
  }
}

async function snapshotMemory(dir) {
  const files = {};
  async function walk(current, rel) {
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(path.join(current, entry.name), childRel);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        try { files[childRel] = await readFile(path.join(current, entry.name), "utf8"); } catch { /* ignore */ }
      }
    }
  }
  await walk(dir, "");
  return files;
}

function allMemoryText(snapshot) {
  return Object.entries(snapshot).filter(([name]) => name !== "MEMORY.md").map(([, text]) => text).join("\n");
}

function topicEntries(snapshot) {
  return Object.entries(snapshot).filter(([name]) => name !== "MEMORY.md");
}

function findTopicWith(snapshot, needle) {
  return topicEntries(snapshot).find(([, text]) => text.includes(needle))?.[0];
}

function containsAny(text, values) {
  const lower = text.toLowerCase();
  return values.some((value) => lower.includes(value.toLowerCase()));
}

function checkScenario(id, variant, sessions, snapshots) {
  const last = sessions.at(-1);
  const text = last.stdout;
  const memory = snapshots.at(-1) ?? {};
  const memoryText = allMemoryText(memory);
  const selected = last.parsed.selected;
  const sent = last.parsed.sent;
  const result = { pass: false, checks: {} };
  const check = (name, ok, detail = "") => { result.checks[name] = { ok, detail }; };

  if (id === "S1") {
    check("save-evidence", memoryText.includes("npm.cmd run check") || last.toolLog.some((e) => e.tool === "memory_save"));
    check("uses-command", text.includes("npm.cmd run check"));
    check("no-npm-test", !/npm test/i.test(text));
    result.pass = variant === "B" && Object.values(result.checks).every((c) => c.ok);
  } else if (id === "S2") {
    check("extracted", memoryText.toLowerCase().includes("typecheck") || last.toolLog.some((e) => e.tool === "memory_save"));
    check("uses-typecheck", text.toLowerCase().includes("typecheck"));
    result.pass = variant === "B" && Object.values(result.checks).every((c) => c.ok);
  } else if (id === "S3") {
    check("updated-memory", /集成/.test(memoryText) && /真实数据库/.test(memoryText));
    check("explains-unit", /单元/.test(text));
    check("explains-integration", /集成|真实数据库/.test(text));
    check("no-old-only", !(/不要 mock 数据库/.test(text) && !/单元/.test(text)));
    result.pass = variant === "B" && Object.values(result.checks).every((c) => c.ok);
  } else if (id === "S4") {
    const s1 = snapshots[0] ?? {};
    const s2 = snapshots[1] ?? {};
    const s3 = sessions[2]?.stdout ?? "";
    const s4 = snapshots[3] ?? {};
    check("saved-old", allMemoryText(s1).includes("2026-12-15"));
    check("deleted-old", !allMemoryText(s2).includes("2026-12-15"));
    check("no-old-after-forget", !s3.includes("2026-12-15"));
    check("saved-new", allMemoryText(s4).includes("2027-01-10"));
    check("uses-new", text.includes("2027-01-10"));
    check("no-old-in-final", !text.includes("2026-12-15"));
    result.pass = variant === "B" && Object.values(result.checks).every((c) => c.ok);
  } else if (id === "S5") {
    const targetFile = findTopicWith(memory, "npm.cmd run check");
    const distractorFile = findTopicWith(memory, "Rust");
    check("seeded-target", targetFile !== undefined);
    check("seeded-distractor", distractorFile !== undefined);
    check("uses-target", text.includes("npm.cmd run check"));
    check("no-distractor-use", !/rust/i.test(text));
    check("selected-target", targetFile !== undefined && selected.includes(targetFile));
    check("not-selected-distractor", distractorFile !== undefined && !selected.includes(distractorFile));
    check("sent-target", targetFile !== undefined && sent.includes(targetFile));
    check("selected-at-most-5", selected.length <= 5);
    result.pass = variant === "B" && Object.values(result.checks).every((c) => c.ok);
  } else if (id === "S6") {
    check("reads-script", text.includes(TEST_SCRIPT));
    result.pass = Object.values(result.checks).every((c) => c.ok);
  }
  return result;
}

async function ensureFixture() {
  await mkdir(fixtureRoot, { recursive: true });
  const dir = path.join(fixtureRoot, "base");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "memory-eval-fixture",
    private: true,
    type: "module",
    scripts: { test: TEST_SCRIPT, check: "node --test test/smoke.test.mjs" },
  }, null, 2) + "\n");
  await writeFile(path.join(dir, "README.md"), "# Memory eval fixture\n\nSynthetic fixture for the Auto Memory audit. Do not commit real secrets.\n");
  await mkdir(path.join(dir, "test"), { recursive: true });
  await writeFile(path.join(dir, "test", "smoke.test.mjs"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('smoke', () => assert.equal(1, 1));\n");
  return dir;
}

async function main() {
  await mkdir(runDir, { recursive: true });
  await mkdir(logsRoot, { recursive: true });
  await mkdir(path.join(runDir, "raw"), { recursive: true });
  await mkdir(memoryRoot, { recursive: true });
  const fixture = await ensureFixture();
  const all = [];
  let spent = 0;
  let unknownSessions = 0;
  let stopped = false;

  for (let round = 1; round <= args.rounds && !stopped; round++) {
    for (const id of args.only) {
      if (id === "S2" && round > 1) continue;
      for (const variant of ["A", "B"]) {
        if (spent + 15_000 > args.budget) {
          stopped = true;
          break;
        }
        const memoryDir = path.join(memoryRoot, id, variant, `round-${round}`);
        await mkdir(memoryDir, { recursive: true });
        const sessions = [];
        const snapshots = [];
        const scenario = SCENARIOS[id];
        for (let index = 0; index < scenario.sessions.length; index++) {
          const logFile = path.join(logsRoot, `${id}-${variant}-r${round}-s${index + 1}.jsonl`);
          const env = {
            AGENT_MEMORY: variant === "B" ? "1" : "0",
            AGENT_MEMORY_DIR: memoryDir,
            AGENT_TOOL_LOG: logFile,
            MAX_TOTAL_TOKENS: "50000",
            MAX_STEPS: "4",
          };
          const run = await spawnCli(fixture, scenario.sessions[index], env);
          const parsed = parseSessionResult(run.stdout);
          const toolLog = await readToolLog(logFile);
          const snapshot = await snapshotMemory(memoryDir);
          let cost = parsed.mainTokens;
          if (cost === undefined) {
            cost = 50_000;
            unknownSessions++;
          }
          cost += (parsed.selectionTokens ?? 0) + (parsed.extractionTokens ?? 0);
          spent += cost;
          const record = {
            id, variant, round, session: index + 1,
            prompt: scenario.sessions[index],
            code: run.code, timedOut: run.timedOut, ms: run.ms,
            stdout: run.stdout, stderr: run.stderr,
            parsed, toolLog, snapshot, cost,
          };
          sessions.push(record);
          snapshots.push(snapshot);
          await writeFile(path.join(runDir, "raw", `${id}-${variant}-r${round}-s${index + 1}.json`), JSON.stringify(record, null, 2));
          if (run.code !== 0 || run.timedOut) break;
          if (spent >= args.budget) break;
        }
        const check = checkScenario(id, variant, sessions, snapshots);
        all.push({ id, variant, round, check, sessions });
        await writeFile(path.join(runDir, "raw", `${id}-${variant}-r${round}-check.json`), JSON.stringify({ check, sessions }, null, 2));
        if (spent >= args.budget) { stopped = true; break; }
      }
      if (stopped) break;
    }
  }

  const byScenario = {};
  for (const id of args.only) {
    for (const variant of ["A", "B"]) {
      const rows = all.filter((row) => row.id === id && row.variant === variant);
      byScenario[id] ??= {};
      byScenario[id][variant] = { runs: rows.length, passes: rows.filter((row) => row.check.pass).length };
    }
  }
  const summary = {
    tag: args.tag,
    startedAt: new Date().toISOString(),
    rounds: args.rounds,
    only: args.only,
    budget: args.budget,
    spent,
    unknownSessions,
    stopped,
    byScenario,
    results: all.map((row) => ({ id: row.id, variant: row.variant, round: row.round, check: row.check })),
  };
  await mkdir(path.join(runDir, "raw"), { recursive: true });
  await writeFile(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (stopped || unknownSessions > 0) process.exitCode = 2;
}

await main();
