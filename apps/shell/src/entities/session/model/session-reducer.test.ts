/**
 * entities/session reducer 纯投影测试（TP-CL7-5 / SM-1~4，AD-16）。
 *
 * 机械判据三件套：
 * ① 同一 action 序列重放两次 → 状态幂等一致；
 * ② 快照 + 增量两来源合并 = 纯重放（重连恢复语义）；
 * ③ 连接态状态机转换矩阵（SM-1/2）+ steer 徽标两态（SM-3）+ 工具卡三态（SM-4）。
 */
import { describe, expect, it } from "vitest";
import type {
  EntryDto,
  EventEnvelope,
  MessageEntryDto,
  SessionSnapshotDto,
  ToolCallEntryDto,
} from "@helix/protocol";
import {
  createInitialSessionState,
  sessionReducer,
  selectCanSend,
  selectIsEmpty,
  selectIsGenerating,
  selectWorkPhase,
  type SessionAction,
  type SessionState,
} from "./session-reducer";

// ── 构造工具 ────────────────────────────────────────────────

function msg(
  id: string,
  role: "user" | "assistant",
  content: string,
  ts: number,
  steerState?: "queued" | "drained",
): MessageEntryDto {
  return { kind: "message", id, role, content, ts, ...(steerState ? { steerState } : {}) };
}

function tool(
  id: string,
  name: string,
  state: "running" | "done" | "error",
  over: Partial<ToolCallEntryDto> = {},
): ToolCallEntryDto {
  return { kind: "tool-call", id, name, args: '{"path":"a.ts"}', state, ts: 1_000, ...over };
}

function ev(event: EventEnvelope): SessionAction {
  return { type: "event", event };
}

const welcome = (sessionId = "sess-1", model = "claude-sonnet-4-5"): SessionAction =>
  ev({ v: 0, type: "connection.welcome", payload: { sessionId, model, agentState: "idle" } });

const snapshotOf = (entries: EntryDto[], opts?: Partial<SessionSnapshotDto>): SessionAction =>
  ev({
    v: 0,
    type: "session.snapshot",
    payload: {
      snapshot: {
        sessionId: "sess-1",
        model: "claude-sonnet-4-5",
        agentState: "idle",
        revision: entries.length,
        entries,
        ...opts,
      },
    },
  });

function run(actions: SessionAction[], from?: SessionState): SessionState {
  return actions.reduce(sessionReducer, from ?? createInitialSessionState());
}

/** 从已投影状态构造 daemon 快照 DTO（模拟 daemon 侧 toSnapshotDto 的重连下发）。 */
function snapshotActionFromState(s: SessionState): SessionAction {
  return snapshotOf(s.entries, { model: s.model, agentState: s.agentState });
}

// ── ① 重放幂等 ──────────────────────────────────────────────

describe("TP-CL7-5-① 重放幂等", () => {
  it("同一 action 序列重放两次，最终状态深度一致", () => {
    const actions: SessionAction[] = [
      welcome(),
      snapshotOf([msg("m1", "user", "查一下", 1), msg("m2", "assistant", "好的", 2)]),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
      ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: "Hel" } }),
      ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: "lo" } }),
      { type: "ui/send", text: "补充：只看 ts 字段", mode: "steer", ts: 5 },
      ev({ v: 0, type: "steer.queued", payload: { entryId: "st1" } }),
      ev({ v: 0, type: "chat.message.completed", payload: { entry: msg("m3", "assistant", "Hello", 6) } }),
      ev({ v: 0, type: "steer.drained", payload: { entryId: "st1" } }),
      ev({ v: 0, type: "chat.turn.completed", payload: { turnId: "t1", reason: "completed" } }),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "idle" } }),
    ];
    const first = run(actions);
    const second = run(actions);
    expect(second).toEqual(first);
    // 抽查关键字段：steer 队列坞已出账（drained）、流式已清、草稿已清
    expect(second.steerQueue).toEqual([]);
    expect(second.streaming).toBeNull();
    expect(second.draft).toBe("");
  });
});

// ── ② 快照 + 增量 = 纯重放 ──────────────────────────────────

describe("TP-CL7-5-② 快照+增量合并 = 纯重放", () => {
  it("前缀投影快照 + 后续增量事件 = 全量重放（重连恢复语义）", () => {
    const fullEvents: SessionAction[] = [
      welcome(),
      ev({ v: 0, type: "chat.message.completed", payload: { entry: msg("m1", "user", "读 handshake.ts", 1) } }),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
      ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: "看" } }),
      ev({ v: 0, type: "tool.call.started", payload: { entry: tool("tc1", "read", "running") } }),
      ev({
        v: 0,
        type: "tool.call.result",
        payload: { entry: tool("tc1", "read", "done", { result: "24 lines", durationMs: 300 }) },
      }),
      ev({
        v: 0,
        type: "chat.message.completed",
        payload: { entry: msg("m2", "assistant", "读完了", 2) },
      }),
      { type: "ui/send", text: "补个 workspace 字段", mode: "steer", ts: 3 },
      ev({ v: 0, type: "steer.queued", payload: { entryId: "st1" } }),
      ev({ v: 0, type: "steer.drained", payload: { entryId: "st1" } }),
      ev({
        v: 0,
        type: "chat.message.completed",
        payload: { entry: msg("m3", "assistant", "已补", 4) },
      }),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "idle" } }),
    ];
    const full = run(fullEvents);

    // k=7：m1 / tc1 / m2 已完成，steer echo 刚发出（未确认）
    const k = 7;
    const prefix = run(fullEvents.slice(0, k));
    const merged = run([
      ...fullEvents.slice(0, k),
      snapshotActionFromState(prefix), // 重连：daemon 下发快照
      ...fullEvents.slice(k),          // 续增量
    ]);

    expect(merged.entries).toEqual(full.entries);
    expect(merged.agentState).toBe(full.agentState);
    expect(merged.streaming).toBe(full.streaming);
    expect(merged.model).toBe(full.model);
  });
});

// ── ③ 连接态状态机矩阵（SM-1/2）──────────────────────────────

describe("SM-1/SM-2 连接状态机", () => {
  const baseEntries: EntryDto[] = [msg("m1", "user", "消息", 1), tool("tc1", "bash", "done", { result: "ok" })];

  it("初始态为 connecting；welcome → connected", () => {
    const s = run([welcome()]);
    expect(s.conn).toBe("connected");
    expect(s.sessionId).toBe("sess-1");
    expect(s.model).toBe("claude-sonnet-4-5");
  });

  it("断线 → 自动重连序列：disconnected → connecting(n) → connected，投影与草稿全程保留", () => {
    const s = run([
      welcome(),
      snapshotOf(baseEntries),
      { type: "ui/set-draft", text: "草稿保留验证" },
      { type: "conn/disconnected" },
    ]);
    expect(s.conn).toBe("disconnected");
    expect(s.entries).toEqual(baseEntries);
    expect(s.draft).toBe("草稿保留验证");

    const retry = run([{ type: "conn/connecting", attempt: 2 }], s);
    expect(retry.conn).toBe("connecting");
    expect(retry.connAttempts).toBe(2);
    expect(retry.entries).toEqual(baseEntries); // 切换不清投影
    expect(retry.draft).toBe("草稿保留验证"); // 草稿跨态保留

    const back = run([welcome(), snapshotOf(baseEntries)], retry);
    expect(back.conn).toBe("connected");
    expect(back.entries).toEqual(baseEntries);
    expect(back.restoreToast).toEqual({ kind: "restore", count: 2 }); // 重连恢复 toast（真实条数）
  });

  it("重试耗尽 → error（失败卡数据）；手动重试 → connecting → connected + retry toast", () => {
    const s = run([
      { type: "conn/gave-up", message: "连接被拒绝", attempts: 3 },
    ]);
    expect(s.conn).toBe("error");
    expect(s.connError).toEqual({ message: "连接被拒绝", attempts: 3 });

    const retry = run([{ type: "conn/manual-retry" }], s);
    expect(retry.conn).toBe("connecting");
    expect(retry.connAttempts).toBe(1);

    const back = run([welcome(), snapshotOf(baseEntries)], retry);
    expect(back.conn).toBe("connected");
    expect(back.restoreToast).toEqual({ kind: "retry", count: 2 });
  });

  it("首连成功不触发恢复 toast（empty 会话也只置投影）", () => {
    const s = run([welcome(), snapshotOf([])]);
    expect(s.conn).toBe("connected");
    expect(s.restoreToast).toBeNull();
    expect(selectIsEmpty(s)).toBe(true);
  });

  it("空会话判定：connected 且无条目且无流式 → empty；生成中不判空", () => {
    const empty = run([welcome(), snapshotOf([])]);
    expect(selectIsEmpty(empty)).toBe(true);
    const generating = run(
      [ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } })],
      empty,
    );
    expect(selectIsEmpty(generating)).toBe(false);
    const withEntry = run([snapshotOf([msg("m1", "user", "hi", 1)])], empty);
    expect(selectIsEmpty(withEntry)).toBe(false);
  });
});

// ── SM-3 steer 徽标两态 ─────────────────────────────────────

describe("SM-3 steer 徽标（事件驱动两态）", () => {
  const ready = (): SessionState =>
    run([
      welcome(),
      snapshotOf([]),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
    ]);

  it("生成中发送 → 本地 echo 进队列坞（不上时间轴）；steer.queued 确认换 id；drained 出账", () => {
    const sent = run([{ type: "ui/send", text: "别引新类型", mode: "steer", ts: 10 }], ready());
    expect(sent.draft).toBe("");
    // drain 落盘语义：echo 进队列坞（entries 零增长）
    expect(sent.entries).toEqual([]);
    expect(sent.steerQueue).toHaveLength(1);
    const echo = sent.steerQueue[0]!;
    expect(echo.text).toBe("别引新类型");
    expect(echo.confirmed).toBe(false);
    expect(echo.id.startsWith("local:")).toBe(true);

    const confirmed = run([ev({ v: 0, type: "steer.queued", payload: { entryId: "st1" } })], sent);
    expect(confirmed.steerQueue).toHaveLength(1);
    expect(confirmed.steerQueue[0]!.id).toBe("st1"); // 换 daemon 预分配 entryId
    expect(confirmed.steerQueue[0]!.confirmed).toBe(true);

    const drained = run([ev({ v: 0, type: "steer.drained", payload: { entryId: "st1" } })], confirmed);
    expect(drained.steerQueue).toHaveLength(0); // drain 出账（条目经 message.completed 上时间轴）
  });

  it("空闲发送（turn 模式）不产生本地 echo，气泡由 daemon 事件投影", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "你好", mode: "turn", ts: 1 }], idle);
    expect(sent.entries).toEqual([]);
    expect(sent.draft).toBe("");
  });

  it("非 connected 状态发送被拒绝（SM 输入禁用规则的数据面兜底）", () => {
    const connecting = createInitialSessionState();
    const blocked = run([{ type: "ui/send", text: "hi", mode: "turn", ts: 1 }], connecting);
    expect(blocked.entries).toEqual([]);
    expect(blocked.draft).toBe("");
    expect(selectCanSend(blocked)).toBe(false);
  });
});

// ── SM-4 工具卡三态 ─────────────────────────────────────────

describe("SM-4 工具卡三态互斥（tool.call.started/result 驱动）", () => {
  const base = run([welcome(), snapshotOf([])]);

  it("started → running；result → done（同 id upsert，不重复成卡）", () => {
    const started = run(
      [ev({ v: 0, type: "tool.call.started", payload: { entry: tool("tc1", "read", "running") } })],
      base,
    );
    const running = started.entries.find((e) => e.id === "tc1") as ToolCallEntryDto;
    expect(running.state).toBe("running");
    expect(running.result).toBeUndefined();

    const done = run(
      [
        ev({
          v: 0,
          type: "tool.call.result",
          payload: { entry: tool("tc1", "read", "done", { result: "24 lines", durationMs: 300 }) },
        }),
      ],
      started,
    );
    expect(done.entries.filter((e) => e.id === "tc1")).toHaveLength(1);
    const card = done.entries.find((e) => e.id === "tc1") as ToolCallEntryDto;
    expect(card.state).toBe("done");
    expect(card.result).toBe("24 lines");
    expect(card.durationMs).toBe(300);
  });

  it("error 收口同 id upsert 为 error 态", () => {
    const started = run(
      [ev({ v: 0, type: "tool.call.started", payload: { entry: tool("tc2", "bash", "running") } })],
      base,
    );
    const failed = run(
      [
        ev({
          v: 0,
          type: "tool.call.result",
          payload: {
            entry: tool("tc2", "bash", "error", { result: "1 pass · 1 fail · exit 1", durationMs: 2100 }),
          },
        }),
      ],
      started,
    );
    expect(failed.entries.filter((e) => e.id === "tc2")).toHaveLength(1);
    expect((failed.entries.find((e) => e.id === "tc2") as ToolCallEntryDto).state).toBe("error");
  });

  it("快照重放后再次收到同 id result 仍幂等（upsert 不翻倍）", () => {
    const snap = run(
      [snapshotOf([tool("tc3", "grep", "running")])],
      base,
    );
    const once = run(
      [
        ev({
          v: 0,
          type: "tool.call.result",
          payload: { entry: tool("tc3", "grep", "done", { result: "3 hits", durationMs: 50 }) },
        }),
      ],
      snap,
    );
    expect(once.entries.filter((e) => e.id === "tc3")).toHaveLength(1);
  });
});

// ── 流式投影 ────────────────────────────────────────────────

describe("流式 delta 投影", () => {
  const base = run([welcome(), snapshotOf([])]);

  it("同 messageId 增量追加；message.completed 落账并清流式", () => {
    const s1 = run(
      [ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: "Hel" } })],
      base,
    );
    const s2 = run(
      [ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: "lo" } })],
      s1,
    );
    expect(s2.streaming).toEqual({ messageId: "t1", text: "Hello", ts: 0 }); // ts = 首 delta 帧到达 ts（缺省 0），续 delta 不漂移

    const s3 = run(
      [ev({ v: 0, type: "chat.message.completed", payload: { entry: msg("m2", "assistant", "Hello", 2) } })],
      s2,
    );
    expect(s3.streaming).toBeNull();
    expect(s3.entries.at(-1)?.id).toBe("m2");
    expect(selectIsGenerating(s3)).toBe(false);
  });

  it("turn.completed / agent idle 均清流式（光标消失）", () => {
    const streaming = run(
      [ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: "x" } })],
      base,
    );
    expect(selectIsGenerating(streaming)).toBe(true);
    const cleared = run(
      [ev({ v: 0, type: "chat.turn.completed", payload: { turnId: "t1", reason: "aborted" } })],
      streaming,
    );
    expect(cleared.streaming).toBeNull();
  });
});

// ── T9 图片上行：附件草稿（ui state）──

describe("T9 附件草稿（attachments ui state）", () => {
  const IMG = "data:image/png;base64,AAAA";

  it("ui/attach-images 追加（≤4 上限由调用侧预检，reducer 仅承载）", () => {
    const s1 = sessionReducer(createInitialSessionState(), { type: "ui/attach-images", images: [IMG] });
    expect(s1.attachments).toEqual([IMG]);
    const s2 = sessionReducer(s1, { type: "ui/attach-images", images: ["data:image/jpeg;base64,BBB="] });
    expect(s2.attachments).toEqual([IMG, "data:image/jpeg;base64,BBB="]);
  });

  it("ui/remove-attachment 按下标移除", () => {
    const s = sessionReducer(createInitialSessionState(), {
      type: "ui/attach-images",
      images: [IMG, "data:image/jpeg;base64,BBB="],
    });
    const removed = sessionReducer(s, { type: "ui/remove-attachment", index: 0 });
    expect(removed.attachments).toEqual(["data:image/jpeg;base64,BBB="]);
  });

  it("ui/send（turn）后清空附件（随草稿一起消费）", () => {
    const s = sessionReducer(createInitialSessionState(), { type: "ui/attach-images", images: [IMG] });
    const sent = sessionReducer(s, { type: "ui/send", text: "看图", mode: "turn", ts: 1 });
    expect(sent.attachments).toEqual([]);
  });

  it("session/new-draft / 切换会话重置附件", () => {
    const s = sessionReducer(createInitialSessionState(), { type: "ui/attach-images", images: [IMG] });
    const reset = sessionReducer(s, { type: "session/new-draft" });
    expect(reset.attachments).toEqual([]);
  });
});

// ── T11b：closure/steer source 显示区分（消费链对账） ─────────

describe("T11b steer 事件 source 对账（queued/drained 载荷 → 队列坞/旧数据条目）", () => {
  const ready = (): SessionState =>
    run([
      welcome(),
      snapshotOf([]),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
    ]);

  it("steer.queued 携带 source=closure → 队列坞对账条目标记 closure（徽标变体依据）", () => {
    const sent = run([{ type: "ui/send", text: "收口注入", mode: "steer", ts: 10 }], ready());
    const s = run(
      [ev({ v: 0, type: "steer.queued", payload: { entryId: "st1", source: "closure" } })],
      sent,
    );
    expect(s.steerQueue).toHaveLength(1);
    expect(s.steerQueue[0]!.id).toBe("st1");
    expect(s.steerQueue[0]!.source).toBe("closure");
    expect(s.steerQueue[0]!.confirmed).toBe(true);
  });

  // ── B1 create-if-no-echo（设计稿 §3.6：跨源注入无 echo → 建队列坞条目）──
  it("B1：steer.queued 无本地 echo（管家投递）→ 建条目入坞（id=entryId、confirmed=true、source/text 透传）", () => {
    const base = ready(); // running 态、本地零 echo（他端/管家投递场景）
    const s = run(
      [
        ev({
          v: 0,
          type: "steer.queued",
          payload: { entryId: "st-x1", text: "继续修登录超时", source: "steward" },
        }),
      ],
      base,
    );
    expect(s.steerQueue).toHaveLength(1);
    expect(s.steerQueue[0]).toMatchObject({
      id: "st-x1",
      text: "继续修登录超时",
      confirmed: true,
      source: "steward",
    });
    // 建条目照常 drain 出账（TR-105 语义内）
    const drained = run([ev({ v: 0, type: "steer.drained", payload: { entryId: "st-x1" } })], s);
    expect(drained.steerQueue).toHaveLength(0);
  });

  it("B1：create-if-no-echo 与本地 echo 对账共存——先 echo 对账、后跨源建条目互不干扰", () => {
    const sent = run([{ type: "ui/send", text: "本地输入", mode: "steer", ts: 10 }], ready());
    const both = run(
      [
        ev({ v: 0, type: "steer.queued", payload: { entryId: "st-echo" } }), // 本地 echo 对账
        ev({ v: 0, type: "steer.queued", payload: { entryId: "st-cross", text: "管家投递", source: "steward" } }), // 跨源建条目
      ],
      sent,
    );
    expect(both.steerQueue).toHaveLength(2);
    expect(both.steerQueue[0]).toMatchObject({ id: "st-echo", confirmed: true });
    expect(both.steerQueue[1]).toMatchObject({ id: "st-cross", source: "steward", confirmed: true });
  });

  it("B1 防御：无 echo 且 payload 无 text（旧 daemon 帧）→ 不建条目（等快照对账——缺省行为保持）", () => {
    const base = ready();
    const s = run([ev({ v: 0, type: "steer.queued", payload: { entryId: "st-legacy" } })], base);
    expect(s.steerQueue).toHaveLength(0);
  });

  it("steer.drained → 队列坞出账；旧数据兼容面：entries 里旧版落盘的 queued entry 徽标转 drained + source 更新", () => {
    const sent = run([{ type: "ui/send", text: "进展", mode: "steer", ts: 10 }], ready());
    const confirmed = run(
      [ev({ v: 0, type: "steer.queued", payload: { entryId: "st1", source: "progress" } })],
      sent,
    );
    // 旧数据现场：entries 里存在旧版本落盘的 queued steer entry（同 entryId）
    const legacy: SessionState = {
      ...confirmed,
      entries: [
        { kind: "message", id: "st1", role: "user", content: "进展", ts: 10, steerState: "queued" },
      ],
    };
    const drained = run(
      [ev({ v: 0, type: "steer.drained", payload: { entryId: "st1", source: "progress" } })],
      legacy,
    );
    expect(drained.steerQueue).toHaveLength(0); // 队列坞出账
    const e = drained.entries.find((x) => x.id === "st1") as MessageEntryDto;
    expect(e.source).toBe("progress"); // 旧数据徽标兼容面保留
    expect(e.steerState).toBe("drained");
  });

  it("回归钉：steer.queued/drained 缺省 source（老事件）→ 队列坞条目不携带 source（按 user 渲染）", () => {
    const sent = run([{ type: "ui/send", text: "用户 steer", mode: "steer", ts: 10 }], ready());
    const confirmed = run([ev({ v: 0, type: "steer.queued", payload: { entryId: "st1" } })], sent);
    expect(confirmed.steerQueue[0]!.source).toBeUndefined();
    const drained = run(
      [ev({ v: 0, type: "steer.drained", payload: { entryId: "st1" } })],
      confirmed,
    );
    expect(drained.steerQueue).toHaveLength(0);
  });
});

// ── steer 队列坞出账兑底（bug 修复：停止/意外收口后队列坞残留） ──

describe("steer.discarded 出账 + 终态清未确认 echo（队列坞残留修复）", () => {
  const ready = (): SessionState =>
    run([
      welcome(),
      snapshotOf([]),
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
    ]);

  it("steer.discarded（dropped）→ 匹配条目出坞；entries 不动（丢弃项从未落盘）", () => {
    const sent = run([{ type: "ui/send", text: "排队注入", mode: "steer", ts: 10 }], ready());
    const confirmed = run([ev({ v: 0, type: "steer.queued", payload: { entryId: "st1" } })], sent);
    const out = run(
      [ev({ v: 0, type: "steer.discarded", payload: { entryIds: ["st1"], reason: "dropped" } })],
      confirmed,
    );
    expect(out.steerQueue).toHaveLength(0);
    expect(out.entries).toEqual([]); // 丢弃不落时间轴条目（drain 落盘语义不变）
  });

  it("steer.discarded（buffered）→ 转续送项同规出坞；未匹配 id 无副作用", () => {
    const sent = run([{ type: "ui/send", text: "保留项", mode: "steer", ts: 10 }], ready());
    const s = run(
      [
        ev({ v: 0, type: "steer.queued", payload: { entryId: "st-keep" } }),
        ev({ v: 0, type: "steer.queued", payload: { entryId: "st-gone", text: "转续送", source: "closure" } }),
      ],
      sent,
    );
    const out = run(
      [ev({ v: 0, type: "steer.discarded", payload: { entryIds: ["st-gone", "st-nope"], reason: "buffered" } })],
      s,
    );
    expect(out.steerQueue).toHaveLength(1);
    expect(out.steerQueue[0]!.id).toBe("st-keep");
  });

  it("agent.state.changed 终态（idle/aborting/stopped）→ 未确认本地 echo 出坞（拒绝回执窗口清残留）；已确认条目保留", () => {
    const sent = run(
      [
        { type: "ui/send", text: "未确认 echo", mode: "steer", ts: 10 },
        { type: "ui/send", text: "另一条", mode: "steer", ts: 11 },
      ],
      ready(),
    );
    const confirmed = run([ev({ v: 0, type: "steer.queued", payload: { entryId: "st1" } })], sent);
    expect(confirmed.steerQueue).toHaveLength(2); // 第一条已确认、第二条未确认
    const settled = run(
      [ev({ v: 0, type: "agent.state.changed", payload: { state: "idle" } })],
      confirmed,
    );
    expect(settled.steerQueue).toHaveLength(1); // 未确认 echo 出坞（steer.queued 将永不到达）
    expect(settled.steerQueue[0]!.id).toBe("st1");
    expect(settled.steerQueue[0]!.confirmed).toBe(true);
  });

  it("非终态（steering）不清 echo——本端 steer 的 steer.queued 确认可能还在路上", () => {
    const sent = run([{ type: "ui/send", text: "确认在路上", mode: "steer", ts: 10 }], ready());
    const s = run([ev({ v: 0, type: "agent.state.changed", payload: { state: "steering" } })], sent);
    expect(s.steerQueue).toHaveLength(1);
    expect(s.steerQueue[0]!.confirmed).toBe(false);
  });
});

describe("T11b entry.source 到渲染链（实时帧 + 快照）", () => {
  it("chat.message.completed 实时帧 entry.source 透传进主流（idle closure 注入即时区分）", () => {
    const s = run([
      welcome(),
      snapshotOf([]),
      ev({
        v: 0,
        type: "chat.message.completed",
        payload: {
          entry: {
            kind: "message",
            id: "c1",
            role: "user",
            content: "agent-1 closure: done",
            ts: 1,
            source: "closure",
          },
        },
      }),
    ]);
    const e = s.entries.find((x) => x.id === "c1") as MessageEntryDto;
    expect(e.source).toBe("closure");
  });

  it("session.snapshot 条目 source 带到主时间轴（恢复/重连路径）", () => {
    const s = run([
      welcome(),
      snapshotOf([
        { kind: "message", id: "p1", role: "user", content: "进展报告", ts: 1, source: "progress" },
      ]),
    ]);
    const e = s.entries.find((x) => x.id === "p1") as MessageEntryDto;
    expect(e.source).toBe("progress");
  });
});

// ── 工作段位派生（WorkPhaseDot 右下角呼吸光点数据源）─────────

describe("selectWorkPhase 工作段位派生（aborting > thinking > tool > reply > working；idle 熄灭）", () => {
  const running = ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } });
  const textDelta = (d: string) => ev({ v: 0, type: "chat.stream.delta", payload: { messageId: "t1", delta: d } });
  const thinkDelta = (d: string) => ev({ v: 0, type: "thinking.stream.delta", payload: { instanceId: "main", delta: d } });
  const toolStarted = (id: string) =>
    ev({ v: 0, type: "tool.call.started", payload: { entry: tool(id, "grep", "running") } });

  it("idle：无生成态且槽位全空 → 熄灭", () => {
    expect(selectWorkPhase(run([welcome()]))).toBe("idle");
  });

  it("aborting：优先于一切活跃槽（中断瞬间仍亮）", () => {
    const s = run([running, textDelta("x"), ev({ v: 0, type: "agent.state.changed", payload: { state: "aborting" } })]);
    expect(selectWorkPhase(s)).toBe("aborting");
  });

  it("thinking：主槽 thinkingStreams 非空 → 思考中（副色段）", () => {
    expect(selectWorkPhase(run([running, thinkDelta("推理…")]))).toBe("thinking");
  });

  it("T-glm-stream：thinking 槽未清（completed 未到）但正文 delta 已到 → reply（GLM 同消息 thinking→正文连流形态；daemon thinking.completed 待 message_end 才发，派生层需按最近流式通道判段）", () => {
    // GLM 形态：think delta 流式（槽位建）→ 无 thinking.completed → 正文 delta 直接开始
    const s = run([running, thinkDelta("推理…"), textDelta("正文开始")]);
    expect(selectWorkPhase(s)).toBe("reply");
    // 交错回思考段：新 thinking delta 到 → 回 thinking（最近通道切回）
    const s2 = run([running, thinkDelta("推理…"), textDelta("正文"), thinkDelta("再思考")]);
    expect(selectWorkPhase(s2)).toBe("thinking");
    // completed 正常到达（Claude 形态）→ 槽清 → 不再 thinking
    const s3 = run([
      running,
      thinkDelta("推理…"),
      ev({ v: 0, type: "thinking.completed", payload: { entry: { id: "t1", kind: "thinking", instanceId: "main", text: "推理…", durationMs: 100, createdAt: "2026-09-02T00:00:00.000Z" } } }),
      textDelta("正文"),
    ]);
    expect(selectWorkPhase(s3)).toBe("reply");
  });

  it("tool：running 工具卡存在 → 执行工具（优先于 reply 槽）", () => {
    const s = run([running, toolStarted("tc1"), textDelta("x")]);
    expect(selectWorkPhase(s)).toBe("tool");
  });

  it("reply：streaming 非空且无 thinking/tool → 生成回复", () => {
    expect(selectWorkPhase(run([running, textDelta("Hel")]))).toBe("reply");
  });

  it("working：running/steering 但槽位全空 → 静默兜底段（首 token 等待/工具间隙）", () => {
    expect(selectWorkPhase(run([running]))).toBe("working");
    expect(selectWorkPhase(run([ev({ v: 0, type: "agent.state.changed", payload: { state: "steering" } })]))).toBe("working");
  });

  it("tool done 不再占段：结束后回落 reply/working", () => {
    const s = run([
      running,
      toolStarted("tc1"),
      ev({ v: 0, type: "tool.call.result", payload: { entry: tool("tc1", "grep", "done") } }),
    ]);
    expect(selectWorkPhase(s)).toBe("working");
  });
});

// ── 零静默丢消息批：pendingSend 在途快照 + connection.error 恢复 + 消费 ──

describe("零静默丢消息 · pendingSend 与失败恢复", () => {
  const IMG = "data:image/png;base64,QUJD";

  function connError(message: string): SessionAction {
    return ev({
      v: 0,
      sessionId: "__system__",
      channel: "notification",
      type: "connection.error",
      payload: { code: "command.invalid_payload", message },
    });
  }

  it("ui/send（turn）置在途快照（text + images + ts）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG] }], idle);
    expect(sent.pendingSend).toEqual({ text: "看图", images: [IMG], ts: 7 });
  });

  it("daemon 拒绝（connection.error 归因 chat.send）→ 恢复草稿与附件 + sendError 置位", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG] }], idle);
    const rejected = run(
      [connError("第 1 张图片超过 2MB 上限（解码后约 3145728 字节）（命令 chat.send）")],
      sent,
    );
    expect(rejected.draft).toBe("看图");
    expect(rejected.attachments).toEqual([IMG]);
    expect(rejected.pendingSend).toBeNull();
    expect(rejected.sendError?.message).toContain("2MB 上限");
    expect(rejected.sendError?.message).toContain("chat.send");
  });

  it("他命令归因（config.set_proxy）不误恢复不误弹", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG] }], idle);
    const other = run([connError("代理地址不可用（命令 config.set_proxy）")], sent);
    expect(other.draft).toBe(""); // 未被覆盖
    expect(other.pendingSend).toEqual({ text: "看图", images: [IMG], ts: 7 }); // 在途快照保留
    expect(other.sendError).toBeNull();
  });

  it("无 pendingSend 时 chat.send 归因错误仍弹 sendError（steer 拒绝等场景）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const s = run([connError("目标实例非运行中（命令 chat.send）")], idle);
    expect(s.sendError).not.toBeNull();
    expect(s.draft).toBe("");
  });

  it("恢复时新草稿优先（失败后用户已重打不覆盖）、新附件优先", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "旧文", mode: "turn", ts: 7, images: [IMG] }], idle);
    const typed = run([{ type: "ui/set-draft", text: "新输入" }, { type: "ui/attach-images", images: ["data:image/png;base64,TkVX"] }], sent);
    const rejected = run([connError("生成中携带图片（命令 chat.send）")], typed);
    expect(rejected.draft).toBe("新输入");
    expect(rejected.attachments).toEqual(["data:image/png;base64,TkVX"]);
    expect(rejected.sendError).not.toBeNull();
  });

  it("chat.message.completed（user）到达 → 在途快照清位（daemon 已接受）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG] }], idle);
    const accepted = run(
      [ev({ v: 0, type: "chat.message.completed", payload: { entry: msg("e1", "user", "看图", 8) } })],
      sent,
    );
    expect(accepted.pendingSend).toBeNull();
    // 接受后到达的他帧错误不再恢复已成功消息（快照已清）
    expect(accepted.draft).toBe("");
  });

  it("ui/consume-send-error 一次性清位", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7 }], idle);
    const rejected = run([connError("超限（命令 chat.send）")], sent);
    const consumed = run([{ type: "ui/consume-send-error" }], rejected);
    expect(consumed.sendError).toBeNull();
  });
});

// ── turn-echo 批：turn 模式本地 echo（发送即显示）+ clientId 对账 + 失败收回 ──

describe("turn-echo · 本地 echo 入时间轴 / 权威对账 / 失败收回 / 兜底清理", () => {
  const IMG = "data:image/png;base64,QUJD";
  const LOCAL = "local:1";

  function userCompleted(entry: Partial<MessageEntryDto> & { id: string }): SessionAction {
    return ev({
      v: 0,
      type: "chat.message.completed",
      payload: { entry: { kind: "message", role: "user", content: "看图", ts: 9, ...entry } },
    });
  }

  function connError(message: string): SessionAction {
    return ev({
      v: 0,
      sessionId: "__system__",
      channel: "notification",
      type: "connection.error",
      payload: { code: "command.invalid_payload", message },
    });
  }

  it("ui/send（turn，带 clientId）→ echo 立即入 entries（id=clientId，携带 clientId/images）+ nextLocalSeq 递增 + pendingSend.clientId", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG], clientId: LOCAL }], idle);
    expect(sent.entries).toHaveLength(1);
    expect(sent.entries[0]).toEqual({
      kind: "message", id: LOCAL, role: "user", content: "看图", ts: 7, clientId: LOCAL, images: [IMG],
    });
    expect(sent.nextLocalSeq).toBe(idle.nextLocalSeq + 1);
    expect(sent.pendingSend).toEqual({ text: "看图", images: [IMG], ts: 7, clientId: LOCAL });
    expect(sent.draft).toBe("");
    expect(sent.attachments).toEqual([]);
  });

  it("ui/send（turn，不带 clientId——旧调用面/重放）→ 不 echo，维持「等权威帧」旧行为", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7 }], idle);
    expect(sent.entries).toHaveLength(0);
    expect(sent.pendingSend).toEqual({ text: "看图", images: [], ts: 7 });
  });

  it("chat.message.completed（user，回带 clientId）→ echo 原位换权威条目（id e<N> / ts 权威）+ pendingSend 清位", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const prior = msg("e0", "assistant", "前文", 5);
    const withPrior = run([ev({ v: 0, type: "chat.message.completed", payload: { entry: prior } })], idle);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG], clientId: LOCAL }], withPrior);
    expect(sent.entries.map((e) => e.id)).toEqual(["e0", LOCAL]);
    const accepted = run([userCompleted({ id: "e1", clientId: LOCAL, ts: 8 })], sent);
    // 原位替换（非追加、非双份）：位置保持，id/ts 以 daemon 为准
    expect(accepted.entries.map((e) => e.id)).toEqual(["e0", "e1"]);
    expect((accepted.entries[1] as MessageEntryDto).ts).toBe(8);
    expect(accepted.pendingSend).toBeNull();
  });

  it("对账幂等：同帧重放不双份、不误伤权威条目（权威条目也带 clientId 但 id 非 LOCAL）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, clientId: LOCAL }], idle);
    const once = run([userCompleted({ id: "e1", clientId: LOCAL })], sent);
    const twice = run([userCompleted({ id: "e1", clientId: LOCAL })], once);
    expect(twice.entries).toEqual(once.entries);
    expect(twice.entries.map((e) => e.id)).toEqual(["e1"]);
  });

  it("他端发送（无本地 echo，帧带 clientId）→ upsertEntry 追加（多窗口一致性）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const other = run([userCompleted({ id: "e7", clientId: "local:99", ts: 50 })], idle);
    expect(other.entries.map((e) => e.id)).toEqual(["e7"]);
  });

  it("daemon 拒绝（connection.error 归因 chat.send）→ echo 从时间轴移除（气泡收回）+ 草稿/附件恢复 + sendError", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG], clientId: LOCAL }], idle);
    const rejected = run([connError("第 1 张图片超过 2MB 上限（命令 chat.send）")], sent);
    expect(rejected.entries).toHaveLength(0); // 气泡收回
    expect(rejected.draft).toBe("看图"); // 输入框恢复
    expect(rejected.attachments).toEqual([IMG]);
    expect(rejected.pendingSend).toBeNull();
    expect(rejected.sendError).not.toBeNull();
  });

  it("他命令归因错误不移 echo（在途快照与气泡都保留）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, clientId: LOCAL }], idle);
    const other = run([connError("代理地址不可用（命令 config.set_proxy）")], sent);
    expect(other.entries.map((e) => e.id)).toEqual([LOCAL]);
    expect(other.pendingSend?.clientId).toBe(LOCAL);
  });

  it("旧 daemon 兜底：turn.started 到达 → 未对账 LOCAL user echo 清除（权威条目已到或将到）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, clientId: LOCAL }], idle);
    // 旧 daemon 的 user completed 不带 clientId → 对不上 echo → upsert 追加（此时双份）
    const noReconcile = run([userCompleted({ id: "e1" })], sent);
    expect(noReconcile.entries.map((e) => e.id)).toEqual([LOCAL, "e1"]);
    // turn.started 兜底清 LOCAL → 只剩权威
    const started = run([ev({ v: 0, type: "chat.turn.started", payload: { turnId: "t1" } })], noReconcile);
    expect(started.entries.map((e) => e.id)).toEqual(["e1"]);
    expect(started.currentTurnId).toBe("t1");
  });

  it("终态兜底：agent.state.changed(idle) → 未对账 LOCAL user echo 清除（帧丢失/旧 daemon 残留）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, clientId: LOCAL }], idle);
    const running = run([ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } })], sent);
    expect(running.entries.map((e) => e.id)).toEqual([LOCAL]); // 非终态不清
    const done = run([ev({ v: 0, type: "agent.state.changed", payload: { state: "idle" } })], running);
    expect(done.entries).toHaveLength(0);
  });

  it("快照重建 → entries 整体替换（echo 随之清除）+ pendingSend 清位（此前跨快照残留隐患收口）", () => {
    const idle = run([welcome(), snapshotOf([])]);
    const sent = run([{ type: "ui/send", text: "看图", mode: "turn", ts: 7, images: [IMG], clientId: LOCAL }], idle);
    const authoritative = msg("e1", "user", "看图", 8);
    const rebuilt = run([snapshotOf([authoritative], { sessionId: "sess-1" })], sent);
    expect(rebuilt.entries.map((e) => e.id)).toEqual(["e1"]);
    expect(rebuilt.pendingSend).toBeNull();
    // 快照后迟到的拒绝回执：无 pendingSend → 不误恢复草稿、不误移权威条目
    const late = run([connError("超限（命令 chat.send）")], rebuilt);
    expect(late.draft).toBe("");
    expect(late.entries.map((e) => e.id)).toEqual(["e1"]);
  });

  it("steer 分支零影响：ui/send(steer) 不进 entries（队列坞语义不变）", () => {
    const ready = run([welcome(), snapshotOf([]), ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } })]);
    const sent = run([{ type: "ui/send", text: "补充", mode: "steer", ts: 7, clientId: "local:5" }], ready);
    expect(sent.entries).toHaveLength(0);
    expect(sent.steerQueue.map((i) => i.id)).toEqual(["local:1"]); // steer echo 用自身 nextLocalSeq，不消费 action.clientId
  });
});
