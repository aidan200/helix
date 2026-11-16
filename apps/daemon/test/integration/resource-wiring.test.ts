import { rmSyncWindowsSafe } from "../helpers/rm-safe";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createTestDaemon } from "../helpers/createTestDaemon";
import { createPaths } from "../../src/infrastructure/paths";

/**
 * M6 T1 组合根接线（resource 数据域）：
 * - daemon.resource 装配可用：tools 全集从两 profile 注入（main 8 / subagent 5）；
 * - skills 扫描挂 paths.skillsHome()（user 层）——home 内造技能即可扫出；
 * - toggle/model 槽位经真 WriteQueue 落 SQLite，daemon 重启（同 home 重建）读回。
 */

const tmpRoots: string[] = [];

function tmpHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "helix-resource-wiring-"));
  tmpRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tmpRoots) rmSyncWindowsSafe(d);
});

describe("组合根：ResourceService 装配 + 持久化跨重启", () => {
  test("daemon.resource 三类面可用；启停与 model 槽位落 SQLite，重启读回", async () => {
    const home = tmpHome();
    const workspace = tmpHome(); // project 层 skills 根（toolCwd 同款判定注入，测试定向 tmp）
    // user 层技能：<home>/skills/hello-skill/SKILL.md（先于 daemon 创建——启动时扫描）
    const skillDir = path.join(createPaths(home).skillsHome(), "hello-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: hello-skill\ndescription: 组合根接线验证技能\n---\n\n正文",
      "utf8",
    );

    const daemon = await createTestDaemon({
      home,
      skipConfig: true,
      port: 0,
      cliInput: new PassThrough(),
      cliOutput: new PassThrough(),
      toolCwd: workspace,
      builtinSkillsDir: tmpHome(), // T5：空目录隔离随仓内置技能（恰等断言不感知 builtin 面）
    });
    try {
      // tools 全集注入：两 profile 声明面（main 29 含编排四件 + codemode（codemode 批仅 main）与 coord 三工具（U4）与动态族单 browser 与 kg 双工具与 codegraph（W1-B）与 task_create（T2.4，AD-7 仅 main）与 task_report（D3 仅 main）与 plan 三工具（main-session plan 批两域同构）与 edit-lines（F4 接通批）与 permission_request（提权申请批）与 memory_search（批E，主/worker 同面）；subagent 16 同含 plan 三工具与 edit-lines 与 permission_request 与 memory_search）
      expect(daemon.resource.getEffectiveTools("main-session")).toEqual([
        "bash",
        "read",
        "write",
        "edit",
        "edit-lines", // F4 接通批
        "grep",
        "web_search",
        "web_fetch",
        "agent_spawn",
        "agent_send",
        "agent_status",
        "agent_inspect", // T3-B
        "agent_park", // ⑤ 链 C：挂起（P1 仅 main）
        "agent_resume", // ⑤ 链 C：恢复（P1 仅 main）
        "browser",
        "generate_image", // 多渠道生图批 v1（无条件注册·仅 main 声明）
        "display_image", // 图片显示工具批（无条件注册·仅 main 声明）
        "kg", // T3.3：kg 双工具
        "kg-update",
        "codegraph", // W1-B（R5/R7）：codegraph 只读工具
        "task_create", // T2.4：chat 第二创建入口（AD-7，仅 main）
        "task_report", // D3：chat 回流通用报告查询面（仅 main）
        "todo_write", // todo 双工具（plan 三工具改名批）：主会话同含 todo 两名（两域同构）
        "todo_read",
        "coord_claim", // U4 占用协调三工具（仅 main——决策主体）
        "coord_release",
        "coord_query",
        "permission_request", // 提权申请批（声明恒在，注册面门控）
        "codemode", // codemode 批：JS 沙箱编排工具（仅 main）
        "memory_search", // 批E：长期记忆只读语义检索（本面=声明目录视图；engineFor 注册面门控，未装配记忆时提示面剔除）
      ]);
      expect(daemon.resource.getEffectiveTools("subagent-worker")).toEqual([
        "bash",
        "read",
        "write",
        "edit",
        "edit-lines", // F4 接通批
        "grep",
        "web_search",
        "web_fetch",
        "browser", // H-3：+browser（wire 转发通道接 daemon CDP 单例）
        "kg", // T3.3：kg 只读查询面（D8 W-R6：-kg-update 写面收权）
        "codegraph", // W1-B（R5/R7）：codegraph 只读工具
        "todo_write", // todo 双工具（plan 三工具改名批）
        "todo_read",
        "permission_request", // 提权申请批（两域同扩）
        "memory_search", // 批E：长期记忆只读语义检索（主/worker 同面；ChildMain 恒注册降级不炸）
      ]);

      // skills：user 层扫出（source 标签 = user；统一启停批：缺省禁用显式启用制）
      const view = await daemon.resource.list("main-session");
      expect(view.skills).toEqual([
        {
          name: "hello-skill",
          description: "组合根接线验证技能",
          filePath: path.join(skillDir, "SKILL.md"),
          source: "user",
          audience: "agent",
          enabled: false,
        },
      ]);
      expect(view.model).toBeUndefined();

      // 启停 + model 槽位经真 SQLite
      await daemon.resource.toggle("main-session", "tool", "grep", false);
      await daemon.resource.toggle("main-session", "skill", "hello-skill", true); // 显式启用（后续禁用往返）
      await daemon.resource.setModel("subagent-worker", "anthropic/claude-haiku-4-5");
      expect(daemon.resource.getEffectiveTools("main-session").includes("grep")).toBe(false);
      expect((await daemon.resource.list("main-session")).skills[0]!.enabled).toBe(true); // 显式启用行
      await daemon.resource.toggle("main-session", "skill", "hello-skill", false);
      expect((await daemon.resource.list("main-session")).skills[0]!.enabled).toBe(false); // 禁用往返经真 SQLite
      expect(daemon.resource.modelSlot("subagent-worker")).toBe("anthropic/claude-haiku-4-5");
    } finally {
      await daemon.shutdown();
    }

    // 重启（同 home 重建 daemon）：差异行 + model 槽位完整读回
    const daemon2 = await createTestDaemon({
      home,
      skipConfig: true,
      port: 0,
      cliInput: new PassThrough(),
      cliOutput: new PassThrough(),
      toolCwd: workspace,
      builtinSkillsDir: tmpHome(), // T5：空目录隔离随仓内置技能（恰等断言不感知 builtin 面）
    });
    try {
      expect(daemon2.resource.getEffectiveTools("main-session").includes("grep")).toBe(false);
      expect(daemon2.resource.getEffectiveTools("subagent-worker").includes("grep")).toBe(true);
      expect((await daemon2.resource.getEffectiveSkills("main-session")).map((s) => s.name)).toEqual([]);
      expect(daemon2.resource.modelSlot("subagent-worker")).toBe("anthropic/claude-haiku-4-5");
      expect(daemon2.resource.modelSlot("main-session")).toBeUndefined();
    } finally {
      await daemon2.shutdown();
    }
  });
});
