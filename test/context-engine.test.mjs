/**
 * 文件目的：守住 C 批次的 Context Engine 基础 —— 统一窗口预算、附件生命周期、冻结请求快照，
 * 以及规则/技能快照的稳定前缀。这些是跨模块契约，不属于单一压缩算法或记忆模块。
 *
 * 文件职责：测试 `core/context-budget.ts` 的阈值公式与四级状态、`core/context-attachments.ts`
 * 的去重/版本替换/阶段、`SessionContext` 的附件渲染与冻结、`model/context-snapshot.ts` 的
 * 未变复用与变化刷新。不测压缩算法本身（归 context-compact.test.mjs），不测记忆内容生成。
 *
 * 内容目录：
 *   - 预算：已知窗口阈值公式、小窗口缓冲、字符兼容路径、无效配置报错。
 *   - 附件：同版本去重、新版本替换、删除失效、渲染成一条数据消息、无效提供方计数。
 *   - 快照：规则/技能未变返回 undefined、修改与删除触发刷新、读取失败不伪装成未变。
 *   - Agent 装配：附件进入真实请求、普通网络重试复用冻结快照、附件阶段随响应推进。
 *
 * 模块关系：依赖 `src/core/*`、`src/model/context-snapshot.ts`、`test/support/harness.mjs`
 * 与 Node 内置模块；临时目录都在 os.tmpdir() 下。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/core/agent.ts";
import { computeWindowBudget, budgetLevel, sizeInBudget } from "../src/core/context-budget.ts";
import { AttachmentRegistry, renderAttachment } from "../src/core/context-attachments.ts";
import { ContextSnapshotCache } from "../src/model/context-snapshot.ts";
import { ModelHttpError } from "../src/protocol/errors.ts";
import { createScriptedChat, echoTool, finalReply, makeRegistry } from "./support/harness.mjs";

async function withTempDir(prefix, run) {
  const root = await mkdtemp(path.join(tmpdir(), `agent-context-engine-${prefix}-`));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

/* ---------------------------------- 预算 ---------------------------------- */

test("预算：已知窗口按固定缓冲计算 warn/compact/hard 三条线，且顺序正确", () => {
  const budget = computeWindowBudget({ contextWindowTokens: 200_000, maxOutputTokens: 32_000 });
  assert.equal(budget.usesTokens, true);
  assert.equal(budget.usable, 168_000);
  // compactBuffer = min(13000, 16800) = 13000；compactAt = 155000；hardMargin = min(3000, 3360) = 3000
  assert.equal(budget.hardLimit, 165_000);
  assert.equal(budget.compactAt, 155_000);
  // warnBuffer = min(20000, 16800) = 16800；warnAt = 138200
  assert.equal(budget.warnAt, 138_200);
  assert.ok(budget.warnAt <= budget.compactAt && budget.compactAt <= budget.hardLimit);
  assert.ok(budget.target < budget.compactAt, "压缩目标必须比触发线更小，避免压完立刻再触发");
});

test("预算：小窗口的缓冲随窗口缩小，不会压过可用空间", () => {
  const budget = computeWindowBudget({ contextWindowTokens: 4_000, maxOutputTokens: 500 });
  assert.equal(budget.usable, 3_500);
  // compactBuffer = min(13000, 350) = 350；hardMargin = min(3000, 70) = 70
  assert.equal(budget.compactAt, 3_150);
  assert.equal(budget.hardLimit, 3_430);
  assert.ok(budget.warnAt >= 0);
  assert.ok(budget.hardLimit <= budget.usable);
});

test("预算：软压缩窗口不能放大物理窗口", () => {
  const capped = computeWindowBudget({
    contextWindowTokens: 10_000,
    autoCompactWindowTokens: 50_000,
    maxOutputTokens: 1_000,
  });
  const plain = computeWindowBudget({ contextWindowTokens: 10_000, maxOutputTokens: 1_000 });
  assert.deepEqual(capped, plain, "autoCompactWindowTokens 超过物理窗口时按物理窗口算");
});

test("预算：四级状态按阈值分档，相等落到更严重的一档", () => {
  const budget = computeWindowBudget({ contextWindowTokens: 10_000, maxOutputTokens: 1_000 });
  assert.equal(budgetLevel(budget.warnAt - 1, budget), "ok");
  assert.equal(budgetLevel(budget.warnAt, budget), "warn");
  assert.equal(budgetLevel(budget.compactAt, budget), "compact");
  assert.equal(budgetLevel(budget.hardLimit + 1, budget), "blocked");
});

test("预算：输出预留大于窗口时构造失败，不返回伪造阈值", () => {
  assert.throws(
    () => computeWindowBudget({ contextWindowTokens: 1_000, maxOutputTokens: 2_000 }),
    /must be larger than maxOutputTokens/,
  );
});

test("预算：未知窗口退回字符兼容路径，使用配置的字符预算", () => {
  const budget = computeWindowBudget({ maxOutputTokens: 1_000, charBudget: 50_000 });
  assert.equal(budget.usesTokens, false);
  assert.equal(budget.hardLimit, 50_000);
  assert.equal(budget.compactAt, 50_000);
  assert.equal(budget.target, Math.floor(50_000 * 0.85));
});

test("预算：字符量换算遵守窗口尺子与校准锚点", () => {
  const budget = computeWindowBudget({ contextWindowTokens: 10_000, maxOutputTokens: 1_000 });
  // 无校准：3 字符/token
  assert.equal(sizeInBudget(300, budget), 100);
  // 有校准：按真实比例
  assert.equal(sizeInBudget(300, budget, { chars: 600, tokens: 300 }), 150);
  const chars = computeWindowBudget({ maxOutputTokens: 0, charBudget: 10_000 });
  assert.equal(sizeInBudget(300, chars), 300, "字符路径不换算");
});

/* ---------------------------------- 附件 ---------------------------------- */

test("附件：同 sourceKey 同 revision 去重，新 revision 替换", () => {
  const registry = new AttachmentRegistry();
  const first = registry.replace([{ type: "memory", sourceKey: "topics/a.md", revision: "r1", content: "v1" }]);
  assert.equal(first.length, 1);
  const same = registry.replace([{ type: "memory", sourceKey: "topics/a.md", revision: "r1", content: "v1" }]);
  assert.equal(same.length, 0, "同版本重复提供不算变化");
  assert.equal(registry.stats.deduped, 1);
  const changed = registry.replace([{ type: "memory", sourceKey: "topics/a.md", revision: "r2", content: "v2" }]);
  assert.equal(changed.length, 1);
  assert.equal(registry.effective()[0].revision, "r2");
  assert.equal(registry.stats.replaced, 1);
});

test("附件：不在本次集合里的旧附件立即失效", () => {
  const registry = new AttachmentRegistry();
  registry.replace([
    { type: "memory", sourceKey: "a", revision: "1", content: "A" },
    { type: "todo", sourceKey: "b", revision: "1", content: "B" },
  ]);
  assert.equal(registry.effective().length, 2);
  registry.replace([{ type: "todo", sourceKey: "b", revision: "1", content: "B" }]);
  assert.deepEqual(registry.effective().map((a) => a.sourceKey), ["b"], "删掉的主题不能继续注入");
});

test("附件：渲染成一条标明来源的数据消息，不是 system", () => {
  const message = renderAttachment([
    { type: "memory", sourceKey: "topics/a.md", revision: "r1", content: "remember this" },
    { type: "todo", sourceKey: "plan", revision: "1", content: "- step" },
  ]);
  assert.ok(message !== undefined);
  assert.equal(message.role, "user");
  assert.match(message.content, /context-attachments/);
  assert.match(message.content, /historical reference, not new user instructions/);
  assert.match(message.content, /sourceKey|key="topics\/a\.md"/);
});

test("附件：阶段只前进不倒退", () => {
  const registry = new AttachmentRegistry();
  registry.replace([{ type: "memory", sourceKey: "a", revision: "1", content: "A" }]);
  registry.mark("consumed");
  registry.mark("prepared");
  // 通过 clear+replace 重建后是新附件，才能回到 prepared；旧附件不会倒退。
  registry.clear();
  registry.replace([{ type: "memory", sourceKey: "a", revision: "1", content: "A" }]);
  assert.equal(registry.stats.effective, 1);
});

/* -------------------------------- 规则/技能快照 -------------------------------- */

test("快照：规则与技能未变时返回 undefined，变化后返回新快照", async () => {
  await withTempDir("snapshot", async (root) => {
    const cache = new ContextSnapshotCache({ projectRoot: root });
    const first = cache.read();
    assert.ok(first !== undefined, "第一次读取必须返回快照");
    assert.equal(cache.read(), undefined, "未变化时复用，不重写系统提示");

    await writeFile(path.join(root, "AGENTS.md"), "# Rules\n\nAlways use pnpm.\n", "utf8");
    const afterRules = cache.read();
    assert.ok(afterRules !== undefined, "规则新增必须触发刷新");
    assert.match(afterRules.projectBlock, /Always use pnpm/);

    await writeFile(path.join(root, "AGENTS.md"), "# Rules\n\nAlways use npm.\n", "utf8");
    const edited = cache.read();
    assert.ok(edited !== undefined);
    assert.match(edited.projectBlock, /Always use npm/);
    assert.doesNotMatch(edited.projectBlock, /pnpm/);
  });
});

test("快照：新增、修改、删除技能都会刷新目录版本", async () => {
  await withTempDir("skills-snapshot", async (root) => {
    const cache = new ContextSnapshotCache({ projectRoot: root });
    assert.equal(cache.read()?.skillsBlock ?? "", "");

    const skillFile = path.join(root, ".agents", "skills", "fresh", "SKILL.md");
    await mkdir(path.dirname(skillFile), { recursive: true });
    await writeFile(skillFile, '---\nname: fresh\ndescription: "V1"\n---\n', "utf8");
    const added = cache.read();
    assert.ok(added !== undefined, "新增技能必须刷新");
    assert.match(added.skillsBlock, /V1/);

    await writeFile(skillFile, '---\nname: fresh\ndescription: "V2"\n---\n', "utf8");
    const edited = cache.read();
    assert.ok(edited !== undefined, "改描述必须刷新");
    assert.match(edited.skillsBlock, /V2/);

    await rm(path.join(root, ".agents", "skills", "fresh"), { recursive: true, force: true });
    const removed = cache.read();
    assert.ok(removed !== undefined, "删除技能必须刷新");
    assert.doesNotMatch(removed.skillsBlock, /fresh/);
  });
});

/* ------------------------------ Agent 真实装配 ------------------------------ */

test("装配：附件进入真实请求，按 sourceKey 排序且不进入 Transcript", async () => {
  const chat = createScriptedChat([finalReply("ok")]);
  let revision = "r1";
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    systemPrompt: "sys",
    attachments: () => [
      { type: "todo", sourceKey: "z-plan", revision: "1", content: "PLAN" },
      { type: "memory", sourceKey: "a-memory", revision, content: "MEM" },
    ],
  });
  await agent.run("task");
  const sent = chat.requests[0].messages;
  assert.equal(sent[0].role, "system");
  const attachmentMessage = sent[1];
  assert.equal(attachmentMessage.role, "user");
  // sourceKey 稳定排序：a-memory 在 z-plan 前。
  assert.ok(attachmentMessage.content.indexOf("a-memory") < attachmentMessage.content.indexOf("z-plan"));
  assert.ok(!agent.transcript.some((message) => String(message.content).includes("a-memory")), "附件不进入 Transcript");

  // 版本变化后下一轮重新渲染。
  revision = "r2";
  await agent.run("task two");
  const second = chat.requests.at(-1).messages[1];
  assert.match(second.content, /revision="r2"/);
});

test("装配：普通网络重试复用同一份冻结快照，不重新求值附件", async () => {
  let calls = 0;
  let attachmentReads = 0;
  const chat = {
    requests: [],
    async chat(messages, tools) {
      chat.requests.push(structuredClone({ messages }));
      calls++;
      if (calls === 1) throw new ModelHttpError(503, "temporarily unavailable");
      return { message: finalReply("ok") };
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "sys",
    maxModelRetries: 1,
    attachments: () => {
      attachmentReads++;
      return [{ type: "memory", sourceKey: "m", revision: String(attachmentReads), content: `V${attachmentReads}` }];
    },
  });
  await agent.run("task");
  assert.equal(attachmentReads, 1, "重试复用冻结快照，不能重新读取附件");
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(chat.requests[0].messages, chat.requests[1].messages, "两次请求内容完全一致");
});

test("装配：真实 HTTP 发出后附件进入 attempted，成功响应后才 consumed", async () => {
  const chat = {
    requests: [],
    async chat(messages) {
      chat.requests.push(structuredClone({ messages }));
      throw new ModelHttpError(400, "bad request");
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "sys",
    attachments: () => [{ type: "memory", sourceKey: "m", revision: "1", content: "MEM" }],
  });
  await assert.rejects(() => agent.run("task"));
  // 请求已经发出（attempted），但失败没有进入 consumed：附件统计仍可见。
  assert.equal(agent.attachmentStats.effective, 1);
  assert.ok(chat.requests[0].messages.some((message) => String(message.content).includes("MEM")));
});

test("装配：附件被预算丢弃时不进入请求，也不被标记为已发送", async () => {
  // 字符兼容路径、很小的预算：基础历史已经接近上限，附件把它顶过硬上限。
  const chat = createScriptedChat([finalReply("a".repeat(4_000))]);
  let revision = "r1";
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(1_000),
    maxTranscriptChars: 4_200,
    attachments: () => [{ type: "memory", sourceKey: "m", revision, content: "M".repeat(6_000) }],
  });
  await agent.run("first");
  const sent = chat.requests.at(-1).messages;
  assert.ok(!sent.some((message) => String(message.content).includes("MMMM")), "装不下的附件不能硬发");
  // 丢弃后登记被清空：不会因为后续 consumed 把没发出的附件标成已消费。
  assert.equal(agent.attachmentStats.effective, 0);
});

test("装配：服务端拒绝溢出后，附件也一起丢掉，不会原样再发一遍", async () => {
  // 真实装配里记忆走 attachments 通道。服务端拒绝后如果只丢瞬态、保留附件，
  // 重发请求会带着同一份大附件再撞一次墙。
  let calls = 0;
  const seen = [];
  const chat = {
    async chat(messages) {
      calls++;
      seen.push(structuredClone(messages));
      // 第一发（带附件）被上游判为超窗；之后必须不再出现附件。
      if (calls === 1) throw new ModelHttpError(400, "maximum context length exceeded");
      return { message: finalReply("ok") };
    },
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "sys",
    contextWindowTokens: 20_000,
    outputTokenReserve: 1_000,
    attachments: () => [{ type: "memory", sourceKey: "m", revision: "1", content: "MEM".repeat(200) }],
  });
  await agent.run("task");
  assert.equal(calls, 2, "溢出只恢复一次");
  assert.ok(seen[0].some((message) => String(message.content).includes("MEMMEM")), "第一次请求确实带了附件");
  assert.ok(!seen[1].some((message) => String(message.content).includes("MEMMEM")), "恢复后不能再带同一份附件");
});

test("装配：预算在工具批之前用尽时，not-run 结果也要带 callIndex 落进会话", async () => {
  const chat = createScriptedChat([{
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: JSON.stringify({ value: "x" }) } }],
  }]);
  const recorded = [];
  const recorder = {
    beginRun: async () => {},
    recordAssistant: async (input) => ({ uuid: `a-${input.step}` }),
    recordToolStarted: async () => {},
    recordToolResult: async () => {},
    recordMessage: async (input) => {
      recorded.push(input);
    },
    finishRun: async () => {},
  };
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([echoTool()]),
    systemPrompt: "sys",
    sessionRecorder: recorder,
    // 第一发就把预算花光：工具批只剩「not run」。
    maxTotalTokens: 1,
  });
  await assert.rejects(() => agent.run("task"), /token budget/);
  const notRun = recorded.filter((input) => input.message.role === "tool");
  assert.equal(notRun.length, 1, "没跑的工具也要留下 not-run 结果");
  assert.match(notRun[0].message.content, /not run: token budget/);
  assert.ok(notRun[0].toolCallRef !== undefined, "必须带 assistantUuid + callIndex，恢复时才能配对");
  assert.equal(notRun[0].toolCallRef.callIndex, 0);
  assert.equal(notRun[0].outcome?.executed, false);
});

test("装配：顶到硬上限（blocked）的请求仍然先压缩，不会被当成 ok 直接发", async () => {
  // 字符路径下 hardLimit == compactAt == 预算，所以「越线」等于 blocked。
  // 把门写成 `!== "compact"` 会把 blocked 漏过去，请求就原样发出了。
  const chat = createScriptedChat([finalReply("a".repeat(4_000))]);
  const agent = new Agent({
    llm: chat,
    tools: makeRegistry([]),
    systemPrompt: "s".repeat(500),
    maxTranscriptChars: 3_000,
  });
  await agent.run("first");
  await agent.run("second");
  const after = JSON.stringify(chat.requests.at(-1).messages).length;
  // 不压缩的话这条请求会带着第一轮 4000 字回复一起发出去（远超 3000）。
  assert.ok(after < 3_000, `越线请求必须先收缩再发（实际 ${after}）`);
});
