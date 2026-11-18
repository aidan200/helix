/**
 * 智能体页页面模型（M6 T4；AG-15 页面私有 reducer，trace-model 先例——
 * 不进 session store / dispatcher 注册表）。
 *
 * 状态模型：
 * - 读面四态互斥：idle（未拉）→ loading → ready / error；有数据时的静默
 *   重拉不降级回 loading（防闪烁，保 ready）；
 * - profiles：双 kind 块按 profileKind 归位（单 kind 响应只覆写该块）；
 * - system（agent-roster 批）：只读系统块按 kind 归位（orchestrator /
 *   subagent-kg-writer / subagent-code-reviewer；未携带不覆盖——旧 daemon 容忍）；
 * - selected（agent-roster 批）：master-detail 选中维（默认 main-session；
 *   重拉不清——选中是视图态非数据态，P-1/tasks 先例）；
 * - pending：写面在途行（key = kind:resourceType:name；model/thinking 槽位
 *   统一空名键——set/clear 同键单飞）。结果帧无请求回显（契约 §16.4），
 *   单飞纪律在页面侧（pending 非空不再发新写命令）；新鲜 list.result 到达
 *   全清（changed 广播 → 重拉收口），skipped 回执定向清。
 * 纯函数纪律（AG-14）：无 React / 无 IO / 无 Date.now。
 */
import type { AgentConfigProfileBlock, AgentConfigSystemBlock, AgentStewardProfileGetResultPayload } from "@helix/protocol";

/** profile kind 维（与协议 profileKind 字面量同源；task-worker 已撤；mainAgent
 * 绑定批扩第二主 kind main-game——可配置三 kind）。 */
export type AgentKind = "main-session" | "main-game" | "subagent-worker";

/** 只读系统三 kind（TR-125 独立装配：orchestrator/subagent-kg-writer/
 *  subagent-code-reviewer 各自 kind 装配——工具/技能面不继承 worker；唯一
 *  kind 差异 = 写面只读性，槽位可配、开关全渲染置灰）。 */
export type SystemAgentKind = "orchestrator" | "subagent-kg-writer" | "subagent-code-reviewer";

/** 写面 kind（可编辑三 kind + 系统三 kind 的槽位型写——R7/orchestrator 槽位先例）。 */
export type WritableKind = AgentKind | SystemAgentKind;

/** 列表/详情统一 id（master-detail 选中维）。 */
export type AgentId = AgentKind | SystemAgentKind;

/** 管家档案选中维（管家公民权批）：左栏第三分组「常驻服务」条目——管家
 *  不进 profile 注册表（daemon 内嵌常驻服务），独立于 AgentId 命名空间。 */
export type StewardId = "steward";

/** master-detail 选中全集（五 kind + 常驻服务管家条目）。 */
export type AgentSelection = AgentId | StewardId;

/** 可配置 kind 固定卡序（协议 list.result 缺省块序同构——两主 kind 相邻）。 */
export const AGENT_KINDS: readonly AgentKind[] = ["main-session", "main-game", "subagent-worker"];

/** 只读系统三 kind 固定序（协议 system 块序同构；orchestrator 在前）。 */
export const SYSTEM_AGENT_KINDS: readonly SystemAgentKind[] = ["orchestrator", "subagent-kg-writer", "subagent-code-reviewer"];

/** 系统三 kind 判别（SYSTEM_AGENT_KINDS 单源——AgentPage readOnly / ProfileCard
 *  isSystem 消费；新增系统 kind 只改 SYSTEM_AGENT_KINDS 一处，比较点零漂移）。 */
export function isSystemAgentKind(id: AgentId): id is SystemAgentKind {
  return (SYSTEM_AGENT_KINDS as readonly AgentId[]).includes(id);
}

/** 主会话 kind 判别（mainAgent 绑定批）：AGENT_KINDS 前缀双值——两主 kind
 *  可编辑 profile 块（AgentPage 详情归位 / ProfileCard block 取数分派）。 */
export function isMainAgentKind(id: AgentId): id is AgentKind {
  return id === "main-session" || id === "main-game";
}

export interface AgentPageState {
  /** 读面状态（idle → loading → ready / error 互斥；静默重拉保 ready） */
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  profiles: Readonly<Record<AgentKind, AgentConfigProfileBlock | null>>;
  /** 只读系统派生块（agent-roster 批；未携带 = null → 详情骨架态）。 */
  system: Readonly<Record<SystemAgentKind, AgentConfigSystemBlock | null>>;
  /** master-detail 选中（默认 main-session——brief ④；select-agent null 可达空态为防御位；重拉不清——选中是视图态非数据态）。 */
  selected: AgentSelection | null;
  /** 管家档案缓存（管家公民权批）：null = 未拉取（骨架态）。选中 steward
   *  即拉——含缓存后重选静默重拉（模型槽位经设置页可变，读面保持新鲜；
   *  prompt/工具面静态）。 */
  stewardProfile: AgentStewardProfileGetResultPayload | null;
  /** 管家档案在途（防重复发 + loading 态）。 */
  stewardProfilePending: boolean;
  /** 管家档案拉取失败原因（send false 时显示 + 重试；null = 无错误）。 */
  stewardProfileError: string | null;
  /** 写面在途行 key 集（单飞：结果帧无回显，页面侧保证同刻至多一条） */
  pending: ReadonlySet<string>;
  /**
   * base 段系统提示词缓存（base prompt 批）：kind → 已拉取全文；null =
   * 未拉取。静态数据（不随 toggle 变）——拉一次常驻，changed 重拉链不
   * 清（list-result 不覆写本面）。在途集合防重复发（结果帧带回显
   * profileKind，定向归位，无需单飞）。
   */
  basePrompts: Readonly<Record<AgentId, string | null>>;
  /** base prompt 懒查询在途 kind 集（按钮 loading 态 + 防重复发）。 */
  basePromptPending: ReadonlySet<AgentId>;
  /** base prompt 查看区展开 kind（恰一展开；null = 全收——视图态）。 */
  basePromptOpen: AgentId | null;
  /**
   * skill 正文缓存（skill-content 批）：技能名 → SKILL.md 全文；缺 key =
   * 未拉取。同名技能跨 kind 同文（同一 filePath），故缓存按名不按 kind。
   * 静态数据——拉一次常驻，changed 重拉链不清（user/project 层可编辑，
   * 重新展开已缓存名不自动刷新——与 base prompt 同语义）。
   */
  skillContents: Readonly<Record<string, string>>;
  /** skill 正文懒查询在途技能名集（按钮 loading 态 + 防重复发）。 */
  skillContentPending: ReadonlySet<string>;
  /** skill 正文查看区展开技能名（恰一展开；null = 全收——视图态）。 */
  skillContentOpen: string | null;
}

/** 写面资源维（协议收窄值：tool/skill/mcp-server 启停 + model/thinking 槽位；mcp-server = server 级配置面批，name = server 名）。 */
export type AgentWriteResource = "tool" | "skill" | "model" | "thinking" | "mcp-server";

/** 写面在途 key（model/thinking 槽位统一空名——set/clear 同键单飞）。 */
export function pendingKeyOf(
  kind: WritableKind,
  resourceType: AgentWriteResource,
  name: string,
): string {
  return `${kind}:${resourceType}:${resourceType === "model" || resourceType === "thinking" ? "" : name}`;
}

export function createAgentPageState(): AgentPageState {
  return {
    status: "idle",
    error: null,
    profiles: { "main-session": null, "main-game": null, "subagent-worker": null },
    system: { orchestrator: null, "subagent-kg-writer": null, "subagent-code-reviewer": null },
    selected: "main-session", // 默认选中 main-session（brief ④）
    pending: new Set<string>(),
    basePrompts: { "main-session": null, "main-game": null, "subagent-worker": null, orchestrator: null, "subagent-kg-writer": null, "subagent-code-reviewer": null },
    basePromptPending: new Set<AgentId>(),
    basePromptOpen: null,
    skillContents: {},
    skillContentPending: new Set<string>(),
    skillContentOpen: null,
    stewardProfile: null,
    stewardProfilePending: false,
    stewardProfileError: null,
  };
}

export type AgentPageAction =
  | { type: "list-started" }
  | {
      type: "list-result";
      profiles: readonly AgentConfigProfileBlock[];
      system?: readonly AgentConfigSystemBlock[];
      /** 在途写面 key（跨重拉保留标记）：异步 runList（mcp.status.changed /
       *  revision）在写在途期到达时，全清 pending 会提前解锁单飞——保留该键。 */
      inFlightKey?: string | null;
    }
  | { type: "list-failed"; reason: string }
  | { type: "select-agent"; id: AgentSelection | null }
  | { type: "toggle-started"; kind: WritableKind; resourceType: AgentWriteResource; name: string }
  | { type: "toggle-settled"; kind: WritableKind; resourceType: AgentWriteResource; name: string }
  | { type: "base-prompt-started"; kind: AgentId }
  | { type: "base-prompt-result"; kind: AgentId; basePrompt: string }
  | { type: "base-prompt-toggle"; kind: AgentId }
  | { type: "skill-content-started"; name: string }
  | { type: "skill-content-result"; name: string; content: string }
  | { type: "skill-content-toggle"; name: string }
  // 管家公民权批：档案读面三动作（started/result/failed）
  | { type: "steward-profile-started" }
  | { type: "steward-profile-result"; profile: AgentStewardProfileGetResultPayload }
  | { type: "steward-profile-failed"; reason: string };

function hasData(s: AgentPageState): boolean {
  return s.profiles["main-session"] !== null || s.profiles["main-game"] !== null || s.profiles["subagent-worker"] !== null;
}

export function agentPageReducer(s: AgentPageState, action: AgentPageAction): AgentPageState {
  switch (action.type) {
    case "list-started":
      // 有数据 = 静默重拉（防闪烁）；无数据 = 首拉 loading
      return hasData(s) ? s : { ...s, status: "loading" };
    case "list-result": {
      const profiles: Record<AgentKind, AgentConfigProfileBlock | null> = { ...s.profiles };
      for (const block of action.profiles) {
        if (
          block.profileKind === "main-session" ||
          block.profileKind === "main-game" || // mainAgent 绑定批：第二可编辑主 kind 归位
          block.profileKind === "subagent-worker"
        ) {
          profiles[block.profileKind] = block;
        }
      }
      // system 只读块（agent-roster 批 additive）：未携带 = 保持既有（旧
      // daemon / 单 kind 响应容忍——不闪空）；携带 = 按 kind 归位全量覆盖。
      let system = s.system;
      if (action.system !== undefined) {
        const next: Record<SystemAgentKind, AgentConfigSystemBlock | null> = { ...s.system };
        for (const block of action.system) {
          if (block.profileKind === "orchestrator" || block.profileKind === "subagent-kg-writer" || block.profileKind === "subagent-code-reviewer") {
            next[block.profileKind] = block;
          }
        }
        system = next;
      }
      // pending 收口：无在途写面 → 按新鲜数据全清（applied 的 relist 收口路径）；
      // 有在途写面 → 只保留该键（异步重拉到达不得提前解锁单飞/让 skipped 回执
      // 归因落空——code-review 低危）
      const inFlight = action.inFlightKey ?? null;
      const pending =
        inFlight !== null && s.pending.has(inFlight) ? new Set<string>([inFlight]) : new Set<string>();
      return { ...s, status: "ready", error: null, profiles, system, pending };
    }
    case "select-agent":
      return { ...s, selected: action.id };
    case "list-failed":
      return { ...s, status: hasData(s) ? s.status : "error", error: action.reason };
    case "toggle-started": {
      const pending = new Set(s.pending);
      pending.add(pendingKeyOf(action.kind, action.resourceType, action.name));
      return { ...s, pending };
    }
    case "toggle-settled": {
      const pending = new Set(s.pending);
      pending.delete(pendingKeyOf(action.kind, action.resourceType, action.name));
      return { ...s, pending };
    }
    case "base-prompt-started": {
      const basePromptPending = new Set(s.basePromptPending);
      basePromptPending.add(action.kind);
      return { ...s, basePromptPending, basePromptOpen: action.kind };
    }
    case "base-prompt-result": {
      const basePromptPending = new Set(s.basePromptPending);
      basePromptPending.delete(action.kind);
      return { ...s, basePromptPending, basePrompts: { ...s.basePrompts, [action.kind]: action.basePrompt } };
    }
    case "base-prompt-toggle":
      // 已缓存的折叠开/关（恰一展开；点同一卡 = 收起）
      return { ...s, basePromptOpen: s.basePromptOpen === action.kind ? null : action.kind };
    case "skill-content-started": {
      const skillContentPending = new Set(s.skillContentPending);
      skillContentPending.add(action.name);
      return { ...s, skillContentPending, skillContentOpen: action.name };
    }
    case "skill-content-result": {
      const skillContentPending = new Set(s.skillContentPending);
      skillContentPending.delete(action.name);
      return { ...s, skillContentPending, skillContents: { ...s.skillContents, [action.name]: action.content } };
    }
    case "skill-content-toggle":
      // 已缓存的折叠开/关（恰一展开；点同一行 = 收起）
      return { ...s, skillContentOpen: s.skillContentOpen === action.name ? null : action.name };
    case "steward-profile-started":
      return { ...s, stewardProfilePending: true, stewardProfileError: null };
    case "steward-profile-result":
      return { ...s, stewardProfilePending: false, stewardProfileError: null, stewardProfile: action.profile };
    case "steward-profile-failed":
      return { ...s, stewardProfilePending: false, stewardProfileError: action.reason };
  }
}

/** 读面视图（error 仅在无数据时可见——有数据保渲染不闪错误页）。 */
export function selectAgentPageView(s: AgentPageState): "idle" | "loading" | "error" | "ready" {
  if (s.status === "error" && hasData(s)) return "ready";
  return s.status;
}
