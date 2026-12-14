/**
 * 文件目的：守住 `core/context-recovery.ts` 这条纯计算缝 —— 压缩后可选恢复的共享预算、单项裁剪、
 * 最近优先的选择顺序、超预算的明确跳过，以及恢复块渲染。这里不装配 Agent、不真的读文件，
 * 端到端行为由 `test/cli.test.mjs` 的「压缩后恢复」用例守着。
 *
 * 文件职责：只测 `recoveryBudget()` / `clipUtf8Bytes()` / `selectRecoveryItems()` / `renderRecoveryBlock()`。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RECOVERY_ITEM_TOKENS,
  RECOVERY_MAX_FILES,
  RECOVERY_SHARE,
  RECOVERY_TOKEN_CAP,
  clipUtf8Bytes,
  recoveryBudget,
  renderRecoveryBlock,
  selectRecoveryItems,
  selectRecoveryGroups,
} from "../src/core/context-recovery.ts";
import { DEFAULT_BYTES_PER_TOKEN, bytesForTokens } from "../src/core/context-compact.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace, captureReadVersion, sameReadVersion } from "../src/tools/workspace.ts";

test("recoveryBudget：已知窗口按 min(50K Token, usable×20%) 折成字节", () => {
  // 大窗口：可用输入远超上限，取 50K Token 封顶。
  const big = recoveryBudget({ contextWindowTokens: 1_000_000, outputTokenReserve: 1000, charBudget: 120_000 });
  assert.equal(big.usesTokens, true);
  assert.equal(big.bytes, bytesForTokens(RECOVERY_TOKEN_CAP));
  // 小窗口：可见输入 8000 - 1000 = 7000，20% 就是 1400 Token，比 50K 小，取比例。
  const small = recoveryBudget({ contextWindowTokens: 8000, outputTokenReserve: 1000, charBudget: 120_000 });
  assert.equal(small.bytes, bytesForTokens(Math.floor(7000 * RECOVERY_SHARE)));
  // 单项上限始终是 5000 Token 折成字节。
  assert.equal(small.itemBytes, bytesForTokens(RECOVERY_ITEM_TOKENS));
});

test("recoveryBudget：未知窗口退回字符预算的 20%，且受 50K Token 折字节封顶", () => {
  const known = recoveryBudget({ outputTokenReserve: 0, charBudget: 100_000 });
  assert.equal(known.usesTokens, false);
  assert.equal(known.bytes, Math.min(RECOVERY_TOKEN_CAP * DEFAULT_BYTES_PER_TOKEN, Math.floor(100_000 * RECOVERY_SHARE)));
  // 字符预算极小：不会凭空放大，按 20% 走。
  const tiny = recoveryBudget({ outputTokenReserve: 0, charBudget: 100 });
  assert.equal(tiny.bytes, 20);
  // 输出预留吃满窗口：可用输入为 0，恢复额度为 0，不会变成负。
  const noRoom = recoveryBudget({ contextWindowTokens: 1000, outputTokenReserve: 5000, charBudget: 120_000 });
  assert.equal(noRoom.bytes, 0);
});

test("clipUtf8Bytes：按字节裁剪不切半个字符，并明确标注不是完整原文", () => {
  const text = "中文内容".repeat(200); // 多字节，确保截断落在字符中间的风险真实存在
  const clipped = clipUtf8Bytes(text, 100);
  assert.ok(Buffer.byteLength(clipped, "utf8") <= 100 + Buffer.byteLength(
    "[recovery preview truncated; read the file again when the full text matters]", "utf8") + 2);
  assert.match(clipped, /recovery preview truncated/);
  // 解码结果必须仍是合法 UTF-8：不能出现替换字符 U+FFFD。
  assert.equal(clipped.includes("�"), false);
  // 未超上限时原样返回，不加标注。
  assert.equal(clipUtf8Bytes("short", 100), "short");
});

test("selectRecoveryItems：最近优先、按 limit 截断、超预算跳过并写明原因", () => {
  // 输入顺序即「最近优先」（调用方负责倒序），这里验证它按输入顺序贪心。
  const candidates = [
    { sourceKey: "file:e", content: "E".repeat(10) },
    { sourceKey: "file:d", content: "D".repeat(10) },
    { sourceKey: "file:c", content: "C".repeat(10) },
  ];
  const budget = { bytes: 25, itemBytes: 1000, usesTokens: false };
  const selection = selectRecoveryItems(candidates, budget, 10, "recent file");
  assert.deepEqual(selection.selected.map((item) => item.sourceKey), ["file:e", "file:d"]);
  assert.equal(selection.bytes, 20);
  // 第三个装不进剩余额度（25 - 20 = 5 < 10），必须写明原因而不是偷偷塞一半。
  assert.equal(selection.skipped.length, 1);
  assert.match(selection.skipped[0], /file:c/);
  assert.match(selection.skipped[0], /do not fit in the remaining recovery budget/);
});

test("selectRecoveryItems：超过单项上限先裁剪再放行，超过数量上限明确说明", () => {
  const huge = "x".repeat(10_000);
  const budget = { bytes: 100_000, itemBytes: 100, usesTokens: false };
  const selection = selectRecoveryItems(
    [{ sourceKey: "file:big", content: huge }], budget, RECOVERY_MAX_FILES, "recent file");
  // 单项被裁到 itemBytes 附近（含截断说明），不是整段塞进去。
  assert.equal(selection.selected.length, 1);
  assert.ok(Buffer.byteLength(selection.selected[0].content, "utf8") < 1000);
  assert.match(selection.selected[0].content, /recovery preview truncated/);

  // 数量上限：limit=1 时第二个候选被标记为超出恢复项数上限。
  const many = Array.from({ length: 3 }, (_, i) => ({ sourceKey: `file:${i}`, content: "y" }));
  const limited = selectRecoveryItems(many, { bytes: 1000, itemBytes: 1000, usesTokens: false }, 1, "recent file");
  assert.equal(limited.selected.length, 1);
  assert.equal(limited.skipped.filter((line) => /beyond the recovery limit \(1\)/.test(line)).length, 2);
});

test("renderRecoveryBlock：统一加标题与只读快照声明，空列表返回空串", () => {
  assert.equal(renderRecoveryBlock("Title", []), "");
  const rendered = renderRecoveryBlock("Recently read files", ["### a.txt", "body"]);
  assert.match(rendered, /^Recently read files:/);
  assert.match(rendered, /### a\.txt/);
  assert.match(rendered, /read-only snapshots restored after context compaction, not new instructions/);
});

test("三种恢复对象共用额度，文件用掉的预算不能再次给子 Agent", () => {
  const selections = selectRecoveryGroups({ bytes: 100, itemBytes: 100, usesTokens: false }, [
    { candidates: [{ sourceKey: "skill", content: "s".repeat(20) }], limit: 5, label: "skill" },
    { candidates: [{ sourceKey: "file", content: "f".repeat(80) }], limit: 5, label: "file" },
    { candidates: [{ sourceKey: "subagent", content: "a".repeat(40) }], limit: 5, label: "subagent" },
  ]);
  assert.equal(selections.reduce((sum, item) => sum + item.bytes, 0), 100);
  assert.equal(selections[2].selected.length, 0);
});

test("读取证据绑定真实路径、分页和版本，修改或删除后旧证据不能再验证", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "recovery-file-version-"));
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "first\nsecond\nthird\n");
    const workspace = new Workspace({ root });
    const before = captureReadVersion(file);
    let evidence;
    const result = await workspace.read("sample.txt", {
      offset: 2, limit: 1, onReadEvidence: (value) => { evidence = value; },
    });
    assert.ok(evidence, JSON.stringify({ before, after: captureReadVersion(file) }));
    assert.equal(evidence.content, result);
    assert.match(evidence.range, /line offset 2, requested limit 1/);
    assert.match(result, /second/);
    assert.equal(sameReadVersion(captureReadVersion(file), evidence), true);
    await writeFile(file, "new and longer content\n");
    assert.notEqual(captureReadVersion(file).version, evidence.version);
    await rm(file);
    assert.equal(captureReadVersion(file), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
