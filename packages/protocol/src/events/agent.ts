import type { EventFrame } from "../envelope";
import type { ClosureDto, ProfileKind, ReadableProfileKind, SystemProfileKind } from "../types/agent";
import type { McpServerRuntimeState } from "./mcp";
import type { TraceProfileSnapshot } from "../types/trace";

// ── v0.1 新增 payload：编排生命周期族（契约 protocol-v0.1.md §5.1；AD-7） ──

/** agent.spawned：spawn 工具秒回出卡（不等执行，AD-8 异步交付） */
export interface AgentSpawnedPayload {
  agentId: string;
  task: string;
  /**
   * profile 标识：**有意保持 string 透传**（不收窄 ProfileKind）——值来自
   * spawn 入参（agent_spawn 工具/WS 命令的自由串，daemon 调度层按
   * DEFAULT_PROFILE_KIND 兜底但不做封闭校验），且历史事件含已撤 kind
   * （task-worker 等）与自定义 profile 名，收窄会与实际 wire 值脱钩
   * （trace 回放/旧事件消费面）。封闭集面板见 types/agent.ts ProfileKind
   * （写面命令用，非本帧值域）。
   */
  profileKind: string;
  /** "provider/model-id"；未声明时缺省继承当前模型（AD-6） */
  model?: string;
  /**
   * spawn 锚（v0.3 新增，契约 v0.3 §1）：spawn 时刻聚合内最后一条 main/
   * compaction entry 的 id（无 → null = 流首）。与快照 instances 清单同源
   * 同值；缺省不携带 = 主实例。
   */
  anchorEntryId?: string | null;
}

/** agent.queued：超限 FIFO 入队（AD-7②）；position 随出队递减重发 */
export interface AgentQueuedPayload {
  agentId: string;
  position: number;
}

/** agent.started：出队/预算内直跑（卡片 running 态）；startedAtMs = 真实执行时长锚点（epoch ms） */
export interface AgentStartedPayload {
  agentId: string;
  startedAtMs: number;
}

/** agent.stalled：idle 超阈值无事件增量（AD-7④ 警示不自动杀；可再次发生，非状态迁移） */
export interface AgentStalledPayload {
  agentId: string;
  idleMs: number;
}

/** agent.completed：自然收口 done（closure 同源卡片/抽屉，AD-8） */
export interface AgentCompletedPayload {
  agentId: string;
  closure: ClosureDto;
}

/** agent.failed：崩溃/异常收口 failed（closure.status="failed"） */
export interface AgentFailedPayload {
  agentId: string;
  error: string;
  closure: ClosureDto;
}

/** agent.killed：用户 kill 收口（closure.status="failed"，lifecycle terminated） */
export interface AgentKilledPayload {
  agentId: string;
  closure: ClosureDto;
}

// ── park/resume 批新增 payload（设计稿 park-resume §5；additive 广播帧） ──

/** 挂起原因枚举：user=用户/主 agent 主动挂起；taskPause=任务暂停链（后续波次接线）。 */
export type ParkReasonDto = "user" | "taskPause";

/** agent.parked：实例挂起（非终态——不写 closure、不触发收口链；PARK 标记确认上行时广播） */
export interface AgentParkedPayload {
  agentId: string;
  reason: ParkReasonDto;
  /** 挂起时刻（ISO 8601）。 */
  parkedAt: string;
  /** PARK 标记摘要（progress/next；子进程上报，缺席不携带）。 */
  summary?: { progress: string; next: string };
}

/** agent.resumed：挂起实例恢复（预算内直恢复时广播；排队恢复空位后广播）。startedAtMs = 新段起点；elapsedMs = park 结算后的累计基线（挂起期不计）。 */
export interface AgentResumedPayload {
  agentId: string;
  startedAtMs: number;
  elapsedMs: number;
}

// ── v0.4 新增 payload：trace 命令族 + agent 执行上下文面（契约 v0.4 §1/§2/§3；iter-20260819-erio T2.1） ──

/**
 * agent.instantiated：实例化时刻 profile 快照落盘（AD-5；执行上下文卡数据源）。
 * **只落盘不广播**（AF-6：DtoMapper 无 case → default → null；协议登记供
 * trace.query 结果 payload 类型化与守护一致性）。
 */
export interface AgentInstantiatedPayload {
  instanceId: string;
  /** profile 标识：同 AgentSpawnedPayload 口径的 string 透传（落盘快照回放面，含历史/已撤 kind）。 */
  profileKind: string;
  /**
   * SubAgent spawn 解析的 thinkingLevel 快照（v0.11 新增，thinking 批④，
   * AD-4④）：自身 profile 槽位（无兜底——未配置 = 默认关，iter-20260823
   * 后续批补登改可选），spawn 时刻确定、trace 可复盘（AD-1 语义红线，
   * 与模型快照同构）。字符串透传（AD-2）。
   */
  thinkingLevel?: string;
  profileSnapshot: TraceProfileSnapshot;
}

/**
 * agent.model.changed：运行期换模的模型时间线落盘（AD-6；from/to 与
 * model.changed 广播帧 previous/model 同源同值）。**只落盘不广播**（同 AF-6）。
 */
export interface AgentModelChangedPayload {
  instanceId: string;
  /** 旧模型标识（"provider/model-id"）。 */
  from: string;
  /** 新模型标识。 */
  to: string;
}

// ── v0.6 新增 payload：agent.config 族（M6 T3 智能体配置页；契约 v0.6 §2） ──

/**
 * agent.config.list.result 块内 MCP server 行（server 级配置面批 additive）：
 * per-kind 的 server 级启停读面（差异行 key = server 名，resourceType=
 * "mcp-server"）——控制整组工具（含 deferred meta 工具）是否进入该 kind
 * 生效集；status 三字段 = 运行态透传（McpServerStatusDto 同源字段）。
 */
export interface AgentConfigMcpServerRow {
  /** server 名（mcp-server 差异行 key；工具命名空间前缀同名）。 */
  name: string;
  /** per-kind 启停（缺省无记录 = 启用；关闭 ⇒ 该 server 全部 `${name}__*` 工具含 meta 不进生效集）。 */
  enabled: boolean;
  /** 运行态（registry 现拍透传；connecting/running/error/stopped）。 */
  state: McpServerRuntimeState;
  /** 已发现工具数（running 时 ≥ 0；其它态缺席）。 */
  toolCount?: number;
  /** state="error" 时的最近错误说明。 */
  lastError?: string;
}

/**
 * agent.config.list.result 块：单 kind 三类资源配置现值。
 * tools/skills 含全集 + 启停态（缺省无记录 = 启用）；diagnostics = 扫描诊断
 * （坏文件上抛不炸）；model 槽位未设 = null（JSON 序列化面钉死 null 非
 * undefined——字段不丢）。tools 行 snippet = 一句话说明（daemon
 * ToolPromptSnippets 注册表同源，M6 T4 批内补登；注册表外名 = 空串；MCP
 * 工具行 = registry 发现的 description 透传）。mcpServers（server 级配置面
 * 批 additive）= 该 kind 准入面内的 MCP server 行——缺省不携带（旧 daemon
 * 兼容；零 server/未接 MCP 的 kind 恒缺省）。
 */
export interface AgentConfigProfileBlock {
  /** 配置单元 kind（本块 = 读面可配置块，取值以 types/agent.ts
   *  ReadableProfileKind 为单源；写面 kind 全集见同文件 ProfileKind
   *  ——编排主 agent 归位 SystemProfileKind 后不进本块）。 */
  profileKind: ReadableProfileKind;
  tools: ReadonlyArray<{ name: string; enabled: boolean; snippet: string }>;
  /** MCP server 行（server 级配置面批 additive；缺省不携带——零 server kind）。 */
  mcpServers?: ReadonlyArray<AgentConfigMcpServerRow>;
  skills: ReadonlyArray<{
    name: string;
    description: string;
    filePath: string;
    /** 来源层：user（~/.helix/skills）/ builtin（daemon 随仓 resources/skills，v0.8；project 层已删——单源管理裁决）。 */
    source: "user" | "builtin";
    /** 受众分类（提示词树形分层重构 additive）：agent = 行为技能（进技能清单）/ task = 任务类型 SOP（只进任务注册表与编排 kickoff）。 */
    audience: "agent" | "task";
    enabled: boolean;
  }>;
  /** 扫描诊断（code/message/path/source；SkillScanner 域形状同构）。 */
  diagnostics: ReadonlyArray<{ code: string; message: string; path: string; source: "user" | "builtin" }>;
  /** model 槽位现值（未设 = null）。 */
  model: string | null;
  /**
   * thinking 槽位现值（v0.11 批内补登，thinking 批 AD-6 配置资源扩维，
   * iter-20260823-6ps5 T1.3）：未配置 = null（同 model 槽位 JSON 面钉死
   * null 非 undefined）；已配置 = pi-ai ThinkingLevel 字符串透传（AD-2，
   * helix 不维护第二份档位枚举）。留空 = 未配置 → SubAgent 默认关
   *（无兜底，AD-1）。
   */
  thinkingLevel: string | null;
}

/** agent.config.list.result：配置读面回执（点对点；全局命令）。 */
export interface AgentConfigListResultPayload {
  /** 携带 profileKind 请求 = 单块；缺省 = 两块（main-session 在前，序固定）。 */
  profiles: readonly AgentConfigProfileBlock[];
  /**
   * 只读系统派生块（agent-roster 批 additive：可见不可编辑）：缺省全量请求
   * 时携带（orchestrator 在前序固定）；单 kind 过滤请求不携带。旧客户端
   * 可选字段不感知（零破坏）。
   */
  system?: readonly AgentConfigSystemBlock[];
}

/** 系统派生块工具行（终态：与可配块同构——透传自身 kind 清单带 enabled
 *  位；静态工具缺省开，独立差异行管控，不随 worker 联动）。 */
export interface AgentConfigSystemToolRow {
  name: string;
  /** 工具一句话说明（daemon ToolPromptSnippets 注册表同源；注册表外名 = 空串）。 */
  snippet: string;
  /** 启停位（透传同构：自身 kind 差异行缺省开；写面只读恒不可改——展示态）。 */
  enabled: boolean;
}

/** 系统派生块技能行（终态：与可配块同构——透传自身 kind 清单带 enabled
 *  位）。builtin 播种开、user 显式启用制关、task 层不播种且不可开。 */
export interface AgentConfigSystemSkillRow {
  name: string;
  description: string;
  filePath: string;
  /** 来源层：user / builtin（AgentConfigProfileBlock.skills 行同源；project 层已删）。 */
  source: "user" | "builtin";
  /** 受众分类：agent（领域能力）/ task（任务 SOP——kickoff 通道消费，
   *  仅 orchestrator 可见面携带）。 */
  audience: "agent" | "task";
  /** 启停位（透传同构；系统 kind 写面只读恒不可改——展示态）。 */
  enabled: boolean;
}

/**
 * agent.config.list.result 系统派生块（终态）：orchestrator / subagent-kg-writer
 * / subagent-code-reviewer 三块——与可配块同构透传（tools/skills/mcpServers
 * 行带 enabled 位，自身 kind 清单单源，独立配置不随 worker 联动）。唯一
 * 差异 = 写面只读：skills/tools/mcp 启停恒拒（connection.error
 * code=agent.config.read_only，连接保持），model/thinking 槽位可配。
 */
export interface AgentConfigSystemBlock {
  /** 系统 kind（写面仅槽位型放行；装配/读面与可配 kind 同构）。 */
  profileKind: SystemProfileKind;
  /** 工具清单（透传自身 kind catalog + 差异行；含 MCP 命名空间行——前端分组渲染）。 */
  tools: ReadonlyArray<AgentConfigSystemToolRow>;
  /**
   * 技能清单（透传自身 kind 可见面）：agent 受众全清单（builtin 播种开、
   * user 显式启用制关）；orchestrator 可见面另含 task 受众行（任务 SOP，
   * enabled 恒 false——消费通道在 kickoff，非启停面）。缺省不携带（旧
   * daemon 容忍，agent-config-model system 块 null 语义同构）。
   */
  skills?: ReadonlyArray<AgentConfigSystemSkillRow>;
  /**
   * MCP server 清单（同轨批：三系统块同构携带）：只读运行态行（enabled
   * 全源显式启用制默认 false + 写面只读恒不可开——未来启用仅需放开写面）。
   * 缺省不携带（零 server / 旧 daemon 容忍）。
   */
  mcpServers?: ReadonlyArray<AgentConfigMcpServerRow>;
  /** 派生面恒在工具（kg-writer = ["kg-update"]；orchestrator 不携带）。 */
  pinnedTools?: readonly string[];
  /**
   * 模型槽位现值（R7 系统槽位批 additive）：未配置 = null（跟随全局默认模型，
   * 两级链与可编辑 kind 同构——不联动 worker 槽位）。仅槽位型可写
   * （set_enabled resourceType=model）；tool/skill 启停写面对 system kind 恒拒。
   */
  model?: string | null;
  /**
   * thinking 槽位现值（R7 additive）：未配置 = null（跟随全局默认推理强度，
   * 未配全局 → 默认关）。同 model 仅槽位型可写。
   */
  thinkingLevel?: string | null;
}

/**
 * agent.config.changed：资源配置变更广播（daemon 级全局配置——信封
 * sessionId = SYSTEM_SESSION_ID，订阅无关全连接下发；skills/tools 同构，
 * model 型 name = 模型 id 或 null（clear））。
 */
export interface AgentConfigChangedPayload {
  /** 配置单元 kind（写面五值 ProfileKind：system kind 仅 model/thinking 槽位变更广播）。 */
  profileKind: ProfileKind;
  /** thinking = v0.11 批内补登（thinking 槽位，AD-6；与 model 同为槽位语义非启停）；mcp-server = server 级配置面批（per-kind server 启停差异行）。 */
  resourceType: "tool" | "skill" | "model" | "thinking" | "mcp-server";
  /** tools/skills/mcp-servers = 资源名（server 名）；model = 模型 id 或 null（clear）；thinking = 档位字符串或 null（clear）。 */
  name: string | null;
  /** tool/skill/mcp-server = 新启停态；model/thinking = true（槽位已设）/ false（槽位已清）。 */
  enabled: boolean;
}

/**
 * agent.config.set_enabled.result：启停写面回执（点对点；全局命令）。
 * skipped 的 reason 区分回执形态：unknown-name（tool/skill 名不在全集，
 * 不落库）/ unknown-model（model 型不在合并目录，ModelService.setModel
 * 先例）等。
 */
export type AgentConfigSetEnabledResultPayload =
  | { status: "applied" }
  | { status: "skipped"; reason: string };

/**
 * agent.base_prompt.get.result：base 段系统提示词读面回执（点对点；全局
 * 命令）。basePrompt = profile 静态声明 prompt 全文（三段组装第①段；
 * 工具/技能两段为运行期动态拼入不在本面——观察生效全量提示词走 trace
 * 快照面）。
 */
export interface AgentBasePromptGetResultPayload {
  profileKind: ProfileKind;
  basePrompt: string;
}

// ── v0.1 新增信封（契约 protocol-v0.1.md §5） ──

export interface AgentSpawnedEvent extends EventFrame<AgentSpawnedPayload> {
  channel?: "agent";
  type: "agent.spawned";
}
export interface AgentQueuedEvent extends EventFrame<AgentQueuedPayload> {
  channel?: "agent";
  type: "agent.queued";
}
export interface AgentStartedEvent extends EventFrame<AgentStartedPayload> {
  channel?: "agent";
  type: "agent.started";
}
export interface AgentStalledEvent extends EventFrame<AgentStalledPayload> {
  channel?: "agent";
  type: "agent.stalled";
}
export interface AgentCompletedEvent extends EventFrame<AgentCompletedPayload> {
  channel?: "agent";
  type: "agent.completed";
}
export interface AgentFailedEvent extends EventFrame<AgentFailedPayload> {
  channel?: "agent";
  type: "agent.failed";
}
export interface AgentKilledEvent extends EventFrame<AgentKilledPayload> {
  channel?: "agent";
  type: "agent.killed";
}

// ── park/resume 批新增信封（挂 agent 族广播帧） ──

/** agent.parked：实例挂起（非终态；卡片 parked 形态归后续波次，本批登记数据面） */
export interface AgentParkedEvent extends EventFrame<AgentParkedPayload> {
  channel?: "agent";
  type: "agent.parked";
}
/** agent.resumed：挂起实例恢复（同一实例同一会话从断点继续） */
export interface AgentResumedEvent extends EventFrame<AgentResumedPayload> {
  channel?: "agent";
  type: "agent.resumed";
}

// ── v0.4 新增信封（契约 v0.4；iter-20260819-erio T2.1） ──

/** agent.instantiated：实例化快照（只落盘不广播；登记供类型化/守护，AF-6） */
export interface AgentInstantiatedEvent extends EventFrame<AgentInstantiatedPayload> {
  channel?: "agent";
  type: "agent.instantiated";
}
/** agent.model.changed：模型时间线落盘事件（只落盘不广播；同上） */
export interface AgentModelChangedEvent extends EventFrame<AgentModelChangedPayload> {
  channel?: "agent";
  type: "agent.model.changed";
}

// ── v0.6 新增信封（M6 T3；agent.config 族——channel 挂 agent 族）──

/** agent.config.list.result：配置读面回执（点对点；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentConfigListResultEvent extends EventFrame<AgentConfigListResultPayload> {
  channel?: "agent";
  type: "agent.config.list.result";
}
/** agent.config.changed：配置变更广播（daemon 级全局；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentConfigChangedEvent extends EventFrame<AgentConfigChangedPayload> {
  channel?: "agent";
  type: "agent.config.changed";
}
/** agent.config.set_enabled.result：启停写面回执（点对点；全局命令）。 */
export interface AgentConfigSetEnabledResultEvent extends EventFrame<AgentConfigSetEnabledResultPayload> {
  channel?: "agent";
  type: "agent.config.set_enabled.result";
}

/** agent.base_prompt.get.result：base 段系统提示词读面回执（点对点；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentBasePromptGetResultEvent extends EventFrame<AgentBasePromptGetResultPayload> {
  channel?: "agent";
  type: "agent.base_prompt.get.result";
}

/** agent.skill_content.get.result 载荷：skill 正文读面回执（点对点）。 */
export interface AgentSkillContentGetResultPayload {
  /** 技能名（请求回显——多行并发展开时定向归位缓存）。 */
  name: string;
  /** SKILL.md 绝对路径（展示用；三源目录位置 = 来源层佐证）。 */
  filePath: string;
  /** SKILL.md 全文（含 frontmatter——用户可见的事实源原文）。 */
  content: string;
}

/** agent.skill_content.get.result：skill 正文读面回执（点对点；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentSkillContentGetResultEvent extends EventFrame<AgentSkillContentGetResultPayload> {
  channel?: "agent";
  type: "agent.skill_content.get.result";
}

/**
 * agent.skill.create.result 载荷：用户级技能创建写面回执（点对点）。
 *
 * 真判别联合（`status` 为判别位）：applied **必带** name、skipped **必带**
 * reason——条件字段不再全可选（拍平写法下「applied 却无 name」无编译期信号）。
 * 消费端窄化后按变体取字段，勿先判 status 再裸取可选字段。
 */
export type AgentSkillCreateResultPayload =
  | {
      status: "applied";
      /** 落盘目录名回显（applied 必带）。 */
      name: string;
    }
  | {
      status: "skipped";
      /** 不落盘；原因码：invalid-name（含路径穿越）/ missing-description /
       *  already-exists / bad-frontmatter。 */
      reason: string;
    };

/** agent.skill.create.result：用户级技能创建写面回执（点对点；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentSkillCreateResultEvent extends EventFrame<AgentSkillCreateResultPayload> {
  channel?: "agent";
  type: "agent.skill.create.result";
}

/**
 * agent.skill.remove.result 载荷：用户级技能删除写面回执（点对点；真判别
 * 联合同 create——applied 必带 name、skipped 必带 reason）。
 */
export type AgentSkillRemoveResultPayload =
  | {
      status: "applied";
      /** 已删除的目录名回显（applied 必带）。 */
      name: string;
    }
  | {
      status: "skipped";
      /** 不删除；原因码：not-found（扫描全集无同名 user 技能）/ builtin-immutable
       *  （builtin 层产品不可删改）/ invalid-name（名字不安全）/ dir-not-empty
       *  （目录含 SKILL.md 以外文件——用户手放物料，保守拒删人工处置）。 */
      reason: string;
    };

/** agent.skill.remove.result：用户级技能删除写面回执（点对点；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentSkillRemoveResultEvent extends EventFrame<AgentSkillRemoveResultPayload> {
  channel?: "agent";
  type: "agent.skill.remove.result";
}

// ── 管家公民权批：agent.steward_profile.get.result（管家只读档案回执）──

/**
 * agent.steward_profile.get.result 工具行：注册面工具清单（八工具——七
 * LLM 可见 + steward_confirm 面板原语；description 自述非 LLM 工具）。
 */
export interface AgentStewardProfileToolRow {
  /** 工具名（daemon ToolRegistry 注册面单源透传）。 */
  name: string;
  /** 一句话描述（工具声明元数据同源）。 */
  description: string;
}

/**
 * agent.steward_profile.get.result 载荷：管家只读档案回执（点对点）。纯
 * 导出面——零新状态（prompt 常量 / 注册面工具表 / KV 模型槽位三现有源）。
 */
export interface AgentStewardProfileGetResultPayload {
  /** 静态人格段全文（STEWARD_SYSTEM_PROMPT 单源；动态情景快照段运行期拼入不在本面）。 */
  systemPrompt: string;
  /** 注册面工具清单（含 hidden 面板原语——观测透明度 = 真实工具面）。 */
  tools: ReadonlyArray<AgentStewardProfileToolRow>;
  /** 模型槽位现值（KV steward.model；未设 = null——适配器默认，修改走设置页语音管家段）。 */
  model: string | null;
  /** 思考档默认层现值（运行期化批，additive：KV steward.thinking；null = 未设
   *  ——走模型默认；修改走 set_config {thinking}）。 */
  thinking: string | null;
  /** 引擎模型现值（运行期化批，additive：临时层观测——临时换模后 ≠ model）。 */
  currentModel: string | null;
  /** 引擎思考覆盖现值（运行期化批，additive：null = 无临时覆盖）。 */
  currentThinking: string | null;
  /** 档案 kind 标识（恒 "steward"——内嵌常驻服务，非 SubAgent profile kind）。 */
  kindLabel: "steward";
}

/** agent.steward_profile.get.result：管家只读档案回执（点对点；信封 sessionId = SYSTEM_SESSION_ID）。 */
export interface AgentStewardProfileGetResultEvent extends EventFrame<AgentStewardProfileGetResultPayload> {
  channel?: "agent";
  type: "agent.steward_profile.get.result";
}
