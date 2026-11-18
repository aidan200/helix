/**
 * 会话主 agent 注册表（mainAgent 绑定批）：会话 ↔ 主实例 profileKind 的
 * 选择面，独立于会话模式（modes.ts 的三模式规划不受本注册表影响——
 * mode 定格会话形态，mainAgent 定格主实例装配）。
 *
 * mainAgent 与 mode 同构的锁定语义：草稿态可切（chat.send{draft:true,
 * mainAgent} 唯一写入入口）、建会话定格锁定（无 mainAgent.set 命令——
 * 锁定 = 结构不可能，非校验拒绝）。
 *
 * id 即 profileKind（无 mode 的 id→profileKind 间接层：mainAgent 选择
 * 的就是「哪个 profile 当本会话主实例」）。daemon 侧消费单点
 * resolveMainAgentKind（application/services/mainAgents.ts）。
 *
 * wire 面一律 string（AD-2 同构）：协议层不校验注册表成员资格——未知
 * mainAgent 由 daemon fallback DEFAULT_MAIN_AGENT_KIND。本包纯契约
 * （无 IO/无 React），注册表为 daemon/前端共享常量单点。
 */

/** 注册表条目：kind 即 profileKind（daemon ResourceStatePort.ProfileKind 成员）。 */
export interface MainAgentSpec {
  /** 主 agent kind（= 会话主实例的 profileKind，如 "main-session"）。 */
  kind: string;
  /** 显示名 i18n key（约定 `agent.main.<kind>` 词条，zh-CN 为事实源）。 */
  labelKey: string;
  /**
   * 面向域简述 i18n key（约定 `agent.main.<kind>.desc`——chip 菜单/agent
   * 页选择器的辅助说明）。
   */
  descKey?: string;
}

/**
 * 主 agent 注册表（运行时常量，daemon/前端共享单点）。
 * `as const satisfies` 同 MODES 先例：条目形状合式编译期保障。
 */
export const MAIN_AGENTS = [
  { kind: "main-session", labelKey: "agent.main.main-session" },
  { kind: "main-game", labelKey: "agent.main.main-game" },
] as const satisfies readonly MainAgentSpec[];

/** 主 agent kind 联合（类型级：自注册表派生，注册表外 kind 不可表达）。 */
export type MainAgentKind = (typeof MAIN_AGENTS)[number]["kind"];

/** 缺省主 agent（chat.send.mainAgent 缺省值 / daemon 未知值 fallback——语义单点）。 */
export const DEFAULT_MAIN_AGENT: MainAgentKind = "main-session";
