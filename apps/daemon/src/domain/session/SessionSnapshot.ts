import type { EntryData } from "./Entry";
import type { TurnData } from "./Turn";
import type { SteerItem } from "../agent/SteerQueue";
import type { AgentInstanceData } from "../agent/AgentInstance";
import type { ThinkingEntryData } from "./ThinkingEntry";
import type { CompactionEntryData } from "./CompactionEntry";
import type { ErrorEntryData } from "./ErrorEntry";

/**
 * 会话条目数据联合：message（EntryData）/ thinking / compaction / error
 * 四类变体同树混排（判别键 kind——message 变体无 kind，以 "role" in 判别）。
 * error 变体（error entry 批）：引擎/模型失败的错误条目，挂出错轮（turnId）——
 * 时间轴原位红条数据源；非 message kind 天然不回填 LLM 上下文（TR-45）。
 */
export type SessionEntryData = EntryData | ThinkingEntryData | CompactionEntryData | ErrorEntryData;

/**
 * 会话快照（architecture.md §3.3，值对象）：domain 聚合的可序列化全量视图。
 *
 * 用途：SessionRepositoryPort.save/restore 的载荷（write-through 持久化对象）、
 * SessionPort.getSnapshot 的重连/恢复推送给前端（AD-16：快照+增量事件）。
 * 纯数据（贫血），充血 ↔ 贫血的转换在 Session.toSnapshot / restoreFrom。
 */
export interface SessionSnapshot {
  readonly sessionId: string;
  readonly createdAt: string;
  /**
   * 主实例 id（T10a 方案 A：`agent-<唯一串>`，会话创建时经 newInstanceId()
   * 分配）。可选——旧快照（列前时代）无本字段 → 恢复侧兜底 legacy "main"
   * （历史行 instance_id="main" 不重写，与该会话数据自闭合）。
   */
  readonly mainInstanceId?: string;
  /**
   * 会话模式（P1 会话模式框架 T3）：建会话时定格（草稿建会话链唯一写入
   * 口），此后无写路径——快照只读回带。可选——列前时代旧行无值 → 键不
   * 携带（读侧按 "default" 兑底，解析归 application 注册表消费单点；
   * domain 不持协议常量，仅携带原始 string）。
   */
  readonly mode?: string;
  /**
   * 会话主 agent（mainAgent 绑定批）：建会话时定格的主实例 profileKind
   *（草稿建会话链唯一写入口），此后无写路径——快照只读回带（冷恢复
   * 沿用）。可选——列前时代旧行无值 → 键不携带（读侧按 "main-session"
   * 兑底，解析归 application 消费单点 resolveMainAgentKind；domain 不持
   * 协议常量，仅携带原始 string）。
   */
  readonly mainAgent?: string;
  /**
   * 显式会话标题（修复批① 管家建会话死锁链）：createTitledSession 显式
   * 建会话时定格（title 进 meta 列，非首条消息派生），此后无写路径——
   * 快照只读回带，清单读面优先于 deriveTitle（首条消息不覆盖）。可选——
   * 列前时代旧行无值 → 键不携带（读侧回落首条用户消息截断推导）。
   */
  readonly title?: string;
  /**
   * 阶段演进主题（会话总结器批①）：SessionSummaryService 轮次锚点矫正产生
   * （第 1/10/20… 轮末，LLM 一句话重述会话主题）；与 title 语义分野——
   * title 是用户显式定格（存在即锁定，演进永不覆盖），topic 是自动演进
   * （后续锚点可覆盖）。可空——旧快照/未开启动态主题的会话不携带；
   * 清单读面优先级 title > topic > 首条用户消息截断推导。
   */
  readonly topic?: string;
  /** 全量条目（语义单元，不含流式中间态；message/thinking/compaction/error 混排，每条挂 instanceId，AD-3）。 */
  readonly entries: readonly SessionEntryData[];
  /** 全量轮次。 */
  readonly turns: readonly TurnData[];
  /** 未消费的 steer 队列（重启后仍可注入）。 */
  readonly pendingSteer: readonly SteerItem[];

  // ── 占位字段（结构对齐契约 protocol-v0.1.md §6.2）──

  /**
   * 实例清单（重启恢复卡片/抽屉骨架）。权威源是实例注册表（AgentLifecycle
   * 注册表 / agent_lifecycle 每实例行）——本字段是快照投影位：编排侧
   * （调度器）装配后随聚合 JSON 落盘透传；缺省 = 未携带。
   */
  readonly instances?: readonly AgentInstanceData[];

  /**
   * 会话账目聚合（徽标/popover 数据源）：UsageLedger 投影真值装配
   *（组合根 getUsage 单点）；形状与契约 SessionUsageDto 对齐。
   */
  readonly usage?: SessionUsageSummary;
}

/**
 * 单次（或累计）用量（契约 §6.2 UsageDto 的 domain 侧镜像：七字段全显式，
 * cost 拍平为 number）。pi 侧 Usage 的防腐提取在 pi-engine mapper。
 */
export interface UsageSummary {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly reasoning: number;
  readonly totalTokens: number;
  readonly cost: number;
}

/** 会话账目聚合：total = 各实例行合计；compaction = 摘要调用小计（AD-9③）；ctx = 上下文水位（TR-59 观察面，重启恢复种子）；byTurn = per-turn 账目（轮末 token 用量显示面，additive）。 */
export interface SessionUsageSummary {
  readonly total: UsageSummary;
  readonly compaction: UsageSummary;
  readonly ctx?: Readonly<Record<string, number>>;
  /** per-turn 账目（turnId → 该轮入账累计；additive，键缺席 = 未携带）。 */
  readonly byTurn?: Readonly<Record<string, UsageSummary>>;
}
