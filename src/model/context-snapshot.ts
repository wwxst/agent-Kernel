/**
 * 文件目的：把「项目规则 + 技能目录」从每次请求都全量扫描，变成带版本的会话级快照。
 *
 * 每次请求重新读 `AGENTS.md`、递归扫两级技能目录，会让稳定前缀每轮都可能变化，
 * 缓存无法复用；而完全缓存又会让用户改了规则、删了技能后模型看不到。这里用
 * 文件元数据（mtime + size）做廉价变更检测：没变就返回 `undefined`（沿用上次快照），
 * 变了就重新读取并给出新正文。
 *
 * 文件职责：负责读取项目指令与技能目录、计算快照版本、比较版本决定是否复用。
 * 不负责拼系统提示（归 `cli.ts`）、不负责模型请求、不负责缓存远端前缀。
 *
 * 内容目录：
 *   - `ContextSnapshotInput`：工作区根、用户级技能根、是否启用技能。
 *   - `ContextSnapshot`：规则正文、技能目录文本、组合后的系统提示片段与版本键。
 *   - `ContextSnapshotCache`：`read()` 返回 `undefined` 表示来源未变，调用方可沿用旧值。
 *
 * 模块关系：依赖 `model/project-instructions.ts` 与 `model/skills.ts`；被 `cli.ts` 使用。
 * 只读文件，不写任何状态到磁盘。
 */
import { statSync } from "node:fs";
import path from "node:path";
import {
  PROJECT_INSTRUCTIONS_FILE,
  projectInstructionsPrompt,
  readProjectInstructions,
} from "./project-instructions.ts";
import { discoverSkills, skillsPrompt } from "./skills.ts";
import type { SkillCatalog } from "./skills.ts";

export interface ContextSnapshotInput {
  /** 工作区根目录（项目级规则与技能都相对它）。 */
  projectRoot: string;
  /** 用户级技能根（`~/.agents/skills`）；undefined 表示不扫描。 */
  userRoot?: string;
}

export interface ContextSnapshot {
  /** 项目规则正文（已拼成提示段落）；没有规则时为空串。 */
  projectBlock: string;
  /** 技能目录文本；没有技能时为空串。 */
  skillsBlock: string;
  /** 版本键：任一来源元数据变化都会改变它。 */
  version: string;
}

/**
 * 文件元数据指纹；文件不存在时用固定标记，避免「没有」和「读不出」混淆。
 *
 * 已知边界：mtime + size 不是内容哈希。同一毫秒内改写且大小不变的内容不会被发现；
 * 这与设计一致 —— 廉价检测优先，外部修改的极端情况由下一次元数据变化兜底。
 */
function fingerprint(file: string): string {
  try {
    const info = statSync(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "absent" : `error:${code ?? "unknown"}`;
  }
}

/**
 * 技能目录指纹：每个技能 `SKILL.md` 的 mtime/size，加上目录本身。
 *
 * 只看「有哪些技能」不够：描述改了、正文改了、目录增删都要触发刷新。
 * 目录本身也进指纹，所以删掉最后一个技能后（列表为空）仍能检测到变化。
 *
 * 复用调用方已经算好的 catalog：一次请求只扫描一次技能目录，否则「廉价变更检测」
 * 自己就成了最贵的一步。
 */
function skillsFingerprint(input: ContextSnapshotInput, catalog: SkillCatalog): string {
  const roots: string[] = [path.join(input.projectRoot, ".agents", "skills")];
  if (input.userRoot !== undefined) roots.push(input.userRoot);
  const entries = catalog.skills
    .map((skill) => {
      const file = skill.scope === "project"
        ? path.join(input.projectRoot, skill.readPath)
        : skill.readPath;
      return `${skill.name}:${fingerprint(file)}`;
    })
    .sort()
    .join("|");
  const rootStates = roots.map((root) => fingerprint(root)).join(",");
  return `${rootStates}#${entries}#${catalog.truncated}`;
}

/** 读取一次真实快照。 */
export function readContextSnapshot(input: ContextSnapshotInput): ContextSnapshot {
  const instructionsFile = path.join(input.projectRoot, PROJECT_INSTRUCTIONS_FILE);
  const instructions = readProjectInstructions(input.projectRoot);
  // 直接存拼好的提示段落：调用方不再重复读文件、也不重复拼标题与不可信声明。
  const projectBlock = instructions === undefined ? "" : projectInstructionsPrompt(instructions);
  // 一次扫描同时产出目录正文与指纹，未变化时不再付第二次扫描。
  const catalog = discoverSkills({
    projectRoot: input.projectRoot,
    ...(input.userRoot === undefined ? {} : { userRoot: input.userRoot }),
  });
  const skills = skillsPrompt(catalog);
  const version = [
    `rules:${fingerprint(instructionsFile)}`,
    `skills:${skillsFingerprint(input, catalog)}`,
  ].join(";");
  return { projectBlock, skillsBlock: skills, version };
}

/**
 * 会话级快照缓存：未变化时返回 `undefined`，调用方沿用上次正文。
 *
 * 只在真正读取成功后才更新版本；读取失败（例如规则文件暂时不可读）不伪装成
 * 「来源没变」，而是返回新快照（可能为空），让下一次元数据变化重新触发。
 */
export class ContextSnapshotCache {
  private readonly input: ContextSnapshotInput;
  private last?: ContextSnapshot;

  constructor(input: ContextSnapshotInput) {
    this.input = input;
  }

  /** 返回新快照；来源未变时返回 undefined。 */
  read(): ContextSnapshot | undefined {
    const next = readContextSnapshot(this.input);
    if (this.last !== undefined && this.last.version === next.version) return undefined;
    this.last = next;
    return next;
  }

  /** 当前快照（诊断用）；尚未读过时为 undefined。 */
  get current(): ContextSnapshot | undefined {
    return this.last;
  }
}
