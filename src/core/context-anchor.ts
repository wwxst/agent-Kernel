/**
 * 文件目的：把「这一次请求大概有多少 token」从「整段历史 × 最近一次密度」换成
 * 「上一次真实用量 + 之后新增内容」的锚点算法。前者在内容分布变化（工具结果突然变大、
 * 中文变英文）时会持续偏移；后者只用真实用量做绝对基准，新增部分才靠密度估算。
 *
 * 文件职责：保存上一次成功业务请求的前缀指纹与真实 `prompt_tokens`，判断当前请求
 * 是否「同一前缀 + 只追加」，能就给出「锚点用量 + 新增估算」，不能就交回整段估算。
 * 不负责发请求、不负责压缩、不负责记账。
 *
 * 内容目录：
 *   - `RequestAnchor`：一次成功请求的前缀指纹、消息数、实测字节与真实 token。
 *   - `AnchorInput`：当前请求的前缀指纹、字节量与消息数。
 *   - `prefixFingerprint()`：把「模型、系统提示、工具定义、已有消息」折成一个稳定身份。
 *   - `ContextAnchor`：保存锚点、判断可否沿用、给出本次估算。
 *
 * 模块关系：依赖 `context-compact.ts` 的 `estimatePromptTokens()` / `utf8Bytes()`；
 * 被 `core/session-context.ts` 使用。纯计算，不读文件、不发请求。
 */
import { createHash } from "node:crypto";
import { estimatePromptTokens, utf8Bytes } from "./context-compact.ts";
import type { TokenCalibration } from "./context-compact.ts";
import type { Message, ToolDefinition } from "../protocol/types.ts";

/**
 * 一次成功业务请求的锚点。
 *
 * `prefix` 是**已有内容**的身份：模型、系统提示、工具定义、以及请求当时的那批消息。
 * 只有它完全相同、且当前请求只是在它后面追加时，绝对 token 才可沿用 ——
 * 前缀一变（规则改了、工具表变了、历史被压缩重写），旧锚点描述的就是另一份内容。
 */
export interface RequestAnchor {
  /**
   * 持久历史的前缀指纹：系统提示、工具定义与当时的 Transcript。
   *
   * **不含**请求级动态附件 —— 它们只活在这一次请求里，下一轮的 Transcript 没有它们。
   * 把它们算进前缀，正常多轮对话每轮都会失效。
   */
  prefix: string;
  /** 锚点当时 Transcript 的消息条数；只有追加到它之后的算「新增历史」。 */
  historyMessages: number;
  /** 锚点当时 Transcript 的字节量（不含请求级附件）。 */
  historyBytes: number;
  /** 那次请求里请求级附件占的字节；不参与前缀判定，但真实占用窗口。 */
  requestBytes: number;
  /** 上游真实报的 `prompt_tokens`（含请求级附件）。 */
  tokens: number;
}

/**
 * 当前请求的完整描述；锚点自己决定拿哪一段做前缀比较。
 *
 * 调用方只需要给出「这次要发的完整内容」，不用知道锚点的消息数 ——
 * 那属于锚点的内部记账。
 */
export interface CurrentRequest {
  model: string;
  /** 系统提示正文（已拼好的那一条）。 */
  systemContent: string;
  tools: readonly ToolDefinition[];
  /** 持久 Transcript（会话历史），不含请求级动态附件。 */
  history: readonly Message[];
  /** 持久 Transcript 的字节量（与 `requestBytes()` 同一口径，不含附件）。 */
  historyBytes: number;
  /**
   * 这次请求额外带的请求级内容（动态附件 / 瞬态）的字节量。
   *
   * 它不参与前缀身份判定 —— 下一轮它就不存在了；但它的 Token 真实占用窗口，
   * 所以估算里必须照常加上，不能为了命中锚点而假装没发。
   */
  requestBytes: number;
}

/**
 * 前缀指纹：模型 + 系统提示 + 工具定义 + 前 `count` 条消息。
 *
 * 为什么把工具定义也折进去：工具表变化（新增、删除、改描述）会改变整段前缀的
 * 序列化内容，上游看到的就是另一份请求，绝对 token 不能沿用。
 *
 * `count` 让调用方只对「锚点当时存在的那些消息」求指纹：后续请求追加了新消息，
 * 前 `count` 条必须逐字节相同，指纹才相等。
 */
export function prefixFingerprint(
  model: string,
  systemContent: string,
  tools: readonly ToolDefinition[],
  messages: readonly Message[],
  count: number,
): string {
  const hash = createHash("sha256");
  hash.update(model);
  hash.update("\u0000");
  hash.update(systemContent);
  hash.update("\u0000");
  // 工具顺序也参与：顺序变了就是另一份前缀，不能假装相同。
  hash.update(JSON.stringify(tools));
  hash.update("\u0000");
  hash.update(JSON.stringify(messages.slice(0, count)));
  return hash.digest("hex");
}

/**
 * 锚点账本：保存上一次成功请求，按需给出「锚点 + 新增」的估算。
 *
 * 只保存一个锚点，不做历史缓存：同一 Step 的重试复用同一份请求快照，
 * 上一个 Step 的锚点就足够描述「这次比上次多了什么」。多留几份只会让
 * 「哪一份才对应这份前缀」变难判断。
 */
export class ContextAnchor {
  private current?: RequestAnchor;
  /** 命中次数：估算真的沿用了真实用量锚点。 */
  private hits = 0;
  /** 未命中次数：锚点不存在或不适用，调用方退回整段估算。 */
  private misses = 0;
  /**
   * 记录一次成功业务请求。
   *
   * 只在拿到真实 `prompt_tokens` 时调用：没有真实用量就没有绝对基准，
   * 估出来的数字不能当锚点用，否则误差会被下一轮继续放大。
   */
  record(anchor: RequestAnchor): void {
    if (anchor.historyBytes <= 0 || anchor.tokens <= 0) return;
    this.current = anchor;
  }

  /**
   * 用一次**成功**请求建立新锚点。
   *
   * `tokens` 必须是上游真实报的 `prompt_tokens`；缺失时调用方不该调这里 ——
   * 没有绝对基准的锚点只会把估算误差固化下来。
   */
  recordRequest(current: CurrentRequest, tokens: number): void {
    this.record({
      // 前缀只覆盖持久 Transcript：请求级附件下一轮就不在了，算进去会让锚点每轮失效。
      prefix: prefixFingerprint(
        current.model,
        current.systemContent,
        current.tools,
        current.history,
        current.history.length,
      ),
      historyMessages: current.history.length,
      historyBytes: current.historyBytes,
      requestBytes: current.requestBytes,
      tokens,
    });
  }

  /** 丢弃锚点：模型切换、压缩提交、恢复历史被替换时调用。 */
  reset(): void {
    this.current = undefined;
  }

  /** 当前锚点（诊断用）。 */
  get snapshot(): RequestAnchor | undefined {
    return this.current;
  }

  /**
   * 估算本次请求的 prompt token。
   *
   * 能沿用锚点：`锚点真实 token + 新增字节的估算`。新增部分只有一条或几条新消息，
   * 密度误差不会随历史长度累积。
   * 不能沿用（前缀变了、消息变少了）：返回 undefined，调用方用整段估算兜底。
   */
  estimate(current: CurrentRequest, calibration?: TokenCalibration): number | undefined {
    const result = this.tryEstimate(current, calibration);
    if (result === undefined) this.misses++;
    else this.hits++;
    return result;
  }

  /** 诊断：命中/未命中计数，用来验证「锚点确实被沿用」而不是每轮退回整段估算。 */
  get stats(): { hits: number; misses: number } {
    return { hits: this.hits, misses: this.misses };
  }

  private tryEstimate(current: CurrentRequest, calibration?: TokenCalibration): number | undefined {
    const anchor = this.current;
    if (anchor === undefined) return undefined;
    // 历史只能增加不能减少：变少意味着有内容被删或替换，锚点里的那部分 token 不该再算。
    if (current.history.length < anchor.historyMessages) return undefined;
    if (current.historyBytes < anchor.historyBytes) return undefined;
    // 只比较锚点当时存在的那段历史：后续追加的新消息不参与身份判定。
    // 每次重新求指纹，不做缓存：缓存键只能覆盖「条数与总字节」，而前缀里某条消息
    // 被原地改写时这两个量都可能不变 —— 那会让估算误以为前缀没变、沿用错的绝对用量。
    const prefix = prefixFingerprint(
      current.model,
      current.systemContent,
      current.tools,
      current.history,
      anchor.historyMessages,
    );
    if (prefix !== anchor.prefix) return undefined;
    // 新增历史 + 本次请求级内容。后者不参与前缀判定，但它的 Token 真实占用窗口，
    // 所以必须算进去 —— 不能为了保持锚点而忽略实际发送的附件。
    const addedBytes = (current.historyBytes - anchor.historyBytes) + current.requestBytes;
    return anchor.tokens + (addedBytes <= 0 ? 0 : estimatePromptTokens(addedBytes, calibration));
  }
}
