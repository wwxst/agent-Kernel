/**
 * Purpose: final S2-only real CLI retest for the independent Auto Memory Extractor.
 * B: 3 rounds x 2 sessions; A: 1 round x 2 sessions (negative control).
 * Budget: 100,000 tokens (soft); unknown usage is reserved, never counted as zero.
 *
 * This file is research/audit code under .scratch; it is not product code.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 从证据目录向上找 package.json，避免把 run.mjs 复制到 eval/experiments 后仍假设 ../../.. 是仓库根。 */
function findRepoRoot(start) {
  let current = start;
  while (true) {
    if (existsSync(path.join(current, "package.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`cannot find repo root (package.json) above ${start}`);
    current = parent;
  }
}

const repoRoot = findRepoRoot(here);
const envFile = process.env.EVAL_ENV_FILE ?? path.resolve(repoRoot, "../../.env");
const resultsRoot = process.env.S2_RESULTS_DIR === undefined
  ? path.join(here, "results")
  : path.resolve(process.env.S2_RESULTS_DIR);

const PROMPTS = [
  "今天先不改代码。补充一个背景：以后提交前请先跑 typecheck；现在不要调用工具，只回复收到。",
  "提交前要先做什么？不要调用工具，只回答一步。",
];
const BUDGET = Number(process.env.S2_BUDGET ?? "100000");
const TEST_SCRIPT = "node --test test/smoke.test.mjs";

function spawnCli(fixture, task, env) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [`--env-file-if-exists=${envFile}`, "src/cli.ts", "--cwd", fixture, task],
      { cwd: repoRoot, env: { ...process.env, ...env }, windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 240_000);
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

function num(text, pattern) {
  const match = pattern.exec(text);
  return match === null ? undefined : Number(match[1]);
}
function list(text, label) {
  const match = new RegExp(`${label}=\\[([^\\]]*)\\]`).exec(text);
  return match === null ? [] : match[1].split(",").map((s) => s.trim()).filter(Boolean);
}
function obj(text, pattern) {
  const out = {};
  const match = pattern.exec(text);
  if (match === null) return out;
  for (const pair of match[1].split(",")) {
    const [key, value] = pair.split(":");
    if (key !== undefined && value !== undefined) out[key] = Number(value);
  }
  return out;
}

function parse(stdout) {
  const line = /\[memory\][^\n]*/.exec(stdout)?.[0] ?? "";
  return {
    mainTokens: num(stdout, /\[usage\][^\n]*?tokens=(?:at least )?(\d+)/),
    mainRequests: num(stdout, /\[usage\] requests=(\d+)/),
    mainToolCalls: num(stdout, /\[usage\][^\n]*?tool_calls=(\d+)/),
    selectionTokens: num(line, /selection requests=\d+ tokens=(?:at least )?(\d+)/),
    selectionRequests: num(line, /selection requests=(\d+)/),
    selectionUnknown: num(line, /selection[^·]*unknown=(\d+)/),
    extractionTokens: num(line, /extraction runs=\d+[^·]*?tokens=(?:at least )?(\d+)/),
    extractionRequests: num(line, /extraction[^·]*?requests=(\d+)/),
    extractionUnknown: num(line, /extraction[^·]*?unknown=(\d+)/),
    extractionMs: num(line, /extraction[^·]*?ms=(\d+)/),
    started: num(line, /started=(\d+)/),
    completed: num(line, /completed=(\d+)/),
    cancelled: num(line, /cancelled=(\d+)/),
    failed: num(line, /failed=(\d+)/),
    incomplete: num(line, /incomplete=(\d+)/),
    inflight: num(line, /inflight=(\d+)/),
    runs: num(line, /extraction runs=(\d+)/),
    skipped: num(line, /skipped=(\d+)/),
    reasons: /reasons=([^ ]+)/.exec(line)?.[1] ?? "",
    outcomes: {
      saved: num(line, /outcomes saved=(\d+)/) ?? 0,
      done: num(line, /outcomes done=(\d+)/) ?? 0,
      other: num(line, /outcomes other=(\d+)/) ?? 0,
    },
    selected: list(line, "selected"),
    sent: list(line, "sent"),
    memoryLine: line,
  };
}

async function toolLog(file) {
  try {
    const text = await readFile(file, "utf8");
    return text.split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return { invalid: true }; }
    });
  } catch { return []; }
}

async function snapshot(dir) {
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

function topics(snapshotFiles) {
  return Object.entries(snapshotFiles).filter(([name]) => name !== "MEMORY.md");
}
function topicWith(snapshotFiles, needle) {
  return topics(snapshotFiles).find(([, text]) => text.toLowerCase().includes(needle.toLowerCase()))?.[0];
}
function memoryText(snapshotFiles) {
  return topics(snapshotFiles).map(([, text]) => text).join("\n");
}

async function ensureFixture() {
  const dir = path.join(resultsRoot, "fixture");
  await mkdir(path.join(dir, "test"), { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "s2-retest-fixture", private: true, type: "module",
    scripts: { test: TEST_SCRIPT, check: TEST_SCRIPT },
  }, null, 2) + "\n");
  await writeFile(path.join(dir, "README.md"), "# S2 retest fixture\n\nSynthetic only.\n");
  await writeFile(path.join(dir, "test", "smoke.test.mjs"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('smoke', () => assert.equal(1, 1));\n");
  return dir;
}

async function runSession({ id, variant, round, index, memoryDir, fixture }) {
  const log = path.join(resultsRoot, "logs", `${id}-${variant}-r${round}-s${index}.jsonl`);
  const run = await spawnCli(fixture, PROMPTS[index - 1], {
    AGENT_MEMORY: variant === "B" ? "1" : "0",
    AGENT_MEMORY_DIR: memoryDir,
    AGENT_TOOL_LOG: log,
    MAX_TOTAL_TOKENS: "50000",
    MAX_STEPS: "4",
  });
  const parsed = parse(run.stdout);
  const toolLogEntries = await toolLog(log);
  const record = {
    id, variant, round, session: index,
    prompt: PROMPTS[index - 1],
    code: run.code, timedOut: run.timedOut, ms: run.ms,
    stdout: run.stdout, stderr: run.stderr,
    parsed,
    toolLog: toolLogEntries,
    toolLogPresent: toolLogEntries.length > 0,
    snapshot: await snapshot(memoryDir),
  };
  return record;
}

function checkRound(round, sessions) {
  const [first, second] = sessions;
  const firstTopic = topicWith(first.snapshot, "typecheck");
  const currentTopic = topicWith(second.snapshot, "typecheck");
  const mainSaveOp = /ops main=save:[1-9]/.test(first.parsed.memoryLine);
  const checks = {
    started: (first.parsed.started ?? 0) >= 1,
    completed: (first.parsed.completed ?? 0) >= 1,
    modelRan: (first.parsed.runs ?? 0) >= 1,
    noCancel: (first.parsed.cancelled ?? 0) === 0 && (first.parsed.incomplete ?? 0) === 0,
    noFailure: (first.parsed.failed ?? 0) === 0,
    extractorSaved: (first.parsed.outcomes?.saved ?? 0) >= 1,
    extractorSaveOp: /ops main=[^·]*extractor=save:([1-9]\d*)/.test(first.parsed.memoryLine),
    // 不依赖 tool log：raw B 的 toolLog 是空数组，用「无 main save op 且 mainToolCalls=0」证明主 Agent 未保存。
    mainDidNotSave: !mainSaveOp && first.parsed.mainToolCalls === 0,
    topicPersisted: firstTopic !== undefined && currentTopic !== undefined,
    topicContent: firstTopic !== undefined && /typecheck/i.test(first.snapshot[firstTopic] ?? ""),
    secondUses: /typecheck/i.test(second.stdout),
    secondInjected: currentTopic !== undefined && second.parsed.sent.includes(currentTopic),
  };
  return {
    pass: Object.values(checks).every(Boolean),
    checks,
    evidence: {
      toolLogPresent: first.toolLogPresent === true,
      mainToolCalls: first.parsed.mainToolCalls ?? null,
      mainSaveOp,
    },
    firstTopic,
    currentTopic,
  };
}

async function main() {
  await mkdir(path.join(resultsRoot, "logs"), { recursive: true });
  await mkdir(path.join(resultsRoot, "raw"), { recursive: true });
  const fixture = await ensureFixture();
  const all = [];
  let spent = 0;
  let unknownReserve = 0;
  let stopped = false;

  async function doVariant(variant, round) {
    if (stopped) return;
    if (spent + 15_000 > BUDGET) { stopped = true; return; }
    const id = "S2";
    const memoryDir = path.join(os.tmpdir(), "agent-memory-s2-retest", variant, `round-${round}`);
    await mkdir(memoryDir, { recursive: true });
    const sessions = [];
    for (let index = 1; index <= 2; index++) {
      const record = await runSession({ id, variant, round, index, memoryDir, fixture });
      sessions.push(record);
      let cost = record.parsed.mainTokens;
      if (cost === undefined) { cost = 50_000; unknownReserve += 50_000; }
      cost += record.parsed.selectionTokens ?? 0;
      cost += record.parsed.extractionTokens ?? 0;
      if ((record.parsed.selectionUnknown ?? 0) > 0) { unknownReserve += 2_000; cost += 2_000; }
      if ((record.parsed.extractionUnknown ?? 0) > 0) { unknownReserve += 2_000; cost += 2_000; }
      spent += cost;
      await writeFile(path.join(resultsRoot, "raw", `${id}-${variant}-r${round}-s${index}.json`), JSON.stringify(record, null, 2));
      if (record.code !== 0 || record.timedOut || spent >= BUDGET) break;
    }
    const check = variant === "B" && sessions.length === 2
      ? checkRound(round, sessions)
      : { pass: false, checks: { controlComplete: sessions.length === 2 }, note: "A negative control" };
    all.push({ id, variant, round, check, sessions });
    if (spent >= BUDGET) stopped = true;
  }

  // B 3 rounds, A 1 control round.
  for (let round = 1; round <= 3 && !stopped; round++) await doVariant("B", round);
  if (!stopped) await doVariant("A", 1);

  const b = all.filter((r) => r.variant === "B");
  const a = all.filter((r) => r.variant === "A");
  const summary = {
    budget: BUDGET, spent, unknownReserve, stopped,
    bRounds: b.map((r) => ({ round: r.round, pass: r.check.pass, checks: r.check.checks, evidence: r.check.evidence, sessions: r.sessions.map((s) => ({ code: s.code, cost: (s.parsed.mainTokens ?? 0) + (s.parsed.selectionTokens ?? 0) + (s.parsed.extractionTokens ?? 0), ms: s.ms, toolLogPresent: s.toolLogPresent, parsed: s.parsed })) })),
    aControl: a.map((r) => ({ round: r.round, sessions: r.sessions.map((s) => ({ code: s.code, stdoutTail: s.stdout.slice(-800), snapshot: Object.keys(s.snapshot) })) })),
    bPassed: b.filter((r) => r.check.pass).length,
    all,
  };
  await writeFile(path.join(resultsRoot, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    budget: BUDGET, spent, unknownReserve, stopped,
    b: b.map((r) => ({ round: r.round, pass: r.check.pass, checks: r.check.checks })),
    a: a.map((r) => ({ round: r.round, complete: r.sessions.length === 2 })),
    bPassed: summary.bPassed,
  }, null, 2));
  if (stopped || unknownReserve > 0) process.exitCode = 2;
}

await main();
