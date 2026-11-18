import { BACKGROUND_CONTEXT, loadSourcedSkills, NodeExecutionEnv } from "../../../adapters/driven/tools/vendor/pi-harness";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { parseSkillFrontmatter } from "../skill-frontmatter";
import { dirname } from "node:path";
import type {
  SkillAudience,
  SkillCreateOutcome,
  SkillRemoveOutcome,
  SkillDescriptor,
  SkillScanDiagnostic,
  SkillScanResult,
  SkillSource,
  SkillSourcePort,
} from "../../../application/ports/outbound/SkillSourcePort";

/**
 * SkillScanner —— 技能源端口的真实现（落 pi-engine 防腐墙内）。
 *
 * 包装 pi-agent-core 的 loadSourcedSkills（纯函数、目录显式传入、库层零
 * 默认目录）：三输入（user = <home>/skills、builtin-agent = daemon 随仓
 * resources/skills/agent、builtin-task = daemon 随仓
 * resources/skills/task——内置第二源按受众二分目录，产品不可删改；
 * project 层（<工作区>/.helix/skills）发现路径已删，单源管理裁决）
 * → source/audience 标签逐技能/逐诊断携带；目录缺失静默跳过（loadSourcedSkills 自带：file_info not_found 不出
 * 诊断）；坏文件（缺 description 等）出 warning 诊断不炸。
 *
 * 防腐墙职责：pi 的 Skill/SkillDiagnostic 类型不得越出本文件——结构映射
 * （content 丢弃、source+audience 标签提为 descriptor 字段）在此单点完成，
 * 上层只见 helix 域形状（SkillSourcePort 声明）。
 */

/** 扫描输入标签：source × audience 的联合键（builtin 两子目录 source 同为 builtin、audience 不同）。 */
type ScanTag = "user" | "builtin-agent" | "builtin-task";

function splitTag(tag: ScanTag): { source: SkillSource; audience: SkillAudience } {
  switch (tag) {
    case "user":
      return { source: "user", audience: "agent" };
    case "builtin-agent":
      return { source: "builtin", audience: "agent" };
    case "builtin-task":
      return { source: "builtin", audience: "task" };
  }
}
export interface SkillScannerOptions {
  /** user 层技能目录（paths.skillsHome() 派生值；组合根注入）。 */
  readonly userSkillsDir: string;
  /** builtin 层技能目录（daemon 随仓 resources/skills，paths.builtinSkillsDir() 派生值；组合根注入）。 */
  readonly builtinSkillsDir: string;
  /** NodeExecutionEnv cwd（相对路径解析根；技能目录均为绝对路径，仅为构造必填——缺省进程工作区）。 */
  readonly cwd?: string;
}

export class SkillScanner implements SkillSourcePort {
  private readonly env: NodeExecutionEnv;
  private readonly inputs: ReadonlyArray<{ path: string; source: ScanTag }>;
  private readonly userSkillsDir: string;

  constructor(options: SkillScannerOptions) {
    this.env = new NodeExecutionEnv({ cwd: options.cwd ?? process.cwd() });
    this.userSkillsDir = options.userSkillsDir;
    this.inputs = [
      { path: options.userSkillsDir, source: "user" },
      // builtin 层目录二分（audience 分类即目录）：agent/ = 行为技能，task/ = 任务类型 SOP
      { path: `${options.builtinSkillsDir}/agent`, source: "builtin-agent" },
      { path: `${options.builtinSkillsDir}/task`, source: "builtin-task" },
    ];
  }

  async scan(): Promise<SkillScanResult> {
    // 泛型只用 TSource（TSkill 约束须 extends pi 的 Skill 含 content——helix
    // 域形状不含正文，映射在包装数组解包后做）；pi 类型不越出本文件
    const { skills, diagnostics } = await loadSourcedSkills<ScanTag>(
      this.env,
      [
        ...this.inputs, // pi 签名要求可变数组，浅拷贝传入（内部不修改）
      ],
      undefined, // mapSkill 缺省（原样 Skill；0.85 起该参前移、末参为必传 Context）
      BACKGROUND_CONTEXT,
    );
    const mapped: SkillScanDiagnostic[] = diagnostics.map((d) => ({
      code: d.code,
      message: d.message,
      path: d.path,
      source: splitTag(d.source).source,
    }));
    const descriptors: SkillDescriptor[] = await Promise.all(
      skills.map(async ({ skill, source }) => ({
        name: skill.name,
        description: skill.description,
        filePath: skill.filePath,
        ...splitTag(source),
        // 成套工具声明（frontmatter 可选 tools 字段；读取失败/缺字段 = undefined 不炸扫描）
        ...(await this.readCompanionTools(skill.filePath)),
      })),
    );
    return { skills: descriptors, diagnostics: mapped };
  }

  /**
   * 读 SKILL.md frontmatter 的可选 tools 字段（成套工具声明，批三）。
   * 与 TaskSkillRegistry.readFrontmatter 同哲学：坏形状静默回落 undefined，
   * 不出诊断（skills+tools 成套是增强声明，缺省 = 恒列技能）。
   */
  private async readCompanionTools(filePath: string): Promise<{ tools?: readonly string[] }> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      return {};
    }
    // 解析走 adapters/driven/skill-frontmatter 单点（行级精确闭合判定——
    // 旧 indexOf("\n---") 前缀匹配会把 "----"/"---foo" 顶格行当闭合线，
    // 把 YAML 截在非法行前静默回落）。
    const front = parseSkillFrontmatter(raw);
    if (front.kind !== "present") return {};
    const tools = front.value["tools"];
    if (Array.isArray(tools) && tools.every((t) => typeof t === "string")) {
      return { tools: tools as readonly string[] };
    }
    return {};
  }

  /**
   * 创建用户级技能（settings skills 分区添加写面）：入参 = SKILL.md 全文，
   * daemon 权威解析 frontmatter（name 安全校验防路径穿越 / description
   * 非空 / 同名不存在）→ 落盘 <userSkillsDir>/<name>/SKILL.md。skipped
   * 不落盘。与 scan 同哲学：文件系统是事实源，写后下次 scan 即见。
   */
  async createSkill(content: string): Promise<SkillCreateOutcome> {
    // 同 readCompanionTools：解析单点（三态——无/非法 frontmatter 同归 skipped）。
    const front = parseSkillFrontmatter(content);
    if (front.kind !== "present") return { status: "skipped", reason: "bad-frontmatter" };
    const name = typeof front.value["name"] === "string" ? (front.value["name"] as string).trim() : "";
    const description =
      typeof front.value["description"] === "string" ? (front.value["description"] as string).trim() : "";
    // name = 目录名：字母数字开头，仅限安全字符（防路径穿越/隐藏目录）
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return { status: "skipped", reason: "invalid-name" };
    if (description === "") return { status: "skipped", reason: "missing-description" };
    const filePath = `${this.userSkillsDir}/${name}/SKILL.md`;
    try {
      await readFile(filePath, "utf8");
      return { status: "skipped", reason: "already-exists" };
    } catch {
      /* 不存在 = 可创建（继续） */
    }
    await mkdir(dirname(filePath), { recursive: true });
    // 原子排他（code-review 低危）：wx flag 防 TOCTOU——预检与落盘间的并发
    // 同名创建窗口由内核层拒绝，EEXIST 映射同款 already-exists（预检仅是
    // 快路径，不是正确性依赖）
    try {
      await writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return { status: "skipped", reason: "already-exists" };
      }
      throw err;
    }
    return { status: "applied", name };
  }

  /**
   * 删除用户级技能（skills 删除批）：按名删 <userSkillsDir>/<name>/ 目录。
   * 权威校验：名字安全（与 createSkill 同正则——防路径穿越出 user 层目录）/
   * 扫描全集内同名必须 user 层（builtin 恒拒 builtin-immutable；不在全集
   * = not-found）。目录非空安全：readdir 预检空目录才删（防御——正常目录
   * 只含 SKILL.md；非空含未知文件时保守拒删，人工处置）。与 create 同
   * 哲学：文件系统是事实源，删后下次 scan 即不见。
   */
  async removeSkill(name: string): Promise<SkillRemoveOutcome> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return { status: "skipped", reason: "invalid-name" };
    // 扫描全集判定归属（builtin 同名恒拒；不在全集 = not-found）
    const hit = (await this.scan()).skills.find((s) => s.name === name);
    if (hit === undefined) return { status: "skipped", reason: "not-found" };
    if (hit.source !== "user") return { status: "skipped", reason: "builtin-immutable" };
    const dir = `${this.userSkillsDir}/${name}`;
    // 目录内容预检：仅含 SKILL.md（或空）才删——伴生文件 = 用户手放物料，
    // 保守拒删（dir-not-empty）人工处置
    let entries: readonly string[];
    try {
      entries = await readdir(dir);
    } catch {
      return { status: "skipped", reason: "not-found" };
    }
    if (entries.some((e) => e !== "SKILL.md")) {
      return { status: "skipped", reason: "dir-not-empty" };
    }
    await rm(dir, { recursive: true });
    return { status: "applied", name };
  }
}
