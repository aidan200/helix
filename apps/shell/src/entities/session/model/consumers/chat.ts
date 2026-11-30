/**
 * chat 消费者 —— 消息流 + steer 对账 + 引擎错误 + 工具卡（C2 拆分，AD-3，T1.1）。
 *
 * 承接 10 case（承接面定稿，写入模块头）：
 * - chat.stream.delta / chat.message.completed / chat.turn.started /
 *   chat.turn.completed：主线消息流与流式中间态；一帧三槽（streaming /
 *   channelStreams / instances 摘要尾窗）与 instanceId 分流（缺省 = main）；
 * - steer.queued / steer.drained / steer.discarded：本地 echo 对账（LOCAL_PREFIX +
 *   daemon entryId 确认）与徽标两态（SM-3）+ 队列出账（drain 落盘之外的
 *   丢弃/转续送出坞——run 收口清账对账帧）；
 * - engine.error（终验热修族归 chat）：错误卡片数据，瞬态不落盘——
 *   瞬态卡清除时机 = error.entry 帧到达（error entry 批）；chat.turn.started
 *   清除保留作兜底，turn.completed 收流时序由本族内闭环；
 * - error.entry（error entry 批）：错误条目落时间轴（原位红条）——entries
 *   原位追加 + 瞬态 engineError 卡清除（同一错误不双显）；
 * - engine.retrying（P2 ⑦ 网络重试批同族）：退避等待状态卡数据，
 *   流恢复/最终失败/轮次终制即清；
 * - tool.call.started / tool.call.result：主线工具卡三态（SM-4）；SubAgent
 *   工具只进 per-instance channel（F1.6 分流）；
 * - agent.state.changed：主线会话运行态（idle 清流式收口）——非 SubAgent
 *   编排族（agent.* 七 case 归 agent 消费者），按主线会话语义归本块定稿。
 *
 * SubAgent delta 只更新卡片摘要尾窗与 channel 流式槽，不进主消息流。
 */
import type { EntryDto, EventEnvelope, MessageEntryDto, SteerSource } from "@helix/protocol";
import { channelOf, withChannel, upsertChannelEntry } from "../channel";
import { appendSummary, finalizeSummary } from "../instance-cards";
import { upsertEntry } from "../entries";
import { isMainChannel, LOCAL_PREFIX, type ChannelItem, type SessionState } from "../state";

/** turn-echo 对账（turn-echo 批）：权威 user 条目到达（chat.message.completed 实时帧）
 * 时，按 clientId 找本地 echo 原位换成权威条目（id `local:N` → `e<N>`、ts 对齐落盘
 * 时刻、等待图标随 LOCAL_PREFIX 消失）。无 echo（他端发送/管家投递/快照后补）
 * 返回 -1 → 调用方走 upsertEntry 追加（现行行为）。匹配面：kind=message + role=user
 * + id 前缀 LOCAL + clientId 相等（权威条目也带 clientId 但 id 非 LOCAL，不会自匹配）。 */
function localEchoIndex(s: SessionState, entry: EntryDto): number {
  if (entry.kind !== "message" || entry.role !== "user" || entry.clientId === undefined) return -1;
  return s.entries.findIndex(
    (e) => e.kind === "message" && e.role === "user" && e.id.startsWith(LOCAL_PREFIX) && e.clientId === entry.clientId,
  );
}

/** 本块承接的帧事件 type（dispatcher 注册面）。 */
export const CHAT_EVENT_TYPES = [
  "chat.stream.delta",
  "chat.message.completed",
  "chat.turn.started",
  "chat.turn.completed",
  "steer.queued",
  "steer.drained",
  "steer.discarded",
  "engine.error",
  "engine.retrying",
  "error.entry",
  "tool.call.started",
  "tool.call.result",
  "agent.state.changed",
] as const;

/** steer.queued：主线 echo 对账——队列坞最早未确认项换 daemon 预分配
 *  entryId（drain 落盘语义：queued 不上时间轴，对账面 = 队列坞非 entries）。
 *  **create-if-no-echo**（B1，设计稿 §3.6）：无匹配 echo 的跨源注入（管家
 *  投递等他端/后台发送）直接建队列坞条目（id=entryId、confirmed=true、
 *  source/text 透传）——补齐「停留目标会话观看实时流」场景的排队期可见
 *  性（G3；快照 pendingSteer 权威重建语义零改动——TR-105）。
 *  定向 steer（信封 instanceId=目标）仍走 entries echo 对账（定向即时落
 *  时间轴，不经主线队列）。 */
function confirmSteerEcho(
  s: SessionState,
  entryId: string,
  instanceId: string | undefined,
  source: SteerSource | undefined,
  text: string | undefined,
  at: number | undefined,
): SessionState {
  // 定向分支（entries echo；契约 §3.2 Q-3a）——快照合并去重批：channel
  // 侧 echo 同步对账（id + 权威 ts 补入），否则快照重连合并
  // （mergeChannelItems 行身份 kind:text:ts 并集）把同一定向 steer 识别为
  // 两行（本地 echo 客户端钟 ts ≠ daemon 落盘 ts）→ 双份渲染
  if (instanceId !== undefined) {
    const idx = s.entries.findIndex(
      (e) =>
        e.kind === "message" &&
        e.id.startsWith(LOCAL_PREFIX) &&
        e.steerState === "queued" &&
        e.instanceId === instanceId,
    );
    const authoritativeTs = at ?? undefined;
    if (idx === -1) {
      // 无 echo（他端发送等场景）：快照对账 + channel 补入权威行（双处可见
      // 语义——他端发送场景本地 channel 缺行，权威 id/ts 直接补入）；
      // 权威 ts 缺席（旧 daemon）不补（时序无从对齐，维持旧行为）
      if (authoritativeTs === undefined) return s;
      return withChannel(s, instanceId, (next) => [
        { kind: "steer-directed", seq: next(), text: text ?? "", ts: authoritativeTs, target: instanceId, id: entryId },
      ]);
    }
    const next = s.entries.slice();
    const echo = next[idx] as MessageEntryDto;
    next[idx] = {
      ...echo,
      id: entryId,
      ...(authoritativeTs !== undefined ? { ts: authoritativeTs } : {}),
      ...(source !== undefined ? { source } : {}),
    };
    // channel 侧 echo 对账：同实例 channel 内未对账的定向 echo（LOCAL 阶段
    // 无 id）补入权威 id（快照合并去重批：channelItemIdentity id 优先，
    // ts 是否对齐不影响去重）；ts 仅权威值携带时对齐（旧 daemon 无 payload.ts
    // → 保持客户端 ts，显示时间不变）。（匹配面：无 id 行——幂等，重复帧不双补）
    const channelItems = channelOf(s.instanceChannels, instanceId).map((item) =>
      item.kind === "steer-directed" &&
      item.id === undefined &&
      item.target === instanceId &&
      item.text === (text ?? echo.content)
        ? { ...item, id: entryId, ...(authoritativeTs !== undefined ? { ts: authoritativeTs } : {}) }
        : item,
    );
    return {
      ...s,
      entries: next,
      instanceChannels: { ...s.instanceChannels, [instanceId]: channelItems },
    };
  }
  // 主线分支（队列坞 echo）：text 存在则**按文本对账**（create-if-no-echo 支持
  // 跨源注入——坞内可并存本端 user echo 与他源注入帧，FIFO 盲匹配会把他源
  // entryId 换到本端 echo 上：文本与 id 互换，drain 时按 id 出坞张冠李戴）；
  // text 缺席（旧 daemon 无 text 位）回落 FIFO 保兼容。
  const isUnconfirmedEcho = (item: (typeof s.steerQueue)[number]) =>
    item.id.startsWith(LOCAL_PREFIX) && !item.confirmed;
  const idx =
    text !== undefined && text !== ""
      ? s.steerQueue.findIndex((item) => isUnconfirmedEcho(item) && item.text === text)
      : s.steerQueue.findIndex(isUnconfirmedEcho);
  if (idx === -1) {
    // create-if-no-echo：无本地 echo（跨源注入——管家投递/closure/progress
    // 后台发送）→ 建条目入坞（confirmed=true——daemon 权威 id 直用；text
    // 缺席防御空串，不拼接猜测）
    if (text === undefined || text === "") return s; // 旧 daemon 无 text 位：等快照对账
    // 时间戳经 action.ts 注入（SessionContext dispatch Date.now 单点——AG-14
    // reducer 纯函数面零 Date.now）
    return {
      ...s,
      steerQueue: [...s.steerQueue, { id: entryId, text, confirmed: true, ts: at ?? 0, ...(source !== undefined ? { source } : {}) }],
    };
  }
  const next = s.steerQueue.slice();
  next[idx] = { ...next[idx]!, id: entryId, confirmed: true, ...(source !== undefined ? { source } : {}) };
  return { ...s, steerQueue: next };
}

/** steer.drained：队列坞出账（entryId 匹配移除）；entries 旧数据（旧版本落盘
 *  的 queued entry）徽标两态更新保留（快照重建前的实时兼容面）。 */
function drainSteer(s: SessionState, entryId: string, source?: SteerSource): SessionState {
  const steerQueue = s.steerQueue.some((item) => item.id === entryId)
    ? s.steerQueue.filter((item) => item.id !== entryId)
    : s.steerQueue;
  const entries = s.entries.map((e) =>
    e.kind === "message" && e.id === entryId && e.steerState === "queued"
      ? { ...e, steerState: "drained" as const, ...(source !== undefined ? { source } : {}) }
      : e,
  );
  return { ...s, steerQueue, entries };
}

/** steer.discarded：队列出账（非 drain 通道）——run 收口清账的丢弃/转续送
 *  残留批量出坞（daemon 预分配 entryId 匹配移除）。丢弃项从未 drain 落盘
 *（drain 落盘语义），entries 零触碰；无本帧时坞内条目残留到下次快照重建
 *（bug 修复：停止/意外收口后队列坞永不清）。 */
function discardSteer(s: SessionState, entryIds: readonly string[]): SessionState {
  const ids = new Set(entryIds);
  return { ...s, steerQueue: s.steerQueue.filter((item) => !ids.has(item.id)) };
}

export function applyChatEvent(s: SessionState, event: EventEnvelope, ts?: number): SessionState {
  switch (event.type) {
    case "chat.stream.delta": {
      const { messageId, delta } = event.payload;
      // instanceId 分流（T10c kind 判别，缺省/主实例 id/legacy "main" = 主流）：
      // SubAgent delta 只进卡片摘要尾窗与 channel 流式槽，不进主消息流
      if (event.instanceId !== undefined && !isMainChannel(event.instanceId, s.mainInstanceId)) {
        const iid = event.instanceId;
        const prev = s.channelStreams[iid];
        const stream =
          prev && prev.messageId === messageId
            ? { messageId, text: prev.text + delta }
            : { messageId, text: delta };
        return {
          ...s,
          instances: appendSummary(s.instances, iid, delta),
          channelStreams: { ...s.channelStreams, [iid]: stream },
        };
      }
      const streaming =
        s.streaming && s.streaming.messageId === messageId
          ? { messageId, text: s.streaming.text + delta, ts: s.streaming.ts }
          : { messageId, text: delta, ts: ts ?? 0 };
      // 主线 delta 到达 = 重试已成功、流恢复 → 清网络重试状态卡（P2 ⑦）；
      // T-glm-stream：正文 delta 即最近通道切 chat（GLM 同消息 thinking→正文
      // 连流，thinking.completed 迟至 message_end——phase 派生按此信号判段）
      return { ...s, streaming, engineRetrying: null, lastStreamKind: "chat" };
    }
    case "chat.message.completed": {
      const entry = event.payload.entry;
      // SubAgent 消息不进主消息流（F1.6，kind 判别）：定稿卡片摘要 + 入实例 channel
      // （user 消息 = 主线 agent_send 转投回放 → steer 注入标记；F1.2）
      const iid = event.instanceId ?? entry.instanceId;
      if (iid !== undefined && !isMainChannel(iid, s.mainInstanceId)) {
        if (entry.kind !== "message") return s;
        const streams = { ...s.channelStreams };
        delete streams[iid];
        const item: ChannelItem =
          entry.role === "user"
            ? entry.steerState !== undefined
              ? // 定向 steer 干预条目（CL-3，契约 §3.2 Q-3a 抽屉侧投影激活——
                // user+isSteer 且 instanceId=目标）：与主线 agent_send 转投回放
                //（普通 user，无 steerState）分物种
                { kind: "steer-directed", seq: s.nextChannelSeq, text: entry.content, ts: entry.ts, target: iid }
              : { kind: "steer", seq: s.nextChannelSeq, text: entry.content, ts: entry.ts }
            : { kind: "message", seq: s.nextChannelSeq, text: entry.content, ts: entry.ts };
        return {
          ...s,
          instances: finalizeSummary(s.instances, iid, entry.content),
          channelStreams: streams,
          nextChannelSeq: s.nextChannelSeq + 1,
          instanceChannels: {
            ...s.instanceChannels,
            [iid]: [...channelOf(s.instanceChannels, iid), item],
          },
        };
      }
      const cleared =
        entry.kind === "message" && entry.role === "assistant" ? null : s.streaming;
      // turn-echo 对账：本地 echo 原位换权威条目（id/ts 以 daemon 为准；React key
      // 变化触发一次静默重挂载——同 commit 同高同位，无视觉跳变）
      const echoIdx = localEchoIndex(s, entry);
      const entries =
        echoIdx === -1
          ? upsertEntry(s.entries, entry)
          : s.entries.map((e, i) => (i === echoIdx ? entry : e));
      // 零静默丢消息批：user 气泡权威投影到达 = chat.send 已被 daemon 接受
      //——清在途快照（connection.error 恢复面收口，不再恢复已成功的消息）
      const pendingSend = entry.kind === "message" && entry.role === "user" ? null : s.pendingSend;
      return { ...s, entries, streaming: cleared, pendingSend };
    }
    case "chat.turn.started":
      // 新轮开始：清上一轮的引擎错误卡（瞬态语义，终验热修）+ 网络重试卡（P2 ⑦）
      // currentTurnId 记录：后台未读游标对账锚（demote 时入 background.seen.turnId）
      // turn-echo 兜底：turn.started = daemon 已受理本条 chat.send，但旧 daemon 不回带
      // clientId 时 echo 永不对账——清所有未对账 LOCAL user echo（权威条目已到或将到）
      return {
        ...s,
        engineError: null,
        engineRetrying: null,
        currentTurnId: event.payload.turnId,
        entries: s.entries.filter((e) => !(e.kind === "message" && e.role === "user" && e.id.startsWith(LOCAL_PREFIX))),
      };
    case "chat.turn.completed":
      return { ...s, streaming: null, engineRetrying: null, currentTurnId: null };
    case "steer.queued": {
      // 定向帧（T2.3：信封 instanceId=目标）只认同目标 echo；缺省/主实例 id
      //（kind 判别）= 主线 echo（队列坞对账 / create-if-no-echo 建条目）。
      // 权威 ts（快照合并去重批）：payload.ts 优先；旧 daemon 缺席 → 信封到达
      // 时间（dispatcher 注入）兑底（与旧行为同源，仅定向对账消费）
      const iid = event.instanceId;
      return confirmSteerEcho(
        s,
        event.payload.entryId,
        iid !== undefined && !isMainChannel(iid, s.mainInstanceId) ? iid : undefined,
        event.payload.source,
        event.payload.text,
        event.payload.ts ?? ts,
      );
    }
    case "steer.drained":
      return drainSteer(s, event.payload.entryId, event.payload.source);
    case "steer.discarded":
      return discardSteer(s, event.payload.entryIds);
    // 终验热修：引擎/模型调用失败 → 错误卡片数据（provider 原文透传；
    // 瞬态卡存续到 error.entry 帧到达转正（error entry 批）或新 turn.started 兜底清除）
    case "engine.error":
      // P2 ⑦：最终失败换错误卡，重试状态卡同时收（两卡不叠加）
      return { ...s, engineError: { message: event.payload.message }, engineRetrying: null };
    // error entry 批：错误条目帧到达 → entries 原位追加（时间轴原位红条）
    // + 瞬态卡清除（同一错误不双显；SubAgent 帧已由 daemon mapper 抑制）
    case "error.entry":
      return { ...s, entries: upsertEntry(s.entries, event.payload.entry), engineError: null };
    // P2 ⑦ 网络重试批：LLM 瞬时失败退避等待可见反馈（状态卡数据；
    // 流恢复/最终失败/轮次终制清除——瞬态不落盘，快照重建天然归零）
    case "engine.retrying":
      return {
        ...s,
        engineRetrying: {
          attempt: event.payload.attempt,
          totalAttempts: event.payload.totalAttempts,
          waitMs: event.payload.waitMs,
          message: event.payload.message,
        },
      };
    case "tool.call.started":
    case "tool.call.result": {
      const entry = event.payload.entry;
      // SubAgent 内部工具调用只进 per-instance channel，不进主线事件流（F1.6，kind 判别）
      const iid = event.instanceId ?? entry.instanceId;
      if (iid !== undefined && !isMainChannel(iid, s.mainInstanceId)) {
        if (entry.kind !== "tool-call") return s;
        return upsertChannelEntry(s, iid, entry);
      }
      return { ...s, entries: upsertEntry(s.entries, entry) };
    }
    case "agent.state.changed": {
      const agentState = event.payload.state;
      // 终态清未确认本地 echo（拒绝回执窗口兜底）：echo 入坞后若 run 已收口
      //（abort/停止/引擎错误），steer.queued 确认帧将永不到达（daemon 拒绝
      // 注入只回 connection.error，无关联 id 可对账）——未确认 local echo 必须
      // 出坞，否则残留到下次快照重建。已确认条目不在此清（steer.discarded/
      // 快照重建负责）；steering/running 不清——本端 steer 的确认帧可能在
      // 路上（daemon 先发 steering 后发 steer.queued）。
      // turn-echo 同款兜底：终态时仍未对账的 LOCAL user echo（entry 侧）同清——
      // 旧 daemon 不回带 clientId / 帧丢失场景防残留。
      const isIdleish = agentState === "idle" || agentState === "aborting" || agentState === "stopped";
      const steerQueue = isIdleish
        ? s.steerQueue.filter((item) => item.confirmed || !item.id.startsWith(LOCAL_PREFIX))
        : s.steerQueue;
      const entries = isIdleish
        ? s.entries.filter((e) => !(e.kind === "message" && e.role === "user" && e.id.startsWith(LOCAL_PREFIX)))
        : s.entries;
      // idle 收流式态 + 网络重试卡（run 终结——含 abort 打断等待的场景）
      return {
        ...s,
        agentState,
        steerQueue,
        entries,
        streaming: agentState === "idle" ? null : s.streaming,
        engineRetrying: agentState === "idle" ? null : s.engineRetrying,
      };
    }
    default:
      return s;
  }
}
