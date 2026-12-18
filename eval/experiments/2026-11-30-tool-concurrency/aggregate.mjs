#!/usr/bin/env node
/**
 * 汇总「串行 vs 并发上限」评测：从 `eval/results/*.json` 里挑出同一套件、同一模型、
 * 同一提交、任务数一致、且记录了 `toolConcurrency` 的完整轮次，按并发上限分组。
 *
 * 只做统计，不调用模型、不花钱。输出 Markdown 表格，供 README/report 引用。
 *
 * 用法：node eval/experiments/2026-11-30-tool-concurrency/aggregate.mjs
 */
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const RESULTS_DIR = new URL("../../results/", import.meta.url);
const TASK_COUNT = 22;

function percentile(values, p) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function mean(values) {
  return values.length === 0 ? Number.NaN : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function fixed(value, digits = 1) {
  return Number.isFinite(value) ? value.toFixed(digits) : "n/a";
}

const files = (await readdir(RESULTS_DIR)).filter((name) => name.endsWith(".json"));
const runs = [];
for (const name of files) {
  const record = JSON.parse(await readFile(new URL(name, RESULTS_DIR), "utf8"));
  if ((record.taskNames ?? []).length !== TASK_COUNT) continue;
  if (typeof record.toolConcurrency !== "number") continue;
  runs.push({ file: name, record });
}

const byConcurrency = new Map();
for (const run of runs) {
  const key = run.record.toolConcurrency;
  if (!byConcurrency.has(key)) byConcurrency.set(key, []);
  byConcurrency.get(key).push(run);
}

const groups = [...byConcurrency.entries()].sort(([left], [right]) => left - right);
if (groups.length === 0) {
  console.error("没有找到完整的对照轮次（需要 22 个任务且记录 toolConcurrency）。");
  process.exitCode = 1;
} else {
  const lines = [];
  lines.push("| 并发上限 | 轮次 | 通过率 | 墙钟 P50 (s) | 单任务耗时 P50 (s) | P95 (s) | 工具调用/轮 | Token/轮 | CPU/轮 (s) | 峰值内存 (MB) |");
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [concurrency, entries] of groups) {
    const passRate = entries.map((entry) => entry.record.passed / entry.record.total);
    const walls = entries.map((entry) => entry.record.elapsed);
    const taskSeconds = entries.flatMap((entry) => entry.record.results.map((task) => task.seconds));
    const tools = entries.map((entry) => entry.record.totals.toolCalls);
    const tokens = entries.map((entry) => entry.record.totals.tokens);
    const cpu = entries.map((entry) => {
      // `summarize()` 把 metadata 摊平到结果顶层，所以这里是 record.resource，不是 record.metadata.resource。
      const resource = entry.record.resource;
      return resource === undefined ? Number.NaN : (resource.userCpuMs + resource.systemCpuMs) / 1000;
    });
    const rss = entries.map((entry) => {
      const resource = entry.record.resource;
      return resource === undefined ? Number.NaN : resource.maxRssKb / 1024;
    });
    lines.push(`| ${concurrency} | ${entries.length} | ${fixed(mean(passRate) * 100, 1)}% | ` +
      `${fixed(percentile(walls, 50))} | ${fixed(percentile(taskSeconds, 50), 2)} | ` +
      `${fixed(percentile(taskSeconds, 95), 2)} | ${fixed(mean(tools), 1)} | ${fixed(mean(tokens), 0)} | ` +
      `${fixed(mean(cpu), 1)} | ${fixed(mean(rss), 1)} |`);
  }

  // 逐任务对比：只在两条分组都存在该任务时输出差值与耗时。
  const names = (groups[0][1][0].record.results ?? []).map((task) => task.name);
  const columns = groups.map(([concurrency]) => concurrency);
  lines.push("");
  lines.push(`| 任务 | ${columns.map((value) => `P50 并发 ${value} (s)`).join(" | ")} | 通过 |`);
  lines.push(`| --- | ${columns.map(() => "---:").join(" | ")} | --- |`);
  for (const name of names) {
    const cells = groups.map(([, entries]) => {
      const seconds = entries.flatMap((entry) =>
        entry.record.results.filter((task) => task.name === name).map((task) => task.seconds));
      return fixed(percentile(seconds, 50), 2);
    });
    const pass = groups.map(([, entries]) => entries
      .flatMap((entry) => entry.record.results.filter((task) => task.name === name))
      .every((task) => task.ok) ? "✓" : "✗").join(" / ");
    lines.push(`| ${name} | ${cells.join(" | ")} | ${pass} |`);
  }

  lines.push("");
  lines.push(`轮次来源文件：${runs.map((run) => run.file).join(", ")}`);
  lines.push(`结果目录：${fileURLToPath(RESULTS_DIR)}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}
