import { MAIN_AGENTS, DEFAULT_MAIN_AGENT, type MainAgentKind } from "@helix/protocol";

/**
 * daemon 主 agent 注册表消费单点（mainAgent 绑定批）。
 *
 * 唯一注册表 = @helix/protocol mainAgents.ts（daemon 不另建平行注册表，
 * AG-13 同源）；本模块是 daemon 侧的**消费**单点——mainAgent wire 面一律
 * string 透传（AD-2），协议层不校验注册表成员资格，未知/缺省在此 fallback
 * DEFAULT_MAIN_AGENT（行为零变化：旧客户端/旧快照不携带 mainAgent →
 * main-session，与改造前完全一致）。
 *
 * 分层落位同 modes.ts（AG-02：domain 禁 import @helix/protocol，本模块落
 * application/services；domain Session 聚合只携带 mainAgent 原始 string，
 * 语义解析统一走本单点）。
 */

/** 注册表 kind 联合（类型级：注册表扩员自动跟随；与 protocol MainAgentKind 同源派生）。 */
export type MainAgentKindOf = (typeof MAIN_AGENTS)[number]["kind"];

/**
 * mainAgent 解析为注册表成员 kind：缺省/空串/未知 → DEFAULT_MAIN_AGENT
 * （语义单点 fallback；建会话定格落库前调用——session.mainAgent 恒为注册表
 * 成员 kind）。
 */
export function resolveMainAgentKind(mainAgent: string | undefined): MainAgentKind {
  if (mainAgent === undefined || mainAgent === "") return DEFAULT_MAIN_AGENT;
  return (MAIN_AGENTS.find((a) => a.kind === mainAgent)?.kind ?? DEFAULT_MAIN_AGENT) as MainAgentKind;
}

/** 主会话 kind 判定（引擎装配/装配缓存分流：非注册表成员恒走 main-session 链）。 */
export function isMainAgentKind(kind: string | undefined): kind is MainAgentKind {
  return MAIN_AGENTS.some((a) => a.kind === kind);
}
