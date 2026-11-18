import { rmSyncWindowsSafe } from "../../helpers/rm-safe";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { WriteQueue } from "../../../src/adapters/driven/sqlite-session/WriteQueue";
import { SqliteSessionRepository } from "../../../src/adapters/driven/sqlite-session/SqliteSessionRepository";
import type { DomainEvent } from "../../../src/domain/events/DomainEvent";
import type { PersistedDomainState } from "../../../src/application/ports/outbound/SessionRepositoryPort";
import { Session } from "../../../src/domain/session/Session";
import { LEGACY_MAIN_INSTANCE_ID } from "../../../src/domain/agent/AgentInstance";
import { ToolCallRecord } from "../../../src/domain/tools/ToolCallRecord";

/**
 * TP-CL8-2（U+I 半）：WriteQueue 单写队列行为——
 * ① 并发 N 事件入队 → 落盘顺序与入队序一致（FIFO 串行化）；
 * ② drain/flush 完成后队列清空、close 释放连接；
 * ③ WAL 模式（`PRAGMA journal_mode` = wal）+ db 文件在给定路径。
 * 全程 tmp 目录（不碰真实 ~/.helix）。
 */
/** tmp 目录登记回收（TR-152）：逐测试 finally rmSync 是快速路径；
 * 本 afterAll 是兑底——超时杀测试（promise 放弃，finally 不可达）等漏删路径
 * 下兜住 CI TMPDIR 卫生审计（E 层 globalSetup 全前缀扫描 helix-*）。 */
const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSyncWindowsSafe(d);
});

function tmpDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "helix-wq-"));
  tmpDirs.push(dir);
  return path.join(dir, "helix.db");
}

function ev(n: number, sessionId = "s1"): DomainEvent {
  return {
    type: "message.completed",
    sessionId,
    turnId: "t1",
    payload: { n },
    occurredAt: new Date(1_700_000_000_000 + n).toISOString(),
  };
}

function stateOf(sessionId: string): PersistedDomainState {
  const session = Session.create(sessionId, "2024-01-01T00:00:00.000Z");
  session.appendUserEntry(`用户消息-${sessionId}`, "2024-01-01T00:00:01.000Z");
  return { session: session.toSnapshot(), agentState: "running", toolCalls: [] };
}

describe("M15：deleteSession 落定后 sessionTails 仓位条目清理（杜绝无界增长）", () => {
  test("deleteSession 后该会话 tail 条目删除；后续写重建仓位且行为不变", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const tails = (queue as unknown as { sessionTails: Map<string, Promise<unknown>> }).sessionTails;
      await queue.appendEvent(ev(1, "s-del"));
      expect(tails.has("s-del")).toBe(true);
      await queue.deleteSession("s-del");
      // 落定后仓位条目清理（微任务冲洗确保清理链跑完）
      await queue.flush();
      expect(tails.has("s-del")).toBe(false);
      // 删除后新写重建仓位，行为不变（写-读往返正常）
      await queue.appendEvent(ev(2, "s-del"));
      expect(tails.has("s-del")).toBe(true);
      const db = new Database(dbPath, { readonly: true });
      const rows = db.prepare("SELECT payload FROM domain_events WHERE session_id = 's-del'").all();
      db.close();
      expect(rows.length).toBe(1); // 仅删除后写入的 ev(2)
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("deleteSession 后新入队的同会话写不被误清（尾部位移守卫）", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const tails = (queue as unknown as { sessionTails: Map<string, Promise<unknown>> }).sessionTails;
      const del = queue.deleteSession("s-race");
      const write = queue.appendEvent(ev(3, "s-race")); // 删除后同会话新写（尾部位移）
      await Promise.all([del, write]);
      await queue.flush();
      // 清理只删「尾部仍为本 delete job」的条目——新写入队后 tail 已位移，不误清
      expect(tails.has("s-race")).toBe(true);
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

// 评审 F2 #13：pendingSyncNotified 经 default 落全局链，与 pendingSync（会话仓 FIFO）
// 无跨链顺序保证——同会话 notified=1 可先落、upsert 复位 0 后落，提示态错位。
describe("F2 #13：pending_sync 提示位置位与复位写同链保序", () => {
  test("chainKeyOf：单会话 pendingSyncNotified 入该会话仓（不再走全局链）", () => {
    const queue = new WriteQueue(tmpDbPath());
    const chainKeyOf = (queue as unknown as { chainKeyOf: (job: unknown) => string | undefined }).chainKeyOf.bind(queue);
    expect(chainKeyOf({ kind: "pendingSync", sessionId: "s1", jobId: null, changedAt: "t" })).toBe("s1");
    expect(chainKeyOf({ kind: "pendingSyncNotified", sessionIds: ["s1"] })).toBe("s1");
  });

  test("多会话批量置位拆分为逐会话 job——各自入本会话仓且全部落盘", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      await queue.savePendingSync("s-a", "job-1", "t1");
      await queue.savePendingSync("s-b", "job-2", "t1");
      await queue.markPendingSyncNotified(["s-a", "s-b"]);
      await queue.flush();
      const db = new Database(dbPath, { readonly: true });
      const rows = db.prepare("SELECT session_id, notified FROM pending_sync ORDER BY session_id").all() as {
        session_id: string;
        notified: number;
      }[];
      db.close();
      expect(rows).toEqual([
        { session_id: "s-a", notified: 1 },
        { session_id: "s-b", notified: 1 },
      ]);
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("同会话交错：复位写（notified=0）之后置位 → 终态 1；置位之后复位 → 终态 0", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      await queue.savePendingSync("s-x", "job-1", "t1");
      await queue.markPendingSyncNotified(["s-x"]);
      await queue.flush();
      let db = new Database(dbPath, { readonly: true });
      expect((db.prepare("SELECT notified FROM pending_sync WHERE session_id = 's-x'").get() as { notified: number }).notified).toBe(1);
      db.close();
      // 新变更 → 复位；再次置位 → 终态 1（同链保序，跨链会随机丢一次上报）
      await queue.savePendingSync("s-x", "job-2", "t2");
      await queue.markPendingSyncNotified(["s-x"]);
      await queue.flush();
      db = new Database(dbPath, { readonly: true });
      expect((db.prepare("SELECT notified FROM pending_sync WHERE session_id = 's-x'").get() as { notified: number }).notified).toBe(1);
      db.close();
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("M2：drainAll 稳定判据——drain 期间新入队 job 一并等待", () => {
  test("drain 窗口内向既有仓入队新 job（同 key 覆盖、sessionTails.size 不变）→ flush 返回时其 persist promise 已 settle", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const b1 = queue.appendEvent(ev(1, "s-b"));
      await b1; // 仓位 tail 已落定——旧判据（tail 引用 + size）盲区的构造前提
      let b3Settled = false;
      // drain 窗口内两级链式入队：b2/b3 均落既有仓 s-b（同 key 覆盖、size 恒 1、
      // globalTail 不动）——旧判据下 drain 提前判稳定返回，b3 落盘承诺未被等待
      const b3 = b1
        .then(() => queue.appendEvent(ev(2, "s-b")))
        .then(() => queue.appendEvent(ev(3, "s-b")));
      void b3.then(() => {
        b3Settled = true;
      });
      await queue.flush();
      // 契约「drain 期间新入队的 job 一并等待」：flush 返回时 b3 必须已 settle
      expect(b3Settled).toBe(true);
      const db = new Database(dbPath, { readonly: true });
      const count = (db.prepare("SELECT COUNT(*) AS c FROM domain_events").get() as { c: number }).c;
      db.close();
      expect(count).toBe(3); // ev(1)/ev(2)/ev(3) 全部落盘
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("TP-CL8-2：WriteQueue FIFO 保序 + drain", () => {
  test("① 并发 N 事件入队 → 落盘顺序与入队序一致", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const N = 60;
      // 并发入队（不 await 逐个，全部在飞）：事件与状态保存混排
      const jobs: Promise<void>[] = [];
      for (let i = 0; i < N; i++) {
        jobs.push(queue.appendEvent(ev(i)));
        if (i % 10 === 0) jobs.push(queue.saveState(stateOf("s1")));
      }
      await queue.flush();
      await Promise.all(jobs);

      const db = new Database(dbPath, { readonly: true });
      const rows = db
        .prepare("SELECT payload FROM domain_events ORDER BY id")
        .all() as { payload: string }[];
      db.close();
      expect(rows.length).toBe(N);
      expect(rows.map((r) => JSON.parse(r.payload!).n)).toEqual(Array.from({ length: N }, (_, i) => i));
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("② write-through：appendEvent resolve 后立即可查（非批量延迟）", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      await queue.appendEvent(ev(0));
      const db = new Database(dbPath, { readonly: true });
      const count = (db.prepare("SELECT COUNT(*) AS c FROM domain_events").get() as { c: number }).c;
      db.close();
      expect(count).toBe(1);
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("③ close 前 drain：未 await 的入队任务全部落盘", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      for (let i = 0; i < 20; i++) void queue.appendEvent(ev(i)); // 不 await
      await queue.close(); // 优雅退出 drain
      const db = new Database(dbPath, { readonly: true });
      const count = (db.prepare("SELECT COUNT(*) AS c FROM domain_events").get() as { c: number }).c;
      db.close();
      expect(count).toBe(20);
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("④ 单 job 失败不阻断后续（onError 上报、链继续）", async () => {
    const dbPath = tmpDbPath();
    try {
      const errors: string[] = [];
      const queue = new WriteQueue(dbPath, { onError: (err) => errors.push((err as Error).message) });
      await queue.appendEvent(ev(0));
      // 关闭后到达的 job 视为退出竞态：onError 上报、不抛未处理 rejection、链不断
      await queue.close();
      await queue.appendEvent(ev(1));
      await queue.saveState(stateOf("s1"));
      expect(errors.length).toBe(2);
      expect(errors[0]).toContain("已关闭");

      const db = new Database(dbPath, { readonly: true });
      const count = (db.prepare("SELECT COUNT(*) AS c FROM domain_events").get() as { c: number }).c;
      db.close();
      expect(count).toBe(1); // 关闭前的那条已落盘，关闭后两条被丢弃
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("TP-CL8-2：WAL 模式与 db 路径", () => {
  test("journal_mode=wal + db 文件在给定路径 + -wal 副文件出现", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      await queue.appendEvent(ev(0));
      expect(existsSync(dbPath)).toBe(true); // db 路径 = 传入路径（<home>/helix.db）
      expect(existsSync(`${dbPath}-wal`)).toBe(true); // WAL 模式的伴生文件

      const probe = new Database(dbPath, { readonly: true });
      const mode = probe.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      probe.close();
      expect(mode.journal_mode).toBe("wal");
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("重复打开同一路径幂等（CREATE IF NOT EXISTS）", async () => {
    const dbPath = tmpDbPath();
    try {
      const q1 = new WriteQueue(dbPath);
      await q1.appendEvent(ev(0));
      await q1.close();
      const q2 = new WriteQueue(dbPath); // 重启后再次打开
      await q2.appendEvent(ev(1));
      await q2.close();
      const db = new Database(dbPath, { readonly: true });
      const count = (db.prepare("SELECT COUNT(*) AS c FROM domain_events").get() as { c: number }).c;
      db.close();
      expect(count).toBe(2);
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("M2：多语句写 job 事务包裹（崩溃窗口不留部分投影）", () => {
  test("state job 中途故障（insertSteer 注入抛错）→ 全回滚：既有 tool_calls 行不被清掉、session 投影不留半态", async () => {
    const dbPath = tmpDbPath();
    try {
      const errors: string[] = [];
      const queue = new WriteQueue(dbPath, { onError: (err) => errors.push((err as Error).message) });
      // 先落一份完整投影；工具行经增量通道（P1：state job 不再重插 tool_calls）
      const session = Session.create("s-tx", "2024-01-01T00:00:00.000Z");
      session.appendUserEntry("问", "2024-01-01T00:00:01.000Z");
      session.beginTurn("e1", "2024-01-01T00:00:01.200Z");
      session.applySteer("补一句", "2024-01-01T00:00:01.500Z", "closure"); // 队列非空：insertSteer 注入点可触达
      const tool = ToolCallRecord.create("tc-1", "bash", { command: "echo hi" }, LEGACY_MAIN_INSTANCE_ID, "main");
      tool.markRunning("2024-01-01T00:00:02.000Z");
      tool.complete("hi", "2024-01-01T00:00:03.000Z");
      await queue.saveState({ session: session.toSnapshot(), agentState: "running", toolCalls: [tool.toData()] });
      await queue.upsertToolCall("s-tx", tool.toData() as never);

      // 注入 fault：第二个 state job 的 insertSteer 抛错（session_state/lifecycle
      // 已写之后）——无事务时前段写已 auto-commit，留半投影
      const internals = queue as unknown as { insertSteer: { run: (...args: unknown[]) => unknown } };
      internals.insertSteer = {
        run: () => {
          throw new Error("注入故障：steer 写入失败");
        },
      };
      await queue.saveState({ session: session.toSnapshot(), agentState: "running", toolCalls: [tool.toData()] });
      await queue.flush();
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain("注入故障");

      const db = new Database(dbPath, { readonly: true });
      const toolCount = (db.prepare("SELECT COUNT(*) AS c FROM tool_calls WHERE session_id = 's-tx'").get() as { c: number }).c;
      const sessionRow = db.prepare("SELECT session_id FROM session_state WHERE session_id = 's-tx'").get();
      db.close();
      // 事务回滚：state job 前段写随事务撤销；既有 tool_call 行原样保留（增量化
      // 后 state job 根本不碰 tool_calls——更强保证），不留半投影
      expect(toolCount).toBe(1);
      expect(sessionRow).not.toBeNull();
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("WriteQueue 状态保存（saveState 投影行）", () => {
  test("saveState 后投影表四类行可查（read side 由 repository 覆盖，这里验写入面）", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const session = Session.create("s-proj", "2024-01-01T00:00:00.000Z");
      session.appendUserEntry("问", "2024-01-01T00:00:01.000Z");
      const tool = ToolCallRecord.create("tc-1", "bash", { command: "echo hi" }, LEGACY_MAIN_INSTANCE_ID, "main");
      tool.markRunning("2024-01-01T00:00:02.000Z");
      tool.complete("hi", "2024-01-01T00:00:03.000Z");
      await queue.saveState({ session: session.toSnapshot(), agentState: "steering", toolCalls: [] });
      // P1 增量化：工具行经增量通道（镜像生产链路投影层 recordToolCall）
      await queue.upsertToolCall("s-proj", tool.toData() as never);
      await queue.flush();

      const db = new Database(dbPath, { readonly: true });
      const sessionRow = db.prepare("SELECT session_id FROM session_state").get() as { session_id: string };
      const lifecycle = db.prepare("SELECT state FROM agent_lifecycle").get() as { state: string };
      const toolCount = (db.prepare("SELECT COUNT(*) AS c FROM tool_calls").get() as { c: number }).c;
      db.close();
      expect(sessionRow.session_id).toBe("s-proj");
      expect(lifecycle.state).toBe("steering");
      expect(toolCount).toBe(1);
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("T10a：session_state.main_instance_id 列（方案 A 主实例 id 持久化）", () => {
  test("新会话主实例 id 随状态行落盘往返；旧行 NULL = legacy \"main\" 兼容", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const state = stateOf("s-mid");
      await queue.saveState(state);
      await queue.flush();

      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare("SELECT main_instance_id FROM session_state WHERE session_id = ?").get("s-mid") as {
        main_instance_id: string | null;
      };
      db.close();
      // 新会话：列值 = 会话主实例 id（agent-<唯一串>，非 "main"）
      expect(row.main_instance_id).toBe(state.session.mainInstanceId!);
      expect(row.main_instance_id).toMatch(/^agent-/);
      expect(row.main_instance_id).not.toBe("main");

      // 守护式演进幂等：重开同库不报错（列已存在 no-op）
      const reopened = new WriteQueue(dbPath);
      await reopened.close();
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("旧库（无 main_instance_id 列）打开后守护补列，存量行 NULL = legacy \"main\"", async () => {
    const dbPath = tmpDbPath();
    try {
      // 先造列前时代旧库形状（session_state 无 main_instance_id 列）
      const raw = new Database(dbPath);
      raw.exec(
        "CREATE TABLE session_state (session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, entries TEXT NOT NULL, turns TEXT NOT NULL, updated_at TEXT NOT NULL)",
      );
      raw.exec(
        "INSERT INTO session_state (session_id, created_at, entries, turns, updated_at) VALUES ('s-old', '2024-01-01T00:00:00.000Z', '[]', '[]', '2024-01-01T00:00:00.000Z')",
      );
      raw.close();

      const queue = new WriteQueue(dbPath); // 守护式演进：补列
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare("SELECT main_instance_id FROM session_state WHERE session_id = ?").get("s-old") as {
        main_instance_id: string | null;
      };
      db.close();
      expect(row.main_instance_id).toBeNull(); // 存量行 NULL（读取侧兜底 legacy "main"）
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

// ── P1 T3：session_state.mode 列（会话模式持久化，T10a 同构） ──

describe("P1 T3：session_state.mode 列（建会话定格 mode 随状态行落盘）", () => {
  test("快照携带 mode → 落列；快照不携带（列前/缺省）→ NULL；新库建表即含列", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      // mode 定格形状（建会话链 createFresh 经 resolveModeId 归一后落库）
      const withMode = Session.create("s-mode", "2024-01-01T00:00:00.000Z", "default");
      withMode.appendUserEntry("模式会话首条", "2024-01-01T00:00:01.000Z");
      await queue.saveState({ session: withMode.toSnapshot(), agentState: "running", toolCalls: [] });
      // 列前时代快照形状（旧聚合无 mode 键——Session.create 未传第三参）
      const noMode = stateOf("s-nomode");
      expect(noMode.session.mode).toBeUndefined();
      await queue.saveState(noMode);
      await queue.flush();

      const db = new Database(dbPath, { readonly: true });
      const rowMode = db.prepare("SELECT mode FROM session_state WHERE session_id = ?").get("s-mode") as {
        mode: string | null;
      };
      const rowNoMode = db.prepare("SELECT mode FROM session_state WHERE session_id = ?").get("s-nomode") as {
        mode: string | null;
      };
      db.close();
      expect(rowMode.mode).toBe("default"); // 携带 → 随首行 INSERT 落列
      expect(rowNoMode.mode).toBeNull(); // 不携带 → NULL（读取侧 default 兑底）
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("旧库（无 mode 列）打开后守护补列，存量行 NULL = default 语义（读取侧归一）", async () => {
    const dbPath = tmpDbPath();
    try {
      // 先造列前时代旧库形状（session_state 无 mode 列）
      const raw = new Database(dbPath);
      raw.exec(
        "CREATE TABLE session_state (session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, entries TEXT NOT NULL, turns TEXT NOT NULL, updated_at TEXT NOT NULL, main_instance_id TEXT)",
      );
      raw.exec(
        "INSERT INTO session_state (session_id, created_at, entries, turns, updated_at) VALUES ('s-old', '2024-01-01T00:00:00.000Z', '[]', '[]', '2024-01-01T00:00:00.000Z')",
      );
      raw.close();

      const queue = new WriteQueue(dbPath); // 守护式演进：补列
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare("SELECT mode FROM session_state WHERE session_id = ?").get("s-old") as {
        mode: string | null;
      };
      db.close();
      expect(row.mode).toBeNull(); // 存量行 NULL（恢复链 RestoreService 归一 default）
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("updated_at 语义修复回填（历史脏行 → 真实活动时间）", () => {
  test("打开旧库：脏行 updated_at 回填为末条 entry createdAt；空 entries 兜底 created_at；幂等重开零变化", async () => {
    const dbPath = tmpDbPath();
    try {
      // 造「sealAll 落盘墙钟」污染的脏库：updated_at 远晚于真实活动时间
      const raw = new Database(dbPath);
      raw.exec(
        "CREATE TABLE session_state (session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, entries TEXT NOT NULL, turns TEXT NOT NULL, updated_at TEXT NOT NULL)",
      );
      const entries = JSON.stringify([
        { id: "e1", role: "user", text: "问", createdAt: "2024-01-01T00:00:01.000Z" },
        { id: "e2", role: "assistant", text: "答", createdAt: "2024-01-01T00:00:09.000Z" },
      ]);
      raw.exec(
        `INSERT INTO session_state VALUES ('s-dirty', '2024-01-01T00:00:00.000Z', '${entries}', '[]', '2026-09-01T04:10:05.000Z')`,
      );
      raw.exec(
        "INSERT INTO session_state VALUES ('s-empty', '2024-01-02T00:00:00.000Z', '[]', '[]', '2026-09-01T04:10:05.000Z')",
      );
      raw.close();

      const queue = new WriteQueue(dbPath); // 守护迁移：回填
      const db = new Database(dbPath, { readonly: true });
      const dirty = db.prepare("SELECT updated_at FROM session_state WHERE session_id = 's-dirty'").get() as { updated_at: string };
      const empty = db.prepare("SELECT updated_at FROM session_state WHERE session_id = 's-empty'").get() as { updated_at: string };
      db.close();
      expect(dirty.updated_at).toBe("2024-01-01T00:00:09.000Z"); // 末条 entry createdAt
      expect(empty.updated_at).toBe("2024-01-02T00:00:00.000Z"); // 空 entries 兜底 created_at

      // 幂等：重开同库零变化（WHERE IS NOT 不再命中）
      const reopened = new WriteQueue(dbPath);
      const db2 = new Database(dbPath, { readonly: true });
      const again = db2.prepare("SELECT updated_at FROM session_state WHERE session_id = 's-dirty'").get() as { updated_at: string };
      db2.close();
      expect(again.updated_at).toBe("2024-01-01T00:00:09.000Z");
      await reopened.close();
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("T2.3 closure 写面：closure_records 记录行 + reportPath 文件产物（O-5）", () => {
  test("saveClosureRecord 落盘后重开（进程内级重启）可读回；findings 保 JSON + findings_file 指针", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      await queue.saveClosureRecord("s-1", "agent-3", "done", {
        status: "done",
        summary: "任务完成",
        reportPath: "/tmp/reports/s-1/agent-3.md",
        findings: [{ kind: "sediment", desc: "x" }],
        taskId: "T2.3",
      });
      await queue.saveClosureRecord("s-1", "agent-4", "killed", {
        status: "failed",
        summary: "已由用户终止（kill）",
        reportPath: null,
        findings: null,
        taskId: null,
      });
      await queue.saveClosureRecord("s-1", "agent-5", "done", {
        status: "done",
        summary: "文件 canonical 收口",
        reportPath: "/tmp/reports/s-1/agent-5.md",
        findings: null,
        taskId: null,
      }, "/tmp/reports/s-1/agent-5.findings.json");
      await queue.close(); // 优雅退出（drain 后关连接）

      // 重启（进程内级）：新 WriteQueue 实例同一路径读回
      const reopened = new WriteQueue(dbPath);
      const rows = reopened.database
        .prepare(
          "SELECT agent_id, result, status, summary, report_path, findings, findings_file, task_id FROM closure_records WHERE session_id = ? ORDER BY id",
        )
        .all("s-1") as {
        agent_id: string;
        result: string;
        status: string;
        summary: string;
        report_path: string | null;
        findings: string | null;
        findings_file: string | null;
        task_id: string | null;
      }[];
      await reopened.close();
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        agent_id: "agent-3",
        result: "done",
        status: "done",
        summary: "任务完成",
        report_path: "/tmp/reports/s-1/agent-3.md",
        task_id: "T2.3",
        findings_file: null,
      });
      expect(JSON.parse(rows[0]!.findings!)).toEqual([{ kind: "sediment", desc: "x" }]);
      expect(rows[1]).toMatchObject({ agent_id: "agent-4", result: "killed", status: "failed", report_path: null, findings: null, findings_file: null, task_id: null });
      expect(rows[2]).toMatchObject({ agent_id: "agent-5", findings: null, findings_file: "/tmp/reports/s-1/agent-5.findings.json" });
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("saveReportFile：报告 markdown 经同队列落盘（flush 后文件可读、重启后仍在）", async () => {
    const dbPath = tmpDbPath();
    const reportPath = path.join(path.dirname(dbPath), "reports", "s-1", "agent-3.md");
    try {
      const queue = new WriteQueue(dbPath);
      await queue.saveReportFile(reportPath, "# 任务报告：agent-3\n\n- 收口：done\n");
      await queue.flush();
      expect(existsSync(reportPath)).toBe(true);
      await queue.close();

      // “重启”（进程内级）：新实例不碰报告文件，但文件已在磁盘上
      const reopened = new WriteQueue(dbPath);
      await reopened.close();
      const content = await Bun.file(reportPath).text();
      expect(content).toContain("agent-3");
      expect(content).toContain("done");
      expect(existsSync(reportPath + ".tmp")).toBe(false); // 临时文件不残留
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  // findings_file 列 additive 迁移：老库（无该列）→ WriteQueue 构造自动补列，
  // 老行完好、新行可写指针（schema 演进不要求重建库，二次构造幂等）。
  test("老库无 findings_file 列 → WriteQueue 构造补列；老行读回完好 + 新行可写指针（幂等）", async () => {
    const dbPath = tmpDbPath();
    try {
      // 手工建旧结构库（无 findings_file 列）并插入一行老数据
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE closure_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          result TEXT NOT NULL,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          report_path TEXT,
          findings TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL
        );
      `);
      legacy
        .prepare("INSERT INTO closure_records (session_id, agent_id, result, status, summary, report_path, findings, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("s-old", "agent-old", "done", "done", "老行", null, '[{"kind":"sediment"}]', null, "2026-01-01T00:00:00.000Z");
      legacy.close();

      // 升级：新 WriteQueue 打开老库 → 自动补列 + 新行可写指针
      const queue = new WriteQueue(dbPath);
      await queue.saveClosureRecord("s-old", "agent-new", "done", {
        status: "done",
        summary: "新行带指针",
        reportPath: null,
        findings: null,
        taskId: null,
      }, "/tmp/reports/s-old/agent-new.findings.json");
      const cols = queue.database.prepare("PRAGMA table_info(closure_records)").all() as { name: string }[];
      const rows = queue.database
        .prepare("SELECT agent_id, findings, findings_file FROM closure_records WHERE session_id = ? ORDER BY id")
        .all("s-old") as { agent_id: string; findings: string | null; findings_file: string | null }[];
      await queue.close();
      expect(cols.map((c) => c.name)).toContain("findings_file");
      expect(rows).toEqual([
        { agent_id: "agent-old", findings: '[{"kind":"sediment"}]', findings_file: null },
        { agent_id: "agent-new", findings: null, findings_file: "/tmp/reports/s-old/agent-new.findings.json" },
      ]);

      // 幂等：二次构造 no-op（列已在不重复补）
      const again = new WriteQueue(dbPath);
      const cols2 = again.database.prepare("PRAGMA table_info(closure_records)").all() as { name: string }[];
      await again.close();
      expect(cols2.filter((c) => c.name === "findings_file")).toHaveLength(1);
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

describe("T2.2 分仓（AD-4）：每会话独立仓位按 session_id 路由 + 会话删除", () => {
  test("两会话并发写入各自仓内保序；互不丢行；deleteSession 后全表清行且先于删除的写全落", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      // 两会话并发混排入队（不 await——在飞交错）
      const jobs: Promise<void>[] = [];
      for (let i = 0; i < 30; i++) {
        jobs.push(queue.appendEvent(ev(i, "sA")));
        jobs.push(queue.appendEvent(ev(i, "sB")));
        if (i % 10 === 0) jobs.push(queue.saveState(stateOf("sA")));
        if (i % 7 === 0) jobs.push(queue.saveState(stateOf("sB")));
      }
      await queue.flush();
      await Promise.all(jobs);

      const db = new Database(dbPath, { readonly: true });
      const rowsA = db
        .prepare("SELECT payload FROM domain_events WHERE session_id = ? ORDER BY id")
        .all("sA") as { payload: string }[];
      const rowsB = db
        .prepare("SELECT payload FROM domain_events WHERE session_id = ? ORDER BY id")
        .all("sB") as { payload: string }[];
      // 各自仓内 FIFO 保序（跨会话无序约束——仓间互不阻塞）
      expect(rowsA.map((r) => JSON.parse(r.payload!).n)).toEqual(Array.from({ length: 30 }, (_, i) => i));
      expect(rowsB.map((r) => JSON.parse(r.payload!).n)).toEqual(Array.from({ length: 30 }, (_, i) => i));
      const stateRows = db.prepare("SELECT session_id FROM session_state").all() as { session_id: string }[];
      expect(stateRows.map((r) => r.session_id).sort()).toEqual(["sA", "sB"]);
      db.close();

      // 删除 sA：先于删除的写（同仓 FIFO）全部落盘，随后六表清行；sB 不受影响
      jobs.push(queue.appendEvent(ev(99, "sA")));
      await Promise.all(jobs);
      await queue.deleteSession("sA");
      await queue.flush();

      const db2 = new Database(dbPath, { readonly: true });
      expect(db2.prepare("SELECT COUNT(*) AS n FROM session_state WHERE session_id = ?").get("sA")).toEqual({ n: 0 });
      expect(db2.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE session_id = ?").get("sA")).toEqual({ n: 0 });
      expect(db2.prepare("SELECT COUNT(*) AS n FROM domain_events WHERE session_id = ?").get("sB")).toEqual({ n: 30 });
      expect(db2.prepare("SELECT COUNT(*) AS n FROM session_state WHERE session_id = ?").get("sB")).toEqual({ n: 1 });
      db2.close();
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});

// ── 修复批①：session_state.title 列落盘 + 守护式补列（createTitledSession 死锁链）──

describe("修复批①：session_state.title 列", () => {
  test("titled 状态经 saveState 落盘 title 列；自动命名会话 NULL；同 id 覆写 title 保持", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      // titled 零条目会话（createTitledSession 建立即 INSERT 的形态）
      const titled = Session.create("s-tq", "2024-01-01T00:00:00.000Z", undefined, "守护式补列验证");
      await queue.saveState({ session: titled.toSnapshot(), agentState: "idle", toolCalls: [] });
      // 首条消息后 write-through 覆写（幂等覆盖同形——title 保持）
      titled.appendUserEntry("首条消息不该成为标题", "2024-01-01T00:00:02.000Z");
      await queue.saveState({ session: titled.toSnapshot(), agentState: "idle", toolCalls: [] });
      // 自动命名会话（无 title）→ NULL 落列
      const auto = Session.create("s-aq", "2024-01-01T00:00:03.000Z");
      auto.appendUserEntry("自动命名", "2024-01-01T00:00:04.000Z");
      await queue.saveState({ session: auto.toSnapshot(), agentState: "idle", toolCalls: [] });

      const db = new Database(dbPath, { readonly: true });
      const t = db.prepare("SELECT title FROM session_state WHERE session_id = 's-tq'").get() as { title: string | null };
      const a = db.prepare("SELECT title FROM session_state WHERE session_id = 's-aq'").get() as { title: string | null };
      db.close();
      expect(t.title).toBe("守护式补列验证"); // 覆写后仍保持（不被首条消息派生覆盖）
      expect(a.title).toBeNull();
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("旧库（title 列前时代建表）→ WriteQueue 打开时守护补列，读写照常", async () => {
    const dbPath = tmpDbPath();
    try {
      // 模拟列前时代旧库：手工建无 title 列的 session_state 并落数据行
      const legacy = new Database(dbPath);
      legacy.exec(
        "CREATE TABLE session_state (" +
          "session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, entries TEXT NOT NULL, " +
          "turns TEXT NOT NULL, updated_at TEXT NOT NULL, main_instance_id TEXT, mode TEXT)",
      );
      legacy
        .prepare("INSERT INTO session_state (session_id, created_at, entries, turns, updated_at, main_instance_id, mode) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("s-legacy", "2024-01-01T00:00:00.000Z", "[]", "[]", "2024-01-01T00:00:00.000Z", null, null);
      legacy.close();

      const queue = new WriteQueue(dbPath); // 构造期守护补列（ensureSchemaEvolved）
      const cols = (() => {
        const probe = new Database(dbPath, { readonly: true });
        const rows = probe.prepare("PRAGMA table_info(session_state)").all() as { name: string }[];
        probe.close();
        return rows.map((c) => c.name);
      })();
      expect(cols).toContain("title"); // 守护式补列生效
      // 旧行 title NULL 读面兼容 + 新 titled 写照常
      const db = new Database(dbPath, { readonly: true });
      const oldRow = db.prepare("SELECT title FROM session_state WHERE session_id = 's-legacy'").get() as { title: string | null };
      db.close();
      expect(oldRow.title).toBeNull(); // 旧行 NULL（读侧回落 firstUserText 截断推导）
      const titled = Session.create("s-new", "2024-01-02T00:00:00.000Z", undefined, "新列写入");
      await queue.saveState({ session: titled.toSnapshot(), agentState: "idle", toolCalls: [] });
      const db2 = new Database(dbPath, { readonly: true });
      const newRow = db2.prepare("SELECT title FROM session_state WHERE session_id = 's-new'").get() as { title: string | null };
      db2.close();
      expect(newRow.title).toBe("新列写入");
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});


// ── mainAgent 绑定批：session_state.main_agent 列（会话主 agent 持久化，mode 同构） ──

describe("mainAgent 绑定批：session_state.main_agent 列（建会话定格 mainAgent 随状态行落盘）", () => {
  test("快照携带 mainAgent → 落列；不携带 → NULL；新库建表即含列（旧库守护式补列）", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      // mainAgent 定格形状（建会话链 createFresh 经 resolveMainAgentKind 归一后落库）
      const withAgent = Session.create("s-ma", "2024-01-01T00:00:00.000Z", "default", undefined, "main-game");
      withAgent.appendUserEntry("游戏会话首条", "2024-01-01T00:00:01.000Z");
      await queue.saveState({ session: withAgent.toSnapshot(), agentState: "running", toolCalls: [] });
      // 列前时代快照形状（旧聚合无 mainAgent 键）
      const noAgent = stateOf("s-noma");
      expect(noAgent.session.mainAgent).toBeUndefined();
      await queue.saveState(noAgent);
      await queue.flush();

      const db = new Database(dbPath, { readonly: true });
      const rowAgent = db.prepare("SELECT main_agent FROM session_state WHERE session_id = ?").get("s-ma") as {
        main_agent: string | null;
      };
      const rowNoAgent = db.prepare("SELECT main_agent FROM session_state WHERE session_id = ?").get("s-noma") as {
        main_agent: string | null;
      };
      db.close();
      expect(rowAgent.main_agent).toBe("main-game"); // 携带 → 随首行 INSERT 落列
      expect(rowNoAgent.main_agent).toBeNull(); // 不携带 → NULL（读取侧 main-session 兑底）
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });

  test("restore 往返：main_agent 列 → rowsToPersistedState 键携带（冷恢复沿用数据源）", async () => {
    const dbPath = tmpDbPath();
    try {
      const queue = new WriteQueue(dbPath);
      const session = Session.create("s-rt", "2024-01-01T00:00:00.000Z", "default", undefined, "main-game");
      session.appendUserEntry("往返", "2024-01-01T00:00:01.000Z");
      await queue.saveState({ session: session.toSnapshot(), agentState: "idle", toolCalls: [] });
      await queue.flush();
      const state = await new SqliteSessionRepository(queue).restore("s-rt");
      expect(state?.session.mainAgent).toBe("main-game"); // 列 → 快照键往返不丢
      await queue.close();
    } finally {
      rmSyncWindowsSafe(path.dirname(dbPath));
    }
  });
});
