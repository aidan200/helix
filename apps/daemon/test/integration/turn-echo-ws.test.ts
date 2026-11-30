import { rmSyncWindowsSafe } from "../helpers/rm-safe";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Database } from "bun:sqlite";
import type { Daemon } from "../../src/infrastructure/container";
import { createTestDaemon } from "../helpers/createTestDaemon";
import { PROTOCOL_VERSION, type FrameVersion } from "@helix/protocol";
import { FakeAgentEngine } from "../mocks/FakeAgentEngine";

/**
 * turn-echo 批 WS 端到端（changelog v0.14 §17.46，TR-159 守则③ 三态 + TR-67 双路）：
 * - 落库：chat.send.clientId → Entry 持久化 JSON 列携带（重启恢复数据源）；
 * - 回显：chat.message.completed(user) 帧 entry.clientId 实时路回带 + 快照路回带；
 * - 缺省键缺席：不带 clientId 的 chat.send → 帧 entry / 快照 entry **无该键**（非 undefined 值）；
 * - 非 shell 来源（管家/closure 注入）条目不携带。
 */

interface Frame {
  v: FrameVersion;
  type: string;
  payload: Record<string, unknown>;
  sessionId?: string;
  channel?: string;
}

type WireEntry = { kind: string; role?: string; clientId?: string; [k: string]: unknown };

class TestClient {
  readonly frames: Frame[] = [];
  private readonly ws: WebSocket;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onmessage = (ev: MessageEvent) => {
      this.frames.push(JSON.parse(String(ev.data)) as Frame);
    };
  }

  async open(timeoutMs = 3000): Promise<void> {
    await until(() => this.ws.readyState === WebSocket.OPEN, timeoutMs, "WS 连接建立");
  }

  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj));
  }

  /** 等待第 n 次出现的帧类型（同类型多帧——按 skip 计数） */
  async expect(type: string, skip = 0, timeoutMs = 3000): Promise<Frame> {
    await until(
      () => this.frames.filter((f) => f.type === type).length > skip,
      timeoutMs,
      `等待帧 ${type}#${skip}（已收：${this.frames.map((f) => f.type).join(",")}）`,
    );
    return this.frames.filter((f) => f.type === type)[skip]!;
  }

  async close(): Promise<void> {
    this.ws.close();
  }
}

async function until(cond: () => boolean, timeoutMs = 2000, what = "条件成立"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`until 超时（${timeoutMs}ms）：${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function tmpHome(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

interface Rig {
  home: string;
  daemon: Daemon;
  engine: FakeAgentEngine;
  token: string;
  url: string;
}

async function makeRig(home: string, replies: { text: string }[] = [{ text: "收到。" }]): Promise<Rig> {
  const engine = new FakeAgentEngine({ replies });
  const daemon = await createTestDaemon({
    home,
    engine,
    skipConfig: true,
    port: 0,
    subagentRunner: { setCallbacks: () => {}, launch: () => {}, send: () => {} },
    cliInput: new PassThrough(),
    cliOutput: new PassThrough(),
  });
  const token = readFileSync(path.join(home, "dev-token"), "utf8");
  return { home, daemon, engine, token, url: `ws://127.0.0.1:${daemon.ws.port}` };
}

function hello(token: string): unknown {
  return { v: PROTOCOL_VERSION, type: "hello", payload: { token, protocolVersion: PROTOCOL_VERSION } };
}

function userEntryOf(frame: Frame): WireEntry {
  return (frame.payload as { entry: WireEntry }).entry;
}

function snapshotEntries(frame: Frame): WireEntry[] {
  return (frame.payload as { snapshot: { entries: WireEntry[] } }).snapshot.entries;
}

/** 落库断言辅助（TR-159 ①落库态 / ⑤写面白名单 / ⑥读面解析）：直读 SQLite
 *  session_state.entries JSON 列（Entry.toData 经 JSON 列往返的持久化真相）与
 *  domain_events.payload（事件行——恢复链重放源）。WAL 模式下文件级字面扫描
 *  不可靠（分页切割 + 未 checkpoint），故走 bun:sqlite readonly。 */
function persistedRows(home: string): { stateEntries: string[]; eventPayloads: string[] } {
  const db = new Database(path.join(home, "helix.db"), { readonly: true });
  try {
    const state = db.query("SELECT entries FROM session_state").all() as { entries: string }[];
    const events = db.query("SELECT payload FROM domain_events").all() as { payload: string }[];
    return { stateEntries: state.map((r) => r.entries), eventPayloads: events.map((r) => r.payload) };
  } finally {
    db.close();
  }
}

describe("turn-echo 批：chat.send.clientId 三态 + 双路同源（WS 端到端）", () => {
  test("草稿首条带 clientId：user 实时帧不可达（时序钉住）+ 建会话快照回带 + 落库 + assistant 不携带", async () => {
    const home = tmpHome("helix-turn-echo-1-");
    const rig = await makeRig(home);
    const client = new TestClient(rig.url);
    try {
      await client.open();
      client.send(hello(rig.token));
      await client.expect("connection.welcome");

      client.send({
        v: PROTOCOL_VERSION,
        type: "chat.send",
        payload: { text: "带客户端标识的首条", draft: true, clientId: "local:1" },
      });

      // ① 实时帧路时序事实（钉住）：草稿链 user message.completed 本连接**不可达**——
      //    startDraftSession 内 fire-and-forget sendMessage 在 .then 建立本连接订阅
      //    **之前**就发布了 user 落盘事件，EventStream.push 按订阅位过滤丢弃。
      //    前端草稿态 echo 的对账路径因此不是实时帧而是 ② 建会话快照整体替换。
      const snapshot = await client.expect("session.snapshot");
      const userLiveFrames = client.frames.filter(
        (f) => f.type === "chat.message.completed" && userEntryOf(f).role === "user",
      );
      expect(userLiveFrames).toHaveLength(0);

      // ② 快照路（EntryDtoMapper）：建会话快照 user 条目回带 clientId（前端草稿态
      //    echo 被整体替换后仍可识别；权威 id 由 daemon 分配 e<N>，与 echo id 不同）
      const snapUser = snapshotEntries(snapshot).find((e) => e.kind === "message" && e.role === "user");
      expect(snapUser?.clientId).toBe("local:1");
      expect(typeof snapUser?.id).toBe("string");
      expect(snapUser?.id).not.toBe("local:1");

      await client.expect("chat.turn.completed");

      // ③ 落库态：Entry.toData 带 clientId 经 JSON 列落盘（重启恢复/重连快照数据源）
      //    + 事件行载荷带值（恢复链重放源——TR-67 实时路前提）
      await until(
        () => persistedRows(home).stateEntries.some((s) => s.includes('"clientId":"local:1"')),
        5000,
        "session_state.entries 落盘 clientId（write-through）",
      );
      expect(persistedRows(home).eventPayloads.some((p) => p.includes('"clientId":"local:1"'))).toBe(true);

      // ④ 非 user 条目不携带（assistant 回复实时帧）
      const assistantCompleted = await client.expect("chat.message.completed");
      const assistantEntry = userEntryOf(assistantCompleted);
      expect(assistantEntry.role).toBe("assistant");
      expect("clientId" in assistantEntry).toBe(false);
    } finally {
      await client.close();
      await rig.daemon.shutdown();
      rmSyncWindowsSafe(home);
    }
  });

  test("既有会话带 clientId：第二條消息实时帧回带 + 重订阅快照回带", async () => {
    const home = tmpHome("helix-turn-echo-2-");
    const rig = await makeRig(home, [{ text: "一" }, { text: "二" }]);
    const client = new TestClient(rig.url);
    try {
      await client.open();
      client.send(hello(rig.token));
      await client.expect("connection.welcome");

      client.send({ v: PROTOCOL_VERSION, type: "chat.send", payload: { text: "首条", draft: true, clientId: "local:1" } });
      const snapshot = await client.expect("session.snapshot");
      const sid = snapshot.sessionId!;
      await client.expect("chat.turn.completed");

      // 既有会话发送（信封 sessionId 路由）——handlers/chat.ts 第二条透传路径
      const before = client.frames.length;
      client.send({
        v: PROTOCOL_VERSION,
        type: "chat.send",
        sessionId: sid,
        payload: { text: "第二条", clientId: "local:2" },
      });
      await until(
        () => client.frames.slice(before).some((f) => f.type === "chat.message.completed" && userEntryOf(f).role === "user"),
        3000,
        "第二条 user completed",
      );
      const second = client.frames
        .slice(before)
        .find((f) => f.type === "chat.message.completed" && userEntryOf(f).role === "user")!;
      expect(userEntryOf(second).clientId).toBe("local:2");
      await client.expect("chat.turn.completed", 1);

      // 重订阅快照（session.subscribe 重推）：两条 user 条目各自 clientId 快照路回带
      const before2 = client.frames.length;
      client.send({ v: PROTOCOL_VERSION, type: "session.subscribe", sessionId: sid, payload: {} });
      await until(() => client.frames.slice(before2).some((f) => f.type === "session.snapshot"), 3000, "重推快照");
      const refetch = client.frames.slice(before2).find((f) => f.type === "session.snapshot")!;
      const users = snapshotEntries(refetch).filter((e) => e.kind === "message" && e.role === "user");
      expect(users.map((e) => e.clientId)).toEqual(["local:1", "local:2"]);
    } finally {
      await client.close();
      await rig.daemon.shutdown();
      rmSyncWindowsSafe(home);
    }
  });

  test("缺省（旧客户端不带 clientId）：帧 entry / 快照 entry 键缺席（非 undefined 值）", async () => {
    const home = tmpHome("helix-turn-echo-3-");
    const rig = await makeRig(home);
    const client = new TestClient(rig.url);
    try {
      await client.open();
      client.send(hello(rig.token));
      await client.expect("connection.welcome");

      client.send({ v: PROTOCOL_VERSION, type: "chat.send", payload: { text: "旧客户端形态", draft: true } });

      // 原始 JSON 文本层断言：键不得出现（toEqual 对 undefined 键宽容，此处须严格）
      const completed = await client.expect("chat.message.completed");
      const raw = JSON.stringify(userEntryOf(completed));
      expect(raw).not.toContain("clientId");
      expect("clientId" in userEntryOf(completed)).toBe(false);

      const snapshot = await client.expect("session.snapshot");
      const snapUser = snapshotEntries(snapshot).find((e) => e.kind === "message" && e.role === "user");
      expect("clientId" in snapUser!).toBe(false);
      expect(JSON.stringify(snapUser)).not.toContain("clientId");

      // 落库 JSON 亦不含该键（事件行 + 状态行）
      await until(() => persistedRows(home).stateEntries.length > 0, 5000, "状态行落盘");
      const rows = persistedRows(home);
      expect(rows.stateEntries.some((s) => s.includes("clientId"))).toBe(false);
      expect(rows.eventPayloads.some((p) => p.includes("clientId"))).toBe(false);
    } finally {
      await client.close();
      await rig.daemon.shutdown();
      rmSyncWindowsSafe(home);
    }
  });
});
