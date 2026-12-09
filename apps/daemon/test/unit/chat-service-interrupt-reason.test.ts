import { describe, expect, test } from "bun:test";
import { ChatService } from "../../src/application/services/ChatService";
import type { EventPublisherPort, StreamDelta } from "../../src/application/ports/outbound/EventPublisherPort";
import type { DomainEvent } from "../../src/domain/events/DomainEvent";
import type { AgentEngineEvent, AgentEngineListener, AgentEnginePort } from "../../src/application/ports/outbound/AgentEnginePort";

/**
 * turn.interrupted 的 reason 分流（系统通知「用户主动收口不通知」批）：
 * 手动点停止 vs 引擎异常中断，在领域事件面必须可辨——协议层映射为
 * aborted_by_user / aborted，通知桥据前者短路、后者照发。
 *
 * 判据：收口那一刻 lifecycle 是否为 aborting（abort() 先切状态再调引擎，
 * settleRunEnd 时必为 aborting；engine.start 抛错路径 lifecycle 仍是 running）。
 *
 * 用例锚定：
 * 1. 协作 abort：用户点停止 → interrupted.reason = aborted_by_user；
 * 2. 宽限强制收口（工具挂死不响应 abort）：仍是用户主动触发 → aborted_by_user；
 * 3. engine.start 抛错（非用户触发）→ aborted（通知照发——这是真异常）；
 * 4. steer drain 收口不受影响 → turn.completed.reason = steerDrained。
 */

class RecordingPublisher implements EventPublisherPort {
  readonly domainEvents: DomainEvent[] = [];
  publish(event: DomainEvent): void {
    this.domainEvents.push(event);
  }
  publishDelta(_delta: StreamDelta): void {}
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

/** 协作引擎：abort() 即回 agent_end。 */
class CooperativeEngine implements AgentEnginePort {
  listener: AgentEngineListener | null = null;
  private resolveStart: (() => void) | null = null;
  async start(_input: string, listener: AgentEngineListener): Promise<void> {
    this.listener = listener;
    await new Promise<void>((resolve) => {
      this.resolveStart = resolve;
    });
  }
  steer(): void {}
  abort(): void {
    this.listener?.({ type: "agent_end", messageCount: 1 });
    this.resolveStart?.();
  }
  isStreaming(): boolean {
    return true;
  }
}

/** 挂死引擎：start 永不结束，abort 无感（宽限强制收口形态）。 */
class HangingEngine implements AgentEnginePort {
  listener: AgentEngineListener | null = null;
  async start(_input: string, listener: AgentEngineListener): Promise<void> {
    this.listener = listener;
    await new Promise<never>(() => {});
  }
  steer(): void {}
  abort(): void {}
  isStreaming(): boolean {
    return true;
  }
}

/** 抛错引擎：start 直接 reject（非用户触发的异常中断）。 */
class ThrowingEngine implements AgentEnginePort {
  async start(): Promise<void> {
    throw new Error("provider 连接被拒");
  }
  steer(): void {}
  abort(): void {}
  isStreaming(): boolean {
    return false;
  }
}

/** 真实 pi 事件序引擎（pi-agent-core agent-loop：turn_end 后才取 steering 消息）：
 *   旧轮 message_end(assistant) → turn_end → turn_start → message_start(user,
 *   steer-drain) → message_end(user) → 新轮 assistant → agent_end。 */
class TurnBoundaryDrainEngine implements AgentEnginePort {
  private listener: AgentEngineListener | null = null;
  private readonly queued: string[] = [];

  async start(_input: string, listener: AgentEngineListener): Promise<void> {
    this.listener = listener;
    this.emit({ type: "agent_start" });
    this.emit({ type: "turn_start" });
    this.emit({ type: "message_start", role: "assistant", source: "prompt" });
    this.emit({ type: "message_update", delta: "正在生成回复……" });
    await sleep(10); // 注入窗口：steer 在此间入队
    this.emit({ type: "message_end", role: "assistant", text: "正在生成回复……", stopReason: "stop" });
    this.emit({ type: "turn_end", toolResultCount: 0 });
    if (this.queued.length > 0) {
      this.emit({ type: "turn_start" });
      for (let i = 0; i < this.queued.length; i++) {
        this.emit({ type: "message_start", role: "user", source: "steer-drain" });
        this.emit({ type: "message_end", role: "user", text: this.queued[i] ?? "" });
      }
      this.emit({ type: "message_start", role: "assistant", source: "prompt" });
      this.emit({ type: "message_end", role: "assistant", text: "新轮回复", stopReason: "stop" });
      this.emit({ type: "turn_end", toolResultCount: 0 });
    }
    this.emit({ type: "agent_end", messageCount: 3 });
    this.listener = null;
  }

  steer(text: string): void {
    this.queued.push(text);
  }
  abort(): void {}
  isStreaming(): boolean {
    return this.listener !== null;
  }

  private emit(e: AgentEngineEvent): void {
    this.listener?.(e);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeService(engine: AgentEnginePort, publisher: RecordingPublisher, graceMs = 20): ChatService {
  return new ChatService({
    engine,
    events: publisher,
    clock: new FixedClock(),
    abortGraceMs: graceMs,
  } as never);
}

function interruptedReasons(publisher: RecordingPublisher): string[] {
  return publisher.domainEvents
    .filter((e) => e.type === "turn.interrupted")
    .map((e) => (e.payload as { reason: string }).reason);
}

function turnCompletedReasons(publisher: RecordingPublisher): string[] {
  return publisher.domainEvents
    .filter((e) => e.type === "turn.completed")
    .map((e) => (e.payload as { reason: string }).reason);
}

describe("ChatService turn.interrupted reason 分流（用户主动 vs 异常）", () => {
  test("用户点停止（协作 abort）→ interrupted.reason = aborted_by_user", async () => {
    const engine = new CooperativeEngine();
    const publisher = new RecordingPublisher();
    const chat = makeService(engine, publisher);
    const sending = chat.sendMessage("正常流程");
    await sleep(5);
    chat.abort();
    await sending;
    expect(interruptedReasons(publisher)).toEqual(["aborted_by_user"]);
  });

  test("用户点停止后工具挂死、宽限强制收口 → 仍是 aborted_by_user（用户主动触发的后续）", async () => {
    const engine = new HangingEngine();
    const publisher = new RecordingPublisher();
    const chat = makeService(engine, publisher, 20);
    void chat.sendMessage("跑个长命令");
    await sleep(5);
    chat.abort();
    await sleep(50);
    expect(interruptedReasons(publisher)).toEqual(["aborted_by_user"]);
  });

  test("engine.start 抛错（非用户触发）→ interrupted.reason = aborted（通知照发）", async () => {
    const engine = new ThrowingEngine();
    const publisher = new RecordingPublisher();
    const chat = makeService(engine, publisher);
    await chat.sendMessage("触发异常");
    expect(interruptedReasons(publisher)).toEqual(["aborted"]);
  });

  test("熔断闸（系统触发）→ interrupted.reason = aborted（不得伪装成用户主动——熔断是用户最该被叫回来看的事件）", async () => {
    const engine = new HangingEngine();
    const publisher = new RecordingPublisher();
    const chat = makeService(engine, publisher, 20);
    void chat.sendMessage("继续调 UI");
    await sleep(5);
    // 连续 20 条截断失败触发熔断闸（circuitBreak → abortRun("system")）
    const truncated =
      'Tool call "bash" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.';
    for (let i = 0; i < 20; i++) {
      engine.listener?.({ type: "tool_execution_end", toolCallId: `tc-${i}`, toolName: "bash", isError: true, result: truncated });
    }
    await sleep(50); // 宽限强制收口
    expect(interruptedReasons(publisher)).toEqual(["aborted"]);
    expect(publisher.domainEvents.some((e) => e.type === "engine.error" && String((e.payload as { message?: string }).message).includes("熔断"))).toBe(true);
  });

  test("steer drain 收口不受影响 → turn.completed.reason = steerDrained（不被误分流为 aborted_*）", async () => {
    const engine = new TurnBoundaryDrainEngine();
    const publisher = new RecordingPublisher();
    const chat = makeService(engine, publisher);
    const sending = chat.sendMessage("开始");
    await sleep(3);
    void chat.sendMessage("补充一句"); // running 期 → steer 入队
    await sending;
    expect(turnCompletedReasons(publisher)).toEqual(["steerDrained", "done"]);
    expect(interruptedReasons(publisher)).toEqual([]);
    // 真实序下 drain 不得触发 engine.error（回复落盘正常）
    expect(publisher.domainEvents.filter((e) => e.type === "engine.error")).toHaveLength(0);
  });
});
