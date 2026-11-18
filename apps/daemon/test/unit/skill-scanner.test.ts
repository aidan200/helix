import { rmSyncWindowsSafe } from "../helpers/rm-safe";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SkillScanner } from "../../src/adapters/driven/pi-engine/SkillScanner";
import { builtinSkillsDir } from "../../src/infrastructure/paths";

/**
 * M6 T1 SkillScanner（pi-engine 防腐墙内）：
 * - 包装 pi-agent-core loadSourcedSkills：三输入（user = ~/.helix/skills、
 *   builtin-agent/builtin-task = daemon 随仓 resources/skills 二分）→
 *   source 标签逐技能携带；project 层（<工作区>/.helix/skills）发现路径
 *   已删（单源管理裁决）——SkillScannerOptions 无该参数，类型面钉死；
 * - 目录缺失静默跳过（loadSourcedSkills 自带：file_info not_found 不出诊断）；
 * - 坏文件（如缺 description）→ diagnostics 上抛、零异常、不产技能；
 * - 产出 helix 域形状（SkillDescriptor：name/description/filePath/source），
 *   pi 的 Skill/Diagnostic 类型不得越出防腐墙（结构映射在此单点）。
 */

const tmpRoots: string[] = [];

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

/** 造一个合法技能：<root>/<name>/SKILL.md（frontmatter name 与目录名一致）。 */
function makeSkill(root: string, name: string, frontmatter: string, body = "技能正文"): string {
  const skillDir = path.join(root, name);
  mkdirSync(skillDir, { recursive: true });
  const file = path.join(skillDir, "SKILL.md");
  writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}\n`, "utf8");
  return file;
}

afterAll(() => {
  for (const d of tmpRoots) rmSyncWindowsSafe(d);
});

describe("SkillScanner（双源目录 → source 标签技能清单）", () => {
  test("① tmp 目录造 SKILL.md 双源扫出 + source 标签正确 + 域形状字段齐", async () => {
    const userDir = tmpDir("helix-skills-user-");
    const builtinDir = tmpDir("helix-skills-builtin-");
    const userFile = makeSkill(userDir, "code-review", "name: code-review\ndescription: 审查代码变更质量");
    // builtin 层目录二分（audience 分类即目录）：agent/ = 行为技能，task/ = 任务类型 SOP
    const builtinFile = makeSkill(path.join(builtinDir, "agent"), "web-access", "name: web-access\ndescription: 联网操作指引");
    const builtinTaskFile = makeSkill(path.join(builtinDir, "task"), "kg-bootstrap", "name: kg-bootstrap\ndescription: 知识图谱批量创建");

    const scanner = new SkillScanner({ userSkillsDir: userDir, builtinSkillsDir: builtinDir });
    const result = await scanner.scan();

    expect(result.diagnostics).toEqual([]);
    expect(result.skills.length).toBe(3);

    const byName = new Map(result.skills.map((s) => [s.name, s]));
    const review = byName.get("code-review");
    expect(review).toBeDefined();
    expect(review!.source).toBe("user");
    expect(review!.audience).toBe("agent"); // user 层恒为 agent 类
    expect(review!.description).toBe("审查代码变更质量");
    expect(review!.filePath).toBe(userFile); // 绝对路径指向 SKILL.md 本体

    // 内置源：daemon 随仓目录（产品不可删改）→ source = "builtin"；
    // audience 由子目录决定（agent/ → agent，task/ → task）
    const builtin = byName.get("web-access");
    expect(builtin).toBeDefined();
    expect(builtin!.source).toBe("builtin");
    expect(builtin!.audience).toBe("agent");
    expect(builtin!.filePath).toBe(builtinFile);
    const builtinTask = byName.get("kg-bootstrap");
    expect(builtinTask).toBeDefined();
    expect(builtinTask!.source).toBe("builtin");
    expect(builtinTask!.audience).toBe("task");
    expect(builtinTask!.filePath).toBe(builtinTaskFile);
  });

  test("② 目录缺失 → 零异常、零技能、零诊断（静默跳过，首启常态）", async () => {
    const scanner = new SkillScanner({
      userSkillsDir: path.join(tmpDir("helix-skills-none-"), "skills"), // 父在、子不存在
      builtinSkillsDir: path.join(tmpDir("helix-skills-none3-"), "resources", "skills"), // builtin 层同款静默
    });
    const result = await scanner.scan();
    expect(result.skills).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });

  test("③ 坏文件（缺 description）→ diagnostics 上抛不炸、该技能不产出、同目录好技能不受影响", async () => {
    const userDir = tmpDir("helix-skills-bad-");
    const badFile = makeSkill(userDir, "broken-skill", "name: broken-skill\ndescription:");
    makeSkill(userDir, "good-skill", "name: good-skill\ndescription: 正常技能");

    const scanner = new SkillScanner({
      userSkillsDir: userDir,
      builtinSkillsDir: path.join(tmpDir("helix-skills-bad-none-"), "skills"), // 缺失静默
    });
    const result = await scanner.scan();

    // 坏文件：invalid_metadata 诊断（source 标签随诊断上抛）
    expect(result.skills.map((s) => s.name)).toEqual(["good-skill"]);
    expect(result.diagnostics.length).toBe(1);
    expect(result.diagnostics[0]!.code).toBe("invalid_metadata");
    expect(result.diagnostics[0]!.path).toBe(badFile);
    expect(result.diagnostics[0]!.source).toBe("user");
    expect(typeof result.diagnostics[0]!.message).toBe("string");
  });

  test("④ 随仓内置技能（真 resources/skills）：web-access 与 kg-bootstrap 扫出 + frontmatter 合规 + 正文节齐备", async () => {
    const missing = path.join(tmpDir("helix-skills-real-none-"), "none");
    const scanner = new SkillScanner({
      userSkillsDir: missing,
      builtinSkillsDir: builtinSkillsDir(), // 真随仓目录（paths 单点派生）
    });
    const result = await scanner.scan();
    expect(result.diagnostics).toEqual([]); // 随仓文件必须合法（frontmatter 合规）
    // 随仓内置五技能——agent/ 层 web-access + memory-discipline（记忆装配
    // 条件化批：tools: [memory_search] 成套声明——记忆未启用时技能随工具
    // 下线，skills+tools 成套装配）+ task/ 层 kg-bootstrap/kg-review/code-review/kg-triage
    expect(result.skills.map((s) => s.name).sort()).toEqual([
      "code-review",
      "kg-bootstrap",
      "kg-review",
      "kg-triage",
      "memory-discipline",
      "web-access",
    ]);
    const skill = result.skills.find((s) => s.name === "web-access")!;
    expect(skill.source).toBe("builtin");
    expect(skill.audience).toBe("agent");
    expect(skill.description.length).toBeGreaterThan(0);
    expect(skill.filePath).toBe(path.join(builtinSkillsDir(), "agent", "web-access", "SKILL.md"));
    expect(skill.tools).toBeUndefined(); // 未声明成套工具 = 恒列技能
    // memory-discipline：成套工具声明（skills+tools 成套装配判据）
    const memSkill = result.skills.find((s) => s.name === "memory-discipline")!;
    expect(memSkill.source).toBe("builtin");
    expect(memSkill.audience).toBe("agent");
    expect(memSkill.tools).toEqual(["memory_search"]);
    // task/ 层三技能 audience = task（不进任何 agent 的技能清单）
    for (const name of ["kg-bootstrap", "kg-review", "code-review"]) {
      const t = result.skills.find((s) => s.name === name)!;
      expect(t.source).toBe("builtin");
      expect(t.audience).toBe("task");
    }
    // 正文七节齐备（浏览哲学/工具选择/页面就绪契约/登录判断/技术事实/程序化 vs GUI/反爬风险）
    const body = readFileSync(skill.filePath, "utf8");
    for (const section of ["浏览哲学", "工具选择", "页面就绪契约", "登录判断", "技术事实", "程序化 vs GUI", "反爬风险"]) {
      expect(body).toContain(section);
    }
  });
});

describe("SkillScanner.createSkill（用户级技能创建写面）", () => {
  test("⑤ 合法全文 → 落盘 <user>/<name>/SKILL.md + applied 回执 + 下次 scan 可见", async () => {
    const userDir = tmpDir("helix-skills-create-");
    const scanner = new SkillScanner({ userSkillsDir: userDir, builtinSkillsDir: path.join(tmpDir("helix-skills-create-b-"), "s") });
    const outcome = await scanner.createSkill(
      "---\nname: my-skill\ndescription: 测试技能\n---\n\n## 正文\n\n内容。\n",
    );
    expect(outcome).toEqual({ status: "applied", name: "my-skill" });
    // 落盘原文（含 frontmatter）
    expect(readFileSync(path.join(userDir, "my-skill", "SKILL.md"), "utf8")).toContain("name: my-skill");
    // 下次扫描即见（文件系统是事实源）
    const scanned = await scanner.scan();
    const hit = scanned.skills.find((s) => s.name === "my-skill");
    expect(hit).toBeDefined();
    expect(hit!.source).toBe("user");
    expect(hit!.audience).toBe("agent");
  });

  test("⑥ 四类 skipped：坏 frontmatter / 非法 name（路径穿越与空）/ 缺 description / 同名已存在", async () => {
    const userDir = tmpDir("helix-skills-create2-");
    const scanner = new SkillScanner({ userSkillsDir: userDir, builtinSkillsDir: path.join(tmpDir("helix-skills-create2-b-"), "s") });
    // 无 frontmatter / 无闭合块
    expect(await scanner.createSkill("## 直接正文")).toEqual({ status: "skipped", reason: "bad-frontmatter" });
    expect(await scanner.createSkill("---\nname: x\n\n正文")).toEqual({ status: "skipped", reason: "bad-frontmatter" });
    // 非法 name：路径穿越 / 相对段 / 隐藏目录 / 空串
    expect(await scanner.createSkill("---\nname: ../escape\ndescription: x\n---\n\nb")).toEqual({ status: "skipped", reason: "invalid-name" });
    expect(await scanner.createSkill("---\nname: a/b\ndescription: x\n---\n\nb")).toEqual({ status: "skipped", reason: "invalid-name" });
    expect(await scanner.createSkill("---\nname: .hidden\ndescription: x\n---\n\nb")).toEqual({ status: "skipped", reason: "invalid-name" });
    expect(await scanner.createSkill("---\nname: \"\"\ndescription: x\n---\n\nb")).toEqual({ status: "skipped", reason: "invalid-name" });
    // 缺 description / 非字符串
    expect(await scanner.createSkill("---\nname: ok-skill\n---\n\nb")).toEqual({ status: "skipped", reason: "missing-description" });
    expect(await scanner.createSkill("---\nname: ok-skill\ndescription:\n---\n\nb")).toEqual({ status: "skipped", reason: "missing-description" });
    // 同名已存在（先建一个）
    expect(await scanner.createSkill("---\nname: dup\ndescription: x\n---\n\nb")).toEqual({ status: "applied", name: "dup" });
    expect(await scanner.createSkill("---\nname: dup\ndescription: y\n---\n\nb2")).toEqual({ status: "skipped", reason: "already-exists" });
    // skipped 不落盘：dup 正文未被覆盖
    expect(readFileSync(path.join(userDir, "dup", "SKILL.md"), "utf8")).toContain("description: x");
  });
});

describe("SkillScanner.removeSkill（用户级技能删除写面，skills 删除批）", () => {
  test("⑦ 合法删除：user 层技能 → 目录删除 + applied + 下次 scan 不见", async () => {
    const userDir = tmpDir("helix-skills-rm-");
    makeSkill(userDir, "gone-skill", "name: gone-skill\ndescription: 待删");
    const scanner = new SkillScanner({ userSkillsDir: userDir, builtinSkillsDir: path.join(tmpDir("helix-skills-rm-b-"), "s") });
    const outcome = await scanner.removeSkill("gone-skill");
    expect(outcome).toEqual({ status: "applied", name: "gone-skill" });
    // 目录已删 + 下次扫描不见（文件系统是事实源）
    expect((await scanner.scan()).skills.find((s) => s.name === "gone-skill")).toBeUndefined();
  });

  test("⑧ builtin 恒拒 builtin-immutable；未知名 not-found；非法名 invalid-name", async () => {
    const userDir = tmpDir("helix-skills-rm2-");
    const scanner = new SkillScanner({ userSkillsDir: userDir, builtinSkillsDir: builtinSkillsDir() });
    // builtin 同名（真实 builtin 目录内必有 web-access）
    expect(await scanner.removeSkill("web-access")).toEqual({ status: "skipped", reason: "builtin-immutable" });
    // 扫描全集无同名
    expect(await scanner.removeSkill("no-such-skill")).toEqual({ status: "skipped", reason: "not-found" });
    // 名字不安全（路径穿越）
    expect(await scanner.removeSkill("../escape")).toEqual({ status: "skipped", reason: "invalid-name" });
  });

  test("⑨ dir-not-empty：目录含 SKILL.md 以外文件 → 保守拒删（用户手放物料）", async () => {
    const userDir = tmpDir("helix-skills-rm3-");
    makeSkill(userDir, "keep-skill", "name: keep-skill\ndescription: 有伴生物料");
    writeFileSync(path.join(userDir, "keep-skill", "notes.txt"), "手放物料", "utf8");
    const scanner = new SkillScanner({ userSkillsDir: userDir, builtinSkillsDir: path.join(tmpDir("helix-skills-rm3-b-"), "s") });
    expect(await scanner.removeSkill("keep-skill")).toEqual({ status: "skipped", reason: "dir-not-empty" });
    // 目录原样保留
    expect((await scanner.scan()).skills.find((s) => s.name === "keep-skill")).toBeDefined();
  });
});
