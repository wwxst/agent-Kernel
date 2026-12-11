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
 *   - `minMicrocompactSavings()`：普通微压缩的最低净收益门槛。
 *   - `budgetLevel()`：把估算体积映射成 ok / warn / compact / blocked。
 *   - `estimatorFor()`：把一条请求的实测体积换成当前预算的尺子，并在调用时把校准密度
 *     固定一次 —— 同一份比较里不会前后口径漂移。
 *
 * 模块关系：只依赖 `context-compact.ts` 的 `TokenCalibration` / `estimatePromptTokens()`；
 * 被 `core/session-context.ts` 使用。
 */
import { DEFAULT_BYTES_PER_TOKEN, estimatePromptTokens } from "./context-compact.ts";
import type { TokenCalibration } from "./context-compact.ts";

/** 一次会话的模型事实。 */
export interface ModelFacts {
  /** 物理上下文窗口（token）；undefined 表示未知，走字符兼容路径。 */
  contextWindowTokens?: number;
  /** 软压缩窗口：压缩目标的上限，不能超过物理窗口。 */
  autoCompactWindowTokens?: number;
  /** 本次实际发给 provider 的输出上限。 */
  maxOutputTokens: number;
  /**
   * 没有已知窗口时的**字符**预算（兼容路径）。
   *
   * 单位是 JS 字符数（`String.length` 口径），不是 Token，也不是 UTF-8 字节：
   * 这条路径本来就不假装知道模型窗口，只说「大概多长」。与 Token 估算用的 UTF-8
   * 字节是两把不同的尺子，不能混用。
   */
  charBudget?: number;
  /**
   * 初值估算密度（UTF-8 字节/Token）。未知模型先用 3；真实用量会校准，
   * 这里只影响「第一次请求之前」的估算。已知边界：不是分词器。
   */
  bytesPerToken?: number;
}

/**
 * 窗口预算：`usesTokens` 为 false 时三条阈值是**字符数**，为 true 时是 Token 估算值。
 *
 * `unit` 把这件事写明，调用方不必靠 `usesTokens` 反推单位。
 */
export interface WindowBudget {
  usesTokens: boolean;
  /** 三条阈值的单位；与 `usesTokens` 等价，单独列出是为了读代码时不用反推。 */
  unit: BudgetUnit;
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

/**
 * Microcompact 的最低净收益上限与地板。
 *
 * 上限沿用 Claude Context Hint 回退路径的量级（约 20K），地板保证很小的窗口也要求
 * 一次有意义的清理；比例 10% 是本项目对小窗口的适配，不是 Claude 原值。
 */
const MICROCOMPACT_MIN_SAVINGS_MAX = 20_000;
const MICROCOMPACT_MIN_SAVINGS_FLOOR = 256;

/**
 * 普通 Microcompact 的最低净收益：`min(20000, max(256, floor(usable × 0.10)))`。
 *
 * 单位跟随预算尺子（token 或字符）。低于门槛时不做清理，交给后续摘要策略：
 * 破坏稳定前缀只为省几百个单位，缓存和可读性都不划算。
 * 明确的溢出/硬上限恢复可以绕过这个门槛。
 */
export function minMicrocompactSavings(usable: number): number {
  return Math.min(
    MICROCOMPACT_MIN_SAVINGS_MAX,
    Math.max(MICROCOMPACT_MIN_SAVINGS_FLOOR, Math.floor(Math.max(0, usable) * 0.10)),
  );
}

/** 字符路径的目标线：沿用既有行为（压到 85% 就停）。 */
const CHAR_TARGET_RATIO = 0.85;

/**
 * 兼容路径的预算口径：**字符**，与 Token 估算用的 UTF-8 字节分开。
 *
 * 为什么保留两把尺子：`maxTranscriptChars` 是 `main` 上就有的公开选项，名字与
 * 历史行为都是字符。底层改成字节计量后，如果让它继续吃「字节数」，同样配置下
 * 中文对话的可容纳长度会掉到三分之一 —— 那是静默的语义变更。
 * 所以：配了窗口时按 UTF-8 字节估 Token；没配窗口时仍按字符数比较。
 */
export type BudgetUnit = "tokens" | "characters";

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
      unit: "characters",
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
    unit: "tokens",
    usable,
    softUsable,
    warnAt,
    compactAt,
    hardLimit,
    target: Math.max(1, Math.floor(compactAt * TARGET_RATIO)),
  };
}

/**
 * 固定一份「预算尺子」：输入 UTF-8 字节，输出 token 估算或字符数。
 *
 * 为什么把校准密度在这里定住：同一个决策里要把「当前请求」和「压缩后候选」放在同一把尺子上
 * 比较。如果每次估算都读实时校准，两次调用之间密度一变，就可能出现「候选比当前小，却算出更大」。
 *
 * 已知边界：`usesCharacters` 时输入仍必须是 UTF-8 字节（`requestBytes()` 的口径），
 * 字符路径直接原样比较，由调用方保证没有混入平铺的字符数。
 */
export function estimatorFor(spec: {
  usesTokens: boolean;
  calibration?: TokenCalibration;
  bytesPerToken?: number;
}): (bytes: number) => number {
  if (!spec.usesTokens) return bytes => bytes;
  const ratio = spec.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN;
  return bytes => spec.calibration === undefined
    ? Math.ceil(bytes / ratio)
    : estimatePromptTokens(bytes, spec.calibration);
}

/** 把估算体积映射成四级状态；相等按更严重的一档处理。 */
export function budgetLevel(size: number, budget: WindowBudget): BudgetLevel {
  if (size >= budget.hardLimit) return "blocked";
  if (size >= budget.compactAt) return "compact";
  if (size >= budget.warnAt) return "warn";
  return "ok";
}

/**
 * 把 **UTF-8 字节量**换算成预算尺子。
 *
 * 有窗口：按真实密度换算成 Token 估算。
 * 无窗口：返回字节数 —— 调用方随后按字符预算比较时，会自己再做一次字节 → 字符换算
 * （见 `SessionContext.sizeFromBytes`）。这里不替它决定，避免两把尺子在这里混掉。
 */
export function sizeInBudget(
  bytes: number,
  budget: WindowBudget,
  calibration?: TokenCalibration,
): number {
  return budget.usesTokens ? estimatePromptTokens(bytes, calibration) : bytes;
}
