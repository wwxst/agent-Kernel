import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const evalRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "results");
const full = JSON.parse(fs.readFileSync(path.join(evalRoot, "full", "summary.json"), "utf8"));
const pre = JSON.parse(fs.readFileSync(path.join(evalRoot, "pre", "summary.json"), "utf8"));

const sessionCounts = { S1: 2, S2: 2, S3: 3, S4: 4, S5: 3, S6: 1 };

function readRaw(tag, id, variant, round, session) {
  const file = path.join(evalRoot, tag, "raw", `${id}-${variant}-r${round}-s${session}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

const rows = [];
for (const r of full.results) {
  const expected = sessionCounts[r.id];
  const sessions = [];
  for (let s = 1; s <= expected; s++) {
    const raw = readRaw("full", r.id, r.variant, r.round, s);
    if (raw === undefined) break;
    sessions.push({
      session: s,
      code: raw.code,
      cost: raw.cost,
      mainTokens: raw.parsed.mainTokens,
      selectionTokens: raw.parsed.selectionTokens ?? 0,
      extractionTokens: raw.parsed.extractionTokens ?? 0,
      mainRequests: raw.parsed.mainRequests,
      selected: raw.parsed.selected,
      sent: raw.parsed.sent,
      skippedReasons: raw.parsed.reasons,
      memoryFiles: Object.keys(raw.snapshot ?? {}),
      memoryOps: (raw.toolLog ?? []).filter((e) => String(e.tool).startsWith("memory_")).map((e) => ({ tool: e.tool, role: e.role, ok: e.ok, args: e.args })),
      timedOut: raw.timedOut,
      toolCalls: (raw.toolLog ?? []).map((e) => ({ tool: e.tool, role: e.role, skill: e.skill })),
    });
  }
  rows.push({ ...r, expected, complete: sessions.length === expected && sessions.every((s) => s.code === 0 && !s.timedOut), sessions });
}

const totals = {
  full: full.spent,
  pre: pre.spent,
  smoke2: 9539,
  smoke3: 19107,
  smoke4: 30510,
  abortedSmokeUnknown: "one S6 session aborted before raw write; tokens unknown, not counted as zero",
};
const measured = totals.full + totals.pre + totals.smoke2 + totals.smoke3 + totals.smoke4;

const out = {
  measuredTokens: measured,
  fullSpent: full.spent,
  fullStopped: full.stopped,
  preSpent: pre.spent,
  totals,
  scenarios: {},
  incomplete: rows.filter((r) => !r.complete).map((r) => ({ id: r.id, variant: r.variant, round: r.round, got: r.sessions.length, expected: r.expected })),
  toolUsage: {},
  memoryUsage: {},
  rows,
};

for (const id of ["S1", "S2", "S3", "S4", "S5", "S6"]) {
  out.scenarios[id] = {};
  for (const variant of ["A", "B"]) {
    const rs = rows.filter((r) => r.id === id && r.variant === variant && r.complete);
    out.scenarios[id][variant] = {
      runs: rs.length,
      passes: rs.filter((r) => r.check.pass).length,
      cost: rs.reduce((sum, r) => sum + r.sessions.reduce((s, x) => s + x.cost, 0), 0),
      details: rs.map((r) => ({
        round: r.round,
        pass: r.check.pass,
        failedChecks: Object.fromEntries(Object.entries(r.check.checks).filter(([, v]) => !v.ok).map(([k, v]) => [k, v.detail])),
        sessions: r.sessions.map((s) => ({
          session: s.session,
          cost: s.cost,
          mainRequests: s.mainRequests,
          selected: s.selected,
          sent: s.sent,
          reasons: s.skippedReasons,
          memoryFiles: s.memoryFiles,
          memoryOps: s.memoryOps,
        })),
      })),
    };
  }
}

// 工具/技能使用统计：只统计完整会话，避免半截轮次污染。
for (const r of rows.filter((x) => x.complete)) {
  for (const s of r.sessions) {
    for (const call of s.toolCalls) {
      const key = `${call.tool}|${call.role ?? "unknown"}|${call.skill ?? ""}`;
      out.toolUsage[key] = (out.toolUsage[key] ?? 0) + 1;
    }
    for (const op of s.memoryOps) {
      const key = `${op.tool}|${op.role ?? "unknown"}|${op.ok ? "ok" : "fail"}`;
      out.memoryUsage[key] = (out.memoryUsage[key] ?? 0) + 1;
    }
  }
}

fs.writeFileSync(path.join(evalRoot, "analysis.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify({
  measuredTokens: out.measuredTokens,
  fullSpent: out.fullSpent,
  preSpent: out.preSpent,
  stopped: out.fullStopped,
  incomplete: out.incomplete,
  scenarios: Object.fromEntries(Object.entries(out.scenarios).map(([id, v]) => [id, {
    A: `${v.A.passes}/${v.A.runs}`,
    B: `${v.B.passes}/${v.B.runs}`,
    Bfailures: v.B.details.filter((d) => !d.pass).map((d) => ({ round: d.round, checks: d.failedChecks })),
  }])),
  toolUsage: out.toolUsage,
  memoryUsage: out.memoryUsage,
}, null, 2));
