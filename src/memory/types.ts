/**
 * 文件目的：定义 Auto Memory 各层共用的数据形状 —— 主题类型、索引/读取/写入结果，以及逻辑文件名之外没有
 * 别的东西。没有这些类型，selector、tools、extractor 就会各自发明一套字段名，最后读出来的结果对不上。
 *
 * 文件职责：只放类型与一个运行时白名单常量 `MEMORY_TYPES`；不放路径计算（归 `paths.ts`）、不放文件读写
 * （归 `store.ts`）、不放选择/注入/抽取逻辑（归后续的 context/extractor/session）。
 *
 * 内容目录：
 *   - `MemoryType` / `MEMORY_TYPES`：四类记忆的联合类型与固定顺序，索引排序也按这个顺序。
 *   - `MemoryHeader`：扫描主题得到的元数据，不含正文。
 *   - `MemoryIndex`：`MEMORY.md` 的有界读取结果。
 *   - `MemoryRead`：单个主题的有界读取结果。
 *   - `MemorySaveInput` / `MemorySaveResult`：保存输入与「实际发生了什么」。
 *   - `MemoryForgetResult`：删除结果。
 *   - `MemoryWriteOptions`：revision 预期与主 Agent / Extractor 两种写入模式。
 *
 * 模块关系：被 `paths.ts`、`store.ts` 以及后续的 memory tools/context/extractor 依赖；它本身不依赖任何模块，
 * 是 memory 目录里的叶子。
 */

/** 记忆主题的四类。顺序是索引展示顺序，也是类型校验的唯一口径。 */
export type MemoryType = "user" | "feedback" | "project" | "reference";

/** 四类记忆的固定顺序：索引先按它排序，再按名称排序。 */
export const MEMORY_TYPES: readonly MemoryType[] = ["user", "feedback", "project", "reference"];

/**
 * 扫描主题得到的头部信息。`filename` 是逻辑文件名（`topics/<slug>.md`），不是磁盘绝对路径；
 * `bytes` 是文件总字节数，即使用户只读到前 4KB。
 */
export interface MemoryHeader {
  filename: string;
  name: string;
  description: string;
  type?: MemoryType;
  updated?: string;
  mtimeMs: number;
  bytes: number;
}

/** `MEMORY.md` 的有界读取结果。`bytes` 是磁盘文件总大小，`lines` 是返回文本的行数。 */
export interface MemoryIndex {
  text: string;
  lines: number;
  bytes: number;
  truncated: boolean;
}

/** 单个主题的有界读取结果。`content` 是去掉 frontmatter 后的正文，可能被字节/行数上限截断。 */
export interface MemoryRead {
  filename: string;
  header: MemoryHeader;
  content: string;
  revision: string;
  truncated: boolean;
  bytes: number;
}

/** 保存一个主题所需的输入。`filename` 省略时由名称和类型生成。 */
export interface MemorySaveInput {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
  filename?: string;
}

/** 保存后实际发生的结果；索引失败时 `indexUpdated` 必须如实为 false，并带 warning。 */
export interface MemorySaveResult {
  filename: string;
  created: boolean;
  updated: boolean;
  indexUpdated: boolean;
  warning?: string;
  revision: string;
}

/** 删除结果；主题本来就不存在时 `deleted` 为 false。 */
export interface MemoryForgetResult {
  filename: string;
  deleted: boolean;
  indexUpdated: boolean;
  warning?: string;
}

/**
 * 写入时的并发选项。`expectedRevision` 来自 `read()`，用于拒绝覆盖别人刚改过/刚删掉的主题；
 * `mode` 只用于区分主 Agent 的直接写入与 Extractor 的读后写入，方便上层记录与测试。
 */
export interface MemoryWriteOptions {
  expectedRevision?: string;
  mode?: "main" | "extractor";
}
