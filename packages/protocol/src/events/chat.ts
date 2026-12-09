import type { EventFrame } from "../envelope";
import type { AgentStateDto } from "../types/agent";
import type { SteerSource, TurnCompletionReason } from "../types/chat";
import type { EntryDto, ErrorEntryDto } from "../types/session";

// ── payload ──────────────────────────────────────────────────

/** chat.stream.delta：流式增量（中间态，不落盘，AD-16） */
export interface ChatStreamDeltaPayload {
  messageId: string;
  delta: string;
}

export interface ChatTurnStartedPayload {
  turnId: string;
}

/** 轮次结束；reason 区分正常完成 / 停火 / 异常中断 / 用户主动收口（superseded、aborted_by_user） */
export interface ChatTurnCompletedPayload {
  turnId: string;
  reason: TurnCompletionReason;
  /**
   * 本轮最后一条 assistant 回复的单行化摘录（additive，可选；daemon 流上
   * 投影：EventStream 从最近 message.completed 提取，空白折叠单行、80 码点
   * 截断——不落 domain_events，无第二事实源）。缺席 = 旧 daemon / 本轮无
   * assistant 文本——消费面（系统通知正文）回退固定标签。
   */
  lastReplyExcerpt?: string;
}

/** 引擎/模型调用失败（终验热修：provider 错误透传——stopReason=error 的模型调用失败经此帧下发，不崩会话）。 */
export interface EngineErrorPayload {
  /** 错误描述（provider 原文透传，如 429 限额/鉴权失败；前端错误卡片正文） */
  message: string;
}

/**
 * LLM 瞬时失败进入退避重试（P2 ⑦ 网络重试批）：等待期可见反馈帧——
 * 前端状态行「网络重试中（第 N/3 次，约 Xs 后）」数据源。瞬态帧不落盘：
 * 流恢复（chat.stream.delta）/engine.error/轮次终制即清除；退避耗尽仍走
 * 既有 engine.error 语义，本帧不改变任何收口语义。
 */
export interface EngineRetryingPayload {
  /** 即将执行的重试序号（1 起，最大 = totalAttempts）。 */
  attempt: number;
  /** 重试总次数（退避序列长度）。 */
  totalAttempts: number;
  /** 本次重试前等待毫秒数。 */
  waitMs: number;
  /** 触发重试的 provider 错误原文（领域数据不 i18n）。 */
  message: string;
}

/** 一条消息完成（落盘事件；entry 为 kind="message" 且含最终 content） */
export interface ChatMessageCompletedPayload {
  entry: EntryDto;
}

/**
 * error.entry（error entry 批）：引擎/模型失败的错误条目落时间轴（entry 为
 * kind="error" 变体，携带完整条目——仿 compaction.completed 先例）。与
 * engine.error 同失败链并存：engine.error 是瞬态反馈帧（不落盘），本帧是
 * 落盘条目帧——前端据本帧把瞬态卡转正为原位红条（同一错误不双显）。
 */
export interface ErrorEntryPayload {
  entry: ErrorEntryDto;
}

/** 消息入 steer 队列（前端徽标「STEER·已入队」依据） */
export interface SteerQueuedPayload {
  entryId: string;
  /** 注入文本（B1 create-if-no-echo：无本地 echo 的跨源注入（管家投递
   *  等）据此建队列坞条目；daemon publish 恒携带，旧 shell 忽略无害）。 */
  text?: string;
  /** 注入来源（v0.11 批内补登 T11a）：user/closure/progress/steward；
   *  缺省 = 老事件按 user */
  source?: SteerSource;
  /** daemon 落盘条目权威时间戳（ms；定向 steer 快照合并去重批）：
   *  定向分支对账用——channel 侧本地 echo 的 ts 是客户端钟，与 daemon 落盘
   *  ts 不同会使快照重连合并（mergeChannelItems 行身份并集）把同一条定向
   *  steer 识别为两行（双份渲染，E 层 CL-3 抽屉 steer 偶发红根因）。携带
   *  权威 ts 使对账面把 echo 行的 ts 换成权威值，行身份（kind:text:ts）
   *  与快照重建行一致，去重生效。additive 可选位：旧 daemon 不携带 →
   *  旧 shell 不消费，双向兼容。 */
  ts?: number;
}

/** turn 边界 drain 注入（徽标转「已注入·本轮结束」依据） */
export interface SteerDrainedPayload {
  entryId: string;
  /** 注入来源（v0.11 批内补登 T11a）：与入队时同源透传 */
  source?: SteerSource;
}

/** 队列出账（非 drain 通道）：run 收口清账时队列残留离队的广播帧——
 *  丢弃/转续送两由因同规出坞（前端队列坞对账；丢弃项从未 drain 落盘，
 *  时间轴零条目）。缺本帧时坞内条目残留到下次快照重建。 */
export interface SteerDiscardedPayload {
  /** 本次离队的队列项 entryId（daemon 预分配 id） */
  entryIds: string[];
  /** dropped = user steer 可观测丢弃（防过时注入重复回复）；
   *  buffered = closure/progress 转续送缓冲（稍后以普通消息落时间轴） */
  reason: "dropped" | "buffered";
}

/** 工具调用开始（entry 为 tool-call 变体，state="running"） */
export interface ToolCallStartedPayload {
  entry: EntryDto;
}

/** 工具调用结果（entry 为 tool-call 变体，state="done"|"error"，含 result 与 durationMs） */
export interface ToolCallResultPayload {
  entry: EntryDto;
}

/** agent 生命周期状态变更 */
export interface AgentStateChangedPayload {
  state: AgentStateDto;
}

// ── 信封 ──────────────────────────────────────────────────

export interface ChatStreamDeltaEvent
  extends EventFrame<ChatStreamDeltaPayload> {
  channel?: "chat";
  type: "chat.stream.delta";
}
export interface ChatTurnStartedEvent
  extends EventFrame<ChatTurnStartedPayload> {
  channel?: "chat";
  type: "chat.turn.started";
}
export interface ChatTurnCompletedEvent
  extends EventFrame<ChatTurnCompletedPayload> {
  channel?: "chat";
  type: "chat.turn.completed";
}
export interface ChatMessageCompletedEvent
  extends EventFrame<ChatMessageCompletedPayload> {
  channel?: "chat";
  type: "chat.message.completed";
}
export interface SteerQueuedEvent extends EventFrame<SteerQueuedPayload> {
  channel?: "chat";
  type: "steer.queued";
}
export interface SteerDrainedEvent extends EventFrame<SteerDrainedPayload> {
  channel?: "chat";
  type: "steer.drained";
}
export interface SteerDiscardedEvent extends EventFrame<SteerDiscardedPayload> {
  channel?: "chat";
  type: "steer.discarded";
}
export interface ToolCallStartedEvent
  extends EventFrame<ToolCallStartedPayload> {
  channel?: "chat";
  type: "tool.call.started";
}
export interface ToolCallResultEvent
  extends EventFrame<ToolCallResultPayload> {
  channel?: "chat";
  type: "tool.call.result";
}
export interface AgentStateChangedEvent
  extends EventFrame<AgentStateChangedPayload> {
  channel?: "chat";
  type: "agent.state.changed";
}
export interface EngineErrorEvent extends EventFrame<EngineErrorPayload> {
  /** chat（reducer 现归类：热修透传链路走 chat 消费路径） */
  channel?: "chat";
  type: "engine.error";
}
export interface EngineRetryingEvent extends EventFrame<EngineRetryingPayload> {
  /** chat（与 engine.error 同族：瞬态反馈归 chat 消费路径） */
  channel?: "chat";
  type: "engine.retrying";
}
export interface ErrorEntryEvent extends EventFrame<ErrorEntryPayload> {
  /** chat（与 engine.error 同族：错误条目帧归 chat 消费路径） */
  channel?: "chat";
  type: "error.entry";
}
