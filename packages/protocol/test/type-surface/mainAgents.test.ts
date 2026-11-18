/**
 * mainAgents：会话主 agent 注册表 + mainAgent 帧字段（mainAgent 绑定批；
 * changelog §17.44 微批登记——版本位不 bump）。
 *
 * 守护面：
 * ① MAIN_AGENTS 完整性/唯一性（注册表单点：kind 无重复；条目形状
 *    { kind, labelKey, descKey? }——id 即 profileKind，无间接层）；
 * ② 类型级保障（MainAgentKind 联合派生自注册表常量）；
 * ③ mainAgent 帧字段 additive（chat.send / session.snapshot 两处可选
 *    mainAgent，携带/缺省两形态——旧客户端零破坏）。
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAIN_AGENT,
  MAIN_AGENTS,
  PROTOCOL_VERSION,
} from "../../src/index";
import type {
  ChatSendCommand,
  ChatSendPayload,
  MainAgentKind,
  MainAgentSpec,
  SessionSnapshotDto,
  SessionSnapshotEvent,
} from "../../src/index";
import type { Equal, Expect } from "./samples/helpers";
import { dispatchCommand } from "./samples/helpers";

// ── 类型级断言（编译期；任一不满足 → tsc --noEmit 失败） ──

// MainAgentKind 联合自 MAIN_AGENTS 常量派生：当前注册表恰两员
//（新增条目 → 联合自动扩员；注册表外 kind 编译期不可表达为 MainAgentKind）
type _MainAgentKindDerived = Expect<Equal<MainAgentKind, "main-session" | "main-game">>;

// 条目形状：kind + labelKey 必填，descKey 可选（chip 菜单/agent 页辅助说明）
type _SpecDescOptional = Expect<Equal<MainAgentSpec["descKey"], string | undefined>>;

// mainAgent 帧字段全部 string（AD-2 字符串透传同构：协议面不校验注册表
// 成员资格，未知值由 daemon 侧 fallback main-session——消费单点职责）
type _ChatSendMainAgent = Expect<Equal<ChatSendPayload["mainAgent"], string | undefined>>;
type _SnapshotMainAgent = Expect<Equal<SessionSnapshotDto["mainAgent"], string | undefined>>;

// ── 样例帧（additive 两形态：携带 / 缺省） ──

/** chat.send：草稿建会话链携带 mainAgent（daemon resolveMainAgentKind 定格建会话）。 */
const chatSendWithMainAgent: ChatSendCommand = {
  v: PROTOCOL_VERSION,
  type: "chat.send",
  payload: { text: "做一个平台跳跃原型", draft: true, mode: "default", mainAgent: "main-game" },
};

/** chat.send：缺省形态（旧客户端——缺省 = main-session，零字段旧形态仍合法）。 */
const chatSendLegacy: ChatSendCommand = {
  v: PROTOCOL_VERSION,
  sessionId: "sess-1",
  type: "chat.send",
  payload: { text: "继续" },
};

/** session.snapshot：携带 mainAgent（建会话定格值回带；冷恢复沿用）。 */
const snapshotWithMainAgent: SessionSnapshotEvent = {
  v: PROTOCOL_VERSION,
  sessionId: "sess-1",
  channel: "session",
  type: "session.snapshot",
  payload: {
    snapshot: {
      sessionId: "sess-1",
      model: "anthropic/claude-sonnet-4-5",
      agentState: "idle",
      revision: 0,
      entries: [],
      mode: "default",
      mainAgent: "main-game",
    },
  },
};

/** session.snapshot：缺省形态（旧剧本兼容——mainAgent 未携带，读侧按 main-session 兜底）。 */
const snapshotLegacy: SessionSnapshotEvent = {
  v: PROTOCOL_VERSION,
  sessionId: "sess-1",
  channel: "session",
  type: "session.snapshot",
  payload: {
    snapshot: {
      sessionId: "sess-1",
      model: "anthropic/claude-sonnet-4-5",
      agentState: "idle",
      revision: 0,
      entries: [],
    },
  },
};

describe("mainAgents：主 agent 注册表", () => {
  test("MAIN_AGENTS 完整性：两员恰序 + kind 即 profileKind + labelKey 约定前缀", () => {
    expect(MAIN_AGENTS.map((a) => a.kind)).toEqual(["main-session", "main-game"]);
    for (const agent of MAIN_AGENTS) {
      expect(agent.labelKey).toBe(`agent.main.${agent.kind}`);
    }
  });

  test("MAIN_AGENTS 唯一性：kind 无重复（选择器/daemon 注册表查重锚）", () => {
    const kinds = MAIN_AGENTS.map((a) => a.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  test("DEFAULT_MAIN_AGENT === 'main-session' 且在 MAIN_AGENTS 内（缺省语义单点——chat.send 缺省 / daemon fallback 同源）", () => {
    expect(DEFAULT_MAIN_AGENT).toBe("main-session");
    expect(MAIN_AGENTS.some((a) => a.kind === DEFAULT_MAIN_AGENT)).toBe(true);
  });
});

describe("mainAgents：mainAgent 帧字段 additive（携带 / 缺省两形态）", () => {
  test("chat.send：draft 链携带 mainAgent 可窄化消费；缺省旧形态仍合法", () => {
    expect(chatSendWithMainAgent.payload.mainAgent).toBe("main-game");
    expect(chatSendWithMainAgent.payload.draft).toBe(true);
    expect(dispatchCommand(chatSendWithMainAgent)).toBe("send:做一个平台跳跃原型");
    expect(chatSendLegacy.payload.mainAgent).toBeUndefined(); // 旧客户端零字段旧形态
    expect(dispatchCommand(chatSendLegacy)).toBe("send:继续");
  });

  test("session.snapshot：snapshot.mainAgent 回带已定格主 agent；缺省 = 旧剧本形态", () => {
    expect(snapshotWithMainAgent.payload.snapshot.mainAgent).toBe("main-game");
    expect(snapshotLegacy.payload.snapshot.mainAgent).toBeUndefined();
  });
});
