/**
 * 文件目的：把「这一次请求能装多少」算成一组可比较的阈值，供 Context Engine 决定
 * 直接发、提醒、压缩还是拒绝。没有它，预算散落在若干比例常量里，小窗口下阈值会互相重叠。
 *
 * 文件职责：定义模型事实（物理窗口、软压缩窗口、输出上限、字节/Token 初值）与窗口预算
 * （warn / compact / hard 三条线、四级状态）。只做纯计算，不读配置、不发请求、不改状态。
 * 不负责具体压缩算法（归 `context-compact.ts` 与 SessionContext）、不负责 Run 累计预算（归 Agent）。
 *
 * 内容目录：
 *   - `ModelFacts`：一次会话的模型事实；窗口未知时 `contextWindowTokens` 为 undefined。
 *   - `WindowBudget`：`usesTokens` 与三条阈值；字符兼容路径也在同一形状里。
 *   - `computeWindowBudget()`：按固定缓冲计算阈值；小窗口缓冲随窗口缩小。
 *   - `budgetLevel()`：把估算体积映射成 ok / warn / compact / blocked。
 *
 * 模块关系：只依赖 `context-compact.ts` 的 `TokenCalibration` / `estimatePromptTokens()`；
 * 被 `core/session-context.ts` 使用。
 */
import { estimatePromptTokens } from "./context-compact.ts";
import type { TokenCalibration } from "./context-compact.ts";

/** 一次会话的模型事实。 */
export interface ModelFacts {
  /** 物理上下文窗口（token）；undefined 表示未知，走字符兼容路径。 */
  contextWindowTokens?: number;
  /** 软压缩窗口：压缩目标的上限，不能超过物理窗口。 */
  autoCompactWindowTokens?: number;
  /** 本次实际发给 provider 的输出上限。 */
  maxOutputTokens: number;
  /** 没有窗口时的字符预算（兼容路径）。 */
  charBudget?: number;
  /**
   * 初值估算密度（UTF-8 字节/Token）。未知模型先用 3；真实用量会校准，
   * 这里只影响「第一次请求之前」的估算。已知边界：不是分词器。
   */
  bytesPerToken?: number;
}

/** 窗口预算：字符路径下 `usesTokens` 为 false，三条阈值就是字符数。 */
export interface WindowBudget {
  usesTokens: boolean;
  /** 可用输入预算：物理窗口 − 输出预留（字符路径下等于字符预算）。 */
  usable: number;
  /** 软窗口扣掉输出预留后的输入预算；字符路径下等于 usable。 */
  softUsable: number;
  /** 达到即提醒（不强制压缩）。 */
  warnAt: number;
  /** 达到即触发压缩。 */
  compactAt: number;
  /** 超过即拒绝发送（本地估算）。 */
  hardLimit: number;
  /** 压缩后的目标线：比 compactAt 更小，避免压完立刻再触发。 */
  target: number;
}

/** 预算四级状态。 */
export type BudgetLevel = "ok" | "warn" | "compact" | "blocked";

/** 压缩缓冲上限（token）。初始参数属本项目设计，不是 Claude 原值。 */
const COMPACT_BUFFER_MAX = 13_000;
/** 提醒缓冲上限（token）。 */
const WARN_BUFFER_MAX = 20_000;
/** 硬上限余量上限（token）。 */
const HARD_MARGIN_MAX = 3_000;
/** 压缩目标相对 compactAt 的收缩比例。 */
const TARGET_RATIO = 0.9;

/** 没有窗口时的默认字符预算。 */
export const DEFAULT_CHAR_BUDGET = 120_000;

/** 字符路径的目标线：沿用既有行为（压到 85% 就停）。 */
const CHAR_TARGET_RATIO = 0.85;

/**
 * 计算窗口预算。
 *
 * 公式（已知物理窗口 W、输出预留 O）：
 *   U      = W − O
 *   Usoft  = min(W, autoCompact) − O
 *   compactBuffer = min(13000, floor(Usoft × 0.10))
 *   warnBuffer    = min(20000, floor(Usoft × 0.10))
 *   hardMargin    = min(3000, floor(U × 0.02))
 *   hardLimit  = U − hardMargin
 *   compactAt  = min(Usoft − compactBuffer, hardLimit)
 *   warnAt     = max(0, compactAt − warnBuffer)
 *
 * 三条线必须满足 warnAt ≤ compactAt ≤ hardLimit，否则配置本身不可用，直接报错。
 */
export function computeWindowBudget(facts: ModelFacts): WindowBudget {
  const windowTokens = facts.contextWindowTokens;
  if (windowTokens === undefined) {
    const charBudget = facts.charBudget ?? DEFAULT_CHAR_BUDGET;
    return {
      usesTokens: false,
      usable: charBudget,
      softUsable: charBudget,
      warnAt: Math.floor(charBudget * CHAR_TARGET_RATIO),
      compactAt: charBudget,
      hardLimit: charBudget,
      target: Math.floor(charBudget * CHAR_TARGET_RATIO),
    };
  }
  const output = Math.max(0, facts.maxOutputTokens);
  const usable = windowTokens - output;
  if (!Number.isFinite(usable) || usable <= 0) {
    throw new Error(
      `contextWindowTokens (${windowTokens}) must be larger than maxOutputTokens (${output}); ` +
        "there would be no room left for input",
    );
  }
  const autoCompact = facts.autoCompactWindowTokens === undefined
    ? windowTokens
    : Math.min(windowTokens, facts.autoCompactWindowTokens);
  const softUsable = Math.max(0, autoCompact - output);
  const compactBuffer = Math.min(COMPACT_BUFFER_MAX, Math.floor(softUsable * 0.1));
  const warnBuffer = Math.min(WARN_BUFFER_MAX, Math.floor(softUsable * 0.1));
  const hardMargin = Math.min(HARD_MARGIN_MAX, Math.floor(usable * 0.02));
  const hardLimit = usable - hardMargin;
  const compactAt = Math.min(softUsable - compactBuffer, hardLimit);
  const warnAt = Math.max(0, compactAt - warnBuffer);
  if (!(warnAt <= compactAt && compactAt <= hardLimit && hardLimit > 0)) {
    throw new Error(
      `invalid window budget: warnAt=${warnAt}, compactAt=${compactAt}, hardLimit=${hardLimit} ` +
        `(window=${windowTokens}, output=${output})`,
    );
  }
  return {
    usesTokens: true,
    usable,
    softUsable,
    warnAt,
    compactAt,
    hardLimit,
    target: Math.max(1, Math.floor(compactAt * TARGET_RATIO)),
  };
}

/** 把估算体积映射成四级状态；相等按更严重的一档处理。 */
export function budgetLevel(size: number, budget: WindowBudget): BudgetLevel {
  if (size >= budget.hardLimit) return "blocked";
  if (size >= budget.compactAt) return "compact";
  if (size >= budget.warnAt) return "warn";
  return "ok";
}

/**
 * 把字符量换算成预算尺子。有窗口用 token 估算，否则就是字符数。
 * `calibration` 是上一次成功请求的「字符 ↔ 真实 prompt token」锚点。
 */
export function sizeInBudget(
  chars: number,
  budget: WindowBudget,
  calibration?: TokenCalibration,
): number {
  return budget.usesTokens ? estimatePromptTokens(chars, calibration) : chars;
}
