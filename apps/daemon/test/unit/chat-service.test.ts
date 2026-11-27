import { describe, expect, test } from "bun:test";
import { ChatService, SteerTargetNotRunningError } from "../../src/application/services/ChatService";
import { SessionProjection } from "../../src/application/services/SessionProjection";
import type { EventPublisherPort, StreamDelta } from "../../src/application/ports/outbound/EventPublisherPort";
import type { DomainEvent } from "../../src/domain/events/DomainEvent";
import { FakeAgentEngine } from "../mocks/FakeAgentEngine";
import type { AgentEnginePort, AgentEngineListener } from "../../src/application/ports/outbound/AgentEnginePort";
import { InMemorySessionRepository } from "../mocks/InMemorySessionRepository";

/**
 * TP-CL4-1 / TP-CL4-8（U 半）：ChatService 编排——
 * ① 空闲 sendMessage 驱动新 turn（领域事件按序发 EventPublisherPort）；
 * ② 运行中 sendMessage 转 steer 入队（可观测）→ turn 边界 drain → 注入驱动新回复；
 * ③ abort 转发 + abort 非销毁（后续消息正常对话）；
 * ④ 工具轮事件 → ToolCallRecord 领域事件；
 * ⑤ FakeAgentEngine 时序契约自检（spike §5.1/5.3/5.4 等价）。
 */

/** 录音式 EventPublisherPort：记录领域事件与流式 delta（断言源）。
 *  T2.1：write-through 迁会话投影——装配面镜像组合根（录音 + 投影双目标）
 *  使「快照已 save」断言沿用。 */
class RecordingPublisher implements EventPublisherPort {
  readonly domainEvents: DomainEvent[] = [];
  readonly deltas: StreamDelta[] = [];
  private readonly targets: EventPublisherPort[] = [];

  addTarget(target: EventPublisherPort): void {
    this.targets.push(target);
  }

  publish(event: DomainEvent): void {
    this.domainEvents.push(event);
    for (const t of this.targets) t.publish(event);
  }
  publishDelta(delta: StreamDelta): void {
    this.deltas.push(delta);
    for (const t of this.targets) t.publishDelta(delta);
  }
}

class FixedClock {
  private t = 0;
  now(): string {
    return new Date(this.t++).toISOString();
  }
  nowMs(): number {
    return this.t++;
  }
}

/** 轮询等待条件成立（时序测试用）。 */
async function until(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`until 超时（${timeoutMs}ms）`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeChat(engine: FakeAgentEngine) {
  const publisher = new RecordingPublisher();
  const repo = new InMemorySessionRepository();
  // T2.1：write-through 归会话投影（ChatService 只产事件）——装配面镜像组合根
  const chat = new ChatService({ engine, events: publisher, clock: new FixedClock() });
  const projection = new SessionProjection({
    repository: repo,
    getSession: () => chat.sessionView,
    getMainState: () => ({ agentState: chat.agentState, toolCalls: chat.toolCallData }),
  });
  publisher.addTarget(projection);
  return { chat, publisher, repo, projection };
}

describe("① 空闲 sendMessage 驱动新 turn（TP-CL4-1）", () => {
  test("事件按序、聚合落账、快照落盘、回复流式直达", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "你好，我是回复一。" }],
    });
    const { chat, publisher, repo } = makeChat(engine);

    const outcome = await chat.sendMessage("第一问");
    expect(outcome.mode).toBe("turn");

    // 领域事件按序（业务流转：user 落账 → turn 开始 → running → assistant 完成 → turn 完成 → idle）
    expect(publisher.domainEvents.map((e) => e.type)).toEqual([
      "message.completed",
      "turn.started",
      "agent.state.changed",
      "message.completed",
      "turn.completed",
      "agent.state.changed",
    ]);
    expect(publisher.domainEvents[2]!.payload).toEqual({ state: "running" });
    expect(publisher.domainEvents[5]!.payload).toEqual({ state: "idle" });

    // 流式 delta 直达（非领域事件）
    expect(publisher.deltas.length).toBeGreaterThan(0);
    expect(publisher.deltas.map((d) => d.delta).join("")).toBe("你好，我是回复一。");

    // 聚合落账：user + assistant entry，turn completed；快照已 save
    const snap = chat.sessionSnapshot;
    expect(snap.entries.filter((e): e is (typeof snap.entries)[number] & { role: "user" | "assistant" } => "role" in e).map((e) => e.role)).toEqual(["user", "assistant"]);
    expect(snap.turns[0]!.status).toBe("completed");
    expect((await repo.restore(chat.sessionId))?.session.entries.length).toBe(2);
  });
});

describe("② 运行中 sendMessage 转 steer（TP-CL4-8 U 半）", () => {
  test("生成中输入 → steer.queued 可观测 → drain 边界注入 → 新回复由注入驱动", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "这是一段足够长的回复，给测试留出流式注入窗口。", chunkDelayMs: 12 }],
      steerReplies: [{ text: "（已按注入调整）好的，改用简洁风格。" }],
    });
    const { chat, publisher } = makeChat(engine);

    const run = chat.sendMessage("写一段介绍");
    await until(() => publisher.deltas.length >= 2); // 流式进行中

    const steerOutcome = await chat.sendMessage("要简短一些");
    expect(steerOutcome.mode).toBe("steered");

    // 入队即观测：steer.queued 已发，且 lifecycle 转入 steering
    expect(publisher.domainEvents.some((e) => e.type === "steer.queued")).toBe(true);
    expect(chat.agentState).toBe("steering");

    await run; // 整个 run（含 drain 轮）结束

    // drain 观测：steer.drained 事件 + 注入驱动的回复落账
    const types = publisher.domainEvents.map((e) => e.type);
    expect(types).toContain("steer.drained");
    expect(types.indexOf("steer.drained")).toBeGreaterThan(types.indexOf("steer.queued"));

    const snap = chat.sessionSnapshot;
    expect(snap.entries.filter((e) => "role" in e && e.isSteer).length).toBe(1); // isSteer entry
    expect(snap.entries.filter((e) => "role" in e).at(-1)!.text).toBe("（已按注入调整）好的，改用简洁风格。");
    expect(snap.turns.length).toBe(2); // 原 turn（steerDrained 收口）+ 注入驱动的新 turn
    expect(snap.turns.every((t) => t.status === "completed")).toBe(true);

    // 引擎侧时序：drain 的 user 消息是新 turn 首条（§5.3）
    const drainStart = engine.events.findIndex(
      (e) => e.type === "message_start" && e.role === "user" && e.source === "steer-drain",
    );
    const prevTurnEnd = engine.events.map((e) => e.type).lastIndexOf("turn_end");
    expect(drainStart).toBeGreaterThan(prevTurnEnd - 20); // 位于 turn 边界之后
  });

  test("idle 时显式 steer() 抛业务错误", async () => {
    const engine = new FakeAgentEngine();
    const { chat } = makeChat(engine);
    await expect(chat.steer("没在运行")).rejects.toThrow();
  });
});

describe("③ abort 转发与非销毁（TP-CL4-9 U 半）", () => {
  test("abort → aborting → turn.interrupted → idle；之后新消息正常对话", async () => {
    const engine = new FakeAgentEngine({
      replies: [
        { text: "很长很长很长很长很长很长很长很长的回复占满流式窗口。", chunkDelayMs: 15 },
        { text: "abort 后的第二次回复。" },
      ],
    });
    const { chat, publisher } = makeChat(engine);

    const run = chat.sendMessage("第一问");
    await until(() => publisher.deltas.length >= 2);
    chat.abort();
    expect(chat.agentState).toBe("aborting");
    await run;

    const types = publisher.domainEvents.map((e) => e.type);
    expect(types).toContain("turn.interrupted");
    expect(chat.agentState).toBe("idle");
    expect(engine.lastErrorMessage).toBe("The operation was aborted.");

    // 非销毁：abort 后再发新消息，正常流式回复并完成
    const outcome = await chat.sendMessage("继续问");
    expect(outcome.mode).toBe("turn");
    const snap = chat.sessionSnapshot;
    expect(snap.turns[0]!.status).toBe("interrupted");
    expect(snap.turns[1]!.status).toBe("completed");
    expect(snap.entries.filter((e) => "role" in e).at(-1)!.text).toBe("abort 后的第二次回复。");
  });

  test("空闲 abort 幂等（无状态变更）", () => {
    const engine = new FakeAgentEngine();
    const { chat } = makeChat(engine);
    expect(() => chat.abort()).not.toThrow();
    expect(chat.agentState).toBe("idle");
  });
});

describe("④ 工具轮领域事件（TP-CL4-1）", () => {
  test("tool.call.started/result 按序发出，轮次经 toolRunning 回 generating 后完成", async () => {
    const engine = new FakeAgentEngine({
      replies: [
        {
          toolCalls: [{ toolName: "bash", args: { command: "echo hi" }, result: "hi" }],
          text: "工具结果已处理。",
        },
      ],
    });
    const { chat, publisher } = makeChat(engine);
    await chat.sendMessage("跑个命令");

    const types = publisher.domainEvents.map((e) => e.type);
    expect(types).toContain("tool.call.started");
    expect(types.indexOf("tool.call.result")).toBeGreaterThan(types.indexOf("tool.call.started"));
    const snap = chat.sessionSnapshot;
    expect(snap.turns[0]!.status).toBe("completed");
    expect(snap.entries.filter((e) => "role" in e).at(-1)!.text).toBe("工具结果已处理。");
  });
});

describe("⑥ 回退修复①（verif-rollback）：D-1 观测面 / D-2 messageId 对齐 / 恢复收口", () => {
  test("流式 delta 的 messageId === 本轮 message.completed(assistant) 的 entryId（D-2）", async () => {
    const engine = new FakeAgentEngine({ replies: [{ text: "对齐消息 id 的流式回复。", chunkDelayMs: 6 }] });
    const { chat, publisher } = makeChat(engine);
    await chat.sendMessage("对齐吗");

    expect(publisher.deltas.length).toBeGreaterThan(0);
    const assistantCompleted = publisher.domainEvents.find(
      (e) => e.type === "message.completed" && (e.payload as { role: string }).role === "assistant",
    )!;
    const assistantEntryId = (assistantCompleted.payload as { entryId: string }).entryId;
    // 每片 delta 的 messageId 都是最终 assistant entry id（流式期间已预分配，契约 §5 字段语义）
    for (const d of publisher.deltas) {
      expect(d.messageId).toBe(assistantEntryId);
    }
  });

  test("工具轮后 toolCallData 观测面可取（三态/时间戳完整，D-1 取数面）", async () => {
    const engine = new FakeAgentEngine({
      replies: [
        {
          toolCalls: [{ toolName: "bash", args: { command: "echo hi" }, result: "hi" }],
          text: "工具已执行。",
        },
      ],
    });
    const { chat, publisher } = makeChat(engine);
    await chat.sendMessage("跑个工具");

    const records = chat.toolCallData;
    expect(records).toHaveLength(1);
    expect(records[0]!.toolName).toBe("bash");
    expect(records[0]!.status).toBe("completed");
    expect(records[0]!.result).toBe("hi");
    expect(records[0]!.startedAt).toBeDefined();
    expect(records[0]!.endedAt).toBeDefined();
    // persistedState.toolCalls 与观测面一致（持久化载荷不变）
    expect(chat.persistedState.toolCalls).toEqual([...records]);
    expect(publisher.domainEvents.some((e) => e.type === "tool.call.result")).toBe(true);
  });

  test("恢复时非终态（pending/running）工具记录收口 failed，终态原样保留（D-1 恢复语义）", () => {
    const engine = new FakeAgentEngine();
    const chat = new ChatService({
      engine,
      events: new RecordingPublisher(),
      clock: new FixedClock(),
      restoredToolCalls: [
        { id: "tc-running", toolName: "bash", args: {}, status: "running", startedAt: "2026-08-15T00:00:01.000Z" },
        { id: "tc-pending", toolName: "grep", args: {}, status: "pending" },
        {
          id: "tc-done",
          toolName: "ok",
          args: {},
          status: "completed",
          result: "已完成的原样保留",
          startedAt: "2026-08-15T00:00:02.000Z",
          endedAt: "2026-08-15T00:00:03.000Z",
        },
      ],
    });
    const byId = new Map(chat.toolCallData.map((r) => [r.id, r]));
    expect(byId.get("tc-running")!.status).toBe("failed");
    expect(byId.get("tc-running")!.error).toBe("daemon 重启，工具调用未完成（恢复时收口）");
    expect(byId.get("tc-running")!.endedAt).toBeDefined();
    expect(byId.get("tc-pending")!.status).toBe("failed"); // pending 先 markRunning 再 fail（startedAt 不回填，ts 映射回退 endedAt）
    expect(byId.get("tc-pending")!.endedAt).toBeDefined();
    expect(byId.get("tc-done")!.status).toBe("completed"); // 终态不动
    expect(byId.get("tc-done")!.result).toBe("已完成的原样保留");
  });
});

describe("W2-D 主会话切片注入（R9/R10：首轮开工前一次性，空命中原文透传）", () => {
  /** 输入记录面（FakeAgentEngine 包装：断言引擎实际收到的文本）。 */
  class InputRecorder implements AgentEnginePort {
    readonly inputs: string[] = [];
    constructor(private readonly inner: FakeAgentEngine) {}
    start(input: string, listener: AgentEngineListener, images?: readonly string[]): Promise<void> {
      this.inputs.push(input);
      return this.inner.start(input, listener, images);
    }
    steer(text: string): void {
      this.inner.steer(text);
    }
    abort(): void {
      this.inner.abort();
    }
    isStreaming(): boolean {
      return this.inner.isStreaming();
    }
  }

  function makeInjectedChat(injector: ((sessionId: string, text: string) => string) | undefined) {
    const engine = new InputRecorder(new FakeAgentEngine({ replies: [{ text: "回复。" }] }));
    const publisher = new RecordingPublisher();
    const chat = new ChatService({
      engine,
      events: publisher,
      clock: new FixedClock(),
      ...(injector !== undefined ? { taskSliceInjector: injector } : {}),
    });
    return { chat, engine, publisher };
  }

  test("命中：引擎收到注入文本 + 注入器拿 sessionId；聚合 Entry 恒为用户原文", async () => {
    const seen: { sessionId: string; text: string }[] = [];
    const { chat, engine } = makeInjectedChat((sessionId, text) => {
      seen.push({ sessionId, text });
      return `${text}\n\n[kg 切片]`;
    });
    await chat.sendMessage("第一问");
    expect(seen).toEqual([{ sessionId: chat.sessionId, text: "第一问" }]);
    expect(engine.inputs).toEqual(["第一问\n\n[kg 切片]"]);
    const entries = chat.sessionSnapshot.entries;
    const user = entries.find((e) => "role" in e && e.role === "user") as { text?: string };
    expect(user?.text).toBe("第一问"); // 注入只是引擎瞬时上下文，不落聚合
  });

  test("空命中原文透传 + 未装配注入器原文；steer/closure 不经过注入器（不每轮注入）", async () => {
    // 空命中：注入器原文透传
    const identity = makeInjectedChat((_sid, text) => text);
    await identity.chat.sendMessage("空命中问");
    expect(identity.engine.inputs).toEqual(["空命中问"]);

    // 未装配：原文
    const plain = makeInjectedChat(undefined);
    await plain.chat.sendMessage("无注入器问");
    expect(plain.engine.inputs).toEqual(["无注入器问"]);

    // steer/closure 不经过：注入器调用计数恒 1（仅首轮 idle 用户消息）
    let calls = 0;
    const counting = makeInjectedChat((_sid, text) => {
      calls += 1;
      return text;
    });
    counting.chat.injectClosure("agent-1 closure: done — 完工", "closure"); // idle → fire-and-forget sendMessage(source=closure)
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(0); // closure 注入不过切片注入器
    await counting.chat.sendMessage("用户问");
    expect(calls).toBe(1); // 仅真实用户消息首轮过一次
  });

  test("F3：注入器抛错 → 兑底回退原文，会话不卡 running（轮次正常收口 idle）", async () => {
    const { chat, engine } = makeInjectedChat(() => {
      throw new Error("kg read fault");
    });
    await chat.sendMessage("注入器故障问");
    expect(engine.inputs).toEqual(["注入器故障问"]); // 注入是增强：失败回退原文，引擎照常驱动
    expect(chat.agentState).toBe("idle"); // 修复前：异常逃逸无 settleRunEnd，会话永久卡 running
  });
});

describe("⑤ FakeAgentEngine 时序契约自检（spike §5 等价）", () => {
  test("§5.1 无工具轮规范序", async () => {
    const engine = new FakeAgentEngine({ replies: [{ text: "abc" }] });
    await engine.start("q", () => {});
    expect(engine.events.map((e) => e.type)).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      "message_update",
      "message_end",
      "turn_end",
      "agent_end",
    ]);
  });

  test("§5.3 steer 即时入队 + drain 独占 turn + one-at-a-time 顺序", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "第一答", chunkDelayMs: 6 }],
      steerReplies: [{ text: "对注入一的答" }, { text: "对注入二的答" }],
    });
    const done = engine.start("q", () => {});
    engine.steer("注入一");
    expect(engine.hasQueued()).toBe(true); // §5.3-1 即时可观测（run 中入队）
    engine.steer("注入二");
    await done;

    // 每条 steer 独占一个 turn，按入队顺序（§5.3-4）
    const drainOrder = engine.events
      .filter((e) => e.type === "message_start" && e.role === "user")
      .map((e) => (e as { source: string }).source);
    expect(drainOrder).toEqual(["prompt", "steer-drain", "steer-drain"]);
    expect(engine.queuedCount).toBe(0);
  });

  test("§5.4 abort 非销毁：同实例可继续 start", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "会被打断的回复", chunkDelayMs: 20 }, { text: "第二次回复" }],
    });
    const first = engine.start("q1", () => {});
    await new Promise((r) => setTimeout(r, 30));
    engine.abort();
    await first;
    expect(engine.isStreaming()).toBe(false);
    expect(engine.lastErrorMessage).toBe("The operation was aborted.");

    await engine.start("q2", () => {}); // 同实例继续——非销毁
    expect(engine.events.at(-1)!.type).toBe("agent_end");
  });
});

describe("⑦ 定向 steer 路由（T2.3 契约 v0.3 §3.2，TP-CL3-2 U 半）", () => {
  /**
   * 带定向转投面的装配（sendToInstance spy 记录调用；delivered 模拟
   * SchedulerService.send 前置判定结果——判定本体归调度侧既有 send 链）。
   */
  function makeDirected(engine: FakeAgentEngine, delivered: boolean, detail?: string) {
    const publisher = new RecordingPublisher();
    const repo = new InMemorySessionRepository();
    const sent: { instanceId: string; text: string }[] = [];
    const chat = new ChatService({
      engine,
      events: publisher,
      clock: new FixedClock(),
      sendToInstance: (instanceId: string, text: string) => {
        sent.push({ instanceId, text });
        return {
          delivered,
          detail: detail ?? (delivered ? `已注入 ${instanceId}（turn 边界生效）` : `实例 ${instanceId} 已终态（completed），消息未投递`),
        };
      },
    });
    const projection = new SessionProjection({
      repository: repo,
      getSession: () => chat.sessionView,
      getMainState: () => ({ agentState: chat.agentState, toolCalls: chat.toolCallData }),
    });
    publisher.addTarget(projection);
    return { chat, publisher, repo, sent };
  }

  test("携带 instanceId 且目标运行中 → 转投 send 链 + 主轴落 isSteer Entry（instanceId=目标）+ steer.queued 信封挂 instanceId", async () => {
    const engine = new FakeAgentEngine();
    const { chat, publisher, repo, sent } = makeDirected(engine, true);

    const outcome = await chat.steer("注意边界情况", "agent-1");

    // ① 转投 AgentOrchestrationPort.send 链（同参直证）
    expect(sent).toEqual([{ instanceId: "agent-1", text: "注意边界情况" }]);
    // ② 干预消息落主时间轴 Entry：user + isSteer + instanceId=目标（与 applySteer 同构）
    const entry = chat.sessionSnapshot.entries.find((e) => "role" in e && e.id === outcome.entryId);
    expect(entry).toMatchObject({ role: "user", text: "注意边界情况", isSteer: true, instanceId: "agent-1" });
    // 不入主 SteerQueue（目标是 SubAgent，不经主线 turn 边界 drain）
    expect(chat.sessionSnapshot.pendingSteer).toHaveLength(0);
    // ③ steer.queued 事件信封挂 instanceId=目标（payload 语义不变；快照合并
    // 去重批：定向分支携带 ts = 落盘条目权威时间戳，Date.parse(createdAt)）
    const queued = publisher.domainEvents.find((e) => e.type === "steer.queued");
    expect(queued).toBeDefined();
    expect(queued!.instanceId).toBe("agent-1");
    const queuedPayload = queued!.payload as { entryId: string; text: string; ts?: number };
    expect(queuedPayload.entryId).toBe(outcome.entryId);
    expect(queuedPayload.text).toBe("注意边界情况");
    expect(queuedPayload.ts).toBe(Date.parse((entry as { createdAt: string }).createdAt));
    // 主线引擎零触碰（不驱动主实例 steer）、主生命周期不动
    expect(engine.queuedCount).toBe(0);
    expect(chat.agentState).toBe("idle");
    // write-through 落盘（会话投影消费者持久化 → 恢复重放的事实源）
    expect((await repo.restore(chat.sessionId))?.session.entries.length).toBe(1);
  });

  test("携带 instanceId 且目标非运行中 → SteerTargetNotRunningError；零 Entry 零队列零事件", async () => {
    const engine = new FakeAgentEngine();
    const { chat, publisher, repo, sent } = makeDirected(engine, false, "实例 agent-2 已终态（completed），消息未投递");

    await expect(chat.steer("迟到了", "agent-2")).rejects.toThrow(SteerTargetNotRunningError);

    // 前置判定经 send 链（delivered=false 同步返回），但不落 Entry 不入队不广播
    expect(sent).toEqual([{ instanceId: "agent-2", text: "迟到了" }]);
    expect(chat.sessionSnapshot.entries).toHaveLength(0);
    expect(chat.sessionSnapshot.pendingSteer).toHaveLength(0);
    expect(publisher.domainEvents).toHaveLength(0);
    expect(engine.queuedCount).toBe(0);
    expect((await repo.restore(chat.sessionId))?.session.entries ?? []).toHaveLength(0);
  });

  test("缺省 instanceId → 主实例路径不变（sendToInstance 零调用 + 入主 SteerQueue + 事件显式携带主实例 id）", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "足够长的回复留出注入窗口。", chunkDelayMs: 12 }],
      steerReplies: [{ text: "注入后的答。" }],
    });
    const { chat, publisher, sent } = makeDirected(engine, true);

    const run = chat.sendMessage("开始生成");
    await until(() => publisher.deltas.length >= 2);
    await chat.steer("主实例注入");

    expect(sent).toHaveLength(0); // 缺省不触定向面
    expect(chat.sessionSnapshot.pendingSteer).toHaveLength(1); // 入主 SteerQueue（既有语义）
    const queued = publisher.domainEvents.find((e) => e.type === "steer.queued");
    // T10a 发布侧显式携带：主实例事件信封挂会话主实例 id（agent-<唯一串>，非 "main"）
    expect(queued!.instanceId).toBe(chat.sessionView.mainInstanceId);
    expect(queued!.instanceId).not.toBe("main");
    expect(engine.queuedCount).toBe(1); // 引擎即时入队（既有语义）
    await run;
  });

  test("显式 instanceId=main → 主实例路径（缺省语义等价；idle 时与既有同错）", async () => {
    const engine = new FakeAgentEngine();
    const { chat, sent } = makeDirected(engine, true);
    await expect(chat.steer("没在运行", "main")).rejects.toThrow();
    expect(sent).toHaveLength(0);
    expect(chat.sessionSnapshot.entries).toHaveLength(0);
  });

  test("主线运行中定向 steer：Entry turnId 挂当前 open turn（applySteer 同构语义），主 run 不受影响", async () => {
    const engine = new FakeAgentEngine({ replies: [{ text: "足够长的回复留出窗口。", chunkDelayMs: 12 }] });
    const { chat, publisher, sent } = makeDirected(engine, true);

    const run = chat.sendMessage("主线任务");
    await until(() => publisher.deltas.length >= 1);
    const { entryId } = await chat.steer("给子代理的干预", "agent-7");

    const entry = chat.sessionSnapshot.entries.find((e) => "role" in e && e.id === entryId)!;
    expect(entry).toMatchObject({ role: "user", isSteer: true, instanceId: "agent-7" });
    expect((entry as { turnId: string | null }).turnId).toBe(chat.sessionSnapshot.turns[0]!.id);
    expect(sent).toEqual([{ instanceId: "agent-7", text: "给子代理的干预" }]);

    await run; // 主 run 正常收口（无 drain 轮、无第二 turn）
    expect(chat.sessionSnapshot.turns).toHaveLength(1);
    expect(chat.sessionSnapshot.turns[0]!.status).toBe("completed");
    expect(publisher.domainEvents.some((e) => e.type === "steer.drained")).toBe(false);
  });
});

describe("⑥ closure/steer 注入来源区分（T11a：source 贯通 Entry/事件载荷）", () => {
  const payloadSource = (e: DomainEvent | undefined): string | undefined =>
    (e?.payload as { source?: string } | undefined)?.source;

  test("用户 steer → steer.queued/drained 载荷 source=\"user\" + isSteer Entry 带 source", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "这是一段足够长的回复，给测试留出流式注入窗口。", chunkDelayMs: 12 }],
      steerReplies: [{ text: "（已按注入调整）好的。" }],
    });
    const { chat, publisher } = makeChat(engine);

    const run = chat.sendMessage("写一段介绍");
    await until(() => publisher.deltas.length >= 2);
    await chat.steer("要简短一些");

    const queued = publisher.domainEvents.find((e) => e.type === "steer.queued");
    expect(payloadSource(queued)).toBe("user");
    // 新语义：queued 期间不落时间轴条目（drain 才落盘）
    expect(chat.sessionSnapshot.entries.find((e) => "role" in e && e.isSteer)).toBeUndefined();

    await run;
    const steerEntry = chat.sessionSnapshot.entries.find((e) => "role" in e && e.isSteer);
    expect(steerEntry && "source" in steerEntry ? steerEntry.source : undefined).toBe("user");
    const drained = publisher.domainEvents.find((e) => e.type === "steer.drained");
    expect(payloadSource(drained)).toBe("user");
  });

  test("running 时 closure 注入 → steer.queued/drained source=\"closure\" + isSteer Entry 带 source", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "这是一段足够长的回复，给测试留出流式注入窗口。", chunkDelayMs: 12 }],
      steerReplies: [{ text: "收到收口结论。" }],
    });
    const { chat, publisher } = makeChat(engine);

    const run = chat.sendMessage("主线任务");
    await until(() => publisher.deltas.length >= 2);
    chat.injectClosure("agent-1 closure: done — 调研完成"); // 缺省 source=closure

    const queued = publisher.domainEvents.find((e) => e.type === "steer.queued");
    expect(payloadSource(queued)).toBe("closure");
    expect(chat.sessionSnapshot.entries.find((e) => "role" in e && e.isSteer)).toBeUndefined();

    await run;
    const steerEntry = chat.sessionSnapshot.entries.find((e) => "role" in e && e.isSteer);
    expect(steerEntry && "source" in steerEntry ? steerEntry.source : undefined).toBe("closure");
    const drained = publisher.domainEvents.find((e) => e.type === "steer.drained");
    expect(payloadSource(drained)).toBe("closure");
  });

  test("running 时进展报告注入（source=\"progress\"）→ 事件载荷与 Entry 同源", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ text: "这是一段足够长的回复，给测试留出流式注入窗口。", chunkDelayMs: 12 }],
      steerReplies: [{ text: "收到进展。" }],
    });
    const { chat, publisher } = makeChat(engine);

    const run = chat.sendMessage("主线任务");
    await until(() => publisher.deltas.length >= 2);
    chat.injectClosure("[agent-1 进展报告 #1] 状态=running 静默=0ms Δ工具调用=+0 Δ输出=+0字符 Δ轮次=+0", "progress");

    const queued = publisher.domainEvents.find((e) => e.type === "steer.queued");
    expect(payloadSource(queued)).toBe("progress");
    expect(chat.sessionSnapshot.entries.find((e) => "role" in e && e.isSteer)).toBeUndefined();

    await run;
    const steerEntry = chat.sessionSnapshot.entries.find((e) => "role" in e && e.isSteer);
    expect(steerEntry && "source" in steerEntry ? steerEntry.source : undefined).toBe("progress");
    const drained = publisher.domainEvents.find((e) => e.type === "steer.drained");
    expect(payloadSource(drained)).toBe("progress");
  });

  test("idle 时 closure 注入 → 普通 user Entry 带 source=\"closure\"（快照可见）", async () => {
    const engine = new FakeAgentEngine({ replies: [{ text: "收到收口结论。" }] });
    const { chat } = makeChat(engine);

    chat.injectClosure("agent-1 closure: done — 调研完成");
    await until(() => chat.agentState === "idle" && chat.sessionSnapshot.entries.length >= 2);

    const userEntry = chat.sessionSnapshot.entries.find((e) => "role" in e && e.role === "user");
    expect(userEntry).toMatchObject({ role: "user", isSteer: false, source: "closure" });
  });

  test("T11b：idle 时 closure 注入 → message.completed 载荷带 source（实时帧区分依据）", async () => {
    const engine = new FakeAgentEngine({ replies: [{ text: "收到收口结论。" }] });
    const { chat, publisher } = makeChat(engine);

    chat.injectClosure("agent-1 closure: done — 调研完成");
    await until(() => chat.agentState === "idle" && chat.sessionSnapshot.entries.length >= 2);

    const completed = publisher.domainEvents.find(
      (e) => e.type === "message.completed" && (e.payload as { role?: string }).role === "user",
    );
    expect(payloadSource(completed)).toBe("closure");
  });
});

describe("⑨ 零产出收口判定（E-340：stalled reason——模型停火不再伪装 done）", () => {
  const turnCompleted = (publisher: RecordingPublisher) =>
    publisher.domainEvents.find((e) => e.type === "turn.completed");

  test("正常回复轮 → reason=done（既有语义不变）", async () => {
    const engine = new FakeAgentEngine({ replies: [{ text: "正常回复。" }] });
    const { chat, publisher } = makeChat(engine);
    await chat.sendMessage("问点东西");
    const ev = turnCompleted(publisher);
    expect((ev?.payload as { reason?: string }).reason).toBe("done");
  });

  test("停火轮（纯 thinking + 空 assistant 消息自然收尾）→ reason=stalled + 轮次仍 completed 终态", async () => {
    const engine = new FakeAgentEngine({
      replies: [{ stall: true, thinking: "想下一步调 bash 查一下……<tool_calls:6124c78e>" }],
    });
    const { chat, publisher } = makeChat(engine);
    await chat.sendMessage("继续干活");
    const ev = turnCompleted(publisher);
    expect((ev?.payload as { reason?: string }).reason).toBe("stalled");
    // 轮次终态仍 completed（停滞非中断，时间轴无红条）；区分只在事件 reason
    const lastTurn = chat.sessionView.turnList().at(-1);
    expect(lastTurn?.status).toBe("completed");
  });

  test("工具轮后停火（有中间回复但尾部哑火）→ 整轮 stalled（判定粒度=本轮全部 assistant Entry）", async () => {
    const engine = new FakeAgentEngine({
      replies: [
        {
          toolCalls: [{ toolName: "bash", result: "ok" }],
          stall: true,
          thinking: "先查再停",
        },
      ],
    });
    const { chat, publisher } = makeChat(engine);
    await chat.sendMessage("再干一轮");
    const ev = turnCompleted(publisher);
    expect((ev?.payload as { reason?: string }).reason).toBe("stalled");
  });
});
