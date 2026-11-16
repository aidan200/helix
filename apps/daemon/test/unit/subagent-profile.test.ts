import { rmSyncWindowsSafe } from "../helpers/rm-safe";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Model, Models } from "@earendil-works/pi-ai";
import { SubAgentProfile } from "../../src/adapters/driven/pi-engine/runtime/profiles/SubAgentProfile";
import { MainSessionProfile } from "../../src/adapters/driven/pi-engine/runtime/profiles/MainSessionProfile";
import { SteerHooks } from "../../src/adapters/driven/pi-engine/runtime/hooks/SteerHooks";
import { MinimalHooks } from "../../src/adapters/driven/pi-engine/runtime/hooks/MinimalHooks";
import { resolveConfigModel, resolveModelSlot } from "../../src/adapters/driven/llm";

/**
 * T2.2 单测：SubAgentProfile 结构（AD-2/AD-3）+ AgentProfile.model 槽位与
 * 缺省继承（AD-6）+ config model 解析收束单点（F-14 红线）。
 *
 * - SubAgentProfile：kind=subagent-worker、全工具集（照抄 MainSessionProfile
 *   工具名清单）、single-shot、model undefined、SteerHooks 装配（send→steer）。
 * - resolveModelSlot：未声明 → 同引用透传完整对象（非按 id 重建，防 registry
 *   不含）；声明 "provider/id" → registry 解析；解析失败 fail-fast 报错含 id。
 * - resolveConfigModel：config.model 字符串 → 完整 Model 对象（K4：tmp home
 *   config 覆写，注入 fake 目录避免网络/真实 catalog 漂移）；缺失 fail-fast。
 */

/** 离线 fake 模型目录（同 tools-loop.test.ts 口径，无网络无真实 catalog）。 */
const fakeModel = {
  id: "model",
  name: "Fake Model",
  api: "anthropic-messages",
  provider: "fake",
  baseUrl: "http://localhost-unused",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 8192,
} as unknown as Model<any>;

const fakeModels = {
  getModel: (provider: string, id: string) => (provider === "fake" && id === "model" ? fakeModel : undefined),
  getModels: (provider: string) => (provider === "fake" ? [fakeModel] : []),
  streamSimple: () => {
    throw new Error("不应走到真实流");
  },
} as unknown as Models;

const otherModel = { ...fakeModel, id: "other" } as unknown as Model<any>;

describe("SubAgentProfile 结构（T2.2，AD-2/AD-3）", () => {
  test("kind/lifecycle/model 槽位：subagent-worker + single-shot + model undefined（缺省继承）", () => {
    expect(SubAgentProfile.kind).toBe("subagent-worker");
    expect(SubAgentProfile.lifecycle).toEqual({ mode: "single-shot" });
    expect(SubAgentProfile.model).toBeUndefined();
  });

  test("全工具集：Main 清单去编排四工具与 task_create 与 kg-update（D8 W-R6 写面收权）——plan 三工具随 Main 清单两域同构（main-session plan 批）", () => {
    // T2.3：Main 增 agent_spawn/agent_send/agent_status（编排回口）；SubAgent
    // 不 spawn 孙进程（单层编排）。T3r：Main 增动态族单 browser 工具；H-3：
    // SubAgent 经 wire 转发通道接入同一 daemon CDP 单例（P0-1 子进程不直连
    // 决策不变——RemoteBrowserPort 进程外实现，ownerId = instanceId）。
    // T3.3：两 profile 均增 kg/kg-update 双工具（查询面+落账面）；
    // D8 W-R6（2026-08-30 裁决）：SubAgent 摘 kg-update（写面收权——
    // supersede/createNode 改经 findings 文件申报）；豁免面
    // SubAgentKgWriterProfile（=本工具集 + kg-update）归其专测。
    // T1.4（AD-6①）：SubAgent 增 plan 三工具（实例工作台账全量配给）；
    // main-session plan 批起 Main 同含三名（两域同构——子进程 instanceId =
    // agent-N、主会话 instanceId = sessionId），三名随 Main 清单直传不再拼。
    // T2.4（AD-7/AD-2）：Main 增 task_create（chat 第二创建入口）——不进
    // SubAgent 生效集（批次 SubAgent 不能建任务，创建按宿主）。
    // D3：Main 增 task_report（chat 回流通用报告查询面）——不进 SubAgent
    // 生效集（批次面无查询其他任务报告职责）。
    expect(SubAgentProfile.tools).toEqual(
      MainSessionProfile.tools
        .filter((t) => !t.startsWith("agent_"))
        .filter((t) => !t.startsWith("coord_")) // U4：决策工具不进执行者生效集
        .filter((t) => !t.startsWith("task_")) // T2.4 task_create / D3 task_report：按宿主隔离
        .filter((t) => t !== "kg-update")
        .filter((t) => t !== "codemode") // codemode 批：JS 沙箱编排仅主会话
        .filter((t) => t !== "generate_image") // 多渠道生图批 v1：仅 main 声明（SubAgent 生图面下批）
        .filter((t) => t !== "display_image"), // 图片显示工具批：仅 main（主会话交互行为）
    );
    expect(SubAgentProfile.tools).toEqual([
      "bash",
      "read",
      "write",
      "edit",
      "edit-lines", // F4 接通批：行锚编辑随 Main 清单直传（两域同扩）
      "grep",
      "web_search",
      "web_fetch",
      "browser",
      "kg", // T3.3 只读查询面（W-R6：无 kg-update）
      "codegraph", // W1-B（R5/R7）：codegraph 只读工具（Main/SubAgent 两 profile 同挂）
      "todo_write",
      "todo_read",
      "permission_request", // 提权申请批：一次性沙箱外执行申请随 Main 清单直传（两域同扩；声明恒在注册面门控）
      "memory_search", // 批E 工具化：长期记忆只读语义检索随 Main 清单直传（两域同扩；主会话注册面按 isAvailable 广告门控，子进程恒注册降级兑底）
    ]);
  });

  test("hooks 装配 SteerHooks（send→steer 转投接线，AD-7⑤；T1 后为构造器引用声明）", () => {
    expect(SubAgentProfile.hooks.some((H) => H === SteerHooks)).toBe(true);
    // T8-M3 单源化回归：实例 name 派生自 static hookName（等值断言锁单源）
    expect(new SteerHooks().name).toBe(SteerHooks.hookName);
    expect(new MinimalHooks().name).toBe(MinimalHooks.hookName);
  });

  test("系统提示：单任务收敛 SOP + closure 协议（四字段结构——findings 已退役走文件）", () => {
    const p = SubAgentProfile.systemPrompt;
    expect(p).toContain("SubAgent");
    // closure 协议：四字段名（信封 findings 退役）+ 块标记 + done|failed
    for (const field of ["status", "summary", "reportPath", "taskId"]) {
      expect(p).toContain(field);
    }
    expect(p).toContain("CLOSURE");
    expect(p).toContain("done");
    expect(p).toContain("failed");
  });

  test("F3.0 报告落盘引导：HELIX_REPORT_PATH 传参说明 + reportPath 填该路径 + 与 T4.2 装配指引协同", () => {
    const p = SubAgentProfile.systemPrompt;
    // 报告落盘引导（T4.1）：路径从 env 读、报告写入该文件、closure reportPath 填该路径
    expect(p).toContain("HELIX_REPORT_PATH");
    expect(p).toContain("reportPath 填该路径");
    expect(p).toContain("透传"); // daemon 只透传不代写（不自建第二事实源预期）
    // T4.2 段库指引仍在（协同非冲突）：report 装配端指引段
    expect(p).toContain("任务收口装配指引");
    expect(p).toContain("findings");
  });

  test("AgentProfile.model 槽位既有 profile 不受影响（MainSessionProfile 无声明）", () => {
    expect(MainSessionProfile.model).toBeUndefined();
  });
});

describe("resolveModelSlot：模型槽位与缺省继承（T2.2，AD-6）", () => {
  test("未声明 → 同引用透传完整 Model 对象（非按 id 重建）", () => {
    const resolved = resolveModelSlot(undefined, fakeModel, fakeModels);
    expect(resolved).toBe(fakeModel); // 同引用：完整对象透传（F-14）
  });

  test("透传对象不在 registry 中也可用（按 id 重建会失败的对照场景）", () => {
    // base 是目录外的自定义对象（如测试注入/E 层构造）——继承不受 registry 限制
    const resolved = resolveModelSlot(undefined, otherModel, fakeModels);
    expect(resolved).toBe(otherModel);
  });

  test("声明 provider/id → registry 解析", () => {
    const resolved = resolveModelSlot("fake/model", otherModel, fakeModels);
    expect(resolved).toBe(fakeModel);
  });

  test("声明未知 id → fail-fast 报错含 id", () => {
    expect(() => resolveModelSlot("fake/unknown-id", otherModel, fakeModels)).toThrow(/fake\/unknown-id/);
  });
});

describe("resolveConfigModel：config model 解析收束单点（T2.2，F-14）", () => {
  const tmpDirs: string[] = [];

  test("config.model 字符串 → 完整 Model 对象（深度相等目录条目）", () => {
    const resolved = resolveConfigModel("fake/model", fakeModels);
    expect(resolved).toEqual(fakeModel);
  });

  test("K4：默认模型字符串（T2.3 迁 SQLite 后的组合根入参）→ resolveConfigModel 全链", () => {
    // T2.3（AD-2）：model 位不在 config.json——组合根从默认模型存储取字符串
    // （此处直接以字符串模拟 DefaultModelStore.current() 产物）→ 解析单点
    const defaultModelStr = "fake/model";
    const resolved = resolveConfigModel(defaultModelStr, fakeModels);
    expect(resolved).toEqual(fakeModel); // 完整对象（此后全链路透传，不再散落读字符串）
  });

  test("model 缺失/为空 → 中文 fail-fast", () => {
    expect(() => resolveConfigModel(undefined, fakeModels)).toThrow(/model/);
    expect(() => resolveConfigModel("", fakeModels)).toThrow(/model/);
    expect(() => resolveConfigModel("   ", fakeModels)).toThrow(/model/);
  });

  afterAll(() => {
    for (const d of tmpDirs) rmSyncWindowsSafe(d);
  });
});
