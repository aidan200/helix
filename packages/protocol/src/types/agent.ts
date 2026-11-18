import type { EntryDto } from "./session";
import type { TaskBatchLedgerDto, WorkItemDto } from "./task";
import type { UsageDto } from "./usage";

/**
 * Profile kind 单点定义（code-review M54 收敛：原五值字面量联合在
 * commands.ts/events/agent.ts 四处内联重复，新增 kind 需同步 5+ 处）。
 * - ProfileKind：写面六值（set_enabled/base_prompt.get 等写面命令枚举；
 *   task-worker 已撤——任务派生 worker 回归 subagent-worker 同 kind
 *   同配置面，与手动 agent_spawn 零双轨；mainAgent 绑定批第六值
 *   main-game——第二可编辑主 kind）；
 * - ReadableProfileKind：agent.config.list 可配置 profile 块（main 双主
 *   kind + sub；orchestrator 编排归位批已归 system 块，此处不再列出）；
 * - SystemProfileKind：只读系统块三值（orchestrator 编排归位批归位系统区
 *   ——声明全集 + 任务 SOP 注册表 + 只读 MCP 行；kg-writer/reviewer 工具集/
 *   技能面派生 worker）。
 */
export type ProfileKind =
  | "main-session"
  | "main-game"
  | "subagent-worker"
  | "orchestrator"
  | "subagent-kg-writer"
  | "subagent-code-reviewer";

/** 可配置 profile 块 kind（ProfileKind 子集：两主 kind + sub）。 */
export type ReadableProfileKind = "main-session" | "main-game" | "subagent-worker";

/** 只读系统块 kind 三值（orchestrator 归位系统区首值 + kg-writer/code-reviewer 两派生 worker；详见文件头 ProfileKind 单点注释）。 */
export type SystemProfileKind = "orchestrator" | "subagent-kg-writer" | "subagent-code-reviewer";

/**
 * Agent 生命周期状态（契约 §6；AD-17.5：前端显示贫血 DTO）。
 *
 * 由 agent.state.changed 事件、connection.welcome、SessionSnapshotDto 携带。
 * 状态机转换规则属 T1.6/T1.7 契约（重连状态机见集成契约 §8）。
 */
export type AgentStateDto = "idle" | "running" | "steering" | "aborting" | "stopped";

// ── v0.1 新增（契约 protocol-v0.1.md §5.3/§6.2；iter-20260816-uzvg T1.1） ──

/**
 * 实例收口记录（AD-8：closure 双通道；结构承接 v1）。
 *
 * 三个终态事件（agent.completed/failed/killed）与终态实例（快照
 * instances[].closure）同源同构——前端卡片/抽屉 closure 卡共用。
 * **全字段必发纪律**（test-design §4.3）：可选字段缺失时显式发 `null`，
 * 不允许字段缺席（类型层为 `?: ... | null`，线格式由 daemon 保证必发）。
 */
export interface ClosureDto {
  status: "done" | "failed";
  summary: string;
  /** 任务报告落盘路径；缺失字段显式 null */
  reportPath?: string | null;
  /** v2 kg 自动落账重生长时接；本迭代透传 */
  findings?: unknown[] | null;
  taskId?: string | null;
}

/**
 * 实例状态（编排四态 + cancelled + parked）。
 * cancelled 仅重启恢复时 queued 收口使用（AD-10），运行期不产生；
 * parked（park/resume 批）= 活着但不干活（非终态：进程驻留、上下文原封、
 * 零 token；resume 复活同一实例）。
 */
export type InstanceState = "queued" | "running" | "parked" | "done" | "failed" | "cancelled";

/**
 * 实例清单条目（SessionSnapshotDto.instances 载体；重启恢复卡片/抽屉骨架）。
 * 主实例与 SubAgent 同构（AD-3 AgentInstance 一等概念），区别仅 kind/profileKind。
 */
export interface AgentInstanceDto {
  /** 实例标识（AD-3；T10 统一）：全实例 = agent-<唯一串>（main/subagent 由 kind 承载；历史字面 "main" = legacy 只读兼容） */
  instanceId: string;
  kind: "main" | "subagent";
  /** profile 标识（如 "main-session" / "subagent-worker"） */
  profileKind: string;
  state: InstanceState;
  task?: string;
  /** "provider/model-id"（AD-6 缺省继承当前模型） */
  model?: string;
  /** 仅 state=queued 携带（队列位次，随出队递减） */
  queuedPosition?: number;
  createdAt: string;
  /** 累计执行毫秒（park/终态结算基线；不含当前 running 段——防 restore 双计；additive） */
  elapsedMs?: number;
  /** 当前 running 段起点（epoch ms；queued/parked/终态不携带；additive） */
  startedAtMs?: number;
  /** 终态实例（done/failed）携带；其余不携带 */
  closure?: ClosureDto;
  /** 该实例累计（popover 行数据） */
  usage?: UsageDto;
  /**
   * per-instance channel 历史（v0.2 新增，AD-3，additive）：不随主时间轴
   * 尾窗切——独立通道尾窗（快照体量批：保最新 + 字节预算，被裁时
   * truncated=true；F-14⑤ 原全量约束经背压断连循环事故降级）。缺省 =
   * 未携带（旧剧本兼容）。
   */
  channels?: InstanceChannelHistory;
  /**
   * 实例工作台账（SubAgent 抽屉 plan 面，additive）：SubAgent plan 三工具
   * 的台账快照种子（重连/切换会话后抽屉台账原位恢复）；与 session.plan.changed
   * 增量帧同源同形状。仅 SubAgent 且台账有行时携带（无台账 = 缺省不携带
   * ——旧 daemon 兼容）；ledger 服务端从 plan 行组装（前端零拼装）。
   */
  plan?: WorkItemDto[];
  /** 计数摘要（与 plan 同源同携带语义）。观测链单源见 E-181。 */
  ledger?: TaskBatchLedgerDto;
  /**
   * spawn 锚（v0.3 新增，契约 v0.3 §1，Q-1a）：卡片插入位的权威 entry id
   * （复用 EntryDto.id 体系）。daemon 组装期权威计算（派生值不持久化，无
   * 第二事实源）；快照组装面与 agent.spawned 增量帧同源供给。
   * null = 流首锚点（有效值：实例首条 Entry 之前无 main/compaction entry，
   * 卡片渲染流首）；缺省不携带 = 主实例（kind=main，无卡片无锚）。
   */
  anchorEntryId?: string | null;
}

/**
 * 实例通道历史分组（AgentInstanceDto.channels 载体；EntryDto 归 kind 分组）。
 *
 * 快照体量批（v0.14 微批）的**现行口径**（条数单源 = daemon SnapshotMapper
 * 的 SNAPSHOT_CHANNEL_PREVIEW 常量，本注不复述数字）：
 * - 快照内每实例每通道只携带最新 SNAPSHOT_CHANNEL_PREVIEW 条预览（末条状态
 *   + 倒数第二条上下文，够抽屉摘要与首屏）；
 * - 任一通道被裁 → truncated=true（additive；缺省 = 未截断）；
 * - **完整通道历史不在快照内**：走 session.instanceChannels 按需游标分页
 *   （instanceId/beforeEntryId/limit，与 session.loadHistory 同构；抽屉打开时
 *   无条件拉全量重建）。主轴历史仍走 session.loadHistory（main 实例无
 *   channels 深历史）。
 * 注：CHANNEL_TAIL_SIZE 已退役快照职责（仅作历史参考值保留），勿据旧注释
 * 按「每通道保 N 条尾窗」找深历史——那会找错通道。
 */
export interface InstanceChannelHistory {
  thinking?: EntryDto[];
  messages?: EntryDto[];
  tools?: EntryDto[];
  /** 通道尾窗截断标记（快照体量批，additive）：true = 本实例通道只含最新
   *  条目（深历史不在快照内）；缺省 = 未截断（全量）。 */
  truncated?: boolean;
}
