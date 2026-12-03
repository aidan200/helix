// @vitest-environment jsdom
/**
 * MessageFlow 挂载测试（thinking 三态分流；消费 T4.1 槽位）。
 *
 * 自 ThinkingBlock.test.tsx 拆出（T4.3：ThinkingBlock 上移 shared/ui 后，
 * MessageFlow 集成断言按 FSD 分层归位 widgets/chat-stream）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import type { EntryDto, ErrorEntryDto, EventEnvelope, ThinkingEntryDto } from "@helix/protocol";
import { createInitialSessionState, sessionReducer, type SessionState } from "@/entities/session/model/session-reducer";

// ── SessionContext mock（state 注入；selectIsEmpty 等保持真体）──
const stateRef: { current: SessionState } = { current: createInitialSessionState() };
/** loadEarlierHistory 探针（H-2：滚动触发退役 / 按钮唯一触发面断言）。 */
const loadEarlierSpy = vi.fn();
/** setDraft 探针（空态统一：草稿/真实空会话同构 SessionEmpty，chip 回填断言）。 */
const setDraftSpy = vi.fn();
vi.mock("@/entities/session/SessionContext", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/entities/session/SessionContext")>();
  return {
    ...orig,
    useSession: () => ({ state: stateRef.current, loadEarlierHistory: loadEarlierSpy, setDraft: setDraftSpy }),
  };
});

import MessageFlow, { type MessageFlowHandle } from "./MessageFlow";
import { __resetTurnFoldMemory, markUserScroll } from "./TurnFold";

function ui(node: React.ReactElement) {
  return render(<I18nProvider>{node}</I18nProvider>);
}

function thinkEntry(over: Partial<ThinkingEntryDto> = {}): ThinkingEntryDto {
  return {
    kind: "thinking",
    id: "think-1",
    instanceId: "main",
    text: "盘点当前态：并发预算 3，前三个立即执行，依赖扫描进 FIFO 队列。",
    durationMs: 12_400,
    createdAt: "2026-08-16T14:02:00+08:00",
    ...over,
  };
}

afterEach(cleanup);

// jsdom navigator.language 默认 en-US：钉 zh-CN（产品断言语言，AG-14 白名单键）
localStorage.setItem("helix-lang", "zh-CN");

/** 空态统一（F(1.2).1 修订）：草稿（sessionId=null）与真实空会话（有 id 零
 *  条目）同构 SessionEmpty——HX 方标 + 呼吸文案 + 三枚建议 chip；草稿仅多
 *  一行「发送第一条消息后将创建会话」条件提示（消除手动新建 vs 管家建的
 *  空态不一致，用户裁决）。 */
describe("MessageFlow 空态统一（草稿/真实空会话同构 SessionEmpty）", () => {
  /** 草稿空态：手动新建会话（sessionId=null；connected 即 empty 成立）。 */
  const draftState = (): SessionState => ({
    ...createInitialSessionState(),
    sessionId: null,
    conn: "connected",
    view: "ready",
  });
  /** 真实空会话：管家建的、有 id 零条目。 */
  const realEmptyState = (): SessionState => ({
    ...createInitialSessionState(),
    sessionId: "s1",
    conn: "connected",
    view: "ready",
  });

  it("草稿空态：SessionEmpty 形态——HX 方标 + 三枚建议 chip + 草稿提示行；独立 DraftEmpty 退役", () => {
    stateRef.current = draftState();
    ui(<MessageFlow />);
    const root = document.querySelector(".session-empty")!;
    expect(root).not.toBeNull();
    expect(root.querySelector(".empty-logo")!.textContent).toBe("HX");
    expect(root.querySelectorAll(".empty-suggest button")).toHaveLength(3);
    expect(root.querySelector(".empty-hint")!.textContent).toContain("发送第一条消息后将创建会话");
    // P-1-draft-empty 独立容器退役：草稿不再走另一套空态
    expect(document.querySelector(".draft-empty")).toBeNull();
  });

  it("真实空会话：同构形态——HX 方标 + 三枚 chip 齐；无草稿提示行", () => {
    stateRef.current = realEmptyState();
    ui(<MessageFlow />);
    const root = document.querySelector(".session-empty")!;
    expect(root.querySelector(".empty-logo")!.textContent).toBe("HX");
    expect(root.querySelectorAll(".empty-suggest button")).toHaveLength(3);
    expect(root.querySelector(".empty-hint")).toBeNull();
  });

  it("草稿态建议 chip 点击 → 回填草稿 + 聚焦回调（setDraft 草稿态合法）", () => {
    stateRef.current = draftState();
    const focusSpy = vi.fn();
    ui(<MessageFlow onFocusInput={focusSpy} />);
    fireEvent.click(document.querySelector(".empty-suggest button")!);
    expect(setDraftSpy).toHaveBeenCalledWith("读一下 packages/protocol 的结构");
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * 消息流 SubAgent 卡片时间轴内联（T5.5；task brief §4.2）：卡片按 spawn 锚点
 * 交织进 entries 序列原位渲染（替代末尾 .sa-cards 汇聚块）；状态原位更新、
 * 终态留原位；同锚点多卡保 spawn 先后序。
 */
describe("MessageFlow SubAgent 卡片时间轴内联（T5.5）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle" },
  };
  const completedMsg = (id: string): EventEnvelope => ({
    v: 0,
    type: "chat.message.completed",
    payload: { entry: { kind: "message", id, role: "assistant", content: `text-${id}`, ts: 1 } },
  });
  const spawn = (agentId: string, anchorEntryId: string | null): EventEnvelope => ({
    v: 0,
    type: "agent.spawned",
    payload: { agentId, task: `task-${agentId}`, profileKind: "subagent-worker", anchorEntryId },
  });
  const play = (events: EventEnvelope[]): SessionState =>
    events.reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());

  /** 文档序比较（entries 与卡片交织断言）：compareDocumentPosition 跨包裹层 */
  const orderOf = (el: Element): number => {
    const kids = Array.from(document.querySelectorAll(".session-active .msg, .session-active .sa-card"));
    return kids.findIndex((k) => k === el || k.contains(el));
  };
  const entryEl = (id: string) => screen.getByText(`text-${id}`).closest(".msg")!;
  const cardEl = (id: string) => document.querySelector(`.sa-card[data-instance="${id}"]`)!;

  it("卡片按 spawn 锚点交织进 entries 序列（m1 → 卡 → m2）", () => {
    stateRef.current = play([welcome, completedMsg("m1"), spawn("a1", "m1"), completedMsg("m2")]);
    ui(<MessageFlow />);
    expect(orderOf(entryEl("m1"))).toBeLessThan(orderOf(cardEl("a1")));
    expect(orderOf(cardEl("a1"))).toBeLessThan(orderOf(entryEl("m2")));
  });

  it("状态原位更新：running→done 终态卡留原位", () => {
    stateRef.current = play([
      welcome,
      completedMsg("m1"),
      spawn("a1", "m1"),
      completedMsg("m2"),
      {
        v: 0,
        type: "agent.completed",
        payload: { agentId: "a1", closure: { status: "done", summary: "收口" } },
      } as EventEnvelope,
    ]);
    ui(<MessageFlow />);
    const card = cardEl("a1");
    expect(card.classList.contains("done")).toBe(true);
    expect(orderOf(entryEl("m1"))).toBeLessThan(orderOf(card));
    expect(orderOf(card)).toBeLessThan(orderOf(entryEl("m2")));
  });

  it("末尾 .sa-cards 汇聚块已移除", () => {
    stateRef.current = play([welcome, completedMsg("m1"), spawn("a1", "m1")]);
    ui(<MessageFlow />);
    expect(document.querySelector(".sa-cards")).toBeNull();
  });

  it("无 entries 时 spawn 卡片渲染在后续 entries 之前（流首锚点）", () => {
    stateRef.current = play([welcome, spawn("a1", null), completedMsg("m1")]);
    ui(<MessageFlow />);
    expect(orderOf(cardEl("a1"))).toBeLessThan(orderOf(entryEl("m1")));
  });

  it("同锚点多卡按 spawn 先后排序", () => {
    stateRef.current = play([welcome, completedMsg("m1"), spawn("a1", "m1"), spawn("a2", "m1"), completedMsg("m2")]);
    ui(<MessageFlow />);
    expect(orderOf(cardEl("a1"))).toBeLessThan(orderOf(cardEl("a2")));
    expect(orderOf(cardEl("a2"))).toBeLessThan(orderOf(entryEl("m2")));
  });
});

describe("MessageFlow 挂载（三态分流；消费 T4.1 槽位）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle" },
  };
  const snapshot: EventEnvelope = {
    v: 0,
    type: "session.snapshot",
    payload: {
      snapshot: {
        sessionId: "s1",
        model: "claude-sonnet-4-5",
        agentState: "idle",
        revision: 1,
        entries: [thinkEntry()],
      },
    },
  };

  it("entries 含 thinking entry → 💭 折叠条渲染（complete 态入流）", () => {
    stateRef.current = [welcome, snapshot].reduce(
      (s, e) => sessionReducer(s, { type: "event", event: e }),
      createInitialSessionState(),
    );
    ui(<MessageFlow />);
    expect(document.querySelector('.fb-wrap[data-kind="thinking"]')).not.toBeNull();
    expect(document.querySelector(".think-live")).toBeNull();
  });

  it("thinkingStreams.main 有值 → think-live 流式块渲染；delta 累积可见", () => {
    stateRef.current = [
      welcome,
      { v: 0, type: "thinking.stream.delta", payload: { instanceId: "main", delta: "第一段" } } as EventEnvelope,
      { v: 0, type: "thinking.stream.delta", payload: { instanceId: "main", delta: "·第二段" } } as EventEnvelope,
    ].reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());
    ui(<MessageFlow />);
    expect(screen.getByText("第一段·第二段")).toBeTruthy();
    expect(screen.getByText("思考中")).toBeTruthy();
  });

  it("无 thinking 消息零渲染：无 entry 且槽位空 → 折叠条与流式块都不出现", () => {
    stateRef.current = [welcome, { ...snapshot, payload: { snapshot: { ...snapshot.payload.snapshot, entries: [] } } }].reduce(
      (s, e) => sessionReducer(s, { type: "event", event: e }),
      createInitialSessionState(),
    );
    ui(<MessageFlow />);
    expect(document.querySelector(".think-live")).toBeNull();
    expect(document.querySelector('.fb-wrap[data-kind="thinking"]')).toBeNull();
  });

  it("SubAgent 实例 thinking 流式槽位不进主消息流（F1.6 分流；归抽屉 T4.3 消费）", () => {
    stateRef.current = [
      welcome,
      { v: 0, type: "agent.spawned", payload: { agentId: "agent-1", task: "t", profileKind: "subagent-worker" } } as EventEnvelope,
      { v: 0, type: "thinking.stream.delta", payload: { instanceId: "agent-1", delta: "sub 思考" } } as EventEnvelope,
    ].reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());
    ui(<MessageFlow />);
    expect(document.querySelector(".think-live")).toBeNull();
  });

  it("T10c：新形态主实例 steer 条目（agent-<hex>）渲染普通气泡；SubAgent 定向条目才渲染细条", () => {
    // 主实例 id 习得自快照 instances kind=main（agent-m1）；定向 steer 判别
    // = kind 判别（≠main id）而非字面值——主实例 steer 回归普通气泡
    const snap: EventEnvelope = {
      v: 0,
      type: "session.snapshot",
      payload: {
        snapshot: {
          sessionId: "s1",
          model: "claude-sonnet-4-5",
          agentState: "idle",
          revision: 2,
          entries: [
            { kind: "message", id: "st-1", role: "user", content: "主线 steer", ts: 1, steerState: "drained", instanceId: "agent-m1" },
            { kind: "message", id: "st-2", role: "user", content: "定向干预", ts: 2, steerState: "drained", instanceId: "agent-s1" },
          ],
          instances: [
            { instanceId: "agent-m1", kind: "main", profileKind: "main-session", state: "running", createdAt: "2026-08-16T14:00:00.000Z" },
          ],
        },
      },
    };
    stateRef.current = [welcome, snap].reduce(
      (s, e) => sessionReducer(s, { type: "event", event: e }),
      createInitialSessionState(),
    );
    ui(<MessageFlow />);
    expect(document.querySelectorAll('[data-kind="steer-directed"]')).toHaveLength(1);
    expect(document.querySelector('[data-target="agent-s1"]')).not.toBeNull();
    expect(screen.getByText("主线 steer")).toBeTruthy(); // 主实例 steer = 普通气泡
  });

  it("系统注入细条化：主实例 source=closure/progress 条目渲染细条（非气泡）；source=user/缺省保持气泡；queued steer 归队列坞", () => {
    // 时间轴语义分层：气泡 = 人说的话，细条 = 系统的注入（closure/progress）。
    // source 判别优先于 instanceId——主实例的 closure/progress 条目同样细条化；
    // drain 落盘语义：快照里 steerState=queued 的条目抽取归队列坞（不上时间轴）
    const snap: EventEnvelope = {
      v: 0,
      type: "session.snapshot",
      payload: {
        snapshot: {
          sessionId: "s1",
          model: "claude-sonnet-4-5",
          agentState: "idle",
          revision: 2,
          entries: [
            { kind: "message", id: "u-1", role: "user", content: "用户原话", ts: 1, instanceId: "agent-m1" },
            { kind: "message", id: "c-1", role: "user", content: "agent-3 closure: 收口摘要", ts: 2, source: "closure", instanceId: "agent-m1" },
            { kind: "message", id: "p-1", role: "user", content: "进展报告中", ts: 3, source: "progress", steerState: "drained", instanceId: "agent-m1" },
            { kind: "message", id: "s-1", role: "user", content: "手动 steer", ts: 4, source: "user", steerState: "drained", instanceId: "agent-m1" },
            { kind: "message", id: "q-1", role: "user", content: "排队中的 steer", ts: 5, steerState: "queued", instanceId: "agent-m1" },
          ],
          pendingSteer: [{ entryId: "q-1", text: "排队中的 steer" }],
          instances: [
            { instanceId: "agent-m1", kind: "main", profileKind: "main-session", state: "running", createdAt: "2026-08-16T14:00:00.000Z" },
          ],
        },
      },
    };
    stateRef.current = [welcome, snap].reduce(
      (s, e) => sessionReducer(s, { type: "event", event: e }),
      createInitialSessionState(),
    );
    ui(<MessageFlow />);
    const injects = document.querySelectorAll('[data-kind="system-inject"]');
    expect(injects).toHaveLength(2);
    expect(document.querySelector('[data-source="closure"]')!.textContent).toContain("agent-3 closure: 收口摘要");
    expect(document.querySelector('[data-source="progress"]')!.textContent).toContain("进展报告中");
    // 细条不披气泡形态；用户原话与手动 steer（drained 落盘）仍是气泡
    expect(document.querySelector('[data-source="closure"]')!.closest(".msg")).toBeNull();
    expect(screen.getByText("用户原话").closest(".msg")).not.toBeNull();
    expect(screen.getByText("手动 steer").closest(".msg")).not.toBeNull();
    // queued steer 不上时间轴（时间轴面断言）；坞已随 T1 迁 ChatStatusBar 状态行左槽
    expect(screen.queryByText("排队中的 steer")?.closest(".msg") ?? null).toBeNull();
    expect(document.querySelector('[data-kind="steer-dock"]')).toBeNull();
  });
});

// ── H-2 热修：滚动语义（去滚动触发 + 切换贴底 + 前插补偿回归）────────

describe("MessageFlow 滚动语义（H-2 热修）", () => {
  const msg = (id: string) =>
    ({ kind: "message", id, role: "user", content: `text-${id}`, ts: 1 }) as const;
  const stateWith = (sessionId: string, ids: string[]): SessionState => ({
    ...createInitialSessionState(),
    sessionId,
    view: "ready",
    entries: ids.map((id) => msg(id)),
    history: { hasMore: true, nextCursor: "cursor-1", loading: false, total: 99, paged: false },
  });
  const flowEl = () => document.querySelector<HTMLElement>(".msg-flow")!;
  /** jsdom 无布局：scrollHeight 以 own property 注入（configurable 可重定义）。 */
  const setScrollHeight = (h: number) =>
    Object.defineProperty(flowEl(), "scrollHeight", { value: h, configurable: true });
  const renderFlow = () => render(<I18nProvider><MessageFlow /></I18nProvider>);

  beforeEach(() => loadEarlierSpy.mockClear());

  it("滚顶不再触发 loadEarlier（滚动监听退役）；胶囊按钮为唯一触发面", () => {
    const s = stateWith("sA", ["m1", "m2"]);
    stateRef.current = { ...s, history: { ...s.history, paged: true } };
    renderFlow();
    fireEvent.scroll(flowEl(), { target: { scrollTop: 0 } });
    expect(loadEarlierSpy).not.toHaveBeenCalled();
    // 按钮通道保留（胶囊可点 → 触发一次）
    fireEvent.click(screen.getByText(/加载更早的消息/));
    expect(loadEarlierSpy).toHaveBeenCalledTimes(1);
  });

  it("会话切换 → 贴底（不误判为前插吃旧会话陈旧高度）", () => {
    stateRef.current = stateWith("sA", ["m1", "m2"]);
    const { rerender } = renderFlow();
    // 旧会话内容高 1000：追加一条同会话消息采样锚定基线（非前插 → 贴底）
    setScrollHeight(1000);
    stateRef.current = stateWith("sA", ["m1", "m2", "m3"]);
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(1000);
    // 模拟切换 loading 期内容坍塌：浏览器把 scrollTop 夹到 0（jsdom 无夹取，手动模拟）
    flowEl().scrollTop = 0;
    // 快照到达：新会话更短（高 300）。误判前插时补偿 = 300-1000+0 = -700
    setScrollHeight(300);
    stateRef.current = stateWith("sB", ["n1"]);
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(300); // 贴底 = scrollHeight
  });

  it("同会话前插 → 视口锚定补偿保持（回归守护）", () => {
    stateRef.current = stateWith("sA", ["m1", "m2"]);
    const { rerender } = renderFlow();
    setScrollHeight(1000);
    stateRef.current = stateWith("sA", ["m1", "m2", "m3"]);
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    // 用户滚到顶（scrollTop=0）→ 前插一页（新首条 m0，新增高度 300）
    flowEl().scrollTop = 0;
    setScrollHeight(1300);
    stateRef.current = stateWith("sA", ["m0", "m1", "m2", "m3"]);
    // 前插后原首条 m1 被推下 300（补偿基准 = 它的 offsetTop 位移，非 scrollHeight 差）
    const m1El = document.querySelector<HTMLElement>('[data-entry-id="m1"]')!;
    Object.defineProperty(m1El, "offsetTop", { value: 300, configurable: true });
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(300); // 原首条保持在视口原位
    // 用户已股附（上滚）：此后非前插 commit 不走贴底，scrollTop 不动
    flowEl().scrollTop = 300;
    fireEvent.scroll(flowEl(), { target: { scrollTop: 300 } });
    // 骨架进出 / 折叠态变化改 scrollHeight 但首条不变 → 非前插、非吸附 → 不动
    setScrollHeight(1400);
    stateRef.current = stateWith("sA", ["m0", "m1", "m2", "m3"]);
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(300);
  });

  it("同会话快照整体替换（旧首条已出窗）→ 不误判前插，吸附态贴底（不吃陈旧 prevHeight 补偿）", () => {
    // 重连恢复尾窗漂移场景（consumers/snapshot.ts entries 整体替换）：
    // 首条 id 必变但旧首条已不在新 entries——非真前插。
    stateRef.current = stateWith("sA", ["m1", "m2", "m3"]);
    const { rerender } = renderFlow();
    // 追加一条采样锚定基线（非前插 → 贴底；prevHeight=1000，prevFirstId=m1）
    setScrollHeight(1000);
    stateRef.current = stateWith("sA", ["m1", "m2", "m3", "m4"]);
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(1000);
    // 用户微上滚 30px（仍在 AT_BOTTOM_PX 阈值内，吸附态保持）
    flowEl().scrollTop = 970;
    fireEvent.scroll(flowEl(), { target: { scrollTop: 970 } });
    // 快照整体替换：尾窗漂移 → m1/m2 出窗（新首条 m3，长度 4→5 触发 effect）
    setScrollHeight(800);
    stateRef.current = stateWith("sA", ["m3", "m4", "m5", "m6", "m7"]);
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    // 误判前插时补偿 = 800-1000+970 = 770；正确行为 = 吸附贴底 800
    expect(flowEl().scrollTop).toBe(800);
  });

  // ── 高度增长跟随（依赖面）：吸附态下「长度不变、身份变」的内容增长也必须贴底
  //（旧依赖集只有 instances.length，态转换/用量串到账两类增长不跟随，要等下次
  // 依赖触发才拉回——TR-194 已述残余形态）──
  const instCard = (state: SessionState["instances"][number]["state"]): SessionState["instances"][number] => ({
    instanceId: "a1",
    task: "task-a1",
    profileKind: "subagent-worker",
    state,
    streamSummary: "",
    anchorEntryId: "m1",
  });

  it("SubAgent 卡片态转换（queued→running，数组长度不变）→ 吸附态贴底跟随高度", () => {
    stateRef.current = {
      ...stateWith("sA", ["m1"]),
      instances: [instCard("queued")],
    };
    const { rerender } = renderFlow();
    setScrollHeight(1000);
    stateRef.current = {
      ...stateWith("sA", ["m1"]),
      instances: [instCard("running")],
    };
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    // 态转换长出新行：高度 1000→1200，吸附态必须同 commit 贴底
    setScrollHeight(1200);
    stateRef.current = {
      ...stateWith("sA", ["m1"]),
      instances: [instCard("done")],
    };
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(1200);
  });

  it("轮末用量串到账（turnUsage 身份变、entries 长度不变）→ 吸附态贴底跟随", () => {
    const usage = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 15,
      cost: 0.001,
    };
    stateRef.current = stateWith("sA", ["m1", "m2"]);
    const { rerender } = renderFlow();
    setScrollHeight(900);
    stateRef.current = { ...stateWith("sA", ["m1", "m2"]), turnUsage: { t1: usage } };
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    // 用量串到账使 assistant meta 行多出一行高度：其余依赖（entries 长度/
    // 流式文本）都不变，只有 turnUsage 身份变——不跟随则停在 900
    setScrollHeight(950);
    stateRef.current = { ...stateWith("sA", ["m1", "m2"]), turnUsage: { t1: usage } };
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(950);
  });
});

// ── 回底驻留吸附（1s dwell）：上滚脱附 / 回底驻留视觉 / 期满吸附 / 驻留取消 ──

describe("MessageFlow 回底驻留吸附（1s dwell）", () => {
  const msg = (id: string) =>
    ({ kind: "message", id, role: "user", content: `text-${id}`, ts: 1 }) as const;
  const stateWith = (sessionId: string, ids: string[], streaming: string | null = null): SessionState => ({
    ...createInitialSessionState(),
    sessionId,
    view: "ready",
    entries: ids.map((id) => msg(id)),
    streaming: streaming === null ? null : { messageId: "sm-1", text: streaming, ts: 1 },
    history: { hasMore: true, nextCursor: "cursor-1", loading: false, total: 99, paged: false },
  });
  const flowEl = () => document.querySelector<HTMLElement>(".msg-flow")!;
  const setScrollHeight = (h: number) =>
    Object.defineProperty(flowEl(), "scrollHeight", { value: h, configurable: true });
  const renderFlow = () => render(<I18nProvider><MessageFlow /></I18nProvider>);
  /** 快进到「吸附态且已贴底」（初始吸附，追加流式 chunk 采样基线）。 */
  const engageAtBottom = (rerender: (n: React.ReactElement) => void) => {
    setScrollHeight(1000);
    stateRef.current = stateWith("sA", ["m1", "m2"], "chunk-1");
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(1000); // 吸附态跟随贴底
  };

  afterEach(() => vi.useRealTimers());

  it("用户上滚脱附后：流式 chunk 不再拽回底部（scrollTop 保持）", () => {
    stateRef.current = stateWith("sA", ["m1", "m2"]);
    const { rerender } = renderFlow();
    engageAtBottom(rerender);
    // 用户上滚（距底 700 > 40）→ 脱附
    fireEvent.scroll(flowEl(), { target: { scrollTop: 300 } });
    setScrollHeight(1200);
    stateRef.current = stateWith("sA", ["m1", "m2"], "chunk-2");
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(300);
  });

  it("滚回底部 → 1s 驻留（视觉提示）→ 期满正式吸附", () => {
    vi.useFakeTimers();
    stateRef.current = stateWith("sA", ["m1", "m2"]);
    const { rerender } = renderFlow();
    engageAtBottom(rerender);
    fireEvent.scroll(flowEl(), { target: { scrollTop: 300 } }); // 脱附
    // 用户滚回底部（距底 30 ≤ 40）→ 驻留开始，呼吸底线出现
    fireEvent.scroll(flowEl(), { target: { scrollTop: 970 } });
    expect(screen.queryByTestId("snap-dwell")).not.toBeNull();
    // 驻留期内流式增长：视口不被拽动（内容增长不触发 scroll，驻留不误取消）
    setScrollHeight(1200);
    stateRef.current = stateWith("sA", ["m1", "m2"], "chunk-2");
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(970);
    // 驻留满 1s → 正式吸附：贴到新底部 + 视觉提示消失；后续 chunk 恢复跟随
    act(() => vi.advanceTimersByTime(1000));
    expect(flowEl().scrollTop).toBe(1200);
    expect(screen.queryByTestId("snap-dwell")).toBeNull();
    setScrollHeight(1400);
    stateRef.current = stateWith("sA", ["m1", "m2"], "chunk-3");
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(1400);
  });

  it("驻留期内用户主动滚离 → 驻留取消（提示消失，期满不吸附）", () => {
    vi.useFakeTimers();
    stateRef.current = stateWith("sA", ["m1", "m2"]);
    const { rerender } = renderFlow();
    engageAtBottom(rerender);
    fireEvent.scroll(flowEl(), { target: { scrollTop: 300 } }); // 脱附
    fireEvent.scroll(flowEl(), { target: { scrollTop: 970 } }); // 回底 → 驻留开始
    expect(screen.queryByTestId("snap-dwell")).not.toBeNull();
    fireEvent.scroll(flowEl(), { target: { scrollTop: 500 } }); // 驻留期内滚离 → 取消
    expect(screen.queryByTestId("snap-dwell")).toBeNull();
    act(() => vi.advanceTimersByTime(1500));
    setScrollHeight(1200);
    stateRef.current = stateWith("sA", ["m1", "m2"], "chunk-2");
    rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    expect(flowEl().scrollTop).toBe(500); // 未吸附：流式不拽回
  });
});

// ── T9 图片渲染：user 气泡与工具卡缩略图（MessageBubble/ToolCard 共用 ImageStrip） ──

describe("T9 图片渲染（气泡 + 工具卡缩略图）", () => {
  const play = (events: EventEnvelope[]): SessionState =>
    events.reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());
  const TINY_PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

  it("user 消息携带 images → 气泡渲染缩略图（img src = data URL）", () => {
    const s = play([
      {
        v: 0,
        type: "chat.message.completed",
        payload: {
          entry: {
            kind: "message",
            id: "m-img",
            role: "user",
            content: "看图",
            ts: 2,
            images: [TINY_PNG],
          },
        },
      } satisfies EventEnvelope,
    ]);
    stateRef.current = { ...s, view: "ready", entries: s.entries };
    ui(<MessageFlow />);
    const img = screen.getAllByRole("img")[0]!;
    expect(img.getAttribute("src")).toBe(TINY_PNG);
    expect(img.closest(".msg")).not.toBeNull();
  });

  it("工具卡携带 images → 卡体渲染缩略图（展开后可见）", () => {
    const s = play([
      {
        v: 0,
        type: "tool.call.result",
        payload: {
          entry: {
            kind: "tool-call",
            id: "t-img",
            name: "browser",
            args: "{}",
            result: '{"saved":"/tmp/s.png"}',
            state: "done",
            durationMs: 5,
            ts: 3,
            images: [TINY_PNG],
          },
        },
      } satisfies EventEnvelope,
    ]);
    stateRef.current = { ...s, view: "ready", entries: s.entries };
    ui(<MessageFlow />);
    fireEvent.click(screen.getByText("browser")); // 展开卡体
    const img = screen.getAllByRole("img")[0]!;
    expect(img.getAttribute("src")).toBe(TINY_PNG);
    expect(img.closest(".tool-card")).not.toBeNull();
  });
});

/**
 * P2 ⑦ 网络重试批：NetworkRetryCard 内联等待卡——engine.retrying 帧
 * 到达渲染「网络重试中（第 N/3 次，约 Xs 后）」；流恢复（主线 delta）
 * 即清；最终失败换 EngineErrorCard（两卡不叠加）。
 */
describe("MessageFlow 网络重试状态卡（P2 ⑦）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "running" },
  };
  const retrying = (attempt: number, waitMs: number): EventEnvelope => ({
    v: 0,
    type: "engine.retrying",
    payload: { attempt, totalAttempts: 3, waitMs, message: "fetch failed" },
  });
  const play = (events: EventEnvelope[]): SessionState =>
    events.reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());

  it("engine.retrying 帧 → 状态卡「网络重试中（第 2/3 次，约 30s 后）」+ provider 原文", () => {
    stateRef.current = play([welcome, retrying(2, 30_000)]);
    ui(<MessageFlow />);
    expect(screen.getByText("网络重试中（第 2/3 次，约 30s 后）")).not.toBeNull();
    expect(screen.getByText("fetch failed")).not.toBeNull();
  });

  it("无重试帧不渲染（null 卡零占位）", () => {
    stateRef.current = play([welcome]);
    ui(<MessageFlow />);
    expect(document.querySelector(".network-retry-card")).toBeNull();
  });

  it("流恢复（主线 delta）→ 状态卡消失；最终失败 → 换错误卡不叠加", () => {
    stateRef.current = play([welcome, retrying(1, 10_000), {
      v: 0,
      type: "chat.stream.delta",
      payload: { messageId: "e5", delta: "流恢复" },
    }]);
    const resumed = ui(<MessageFlow />);
    expect(document.querySelector(".network-retry-card")).toBeNull();
    cleanup();

    stateRef.current = play([welcome, retrying(1, 10_000), {
      v: 0,
      type: "engine.error",
      payload: { message: "503 Service Unavailable" },
    }]);
    ui(<MessageFlow />);
    expect(document.querySelector(".network-retry-card")).toBeNull();
    expect(document.querySelector(".engine-error-card")).not.toBeNull();
    void resumed;
  });
});

// ── error entry 批：错误条目时间轴原位红条（EntryView error 分支）──

describe("MessageFlow 错误条目原位红条（error entry 批）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle" },
  };
  const errorEntry = (id: string, message: string): ErrorEntryDto => ({
    kind: "error",
    id,
    instanceId: "main",
    message,
    turnId: "t1",
    createdAt: "2026-09-03T00:00:01.000Z",
  });
  const play = (events: EventEnvelope[]): SessionState =>
    events.reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());

  it("快照 entries 含 error 条目 → 归组渲染：最后一轮展开红条（ee-head/ee-body 族）+ 徽标行（刷新后原位可见）", () => {
    stateRef.current = play([
      welcome,
      {
        v: 0,
        type: "session.snapshot",
        payload: {
          snapshot: {
            sessionId: "s1",
            model: "claude-sonnet-4-5",
            agentState: "idle",
            revision: 2,
            entries: [
              { kind: "message", id: "m1", role: "user", content: "问一句", ts: 1 },
              errorEntry("e2", "429: 限额已满"),
            ],
          },
        },
      },
    ]);
    ui(<MessageFlow />);
    const bar = document.querySelector(".engine-error-card");
    expect(bar).not.toBeNull();
    expect(bar!.querySelector(".ee-head")).not.toBeNull();
    expect(bar!.querySelector(".ee-body")!.textContent).toBe("429: 限额已满"); // 红条原文透传
    expect(document.querySelector(".ee-badge")!.textContent).toContain("429: 限额已满"); // 徽标行同现（兼展开切换钮）
    // 原位：错误组在 m1 之后（ entries 序列序）
    const kids = Array.from(document.querySelector(".session-active")!.children);
    const msgIdx = kids.findIndex((k) => k.contains(screen.getByText("问一句")));
    const errIdx = kids.findIndex((k) => k.contains(bar!));
    expect(msgIdx).toBeGreaterThanOrEqual(0);
    expect(errIdx).toBeGreaterThan(msgIdx);
  });

  it("失败链帧序（engine.error → error.entry）→ 同一错误不双显（瞬态卡清除，原位条留存）", () => {
    stateRef.current = play([
      welcome,
      { v: 0, type: "engine.error", payload: { message: "503 Service Unavailable" } },
      { v: 0, type: "error.entry", payload: { entry: errorEntry("e9", "503 Service Unavailable") } },
    ]);
    ui(<MessageFlow />);
    // 原位红条唯一呈现面（瞬态卡已随 error.entry 帧清除）
    expect(document.querySelectorAll(".engine-error-card")).toHaveLength(1);
  });
});

// ── error entry 批：错误条目轮次折叠（引擎错误体验批）──

describe("MessageFlow 错误条目轮次折叠（引擎错误体验批）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle" },
  };
  const errorEntry = (id: string, message: string, turnId: string): ErrorEntryDto => ({
    kind: "error",
    id,
    instanceId: "main",
    message,
    turnId,
    createdAt: "2026-09-19T00:00:01.000Z",
  });
  const msgEntry = (id: string, content: string): EntryDto =>
    ({ kind: "message", id, role: "assistant", content, ts: 1 }) as EntryDto;
  const snapshotWith = (entries: EntryDto[]): EventEnvelope => ({
    v: 0,
    type: "session.snapshot",
    payload: { snapshot: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle", revision: 2, entries } },
  });
  const play = (events: EventEnvelope[]): SessionState =>
    events.reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());
  const badgeOf = (turnId: string) => document.querySelector(`.ee-badge[data-turn-id="${turnId}"]`)!;
  const groupBars = (turnId: string) =>
    document.querySelectorAll(`.ee-group[data-turn-id="${turnId}"] .engine-error-card`);

  it("多轮多错误归组：历史轮折叠成一行徽标（无红条），当前轮（最后一轮）默认展开全量", () => {
    stateRef.current = play([
      welcome,
      snapshotWith([
        msgEntry("m1", "第一轮回复"),
        errorEntry("e1", "Stream ended without finish_reason", "t1"),
        msgEntry("m2", "用户救活后第二轮"),
        errorEntry("e2", "429: 限额已满", "t2"),
      ]),
    ]);
    ui(<MessageFlow />);
    // 两组徽标行各一（t1 历史 / t2 当前）
    expect(document.querySelectorAll(".ee-badge")).toHaveLength(2);
    // 历史轮 t1：仅徽标行，零红条（不在主流独立占位）
    expect(groupBars("t1")).toHaveLength(0);
    // 当前轮 t2：默认展开全量红条
    expect(groupBars("t2")).toHaveLength(1);
  });

  it("同轮多条合并计数：徽标 ×N + 展开全量；当前轮多错误全量可见", () => {
    stateRef.current = play([
      welcome,
      snapshotWith([
        msgEntry("m1", "第一轮回复"),
        errorEntry("e1", "fetch failed", "t1"),
        errorEntry("e2", "Stream ended without finish_reason", "t1"),
        errorEntry("e3", "ECONNRESET", "t1"),
      ]),
    ]);
    ui(<MessageFlow />);
    // 单一徽标（同轮合并不重复占位），计数 ×3，首条消息摘要
    expect(document.querySelectorAll(".ee-badge")).toHaveLength(1);
    expect(badgeOf("t1").textContent).toContain("×3");
    expect(badgeOf("t1").textContent).toContain("fetch failed");
    // 当前轮展开全量：3 条红条
    expect(groupBars("t1")).toHaveLength(3);
  });

  it("message 截断 40 字符：长消息徽标摘要截断（省略号结尾）", () => {
    const long = "a".repeat(60);
    stateRef.current = play([
      welcome,
      snapshotWith([msgEntry("m1", "m"), errorEntry("e1", long, "t1")]),
    ]);
    ui(<MessageFlow />);
    const text = badgeOf("t1").querySelector(".ee-badge-text")!.textContent!;
    expect(text).toBe("a".repeat(40) + "…");
    // 展开后全量消息不截断（红条原文透传）
    expect(groupBars("t1")[0]!.textContent).toContain(long);
  });

  it("徽标可点开历史轮展开 / 再点收起（aria-expanded 两态）", () => {
    stateRef.current = play([
      welcome,
      snapshotWith([
        msgEntry("m1", "m"),
        errorEntry("e1", "历史轮错误", "t1"),
        msgEntry("m2", "m2"),
        errorEntry("e2", "当前轮错误", "t2"),
      ]),
    ]);
    ui(<MessageFlow />);
    expect(badgeOf("t1").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(badgeOf("t1"));
    expect(badgeOf("t1").getAttribute("aria-expanded")).toBe("true");
    expect(groupBars("t1")).toHaveLength(1); // 展开可见
    fireEvent.click(badgeOf("t1"));
    expect(badgeOf("t1").getAttribute("aria-expanded")).toBe("false");
    expect(groupBars("t1")).toHaveLength(0); // 收起回徽标
  });

  it("实时链：新轮错误条目到达 → 新组成为当前轮展开，旧轮收起（不叠加展开）", () => {
    stateRef.current = play([
      welcome,
      { v: 0, type: "error.entry", payload: { entry: errorEntry("e1", "第一轮断流", "t1") } },
    ]);
    ui(<MessageFlow />);
    expect(groupBars("t1")).toHaveLength(1); // 唯一轮 = 当前轮展开
    // 用户收起 t1（override=collapsed）后新轮错误到达：新轮展开，t1 保持折叠
    fireEvent.click(badgeOf("t1"));
    cleanup();
    stateRef.current = play([
      welcome,
      { v: 0, type: "error.entry", payload: { entry: errorEntry("e1", "第一轮断流", "t1") } },
      { v: 0, type: "chat.message.completed", payload: { entry: { kind: "message", id: "m-continue", role: "user", content: "继续", ts: 2 } } },
      { v: 0, type: "error.entry", payload: { entry: errorEntry("e2", "第二轮断流", "t2") } },
    ]);
    ui(<MessageFlow />);
    expect(groupBars("t2")).toHaveLength(1); // 新当前轮默认展开
    expect(groupBars("t1")).toHaveLength(0); // 旧轮归折叠（历史轮语义）
  });

  it("组位 = 所属轮末条 error 原位：错误条仍排在轮内其它条目之后（归组不迁移位置）", () => {
    stateRef.current = play([
      welcome,
      snapshotWith([
        msgEntry("m1", "轮内消息"),
        errorEntry("e1", "断流甲", "t1"),
        errorEntry("e2", "断流乙", "t1"),
        msgEntry("m2", "下一轮消息"),
      ]),
    ]);
    ui(<MessageFlow />);
    const kids = Array.from(document.querySelector(".session-active")!.children);
    const idxOf = (el: Element | null) => kids.findIndex((k) => k === el || k.contains(el!));
    const groupIdx = idxOf(document.querySelector(".ee-group"));
    expect(groupIdx).toBeGreaterThan(idxOf(screen.getByText("轮内消息").closest(".msg"))); // 徽标在轮内消息后
    expect(groupIdx).toBeLessThan(idxOf(screen.getByText("下一轮消息").closest(".msg"))); // 不逃出轮外
    // 合并后仅一个组容器（e1 位置不留独立占位）
    expect(document.querySelectorAll(".ee-group")).toHaveLength(1);
  });
});

// ── 浮动件退役（T1：SteerQueueDock/WorkPhaseDot 迁 ChatStatusBar 状态行；挂载面守护）──

describe("MessageFlow 浮动件退役（T1 状态行收拢）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle" },
  };
  const running: EventEnvelope = { v: 0, type: "agent.state.changed", payload: { state: "running" } };
  const thinkDelta: EventEnvelope = {
    v: 0,
    type: "thinking.stream.delta",
    payload: { instanceId: "main", delta: "推理…" },
  };

  it("thinking 活跃态 + queued steer → 光点/坞均不在 MessageFlow 内（归 ChatStatusBar 三槽）", () => {
    stateRef.current = [running, thinkDelta].reduce(
      (s, e) => sessionReducer(s, { type: "event", event: e } as never),
      sessionReducer(createInitialSessionState(), { type: "event", event: welcome } as never),
    );
    stateRef.current = {
      ...stateRef.current,
      steerQueue: [{ id: "q-1", text: "排队", confirmed: true, ts: 1 }],
    };
    ui(<MessageFlow />);
    expect(document.querySelector(".wp-inline, .wp-float")).toBeNull();
    expect(document.querySelector('[data-kind="steer-dock"]')).toBeNull();
    // snap-dwell 呼吸线原位保留（滚动语义，非浮动件）
    expect(document.querySelector(".msg-flow-wrap")).not.toBeNull();
  });
});

// ── F5 批 #7（TR-85）：scrollToLastCompaction 窄接口（ref 句柄替代跨层 DOM 直达）──
describe("MessageFlowHandle.scrollToLastCompaction（F5 批 #7 / TR-85）", () => {
  function compactionState(): SessionState {
    const s = createInitialSessionState();
    return {
      ...s,
      sessionId: "s1",
      view: "ready",
      entries: [
        {
          kind: "compaction",
          id: "compact-1",
          instanceId: "main",
          tokensBefore: 340_000,
          tokensAfter: 20_000,
          summary: "摘要",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 2, cost: 0.01 },
          createdAt: new Date(2026, 7, 16, 14, 5).toISOString(),
        },
      ],
    };
  }

  it("ref 句柄触发本组件子树内最后一条 compaction 条 scrollIntoView", () => {
    stateRef.current = compactionState();
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const ref = React.createRef<MessageFlowHandle>();
    ui(<MessageFlow ref={ref} />);
    expect(document.querySelector('.fb-wrap[data-kind="compaction"]')).not.toBeNull();
    act(() => ref.current!.scrollToLastCompaction());
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("无 compaction 条目时零动作（不抛错不滚动）", () => {
    stateRef.current = { ...createInitialSessionState(), sessionId: "s1", view: "ready" };
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const ref = React.createRef<MessageFlowHandle>();
    ui(<MessageFlow ref={ref} />);
    act(() => ref.current!.scrollToLastCompaction());
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

// ── 轮次折叠卸载（图片下行三级管线批·时间轴常驻内存面）────────────────
// MessageFlow 条目达阈值后按轮包 TurnFold：远离视口的旧轮卸载为占位条，最近 N
// 轮恒展开；entries 数据零改动（纯渲染层——LLM 上下文归 daemon 面，与 DOM 存废
// 无关）。jsdom 无 IntersectionObserver → 用可控 mock 注入观察结果。

describe("MessageFlow 轮次折叠卸载（TurnFold 接线）", () => {
  const welcome: EventEnvelope = {
    v: 0,
    type: "connection.welcome",
    payload: { sessionId: "s1", model: "m", agentState: "idle" },
  };
  const user = (id: string): EntryDto => ({ kind: "message", id, role: "user", content: `问 ${id}`, ts: 1 }) as EntryDto;
  const assistant = (id: string): EntryDto => ({ kind: "message", id, role: "assistant", content: `答 ${id}`, ts: 2 }) as EntryDto;
  const snapshotWith = (entries: EntryDto[]): EventEnvelope => ({
    v: 0,
    type: "session.snapshot",
    payload: { snapshot: { sessionId: "s1", model: "m", agentState: "idle", revision: 1, entries } },
  });
  const play = (events: EventEnvelope[]): SessionState =>
    events.reduce((s, e) => sessionReducer(s, { type: "event", event: e }), createInitialSessionState());
  /** 60 轮 × 2 条 = 120 条（达 FOLD_THRESHOLD）。 */
  const manyTurns = (): EntryDto[] => {
    const out: EntryDto[] = [];
    for (let i = 0; i < 60; i++) out.push(user(`u${i}`), assistant(`a${i}`));
    return out;
  };

  /** 可控 IntersectionObserver mock：observe 登记元素，flush 按谓词决定相交。 */
  type Pred = (el: Element) => boolean;
  /** 每个观察器实例独立登记（disconnect 只清自己的——与真语义一致）。 */
  let instances: Array<{ cb: IntersectionObserverCallback; els: Set<Element> }>;
  let pred: Pred;
  const installIO = (p: Pred) => {
    instances = [];
    pred = p;
    class MockIO {
      cb: IntersectionObserverCallback;
      els = new Set<Element>();
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
        MockIO.all.push(this);
      }
      static all: MockIO[] = [];
      observe(el: Element) {
        this.els.add(el);
      }
      unobserve(el: Element) {
        this.els.delete(el);
      }
      disconnect() {
        this.els.clear();
      }
      takeRecords() {
        return [];
      }
    }
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = MockIO;
  };
  /** 用户滚动背书后触发 IO 回调（真实用户滚动场景：输入事件先于 IO 回调）。
   *  每次调用代表一次新的用户滚动动作：推进时钟越过翻态滞回窗（FLIP_SETTLE_MS），
   *  连续调用 = 用户连续滚动（而非同一次滚动的副产物回调）。 */
  let nowMs = 1_000_000;
  const flush = () => {
    nowMs += 700;
    vi.spyOn(performance, "now").mockReturnValue(nowMs);
    markUserScroll();
    flushNoScroll();
  };
  /** 无用户滚动背书触发 IO 回调（位移副产物场景：自身态切换 / 追加 / 贴底吸附）。 */
  const flushNoScroll = () => {
    act(() => {
      for (const io of (globalThis as unknown as { IntersectionObserver: { all: Array<{ cb: IntersectionObserverCallback; els: Set<Element> }> } }).IntersectionObserver.all) {
        if (io.els.size === 0) continue;
        const entries = [...io.els].map((el) => ({ target: el, isIntersecting: pred(el) })) as IntersectionObserverEntry[];
        io.cb(entries, {} as IntersectionObserver);
      }
    });
  };

  beforeEach(() => {
    __resetTurnFoldMemory();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
  });

  it("滚动背书：无用户滚动的 IO 回调被忽略——态不翻（几何环路断开点）", () => {
    installIO((el) => el.classList.contains("turn-fold-placeholder"));
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    // 首帧：旧轮折叠（initialFold）。此刻无用户滚动。
    expect(document.querySelectorAll(".turn-fold-placeholder").length).toBeGreaterThan(0);
    const before = document.querySelectorAll(".turn-fold-placeholder").length;
    // 无背书 IO 回调（谓词说占位条相交 = 应展开）——必须被忽略
    flushNoScroll();
    expect(document.querySelectorAll(".turn-fold-placeholder").length).toBe(before);
    // 用户滚动后同一回调生效
    flush();
    expect(document.querySelectorAll(".turn-fold-placeholder").length).toBe(0);
  });

  it("阈值以下：不包 TurnFold，条目直渲染（小会话零观察器开销）", () => {
    stateRef.current = play([welcome, snapshotWith([user("u0"), assistant("a0"), user("u1"), assistant("a1")])]);
    ui(<MessageFlow />);
    expect(document.querySelectorAll(".turn-fold, .turn-fold-placeholder").length).toBe(0);
    expect(screen.getByText("问 u0")).toBeTruthy();
  });

  it("达阈值：按轮分组——每轮一个容器，user 消息开新轮、assistant 归当前轮", () => {
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    const folds = document.querySelectorAll("[data-turn-key]");
    expect(folds.length).toBe(60);
    // 首轮（u0）容器含 u0 与 a0 两条
    const first = document.querySelector('[data-turn-key="u0"]')!;
    expect(first.textContent).toContain("问 u0");
    expect(first.textContent).toContain("答 a0");
    expect(first.textContent).not.toContain("问 u1");
  });

  it("无 IntersectionObserver（jsdom 缺省）：全部恒展开——所有条目在 DOM", () => {
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    expect(document.querySelectorAll(".turn-fold").length).toBe(60);
    expect(document.querySelectorAll(".turn-fold-placeholder").length).toBe(0);
    expect(screen.getByText("问 u0")).toBeTruthy();
    expect(screen.getByText("答 a59")).toBeTruthy();
  });

  it("有观察器：最近 3 轮 pinned 恒展开；旧轮首帧折叠为占位条（无记忆高度→不在 DOM）", () => {
    installIO(() => true);
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    // 首帧：最近 3 轮展开（容器 .turn-fold），其余 57 轮占位
    const bodies = document.querySelectorAll(".turn-fold");
    const placeholders = document.querySelectorAll(".turn-fold-placeholder");
    expect(bodies.length).toBe(3);
    expect(placeholders.length).toBe(57);
    // 旧轮内容确实不在 DOM（卸载语义，非 display:none）
    expect(screen.queryByText("问 u0")).toBeNull();
    expect(screen.queryByText("答 a56")).toBeNull();
    // 最近 3 轮内容在
    expect(screen.getByText("问 u59")).toBeTruthy();
    // 占位条文案含条目数
    const p0 = document.querySelector('[data-turn-key="u0"].turn-fold-placeholder')!;
    expect(p0.textContent).toContain("2");
  });

  it("观察回调：占位条进入视口 → 重挂载该轮内容；离开 → 折叠回占位", () => {
    // 判据：data-turn-key="u5" 视为相交，其余不相交
    installIO((el) => (el as HTMLElement).dataset.turnKey === "u5");
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    expect(screen.queryByText("问 u5")).toBeNull();
    flush();
    expect(screen.getByText("问 u5")).toBeTruthy();
    expect(document.querySelector('[data-turn-key="u5"].turn-fold')).toBeTruthy();
    // 改判据：u5 离开 → 折叠
    pred = () => false;
    flush();
    expect(screen.queryByText("问 u5")).toBeNull();
    expect(document.querySelector('[data-turn-key="u5"].turn-fold-placeholder')).toBeTruthy();
  });

  it("点击占位条：该轮展开（用户主动展开语义）", () => {
    installIO(() => false);
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    const p = document.querySelector('[data-turn-key="u2"].turn-fold-placeholder') as HTMLButtonElement;
    fireEvent.click(p);
    expect(screen.getByText("问 u2")).toBeTruthy();
  });

  it("entries 数据零改动：折叠前后 state.entries 长度与首尾 id 不变（纯渲染层）", () => {
    installIO(() => false);
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    const before = stateRef.current.entries.map((e) => e.id);
    ui(<MessageFlow />);
    flush();
    expect(stateRef.current.entries.map((e) => e.id)).toEqual(before);
    expect(stateRef.current.entries.length).toBe(120);
  });

  // ── 2026-12-01 中段闪烁修复：震荡根因 = 占位 34px vs 展开体数千 px 的高度差
  // 使 IO 判定在临界点翻转。钉住两个不变式：折叠后占位高度 = 展开实测高度
  //（零扰动），展开带/折叠带 rootMargin 不同（滞回）。
  it("占位单行「已折叠」条目（非骨架、不设 height）：有实测高度的轮折叠后仍是单行", () => {
    installIO((el) => (el as HTMLElement).dataset.turnKey === "u5");
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    const r = ui(<MessageFlow />);
    flush();
    const body = document.querySelector('[data-turn-key="u5"].turn-fold') as HTMLElement;
    body.getBoundingClientRect = () => ({ height: 1234 }) as DOMRect;
    r.rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    pred = () => false;
    flush();
    const ph = document.querySelector('[data-turn-key="u5"].turn-fold-placeholder') as HTMLElement;
    expect(ph).toBeTruthy();
    // 不算高度：无内联 height（高度差由 scrollTop 补偿吸收）
    expect(ph.style.height).toBe("");
    expect(ph.dataset.measured).toBe("true");
    // 单行文案（非骨架——骨架=等加载，折叠=已卸载待展开，刻意区分）
    expect(ph.querySelectorAll(".skel").length).toBe(0);
    expect(ph.querySelector(".tf-text")?.textContent).toContain("条");
  });

  it("无实测高度的远端旧轮：占位同样单行，不标 data-measured，文案同步可见", () => {
    installIO(() => false);
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    const ph = document.querySelector('[data-turn-key="u0"].turn-fold-placeholder') as HTMLElement;
    expect(ph.dataset.measured).toBeUndefined();
    expect(ph.style.height).toBe("");
    expect(ph.querySelectorAll(".skel").length).toBe(0);
    expect(ph.querySelector(".tf-text")?.textContent).toContain("条");
  });

  it("翻页前插的轮不首帧折叠（用户要点开看的内容不能是占位）：paged=true 后 mount 的远端轮首帧展开", () => {
    installIO(() => false);
    // paged=true（曾翻页）：此态下 mount 的所有轮 initialFold=false → 首帧全展开
    const s = play([welcome, snapshotWith(manyTurns())]);
    stateRef.current = { ...s, history: { ...s.history, paged: true } };
    ui(<MessageFlow />);
    const ph = document.querySelector('[data-turn-key="u0"].turn-fold-placeholder');
    expect(ph).toBeNull();
    const body = document.querySelector('[data-turn-key="u0"].turn-fold');
    expect(body).toBeTruthy();
  });

  it("滞回：折叠态观察用展开带（100%），展开态观察用折叠带（50%）——两带不同防临界抖动", () => {
    const margins: string[] = [];
    const OrigMock = (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
    installIO((el) => (el as HTMLElement).dataset.turnKey === "u5");
    const Mock = (globalThis as unknown as { IntersectionObserver: new (cb: IntersectionObserverCallback, init?: IntersectionObserverInit) => IntersectionObserver }).IntersectionObserver;
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class extends Mock {
      constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        super(cb, init);
        margins.push(String(init?.rootMargin ?? ""));
      }
    };
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    ui(<MessageFlow />);
    flush(); // u5 展开 → 新建折叠带 observer
    // 占位条（折叠态）全是展开带 100%；展开容器（折叠带 50%）只给 u5 一个（最近 3 轮 pinned 无 observer）
    const expandBand = margins.filter((m) => m === "100% 0px 100% 0px").length;
    const foldBand = margins.filter((m) => m === "50% 0px 50% 0px").length;
    expect(expandBand).toBe(57);
    expect(foldBand).toBe(1);
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = OrigMock;
  });

  // ── 真实环路（吸附态）：上方轮展开 → 总高 +Δ → MessageFlow 贴底 scrollTop=scrollHeight
  // → 视口跳 Δ → 该轮离开缓冲区折叠 → 又跳回……TurnFold 态切换补偿 scrollTop += Δ
  //（上方轮）使视口内容不动，环路断。几何用例在 TurnFold.test.tsx（纯函数）。
  it("态切换补偿：上方轮展开时 scrollTop 同步 +Δ（几何 mock 经全局 prototype 生效）", () => {
    installIO((el) => (el as HTMLElement).dataset.turnKey === "u5");
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    // 全局几何：.turn-fold 容器 3000px、占位 144px、offsetTop 100（视口上方）；其余元素 0
    const origGBCR = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const h = this.classList.contains("turn-fold") ? 3000 : this.classList.contains("turn-fold-placeholder") ? 144 : 0;
      return { height: h, width: 0, top: 0, left: 0, right: 0, bottom: h, x: 0, y: 0, toJSON() { return {}; } } as DOMRect;
    };
    const origOT = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
    Object.defineProperty(HTMLElement.prototype, "offsetTop", { get() { return 100; }, configurable: true });
    try {
      ui(<MessageFlow />);
      const flow = document.querySelector(".msg-flow") as HTMLElement;
      flow.style.overflowY = "auto";
      Object.defineProperty(flow, "scrollHeight", { value: 20000, configurable: true });
      Object.defineProperty(flow, "clientHeight", { value: 800, configurable: true });
      flow.scrollTop = 15000;
      flush();
      pred = () => false;
      flush(); // u5 折叠（prevH 记为 144）
      const before = flow.scrollTop;
      pred = (el) => (el as HTMLElement).dataset.turnKey === "u5";
      flush(); // u5 展开 → 3000 − 144 = +2856 补偿
      expect(flow.scrollTop).toBe(before + 2856);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGBCR;
      if (origOT) Object.defineProperty(HTMLElement.prototype, "offsetTop", origOT);
    }
  });

  // ── 2026-12-03 闪烁修复·第四版：pinned 边界环路。「上翻 130 后开始闪、鼠标操作
  // 不影响」的根因：pinned 只在裁决层绕过，观察态不写；pinned 轮不观察 → inView
  // 停留初值 false → 新轮进入、最近 N 轮边界移走、该轮回落 !pinned 时 folded 回到
  // `inView === false` → **在视口内折叠**。与滚动无关，背书管不到。钉住：pinned
  // 期间 inView 同步为 true；回落后由观察重新裁决前不折叠。
  it("pinned 边界环路：pinned 回落（新轮进入、最近 N 轮边界移走）后该轮不在视口内折叠", () => {
    installIO((el) => (el as HTMLElement).dataset.turnKey === "u1");
    const base = manyTurns(); // u0..u59：最近 3 轮 = u57/u58/u59（pinned）
    stateRef.current = play([welcome, snapshotWith(base)]);
    const r = ui(<MessageFlow />);
    flush();
    // u57 pinned 展开（无视观察谓词 false）
    expect(document.querySelector('[data-turn-key="u57"].turn-fold')).toBeTruthy();
    // 新一轮进入：最近 3 轮边界移到 u58/u59/u60 → u57 回落 !pinned
    stateRef.current = play([welcome, snapshotWith([...base, user("u60"), assistant("a60")])]);
    r.rerender(<I18nProvider><MessageFlow /></I18nProvider>);
    // 无滚动、无 IO 回调：u57 必须仍展开（inView 已被 pinned 同步为 true）
    expect(screen.getByText("问 u57")).toBeTruthy();
    expect(document.querySelector('[data-turn-key="u57"].turn-fold-placeholder')).toBeNull();
  });

  it("翻态时序滞回：态切换后 FLIP_SETTLE_MS 内的 IO 回调即使有滚动背书也被忽略（副产物环路切断点）", () => {
    // 场景：用户上滚 → u1 展开（占位 144 → 实测 3000）→ 高度跳让 u0 位移 → u0 的
    // IO 回调（惯性期间 wheel 持续派发，背书窗口被刷新）→ 若不拦则 u0 翻态 → 再位移…
    // 首波只 u1 相交；u0 要到第二波（u1 展开致位移的副产物）才相交
    let wave = 0;
    installIO((el) => {
      const k = (el as HTMLElement).dataset.turnKey;
      return k === "u1" || (k === "u0" && wave >= 1);
    });
    stateRef.current = play([welcome, snapshotWith(manyTurns())]);
    const r = ui(<MessageFlow />);
    // 用户滚动：u1 占位进缓冲区 → 展开（翻态 #1）
    flush();
    expect(document.querySelector('[data-turn-key="u1"].turn-fold')).toBeTruthy();
    expect(document.querySelector('[data-turn-key="u0"].turn-fold-placeholder')).toBeTruthy();
    // 紧接着（< 600ms）u0 的副产物回调到达：有背书但在滞回窗内 → 忽略，u0 不翻
    wave = 1;
    markUserScroll();
    flushNoScroll();
    expect(document.querySelector('[data-turn-key="u0"].turn-fold-placeholder')).toBeTruthy();
    // 下一波用户滚动（时钟推进 > 600ms）：u0 才可翻
    flush();
    expect(document.querySelector('[data-turn-key="u0"].turn-fold')).toBeTruthy();
  });
});
