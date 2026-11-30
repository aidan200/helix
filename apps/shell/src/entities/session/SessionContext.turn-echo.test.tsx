// @vitest-environment jsdom
/**
 * turn-echo 批 provider 接线测试：命令构造 ↔ 本地 echo 同源 + 端到端对账。
 *
 * 覆盖 provider 层的接线缝（构造器 / reducer / consumers 各自单测之外）：
 * - submit（turn）：chat.send.clientId === 本地 echo entry.id（同源——对账键
 *   在 send 之前生成、随命令上送并随 ui/send 携带，TR-84 先 send 后 echo 不变）；
 * - 草稿首条 / 既有会话两条路径均携带；
 * - daemon message.completed（user，回带 clientId）到达 → echo 原位换权威条目；
 * - send=false（断线窗口）→ 零 echo、草稿保留（零静默丢消息不变）。
 *
 * HelixWsClient 以 stub 替身注入（同 SessionContext.mode.test.tsx 形态）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { CommandEnvelope, EventEnvelope } from "@helix/protocol";

vi.mock("@/shared/api/helix-ws", () => {
  class StubClient {
    static instances: StubClient[] = [];
    readonly sent: CommandEnvelope[] = [];
    sendResult: boolean = true;
    private readonly frameHandlers = new Set<(e: EventEnvelope) => void>();
    private readonly connHandlers = new Set<(c: unknown) => void>();

    constructor(_opts: unknown) {
      StubClient.instances.push(this);
    }
    onFrame(cb: (e: EventEnvelope) => void): () => void {
      this.frameHandlers.add(cb);
      return () => this.frameHandlers.delete(cb);
    }
    onConn(cb: (c: unknown) => void): () => void {
      this.connHandlers.add(cb);
      return () => this.connHandlers.delete(cb);
    }
    start(): void {}
    stop(): void {}
    retry(): void {}
    send(cmd: CommandEnvelope): boolean {
      if (!this.sendResult) return false;
      this.sent.push(cmd);
      return true;
    }
    emitFrame(e: EventEnvelope): void {
      for (const cb of this.frameHandlers) cb(e);
    }
  }
  return { HelixWsClient: StubClient };
});

import { HelixWsClient } from "@/shared/api/helix-ws";
import { SessionProvider, useSession } from "./SessionContext";

interface Stub {
  sent: CommandEnvelope[];
  sendResult: boolean;
  emitFrame(e: EventEnvelope): void;
}
const instances = () => (HelixWsClient as unknown as { instances: Stub[] }).instances;
const stub = () => instances()[0]!;

function frame(type: string, payload: Record<string, unknown>, sessionId?: string): EventEnvelope {
  return { v: 0, type, payload, ...(sessionId !== undefined ? { sessionId } : {}) } as EventEnvelope;
}

function draftWelcome(): EventEnvelope {
  return frame("connection.welcome", { sessionId: "daemon-mem-draft", model: "m/x", agentState: "idle", draft: true });
}

function sessionWelcome(sessionId: string): EventEnvelope {
  return frame("connection.welcome", { sessionId, model: "m/x", agentState: "idle" });
}

function snapshot(sessionId: string, entries: unknown[]): EventEnvelope {
  return frame(
    "session.snapshot",
    { snapshot: { sessionId, model: "m/x", agentState: "idle", revision: 0, entries, tail: [] } },
    sessionId,
  );
}

let probeCtx: ReturnType<typeof useSession> | null = null;
function Probe() {
  probeCtx = useSession();
  return null;
}

function mount() {
  return render(
    <SessionProvider>
      <Probe />
    </SessionProvider>,
  );
}

beforeEach(() => {
  instances().length = 0;
  probeCtx = null;
});
afterEach(cleanup);

describe("SessionContext · turn-echo 接线（clientId 同源 + 对账 + 失败零 echo）", () => {
  it("草稿首条 submit：chat.send.clientId === 本地 echo entry.id（local:1）；命令先出、echo 后入", () => {
    mount();
    act(() => stub().emitFrame(draftWelcome()));
    act(() => probeCtx!.setDraft("你好"));
    let ok = false;
    act(() => {
      ok = probeCtx!.submit("你好");
    });
    expect(ok).toBe(true);
    const cmd = stub().sent.find((c) => c.type === "chat.send")!;
    expect(cmd.payload.draft).toBe(true);
    expect(cmd.payload.clientId).toBe("local:1");
    expect("sessionId" in cmd).toBe(false); // 草稿首条无信封 sessionId
    // dispatch 已提交：经新渲染的 probe 读（probeCtx 引用随 value 变化更新）
    const state = probeCtx!.state;
    const echo = state.entries[0]!;
    expect(echo.kind).toBe("message");
    expect(echo.id).toBe("local:1");
    if (echo.kind === "message") expect(echo.clientId).toBe("local:1");
    expect(state.pendingSend?.clientId).toBe("local:1");
  });

  it("既有会话 submit：信封 sessionId + clientId 同源（local:<nextLocalSeq>）", () => {
    mount();
    act(() => stub().emitFrame(sessionWelcome("s1")));
    act(() => stub().emitFrame(snapshot("s1", [])));
    act(() => probeCtx!.submit("既有会话消息"));
    const cmd = stub().sent.find((c) => c.type === "chat.send")!;
    expect(cmd.sessionId).toBe("s1");
    expect(cmd.payload.clientId).toBe("local:1");
    expect(probeCtx!.state.entries[0]!.id).toBe("local:1");
  });

  it("草稿首条端到端：建会话快照（user 条目回带 clientId）整体替换 → echo 换权威条目、pendingSend 清位", () => {
    mount();
    act(() => stub().emitFrame(draftWelcome()));
    act(() => probeCtx!.submit("你好"));
    expect(probeCtx!.state.entries.map((e) => e.id)).toEqual(["local:1"]);
    act(() =>
      stub().emitFrame(
        snapshot("s-new", [
          { kind: "message", id: "e1", role: "user", content: "你好", ts: 9, clientId: "local:1" },
        ]),
      ),
    );
    const ids = probeCtx!.state.entries.map((e) => e.id);
    expect(ids).toEqual(["e1"]); // echo 被权威替换（无 local 残留、无双份）
    expect(probeCtx!.state.pendingSend).toBeNull();
  });

  it("既有会话端到端：message.completed(user, clientId) 到达 → echo 原位换权威条目", () => {
    mount();
    act(() => stub().emitFrame(sessionWelcome("s1")));
    act(() => stub().emitFrame(snapshot("s1", [])));
    act(() => probeCtx!.submit("第二条"));
    expect(probeCtx!.state.entries.map((e) => e.id)).toEqual(["local:1"]);
    act(() =>
      stub().emitFrame(
        frame("chat.message.completed", { entry: { kind: "message", id: "e5", role: "user", content: "第二条", ts: 9, clientId: "local:1" } }, "s1"),
      ),
    );
    expect(probeCtx!.state.entries.map((e) => e.id)).toEqual(["e5"]);
    expect(probeCtx!.state.pendingSend).toBeNull();
  });

  it("send=false（断线窗口）→ 零 echo、草稿保留、pendingSend 不置位（零静默丢消息不变）", () => {
    mount();
    act(() => stub().emitFrame(draftWelcome()));
    act(() => probeCtx!.setDraft("不会丢"));
    stub().sendResult = false;
    act(() => probeCtx!.submit("不会丢"));
    expect(probeCtx!.state.entries).toHaveLength(0);
    expect(probeCtx!.state.draft).toBe("不会丢");
    expect(probeCtx!.state.pendingSend).toBeNull();
    expect(stub().sent.filter((c) => c.type === "chat.send")).toHaveLength(0);
  });

  it("生成中 submit → steer 路径：chat.steer 不携带 clientId、不进 entries（steer 语义不变）", () => {
    mount();
    act(() => stub().emitFrame(sessionWelcome("s1")));
    act(() => stub().emitFrame(snapshot("s1", [])));
    act(() => stub().emitFrame(frame("agent.state.changed", { state: "running" }, "s1")));
    act(() => probeCtx!.submit("补充"));
    const steer = stub().sent.find((c) => c.type === "chat.steer")!;
    expect("clientId" in steer.payload).toBe(false);
    expect(probeCtx!.state.entries).toHaveLength(0);
    expect(probeCtx!.state.steerQueue).toHaveLength(1);
  });
});
