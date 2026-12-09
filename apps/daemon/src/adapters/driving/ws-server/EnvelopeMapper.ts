/**
 * EnvelopeMapper —— 领域事件 → 协议事件帧（domainEventToEnvelope /
 * buildEnvelope / EventMapContext）。条目级 thinking/compaction 转换与
 * safeJson 复用 EntryDtoMapper（依赖方向 EnvelopeMapper → EntryDtoMapper，
 * 无环）。自 DtoMapper.ts 四域拆分落位（TR-AD-25④ 逐行搬移）。
 */
import type {
  ChatTurnCompletedEvent,
  ChatMessageCompletedEvent,
  EventEnvelope,
  MessageEntryDto,
  ToolCallEntryDto,
  ToolCallResultEvent,
  ToolCallStartedEvent,
  AgentSpawnedEvent,
  AgentQueuedEvent,
  AgentStartedEvent,
  AgentStalledEvent,
  AgentCompletedEvent,
  AgentFailedEvent,
  AgentKilledEvent,
  AgentParkedEvent,
  AgentResumedEvent,
  ThinkingCompletedEvent,
  CompactionCompletedEvent,
  ErrorEntryEvent,
  UsageRecordedEvent,
  EngineErrorEvent,
  EngineRetryingEvent,
  EventType,
} from "@helix/protocol";
import type { DiffChangedEvent, DiffChangedPayload } from "@helix/protocol";
import { PROTOCOL_VERSION, EVENT_CHANNELS, SYSTEM_SESSION_ID } from "@helix/protocol";
import type { CoordChangedEvent } from "@helix/protocol";
import type { AskResolvedEvent, AskStartedEvent, ChatTurnCompletedPayload } from "@helix/protocol";

import type {
  AgentStateChangedPayload,
  AskResolvedPayload,
  AskStartedPayload,
  CoordLeasePayload,
  DomainEvent,
  EngineRetryingPayload,
  MessageCompletedPayload,
  SteerPayload,
  SteerDiscardedPayload,
  ThinkingCompletedPayload,
  CompactionCompletedPayload,
  ErrorEntryPayload,
  UsageRecordedPayload,
  ToolCallPayload,
  ToolResultPayload,
  TurnCompletedPayload,
  AgentCompletedPayload,
  AgentFailedPayload,
  AgentKilledPayload,
  AgentQueuedPayload,
  AgentSpawnedPayload,
  AgentStartedPayload,
  AgentStalledPayload,
  AgentParkedPayload,
  AgentResumedPayload,
} from "../../../domain/events/DomainEvent";
import {
  compactionEntryDto,
  errorEntryDto,
  isWireMainAttribution,
  safeJson,
  thinkingEntryDto,
  WIRE_LEGACY_MAIN_ID,
} from "./EntryDtoMapper";

/** 事件映射所需的投影上下文（由 EventStream 维护，见 EventStream.ts）。 */
export interface EventMapContext {
  /**
   * 领域 turn.completed 事件不带 turnId（发布时聚合轮次已收口）→ 以最近轮次补齐。
   */
  readonly fallbackTurnId?: string;
  /**
   * 本轮最后一条 assistant 回复的单行化摘录（同 fallbackTurnId 流上投影模式：
   * EventStream 从最近 message.completed 提取维护，注入 turn.completed 帧；
   * 不落 domain_events——派生值无第二事实源）。缺席 = 本轮无 assistant 文本。
   */
  readonly lastReplyExcerpt?: string;
  /** tool.call.result 的耗时（协议要求；由 start/result 两次 occurredAt 差值算出）。 */
  readonly durationMs?: number;
  /**
   * agent.spawned 帧的 spawn 锚（契约 v0.3 §1 规则②）：spawn 时值由组合根
   * 查值（SchedulerService 内存携带）经本上下文注入——**不进领域事件载荷**
   * （不落 domain_events，派生值无第二事实源）；含 null 流首（有效值）。
   */
  readonly spawnAnchor?: string | null;
  /**
   * 会话主实例 id（T10a kind 判别基准：条目级归属编码 / engine.error 抑制）。
   * EventStream 经组合根 backfill 查询注入；缺省 = legacy "main" 判别
   * （旧装配点/纯映射测试形态兼容）。
   */
  readonly mainInstanceId?: string;
}

// ── 领域事件 → 协议事件帧 ─────────────────────────────────────

/**
 * DomainEvent → EventEnvelope。返回 null = 协议目录无对应事件。
 * v0.1：事件携带 instanceId（agent.* 编排族 + SubAgent 工具事件）时帧同值
 * 挂 instanceId（缺省 = 主实例，契约 §1/§2）——前端按 id 分流投影。
 * v0.2（AD-3/AD-4 统一信封）：全部帧章印 sessionId（事件归属会话）+
 * channel（EVENT_CHANNELS 单点登记）；instanceId 携带时透传。
 * 终验热修：engine.error 下发（provider 失败透传，原 v0 边界注记作废）。
 */
export function domainEventToEnvelope(event: DomainEvent, ctx?: EventMapContext): EventEnvelope | null {
  const frame = buildEnvelope(event, ctx);
  if (frame === null) return null;
  // v0.2 统一信封全量章印：sessionId 必发 + channel 按 EVENT_CHANNELS 判别
  // （payload 语义零变更——新增字段仅信封层，契约 A §1.2/§2）
  frame.sessionId = event.sessionId;
  frame.channel = EVENT_CHANNELS[frame.type as EventType];
  // coord.*：帧层锚定全局广播（SYSTEM_SESSION_ID——冲突双方用户都要知晓，
  // §16.1「不按订阅过滤」）；领域事件 sessionId 保留占用者归属供审计行分仓
  if (event.type.startsWith("coord.")) frame.sessionId = SYSTEM_SESSION_ID;
  if (event.instanceId !== undefined) frame.instanceId = event.instanceId;
  return frame;
}

/** 领域 turn 收口 reason → 协议 TurnCompletionReason（唯一映射点）。
 *  用户主动收口两类原样上 wire（superseded / aborted_by_user——通知桥据其短路）；
 *  daemon_restarted 归 aborted（崩溃恢复是异常，通知照发）。 */
function mapTurnCompletionReason(reason: TurnCompletedPayload["reason"]): ChatTurnCompletedPayload["reason"] {
  switch (reason) {
    case "done":
      return "completed";
    case "stalled":
      return "stalled";
    case "aborted":
    case "daemon_restarted":
      return "aborted";
    case "aborted_by_user":
      return "aborted_by_user";
    case "steerDrained":
      return "superseded";
  }
}

function buildEnvelope(event: DomainEvent, ctx?: EventMapContext): EventEnvelope | null {
  const ts = Date.parse(event.occurredAt);
  // T10a kind 判别基准（缺省 legacy "main"——旧装配点兼容）
  const mainId = ctx?.mainInstanceId ?? WIRE_LEGACY_MAIN_ID;
  switch (event.type) {
    case "turn.started":
      return {
        v: PROTOCOL_VERSION,
        type: "chat.turn.started",
        payload: { turnId: (event.payload as { turnId: string }).turnId },
      };

    case "turn.completed": {
      const p = event.payload as TurnCompletedPayload;
      const frame: ChatTurnCompletedEvent = {
        v: PROTOCOL_VERSION,
        type: "chat.turn.completed",
        payload: {
          turnId: event.turnId ?? ctx?.fallbackTurnId ?? "",
          // 领域 done → 协议 completed；stalled → stalled（零产出收口：通知面换
          // 文案——E-340）；steerDrained → superseded（注入切换轮：旧 Turn 被
          // 新 Turn 取代，对话没结束——通知面不弹，不得伪装成「回完了」）；
          // aborted/aborted_by_user/daemon_restarted 中断类同名映射（见 turn.
          // interrupted 分支注释）
          reason: mapTurnCompletionReason(p.reason),
          // assistant 摘录透传（缺席 = 本轮无 assistant 文本——additive 字段
          // 不携带键，旧消费面安全）
          ...(ctx?.lastReplyExcerpt !== undefined ? { lastReplyExcerpt: ctx.lastReplyExcerpt } : {}),
        },
      };
      return frame;
    }

    case "turn.interrupted": {
      const p = event.payload as TurnCompletedPayload;
      const frame: ChatTurnCompletedEvent = {
        v: PROTOCOL_VERSION,
        type: "chat.turn.completed",
        payload: { turnId: event.turnId ?? ctx?.fallbackTurnId ?? "", reason: mapTurnCompletionReason(p.reason) },
      };
      return frame;
    }

    case "message.completed": {
      const p = event.payload as MessageCompletedPayload;
      if (p.role !== "user" && p.role !== "assistant") return null; // tool 角色无协议对应
      const entry: MessageEntryDto = {
        kind: "message",
        id: p.entryId,
        role: p.role,
        content: p.text,
        ts,
      };
      if (p.role === "user" && p.isSteer) entry.steerState = p.steerState ?? "queued"; // 载荷优先；缺省 = 旧路径（事件时点刚入队）
      // 注入来源透传（T11b：idle closure/progress 注入实时帧区分；缺省不携带键）
      if (p.source !== undefined) entry.source = p.source;
      // SubAgent 消息帧携带条目 instanceId（前端实例分流；AD-3）
      if (event.instanceId !== undefined && !isWireMainAttribution(event.instanceId, mainId)) {
        entry.instanceId = event.instanceId;
      }
      // 图片下行：user 消息携带图片附件（载荷 images → entry.images 透传）
      if (p.images !== undefined && p.images.length > 0) entry.images = [...p.images];
      // 条目所属轮次透传（轮末 token 显示面实时帧查表键；载荷缺省=user/SubAgent 条目，不携带键）
      if (p.turnId !== undefined) entry.turnId = p.turnId;
      // 客户端消息标识透传（turn-echo 批：实时帧路——与快照路 EntryDtoMapper 双路同源，TR-67；
      // 载荷缺省=非 shell 来源/旧客户端，不携带键）
      if (p.clientId !== undefined) entry.clientId = p.clientId;
      const frame: ChatMessageCompletedEvent = {
        v: PROTOCOL_VERSION,
        type: "chat.message.completed",
        payload: { entry },
      };
      return frame;
    }

    case "steer.queued":
    case "steer.drained": {
      const p = event.payload as SteerPayload;
      return {
        v: PROTOCOL_VERSION,
        type: event.type,
        // source 透传（T11a：user/closure/progress 三值；老载荷缺省不携带键）
        // text 透传（E-313：协议 SteerQueuedPayload.text 可选位早已登记，此前
        // 映射漏透传 → 前端 create-if-no-echo 建不出跨源坞条目、text 对账失效；
        // drained 载荷无 text 位，只在 queued 透出——TR-159 逐字段映射纪律）
        payload: {
          entryId: p.entryId,
          ...(event.type === "steer.queued" ? { text: p.text } : {}),
          ...(p.source !== undefined ? { source: p.source } : {}),
        },
      };
    }

    case "steer.discarded": {
      const p = event.payload as SteerDiscardedPayload;
      return {
        v: PROTOCOL_VERSION,
        type: "steer.discarded",
        // 队列出账（非 drain 通道）：run 收口清账的丢弃/转续送批量出账帧
        payload: { entryIds: [...p.entryIds], reason: p.reason },
      };
    }

    case "tool.call.started": {
      const p = event.payload as ToolCallPayload;
      const entry: ToolCallEntryDto = {
        kind: "tool-call",
        id: p.toolCallId,
        name: p.toolName,
        args: safeJson(p.args),
        state: "running",
        ts,
      };
      // SubAgent 工具卡归实例 channel：载荷内嵌 instanceId（与 AD-3 v0.1
      // 通道族口径一致——载荷位与信封位并存，信封位为路由权威）
      if (event.instanceId !== undefined && !isWireMainAttribution(event.instanceId, mainId)) {
        entry.instanceId = event.instanceId;
      }
      const frame: ToolCallStartedEvent = {
        v: PROTOCOL_VERSION,
        type: "tool.call.started",
        payload: { entry },
      };
      return frame;
    }

    case "tool.call.result": {
      const p = event.payload as ToolResultPayload;
      const entry: ToolCallEntryDto = {
        kind: "tool-call",
        id: p.toolCallId,
        name: p.toolName,
        args: safeJson(p.args),
        result: p.result,
        state: p.isError ? "error" : "done",
        ts,
      };
      if (event.instanceId !== undefined && !isWireMainAttribution(event.instanceId, mainId)) {
        entry.instanceId = event.instanceId;
      }
      // 图片下行：工具结果附带图片（工具卡缩略图数据源）
      if (p.images !== undefined && p.images.length > 0) entry.images = [...p.images];
      if (ctx?.durationMs !== undefined) entry.durationMs = ctx.durationMs;
      const frame: ToolCallResultEvent = {
        v: PROTOCOL_VERSION,
        type: "tool.call.result",
        payload: { entry },
      };
      return frame;
    }

    case "agent.state.changed": {
      const p = event.payload as AgentStateChangedPayload;
      return {
        v: PROTOCOL_VERSION,
        type: "agent.state.changed",
        payload: { state: p.state },
      };
    }

    // ── agent.* 编排生命周期族（契约 §5.1；AD-7/AD-8） ──

    case "agent.spawned": {
      const p = event.payload as AgentSpawnedPayload;
      const frame: AgentSpawnedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.spawned",
        payload: {
          agentId: p.agentId,
          task: p.task,
          profileKind: p.profileKind,
          ...(p.model !== undefined ? { model: p.model } : {}),
          // 契约 v0.3 §1：spawn 锚经 ctx 注入（组合根查 SchedulerService
          // 内存携带的 spawn 时值）——领域事件载荷不携带（不落 domain_events）
          ...(ctx?.spawnAnchor !== undefined ? { anchorEntryId: ctx.spawnAnchor } : {}),
        },
      };
      return frame;
    }

    case "agent.queued": {
      const p = event.payload as AgentQueuedPayload;
      const frame: AgentQueuedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.queued",
        payload: { agentId: p.agentId, position: p.position },
      };
      return frame;
    }

    case "agent.started": {
      const p = event.payload as AgentStartedPayload;
      const frame: AgentStartedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.started",
        payload: { agentId: p.agentId, startedAtMs: p.startedAtMs },
      };
      return frame;
    }

    case "agent.stalled": {
      const p = event.payload as AgentStalledPayload;
      const frame: AgentStalledEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.stalled",
        payload: { agentId: p.agentId, idleMs: p.idleMs },
      };
      return frame;
    }

    case "agent.completed": {
      const p = event.payload as AgentCompletedPayload;
      const frame: AgentCompletedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.completed",
        payload: { agentId: p.agentId, closure: p.closure },
      };
      return frame;
    }

    case "agent.failed": {
      const p = event.payload as AgentFailedPayload;
      const frame: AgentFailedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.failed",
        payload: { agentId: p.agentId, error: p.error, closure: p.closure },
      };
      return frame;
    }

    case "agent.killed": {
      const p = event.payload as AgentKilledPayload;
      const frame: AgentKilledEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.killed",
        payload: { agentId: p.agentId, closure: p.closure },
      };
      return frame;
    }

    // ── park/resume 批（设计稿 park-resume §5；additive 广播帧） ──

    case "agent.parked": {
      const p = event.payload as AgentParkedPayload;
      const frame: AgentParkedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.parked",
        payload: {
          agentId: p.agentId,
          reason: p.reason,
          parkedAt: p.parkedAt,
          ...(p.summary !== undefined ? { summary: p.summary } : {}),
        },
      };
      return frame;
    }

    case "agent.resumed": {
      const p = event.payload as AgentResumedPayload;
      const frame: AgentResumedEvent = {
        v: PROTOCOL_VERSION,
        type: "agent.resumed",
        payload: { agentId: p.agentId, startedAtMs: p.startedAtMs, elapsedMs: p.elapsedMs },
      };
      return frame;
    }

    // ── 通道族（契约 §5.2；payload 对齐协议 DTO，instanceId 挂帧） ──

    case "thinking.completed": {
      const p = event.payload as ThinkingCompletedPayload;
      const frame: ThinkingCompletedEvent = {
        v: PROTOCOL_VERSION,
        type: "thinking.completed",
        payload: { entry: thinkingEntryDto(p.entry, mainId) },
      };
      return frame;
    }

    case "compaction.completed": {
      const p = event.payload as CompactionCompletedPayload;
      const frame: CompactionCompletedEvent = {
        v: PROTOCOL_VERSION,
        type: "compaction.completed",
        payload: { entry: compactionEntryDto(p.entry, mainId) },
      };
      return frame;
    }

    // error entry 批：错误条目落时间轴帧（entry 全字段经 errorEntryDto 编码）。
    // SubAgent 守卫与 engine.error 同口径（shell consumers 无 instanceId 分流，
    // 不抑制会错位弹主聊天流）；主线帧行为 = 原位红条转正数据源。
    case "error.entry": {
      if (!isWireMainAttribution(event.instanceId, mainId)) return null;
      const p = event.payload as ErrorEntryPayload;
      const frame: ErrorEntryEvent = {
        v: PROTOCOL_VERSION,
        type: "error.entry",
        payload: { entry: errorEntryDto(p.entry, mainId) },
      };
      return frame;
    }

    case "usage.recorded": {
      const p = event.payload as UsageRecordedPayload;
      // 轮末 token 用量显示面：只透传载荷 turnId（发布点单源；compaction/
      // SubAgent 不携带——信封 turnId 不落盘非权威，不回填防错挂当轮）
      const turnId = p.turnId;
      const frame: UsageRecordedEvent = {
        v: PROTOCOL_VERSION,
        type: "usage.recorded",
        payload: {
          instanceId: p.instanceId,
          usage: p.usage,
          source: p.source,
          // 轮末 token 用量显示面（additive）：携带才下发，缺省不携带键
          ...(turnId !== undefined ? { turnId } : {}),
        },
      };
      return frame;
    }

    // 终验热修：provider/引擎失败透传（错误卡片数据源；不崩会话，见 ChatService engine_error）
    case "engine.error": {
      // SubAgent 实例的 engine.error 只落 domain_events
      //（trace 数据面，WriteQueue 在 DtoMapper 之外），不产 WS 帧——shell
      // consumers/chat.ts 的 engine.error case 无 instanceId 分流，不抑制会
      // 错位弹主聊天流（AD-1 前端零改动的守护面）；主线帧行为不变。
      if (!isWireMainAttribution(event.instanceId, mainId)) return null;
      const p = event.payload as { message: string };
      const frame: EngineErrorEvent = {
        v: PROTOCOL_VERSION,
        type: "engine.error",
        payload: { message: p.message },
      };
      return frame;
    }

    // P2 ⑦ 网络重试批：LLM 瞬时失败退避等待可见反馈（chat 状态行数据源）。
    // SubAgent 守卫与 engine.error 同口径（无 instanceId 分流，不抑制会
    // 错位弹主聊天流）；主线帧行为不变。
    case "engine.retrying": {
      if (!isWireMainAttribution(event.instanceId, mainId)) return null;
      const p = event.payload as EngineRetryingPayload;
      const frame: EngineRetryingEvent = {
        v: PROTOCOL_VERSION,
        type: "engine.retrying",
        payload: {
          attempt: p.attempt,
          totalAttempts: p.totalAttempts,
          waitMs: p.waitMs,
          message: p.message,
        },
      };
      return frame;
    }

    // ── ask 提权申请族（permission_request 批；直映射 interaction 通道双帧）──
    case "ask.started": {
      const p = event.payload as AskStartedPayload;
      const frame: AskStartedEvent = {
        v: PROTOCOL_VERSION,
        type: "ask.started",
        payload: {
          askId: p.askId,
          ...(p.kind !== undefined ? { kind: p.kind } : {}), // TR-159：additive 可选位显式透传（缺省 = permission_request）
          command: p.command,
          reason: p.reason,
          instanceId: p.instanceId,
          expiresAt: p.expiresAt,
        },
      };
      return frame;
    }

    case "ask.resolved": {
      const p = event.payload as AskResolvedPayload;
      const frame: AskResolvedEvent = {
        v: PROTOCOL_VERSION,
        type: "ask.resolved",
        payload: { askId: p.askId, outcome: p.outcome },
      };
      return frame;
    }

    // ── coord.* 占用协调族（U5；五领域事件统一映射 coord.changed，kind 区分）──
    case "coord.claimed":
    case "coord.released":
    case "coord.settled":
    case "coord.undeclared":
    case "coord.conflict": {
      const p = event.payload as CoordLeasePayload;
      const kind = event.type.slice("coord.".length) as "claimed" | "released" | "settled" | "undeclared" | "conflict";
      // sessionId/channel 不在此设（code-review L 死赋值删除）：统一由
      // domainEventToEnvelope 出口盖印（coord.* → SYSTEM_SESSION_ID 全局帧
      // + EVENT_CHANNELS 判别 channel），内层设了也会被覆写。
      const frame: CoordChangedEvent = {
        v: PROTOCOL_VERSION,
        type: "coord.changed",
        payload: {
          kind,
          leaseId: p.leaseId,
          ownerAgentId: p.ownerAgentId,
          scopeDesc: p.scopeDesc,
          intent: p.intent,
          text: coordNoticeText(kind, p),
          ...(p.escalated === true ? { escalated: true } : {}),
          ts,
        },
      };
      return frame;
    }

    default:
      // 协议目录外领域事件（当前无——目录由 type-surface 双向一致性守护）
      return null;
  }
}

/**
 * diff delta → diff.changed 协议帧（T3 轮次 diff 协议与 UI 闭环）。
 * 纯翻译：信封 sessionId = 归属会话、channel = session、payload 原样。
 * 通道纪律（本帧核心不变式）：走 publishDelta 瞬态通道（不落盘、不投影、
 * EventStream 直推）；严禁走 publish/domain 事件通道（domainEventToEnvelope
 * 无 diff case——结构上不可能误入）。
 */
export function diffChangedFrame(sessionId: string, payload: DiffChangedPayload): DiffChangedEvent {
  return {
    v: PROTOCOL_VERSION,
    sessionId,
    channel: "session",
    type: "diff.changed",
    payload,
  };
}

// ── 实时路 images 缩略化辅助（图片下行三级管线批）──────────────────
// 带图帧族恰好两个（message.completed user 附件 / tool.call.result 工具图），
// 都在 payload.entry.images——以帧类型窄化而非 payload 扫描（协议内两处
// images 字段的位置就是契约）。原图留在领域事件/会话库；帧上换缩略副本。

type WithImages = { payload: { entry: { images?: string[] } } };

/** 取帧上 images 副本（无图帧 = undefined，调用方走同步 push 不开异步分支）。 */
export function imagesOfEnvelope(frame: EventEnvelope): string[] | undefined {
  if (frame.type !== "chat.message.completed" && frame.type !== "tool.call.result") return undefined;
  const images = (frame as unknown as WithImages).payload.entry.images;
  return images !== undefined && images.length > 0 ? [...images] : undefined;
}

/** 回写缩略副本（保持原帧对象形状，仅替换 images 数组）。 */
export function withEnvelopeImages(frame: EventEnvelope, images: string[]): EventEnvelope {
  const inner = frame as unknown as WithImages;
  const next: WithImages = { ...inner, payload: { ...inner.payload, entry: { ...inner.payload.entry, images } } };
  return next as unknown as EventEnvelope;
}

/** coord.changed 通知文案（服务层人读单源，前端零二次叙述；syncHint 同规）。 */
function coordNoticeText(kind: string, p: CoordLeasePayload): string {
  const scope = p.scopeDesc;
  const who = p.ownerAgentId;
  switch (kind) {
    case "claimed":
      return `${who} 声明占用 ${scope}：${p.intent}`;
    case "released":
      return `${who} 释放了占用 ${scope}`;
    case "settled":
      return `${scope} 的占用已收口（不再阻塞他人）`;
    case "undeclared":
      return `${who} 在 ${scope} 有未声明的写行为（已自动登记占用）`;
    case "conflict":
      return `占用冲突：${who} claim 的 ${scope} 与既有占用重叠（${p.intent}）`;
    default:
      return `${scope} 占用状态变化（${kind}）`;
  }
}
