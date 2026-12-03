/**
 * 消息流（widgets/chat-stream 聚合件）：投影 entries + SubAgent 时间轴内联卡
 * + 流式尾部气泡 + empty 态 + P-1s 分页胶囊（T3.2）。滚动语义：吸附态
 * （atBottomRef）下新内容贴底（scrollTop 直设）；用户上滚脱附后流式新内容
 * 不再拽回底部（scrollTop 保持），滚回底部经 1s 驻留（呼吸底线视觉提示）
 * 才恢复吸附——避免误触阈值即拽回的画面抖动；驻留期取消条件 = 用户主动
 * 滚离（scroll 事件采样——内容增长不触发 scroll 事件，驻留不被流式增长
 * 误取消）。历史前插保持视口锚定（增量在上方时按高度差补偿，不跳底）；
 * 会话切换（含首连/草稿转正）恒贴底 + 锚定基线重置 + 吸附态复位
 * （H-2：切换不得误判为前插吃旧会话陈旧高度）。加载更早唯一触发面 =
 * 分页胶囊点击（H-2：滚动到顶自动触发退役——scrollTop<=0 吃橡皮筋过冲/
 * 短内容恒 0/程序化落顶自触发三重误触发，且是 e2e beforeCount 竞态源头）。
 * 连接覆盖层等页面浮层经 children 挂进滚动容器（pages 层组装）。
 *
 * SubAgent 卡片插位（F1.1 + CL-1 v0.3 时间轴内联）：卡片按 DTO spawn 锚点
 * （anchorEntryId；daemon 组装期权威计算，shell 零推导）交织进 entries 序列
 * 原位渲染——锚点 id 引用抗分页前插；状态原位更新（queued→running→终态），
 * 终态卡留原位作历史；同锚点多卡保 spawn 先后序（instances 数组序）；锚 entry
 * 不在当前装载窗口（尾窗截断/翻页出窗）→ 卡片不渲染（Q-1b：无钉窗底、无
 * 占位、无补偿 UI）。
 * 同一事实单一呈现面——closure 注入文本不占消息位。
 *
 * v0.2（T3.2）→ 空态统一（用户裁决）：空态单一路径 SessionEmpty——草稿
 *（sessionId === null）与真实空会话（有 id 零条目）同构（HX 方标 + 呼吸
 * 文案 + 建议 chip；草稿仅多一行建会话提示，判别在 SessionEmpty 内部）；
 * P-1-draft-empty 独立草稿空态组件退役。
 * 主线 thinking 流式块（F2.3 streaming 态）插在 entries 之后、streaming 气泡
 * 之前；SubAgent 实例 thinking 流式槽位归抽屉消费（F1.6 实例分流）。
 * （生成中占位卡已退役：实时链工具批间隙/注入启动窗口与快照恢复同条件
 * 派生，驻滚动流的挂载-卸载循环即底部抖动源；生成中反馈由 ChatStatusBar
 * 右槽 WorkPhaseDot working 段承担——滚动容器外、高度恒定零布局参与。）
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, Fragment, type ReactNode } from "react";
import type { EntryDto, ErrorEntryDto, UsageDto } from "@helix/protocol";
import { isMainChannel } from "@/entities/session/model/session-reducer";
import { selectIsEmpty, useSession } from "@/entities/session/SessionContext";
import type { InstanceCardState } from "@/entities/session/model/session-reducer";
import MessageBubble from "./MessageBubble";
import SubAgentCard from "./SubAgentCard";
import ToolCardWithOriginal from "@/entities/session/ToolCardWithOriginal";
import DirectedSteer from "@/shared/ui/DirectedSteer";
import SystemInjectBar from "@/shared/ui/SystemInjectBar";
import SessionEmpty from "./SessionEmpty";
import LoadEarlier from "./P-1s-load-earlier";
import CompactionBar from "./CompactionBar";
import EngineErrorCard, { TurnErrorGroup } from "./EngineErrorCard";
import AskCard from "./AskCard";
import NetworkRetryCard from "./NetworkRetryCard";
import { ThinkingEntryView, ThinkingLiveView } from "@/shared/ui/ThinkingBlock";
import TurnFold, { markUserScroll } from "./TurnFold";

/**
 * 按轮分组（图片下行三级管线批·折叠卸载面）：user 消息（人说的——非注入
 * 细条/定向 steer）开启新轮；其余条目归当前轮。无 turnId 的旧条目/SubAgent
 * 条目按位置归组，不依赖 turnId 字段（缺省兼容）。返回 [turnKey, entries[]]
 * 序列——turnKey 取组首条 id（稳定、会话内唯一、分页前插不变）。
 */
function groupByTurns(entries: readonly EntryDto[]): Array<{ key: string; items: EntryDto[] }> {
  const groups: Array<{ key: string; items: EntryDto[] }> = [];
  for (const e of entries) {
    const startsTurn =
      e.kind === "message" &&
      e.role === "user" &&
      e.source !== "closure" &&
      e.source !== "progress" &&
      !(e.steerState !== undefined && e.instanceId !== undefined);
    if (startsTurn || groups.length === 0) groups.push({ key: e.id, items: [] });
    groups[groups.length - 1]!.items.push(e);
  }
  return groups;
}

/** 条目数达此值才启用折叠卸载（小会话零开销、零观察器）。 */
const FOLD_THRESHOLD = 120;
/** 恒展开的最近轮数（底部不能是一片占位条）。 */
const PIN_RECENT_TURNS = 3;

function EntryView({
  entry,
  mainInstanceId,
  turnUsage,
}: {
  entry: EntryDto;
  mainInstanceId: string;
  /** per-turn 账目表（SessionState.turnUsage；轮末 token 用量显示面查表源） */
  turnUsage: Record<string, UsageDto>;
}) {
  // 正向穷尽分发（EntryDto 四成员；新增 kind 时 default 分支编译报错）
  switch (entry.kind) {
    case "tool-call":
      return <ToolCardWithOriginal entry={entry} />;
    case "message":
      // 时间轴语义分层：气泡 = 人说的话，细条 = 系统的注入。source=closure/
      // progress 条目（SubAgent 收口/进展报告注入）渲染系统注入细条——判别
      // 优先于定向 steer（定向 entry source 缺省，两条件不重叠）
      if (entry.role === "user" && (entry.source === "closure" || entry.source === "progress")) {
        return <SystemInjectBar source={entry.source} text={entry.content} steerState={entry.steerState} />;
      }
      // CL-3 定向 steer（契约 §3.2 Q-3a 时间轴侧）：isSteer（DTO 面 = user +
      // steerState 携带）且非主实例（kind 判别：isMainChannel 单点，含 legacy
      // 缺省/"main" 推断）→ 定向细条（非气泡；判别不用 steerState——定向
      // entry steerState 恒 drained，T2.3 边界注记）；主线 steer / 普通消息沿既有气泡形态
      if (
        entry.role === "user" &&
        entry.steerState !== undefined &&
        entry.instanceId !== undefined &&
        !isMainChannel(entry.instanceId, mainInstanceId)
      ) {
        return <DirectedSteer target={entry.instanceId} text={entry.content} />;
      }
      // 轮末 token 用量（assistant 气泡 meta 行）：按 entry.turnId 查表——
      // 未到账/无 turnId/无账目 = undefined → 气泡不显示（骨架免闪烁）
      const bubbleTurnUsage =
        entry.role === "assistant" && entry.turnId !== undefined ? turnUsage[entry.turnId] : undefined;
      return <MessageBubble entry={entry} turnUsage={bubbleTurnUsage} />;
    case "thinking":
      return <ThinkingEntryView entry={entry} />;
    case "compaction":
      return <CompactionBar entry={entry} />;
    case "error":
      // 引擎错误体验批：error 条目改由 TurnErrorGroup 按 turnId 归组渲染
      //（MessageFlow 前置拦截，不进本分发；分支保留穷尽性检查）
      return null;
    default: {
      const exhaustive: never = entry;
      return exhaustive;
    }
  }
}

const noop = () => {};

/** 贴底判定阈值（px）：距底 ≤ 40 视为在底部（SubagentDrawer 同口径）。 */
const AT_BOTTOM_PX = 40;
/** 回底驻留时长（ms）：用户滚回底部后驻留满 1s 才恢复吸附（防误触阈值即拽回的抖动）。 */
const STICK_DWELL_MS = 1000;

interface MessageFlowProps {
  children?: ReactNode;
  /** 开实例抽屉（T4.3 接线；当前占位）——payload = instanceId（≡ agentId，AD-3） */
  onOpenInstance?: (instanceId: string) => void;
  /** M52：空态建议 chip 聚焦输入框回调（pages 层接线 Composer ref）。 */
  onFocusInput?: () => void;
}

/** 消息流窄接口（F5 批 #7 / TR-85：能力持有方暴露 imperative 句柄，替代
 *  top-bar 跨层 document.querySelectorAll DOM 直达；pages 装配层持 ref 接线）。 */
export interface MessageFlowHandle {
  /** 锚点滚动到本消息流内最后一条 compaction 里程碑条
   *  （reduced-motion 下直跳不平滑；无 compaction 条目时零动作）。 */
  scrollToLastCompaction(): void;
}

const MessageFlow = forwardRef<MessageFlowHandle, MessageFlowProps>(function MessageFlow({ children, onOpenInstance = noop, onFocusInput }, ref) {
  const { state, loadEarlierHistory } = useSession();
  const flowRef = useRef<HTMLElement>(null);

  // F5 批 #7：compaction 锚点滚动窄接口——DOM 查询限定本组件子树（自家渲染
  // 标记合法）；调用方（top-bar popover）经 pages 装配层 props 回调触发
  useImperativeHandle(ref, () => ({
    scrollToLastCompaction: () => {
      const root = flowRef.current;
      if (!root) return;
      const bars = root.querySelectorAll('.fb-wrap[data-kind="compaction"]');
      const el = bars[bars.length - 1];
      if (!(el instanceof HTMLElement)) return;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    },
  }), []);
  // 历史前插视口锚定：上一次布局后高度 + 首条 id（区分贴底与前插补偿）；
  // 会话基线（H-2：切换判定源——ref 不随会话切换重置会把旧会话高度/首条
  // id 喂给补偿公式，落点错乱）
  const prevHeightRef = useRef(0);
  /** 前插补偿基线：上一 commit 首条元素的 offsetTop（null = 无基线） */
  const prevFirstOffsetRef = useRef<number | null>(null);
  const prevFirstIdRef = useRef<string | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  // 贴底吸附态（初始吸附：新会话/流式默认跟随）；驻留计时与视觉提示态
  const atBottomRef = useRef(true);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [stickPending, setStickPending] = useState(false);

  const cancelStickDwell = useCallback(() => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    setStickPending(false);
  }, []);

  // 滚动监听只维护吸附态/驻留（不触发加载更早——H-2 退役语义保持）：
  // 已吸附时用户滚离 → 脱附；未吸附时用户滚回底部 → 1s 驻留（视觉提示）后
  // 正式吸附（直设贴底）；驻留期内用户主动滚离 → 取消。距底判定只在 scroll
  // 事件采样——内容增长不触发 scroll 事件，驻留不会被流式增长误取消。
  const onFlowScroll = useCallback(() => {
    const el = flowRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_PX;
    if (atBottomRef.current) {
      // 程序化贴底触发的 scroll 距底恒 ≈0，不会误入脱附分支
      if (!atBottom) atBottomRef.current = false;
      return;
    }
    if (!atBottom) {
      if (dwellTimerRef.current !== null) cancelStickDwell();
      return;
    }
    if (dwellTimerRef.current === null) {
      setStickPending(true);
      dwellTimerRef.current = setTimeout(() => {
        dwellTimerRef.current = null;
        setStickPending(false);
        atBottomRef.current = true;
        const cur = flowRef.current;
        if (cur) cur.scrollTop = cur.scrollHeight;
      }, STICK_DWELL_MS);
    }
  }, [cancelStickDwell]);

  // 卸载清驻留计时（防泄漏/卸载后 setState）
  useEffect(() => cancelStickDwell, [cancelStickDwell]);

  // 用户滚动意图标记（滚动背书不变式的写入面）：只认输入事件（滚轮 / 触控 / 键盘
  // 翻页），**不认 onScroll**——程序化滚动（贴底 scrollTop=scrollHeight / 折叠补偿）
  // 也触发 scroll 事件，若计入背书则几何环路重新成立。
  const markWheel = useCallback(() => markUserScroll(), []);
  const markTouch = useCallback(() => markUserScroll(), []);
  const markKey = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "PageUp" || e.key === "PageDown" || e.key === "Home" || e.key === "End" || e.key === " ") markUserScroll();
  }, []);

  // 主线 thinking 流式槽位（T10c：键 = 快照习得的主实例 id；局部常量供窄化）
  const mainThinkingStream = state.thinkingStreams[state.mainInstanceId];

  useLayoutEffect(() => {
    const el = flowRef.current;
    if (!el) return;
    // H-2：会话切换（含首连/草稿转正/切草稿）= 新视图——恒贴底 + 锚定基线
    // 重置并直返：本 commit 可能仍是旧 entries/loading 坍塌态（.session-active
    // display:none 高度≈0），基线采样一律推迟到同会话的下一个 commit
    if (state.sessionId !== prevSessionIdRef.current) {
      prevSessionIdRef.current = state.sessionId;
      prevFirstIdRef.current = null;
      prevFirstOffsetRef.current = null;
      prevHeightRef.current = 0;
      atBottomRef.current = true; // 新视图复位吸附态（取消未决驻留）
      cancelStickDwell();
      el.scrollTop = el.scrollHeight;
      return;
    }
    const firstId = state.entries[0]?.id ?? null;
    // 真前插（分页加载更早）与快照整体替换（consumers/snapshot.ts 尾窗漂移）
    // 区分：前插旧窗口完整保留——旧首条 id 仍在新 entries 中；快照替换首条
    // id 也变但旧首条已出窗，误判前插会用陈旧 prevHeight 补偿把吸附态用户
    // 摆到错误位置，应走吸附分支贴底。
    const isPrepend =
      prevFirstIdRef.current !== null &&
      firstId !== null &&
      firstId !== prevFirstIdRef.current &&
      state.entries.some((e) => e.id === prevFirstIdRef.current);
    if (isPrepend && prevFirstOffsetRef.current !== null) {
      // AD-1 前插：保持原首条在视口内的位置。基准 = 原首条元素此刻的
      // offsetTop（前插后它被推下的距离就是前插量），而非 scrollHeight 差——
      // 差值把同一 commit 内的骨架增减 / 折叠态变化一并算进去（分页骨架
      // 进出两次 commit 不对称 → 补偿偏差 → 视口边缘轮被推进折叠带 → 翻态环路）
      const prevFirstEl = el.querySelector<HTMLElement>(`[data-entry-id="${prevFirstIdRef.current}"]`);
      const nowTop = prevFirstEl ? prevFirstEl.offsetTop : null;
      if (nowTop !== null) {
        const delta = nowTop - prevFirstOffsetRef.current;
        el.scrollTop = el.scrollTop + delta;
      }
    } else if (atBottomRef.current) {
      // 仅吸附态贴底：用户上滚脱附后流式新内容不拽回底部
      el.scrollTop = el.scrollHeight;
    }
    prevHeightRef.current = el.scrollHeight;
    prevFirstIdRef.current = firstId;
    // 基线：当前首条元素相对滚动容器的位置（下一 commit 若前插，按它的位移补偿）
    const firstEl = firstId !== null ? el.querySelector<HTMLElement>(`[data-entry-id="${firstId}"]`) : null;
    prevFirstOffsetRef.current = firstEl ? firstEl.offsetTop : null;
  }, [
    cancelStickDwell,
    state.sessionId, // H-2：切换 commit 必入（loading 坍塌期重采基线）
    state.view, // H-2：快照到达（loading→ready）必入——entries 等长切换不失聪
    state.entries.length,
    state.streaming?.text,
    state.instances, // 卡片高度增长（queued→running/终态换行、流式摘要）——仅 length 不能捕获态转换
    state.mainInstanceId, // T10c：主实例 id 习得（快照）变化时重采基线（thinking 槽位键随之切换）
    state.thinkingStreams[state.mainInstanceId],
    state.turnUsage, // 轮末用量串到账使 assistant meta 行长出一行高度
    state.engineError !== null, // 终验热修：错误卡出入视口同样贴底
    state.pendingAsk !== null, // permission_request 批：申请卡出入视口同样贴底
  ]);

  // H-2：滚动到顶自动加载更早已退役（三重误触发 + e2e 竞态源头），加载更早
  // 唯一触发面 = 分页胶囊点击（LoadEarlier onLoad → loadEarlierHistory；
  // hasMore/loading 门控归 provider selectCanLoadEarlier）

  const empty = selectIsEmpty(state);

  // ── 错误条目轮次折叠（引擎错误体验批）：error entries 按 turnId 归组挂轮末 ──
  // 组锚 = 组内末条 error 原位（错误天然收轮：组渲染在轮尾，不迁位置）；
  // 非锚 error 条目零渲染（同轮合并不重复占位）。默认展开面 = 最后一轮错误组
  //（实时链：error.entry 落盘即当前轮；快照恢复：最后一轮——两链同规则）；
  // 历史轮默认折叠成徽标行，用户点击可覆盖。落盘/快照协议零改动（纯渲染层）。
  const { errorGroups, lastErrorTurnId } = useMemo(() => {
    const groups = new Map<string, ErrorEntryDto[]>();
    let lastTurn: string | null = null;
    for (const e of state.entries) {
      if (e.kind !== "error") continue;
      const list = groups.get(e.turnId) ?? [];
      list.push(e);
      groups.set(e.turnId, list);
      lastTurn = e.turnId;
    }
    return { errorGroups: groups, lastErrorTurnId: lastTurn };
  }, [state.entries]);
  // 用户展开覆盖（turnId → 强制态；缺省 = 默认规则）；会话切换重置（turnId 跨会话碰撞防御）
  const [errorExpandOverrides, setErrorExpandOverrides] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setErrorExpandOverrides({});
  }, [state.sessionId]);
  const renderErrorGroup = (entry: ErrorEntryDto) => {
    const group = errorGroups.get(entry.turnId);
    if (group === undefined) return null; // 防御：无组不渲染（不可达——组由同一 entries 构建）
    if (group[group.length - 1] !== entry) return null; // 非组锚：同轮前序 error 零渲染
    const expanded = errorExpandOverrides[entry.turnId] ?? entry.turnId === lastErrorTurnId;
    return (
      <TurnErrorGroup
        turnId={entry.turnId}
        errors={group}
        expanded={expanded}
        onToggle={() =>
          setErrorExpandOverrides((prev) => ({ ...prev, [entry.turnId]: !expanded }))
        }
      />
    );
  };

  // ── CL-1 v0.3 时间轴内联：按 DTO spawn 锚点把卡片交织进 entries 序列 ──
  // head = 流首锚点（null）；byAnchor = entry id → 该 entry 之后渲染的卡；
  // 锚 entry ∉ 当前装载窗口（尾窗截断/翻页出窗）→ 不进任何桶，卡片不渲染。
  // useMemo 收拢（code-review 低危组9）：仅随 entries/instances 变化重分桶，
  // 流式 chunk 等无关渲染零重算。
  const { headCards, byAnchor } = useMemo(() => {
    const head: InstanceCardState[] = [];
    const byAnchorMap = new Map<string, InstanceCardState[]>();
    const entryIds = new Set(state.entries.map((e) => e.id));
    for (const card of state.instances) {
      if (card.anchorEntryId === null) {
        head.push(card);
      } else if (entryIds.has(card.anchorEntryId)) {
        const list = byAnchorMap.get(card.anchorEntryId) ?? [];
        list.push(card);
        byAnchorMap.set(card.anchorEntryId, list);
      }
      // else：锚出窗 → 卡片不渲染（无兜底桶）
    }
    return { headCards: head, byAnchor: byAnchorMap };
  }, [state.entries, state.instances]);
  const renderCard = (card: InstanceCardState) => (
    <SubAgentCard key={card.instanceId} card={card} onOpenDrawer={onOpenInstance} />
  );

  // ── 折叠卸载（图片下行三级管线批）：条目达阈值时按轮包 TurnFold，远离视口
  // 的旧轮卸载为占位条（DOM/子组件状态释放）；entries 数据零改动。最近 N 轮
  // + 流式中的尾轮恒展开。byAnchor 卡片随锚 entry 同组挂载（卡在轮内原位）。
  const foldEnabled = state.entries.length >= FOLD_THRESHOLD;
  const turnGroups = useMemo(() => (foldEnabled ? groupByTurns(state.entries) : null), [foldEnabled, state.entries]);
  const renderEntry = (entry: EntryDto) => (
    <div key={entry.id} className="entry-anchor" data-entry-id={entry.id}>
      {entry.kind === "error" ? (
        renderErrorGroup(entry)
      ) : (
        <EntryView entry={entry} mainInstanceId={state.mainInstanceId} turnUsage={state.turnUsage} />
      )}
      {byAnchor.get(entry.id)?.map(renderCard)}
    </div>
  );

  return (
    <div className="msg-flow-wrap">
      <main className="msg-flow" ref={flowRef} onScroll={onFlowScroll} onWheel={markWheel} onTouchMove={markTouch} onKeyDown={markKey}>
      <div className="flow-inner">
        <div className="session-active">
          <LoadEarlier
            paged={state.history.paged}
            hasMore={state.history.hasMore}
            loading={state.history.loading}
            loaded={state.entries.length}
            total={state.history.total}
            onLoad={loadEarlierHistory}
          />
          {headCards.map(renderCard)}
          {turnGroups === null
            ? state.entries.map(renderEntry)
            : turnGroups.map((g, gi) => (
                <TurnFold
                  key={g.key}
                  turnKey={g.key}
                  count={g.items.length}
                  pinned={gi >= turnGroups.length - PIN_RECENT_TURNS || state.streaming !== null && gi === turnGroups.length - 1}
                  // 首帧折叠只对会话首次加载的远端轮生效；翻页前插的轮是用户要看的，
                  // 初值展开由观察决定（首帧在视口附近 → 展开；滚离后自然折叠）
                  initialFold={!state.history.paged && gi < turnGroups.length - PIN_RECENT_TURNS}
                  sessionId={state.sessionId}
                >
                  {g.items.map(renderEntry)}
                </TurnFold>
              ))}
          {mainThinkingStream !== undefined && (
            <ThinkingLiveView text={mainThinkingStream} />
          )}
          {state.streaming && (
            <MessageBubble
              key={state.streaming.messageId}
              entry={{
                kind: "message",
                id: `streaming-${state.streaming.messageId}`,
                role: "assistant",
                content: "",
                // ts 定格为流开始时刻（streaming 槽携带首 delta ts，code-review
                // 低危组9）——气泡 meta 时间戳不再随渲染漂移
                ts: state.streaming.ts,
              }}
              streaming
              streamingText={state.streaming.text}
            />
          )}
          {/* P2 ⑦ 网络重试批：退避等待状态卡（瞬态；流恢复即清，最终失败换错误卡） */}
          <NetworkRetryCard />
          {/* 终验热修：引擎/模型失败卡（瞬态；随轮清除） */}
          <EngineErrorCard />
          {/* permission_request 批：提权执行申请问答卡（瞬态；resolved 帧/快照收口） */}
          <AskCard />
        </div>
        {/* 空态统一：草稿/真实空会话同构 SessionEmpty（草稿差异行组件内部判） */}
        {empty && <SessionEmpty onFocusInput={onFocusInput} />}
      </div>
      {children /* conn-overlay 等浮层（pages 层组装） */}
      </main>
      {/* 回底驻留视觉提示：用户滚回底部后 1s 驻留期的呼吸底线（正式吸附即消）；
          钉 wrap 底部不驻滚动容器（E-89 同构——勿 sticky/absolute 进滚动流） */}
      {stickPending && <div className="snap-dwell" data-testid="snap-dwell" aria-hidden="true" />}
      {/* T1：SteerQueueDock/WorkPhaseDot 浮动钉位已收拢 ChatStatusBar
          状态行（pages 层 ChatPage 装配，位于本组件与 composer 之间） */}
    </div>
  );
});

export default MessageFlow;
