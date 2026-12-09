/**
 * 领域事件（architecture.md §3.3 / §5）：里程碑状态变更的值对象——
 * write-through 落盘与前端投影的统一事件源。
 *
 * 边界（AD-16）：流式中间态（token 级 delta）**不是**领域事件，
 * 不进本类型、不落盘（走 EventPublisherPort 的流式通道直达前端）。
 */
import type { ThinkingEntryData } from "../session/ThinkingEntry";
import type { CompactionEntryData } from "../session/CompactionEntry";
import type { ErrorEntryData } from "../session/ErrorEntry";
import type { UsageSummary } from "../session/SessionSnapshot";
import type { EntryRole } from "../session/Entry";
import type { SteerSource } from "../agent/SteerQueue";
import type { AgentLifecycleState } from "../agent/AgentLifecycle";

export type DomainEventType =
  | "turn.started"
  | "turn.completed"
  | "turn.interrupted"
  | "message.completed"
  | "steer.queued"
  | "steer.drained"
  | "steer.discarded"
  | "tool.call.started"
  | "tool.call.result"
  | "agent.state.changed"
  | "engine.error"
  | "engine.retrying"
  // ── agent.* 编排生命周期族（契约 protocol-v0.1.md §5.1）──
  | "agent.spawned"
  | "agent.queued"
  | "agent.started"
  | "agent.stalled"
  | "agent.completed"
  | "agent.failed"
  | "agent.killed"
  // ── park/resume 批（设计稿 park-resume §5；additive）──
  | "agent.parked"
  | "agent.resumed"
  // ── 通道族（契约 protocol-v0.1.md §5.2；AD-3/AD-9）──
  // thinking.stream.delta 是流式中间态不入本表（TR-AD-5，走流式通道）
  | "thinking.completed"
  | "compaction.completed"
  | "error.entry"
  | "usage.recorded"
  // ── v0.4 执行上下文面（AD-5/AD-6；只落盘不广播）──
  | "agent.instantiated"
  | "agent.model.changed"
  // ── thinking 批（v0.11，AD-4①③；只落盘不广播，广播走 thinking.changed 链，EnvelopeMapper default → null）──
  | "agent.thinking.changed"
  // ── coord.* 占用协调族（U4；只落盘审计——经 event-row-persistence 落
  // domain_events，广播/协议帧归 U5 批）──
  | "coord.claimed"
  | "coord.released"
  | "coord.settled"
  | "coord.undeclared"
  | "coord.conflict"
  // ── ask 提权申请族（permission_request 批；started 落盘为时间轴原位条目，
  // resolved 为收口帧——协议 interaction 通道 ask.started/ask.resolved）──
  | "ask.started"
  | "ask.resolved"
  // ── loop.* 自有 agent loop 族（helix-loop L0 批；只落盘不广播——管家
  // 引擎事件投影（instanceId=steward，pi loop 经 AgentEnginePort），行为历史追踪可见性；广播面
  // L0 不接（EnvelopeMapper default→null），L3 替换 pi 主会话引擎时接 ──
  | "loop.run.started"
  | "loop.run.finished"
  | "loop.run.error"
  | "loop.turn.started"
  | "loop.turn.finished"
  | "loop.tool.started"
  | "loop.tool.finished"
  | "loop.run.paused"
  | "loop.run.resumed"
  | "loop.run.interrupted"
  // ── session.* 会话级元数据族（动态主题批；落盘 + 广播 session.topic.changed）──
  | "session.topic.updated";

export interface DomainEvent<P = unknown> {
  readonly type: DomainEventType;
  readonly sessionId: string;
  /** 关联轮次（轮次级事件必填；会话级可空）。 */
  readonly turnId?: string;
  /**
   * 实例归属（AD-3）：产生本事件的实例 id（T10a 方案 A 统一标识空间
   * `agent-<唯一串>`，主实例与 SubAgent 同空间）；缺省 = 主实例（协议
   * 同语义，契约 §1）；legacy 字面 "main" 只读兼容。
   */
  readonly instanceId?: string;
  readonly payload: P;
  /** 发生时刻（ISO 8601，来自 ClockPort——测试可控）。 */
  readonly occurredAt: string;
}

// ── 常用载荷形状（纯数据，供 service 构造事件时复用） ─────────

export interface MessageCompletedPayload {
  readonly entryId: string;
  readonly role: EntryRole;
  readonly text: string;
  readonly isSteer: boolean;
  /** steer 条目落盘时点的两态（additive）：drain 落盘 = "drained"（生效时序
   *  落盘后队列已出账）；缺省 = 旧路径回退（事件时点刚入队 = "queued"）。 */
  readonly steerState?: "queued" | "drained";
  /** 注入来源（T11b：user/closure/progress；idle closure 注入实时帧区分依据；缺省 = 用户输入）。 */
  readonly source?: SteerSource;
  /** 图片附件（上行）：base64 data URL 数组；仅 user 消息携带，缺省 = 纯文本。 */
  readonly images?: readonly string[];
  /** 条目所属轮次（additive）：assistant 条目落盘时的 open turn id（发布点单源，
   *  权威值=持久化条目 turnId——实时帧轮末 token 显示面查表键；user/SubAgent
   *  条目 turnId=null 不携带键）。 */
  readonly turnId?: string;
  /** 客户端消息标识（turn-echo 批，additive）：仅用户经 shell 发送的 user 条目携带
   *  （chat.send.clientId 透传落盘后随落盘事件回带——实时帧路 EnvelopeMapper
   *  透传进 MessageEntryDto，与快照路双路同源）；缺省 = 非 shell 来源。 */
  readonly clientId?: string;
}

export interface SteerPayload {
  readonly entryId: string;
  readonly text: string;
  /** 注入来源（T11a：user/closure/progress；缺省 = 老事件按 user）。 */
  readonly source?: SteerSource;
  /** daemon 落盘条目权威时间戳（ms；定向 steer 快照合并去重批）：
   *  定向分支（steerInstance）携带——shell 侧对账面用 echo 行的 ts 换权威
   *  值，快照重连合并（行身份 kind:text:ts 并集）去重生效。主线分支不携带
   *  （主线队列坞 ts 不参与快照合并身份）。 */
  readonly ts?: number;
}

/** steer.discarded：队列出账（非 drain 通道）——run 收口清账时残留离队的
 *  广播载荷（前端队列坞出账对账；丢弃/转续送两由因同规出坞）。 */
export interface SteerDiscardedPayload {
  readonly entryIds: readonly string[];
  /** dropped = user steer 可观测丢弃（防过时注入重复回复）；
   *  buffered = closure/progress 转 closureBuffer 续送（稍后以普通消息落时间轴）。 */
  readonly reason: "dropped" | "buffered";
}

export interface TurnCompletedPayload {
  /** done=正常收口；stalled=零产出收口（模型停火：本轮无任何 assistant 正文——通知面换文案，E-340）；
   *  aborted=异常中断（引擎报错/宽限强制收口）；aborted_by_user=用户手动点停止（与 aborted 在 wire 面分流——
   *  通知桥对用户主动收口不弹）；steerDrained=注入切换轮（旧 Turn 被新 Turn 取代，对话未结束）；daemon_restarted 同名语义。 */
  readonly reason: "done" | "stalled" | "aborted" | "aborted_by_user" | "steerDrained" | "daemon_restarted";
  readonly replyEntryId?: string;
}

/** session.topic.updated 载荷（动态主题批）：新主题 + 判定面上下文。 */
export interface SessionTopicUpdatedPayload {
  /** 新演进主题（一句话，≤30 字）。 */
  readonly topic: string;
  /** 演进前主题基准（判定时的 displayTitle：title ?? topic ?? 首条消息截断；
   * 首轮矫正时 = 首条用户消息截断）。 */
  readonly previous: string;
  /** 触发锚点轮次号（1 = 首轮矫正；10/20… = 周期矫正）。 */
  readonly anchorTurn: number;
}

export interface ToolCallPayload {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: unknown;
}

export interface ToolResultPayload extends ToolCallPayload {
  readonly isError: boolean;
  readonly result: string;
  /** 工具结果附带图片（下行）：base64 data URL 数组（如截图）；缺省 = 无图。 */
  readonly images?: readonly string[];
}

export interface AgentStateChangedPayload {
  readonly state: AgentLifecycleState;
}

/** LLM 瞬时失败进入退避重试（P2 ⑦ 网络重试批）：等待期可观测——chat 状态行「网络重试中第 N/3 次」数据源；瞬态非里程碑（流恢复/轮终即过，不入账）。 */
export interface EngineRetryingPayload {
  /** 即将执行的重试序号（1 起，最大 = totalAttempts）。 */
  readonly attempt: number;
  /** 重试总次数（退避序列长度）。 */
  readonly totalAttempts: number;
  /** 本次重试前等待毫秒数。 */
  readonly waitMs: number;
  /** 触发重试的 provider 错误原文。 */
  readonly message: string;
}

// ── agent.* 编排生命周期族载荷（契约 §5.1/§5.3） ─────────────
// 字段名用 agentId（编排族视角；instanceId ≡ agentId 同一标识空间，契约 §2）；
// envelope.instanceId 由发布侧同值携带（domain_events 落列 trace 四维用）。

export interface AgentSpawnedPayload {
  readonly agentId: string;
  readonly task: string;
  readonly profileKind: string;
  /** "provider/model-id"；缺省不携带（可选）。模型解析归属 = spawn 请求侧
   *  的两级链（显式指定 → 会话/全局默认），本字段只透传解析结果；消费面
   *  缺省时回落快照 model / 模型时间线（TraceQuery.assembleExecutionContext）。 */
  readonly model?: string;
}

export interface AgentQueuedPayload {
  readonly agentId: string;
  /** FIFO 位次（1 起；仅出队触发递减重发）。 */
  readonly position: number;
}

export interface AgentStartedPayload {
  readonly agentId: string;
  /** 当前 running 段起点（epoch ms；前端真实执行时长锚点）。 */
  readonly startedAtMs: number;
}

/** stalled 非状态迁移（实例仍 running），可随 idle 持续重复推送（契约 §8.3）。 */
export interface AgentStalledPayload {
  readonly agentId: string;
  readonly idleMs: number;
}

/**
 * 实例收口记录（结构承接 v1 / 协议 ClosureDto，AD-8）：kill 收口 status
 * 同为 "failed"（单一终态语义）。可选字段缺失时显式 null（全字段必发纪律，
 * test-design §4.3）——由 SchedulerService 收口入口统一归一。
 */
export interface InstanceClosurePayload {
  readonly status: "done" | "failed";
  readonly summary: string;
  readonly reportPath?: string | null;
  readonly findings?: unknown[] | null;
  readonly taskId?: string | null;
}

export interface AgentCompletedPayload {
  readonly agentId: string;
  readonly closure: InstanceClosurePayload;
}

export interface AgentFailedPayload {
  readonly agentId: string;
  readonly error: string;
  readonly closure: InstanceClosurePayload;
}

export interface AgentKilledPayload {
  readonly agentId: string;
  readonly closure: InstanceClosurePayload;
}

// ── park/resume 批载荷（设计稿 park-resume §2.1/§5；非终态事件） ────────

/**
 * 挂起原因枚举（设计稿 §5）：taskPause=任务暂停链（后续波次接线）；
 * user=用户/主 agent 主动挂起。本批 park API 留字段（链 B 网络自动挂起已裁删）。
 */
export type ParkReason = "user" | "taskPause";

/** agent.parked：实例挂起（非终态——不写 closure、不触发收口链、不注入主线）。 */
export interface AgentParkedPayload {
  readonly agentId: string;
  readonly reason: ParkReason;
  /** 挂起时刻（ISO 8601，ClockPort）。 */
  readonly parkedAt: string;
  /** PARK 标记摘要（子进程上报的 progress/next；缺席 = 未携带）。 */
  readonly summary?: { readonly progress: string; readonly next: string };
}

/** agent.resumed：挂起实例恢复（同一实例同一会话继续；预算满时排队中不发）。 */
export interface AgentResumedPayload {
  readonly agentId: string;
  /** 恢复后的新段起点（epoch ms）。 */
  readonly startedAtMs: number;
  /** 恢复时刻的累计执行基线（park 结算不含挂起期；毫秒）。 */
  readonly elapsedMs: number;
}

// ── 通道族载荷（契约 §5.2/§6.1）────────────────────
// 字段名用 instanceId（通道族视角；instanceId ≡ agentId 同一标识空间，契约 §2）。

/** thinking 完成（一个 thinking 块 → 一条 ThinkingEntry；payload 携带全字段条目）。 */
export interface ThinkingCompletedPayload {
  readonly entry: ThinkingEntryData;
}

/** compaction 完成（tokensBefore/tokensAfter/summary/usage 全字段条目）。 */
export interface CompactionCompletedPayload {
  readonly entry: CompactionEntryData;
}

/**
 * error.entry（error entry 批）：引擎/模型失败的错误条目落时间轴——payload
 * 携带完整 entry（仿 compaction.completed 先例；前端据帧原位渲染红条并把
 * 瞬态 engineError 卡转正）。与 engine.error 同失败链并存：engine.error
 * 是瞬态可观测事件（trace 链不动），本事件是落盘条目里程碑。
 */
export interface ErrorEntryPayload {
  readonly entry: ErrorEntryData;
}

/** 用量入账（turn 完成 / compaction 摘要调用；流式中不发，AD-4）。 */
export interface UsageRecordedPayload {
  readonly instanceId: string;
  readonly usage: UsageSummary;
  readonly source: "turn" | "compaction";
  /** 入账轮次 id（additive，轮末 token 用量显示面）：主线 turn 入账携带；compaction/SubAgent 入账不携带。 */
  readonly turnId?: string;
}

// ── v0.4 执行上下文面载荷（契约 v0.4 §2/§3；AD-5/AD-6）──
// 两事件只落盘不广播（DtoMapper 无 case → default → null；协议登记供
// trace.query 结果 payload 类型化与守护一致性）。

/**
 * profile 快照（装配结果全文，非 profileKind 引用——拼接时代回溯面，AD-5
 * 演进预留）；形状与协议 TraceProfileSnapshot 同构（compaction 声明原样携带）。
 */
export interface ProfileSnapshotData {
  readonly systemPrompt: string;
  readonly tools: readonly string[];
  /** "provider/model-id"（与 agent.spawned payload.model 同形态）。 */
  readonly model: string;
  readonly compaction?: {
    readonly enabled: boolean;
    readonly reserveTokens: number;
    readonly keepRecentTokens: number;
  };
  readonly hooks?: readonly string[];
}

/** agent.instantiated：实例化时刻 profile 快照落盘（主=会话创建；Sub=spawn 同批）。 */
export interface AgentInstantiatedPayload {
  readonly instanceId: string;
  readonly profileKind: string;
  /**
   * SubAgent spawn 解析的 thinkingLevel 快照（thinking 批④，AD-4④/AD-6：
   * 自身 profile 槽位（无兜底——未配置 = 默认关）；字符串透传 AD-2）。
   * Sub 实例携带（协议契约面；未配置 → 缺席）；主实例不携带（AD-4④ 语义
   * 范围 = SubAgent spawn 快照，主实例无此契约要求——架构师终审 F-3 裁决
   * 维持可选不收窄）。
   */
  readonly thinkingLevel?: string;
  readonly profileSnapshot: ProfileSnapshotData;
}

/** agent.model.changed：运行期换模的模型时间线落盘（from/to 与 model.changed 广播帧同源）。 */
export interface AgentModelChangedPayload {
  readonly instanceId: string;
  readonly from: string;
  readonly to: string;
}

/**
 * agent.thinking.changed：thinking.set 会话覆盖落盘（thinking 批①③，AD-4①③；
 * 只落盘不广播——广播走 thinking.changed 链，EnvelopeMapper default → null）。
 * 跨冷恢复数据源（RestoreService 回放末值重建覆盖，区别于 model.set 不恢复现状）。
 * level 字符串透传（AD-2：helix 不做档位校验，SoT 在 pi-ai）。
 */
export interface AgentThinkingChangedPayload {
  readonly instanceId: string;
  /** 会话覆盖档（pi-ai ThinkingLevel 字符串透传；无关闭态——无覆盖即无事件）。 */
  readonly level: string;
}

// ── coord.* 占用协调族载荷（U4；只落盘审计，广播归 U5）─────────

/** 占用租约快照（coord.* 事件载荷；describe 字段为人读审计面）。 */
export interface CoordLeasePayload {
  readonly leaseId: string;
  readonly ownerSessionId: string;
  readonly ownerAgentId: string;
  readonly scopeKind: "project" | "paths";
  /** 归一后的范围描述（project 根或 paths 逗号拼接）。 */
  readonly scopeDesc: string;
  readonly intent: string;
  readonly source: "claimed" | "isolated" | "undeclared";
  readonly status: "active" | "settled" | "stale" | "ghost";
  /** 与既有占用重叠的租约 id 清单（仅 coord.conflict 携带；缺省无冲突）。 */
  readonly conflictWith?: readonly string[];
  /** 冲突升级（U6：同一冲突对反复 claim 无动作 ≥2 次——留给人裁决的信号）。 */
  readonly escalated?: boolean;
}

/** ask.started 载荷（permission_request 批）：与协议 AskStartedPayload 同构。 */
export interface AskStartedPayload {
  readonly askId: string;
  /** 申请类别判别位（additive；缺省 = permission_request——与协议 AskKind 同值镜像） */
  readonly kind?: "permission_request";
  readonly command: string;
  readonly reason: string;
  readonly instanceId: string;
  /** 超时时刻（epoch ms） */
  readonly expiresAt: number;
}

/** ask.resolved 载荷：三终态（批准/拒绝/超时），单一收口事件。 */
export interface AskResolvedPayload {
  readonly askId: string;
  readonly outcome: "approved" | "denied" | "timeout";
}

// ── loop.* 自有 agent loop 族载荷（helix-loop L0 批；与协议 events/loop.ts
// 帧同构对应——TR-AD-3 形状同构模式） ──────────────────

/** loop.run.started 载荷（与协议 LoopRunStartedPayload 同构）。 */
export interface LoopRunStartedDomainPayload {
  readonly runId: string;
  readonly promptSummary: string;
}

/** loop.run.finished 载荷（与协议 LoopRunFinishedPayload 同构）。 */
export interface LoopRunFinishedDomainPayload {
  readonly runId: string;
  readonly resolution: "answer" | "confirm_required" | "resolved" | "roundLimit" | "error" | "aborted";
}

/** loop.run.error 载荷（与协议 LoopRunErrorPayload 同构）。 */
export interface LoopRunErrorDomainPayload {
  readonly runId: string;
  readonly message: string;
}

/** loop.turn.started / loop.turn.finished 载荷（与协议同构）。 */
export interface LoopTurnDomainPayload {
  readonly runId: string;
  readonly turn: number;
  readonly stopReason?: "text" | "toolUse";
  readonly tools?: readonly string[];
}

/** loop.tool.started / loop.tool.finished 载荷（与协议同构）。 */
export interface LoopToolDomainPayload {
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError?: boolean;
  readonly argsSummary?: string;
  readonly resultSummary?: string;
}

/** loop.run.paused 载荷（与协议同构）。 */
export interface LoopRunPausedDomainPayload {
  readonly runId: string;
  readonly pauseToken: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argsSummary: string;
}

/** loop.run.resumed 载荷（与协议同构）。 */
export interface LoopRunResumedDomainPayload {
  readonly runId: string;
  readonly pauseToken: string;
  readonly decision: "approve" | "approveWith" | "reject" | "resolve";
}

/** loop.run.interrupted 载荷（与协议同构；L2 双工挂点）。 */
export interface LoopRunInterruptedDomainPayload {
  readonly runId: string;
  readonly reason: string;
}
