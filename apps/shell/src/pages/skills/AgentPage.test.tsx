// @vitest-environment jsdom
/**
 * 智能体页组件测试（M6 T4；TracePage.test.tsx 先例：vi.mock SessionContext，
 * 帧注入 = 捕获的订阅回调直接回放）。
 *
 * 机械判据：
 * ① 进页拉取：mount → agent.config.list（全 kind）+ requestModelConfig +
 *    requestAuthList（S3a 可用性过滤数据源）；list.result 双块 → 双卡片渲染
 *    （工具行含 snippet；技能行来源 chip + 诊断警示；模型下拉缺省项
 *    「跟随全局默认」+ catalog optgroup）；AppLayout 壳（S3a：页名进
 *    header 槽，ag-page/ag-head/页内 scanline 退役）；
 * ② 开关流：点击工具开关 → agent.config.set_enabled 命令（payload 四字段）→
 *    pending 态（开关禁用）→ applied 回执 + changed 广播（revision 递增）→
 *    重拉 list → 开关态翻转（事件驱动，非乐观更新）；
 * ③ skipped 回执：toast 呈现原因 + 在途清（开关回可用、态不翻转）；
 * ④ 模型槽位：下拉选模型 → set_enabled(model,true)；选缺省项 → clear
 *    （enabled=false）；changed 广播 → 重拉 → 下拉值随新块刷新；
 * ⑤ 模型下拉可用性口径（S3a，与 chat P-3 同一 filterAvailableModels）
 *    ——configured 过滤（未 configured provider 整组隐藏）+ 当前槽位模型
 *    兑底（provider 未 configured 仍保留）+ authLoaded=false 不过滤；
 * ⑥ a11y：开关 role=switch + aria-checked；下拉 label 关联。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CatalogModel, EventEnvelope, AgentStewardProfileGetResultPayload } from "@helix/protocol";
import { I18nProvider } from "@/shared/i18n";
import { ToastProvider } from "@/shared/ui/Toast";
import type { AgentConfigProfileBlock, AgentConfigSystemBlock } from "@helix/protocol";

const MAIN_BLOCK: AgentConfigProfileBlock = {
  profileKind: "main-session",
  tools: [
    { name: "bash", enabled: true, snippet: "在沙箱工作目录执行 shell 命令并返回输出" },
    { name: "grep", enabled: true, snippet: "跨文件正则检索并列出匹配行" },
    // server 级配置面批：MCP 命名空间工具行（渲染归 MCP 分组区，不进平铺工具组）
    { name: "fake__echo", enabled: true, snippet: "回声工具（MCP description 透传）" },
    { name: "fake__ping", enabled: true, snippet: "Pong" },
  ],
  mcpServers: [{ name: "fake", enabled: true, state: "running", toolCount: 2 }],
  skills: [
    {
      name: "hello-skill",
      description: "问候技能",
      filePath: "/home/dev/.helix/skills/hello-skill/SKILL.md",
      source: "user",
      audience: "agent",
      enabled: true,
    },
    {
      name: "ws-skill",
      description: "工作区技能",
      filePath: "/home/dev/.helix/skills/ws-skill/SKILL.md",
      source: "user",
      audience: "agent",
      enabled: false,
    },
    {
      // T5 builtin 第三源：内置技能行（不可禁用——开关恒禁用态）
      name: "web-access",
      description: "联网操作指引",
      filePath: "/daemon/resources/skills/web-access/SKILL.md",
      source: "builtin",
      audience: "agent",
      enabled: true,
    },
  ],
  diagnostics: [
    { code: "invalid_metadata", message: "SKILL.md 缺少 description", path: "/home/dev/.helix/skills/broken/SKILL.md", source: "user" },
  ],
  model: null,
  thinkingLevel: null, // v0.11 批内补登编译跟随（T1.3；UI 消费面归 T2.2）
};

const SUB_BLOCK: AgentConfigProfileBlock = {
  profileKind: "subagent-worker",
  tools: [{ name: "bash", enabled: true, snippet: "在沙箱工作目录执行 shell 命令并返回输出" }],
  skills: [],
  diagnostics: [],
  model: null,
  thinkingLevel: null, // v0.11 批内补登编译跟随（T1.3；UI 消费面归 T2.2）
};

/** 编排归位批：orchestrator 归位 system 只读块（声明全集 + 任务 SOP 注册表 + 只读 MCP 行）。 */
const ORCH_SYSTEM_BLOCK: AgentConfigSystemBlock = {
  profileKind: "orchestrator",
  tools: [
    { name: "agent_spawn", snippet: "指派 SubAgent 实例独立执行任务（并行委派，立即返回不等完成）", enabled: true },
    { name: "kg", snippet: "查询项目知识图谱（只读）", enabled: true },
    // MCP 命名空间工具行（渲染同构修复批 fixture：daemon 侧 MCP 声明面全开
    // 后系统块 tools 会携带——验证不进工具清单、进 MCP 分组区）
    { name: "shadcn__button", snippet: "shadcn button 组件装载", enabled: false },
    { name: "shadcn__dialog", snippet: "shadcn dialog 组件装载", enabled: false },
  ],
  // 任务 SOP 注册表纯展示行（无启停位——非「禁用」语义）
  skills: [
    {
      name: "code-review",
      description: "对项目代码做质量评审",
      filePath: "/daemon/resources/skills/task/code-review/SKILL.md",
      source: "builtin",
      audience: "task",
      enabled: false,
    },
  ],
  mcpServers: [{ name: "shadcn", enabled: false, state: "running", toolCount: 3 }],
  model: null,
  thinkingLevel: null,
};
const KGW_BLOCK: AgentConfigSystemBlock = {
  profileKind: "subagent-kg-writer",
  tools: [
    { name: "bash", snippet: "在沙箱工作目录执行 shell 命令并返回输出", enabled: true },
    { name: "kg-update", snippet: "知识图谱即时落账", enabled: true },
  ],
  // 系统派生块技能读面批：派生两块 = worker 生效技能集（audience=agent）
  skills: [
    {
      name: "web-access",
      description: "联网操作指引",
      filePath: "/daemon/resources/skills/agent/web-access/SKILL.md",
      source: "builtin",
      audience: "agent",
      enabled: true,
    }    ,
  ],
  pinnedTools: ["kg-update"],
};

const CATALOG: CatalogModel[] = [
  {
    id: "anthropic/claude-sonnet-4-5",
    providerId: "anthropic",
    contextWindow: 200_000,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    source: "builtin",
    reasoning: true, // v0.11 additive（thinking 批② 能力位）
    thinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "openai/gpt-5.2",
    providerId: "openai",
    contextWindow: 400_000,
    cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
    source: "builtin",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high"],
  },
];

interface SetEnabledCall {
  profileKind: "main-session" | "subagent-worker";
  resourceType: "tool" | "skill" | "model" | "thinking" | "mcp-server"; // mcp-server = server 级配置面批
  name: string;
  enabled: boolean;
}

const mock = {
  conn: "connected" as "connected" | "connecting" | "disconnected" | "error",
  revision: 0,
  catalog: null as CatalogModel[] | null,
  auth: {} as Record<string, { providerId: string; configured: boolean; verifyStatus: "unverified" }>,
  authLoaded: false,
  sentList: 0,
  sendOk: true,
  sentSetEnabled: [] as SetEnabledCall[],
  sentBasePromptGet: [] as string[],
  sentSkillContentGet: [] as string[],
  sentStewardProfileGet: 0,
  stewardSendOk: true,
  sentStewardSetConfig: [] as { enabled?: boolean; model?: string; thinking?: string }[],
  stewardSetConfigOk: true,
  listeners: [] as ((e: EventEnvelope) => void)[],
  mcpListeners: [] as ((e: EventEnvelope) => void)[],
  stewardListeners: [] as ((e: EventEnvelope) => void)[],
};
const requestModelConfig = vi.fn();
const requestAuthList = vi.fn();

vi.mock("@/entities/session/SessionContext", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/entities/session/SessionContext")>();
  return {
    ...orig,
    useSession: () => ({
      state: { conn: mock.conn, sessionId: null },
      topology: {
        active: { conn: mock.conn, sessionId: null },
        background: {},
        list: [],
        agentConfig: { revision: mock.revision },
        modelConfig: {
          catalog: mock.catalog === null ? null : { models: mock.catalog, refreshedAt: 1, source: "cache" as const, degraded: [] },
          auth: mock.auth,
          authLoaded: mock.authLoaded,
        },
      },
      requestModelConfig,
      requestAuthList,
      sendAgentConfigList: () => {
        mock.sentList += 1;
        return mock.sendOk;
      },
      sendAgentConfigSetEnabled: (call: SetEnabledCall) => {
        mock.sentSetEnabled.push(call);
        return mock.sendOk;
      },
      sendAgentBasePromptGet: (call: { profileKind: string }) => {
        mock.sentBasePromptGet.push(call.profileKind);
        return mock.sendOk;
      },
      sendAgentSkillContentGet: (call: { name: string }) => {
        mock.sentSkillContentGet.push(call.name);
        return mock.sendOk;
      },
      sendAgentStewardProfileGet: () => {
        mock.sentStewardProfileGet += 1;
        return mock.stewardSendOk;
      },
      sendStewardSetConfig: (patch: { enabled?: boolean; model?: string }) => {
        mock.sentStewardSetConfig.push(patch);
        return mock.stewardSetConfigOk;
      },
      subscribeStewardFrames: (cb: (e: EventEnvelope) => void) => {
        mock.stewardListeners.push(cb);
        return () => {
          mock.stewardListeners = mock.stewardListeners.filter((l) => l !== cb);
        };
      },
      subscribeAgentConfigFrames: (cb: (e: EventEnvelope) => void) => {
        mock.listeners.push(cb);
        return () => {
          mock.listeners = mock.listeners.filter((l) => l !== cb);
        };
      },
      subscribeMcpFrames: (cb: (e: EventEnvelope) => void) => {
        mock.mcpListeners.push(cb);
        return () => {
          mock.mcpListeners = mock.mcpListeners.filter((l) => l !== cb);
        };
      },
    }),
  };
});

import AgentPage from "./AgentPage";

// jsdom navigator.language 默认 en-US：钉 zh-CN（产品断言语言）
localStorage.setItem("helix-lang", "zh-CN");

function ui() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <AgentPage path="/skills" />
      </ToastProvider>
    </I18nProvider>,
  );
}

function feed(frame: EventEnvelope): void {
  for (const l of mock.listeners) l(frame);
}

function feedList(mainOver: Partial<AgentConfigProfileBlock> = {}, subOver: Partial<AgentConfigProfileBlock> = {}): void {
  feed({
    v: "0.14",
    sessionId: "__system__",
    channel: "agent",
    type: "agent.config.list.result",
    payload: {
      // mainAgent 绑定批：三可编辑块（main-game 空集形态——独立配置面零串扰的存在性锚）
      profiles: [
        { ...MAIN_BLOCK, ...mainOver },
        { profileKind: "main-game", tools: [], skills: [] },
        { ...SUB_BLOCK, ...subOver },
      ],
      system: [ORCH_SYSTEM_BLOCK, KGW_BLOCK],
    },
  } as EventEnvelope);
}

/** master-detail 选中（agent-roster 批）：点左栏行。 */
function selectAgent(kind: string): void {
  fireEvent.click(document.querySelector(`[data-agent-row="${kind}"]`)!);
}

function feedSetResult(payload: { status: "applied" } | { status: "skipped"; reason: string }): void {
  feed({
    v: "0.14",
    sessionId: "__system__",
    channel: "agent",
    type: "agent.config.set_enabled.result",
    payload,
  } as EventEnvelope);
}

function bumpRevision(rerender: (ui: React.ReactNode) => void): void {
  mock.revision += 1;
  rerender(
    <I18nProvider>
      <ToastProvider>
        <AgentPage path="/skills" />
      </ToastProvider>
    </I18nProvider>,
  );
}

describe("智能体页组件（M6 T4）", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.conn = "connected";
  });

  it("① 进页拉取 + AppLayout 壳 + master-detail：左栏两组分组/只读徽标；选中 main 后详情卡渲染", async () => {
    mock.catalog = CATALOG;
    const { rerender } = ui();
    // 进页：list（全 kind）+ 目录拉取 + auth.list（S3a 可用性过滤数据源）
    expect(mock.sentList).toBe(1);
    expect(requestModelConfig).toHaveBeenCalled();
    expect(requestAuthList).toHaveBeenCalled();
    // S3a AppLayout 壳：页名进 header 槽；自建壳/页内 scanline 退役；
    // 断言锚 data-agents-page 挂 main 内容根
    expect(document.querySelector(".app-layout")).toBeTruthy();
    expect(document.querySelector(".app-header .ag-title")!.textContent).toBe("智能体");
    expect(document.querySelector(".ag-page")).toBeNull();
    expect(document.querySelector(".ag-head")).toBeNull();
    expect(document.querySelectorAll(".scanline-overlay").length).toBe(0);
    act(() => feedList());
    // master-detail 默认选中 main-session（brief ④）：空态不渲染，main 详情卡直接在场
    expect(document.querySelector("[data-agents-empty]")).toBeNull();
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    // 左栏两组分组（可配置 / 系统派生）+ 五条目（task-worker 已撤）+ 只读组徽标
    expect(document.querySelector('[data-agent-group="editable"]')!.textContent).toBe("可配置");
    expect(document.querySelector('[data-agent-group="system"]')!.textContent).toBe("系统派生");
    expect(
      [...document.querySelectorAll("[data-agent-row]")].map((r) => r.getAttribute("data-agent-row")),
    ).toEqual(["main-session", "main-game", "subagent-worker", "orchestrator", "subagent-kg-writer", "subagent-code-reviewer", "steward"]);
    const roRows = document.querySelectorAll('[data-ro="true"]');
    expect(roRows).toHaveLength(4); // 编排归位批：系统三块（orchestrator 归位 + 派生两块）+ 管家公民权批：常驻服务条目
    expect(roRows[0]!.querySelector("[data-ro-badge]")!.textContent).toBe("只读");
    // 点已选中的 main 行（幂等）：详情卡仍在场
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    // 工具行：名称 + snippet + 开关（a11y role/aria-checked）
    const grepSwitch = document.querySelector('[data-switch="grep"]') as HTMLButtonElement;
    expect(grepSwitch.getAttribute("role")).toBe("switch");
    expect(grepSwitch.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector('[data-tool-row="bash"]')!.textContent).toContain(
      "在沙箱工作目录执行 shell 命令并返回输出",
    );
    // 技能行：来源 chip + 禁用态 aria-checked=false（ws-skill = 第二个 user 技能，project 层已删）
    expect(document.querySelector('[data-skill-row="hello-skill"] [data-source-chip]')!.textContent).toBe("user");
    expect(document.querySelector('[data-skill-row="ws-skill"] [data-source-chip]')!.textContent).toBe("user");
    expect(
      (document.querySelector('[data-switch="ws-skill"]') as HTMLButtonElement).getAttribute("aria-checked"),
    ).toBe("false");
    // builtin 组（T5）：「内置」组标签 + 来源 chip + 开关可点（播种制——可关可开）
    const builtinGroup = document.querySelector('[data-source-group="builtin"]')!;
    expect(builtinGroup).toBeTruthy();
    expect(builtinGroup.querySelector(".ag-src-label")!.textContent).toBe("内置");
    expect(document.querySelector('[data-skill-row="web-access"] [data-source-chip]')!.textContent).toBe("builtin");
    const builtinSwitch = document.querySelector('[data-switch="web-access"]') as HTMLButtonElement;
    expect(builtinSwitch.disabled).toBe(false); // 播种制：builtin 可关可开
    expect(builtinSwitch.getAttribute("aria-checked")).toBe("true");
    // 诊断警示（invalid_metadata + 文案 + 路径）
    const diag = document.querySelector("[data-diag-row]")!;
    expect(diag.textContent).toContain("invalid_metadata");
    expect(diag.textContent).toContain("SKILL.md 缺少 description");
    // 模型下拉：缺省项「跟随全局默认」+ provider optgroup
    const sel = document.getElementById("sel-model-main-session") as HTMLSelectElement;
    expect(sel).toBeTruthy();
    expect(sel.options[0]!.textContent).toBe("跟随全局默认");
    expect(sel.value).toBe(""); // 槽位未设
    expect(sel.querySelectorAll("optgroup").length).toBe(2);
    // 切到 sub → sub 详情卡（缺省项文案；T12 两级链语义：不再跟随会话）
    act(() => selectAgent("subagent-worker"));
    const subSel = document.getElementById("sel-model-subagent-worker") as HTMLSelectElement;
    expect(subSel).toBeTruthy();
    expect(subSel.options[0]!.textContent).toBe("跟随全局默认");
    // 两级关系说明注解在场
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-note="main"]')!.textContent).toContain("已手动切换的会话不受影响");
    act(() => selectAgent("subagent-worker"));
    expect(document.querySelector('[data-note="sub"]')!.textContent).toContain("运行中实例不受影响");
    void rerender;
  });

  it("①b 系统详情（agent-roster + R7 系统槽位批）：模型/推理槽位可配、工具集只读派生；恒在徽标；选中切换回可编辑卡", async () => {
    mock.catalog = CATALOG;
    ui();
    act(() => feedList());
    // 默认选中 main（brief ④）：ready 后 main 详情卡在场
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    // 显示同构终态：orchestrator 卡 = ProfileCard readOnly 形态（开关全渲染、置灰不可点；槽位可配）
    act(() => selectAgent("orchestrator"));
    const orchCard = document.querySelector('[data-agent-card="orchestrator"]')!;
    expect(orchCard).toBeTruthy();
    expect(orchCard.querySelector("[data-ro-badge]")!.textContent).toBe("工具只读"); // 只读徽标（提示性）
    expect(orchCard.querySelector("[data-derived-note]")).toBeNull();
    // 模型下拉缺省项 = 跟随全局默认（两级链文案；槽位型仍可写）
    const sel = orchCard.querySelector("select")! as HTMLSelectElement;
    expect(sel.options[0]!.textContent).toBe("跟随全局默认");
    expect(sel.disabled).toBe(false); // 槽位可配（唯一可写面）
    // 工具行：统一锚 + 开关在场但置灰（显示同构——不隐藏）
    expect(orchCard.querySelector('[data-tool-row="agent_spawn"]')!.textContent).toContain("并行委派");
    const orchToolSwitch = orchCard.querySelector('[data-switch="agent_spawn"]') as HTMLButtonElement;
    expect(orchToolSwitch.disabled).toBe(true); // readOnly 置灰
    expect(orchToolSwitch.getAttribute("aria-checked")).toBe("true");
    // 技能行：任务 SOP 行 + 任务 SOP 徽标 + 正文查看钮 + 开关置灰（enabled=false——kickoff 通道消费）
    expect(orchCard.querySelector('[data-skill-row="code-review"]')).not.toBeNull();
    expect(orchCard.querySelector('[data-skill-row="code-review"] [data-audience-chip="task"]')!.textContent).toContain("任务 SOP");
    expect(orchCard.querySelector('[data-skill-row="code-review"] [data-skill-content-toggle="code-review"]')).not.toBeNull();
    const sopSwitch = orchCard.querySelector('[data-switch="code-review"]') as HTMLButtonElement;
    expect(sopSwitch.disabled).toBe(true);
    expect(sopSwitch.getAttribute("aria-checked")).toBe("false");
    // MCP 面：server 组行 + 开关置灰（显示同构——不再只读专属行形态）
    expect(orchCard.querySelector('[data-mcp-server-row="shadcn"]')!.textContent).toContain("shadcn");
    const mcpSwitch = orchCard.querySelector('[data-switch="shadcn"]') as HTMLButtonElement;
    expect(mcpSwitch.disabled).toBe(true);
    expect(mcpSwitch.getAttribute("aria-checked")).toBe("false");
    // MCP 命名空间工具不进静态工具清单（__ 过滤）——全部归 MCP 分组区容器内
    const allToolRows = [...orchCard.querySelectorAll("[data-tool-row]")];
    const outsideMcp = allToolRows.filter((r) => r.closest("[data-mcp-server]") === null);
    expect(outsideMcp.every((r) => !r.getAttribute("data-tool-row")!.includes("__"))).toBe(true);
    // MCP 折叠批：展开后工具行才在 DOM（置灰断言仍在——readOnly 形态不变）
    act(() => fireEvent.click(orchCard.querySelector('[data-mcp-toggle="shadcn"]')!));
    const mcpToolSwitch = orchCard.querySelector('[data-switch="shadcn__button"]') as HTMLButtonElement;
    expect(mcpToolSwitch).not.toBeNull();
    expect(mcpToolSwitch.disabled).toBe(true);
    // kg-writer：kg-update 恒在徽标（声明面单源）+ 工具开关同样置灰
    act(() => selectAgent("subagent-kg-writer"));
    const kgwCard = document.querySelector('[data-agent-card="subagent-kg-writer"]')!;
    expect(kgwCard.querySelector('[data-tool-row="kg-update"] [data-pinned-chip]')!.textContent).toBe("恒在");
    expect(kgwCard.querySelector('[data-tool-row="bash"] [data-pinned-chip]')).toBeNull();
    const kgwToolSwitch = kgwCard.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    expect(kgwToolSwitch.disabled).toBe(true); // readOnly 置灰（统一开关在场）
    // kg-writer 技能开关：builtin 播种开 + 置灰
    const kgwSkillSwitch = kgwCard.querySelector('[data-switch="web-access"]') as HTMLButtonElement;
    expect(kgwSkillSwitch.getAttribute("aria-checked")).toBe("true"); // 播种五 kind 全开
    expect(kgwSkillSwitch.disabled).toBe(true);
    // 切回可编辑：开关恢复可点（同卡形态，仅 readOnly 差异）
    act(() => selectAgent("main-session"));
    const mainSwitch = document.querySelector('[data-agent-card="main-session"] [data-switch="grep"]') as HTMLButtonElement;
    expect(mainSwitch.disabled).toBe(false);
  });

  it("② 开关流：点击 → set_enabled 命令 → pending 禁用 → applied + changed → 重拉 → 态翻转", async () => {
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    const grepSwitch = document.querySelector('[data-switch="grep"]') as HTMLButtonElement;
    fireEvent.click(grepSwitch);
    // 命令 payload 四字段（关闭 grep）
    expect(mock.sentSetEnabled).toEqual([
      { profileKind: "main-session", resourceType: "tool", name: "grep", enabled: false },
    ]);
    // pending：开关禁用 + 态未翻转（事件驱动非乐观）
    expect(grepSwitch.disabled).toBe(true);
    expect(grepSwitch.getAttribute("aria-checked")).toBe("true");
    act(() => feedSetResult({ status: "applied" }));
    // changed 广播（revision 递增）→ 重拉
    const listBefore = mock.sentList;
    act(() => bumpRevision(view.rerender));
    act(() => feedList({ tools: MAIN_BLOCK.tools.map((t) => (t.name === "grep" ? { ...t, enabled: false } : t)) }));
    expect(mock.sentList).toBe(listBefore + 1);
    const fresh = document.querySelector('[data-switch="grep"]') as HTMLButtonElement;
    expect(fresh.getAttribute("aria-checked")).toBe("false");
    expect(fresh.disabled).toBe(false);
  });

  it("③ skipped 回执：toast 呈现原因 + 在途清（开关回可用、态不翻转）", async () => {
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    const bashSwitch = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    fireEvent.click(bashSwitch);
    expect(bashSwitch.disabled).toBe(true);
    act(() => feedSetResult({ status: "skipped", reason: "unknown-name" }));
    // toast：未生效 + 原因
    const toast = await screen.findByText(/未生效/);
    expect(toast.textContent).toContain("unknown-name");
    // 在途清：开关回可用，态保持旧值（skipped 不落库）
    const fresh = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    expect(fresh.disabled).toBe(false);
    expect(fresh.getAttribute("aria-checked")).toBe("true");
    void view;
  });

  it("③a 写在途期异步重拉（mcp.status.changed / revision）不清在途单飞（低危：list-result 全清）", () => {
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    const bashSwitch = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    fireEvent.click(bashSwitch);
    expect(bashSwitch.disabled).toBe(true); // 写面在途
    // 他处触发静默重拉（未收到 set_enabled 回执前）：不得提前解锁单飞
    act(() => feedList());
    const stillPending = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    expect(stillPending.disabled).toBe(true);
    // 回执 skipped 才收口（归因仍指向本次写面，不漏 toast）
    act(() => feedSetResult({ status: "skipped", reason: "audience-guard" }));
    const settled = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    expect(settled.disabled).toBe(false);
    void view;
  });

  it("③b set_enabled 在途收 connection.error → 定向清在途 + err toast（F5 批 #2）", async () => {
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    const bashSwitch = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    fireEvent.click(bashSwitch);
    expect(bashSwitch.disabled).toBe(true); // 写面在途（单飞锁）
    // daemon 失败回执走 connection.error（旧缺陷：匹配面不含 → pending 永不清）
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "notification",
        type: "connection.error",
        payload: { code: "command.invalid_payload", message: "disk readonly" },
      } as EventEnvelope),
    );
    const toast = await screen.findByText(/写入失败/);
    expect(toast.textContent).toContain("disk readonly");
    // 在途清：开关回可用，态保持旧值（失败不落库）
    const fresh = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    expect(fresh.disabled).toBe(false);
    expect(fresh.getAttribute("aria-checked")).toBe("true");
    void view;
  });

  it("③c 非写面在途的 connection.error 不消费（单飞门控——其他域错误不误清）", async () => {
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "notification",
        type: "connection.error",
        payload: { code: "task.not_found", message: "unrelated" },
      } as EventEnvelope),
    );
    // 无 toast、开关零影响
    expect(screen.queryByText(/写入失败/)).toBeNull();
    const bashSwitch = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    expect(bashSwitch.disabled).toBe(false);
    void view;
  });

  it("④ 模型槽位：选模型 → set(model,true)；选缺省 → clear(model,false)；changed 重拉后下拉刷新", async () => {
    mock.catalog = CATALOG;
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    const sel = document.getElementById("sel-model-main-session") as HTMLSelectElement;
    // 选模型 → set 槽位
    fireEvent.change(sel, { target: { value: "anthropic/claude-sonnet-4-5" } });
    expect(mock.sentSetEnabled).toEqual([
      { profileKind: "main-session", resourceType: "model", name: "anthropic/claude-sonnet-4-5", enabled: true },
    ]);
    // applied + changed → 重拉（槽位已设）
    act(() => feedSetResult({ status: "applied" }));
    act(() => bumpRevision(view.rerender));
    act(() => feedList({ model: "anthropic/claude-sonnet-4-5" }));
    const selFresh = document.getElementById("sel-model-main-session") as HTMLSelectElement;
    expect(selFresh.value).toBe("anthropic/claude-sonnet-4-5");
    // 选回缺省项 → clear 槽位
    fireEvent.change(selFresh, { target: { value: "" } });
    expect(mock.sentSetEnabled[1]).toEqual({
      profileKind: "main-session",
      resourceType: "model",
      name: "-",
      enabled: false,
    });
    void within;
  });

  it("⑤ 模型下拉可用性口径（S3a）：configured 过滤 + 当前槽位兑底 + authLoaded=false 不过滤", async () => {

    mock.catalog = CATALOG;
    mock.authLoaded = true;
    mock.auth = {
      anthropic: { providerId: "anthropic", configured: true, verifyStatus: "unverified" },
      openai: { providerId: "openai", configured: false, verifyStatus: "unverified" },
    };
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy();
    const sel = document.getElementById("sel-model-main-session") as HTMLSelectElement;
    // ① configured 过滤：anthropic 组在场，openai 组整体隐藏（子卡同步）
    expect(sel.querySelectorAll("optgroup").length).toBe(1);
    expect(sel.querySelector("optgroup")!.getAttribute("label")).toBe("anthropic");
    expect(sel.querySelectorAll("option[value='openai/gpt-5.2']").length).toBe(0);
    // 切 sub（同口径断言）
    act(() => selectAgent("subagent-worker"));
    const subSel = document.getElementById("sel-model-subagent-worker") as HTMLSelectElement;
    expect(subSel.querySelectorAll("option[value='openai/gpt-5.2']").length).toBe(0);
    act(() => selectAgent("main-session"));

    // ② 当前槽位兑底：agent 已配 openai 模型但 provider 未 configured → 仍可见
    act(() => feedList({ model: "openai/gpt-5.2" }));
    const selFresh = document.getElementById("sel-model-main-session") as HTMLSelectElement;
    expect(selFresh.querySelectorAll("option[value='openai/gpt-5.2']").length).toBe(1);
    expect(selFresh.value).toBe("openai/gpt-5.2");
    // 兑底只护当前项：未 configured 组回场仅因当前项，configured 组正常在场
    expect(selFresh.querySelectorAll("optgroup").length).toBe(2);

    // ③ authLoaded=false 不过滤（首帧未到不闪空列表）
    mock.authLoaded = false;
    act(() => view.rerender(
      <I18nProvider>
        <ToastProvider>
          <AgentPage path="/skills" />
        </ToastProvider>
      </I18nProvider>,
    ));
    act(() => feedList());
    const selNoAuth = document.getElementById("sel-model-main-session") as HTMLSelectElement;
    expect(selNoAuth.querySelectorAll("optgroup").length).toBe(2);
    expect(selNoAuth.querySelectorAll("option[value='openai/gpt-5.2']").length).toBe(1);
  });
});

// ── P-2 profile 推理级别字段（T2.2 落位 + T3 on/off 开关形态；test-design §2.6-2.7）──
/** 能力位三变体目录：六档（opus）/ 三档（gpt-5-mini）/ reasoning=false（qwen3-4b）。 */
const CAP_CATALOG: CatalogModel[] = [
  {
    id: "anthropic/claude-opus-4.1",
    providerId: "anthropic",
    contextWindow: 200_000,
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    source: "builtin",
    reasoning: true,
    thinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "openai/gpt-5-mini",
    providerId: "openai",
    contextWindow: 400_000,
    cost: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
    source: "builtin",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "local/qwen3-4b",
    providerId: "local",
    contextWindow: 32_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    source: "builtin",
    reasoning: false,
    thinkingLevels: [],
  },
];

function fieldOf(kind: string): HTMLElement {
  return document.querySelector(`[data-agent-card="${kind}"] .tl-field`) as HTMLElement;
}

describe("P-2 profile 推理级别字段（T2.2 落位 + T3 开关形态）", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.conn = "connected";
  });

  it("① 落位 + off 默认关：开关 off（停用状态词）+ 无滑块/无徽标/无说明行；挂载零写命令", async () => {
    mock.catalog = CAP_CATALOG;
    ui();
    act(() => feedList({ model: "anthropic/claude-opus-4.1" }, { model: "anthropic/claude-opus-4.1" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    const field = fieldOf("subagent-worker");
    // 落位：模型槽位（.ag-model）正下方
    expect(field.previousElementSibling!.className).toContain("ag-model");
    // label hud-label 族
    expect(field.querySelector(".hud-label")!.textContent).toBe("推理级别 · THINKING LEVEL");
    // 开关 off：语义化 role=switch + aria-checked=false + 状态词「停用」
    const sw = field.querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(sw.getAttribute("role")).toBe("switch");
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.querySelector(".ag-switch-state")!.textContent).toBe("停用");
    expect(sw.disabled).toBe(false); // 能力就绪可开
    // off 态：无滑块 / 无档位徽标 / 无说明行 / 无清除钮（off 由开关承担）
    expect(field.querySelector(".tl-track")).toBeNull();
    expect(field.querySelector(".tl-state")).toBeNull();
    expect(field.querySelector(".tl-note")).toBeNull();
    expect(field.querySelector(".tl-clear")).toBeNull();
    // 挂载零写命令
    expect(mock.sentSetEnabled).toEqual([]);
  });

  it("② 开 on：off → on 立即写中位档（六档 → medium）→ changed 重拉收口 on 态（徽标 + 滑块 + 启用）；选档通道跟随", async () => {
    mock.catalog = CAP_CATALOG;
    const view = ui();
    act(() => feedList({}, { model: "anthropic/claude-opus-4.1" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    // 开关 off → on：槽位空 → 立即写中位档（defaultLevelFor：六档 idx2 = medium）
    fireEvent.click(fieldOf("subagent-worker").querySelector('[data-switch="thinking"]')!);
    expect(mock.sentSetEnabled).toEqual([
      { profileKind: "subagent-worker", resourceType: "thinking", name: "medium", enabled: true },
    ]);
    // pending：开关禁用（写面单飞沿用；daemon 权威未收口前滑块不渲染）
    expect((fieldOf("subagent-worker").querySelector('[data-switch="thinking"]') as HTMLButtonElement).disabled).toBe(true);
    act(() => feedSetResult({ status: "applied" }));
    act(() => bumpRevision(view.rerender));
    act(() => feedList({}, { model: "anthropic/claude-opus-4.1", thinkingLevel: "medium" }));
    const f2 = fieldOf("subagent-worker");
    // on 态：开关 on（启用）+ accent 徽标 medium + 实 thumb + 滑块在场
    const sw2 = f2.querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(sw2.getAttribute("aria-checked")).toBe("true");
    expect(sw2.querySelector(".ag-switch-state")!.textContent).toBe("启用");
    expect(sw2.disabled).toBe(false);
    expect(f2.querySelector(".tl-state")!.textContent).toBe("medium");
    expect(f2.querySelector(".tl-state")!.classList.contains("set")).toBe(true);
    expect(f2.querySelector(".tl-thumb")!.classList.contains("ghost")).toBe(false);
    expect(f2.querySelector(".tl-track")!.getAttribute("aria-valuenow")).toBe("3"); // 六档 idx2
    // 点刻度 high（六档 idx3）→ set thinking 槽位（滑块选档通道沿用）
    fireEvent.click(f2.querySelector('[data-level="high"]')!);
    expect(mock.sentSetEnabled[1]).toEqual({
      profileKind: "subagent-worker",
      resourceType: "thinking",
      name: "high",
      enabled: true,
    });
  });

  it("③ on → off：开关 → clear 槽位（enabled=false）→ 重拉后回 off 态", async () => {
    mock.catalog = CAP_CATALOG;
    const view = ui();
    act(() => feedList({}, { model: "anthropic/claude-opus-4.1", thinkingLevel: "high" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    const field = fieldOf("subagent-worker");
    expect((field.querySelector('[data-switch="thinking"]') as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(field.querySelector('[data-switch="thinking"]')!);
    expect(mock.sentSetEnabled).toEqual([
      { profileKind: "subagent-worker", resourceType: "thinking", name: "-", enabled: false },
    ]);
    act(() => feedSetResult({ status: "applied" }));
    act(() => bumpRevision(view.rerender));
    act(() => feedList({}, { model: "anthropic/claude-opus-4.1", thinkingLevel: null }));
    const f2 = fieldOf("subagent-worker");
    const sw2 = f2.querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(sw2.getAttribute("aria-checked")).toBe("false");
    expect(sw2.disabled).toBe(false);
    expect(sw2.querySelector(".ag-switch-state")!.textContent).toBe("停用");
    expect(f2.querySelector(".tl-track")).toBeNull(); // 无滑块
    expect(f2.querySelector(".tl-state")).toBeNull(); // 无档位徽标
  });

  it("④ 能力位三变体：三档模型 on 态刻度数=3（无 OFF 注入）；reasoning=false → 开关 disabled + 已有配置保留不可改（滑块不渲染 + disabledNote）", async () => {
    mock.catalog = CAP_CATALOG;
    ui();
    // 三档模型 + configured：刻度数 = 3（能力位原样透传）
    act(() => feedList({}, { model: "openai/gpt-5-mini", thinkingLevel: "low" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    let field = fieldOf("subagent-worker");
    expect([...field.querySelectorAll(".tl-tick")].map((b) => b.getAttribute("data-level"))).toEqual([
      "low",
      "medium",
      "high",
    ]);
    // reasoning=false + 已有配置 high：开关 disabled + on + 配置保留不可改
    act(() => feedList({}, { model: "local/qwen3-4b", thinkingLevel: "high" }));
    field = fieldOf("subagent-worker");
    expect(field.classList.contains("disabled")).toBe(true);
    const sw = field.querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute("aria-checked")).toBe("true"); // 配置保留
    expect(field.querySelector(".tl-track")).toBeNull(); // 滑块不渲染（两态不叠加）
    expect(field.querySelector(".tl-state")!.textContent).toBe("high"); // 配置保留
    expect(field.querySelector(".tl-state")!.classList.contains("set")).toBe(true);
    expect(field.querySelector(".tl-note")!.textContent).toContain("不支持 reasoning");
    // reasoning=false + 未配置：开关 off + disabled
    act(() => feedList({}, { model: "local/qwen3-4b", thinkingLevel: null }));
    field = fieldOf("subagent-worker");
    const swU = field.querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(swU.disabled).toBe(true);
    expect(swU.getAttribute("aria-checked")).toBe("false");
    expect(field.querySelector(".tl-state")).toBeNull();
  });

  it("④b 能力位未判明（目录未达）：开关 disabled + capabilityLoading 提示位（与滑块互斥）", async () => {
    mock.catalog = null;
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    const field = fieldOf("subagent-worker");
    const sw = field.querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(field.querySelector(".tl-cap-loading")!.textContent).toContain("正在获取模型能力");
    expect(field.querySelector(".tl-track")).toBeNull();
  });

  it("⑤ 换模轻提示：已配 xhigh + 切三档模型 → 提示文案 + 配置值不改写 + 徽标仍示 xhigh", async () => {
    mock.catalog = CAP_CATALOG;
    ui();
    act(() => feedList({}, { model: "anthropic/claude-opus-4.1", thinkingLevel: "xhigh" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    // 槽位换三档模型（daemon 收口后的新块：配置值本体不动）
    act(() => feedList({}, { model: "openai/gpt-5-mini", thinkingLevel: "xhigh" }));
    const field = fieldOf("subagent-worker");
    const hint = field.querySelector(".tl-hint") as HTMLElement;
    expect(hint).not.toBeNull();
    expect(hint.textContent).toBe("xhigh → high（模型能力所限；spawn 解析时按能力过滤，配置值不丢）");
    // 配置值本体不改写：徽标仍 xhigh + 零写命令
    expect(field.querySelector(".tl-state")!.textContent).toBe("xhigh");
    expect(mock.sentSetEnabled).toEqual([]);
    // 滑块显示生效位 high（三档 idx2 → 100%）
    expect((field.querySelector(".tl-thumb") as HTMLElement).style.left).toBe("100%");
  });

  it("⑥ PEAK：configured 且生效 = 最高支持档 → 字段框体 .peak；非最高档不触发；off 态无框体不触发", async () => {
    mock.catalog = CAP_CATALOG;
    ui();
    act(() => feedList({}, { model: "openai/gpt-5-mini", thinkingLevel: "high" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    let field = fieldOf("subagent-worker");
    expect(field.querySelector(".tl-box")!.classList.contains("peak")).toBe(true);
    expect(field.querySelector(".tl-box .beam")).not.toBeNull();
    // 非最高档不触发
    act(() => feedList({}, { model: "openai/gpt-5-mini", thinkingLevel: "medium" }));
    field = fieldOf("subagent-worker");
    expect(field.querySelector(".tl-box")!.classList.contains("peak")).toBe(false);
    // off（槽位空）不触发：无框体无滑块（仅 configured 可触发）
    act(() => feedList({}, { model: "openai/gpt-5-mini", thinkingLevel: null }));
    field = fieldOf("subagent-worker");
    expect(field.querySelector(".tl-box")).toBeNull();
  });

  it("⑦ 负断言：on 态无 off 态残留（无 ghost thumb / 徽标示配置档）；四条 note 文案不渲染；无「关闭 reasoning」入口；原型标注不存在", async () => {
    mock.catalog = CAP_CATALOG;
    ui();
    act(() => feedList({}, { model: "anthropic/claude-opus-4.1", thinkingLevel: "high" }));
    expect(document.querySelector('[data-agent-card="main-session"]')).toBeTruthy(); // 默认选中 main（brief ④）
    act(() => selectAgent("subagent-worker"));
    const field = fieldOf("subagent-worker");
    // configured 态无 off 态残留（class / ghost thumb）
    expect(field.querySelector(".tl-thumb.ghost")).toBeNull();
    expect(field.querySelector(".tl-state")!.textContent).toBe("high");
    const all = document.body.textContent ?? "";
    // 四条 note 文案负断言（noteUnset×2 + noteConfigured×2）
    expect(all).not.toContain("回落兜底");
    expect(all).not.toContain("解析推理级别");
    expect(all).not.toContain("解析快照");
    expect(all).not.toContain("composer 会话覆盖");
    // 无「关闭 reasoning」类入口文案（off 由开关承担，非档位语义）
    expect(all).not.toContain("关闭 reasoning");
    expect(all).not.toContain("关闭推理");
    expect(all).not.toContain("turn off");
    // 原型标注剥离：无 data-proto-annotation 锚、无演示控制台文案
    expect(document.querySelector("[data-proto-annotation]")).toBeNull();
    expect(all).not.toContain("切换下方模型槽位即演示");
    expect(all).not.toContain("留空态（F2.1）");
  });
});

describe("base prompt 批：base 段系统提示词查看区", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.conn = "connected";
  });

  it("查看 → 懒查询命令 → 回执渲染全文；再点收起（零新命令）；系统派生 kind 同可观察", async () => {
    ui();
    act(() => feedList());
    // 默认选中 main-session：点「查看」→ 发 agent.base_prompt.get（懒查询）
    act(() => {
      fireEvent.click(document.querySelector('[data-base-prompt="main-session"] [data-base-prompt-toggle]')!);
    });
    expect(mock.sentBasePromptGet).toEqual(["main-session"]);
    // 回执（带 profileKind 回显）→ pre 渲染全文
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "agent",
        type: "agent.base_prompt.get.result",
        payload: { profileKind: "main-session", basePrompt: "BASE-MAIN-TEXT" },
      } as EventEnvelope),
    );
    expect(document.querySelector('[data-base-prompt="main-session"] [data-base-prompt-text]')?.textContent).toContain("BASE-MAIN-TEXT");
    // 已缓存再点 = 收起（本地开/关，零新命令）
    act(() => {
      fireEvent.click(document.querySelector('[data-base-prompt="main-session"] [data-base-prompt-toggle]')!);
    });
    expect(mock.sentBasePromptGet).toEqual(["main-session"]);
    expect(document.querySelector('[data-base-prompt="main-session"] [data-base-prompt-text]')).toBeNull();
    // 系统派生 kind 同可观察（写面只读≠读面拒绝）
    act(() => selectAgent("subagent-kg-writer"));
    act(() => {
      fireEvent.click(document.querySelector('[data-base-prompt="subagent-kg-writer"] [data-base-prompt-toggle]')!);
    });
    expect(mock.sentBasePromptGet).toEqual(["main-session", "subagent-kg-writer"]);
  });

  it("查看区渲染于工具组正上方（卡内槽位；比较文档序）", () => {
    ui();
    act(() => feedList());
    const bp = document.querySelector('[data-base-prompt="main-session"]')!;
    const firstToolRow = document.querySelector('[data-tool-row]')!;
    expect(bp).not.toBeNull();
    expect(firstToolRow).not.toBeNull();
    // Node.DOCUMENT_POSITION_FOLLOWING = 4：工具行在查看区之后
    expect(bp.compareDocumentPosition(firstToolRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("M48/M50 写面发送失败收口 + base prompt 断连重发", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.conn = "connected";
  });

  function rerenderWith(view: { rerender: (ui: React.ReactNode) => void }) {
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <AgentPage path="/skills" />
        </ToastProvider>
      </I18nProvider>,
    );
  }

  it("M48：onToggle 发送失败（send 返回 false）→ toggle-settled 收口 + err toast（可继续操作）", () => {
    ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    mock.sendOk = false;
    const grepSwitch = document.querySelector('[data-switch="grep"]') as HTMLButtonElement;
    fireEvent.click(grepSwitch);
    expect(mock.sentSetEnabled).toHaveLength(1);
    // 收口：开关回可用（pending 清）+ err toast（runList 先例同文案）
    expect(grepSwitch.disabled).toBe(false);
    expect(document.querySelector(".toast-zone")!.textContent).toContain("未连接 daemon");
    // 恢复后可再发（单飞未被死在途卡死）
    mock.sendOk = true;
    fireEvent.click(document.querySelector('[data-switch="grep"]')!);
    expect(mock.sentSetEnabled).toHaveLength(2);
  });

  it("M50：base prompt 在途回执随断连丢失 → 重连对 pending 且未缓存的 kind 重发", () => {
    const view = ui();
    act(() => feedList());
    fireEvent.click(document.querySelector('[data-base-prompt="main-session"] [data-base-prompt-toggle]')!);
    expect(mock.sentBasePromptGet).toEqual(["main-session"]);
    // 回执未达先断连 → 重连（mountedListRef 已置位）
    act(() => {
      mock.conn = "disconnected";
      rerenderWith(view);
    });
    act(() => {
      mock.conn = "connected";
      rerenderWith(view);
    });
    // 重发懒查询（查看钮不再永久 disabled 等死）
    expect(mock.sentBasePromptGet).toEqual(["main-session", "main-session"]);
    // 回执到达归位
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "agent",
        type: "agent.base_prompt.get.result",
        payload: { profileKind: "main-session", basePrompt: "BASE BODY" },
      } as EventEnvelope),
    );
    expect(document.querySelector('[data-base-prompt="main-session"] [data-base-prompt-text]')!.textContent).toContain("BASE BODY");
  });
});

describe("skill-content 批：skill 正文查看区（行内折叠懒查询）", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.sentSkillContentGet = [];
    mock.conn = "connected";
  });

  it("查看 → 懒查询命令 → 回执渲染全文；再点收起（零新命令）；同名跨行恰一展开", async () => {
    ui();
    act(() => feedList());
    // MAIN_BLOCK 含 hello-skill（user 层）：点行内「查看」→ 发 agent.skill_content.get
    act(() => {
      fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    });
    expect(mock.sentSkillContentGet).toEqual(["hello-skill"]);
    // 回执（带 name 回显）→ pre 渲染全文（含 frontmatter 原文）
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "agent",
        type: "agent.skill_content.get.result",
        payload: { name: "hello-skill", filePath: "/home/dev/.helix/skills/hello-skill/SKILL.md", content: "---\nname: hello-skill\n---\n\nSKILL-BODY-TEXT" },
      } as EventEnvelope),
    );
    expect(document.querySelector('[data-skill-content-text="hello-skill"]')?.textContent).toContain("SKILL-BODY-TEXT");
    // 已缓存再点 = 收起（本地开/关，零新命令）
    act(() => {
      fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    });
    expect(mock.sentSkillContentGet).toEqual(["hello-skill"]);
    expect(document.querySelector('[data-skill-content-text="hello-skill"]')).toBeNull();
  });

  it("builtin 行同可查看（不可禁用≠不可查看）；开关行内其他控件不干扰", async () => {
    ui();
    act(() => feedList());
    // builtin 源行（web-access）：开关禁用态但查看钮可用
    const toggle = document.querySelector('[data-skill-content-toggle="web-access"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    expect(toggle.disabled).toBe(false);
    act(() => {
      fireEvent.click(toggle);
    });
    expect(mock.sentSkillContentGet).toEqual(["web-access"]);
  });

  it("系统派生块技能行同可查看（系统派生块技能读面批）：orchestrator SOP 行懒查询 + 回执渲染全文", async () => {
    ui();
    act(() => feedList());
    // orchestrator 卡：任务 SOP 注册表行（audience=task）——点「查看」→ 按名发 agent.skill_content.get
    act(() => selectAgent("orchestrator"));
    act(() => {
      fireEvent.click(document.querySelector('[data-skill-content-toggle="code-review"]')!);
    });
    expect(mock.sentSkillContentGet).toEqual(["code-review"]);
    // 回执（按名回显，跨卡归位）→ pre 渲染 SOP 全文
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "agent",
        type: "agent.skill_content.get.result",
        payload: { name: "code-review", filePath: "/daemon/resources/skills/task/code-review/SKILL.md", content: "---\nname: code-review\n---\n\nSOP-BODY-TEXT" },
      } as EventEnvelope),
    );
    expect(document.querySelector('[data-skill-content-text="code-review"]')?.textContent).toContain("SOP-BODY-TEXT");
    // kg-writer 卡：派生技能行（audience=agent）同可查看（按名缓存跨卡共享——已拉名不重发）
    act(() => selectAgent("subagent-kg-writer"));
    expect(document.querySelector('[data-skill-row="web-access"]')).not.toBeNull();
  });
});

// ── server 级配置面批：MCP 服务分组区（组级开关 + 工具行归属 + 状态跟随） ──

describe("智能体页 MCP 服务分组区（server 级配置面）", () => {
  // 独立 describe 在外层 afterEach 作用域外——补同款清理（DOM cleanup + mock 复位）
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.conn = "connected";
    mock.listeners = [];
    mock.mcpListeners = [];
  });

  it("① server 行 + 组内工具行（去前缀）渲染；平铺工具组不再含 __ 名", async () => {
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-tool-row="bash"]')).not.toBeNull();
    // MCP 折叠批：缺省收起——工具行不渲染，组头（徽标+工具数+折叠钮）常在
    expect(document.querySelector('[data-mcp-server-row="fake"]')).not.toBeNull();
    expect(document.querySelector('[data-mcp-server-row="fake"] [data-mcp-state]')?.textContent).toBe("运行中");
    expect(document.querySelector('[data-tool-row="fake__echo"]')).toBeNull();
    const toggle = document.querySelector('[data-mcp-toggle="fake"]') as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // 组内工具行：data 属性用全名，显示名去前缀
    const echoRow = document.querySelector('[data-tool-row="fake__echo"]');
    expect(echoRow?.textContent).toContain("echo");
    expect(echoRow?.textContent).toContain("回声工具（MCP description 透传）");
    expect(echoRow?.textContent).not.toContain("fake__echo");
    expect(document.querySelector('[data-tool-row="fake__ping"]')).not.toBeNull();
    // 平铺工具组不含 MCP 名（bash/grep 之外无 __ 行——数据里 grep 在 fake__echo 前，检查 DOM 序：工具组内不出现 fake）
    const toolGroup = document.querySelectorAll('[data-tool-row]');
    expect([...toolGroup].filter((el) => el.getAttribute("data-tool-row")?.startsWith("fake__"))).toHaveLength(2); // 恰两行、均在 MCP 区
  });

  it("② 组级开关 → set_enabled resourceType=mcp-server + name=server 名；组内工具行开关照旧 tool 型", async () => {
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-mcp-server-row="fake"]')).not.toBeNull();
    fireEvent.click(document.querySelector('[data-mcp-server-row="fake"] [data-switch="fake"]')!);
    expect(mock.sentSetEnabled.at(-1)).toMatchObject({ profileKind: "main-session", resourceType: "mcp-server", name: "fake", enabled: false });
    // 单飞纪律：pending 非空全页开关禁用——skipped 回执定向清后再点工具行开关
    act(() => feedSetResult({ status: "skipped", reason: "test-clear" }));
    // MCP 折叠批：收起态下工具行不在 DOM——先展开再点（折叠与开关正交：收起也能组级启停）
    act(() => fireEvent.click(document.querySelector('[data-mcp-toggle="fake"]')!));
    fireEvent.click(document.querySelector('[data-tool-row="fake__ping"] [data-switch="fake__ping"]')!);
    expect(mock.sentSetEnabled.at(-1)).toMatchObject({ profileKind: "main-session", resourceType: "tool", name: "fake__ping", enabled: false });
  });

  it("③ server 关闭态：off 徽标；mcp.status.changed → 静默重拉（list 命令再发）", async () => {
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-mcp-server-row="fake"]')).not.toBeNull();
    const before = mock.sentList;
    act(() => feedList({ mcpServers: [{ name: "fake", enabled: false, state: "running", toolCount: 2 }] }));
    expect(document.querySelector('[data-mcp-server-off]')?.textContent).toBe("整组关闭");
    // mcp.status.changed（设置页增删 server / 状态翻转）→ 自动重拉配置读面
    act(() => {
      for (const l of mock.mcpListeners) {
        l({ v: "0.14", sessionId: "__system__", channel: "mcp", type: "mcp.status.changed", payload: { server: { name: "fake", state: "running" } } } as EventEnvelope);
      }
    });
    expect(mock.sentList).toBeGreaterThan(before);
  });

  it("④ 无 server kind：空态提示（不渲染分组行）", async () => {
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-tool-row="bash"]')).not.toBeNull();
    act(() => selectAgent("subagent-worker"));
    // SUB_BLOCK 无 mcpServers → 空态提示 + 无 server 行
    expect(document.querySelector("[data-mcp-empty]")?.textContent).toContain("未接入 MCP server");
    expect(document.querySelector('[data-mcp-server-row="fake"]')).toBeNull();
  });

  it("⑤ MCP 折叠批：缺省收起；展开/收起往返；展开态跨 kind 切换保留（同实例换 props 不重挂载）", async () => {
    ui();
    act(() => feedList());
    // 缺省收起（工具行多的痛点面）
    expect(document.querySelector('[data-tool-row="fake__echo"]')).toBeNull();
    // 展开 → 收起往返
    act(() => fireEvent.click(document.querySelector('[data-mcp-toggle="fake"]')!));
    expect(document.querySelector('[data-tool-row="fake__echo"]')).not.toBeNull();
    act(() => fireEvent.click(document.querySelector('[data-mcp-toggle="fake"]')!));
    expect(document.querySelector('[data-tool-row="fake__echo"]')).toBeNull();
    // 再展开后切 kind：ProfileCard 单实例换 props，本地折叠态自然保留
    act(() => fireEvent.click(document.querySelector('[data-mcp-toggle="fake"]')!));
    act(() => selectAgent("main-game"));
    expect(document.querySelector('[data-agent-card="main-game"]')).not.toBeNull();
    // main-game 卡无 fake server（MAIN_BLOCK_GAME 无 mcpServers）→ 空态；切回 main-session 仍展开
    act(() => selectAgent("main-session"));
    expect(document.querySelector('[data-agent-card="main-session"]')).not.toBeNull();
    expect(document.querySelector('[data-tool-row="fake__echo"]')).not.toBeNull();
  });
});

describe("code-review 族A：skill content 重连补发 + connection.error 尾缀归因", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.sentSkillContentGet = [];
    mock.conn = "connected";
  });

  /** conn 翻转重渲（上方 describe 局部 rerenderWith 同构——本 describe 自含）。 */
  function rerenderWithConn(view: { rerender: (ui: React.ReactNode) => void }) {
    view.rerender(
      <I18nProvider>
        <ToastProvider>
          <AgentPage path="/skills" />
        </ToastProvider>
      </I18nProvider>,
    );
  }

  it("skill content 在途回执随断连丢失 → 重连补发（M50 同构，查看钮不永锁）", () => {
    const view = ui();
    act(() => feedList());
    act(() => {
      fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    });
    expect(mock.sentSkillContentGet).toEqual(["hello-skill"]);
    // 回执未达先断连 → 重连（mountedListRef 已置位）
    act(() => {
      mock.conn = "disconnected";
      rerenderWithConn(view);
    });
    act(() => {
      mock.conn = "connected";
      rerenderWithConn(view);
    });
    // 现行红：重连补发只覆盖 basePromptPending——skillContentPending 未含（永挂）
    expect(mock.sentSkillContentGet).toEqual(["hello-skill", "hello-skill"]);
  });

  it("TR-145 尾缀归因：写面在途收他命令尾缀 connection.error 不清在途不误弹；本族尾缀才收口", async () => {
    const view = ui();
    act(() => feedList());
    act(() => selectAgent("main-session"));
    const bashSwitch = document.querySelector('[data-switch="bash"]') as HTMLButtonElement;
    fireEvent.click(bashSwitch);
    expect(bashSwitch.disabled).toBe(true); // 写面在途（单飞锁）
    // 他命令尾缀错误帧——现行红：无尾缀辨识，误清在途 + 误弹 toast
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "notification",
        type: "connection.error",
        payload: { code: "daemon.internal", message: "追踪查询失败（命令 trace.query）" },
      } as EventEnvelope),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/写入失败/)).toBeNull();
    expect((document.querySelector('[data-switch="bash"]') as HTMLButtonElement).disabled).toBe(true); // 在途保持
    // 本族尾缀帧 → 定向收口
    act(() =>
      feed({
        v: "0.14",
        sessionId: "__system__",
        channel: "notification",
        type: "connection.error",
        payload: { code: "daemon.internal", message: "写入被拒（命令 agent.config.set_enabled）" },
      } as EventEnvelope),
    );
    const toast = await screen.findByText(/写入失败/);
    expect(toast.textContent).toContain("写入被拒");
    expect((document.querySelector('[data-switch="bash"]') as HTMLButtonElement).disabled).toBe(false);
    void view;
  });
});

// ── 管家公民权批：左栏「常驻服务」分组 + 管家只读档案卡 ──────────────

/** 管家档案回执 fixture（payload 四字段——协议 agent.steward_profile.get.result 同构）。 */
const STEWARD_PROFILE_PAYLOAD = {
  systemPrompt:
    "你是 helix 的文本管家（Steward）——常驻的全局监控与对话助手，不是第二个有工作上下文的大脑。\n\n职责三分法：\n① 快问快答……",
  tools: [
    { name: "list_instances", description: "查询全部 agent 实例的状态清单（id、运行态、被指派任务、终态摘要）。" },
    { name: "list_tasks", description: "查询任务清单（标题、状态、进度、错误）。" },
    { name: "query_recent_work", description: "按时间范围查询近期工作（会话清单 + 任务清单）。" },
    { name: "propose_send", description: "提案向运行中的 agent 实例递话（写操作——仅提案）。" },
    { name: "deliver_to_session", description: "提案向指定会话投递用户输入（写操作——仅提案）。" },
    { name: "create_session", description: "提案创建新会话（写操作——仅提案）。" },
    { name: "spawn_review_task", description: "提案发起评审任务（写操作——仅提案）。" },
    { name: "steward_confirm", description: "确认闸放行（面板确认按钮原语——非 LLM 工具）。" },
  ],
  model: "deepseek/deepseek-v4-flash",
  thinking: null,
  currentModel: "deepseek/deepseek-v4-flash",
  currentThinking: null,
  kindLabel: "steward",
} as const;

function feedStewardProfile(over: Partial<AgentStewardProfileGetResultPayload> = {}): void {
  feed({
    v: "0.14",
    sessionId: "__system__",
    channel: "agent",
    type: "agent.steward_profile.get.result",
    payload: { ...STEWARD_PROFILE_PAYLOAD, ...over },
  } as EventEnvelope);
}

describe("管家公民权批 + 管家配置并轨批：常驻服务分组 + 管家档案卡（模型槽位可编辑）", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.sentStewardProfileGet = 0;
    mock.stewardSendOk = true;
    mock.sentStewardSetConfig = [];
    mock.stewardSetConfigOk = true;
    mock.stewardListeners = [];
    mock.conn = "connected";
  });

  it("① 左栏第三分组「常驻服务」+ 管家条目（kind=steward，常驻徽标非「只读」文案）", () => {
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-agent-group="resident"]')!.textContent).toBe("常驻服务");
    const row = document.querySelector('[data-agent-row="steward"]')!;
    expect(row).toBeTruthy();
    expect(row.querySelector(".ag-entry-name")!.textContent).toBe("管家");
    expect(row.querySelector(".ag-entry-kind")!.textContent).toBe("steward");
    expect(row.querySelector("[data-ro-badge]")!.textContent).toBe("常驻");
  });

  it("② 选中管家 → agent.steward_profile.get → 档案卡：常驻标注/模型选择器（现值选中）/八工具清单", () => {
    ui();
    act(() => feedList());
    act(() => selectAgent("steward"));
    // 选中即拉（读面单飞：在途防重复发）
    expect(mock.sentStewardProfileGet).toBe(1);
    // 回执 → 卡片渲染
    act(() => feedStewardProfile());
    const card = document.querySelector('[data-agent-card="steward"]')!;
    expect(card).toBeTruthy();
    // 卡头：标题 + kind chip + 常驻徽标
    expect(card.querySelector(".ag-card-title")!.textContent).toBe("管家");
    expect(card.querySelector("[data-kind-chip]")!.textContent).toBe("steward");
    // 常驻标注（「内嵌常驻 · WS 直通 · 不可派生」）
    expect(card.querySelector("[data-steward-residency]")!.textContent).toContain("内嵌常驻 · WS 直通 · 不可派生");
    // 模型槽位：可编辑选择器（与 kind 卡同形态；现值选中，兑底保留）
    const select = card.querySelector("[data-steward-model-select]") as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.value).toBe("deepseek/deepseek-v4-flash");
    // 模型用途一句话（用户裁决 2026-09-24：说明模型在什么环节使用，简短不冗余）
    expect(card.querySelector("[data-steward-model-note]")?.textContent).toContain("管家回复与长对话压缩摘要所用模型");
    // 八工具清单：名称 + 一句话描述
    const rows = [...card.querySelectorAll("[data-steward-tool-row]")];
    expect(rows.map((r) => r.getAttribute("data-steward-tool-row"))).toEqual(STEWARD_PROFILE_PAYLOAD.tools.map((t) => t.name));
    expect(card.querySelector('[data-steward-tool-row="steward_confirm"]')!.textContent).toContain("面板确认按钮原语");
    // 无启停开关（常驻定位——启停在设置页通用配置）；卡内唯一 switch =
    // 推理级别开关（UI 对齐批：P-2 同款字段与其他 kind 卡同构）
    expect(card.querySelectorAll('[role="switch"]').length).toBe(1);
    expect(card.querySelector('[data-switch="thinking"]')).toBeTruthy();
  });

  it("②b 模型选择：换值 → sendStewardSetConfig({model})（不乐观）；config.result 回执 → 档案重拉 → 新值回填", () => {
    mock.catalog = CATALOG;
    ui();
    act(() => feedList());
    act(() => selectAgent("steward"));
    act(() => feedStewardProfile());
    const select = document.querySelector("[data-steward-model-select]") as HTMLSelectElement;
    // 换值 → 写面单发（本地态不动，等回执链）
    act(() => {
      fireEvent.change(select, { target: { value: "openai/gpt-5.2" } });
    });
    expect(mock.sentStewardSetConfig).toEqual([{ model: "openai/gpt-5.2" }]);
    expect(mock.sentStewardProfileGet).toBe(1); // 未回执不重拉
    // config.result 回执 → 档案静默重拉 → 新回执回填 select 值
    act(() => {
      for (const l of mock.stewardListeners) {
        l({
          v: "0.14",
          sessionId: "__system__",
          channel: "steward",
          type: "steward.config.result",
          payload: { enabled: true, model: "openai/gpt-5.2" },
        } as EventEnvelope);
      }
    });
    expect(mock.sentStewardProfileGet).toBe(2);
    act(() => feedStewardProfile({ model: "openai/gpt-5.2" }));
    expect((document.querySelector("[data-steward-model-select]") as HTMLSelectElement).value).toBe("openai/gpt-5.2");
  });

  it("②c 推理级别字段（UI 对齐批）：P-2 同款开关 + 滑块——与其他 kind 卡同原子；换值/清除 → sendStewardSetConfig({thinking})", () => {
    mock.catalog = CATALOG;
    ui();
    act(() => feedList());
    act(() => selectAgent("steward"));
    // 当前模型 deepseek-v4-flash 不在 CATALOG（无能力位）→ 开关 disabled（P-2 既有语义）
    act(() => feedStewardProfile());
    const field = () => document.querySelector('[data-thinking-field="steward"]')!;
    const sw = () => field().querySelector('[data-switch="thinking"]') as HTMLButtonElement;
    expect(field()).not.toBeNull();
    expect(sw().disabled).toBe(true);
    // 切到目录内 reasoning 模型 + 已配 high → 开关 on + 滑块在场（刻度 = 能力位，无 off 刻度）
    act(() => feedStewardProfile({ model: "anthropic/claude-sonnet-4-5", thinking: "high" }));
    expect(sw().getAttribute("aria-checked")).toBe("true");
    const ticks = [...field().querySelectorAll(".tl-tick")].map((b) => b.getAttribute("data-level"));
    expect(ticks).toEqual(["low", "medium", "high"]);
    // 点刻度 low → 写面单发（不乐观；等回执链重拉）
    act(() => {
      fireEvent.click(field().querySelector('[data-level="low"]')!);
    });
    expect(mock.sentStewardSetConfig).toEqual([{ thinking: "low" }]);
    // 开关 off → 清除回模型默认 = 空串写面（P-2 onClear 通道）
    act(() => {
      fireEvent.click(sw());
    });
    expect(mock.sentStewardSetConfig).toEqual([{ thinking: "low" }, { thinking: "" }]);
  });

  it("③ prompt 折叠面板：默认收起显示首行摘要；展开全文；再点收起（零新命令）", () => {
    ui();
    act(() => feedList());
    act(() => selectAgent("steward"));
    act(() => feedStewardProfile());
    const card = document.querySelector('[data-agent-card="steward"]')!;
    // 收起态：首行摘要（任务描述首行）
    expect(card.querySelector("[data-steward-prompt-summary]")!.textContent).toContain(
      "你是 helix 的文本管家（Steward）",
    );
    expect(card.querySelector("[data-steward-prompt-text]")).toBeNull();
    // 展开：全文（含职责三分法段）
    act(() => {
      fireEvent.click(card.querySelector("[data-steward-prompt-toggle]")!);
    });
    expect(card.querySelector("[data-steward-prompt-text]")!.textContent).toContain("职责三分法");
    expect(card.querySelector("[data-steward-prompt-summary]")).toBeNull();
    // 再点收起（本地开/关，零新命令）
    act(() => {
      fireEvent.click(card.querySelector("[data-steward-prompt-toggle]")!);
    });
    expect(card.querySelector("[data-steward-prompt-text]")).toBeNull();
    expect(mock.sentStewardProfileGet).toBe(1);
  });

  it("④ 模型槽位未设（model=null）→ 未设置占位文案；重选缓存后静默重拉（重发送不闪骨架）", () => {
    ui();
    act(() => feedList());
    act(() => selectAgent("steward"));
    act(() => feedStewardProfile({ model: null }));
    const select = document.querySelector("[data-steward-model-select]") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(select.selectedOptions[0]?.textContent).toContain("未设置");
    // 切走再切回：重拉（模型槽位经写面可变——读面保持新鲜）但旧数据保持渲染
    act(() => selectAgent("main-session"));
    act(() => selectAgent("steward"));
    expect(mock.sentStewardProfileGet).toBe(2);
    expect(document.querySelector('[data-agent-card="steward"]')).toBeTruthy(); // 缓存渲染不闪骨架
    expect(document.querySelector("[data-steward-loading]")).toBeNull();
  });

  it("⑤ send 失败（未连接）→ 错误提示 + 重试钮（点击重发）", () => {
    mock.stewardSendOk = false;
    ui();
    act(() => feedList());
    act(() => selectAgent("steward"));
    const err = document.querySelector("[data-steward-error]")!;
    expect(err).toBeTruthy();
    expect(err.textContent).toContain("未连接");
    // 重试：send 恢复 → 重发 → 回执渲染
    mock.stewardSendOk = true;
    act(() => {
      fireEvent.click(err.querySelector("button")!);
    });
    expect(mock.sentStewardProfileGet).toBe(2);
    act(() => feedStewardProfile());
    expect(document.querySelector('[data-agent-card="steward"]')).toBeTruthy();
  });
});

describe("管家档案卡 i18n：en-US 双语断言", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mock.revision = 0;
    mock.catalog = null;
    mock.auth = {};
    mock.authLoaded = false;
    mock.sentList = 0;
    mock.sendOk = true;
    mock.sentSetEnabled = [];
    mock.sentBasePromptGet = [];
    mock.sentStewardProfileGet = 0;
    mock.stewardSendOk = true;
    mock.sentStewardSetConfig = [];
    mock.stewardSetConfigOk = true;
    mock.stewardListeners = [];
    mock.conn = "connected";
    // 还原产品断言语言 zh-CN（jsdom 默认 en-US——本 describe 前被钉为 zh）
    localStorage.setItem("helix-lang", "zh-CN");
  });

  it("en 文案：常驻服务分组 / 常驻标注 / 模型选择器现值（双语对齐）", () => {
    localStorage.setItem("helix-lang", "en-US");
    ui();
    act(() => feedList());
    expect(document.querySelector('[data-agent-group="resident"]')!.textContent).toBe("Resident services");
    act(() => selectAgent("steward"));
    act(() => feedStewardProfile());
    const card = document.querySelector('[data-agent-card="steward"]')!;
    expect(card.querySelector("[data-steward-residency]")!.textContent).toBe(
      "Embedded resident · WS direct · Not derivable",
    );
    expect((card.querySelector("[data-steward-model-select]") as HTMLSelectElement).value).toBe("deepseek/deepseek-v4-flash");
  });
});
