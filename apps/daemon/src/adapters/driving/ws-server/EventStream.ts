/**
 * EventStream —— EventPublisherPort 的 WS 实现（driving 侧实现 outbound 的
 * 标准形态，与 CLI 的 StdoutEventPublisher 同构；architecture.md §3.4）。
 * 组合根把本实例作为 fan-out 目标装配（WS 推送显式消费者，AD-3）。
 *
 * 领域事件 → 协议事件帧，按会话订阅路由推送（v0.2 AD-4：连接级订阅表，
 * 帧按信封 sessionId 分发——多连接可各订各的；v0.3：订阅表升级为
 * Map<sessionId, tier>，monitor 档按白名单在 push 一处过滤）；流式 delta →
 * chat.stream.delta / thinking.stream.delta。
 *
 * v0.2 统一信封（契约 A §1.2/§2）：EventStream 发出的帧全部章印
 * sessionId（事件侧来自 DomainEvent.sessionId；delta 侧来自 StreamDelta
 * .sessionId，缺省以组合根注入的 defaultSessionId 兜底）+ channel
 * （EVENT_CHANNELS 单点登记；delta 缺省通道 = chat）。
 *
 * 连接投影状态（adapter 层，非业务规则）：
 * - lastTurnId：领域 turn.completed 发布时聚合轮次已收口、事件不带 turnId，
 *   以最近 turn.started 追踪补齐协议帧的 turnId；
 * - toolStartedAt：tool.call.started → result 的 occurredAt 差值 = durationMs
 *   （协议 ToolCallEntryDto 要求，领域事件载荷未携带）；
 * - taskJobs/taskAll（task 批 §8.1）：连接级任务订阅表——task.changed 广播
 *   按订阅 jobId（或通配）过滤投递，断连清表（KgViewer 零推送口径不适用）。
 */
import type { EventPublisherPort, StreamDelta } from "../../../application/ports/outbound/EventPublisherPort";
import type { DomainEvent } from "../../../domain/events/DomainEvent";
import type {
  AgentConfigChangedEvent,
  AuthChangedEvent,
  AuthChangedPayload,
  ChatStreamDeltaEvent,
  EventEnvelope,
  ModelChangedEvent,
  SessionListChangedEvent,
  SessionPlanChangedEvent,
  SessionPlanChangedPayload,
  StewardFeedEvent,
  StewardMemoryWrittenEvent,
  StewardMemoryWrittenPayload,
  StewardFeedPayload,
  StewardNavigateEvent,
  StewardNavigatePayload,
  StewardActionCompletedEvent,
  StewardActionCompletedPayload,
  SurfaceActionEvent,
  SurfaceActionPayload,
  StewardNotifyEvent,
  StewardNotifyPayload,
  StewardHealthEvent,
  StewardHealthPayload,
  StewardActivityEvent,
  StewardActivityPayload,
  StewardProactiveEvent,
  StewardProactivePayload,
  StewardPendingSnapshotEvent,
  StewardPendingSnapshotPayload,
  TaskChangedEvent,
  ThinkingChangedEvent,
  ThinkingStreamDeltaEvent,
  McpStatusChangedEvent,
  McpStatusChangedPayload,
  VoiceBroadcastEvent,
  VoiceBroadcastPayload,
  WebStatusChangedEvent,
  WebStatusPayload,
  WorkspaceChangedEvent,
} from "@helix/protocol";
import { PROTOCOL_VERSION, SYSTEM_SESSION_ID } from "@helix/protocol";
import type { TaskStatus } from "@helix/protocol";
import { domainEventToEnvelope, diffChangedFrame, imagesOfEnvelope, sessionMetaDto, withEnvelopeImages } from "./DtoMapper";
import { isWireMainAttribution, WIRE_LEGACY_MAIN_ID } from "./EntryDtoMapper";
import type { SessionListChange } from "../../../application/ports/inbound/SessionDirectoryPort";
import { thumbnailImagesOf } from "../../../application/services/imageDownscale";

/** steward.notify 出口去重短窗（确认链路修复批⑥：同 key 重复在此窗内直接丢弃
 *  ——叠加感知服务限流（E-250 ≤4/h）之上，不替代）。 */
export const STEWARD_NOTIFY_DEDUP_WINDOW_MS = 60_000;

/** 去重窗键上限（防御无界——远超正常通知键量时 FIFO 淘汰）。 */
export const STEWARD_NOTIFY_DEDUP_KEYS_MAX = 64;

/** 单连接的协议帧发送端（WsServerAdapter 按连接构造，内含 readyState 守卫）。 */
export type FrameSender = (frame: EventEnvelope) => void;

/** steward.health 同态续报窗口（去残留修复）：同状态窗口内去重（降级风暴
 *  不刷帧）、届满同态续报（持续故障持续有证据，供 shell 徽标 TTL 续期）。
 *  必须小于 shell 侧徽标 TTL（useStewardHealth HEALTH_TTL_MS=60s）。 */
export const STEWARD_HEALTH_REEMIT_MS = 30_000;

export interface EventStreamDeps {
  /**
   * 缺省会话（v0.2 信封 sessionId 必发纪律的兜底）：生产侧 delta 未携带
   * sessionId 时以此盖章（组合根注入当前单会话 id；多会话起生产侧
   * 全量携带后本兜底退化为防御位）。
   */
  readonly defaultSessionId?: string;
  /**
   * agent.spawned 帧 spawn 锚查值（契约 v0.3 §1 规则②）：组合根接
   * SchedulerService.spawnAnchorOf（实例 spawn 时值内存携带）；返回值含 null
   * （流首有效锚），undefined = 未登记（帧不携带锚字段——旧组装点兼容）。
   */
  readonly spawnAnchorFor?: (instanceId: string) => string | null | undefined;
  /**
   * 会话主实例 id 查询（T10a kind 判别读面）：组合根接 backfill.mainInstanceIdFor
   * （registry 闭合后生效）；返回值注入 EventMapContext——条目级归属编码与
   * engine.error 抑制的判别基准；undefined = legacy "main" 判别兜底。
   */
  readonly mainInstanceIdFor?: (sessionId: string) => string | undefined;
  /** 时钟（确认链路修复批：steward.notify 60s 短窗去重的计时源；缺省 Date.now）。 */
  readonly clock?: () => number;
  /** 通知出口日志（语音闭环批 ⑤：steward.notify 发出 INFO / 去重丢弃 WARN
   *  ——排障盲区填堵；缺席 = 零日志不抛错，旧装配兼容）。 */
  readonly logger?: { info?(message: string): void; warn(message: string): void };
}

/** 单连接投影状态：会话订阅 tier 表 + v0.1 实例订阅表 + task 批连接级任务订阅表（§8.1）。 */
interface ConnProjection {
  /** 已订阅会话 → 档位（v0.3，契约 §2.1 连接级 Map 取代 v0.2 Set，Q-2b①：一会话一连接一档）。 */
  readonly sessionTiers: Map<string, SubscriptionTier>;
  /** agent.subscribe 登记的实例 id 集（契约 §8-1：v0.1 只记录不过滤）。 */
  readonly instances: Set<string>;
  /** task.subscribe 登记的 jobId 集（连接级订阅表，task 批 §8.1 机械定义）。 */
  readonly taskJobs: Set<string>;
  /** 无 jobId 订阅全部任务变更（通配档；断连清表随 detach）。 */
  taskAll: boolean;
  /** 语音播报批（V2 TTS）：播报订阅位（连接级闸门——true 时该连接收 voice.broadcast；断连随 detach 清位）。 */
  voiceSubscribed: boolean;
  /** 播报音色偏好（voice.subscribe 携带；缺省 = adapter 默认音色）。 */
  voicePref: string | undefined;
  /** 文本管家批（V2.5）：feed 订阅位（连接级闸门——true 时该连接收 steward.feed；断连随 detach 清位）。 */
  stewardSubscribed: boolean;
}

/** 订阅档位（契约 v0.3 §2.1，Q-2b②）：full = 全量（缺省既有语义）；monitor = 白名单 3 事件。 */
export type SubscriptionTier = "full" | "monitor";

/**
 * monitor 档白名单（Q-2a 消息档，契约 v0.3 §2.2 机械定义，**唯一出处**）：
 * monitor 档连接只放行以下 3 个 session 订阅面事件类型；过滤判定唯一位于
 * EventStream.push（不散落 service/DtoMapper/WsServerAdapter，TR-AD-23③）。
 */
export const MONITOR_TIER_EVENT_TYPES: ReadonlySet<string> = new Set([
  "chat.turn.started",
  "chat.turn.completed",
  "chat.message.completed",
]);

export class EventStream implements EventPublisherPort {
  private readonly connections = new Map<FrameSender, ConnProjection>();
  /** 多会话：轮次上下文按会话分仓（turn id 序号各会话独立递增）。 */
  private readonly lastTurnIds = new Map<string, string>();
  /**
   * 本轮最后一条 assistant 回复的单行化摘录（sessionId 键）——turn.completed
   * 帧注入用（流上投影：message.completed 流过时覆写，turn 收口即删；
   * 不落 domain_events，无第二事实源）。系统通知正文/后台预览等消费面用。
   */
  private readonly lastReplyExcerpts = new Map<string, string>();
  /** steward.notify 60s 短窗去重窗（key=title\u0000body → 上次发出时刻；
   *  确认链路修复批⑥——叠加在感知服务限流之上，不替代）。 */
  private readonly notifyDedupRecent = new Map<string, number>();
  /** 工具耗时上下文（起止差值）；键 `${sessionId}:${instanceId ?? "main"}:${toolCallId}`
   * （code-review M：并发 SubAgent 同会话 toolCallId 可重号——缺实例段互踩覆盖起点）。 */
  private readonly toolStartedAt = new Map<string, number>();

  constructor(private readonly deps: EventStreamDeps = {}) {}

  /**
   * 连接认证通过后注册。sessionId = 连接默认订阅的会话（v0 主会话默认订阅
   * 语义保持——握手 welcome 绑定的当前单会话）；缺省不订阅任何会话
   * （显式 session.subscribe 后才开始收帧）。
   */
  attach(sender: FrameSender, sessionId?: string): void {
    const sessionTiers = new Map<string, SubscriptionTier>();
    if (sessionId !== undefined) sessionTiers.set(sessionId, "full"); // 握手默认档 = full（既有语义不变）
    this.connections.set(sender, { sessionTiers, instances: new Set(), taskJobs: new Set(), taskAll: false, voiceSubscribed: false, voicePref: undefined, stewardSubscribed: false });
  }

  /** 连接关闭/断开后注销（tier 表随连接销毁即丢——daemon 不持跨连接状态，TR-AD-23③）。 */
  detach(sender: FrameSender): void {
    this.connections.delete(sender);
  }

  /**
   * session.subscribe（v0.2 AD-4 per-session 语义 + v0.3 档位）：连接订阅
   * 指定会话；tier 缺省 full（契约 §2.1）。重复 subscribe 换 tier = 幂等更新
   * （Map.set 覆盖语义天然幂等，不报错无副作用）。
   */
  subscribeSession(sender: FrameSender, sessionId: string, tier: SubscriptionTier = "full"): void {
    this.connections.get(sender)?.sessionTiers.set(sessionId, tier);
  }

  /** session.unsubscribe（定稿：对称 per-session 退订——见 WsServerAdapter）。 */
  unsubscribeSession(sender: FrameSender, sessionId: string): void {
    this.connections.get(sender)?.sessionTiers.delete(sessionId);
  }

  /**
   * agent.subscribe / agent.unsubscribe（契约 §4/§8-1 通路语义）：
   * 记录实例订阅表，不做事件过滤——全部事件广播携带 instanceId，前端按 id
   * 分流投影；按需过滤路由后续兑现。
   */
  subscribeInstance(sender: FrameSender, agentId: string): void {
    this.connections.get(sender)?.instances.add(agentId);
  }

  unsubscribeInstance(sender: FrameSender, agentId: string): void {
    this.connections.get(sender)?.instances.delete(agentId);
  }

  /**
   * task.subscribe / task.unsubscribe（task 批 §8.1 连接级订阅表，机械定义）：
   * subscribe 携带 jobId → 加入集合；缺省 → 通配全部任务变更。
   * unsubscribe 携带 jobId → 移除该订阅；缺省 → 清空订阅集与通配档
   *（对称语义）。断连清表（detach 随连接销毁）。sender 必须为 attach 注册
   * 的同一发送端（握手后 ws.data.sender）。
   */
  subscribeTask(sender: FrameSender, jobId?: string): void {
    const conn = this.connections.get(sender);
    if (conn === undefined) return;
    if (jobId === undefined) conn.taskAll = true;
    else conn.taskJobs.add(jobId);
  }

  unsubscribeTask(sender: FrameSender, jobId?: string): void {
    const conn = this.connections.get(sender);
    if (conn === undefined) return;
    if (jobId === undefined) {
      conn.taskAll = false;
      conn.taskJobs.clear();
    } else conn.taskJobs.delete(jobId);
  }

  // ── 语音播报批（V2 TTS）：连接级 voice 订阅闸门（task.subscribe 同构；断连随 detach 清位） ──

  /** voice.subscribe：登记播报订阅位 + 音色偏好（重复 subscribe 幂等覆盖）。 */
  subscribeVoice(sender: FrameSender, voice?: string): void {
    const conn = this.connections.get(sender);
    if (conn === undefined) return;
    conn.voiceSubscribed = true;
    conn.voicePref = voice;
  }

  /** voice.unsubscribe：清订阅位与偏好（对称语义）。 */
  unsubscribeVoice(sender: FrameSender): void {
    const conn = this.connections.get(sender);
    if (conn === undefined) return;
    conn.voiceSubscribed = false;
    conn.voicePref = undefined;
  }

  /** 闸门读面①：是否存在已订阅连接（BroadcastService money gate——零订阅 = 零合成）。 */
  hasVoiceSubscribers(): boolean {
    for (const conn of this.connections.values()) if (conn.voiceSubscribed) return true;
    return false;
  }

  /** 闸门读面②：当前音色偏好（最近一次 attach 的订阅连接携带；无偏好 = undefined）。 */
  voicePreference(): string | undefined {
    let pref: string | undefined;
    for (const conn of this.connections.values()) {
      if (conn.voiceSubscribed) pref = conn.voicePref;
    }
    return pref;
  }

  // ── 文本管家批（V2.5）：连接级 steward feed 订阅闸门（voice.subscribe 同构；断连随 detach 清位） ──

  /** steward.subscribe：feed 订阅位登记（幂等覆盖）。 */
  subscribeSteward(sender: FrameSender | null): void {
    if (sender === null) return;
    const conn = this.connections.get(sender);
    if (conn === undefined) return;
    conn.stewardSubscribed = true;
  }

  /** steward.unsubscribe：清订阅位（对称语义）。 */
  unsubscribeSteward(sender: FrameSender | null): void {
    if (sender === null) return;
    const conn = this.connections.get(sender);
    if (conn === undefined) return;
    conn.stewardSubscribed = false;
  }

  /** 闸门读面：是否存在已订阅连接（StewardService feed 闸门——零订阅 = 零推送）。 */
  hasStewardSubscribers(): boolean {
    for (const conn of this.connections.values()) if (conn.stewardSubscribed) return true;
    return false;
  }

  /** 观测面：某连接已登记订阅的实例 id 集（测试/诊断）。 */
  subscribedInstances(sender: FrameSender): readonly string[] {
    const conn = this.connections.get(sender);
    return conn ? [...conn.instances] : [];
  }

  /** 观测面：某连接已订阅的会话 id 集（测试/诊断）。 */
  subscribedSessions(sender: FrameSender): readonly string[] {
    const conn = this.connections.get(sender);
    return conn ? [...conn.sessionTiers.keys()] : [];
  }

  /**
   * 会话清单变化广播（AD-4，契约 B §2.1）：session.list_changed 系统
   * 级帧（sessionId = SYSTEM_SESSION_ID）发全部连接——清单是 daemon 级视图，
   * 与连接订阅集无关。
   */
  broadcastListChanged(change: SessionListChange): void {
    const frame: SessionListChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "session",
      type: "session.list_changed",
      payload: {
        kind: change.kind,
        ...(change.sessionId !== undefined ? { sessionId: change.sessionId } : {}),
        ...(change.session !== undefined ? { session: sessionMetaDto(change.session) } : {}),
      },
    };
    this.push(frame);
  }

  /**
   * model.changed 广播（AD-2，契约 C §2.1）：运行期换模生效通知——
   * channel=model，信封 sessionId = 目标会话（push 按 per-session 订阅路由：
   * 只有订阅该会话的连接收到）。
   */
  broadcastModelChanged(payload: { sessionId: string; model: string; previous: string; effective: "next-turn" }): void {
    const frame: ModelChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: payload.sessionId,
      channel: "model",
      type: "model.changed",
      payload: { ...payload },
    };
    this.push(frame);
  }

  /**
   * thinking.changed 广播（thinking 批①，契约 v0.11 §17.11；broadcastModelChanged
   * 同构）：运行期 thinking 覆盖生效通知——channel=thinking，信封 sessionId =
   * 目标会话（push 按 per-session 订阅路由）；payload = override/effective 双位。
   */
  broadcastThinkingChanged(payload: { sessionId: string; override: string | null; effective: string | null }): void {
    const frame: ThinkingChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: payload.sessionId,
      channel: "thinking",
      type: "thinking.changed",
      payload: { override: payload.override, effective: payload.effective },
    };
    this.push(frame);
  }

  /**
   * agent.config.changed 广播（v0.6）：资源配置变更通知——
   * daemon 级全局配置（信封 sessionId = SYSTEM_SESSION_ID → 全连接下发，
   * 与 broadcastListChanged 同构；订阅无关）。skills/tools 同构；model 型
   * name = 模型 id 或 null（clear）；thinking 型（v0.11 补登）name = 档位
   * 字符串或 null（clear）。
   */
  broadcastAgentConfigChanged(payload: {
    profileKind: "main-session" | "main-game" | "subagent-worker" | "orchestrator" | "subagent-kg-writer" | "subagent-code-reviewer"; // R7 扩四值；D5 第五值（task-worker 已撤）；mainAgent 绑定批第六值 main-game
    resourceType: "tool" | "skill" | "model" | "thinking" | "mcp-server"; // mcp-server = server 级配置面批（per-kind server 启停差异行）
    name: string | null;
    enabled: boolean;
  }): void {
    const frame: AgentConfigChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "agent",
      type: "agent.config.changed",
      payload: { ...payload },
    };
    this.push(frame);
  }

  /**
   * web.status.changed 广播（v0.7）：CDP 连接状态变更
   * 通知——daemon 级全局（信封 sessionId = SYSTEM_SESSION_ID → 全连接下发，
   * 与 broadcastAgentConfigChanged 同构；订阅无关）。payload 与
   * web.status.result 同形状含 tabs（组合根 onStatusChange 接线经
   * handlers/web.ts webStatusPayloadOf 组装喂入）。
   */
  broadcastWebStatusChanged(payload: WebStatusPayload): void {
    const frame: WebStatusChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "web",
      type: "web.status.changed",
      payload,
    };
    this.push(frame);
  }

  /**
   * mcp.status.changed 广播（mcp 批）：MCP server 状态迁移通知——
   * daemon 级全局（与 broadcastWebStatusChanged 同构；订阅无关）。
   * 单 server 粒度（组合根 McpRegistry.onStatusChange 接线喂入）。
   */
  broadcastMcpStatusChanged(payload: McpStatusChangedPayload): void {
    const frame: McpStatusChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "mcp",
      type: "mcp.status.changed",
      payload,
    };
    this.push(frame);
  }

  /**
   * auth.changed 广播（订阅登录批）：凭据变更通知（登录/登出/录入/删除后）
   * ——daemon 级全局（与 broadcastMcpStatusChanged 同构，订阅无关）。
   */
  broadcastAuthChanged(payload: AuthChangedPayload): void {
    const frame: AuthChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "model",
      type: "auth.changed",
      payload,
    };
    this.push(frame);
  }

  /**
   * workspace_changed 广播（W1 绑定闭环）：绑定变更通知——daemon 级
   * 全局（信封 sessionId = SYSTEM_SESSION_ID → 全连接下发，与
   * broadcastWebStatusChanged 同构；订阅无关）。open 成功/同 root 幂等
   * 重开均广播一次（前端各域刷新对齐依据）。
   */
  broadcastWorkspaceChanged(payload: { root: string }): void {
    const frame: WorkspaceChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "workspace",
      type: "workspace_changed",
      payload: { root: payload.root },
    };
    this.push(frame);
  }

  /**
   * session.plan.changed 广播（main-session plan 批）：主会话工作台账变更
   * 通知——channel=session，信封 sessionId = 台账归属会话（broadcastModelChanged
   * 同构：push 按 per-session 订阅路由，只有订阅该会话的连接收到）。触发面
   * = 主会话 plan 三工具执行成功（装配层包装发布，不入 WorkLedgerService）；
   * payload 由 sessionPlanPayloadOf 单源组装（plan 行 + ledger 计数摘要）。
   */
  broadcastPlanChanged(payload: SessionPlanChangedPayload): void {
    const frame: SessionPlanChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: payload.sessionId,
      channel: "session",
      type: "session.plan.changed",
      payload,
    };
    this.push(frame);
  }

  /**
   * task.changed 广播（task 批 O-7 逐迁移轻负载）：daemon 级全局帧（信封
   * sessionId = SYSTEM_SESSION_ID、channel = notification），但投递按连接级
   * 任务订阅表过滤（订阅该 jobId 或通配才收）——不经 push 的会话订阅路由
   *（任务无会话维），与 session 级广播分道。单连接异常不扩散（push 同口径）。
   * 触发面：生命周期命令成功（handlers/task.ts）；stage/batch 级迁移归编排
   * 侧 T2.2 经本通路。
   */
  broadcastTaskChanged(payload: {
    jobId: string;
    changed: "job" | "stage" | "batch" | "work_item";
    /** job 级新状态（值集 = 协议 TaskStatus 单源；批次/阶段级变更省略）。 */
    status?: TaskStatus;
    /** W2-D R13：job 终态同步提示（pending_sync 命中时随行——人读文案直渲，kg DTO summary 同规）。 */
    syncHint?: string;
  }): void {
    const frame: TaskChangedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "notification",
      type: "task.changed",
      payload: { ...payload },
    };
    this.fanout(frame, (conn) => conn.taskAll || conn.taskJobs.has(payload.jobId));
  }

  /**
   * voice.broadcast 广播（语音播报批 V2 TTS）：daemon 级全局帧（信封
   * sessionId = SYSTEM_SESSION_ID、channel = voice），但投递按连接级 voice
   * 订阅位过滤（voice.subscribe 登记才收）——task.changed 路由先例同构，
   * 不经 push 的会话订阅路由。单连接异常不扩散（push 同口径）。触发面 =
   * BroadcastService 合成完成（fanout voice-broadcast-bridge 链末端）。
   */
  broadcastVoice(payload: VoiceBroadcastPayload): void {
    const frame: VoiceBroadcastEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "voice",
      type: "voice.broadcast",
      payload,
    };
    this.fanout(frame, (conn) => conn.voiceSubscribed);
  }

  /**
   * steward.feed 广播（文本管家批 V2.5）：daemon 级全局帧（信封 sessionId =
   * SYSTEM_SESSION_ID、channel = steward），但投递按连接级 steward 订阅位
   * 过滤（steward.subscribe 登记才收）——broadcastVoice 路由先例同构，
   * 不经 push 的会话订阅路由。单连接异常不扩散（push 同口径）。触发面 =
   * StewardService.onDomainEvent（fanout steward-feed-bridge 链末端，模板
   * 直出不进 LLM——设计 §5.3 ①②层）。
   */
  broadcastStewardFeed(payload: StewardFeedPayload): void {
    const frame: StewardFeedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.feed",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /**
   * steward.memory_written 记忆落盘通知帧广播（管家记忆 B5 静默化）：daemon
   * 级全局帧（信封 sessionId = SYSTEM_SESSION_ID、channel = steward），投递
   * 按连接级 steward 订阅位过滤（broadcastStewardFeed 同闸门同构）。触发面
   * = remember 工具直写与自动沉淀管线（LLM 重写 → 两段查重 → 静默入库后
   * 广播）——UI 通知卡展示（无确认语义、无操作面）。
   */
  broadcastStewardMemoryWritten(payload: StewardMemoryWrittenPayload): void {
    const frame: StewardMemoryWrittenEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.memory_written",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /**
   * steward.navigate 页面切换指令帧广播（管家驾驶舱批）：daemon 级全局帧
   *（信封 sessionId = SYSTEM_SESSION_ID、channel = steward），投递按连接级
   * steward 订阅位过滤（broadcastStewardFeed 同闸门同构）。触发面 =
   * StewardService 确认闸执行体（deliver_to_session 投递成功 /
   * create_session 建成）——shell 收到后切到目标会话页（与侧栏点击同一路径）。
   */
  broadcastStewardNavigate(payload: StewardNavigatePayload): void {
    const frame: StewardNavigateEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.navigate",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /**
   * surface.action 统一动作指令帧下发（M0 表面协议地基批；D8 指令帧恒
   * 一种）：定向到具体已注册表面连接（SurfaceRegistry act 路由后点发——
   * 与 broadcastStewardNavigate 广播面正交）；单连接异常隔离（push 同口径）。
   */
  sendSurfaceAction(sender: FrameSender | null, payload: SurfaceActionPayload): void {
    if (sender === null) return;
    const frame: SurfaceActionEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "surface",
      type: "surface.action",
      payload,
    };
    try {
      sender(frame);
    } catch {
      // 发送失败由该连接自身的 close 流程收尾，此处隔离
    }
  }

  /**
   * steward.action.completed 执行回执帧广播（管家可靠性根修批）：daemon 级
   * 全局帧，投递按连接级 steward 订阅位过滤（broadcastStewardFeed 同闸门
   * 同构）。触发面 = StewardService 确认闸 TTL 作废（超时无人确认的卡栈
   * 同步收口——点对点回执只回发起 confirm 的连接，TTL 作废无发起方，
   * 广播是唯一交代面；多窗口卡栈同步顺带受益——E-206 G8 残项的部分缓解）。
   */
  broadcastStewardActionCompleted(payload: StewardActionCompletedPayload): void {
    const frame: StewardActionCompletedEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.action.completed",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /**
   * steward.notify 主动通知广播（管家感知批 M0.5）：daemon 级全局帧（信封
   * sessionId = SYSTEM_SESSION_ID、channel = "steward"），投递按连接级 steward
   * 订阅位过滤（broadcastStewardFeed 同闸门同构）。触发面 =
   * StewardPerceptionService 分诊器（激活态一次 LLM 双轨产物的呈现轨——
   * 通知预算限流后发出）。**事件帧非指令帧**（D8 通道治理）：告知 + 建议，
   * suggestions 按钮点按才动、写类动作仍过确认闸；呈现即焚不进对话上下文。
   * 确认链路修复批⑥：出口短窗去重——同 key（事件类型+标题+正文）60s 内
   * 重复直接丢弃（叠加限流之上；治事故「已送达后又弹两条失效投递通知」）。
   */
  broadcastStewardNotify(payload: StewardNotifyPayload): void {
    const now = this.deps.clock?.() ?? Date.now();
    const dedupKey = `${payload.title}\u0000${payload.body}`;
    const lastAt = this.notifyDedupRecent.get(dedupKey);
    if (lastAt !== undefined && now - lastAt < STEWARD_NOTIFY_DEDUP_WINDOW_MS) {
      // 语音闭环批 ⑤：去重丢弃可观测（事故排障盲区——双端行为零日志全靠猜）
      this.deps.logger?.warn(
        `steward.notify 去重丢弃：${payload.title}（seq=${payload.seq}——同 key ${Math.round((now - lastAt) / 1000)}s 内已发过）`,
      );
      return; // 短窗重复丢弃
    }
    // 先删后插刷新插入序（低危批）：Map.set 覆盖既有键**不移动插入位**——
    // 过窗重设的 key 若不重排，键量过 MAX 时淘汰的会是它（旧插入位），60s
    // 去重窗静默失效放行重复通知。删后插 = 真 LRU 序。
    this.notifyDedupRecent.delete(dedupKey);
    this.notifyDedupRecent.set(dedupKey, now);
    if (this.notifyDedupRecent.size > STEWARD_NOTIFY_DEDUP_KEYS_MAX) {
      const oldest = this.notifyDedupRecent.keys().next().value;
      if (oldest !== undefined) this.notifyDedupRecent.delete(oldest);
    }
    const frame: StewardNotifyEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.notify",
      payload,
    };
    const recipients = this.fanout(frame, (conn) => conn.stewardSubscribed);
    // 语音闭环批 ⑤：发出即打 INFO（title + seq + 投递连接数——通知行为可观测）
    this.deps.logger?.info?.(`steward.notify 发出：${payload.title}（seq=${payload.seq}，投递 ${recipients} 连接）`);
  }

  // ── 光球健康角标批：子系统健康状态帧（steward.health）──

  /** 各组件最近上报态（同态窗口去重——见 reportStewardHealth）。 */
  private readonly healthStatus = new Map<
    StewardHealthPayload["component"],
    { status: StewardHealthPayload["status"]; at: number }
  >();
  /** 健康帧序（连接内单调）。 */
  private healthSeq = 0;

  /**
   * steward.health 报告（光球健康角标批）：组件状态变化才广播（同态去重），
   * 与 feed 同订阅闸（stewardSubscribed 过滤）。触发面 = 判官降级/恢复
   * （StewardService judgeOrFallback onDegraded）、TTS 合成失败/恢复
   * （handlers/voice.ts 回执与流式帧咽喉）、LLM run 失败/恢复（finishRun）。
   */
  reportStewardHealth(
    component: StewardHealthPayload["component"],
    status: StewardHealthPayload["status"],
    reason?: string,
  ): void {
    const now = this.deps.clock?.() ?? Date.now();
    const prev = this.healthStatus.get(component);
    // 同态窗口去重（去残留修复）：同状态窗口内只报一次，窗口届满同态续报
    //（持续故障持续有证据——徽标 TTL 续期）；状态变化立即报
    if (prev !== undefined && prev.status === status && now - prev.at < STEWARD_HEALTH_REEMIT_MS) return;
    this.healthStatus.set(component, { status, at: now });
    const payload: StewardHealthPayload = {
      component,
      status,
      seq: (this.healthSeq += 1),
      ...(reason !== undefined && reason !== "" ? { reason: reason.slice(0, 60) } : {}),
    };
    const frame: StewardHealthEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.health",
      payload,
    };
    const recipients = this.fanout(frame, (conn) => conn.stewardSubscribed);
    this.deps.logger?.info?.(`steward.health：${component} → ${status}${reason === undefined ? "" : `（${reason.slice(0, 60)}）`}，投递 ${recipients} 连接`);
  }

  /**
   * steward.proactive 对话内主动汇报实时广播（M3-a 批——CAND-601 闭环）：
   * daemon 级全局帧（信封 sessionId = SYSTEM_SESSION_ID、channel = "steward"），
   * 投递按连接级 steward 订阅位过滤（feed/notify 同闸门同构）。触发面 =
   * StewardService.reportProactive（激活态主动环投递——工作记忆 assistant
   * 记录与实时帧双写：开着的面板实时冒条目，重开面板由 history 回放同源
   * 再现）。**事件帧非指令帧**（与 notify 同通道治理）：告知 + 建议点按
   * 才动；不进对话上下文不占通知预算（对话内汇报与 notify 预算分轨）。
   */
  broadcastStewardProactive(payload: StewardProactivePayload): void {
    const frame: StewardProactiveEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.proactive",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /**
   * steward.activity 实时活动条目广播（M3-d1 感知兑现批）：daemon 级全局帧
   * （信封 sessionId = SYSTEM_SESSION_ID、channel = "steward"），投递按连接级
   * steward 订阅位过滤（feed/notify/proactive 同闸门同构）。触发面 =
   * StewardActivityService.recordRingEntry/recordNotify（活动账落账即发——
   * ring 六类条目沉淀 + notify 记账同源）。**事件帧非指令帧**（与 notify 同
   * 通道治理）：时间线呈现面实时冒条目，零播报零语音（TR-250 纯视觉零语音）。
   */
  broadcastStewardActivity(payload: StewardActivityPayload): void {
    const frame: StewardActivityEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.activity",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /**
   * steward.pending.snapshot 在途确认卡快照广播（确认链路修复批；E-206
   * 预留帧位落地）：daemon 级全局帧，投递按连接级 steward 订阅位过滤。
   * 触发面 = daemon 启动清场（组合根）——通常零在册连接；主要清场路径是
   * sendStewardPendingSnapshot 订阅对账（跨重启 shell 重连即收空集撤旧卡）。
   */
  broadcastStewardPendingSnapshot(payload: StewardPendingSnapshotPayload): void {
    const frame: StewardPendingSnapshotEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.pending.snapshot",
      payload,
    };
    this.fanout(frame, (conn) => conn.stewardSubscribed);
  }

  /** steward.pending.snapshot 点对点回发（steward.subscribe 受理即对账——
   *  非空集 = 增量对账：不在册的卡已失效应撤；空集 = 清场指令）。 */
  sendStewardPendingSnapshot(sender: FrameSender | null, payload: StewardPendingSnapshotPayload): void {
    if (sender === null) return;
    const frame: StewardPendingSnapshotEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "steward",
      type: "steward.pending.snapshot",
      payload,
    };
    try {
      sender(frame);
    } catch {
      // 发送失败由该连接自身的 close 流程收尾，此处隔离
    }
  }

  publish(event: DomainEvent): void {
    const duration = this.takeDuration(event); // 先取差值（内部一并清理起点记录）
    // 摘录快照必须先于 trackProjectionContext 读（turn 收口在 track 内删条目，
    // 后读必空）——turn.completed 帧的本轮摘录经此注入
    const lastReplyExcerpt = this.lastReplyExcerpts.get(event.sessionId);
    this.trackProjectionContext(event);
    // 契约 v0.3 §1：agent.spawned 帧锚点 enrichment——spawn 时值查调度器
    // 内存携带面（领域事件载荷不携带，不落 domain_events；E-AgentInstance 禁忌）
    const spawnAnchor =
      event.type === "agent.spawned" && event.instanceId !== undefined
        ? this.deps.spawnAnchorFor?.(event.instanceId)
        : undefined;
    const envelope = domainEventToEnvelope(event, {
      fallbackTurnId: this.lastTurnIds.get(event.sessionId) ?? "",
      ...(lastReplyExcerpt !== undefined ? { lastReplyExcerpt } : {}),
      ...duration,
      ...(spawnAnchor !== undefined ? { spawnAnchor } : {}),
      // T10a kind 判别基准（装配缺省/未热会话 → undefined = legacy 判别）
      mainInstanceId: this.deps.mainInstanceIdFor?.(event.sessionId),
    });
    if (envelope === null) return;
    // 图片下行三级管线批：实时路 images 缩略化（与快照路 capImagesBytes 同
    // 口径的 wire 护栏——此前原图 base64 直发无上限）。映射面保持同步（顺序
    // 不变式：duration/投影上下文已在上文同步读毕）；仅带图帧在 push 前异步
    // 压缩——tool.call.result / message.completed 是叶子帧（前端按 id upsert），
    // 晚到几十 ms 不影响后续帧语义。压缩失败直通原图（与快照路降级序同）。
    const images = imagesOfEnvelope(envelope);
    if (images === undefined) {
      this.push(envelope);
      return;
    }
    void thumbnailImagesOf(images).then((thumbs) => {
      this.push(withEnvelopeImages(envelope, thumbs));
    });
  }

  publishDelta(delta: StreamDelta): void {
    // v0.2 信封章印：sessionId 必发（生产侧携带或 defaultSessionId 兜底）+
    // channel 判别（缺省通道 = chat；thinking 通道同构）
    const sessionId = delta.sessionId ?? this.deps.defaultSessionId;
    // M13：sessionId 与 defaultSessionId 均缺省 → 丢弃该 delta 不发帧
    //（无 sessionId 帧在 push 面放行全部连接——广播串话事故面）
    if (sessionId === undefined) return;
    if (delta.channel === "diff") {
      // T3 轮次 diff 状态瞬态推送：结构化载荷经 diff 字段（不落盘不投影——
      // publishDelta 双通道语义；帧翻译单点 = EnvelopeMapper.diffChangedFrame，
      // 按 per-session 订阅路由，monitor 档白名单外事件同样过滤）
      if (delta.diff === undefined) return; // 防御：缺载荷丢弃
      this.push(diffChangedFrame(sessionId, delta.diff));
      return;
    }
    if (delta.channel === "thinking") {
      // T10a/T10d wire 归属编码一致性：thinking delta 载荷/信封 instanceId 与
      // thinking.completed 的 entry.instanceId 同一编码——判别走 TR-39 单点
      // isWireMainAttribution（code-review M12：原内联重写双源，漂移会复发
      // R4 槽位键错位）；mainId 缺席时以 legacy "main" 代入（与内联版全等价）。
      const raw = delta.instanceId;
      const mainId = this.deps.mainInstanceIdFor?.(sessionId);
      const isMain = isWireMainAttribution(raw, mainId ?? WIRE_LEGACY_MAIN_ID);
      const instanceId = isMain ? "main" : raw!;
      const frame: ThinkingStreamDeltaEvent = {
        v: PROTOCOL_VERSION,
        sessionId,
        channel: "thinking",
        type: "thinking.stream.delta",
        instanceId,
        payload: { instanceId, delta: delta.delta },
      };
      this.push(frame);
      return;
    }
    // chat 通道 wire 归属归一（code-review L，thinking 通道同法）：主实例归属
    //（缺省/会话主实例 hex/legacy "main"）按 chat 线形状省略 instanceId——与
    // message.completed 同编码（判别走 TR-39 单点 isWireMainAttribution，防
    // 内联漂移致 R4 槽位键错位）；SubAgent 携带原值（前端路由至实例 channel）。
    const raw = delta.instanceId;
    const mainId = this.deps.mainInstanceIdFor?.(sessionId);
    const isMain = isWireMainAttribution(raw, mainId ?? WIRE_LEGACY_MAIN_ID);
    const frame: ChatStreamDeltaEvent = {
      v: PROTOCOL_VERSION,
      sessionId,
      channel: "chat",
      type: "chat.stream.delta",
      ...(raw !== undefined && !isMain ? { instanceId: raw } : {}),
      payload: { messageId: delta.messageId, delta: delta.delta },
    };
    this.push(frame);
  }

  // ── 内部 ────────────────────────────────────────────────────

  /** 维护协议帧填充所需的轮次/工具上下文（先于映射执行，按会话分仓）。 */
  private trackProjectionContext(event: DomainEvent): void {
    switch (event.type) {
      case "turn.started":
        this.lastTurnIds.set(event.sessionId, (event.payload as { turnId: string }).turnId);
        break;
      case "message.completed": {
        // assistant 摘录覆写（流上最后一次胜出 = 最终回复文本；user 条目
        // 不入——摘要面只关心模型产出）。载荷形态 = MessageCompletedPayload
        // 扁平形态 { role, text }（主线 ChatService 与 SubAgent 转译器同构，
        // 复盘批：初版误读投影层 EntryDto 嵌套形态致真机主会话永不命中）
        const payload = event.payload as { role?: string; text?: string };
        if (payload?.role === "assistant" && typeof payload.text === "string" && payload.text !== "") {
          this.lastReplyExcerpts.set(event.sessionId, EventStream.excerptOf(payload.text));
        }
        break;
      }
      case "tool.call.started":
        this.toolStartedAt.set(this.toolKeyOf(event), Date.parse(event.occurredAt));
        break;
      case "turn.completed":
      case "turn.interrupted":
        // turn 收口兜底清理：run 结束后在飞工具不会再有 tool.call.result
        //（abort 路径不补 result 时起止条目常驻泄漏）——按会话+实例分仓清
        // toolStartedAt（code-review M：原按会话前缀清会误清同会话其他实例
        // 在飞工具起点致 durationMs 缺席）；正常收口路径已由 takeDuration
        // 读后即删，此处幂等兜底。lastTurnIds 单键/会话由 turn.started 覆写，
        // 不累积不清。
        for (const key of [...this.toolStartedAt.keys()]) {
          if (key.startsWith(`${event.sessionId}:${event.instanceId ?? "main"}:`)) this.toolStartedAt.delete(key);
        }
        // 摘录同批清理（摘要属于该 turn，收口后失效；映射面已在 publish
        // 快照先读——不丢值）
        this.lastReplyExcerpts.delete(event.sessionId);
        break;
      default:
        break;
    }
  }

  /** 工具起点键（code-review M：`${sessionId}:${instanceId ?? "main"}:${toolCallId}`——
   *  并发 SubAgent 同会话 toolCallId 可重号，缺实例段会互踩覆盖起点致 durationMs 错算）。 */
  private toolKeyOf(event: DomainEvent): string {
    const id = (event.payload as { toolCallId: string }).toolCallId;
    return `${event.sessionId}:${event.instanceId ?? "main"}:${id}`;
  }

  /** 摘录单行化：空白折叠为单空格 + 80 码点截断（超长补省略号；按码点切
   *  防 emoji 代理对截半——通知正文/预览单行语义，daemon 单源）。 */
  private static excerptOf(content: string): string {
    const flat = content.replace(/\s+/g, " ").trim();
    if (flat === "") return "";
    const cps = Array.from(flat);
    return cps.length > 80 ? `${cps.slice(0, 80).join("")}…` : flat;
  }

  /** 取出 tool.call.result 的 durationMs（读后即删，防泄漏；非 result 事件无值。
   * 前提：result 必达路径由 takeDuration 收口；abort 不补 result 的残余条目
   * 由 trackProjectionContext 的 turn.completed/interrupted 兜底清理）。 */
  private takeDuration(event: DomainEvent): { durationMs?: number } {
    if (event.type !== "tool.call.result") return {};
    const key = this.toolKeyOf(event);
    const started = this.toolStartedAt.get(key);
    if (started === undefined) return {};
    this.toolStartedAt.delete(key);
    return { durationMs: Math.max(0, Date.parse(event.occurredAt) - started) };
  }

  /**
   * 按 sessionId 路由分发（v0.2 AD-4）：会话帧只发订阅了该会话的连接；
   * 系统级帧（SYSTEM_SESSION_ID——connection.族 / session.list_changed）发全部
   * 连接（会话无关，不受 tier 影响）；无 sessionId 帧发全部连接——含未订阅
   * 任何会话的连接（防御位：正常帧经 publishDelta/publish 盖印恒携带 sessionId）。
   * v0.3 档位过滤（契约 §2.2，唯一判定单点）：session 订阅面事件按连接
   * 查 tier——full 全量；monitor 只放行 MONITOR_TIER_EVENT_TYPES 白名单 3 类型。
   * 单连接异常不扩散到其他连接（事件流健壮性）。
   */
  private push(frame: EventEnvelope): void {
    this.fanout(frame, (conn) => {
      if (frame.sessionId === undefined || frame.sessionId === SYSTEM_SESSION_ID) return true;
      const tier = conn.sessionTiers.get(frame.sessionId);
      if (tier === undefined) return false; // 未订阅该会话
      return tier !== "monitor" || MONITOR_TIER_EVENT_TYPES.has(frame.type); // monitor 档白名单
    });
  }

  /**
   * 连接级投递单点（F2 #22）：订阅位过滤 + 单连接异常隔离（TR-38「单连接异常
   * 不扩散」）。原 12 处同构 for/try-catch 块重复——新增帧族漏抄 try/catch 即
   * 破不变式；统一经此投递，新增帧族只写过滤条件。返回成功投递连接数。
   */
  private fanout(frame: EventEnvelope, allow?: (conn: ConnProjection) => boolean): number {
    let delivered = 0;
    for (const [sender, conn] of this.connections) {
      if (allow !== undefined && !allow(conn)) continue;
      try {
        sender(frame);
        delivered += 1;
      } catch {
        // 发送失败由该连接自身的 close 流程收尾，此处隔离
      }
    }
    return delivered;
  }
}
