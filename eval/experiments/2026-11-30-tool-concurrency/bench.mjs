#!/usr/bin/env node
/**
 * 直接量「工具执行器」本身的开销与收益：不调用模型，只跑真实文件读取批次。
 *
 * 为什么还要这个：真实评测里模型延迟占了大头，工具并发的差别被噪声盖住。
 * 这个基准把模型拿掉，只留「一批只读调用」这件事，才能看清并发上限对
 * 真实 I/O 批次的影响。它量的是执行器，不是模型能力。
 *
 * 用法：node eval/experiments/2026-11-30-tool-concurrency/bench.mjs
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { ToolExecutor } from "../../../src/core/tool-executor.ts";
import { ToolRegistry } from "../../../src/core/tool-registry.ts";
import { Workspace, createWorkspaceTools } from "../../../src/tools/workspace.ts";

const FILE_COUNT = 120;
const FILE_BYTES = 24_000;
const CALLS_PER_BATCH = 48;
const ITERATIONS = 7;
const LIMITS = [1, 2, 4, 8];

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const root = await mkdtemp(path.join(tmpdir(), "tool-concurrency-bench-"));
try {
  const names = [];
  for (let index = 0; index < FILE_COUNT; index++) {
    const name = `file-${String(index).padStart(3, "0")}.txt`;
    names.push(name);
    // 每份内容不同：避免「同一个 inode 被缓存成完全相同的读取路径」的假象。
    const line = `line ${index} `;
    await writeFile(path.join(root, name), line.repeat(Math.ceil(FILE_BYTES / line.length)), "utf8");
  }

  const workspace = new Workspace({ root });
  const registry = new ToolRegistry(createWorkspaceTools(workspace));
  const calls = names.slice(0, CALLS_PER_BATCH).map((name, index) => ({
    id: `call-${index}`,
    type: "function",
    function: { name: "read", arguments: JSON.stringify({ path: name }) },
  }));

  const results = [];
  for (const limit of LIMITS) {
    const samples = [];
    let bytes = 0;
    for (let iteration = 0; iteration < ITERATIONS; iteration++) {
      // 交替顺序：先跑大并发再跑 1 时，页缓存已经热了；反过来也一样。
      const ordered = [...calls];
      const executor = new ToolExecutor(registry, { maxConcurrency: limit });
      const started = performance.now();
      const outcome = await executor.executeBatch(ordered, { beforeCall: () => {}, onResult: () => {} });
      samples.push(performance.now() - started);
      if (outcome.status !== "complete") throw new Error(`batch did not complete: ${outcome.status}`);
      bytes = outcome.results.reduce((sum, result) => sum + result.content.length, 0);
    }
    results.push({ limit, medianMs: median(samples), samples, bytes });
  }

  const baseline = results.find((entry) => entry.limit === 1);
  console.log(`读取批次：${CALLS_PER_BATCH} 个 read，每个约 ${FILE_BYTES} 字节；每档 ${ITERATIONS} 次，取中位数。`);
  console.log("");
  console.log("| 并发上限 | 中位耗时 (ms) | 相对串行 | 每次采样 (ms) |");
  console.log("| ---: | ---: | ---: | --- |");
  for (const entry of results) {
    const ratio = baseline === undefined ? Number.NaN : (baseline.medianMs / entry.medianMs);
    console.log(`| ${entry.limit} | ${entry.medianMs.toFixed(1)} | ${ratio.toFixed(2)}x | ` +
      `${entry.samples.map((value) => value.toFixed(2)).join(", ")} |`);
  }
  console.log("");
  console.log(`每批读出的字符数（校验没有少读）：${results[0]?.bytes ?? 0}`);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
