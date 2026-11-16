import { describe, expect, test } from "bun:test";
import { stubCoordDeps } from "../helpers/coord-stub";
import { tmpdir } from "node:os";
import { CoreToolExecutor } from "../../src/adapters/driven/tools/CoreToolExecutor";
import type { AgentOrchestrationPort } from "../../src/application/ports/inbound/AgentOrchestrationPort";
import { MainSessionProfile } from "../../src/adapters/driven/pi-engine/runtime/profiles/MainSessionProfile";
import { FakeBrowserPort } from "../mocks/FakeBrowserPort";
import { kgToolsStub } from "../helpers/kgToolsStub";
import { codegraphToolStub } from "../helpers/codegraphToolStub";
import { taskCreateStub } from "../helpers/taskCreateStub";
import { taskReportStub } from "../helpers/taskReportStub";
import { planToolStub } from "../helpers/planToolStub";
import { memorySearchStub } from "../helpers/memorySearchStub";

/**
 * T3r 动态族返工 integration：单 browser 工具 + action 参数（用户裁决——
 * 11 个 browser_* 独立工具折叠为一个）。CoreToolExecutor 条件注册
 *（orchestration 先例）+ main 全集装配走通（FakeBrowserPort 记录桩）。
 *
 * ① 无 options.browser → "browser" 不在注册表（resolveTools 抛错）；
 *    SubAgent 子进程形态（ChildMain 只传 cwd）不受影响——本测试即该形态的
 *    机械证明（P0-1 决策：子进程无动态族）。
 * ② 有 options.browser → 单名 "browser" 注册；resolveTools(MainSessionProfile.tools)
 *    全集 11 名一次装配成功（组合根 engineFor 同款接线：browser + ownerId）；
 * ③ execute(browser status) 经真实执行链走通（fake port getStatus+listTabs）。
 */

describe("CoreToolExecutor 条件注册（options.browser 先例 = orchestration）", () => {
  test("① 无 browser（SubAgent 子进程形态）：\"browser\" 不在注册表", () => {
    const executor = new CoreToolExecutor({ cwd: tmpdir() });
    expect(() => executor.resolveTools(["browser"]), "browser 不应注册").toThrow(/不在注册表/);
    // 静态族与内置五工具仍在（条件注册只影响动态族）
    expect(executor.resolveTools(["bash", "read", "write", "edit", "grep", "web_search", "web_fetch"])).toHaveLength(7);
  });

  test("② 有 browser：单名注册；main 全集名一次装配成功（todo 改名批 3→2）", () => {
    // 组合根 engineFor 同款接线：orchestration（会话门面）+ browser + ownerId
    //（注解 AgentOrchestrationPort：上下文化保留 resumed/parked 字面量窄类型）
    const orchestration: AgentOrchestrationPort = {
      spawn: (task: string) => ({ status: "rejected", error: `测试桩不 spawn：${task}` }) as const,
      send: () => ({ delivered: false, detail: "测试桩不投递" }),
      status: () => [],
      kill: () => ({ killed: false, error: "测试桩不 kill" }),
      inspect: () => null,
      park: () => ({ parked: false, error: "测试桩不挂起" }),
      resume: () => ({ resumed: false, error: "测试桩不恢复" }),
    };
    const executor = new CoreToolExecutor({
      cwd: tmpdir(),
      orchestration,
      browser: new FakeBrowserPort(),
      ownerId: "main",
      kg: kgToolsStub(tmpdir()), // T3.3：main 全集声明 kg 双工具——替身保持可装配
      codegraph: codegraphToolStub(tmpdir()), // W1-B：main 全集声明 codegraph——替身保持可装配
      taskCreate: taskCreateStub(), // T2.4：main 全集声明 task_create——替身保持可装配
      taskReport: taskReportStub(), // D3：main 全集声明 task_report——替身保持可装配
      plan: planToolStub(), // main-session plan 批：main 全集声明 plan 三名——替身保持可装配
      coord: stubCoordDeps(), // U4：main 全集声明 coord 三名——stub 保持可装配
      memorySearch: memorySearchStub(), // 批E：main 全集声明 memory_search——替身保持可装配
    });
    expect(MainSessionProfile.tools).toHaveLength(30); // 图片显示工具批 display_image（无条件注册·仅 main 声明）；多渠道生图批 generate_image（无条件注册·仅 main 声明）// U4 +coord 三工具 // T3.3 kg 双工具 + T2.4 task_create（AD-7）+ D3 task_report + W1-B codegraph + ⑤ 链 C park/resume 双工具（P1 仅 main）+ todo 双工具（plan 三工具改名批，两域同构）+ F4 接通批 edit-lines + 提权申请批 permission_request + codemode 批 codemode（仅 main）+ 批E memory_search（长期记忆只读语义检索）
    // 本 executor 未注 permissionRequest 槽——resolveTools 单名容忍跳过（提权批
    // 「声明恒在注册面门控」语义）；故解析结果 = 声明全集 − permission_request
    const resolved = executor.resolveTools(MainSessionProfile.tools);
    expect(resolved.map((t) => t.name)).toEqual([...MainSessionProfile.tools].filter((t) => t !== "permission_request"));
    expect(resolved.some((t) => t.name === "browser"), "browser 应装配").toBe(true);
  });
});

describe("装配后 execute 走通（fake port）", () => {
  test("③ action=status：idle 状态 + 空 tab 清单经执行链返回", async () => {
    const executor = new CoreToolExecutor({ cwd: tmpdir(), browser: new FakeBrowserPort(), ownerId: "main" });
    const result = await executor.execute({
      toolCallId: "tc-t3r-status",
      toolName: "browser",
      args: { action: "status" },
      signal: undefined,
    });
    expect(result.isError).toBe(false);
    // T7：idle 态结果附带 hint 惰性引导字段（connected/error 态不带，可选字段）
    expect(JSON.parse(result.content)).toEqual({
      status: { state: "idle", tabCount: 0 },
      hint: "连接为惰性建立：直接调用 action=open 等操作即可自动连接浏览器",
      tabs: [],
    });
  });

  test("④ action=open 经执行链转投（ownerId 缺省 main）", async () => {
    const port = new FakeBrowserPort();
    const executor = new CoreToolExecutor({ cwd: tmpdir(), browser: port, ownerId: "main" });
    const result = await executor.execute({
      toolCallId: "tc-t3r-open",
      toolName: "browser",
      args: { action: "open", url: "https://example.com" },
      signal: undefined,
    });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content)).toEqual({ tabId: "tab-new" });
    expect(port.lastCall("openTab")?.args).toEqual(["https://example.com", "main"]);
  });
});
