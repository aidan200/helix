import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Database, type Statement } from "bun:sqlite";
import { SCHEMA_SQL, TASK_SCHEMA_SQL } from "./schema";
import {
  domainEventToRow,
  persistedStateToRows,
} from "./rows/RowMapper";
import {
  batchToRow,
  jobToRow,
  stageArtifactToText,
  stageToRow,
} from "./rows/TaskRowMapper";
import { ensureSchemaEvolved, migrateLegacyDefaultModel } from "./schema-evolution";
import { MAIN_AGENT_KIND, type WriteJob, type WriteQueueOptions } from "./write-jobs";
import type { DomainEvent } from "../../../domain/events/DomainEvent";
import type { InstanceClosurePayload } from "../../../domain/events/DomainEvent";
import type { PersistedDomainState } from "../../../application/ports/outbound/SessionRepositoryPort";
import type { ToolCallKind, ToolCallRecordData } from "../../../domain/tools/ToolCallRecord";
import type {
  BatchData,
  JobData,
  StageArtifact,
  StageData,
  TaskDeleteCounts,
} from "../../../application/ports/outbound/TaskStorePort";
import type { JobStatus, StageStatus } from "../../../domain/task/types";

/**
 * WriteQueue —— application 侧单写队列（architecture.md §5.2，AD-16）。
 *
 * daemon 内**唯一**的 SQLite 写通道（AG-06：new Database / exec / 全部
 * INSERT-UPDATE-DELETE 语句只出现在本文件）：领域事件与领域状态整体经
 * enqueue 进入 FIFO 串行链，按入队顺序逐个落盘（并发保序，AD-16）。
 *
 * - write-through：job 的 promise 在该 job 落盘完成后才 resolve——
 *   await appendEvent/saveState 返回即可查（非批量延迟）；
 * - 流式 delta 不进本队列（AD-16 §5.3：由调用方保证，publishDelta 无入口）；
 * - 优雅退出：close() 先 drain 链上全部 job 再关闭连接（挂 daemon
 *   lifecycle 的 shutdown 路径）；
 * - 单 job 失败不崩 daemon：经 onError 上报、链继续（后续 job 不受阻断）。
 *
 * v0 单 db 文件（多 workspace 不分库）；WAL 模式保证崩溃一致性。
 *
 * 任务表域（O-1，helix.db 新表域）：job/stage/batch 写点链同在本文件（无
 * 会话维 → 全局链）；work_item 子进程直连写面（plan 工具）与父进程 F3.6
 * 清理面的写语句也宿主本文件（AG-06：任务四表 DML 唯一宿主，O-1 表分域
 * 断言钉死）——语句工厂 prepareWorkLedgerStatements + 直连连接工厂
 * openTaskLedgerDatabase 导出供 WorkLedger 装配（类在 WorkLedger.ts，
 * 零写 SQL）。跨进程串行化 = WAL + busy_timeout（父/子连接各自设置；
 * 子连接不能依赖父进程设置）。
 *
 * 体量治理拆分：WriteJob 类型面在 write-jobs.ts（零 SQL 数据声明）；
 * 守护式 schema 演进在 schema-evolution.ts（会话域 DDL/迁移宿主，
 * AG-06 白名单成员）；任务四表 DML 与全部任务域级联仍宿主本文件。
 */

/** taskJobCascade 的零值计数（写失败/关闭窗路线返回值；形状与 TaskDeleteCounts 全等）。 */
const EMPTY_TASK_DELETE_COUNTS: TaskDeleteCounts = {
  jobs: 0,
  stages: 0,
  batches: 0,
  events: 0,
  lifecycleRows: 0,
  closures: 0,
  steerRows: 0,
  toolCallRows: 0,
  pendingSyncs: 0,
};

export class WriteQueue {
  private readonly db: Database;
  private readonly onError?: (error: unknown, job: WriteJob) => void;
  /**
   * 分仓 FIFO（AD-4，architecture-feedback #19 结构性落位）：每会话独立
   * 仓位/消费者按 session_id 路由——仓内严格 FIFO（同会话事件行先于状态行、
   * 删除行晚于一切写），仓间互不阻塞（A 会话的写高峰不队头阻塞 B 会话）；
   * 无会话维度的 job（reportFile）走全局链。
   */
  private readonly sessionTails = new Map<string, Promise<unknown>>();
  private globalTail: Promise<unknown> = Promise.resolve();
  private closed = false;
  /**
   * 单调入队计数器（drainAll 稳定判据）：只增不减，enqueue 每接纳一个 job
   * +1——drain 期间任何新入队（含同 key 覆盖、size 不变的情形）都使计数
   * 位移，杜绝「tail 引用 + size 快照」判据对同仓覆盖新 job 的盲区。
   */
  private enqueueCount = 0;

  // 全部写语句在此 prepare（AG-06：src 内唯一 SQLite 写点集合；构造体内赋值）
  private readonly insertEvent!: Statement;
  private readonly upsertSession!: Statement;
  private readonly upsertLifecycle!: Statement;
  private readonly clearSteer!: Statement;
  private readonly insertSteer!: Statement;
  private readonly clearToolCalls!: Statement;
  private readonly insertToolCall!: Statement;
  private readonly upsertToolCallRow!: Statement;
  private readonly insertClosureRecord!: Statement;
  private readonly deleteSessionState!: Statement;
  private readonly deleteSessionEvents!: Statement;
  private readonly deleteSessionLifecycle!: Statement;
  private readonly deleteSessionSteer!: Statement;
  private readonly deleteSessionToolCalls!: Statement;
  private readonly deleteSessionClosures!: Statement;
  private readonly upsertRuntimeConfig!: Statement;
  private readonly clearMcpServers!: Statement;
  private readonly insertMcpServer!: Statement;
  private readonly upsertResourceState!: Statement;
  private readonly clearResourceStateByType!: Statement;
  private readonly deleteSkillStateRows!: Statement;
  // 任务表域写语句（O-1；全部在本文件 prepare——AG-06 唯一写点集合）
  private readonly insertTaskJob!: Statement;
  private readonly insertTaskStage!: Statement;
  private readonly updateTaskJobStatus!: Statement;
  private readonly updateTaskStageStatus!: Statement;
  private readonly insertTaskBatch!: Statement;
  private readonly countTaskBatches!: Statement;
  private readonly updateTaskBatchById!: Statement;
  private readonly deleteTaskJob!: Statement;
  private readonly deleteTaskStagesByJob!: Statement;
  private readonly deleteTaskBatchesByJob!: Statement;
  private readonly upsertPendingSync!: Statement;
  private readonly markPendingSyncNotifiedStmt!: Statement;
  private readonly deleteSessionPendingSync!: Statement;
  /** 会话删除顺带清主会话台账行（main-session plan 批：instanceId = sessionId——F3.6 清理面既有形态扩展，防孤儿）。 */
  private readonly deleteSessionWorkItems!: Statement;

  constructor(dbPath: string, options: WriteQueueOptions = {}) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    // 跨进程串行化（O-1）：子进程直连写 work_item 后，父连接无 busy_timeout
    // 会即时 BUSY——补设连接级等待（KgDatabase 先例；两写者短临界区等待即可）
    this.db.exec("PRAGMA busy_timeout = 10000;");
    // 守护式 schema 演进先于建表：旧库先补列/重建 PK，SCHEMA_SQL 随后幂等
    // 直建新库（新列在 CREATE TABLE 内，索引依赖的列此时必然已存在）。
    ensureSchemaEvolved(this.db);
    this.db.exec(SCHEMA_SQL);
    // 任务四表域（O-1）：新库直建 / 老库 additive 补建，同构幂等（后续任务表
    // 列演进挂 ensureSchemaEvolved 守卫链——hasColumn 先例；新表无列演进史）
    this.db.exec(TASK_SCHEMA_SQL);
    // legacy default_model 单行表 → runtime_config KV 一次性数据迁移（P1 T1：
    // SCHEMA_SQL 建好新表后执行——拷贝+drop 事务包裹，幂等见函数注释）
    migrateLegacyDefaultModel(this.db);
    this.onError = options.onError;

    this.insertEvent = this.db.prepare(
      "INSERT INTO domain_events (session_id, agent_kind, agent_instance_id, type, payload, ts) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.upsertSession = this.db.prepare(
      "INSERT INTO session_state (session_id, created_at, entries, turns, updated_at, main_instance_id, mode, main_agent, title, topic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(session_id) DO UPDATE SET created_at = excluded.created_at, entries = excluded.entries, " +
        "turns = excluded.turns, updated_at = excluded.updated_at, main_instance_id = excluded.main_instance_id, mode = excluded.mode, main_agent = excluded.main_agent, title = excluded.title, topic = excluded.topic",
    );
    this.upsertLifecycle = this.db.prepare(
      "INSERT INTO agent_lifecycle (session_id, instance_id, state, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(session_id, instance_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
    );
    this.clearSteer = this.db.prepare("DELETE FROM steer_queue WHERE session_id = ?");
    this.insertSteer = this.db.prepare(
      "INSERT INTO steer_queue (session_id, entry_id, text, source) VALUES (?, ?, ?, ?)",
    );
    this.clearToolCalls = this.db.prepare("DELETE FROM tool_calls WHERE session_id = ?");
    this.insertToolCall = this.db.prepare(
      "INSERT INTO tool_calls (id, session_id, instance_id, kind, tool_name, args, status, result, error, images, started_at, ended_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // 监控直书 upsert（steward 形态入账）：start 建行 / end 收口两段写，
    // 撞主键只更新收口字段（start 行携带的 args/name 不被 end 覆写）
    this.upsertToolCallRow = this.db.prepare(
      "INSERT INTO tool_calls (id, session_id, instance_id, kind, tool_name, args, status, result, error, images, started_at, ended_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        // P1 增量化：images 补入冲突更新集——工具成功结果携图（read 截图/MCP）随行落盘；
        // 起始行无图 NULL 不覆盖收口行（收口时无图写 NULL 是语义：结果无图）
        "ON CONFLICT(id) DO UPDATE SET status = excluded.status, result = excluded.result, error = excluded.error, images = excluded.images, ended_at = excluded.ended_at",
    );
    this.insertClosureRecord = this.db.prepare(
      "INSERT INTO closure_records (session_id, agent_id, result, status, summary, report_path, findings, findings_file, task_id, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.deleteSessionState = this.db.prepare("DELETE FROM session_state WHERE session_id = ?");
    this.deleteSessionEvents = this.db.prepare("DELETE FROM domain_events WHERE session_id = ?");
    this.deleteSessionLifecycle = this.db.prepare("DELETE FROM agent_lifecycle WHERE session_id = ?");
    this.deleteSessionSteer = this.db.prepare("DELETE FROM steer_queue WHERE session_id = ?");
    this.deleteSessionToolCalls = this.db.prepare("DELETE FROM tool_calls WHERE session_id = ?");
    this.deleteSessionClosures = this.db.prepare("DELETE FROM closure_records WHERE session_id = ?");
    this.upsertRuntimeConfig = this.db.prepare(
      "INSERT INTO runtime_config (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    this.clearMcpServers = this.db.prepare("DELETE FROM mcp_server");
    this.insertMcpServer = this.db.prepare(
      "INSERT INTO mcp_server (name, config, position, updated_at) VALUES (?, ?, ?, ?)",
    );
    this.upsertResourceState = this.db.prepare(
      "INSERT INTO resource_state (profile_kind, resource_type, name, enabled, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(profile_kind, resource_type, name) DO UPDATE SET enabled = excluded.enabled, " +
        "updated_at = excluded.updated_at",
    );
    this.clearResourceStateByType = this.db.prepare(
      "DELETE FROM resource_state WHERE profile_kind = ? AND resource_type = ?",
    );
    this.deleteSkillStateRows = this.db.prepare(
      "DELETE FROM resource_state WHERE resource_type = 'skill' AND name = ?",
    );
    this.insertTaskJob = this.db.prepare(
      "INSERT INTO job (id, type, params, projects, status, created_by, created_at, updated_at, error) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.insertTaskStage = this.db.prepare(
      "INSERT INTO stage (job_id, seq, name, status, artifact, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.updateTaskJobStatus = this.db.prepare(
      "UPDATE job SET status = ?, error = ?, updated_at = ? WHERE id = ?",
    );
    // artifact = COALESCE(?, artifact)：新值 NULL（未携带）不动既有产物
    this.updateTaskStageStatus = this.db.prepare(
      "UPDATE stage SET status = ?, artifact = COALESCE(?, artifact), updated_at = ? " +
        "WHERE job_id = ? AND seq = ?",
    );
    this.insertTaskBatch = this.db.prepare(
      "INSERT INTO batch (id, job_id, stage_seq, seq, scope, status, retry_count, retry_note, instance_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.countTaskBatches = this.db.prepare(
      "SELECT COUNT(*) AS c FROM batch WHERE job_id = ? AND stage_seq = ?",
    );
    this.updateTaskBatchById = this.db.prepare(
      "UPDATE batch SET stage_seq = ?, seq = ?, scope = ?, status = ?, retry_count = ?, " +
        "retry_note = ?, instance_id = ?, updated_at = ? WHERE id = ?",
    );
    this.deleteTaskJob = this.db.prepare("DELETE FROM job WHERE id = ?");
    this.deleteTaskStagesByJob = this.db.prepare("DELETE FROM stage WHERE job_id = ?");
    this.deleteTaskBatchesByJob = this.db.prepare("DELETE FROM batch WHERE job_id = ?");
    // pending_sync（W2-D）：upsert 复位 notified=0（新变更需重新提示）；
    // 置提示/会话删除按 session_id 维
    this.upsertPendingSync = this.db.prepare(
      "INSERT INTO pending_sync (session_id, job_id, changed_at, notified) VALUES (?, ?, ?, 0) " +
        "ON CONFLICT(session_id) DO UPDATE SET job_id = excluded.job_id, changed_at = excluded.changed_at, notified = 0",
    );
    this.markPendingSyncNotifiedStmt = this.db.prepare("UPDATE pending_sync SET notified = 1 WHERE session_id = ?");
    this.deleteSessionPendingSync = this.db.prepare("DELETE FROM pending_sync WHERE session_id = ?");
    // 主会话台账行清理（main-session plan 批）：直接 prepare 本条删除语句
    // （SQL 文本仍在本文件不违 AG-06；不经 prepareWorkLedgerStatements 工厂
    // ——那会 prepare 全部 6 条 work_item 语句而此处只取 1 条，其余 5 条
    // 废弃预编译对象常驻至连接关闭）
    this.deleteSessionWorkItems = this.db.prepare("DELETE FROM work_item WHERE instance_id = ?");
  }
  /** 读侧共用连接（SqliteSessionRepository 只读 SELECT；写仍唯一走本队列）。 */
  get database(): Database {
    return this.db;
  }

  /** 领域事件入队（里程碑事件源，四维可查询）；agentKind 默认 main。 */
  appendEvent(event: DomainEvent, agentKind: string = MAIN_AGENT_KIND): Promise<void> {
    return this.enqueue({ kind: "event", event, agentKind });
  }

  /** 领域状态整体入队（投影行整体替换：内存是权威，磁盘是投影缓存）。 */
  saveState(state: PersistedDomainState): Promise<void> {
    return this.enqueue({ kind: "state", state });
  }

  /** 工具调用监控直书行入队（steward 形态入账口；非状态投影语义，见 write-jobs）。 */
  upsertToolCall(sessionId: string, record: ToolCallRecordData & { readonly kind: ToolCallKind }): Promise<void> {
    return this.enqueue({ kind: "toolCallUpsert", sessionId, record });
  }

  /**
   * 实例生命周期投影行入队（agent_lifecycle upsert；调度器扩列写面：
   * SubAgent 实例状态迁移与主实例会话状态同表同 FIFO，保序落盘）。
   */
  saveAgentLifecycle(sessionId: string, instanceId: string, state: string): Promise<void> {
    return this.enqueue({ kind: "agentLifecycle", sessionId, instanceId, state });
  }

  /**
   * closure 记录行入队（O-5：任务报告本体 SQLite 行，追加重；
   * findings 保 JSON，重启后经读面完整可读）。
   */
  saveClosureRecord(
    sessionId: string,
    agentId: string,
    result: "done" | "failed" | "killed",
    closure: InstanceClosurePayload,
    findingsFile: string | null = null,
    occurredAt: string = new Date().toISOString(),
  ): Promise<void> {
    return this.enqueue({ kind: "closureRecord", sessionId, agentId, result, closure, findingsFile, occurredAt });
  }

  /**
   * 报告文件产物入队（O-5：markdown 摘要+findings 落
   * <home>/reports/<session>/<agentId>.md；与 SQLite 写同链串行——
   * tmp 写入 + rename 原子替换，崩溃不留半文件）。
   */
  saveReportFile(reportPath: string, content: string): Promise<void> {
    return this.enqueue({ kind: "reportFile", reportPath, content });
  }

  /**
   * 会话删除入队（AD-4 删除收口链的删库步）：会话维各表按 session_id 清行
   * + 主会话台账行按 instance 维清单（表清单见执行面 write-jobs.ts
   * `deleteSession` 声明与下方 applyJob 清行块，两处同源——本注释不计数，
   * 计数快照必随表增删漂移）；
   * 入本会话仓位尾部（此前已入队的写全部先落盘——删除不会被早到的状态写复活）。
   */
  deleteSession(sessionId: string): Promise<void> {
    return this.enqueue({ kind: "deleteSession", sessionId });
  }

  /** pending_sync upsert 入队（W2-D R13 闭环记录点；同主键单行复位 notified=0）。 */
  savePendingSync(sessionId: string, jobId: string | null, changedAt: string): Promise<void> {
    return this.enqueue({ kind: "pendingSync", sessionId, jobId, changedAt });
  }

  /**
   * pending_sync 置已提示入队（job 终态提示发出后；幂等）。
   *
   * F2 #13：逐会话拆成单会话 job 入各自会话仓——置位与 savePendingSync 的复位
   * 写（同表同主键）必须同链保序，否则跨链交错会把 notified 置成过期值
   * （提示态错位：该提示的被吞、已提示的再提示）。跨会话原子性由此退化为
   * 逐行原子（每行幂等，崩溃窗口只影响未落盘的那几行）。
   */
  async markPendingSyncNotified(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await Promise.all(sessionIds.map((sessionId) => this.enqueue({ kind: "pendingSyncNotified", sessionIds: [sessionId] })));
  }

  /**
   * 通用运行时配置 KV upsert 入队（P1 T1：runtime_config 表；无会话维 →
   * 全局链 FIFO，与仓间写互不阻塞；同键覆盖）。
   */
  saveRuntimeConfig(key: string, value: string): Promise<void> {
    return this.enqueue({ kind: "runtimeConfig", key, value });
  }

  /**
   * MCP server 声明面整段替换入队（config 瘦身批：mcp_server 表；全局链
   * FIFO；序列化在 McpConfigStore——本层只收 primitive 行）。
   */
  saveMcpServers(rows: readonly { name: string; config: string; position: number }[]): Promise<void> {
    return this.enqueue({ kind: "mcpServersReplace", rows });
  }

  /**
   * 资源启停差异行 upsert 入队（resource_state 全局表；无会话维 →
   * 全局链 FIFO——勿入 sessionTails 分仓）。
   */
  saveResourceState(
    profileKind: string,
    resourceType: string,
    name: string,
    enabled: boolean,
  ): Promise<void> {
    return this.enqueue({ kind: "resourceState", profileKind, resourceType, name, enabled });
  }

  /** 清空某 (profile_kind, resource_type) 全部差异行（model 槽位 clear 语义）。 */
  clearResourceState(profileKind: string, resourceType: string): Promise<void> {
    return this.enqueue({ kind: "clearResourceState", profileKind, resourceType });
  }

  /** 删除技能全部启停差异行（skills 删除批：跨 kind 按 name 删，脏行不残留）。 */
  deleteSkillState(name: string): Promise<void> {
    return this.enqueue({ kind: "deleteSkillState", name });
  }

  /**
   * model 槽位原子替换入队（同 job 内先清该 kind 全部 model 行再
   * 插入新行——主键含 name，非原子替换会遗留旧行破坏单行不变式）。
   */
  saveModelSlot(profileKind: string, model: string): Promise<void> {
    return this.enqueue({ kind: "modelSlot", profileKind, model });
  }

  /**
   * 通用槽位原子替换入队（thinking 槽位等 model 以外的槽位型资源；同 job
   * 内先清该 (kind, resourceType) 全部行再插入——单行不变式同 modelSlot）。
   */
  saveSlotValue(profileKind: string, resourceType: string, name: string): Promise<void> {
    return this.enqueue({ kind: "slotValue", profileKind, resourceType, name });
  }

  // ── 任务表域写点链（O-1：无会话维 → 全局链 FIFO；守卫在 TaskStore） ──

  /** 任务 job 行入队（createTask）。 */
  saveTaskJob(job: JobData): Promise<void> {
    return this.enqueue({ kind: "taskJob", job });
  }

  /** 任务 stage 行入队（createTask 定格；此后冻结无增删）。 */
  saveTaskStage(stage: StageData): Promise<void> {
    return this.enqueue({ kind: "taskStage", stage });
  }

  /** job 状态迁移入队（error 覆盖语义：传值落列、null 清空）。 */
  saveTaskJobStatus(id: string, status: JobStatus, error: string | null): Promise<void> {
    return this.enqueue({ kind: "taskJobStatus", id, status, error });
  }

  /** stage 状态迁移入队（artifact undefined = 不动既有产物）。 */
  saveTaskStageStatus(
    jobId: string,
    seq: number,
    status: StageStatus,
    artifact?: StageArtifact,
  ): Promise<void> {
    return this.enqueue({ kind: "taskStageStatus", jobId, seq, status, artifact });
  }

  /** batch 行插入入队（编排 agent 阶段内展开；seq 由落盘闭包原子赋予）。 */
  saveTaskBatch(batch: Omit<BatchData, "seq">): Promise<void> {
    return this.enqueue({ kind: "taskBatchInsert", batch });
  }

  /** batch 行整行替换入队（重试/实例派发；无状态守卫，语义在引擎）。 */
  updateTaskBatch(batch: BatchData): Promise<void> {
    return this.enqueue({ kind: "taskBatchUpdate", batch });
  }

  /**
   * 任务删除级联入队（F3.6）：清 job/stage/batch 三表该 job 全部行 + 任务会话
   * 六表（sessionId 维，语句与 deleteSession 同组复用）；write-through 计数——
   * 返回各表删除行数（work_item 清理在 WorkLedgerPort.deleteByInstanceIds 侧，
   * 由引擎收集 instanceId 后调用）。
   */
  deleteTaskJobCascade(jobId: string, sessionId: string): Promise<TaskDeleteCounts> {
    return this.enqueue<TaskDeleteCounts>({ kind: "taskJobCascade", jobId, sessionId });
  }

  /** 等待已入队 job 全部落盘（测试/优雅退出用；分仓后 = 全部仓位 drain）。 */
  async flush(): Promise<void> {
    await this.drainAll();
  }

  /** 优雅退出：drain 全部 job 后关闭连接（幂等）。 */
  async close(): Promise<void> {
    await this.drainAll();
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  // ── 内部：分仓 FIFO 串行链 ──────────────────────────────

  /** job → 仓位键（session 维 job 入会话仓；无会话维 job 入全局链）。 */
  private chainKeyOf(job: WriteJob): string | undefined {
    switch (job.kind) {
      case "event":
        return job.event.sessionId;
      case "state":
        return job.state.session.sessionId;
      case "agentLifecycle":
      case "closureRecord":
      case "deleteSession":
      case "toolCallUpsert":
        return job.sessionId;
      case "pendingSync":
        return job.sessionId;
      case "pendingSyncNotified":
        // 单会话形态入会话仓（F2 #13：与 pendingSync 复位写同链保序）；多会话
        // 形态在 markPendingSyncNotified 侧已拆分，落到此处属防御（全局链）
        return job.sessionIds.length === 1 ? job.sessionIds[0] : undefined;
      default:
        // reportFile/runtimeConfig/resource_state 族与任务表域链（O-1：任务
        // 无会话维）均走全局链
        return undefined;
    }
  }

  /**
   * 零值路线（关闭窗 / 单 job 写失败）的返回值：按 job 契约给**形状完整**的
   * 零值，而不是一律 undefined——有字段返回面的调用方（taskJobCascade →
   * TaskDeleteCounts）解构读字段必须拿得到对象。新增有返回值的 job 分支时
   * 在此登记零值（否则该分支在失败窗仍会给出 undefined）。
   */
  private zeroValueOf<T>(job: WriteJob): T {
    if (job.kind === "taskJobCascade") return EMPTY_TASK_DELETE_COUNTS as unknown as T;
    return undefined as unknown as T;
  }

  private enqueue<T = void>(job: WriteJob): Promise<T> {
    if (this.closed) {
      // 关闭后到达的 job = daemon 收尾窗口的迟到写（closure 链收尾等异步尾段），
      // 属可预期竞态形态：onError 上报可判别事实，返回**零值**不 reject——reject
      // 会打破两类合法消费面（await 消费面 SqliteSessionRepository.save/
      // ChatService.sendMessage 同步上抛；fire-and-forget 面 wireEventFanout 变
      // unhandled rejection，closure-chain 实测回归）。零值按 job 契约取（见
      // zeroValueOf）：有字段返回面（taskJobCascade → TaskDeleteCounts）返全零
      // 计数对象而非 undefined——旧实现只给 undefined，调用方解构读字段即
      // TypeError（低危批：关闭窗与写失败路径同源修复）。
      this.onError?.(new Error("WriteQueue 已关闭，job 被丢弃"), job);
      return Promise.resolve(this.zeroValueOf(job)) as unknown as Promise<T>;
    }
    const key = this.chainKeyOf(job);
    this.enqueueCount += 1;
    const prev = key === undefined ? this.globalTail : (this.sessionTails.get(key) ?? Promise.resolve());
    const done = prev.then((): T => this.apply(job) as T).catch((error: unknown): T => {
      this.onError?.(error, job); // 上报但不断链：单 job 失败不阻断后续落盘
      return this.zeroValueOf(job);
    });
    if (key === undefined) this.globalTail = done;
    else this.sessionTails.set(key, done);
    // M15：deleteSession 落定后清仓位条目（现状永不删除无界增长）——仅当尾部
    // 仍为本 job 的 done 时删；此后同会话新入队的写会使尾部位移（守卫不误清）
    if (job.kind === "deleteSession" && key !== undefined) {
      void done.then(() => {
        if (this.sessionTails.get(key) === done) this.sessionTails.delete(key);
      });
    }
    return done;
  }

  /** 全部仓位 drain；循环至稳定（drain 期间新入队的 job 一并等待——单调入队计数器判据，同 key 覆盖不逃逸）。 */
  private async drainAll(): Promise<void> {
    for (;;) {
      const countBefore = this.enqueueCount;
      await Promise.all([this.globalTail, ...this.sessionTails.values()]);
      if (this.enqueueCount === countBefore) return;
    }
  }

  private apply(job: WriteJob): unknown {
    if (job.kind === "agentLifecycle") {
      this.upsertLifecycle.run(job.sessionId, job.instanceId, job.state, new Date().toISOString());
      return;
    }
    if (job.kind === "toolCallUpsert") {
      const r = job.record;
      this.upsertToolCallRow.run(
        r.id,
        job.sessionId,
        r.instanceId ?? "main",
        r.kind,
        r.toolName,
        JSON.stringify(r.args ?? null),
        r.status,
        r.result ?? null,
        r.error ?? null,
        r.images !== undefined && r.images.length > 0 ? JSON.stringify([...r.images]) : null,
        r.startedAt ?? null,
        r.endedAt ?? null,
      );
      return;
    }
    if (job.kind === "deleteSession") {
      // 八表清行（同仓 FIFO：此前同会话全部写先落盘，删除不会被复活）；
      // 末位 = 主会话台账行（main-session plan 批：instanceId = sessionId，
      // F3.6 清理面既有形态扩展——防孤儿）。多语句包事务：崩溃窗口不留
      // 半删除投影（清到一半的会话行），WorkLedger.insertItems 同先例。
      this.db.transaction(() => {
        this.deleteSessionState.run(job.sessionId);
        this.deleteSessionEvents.run(job.sessionId);
        this.deleteSessionLifecycle.run(job.sessionId);
        this.deleteSessionSteer.run(job.sessionId);
        this.deleteSessionToolCalls.run(job.sessionId);
        this.deleteSessionClosures.run(job.sessionId);
        this.deleteSessionPendingSync.run(job.sessionId);
        this.deleteSessionWorkItems.run(job.sessionId);
      })();
      return;
    }
    if (job.kind === "pendingSync") {
      this.upsertPendingSync.run(job.sessionId, job.jobId, job.changedAt);
      return;
    }
    if (job.kind === "pendingSyncNotified") {
      // 多语句包事务：批量置位要么全落要么全不落（崩溃不留部分提示态）
      this.db.transaction(() => {
        for (const sessionId of job.sessionIds) this.markPendingSyncNotifiedStmt.run(sessionId);
      })();
      return;
    }
    if (job.kind === "runtimeConfig") {
      this.upsertRuntimeConfig.run(job.key, job.value);
      return;
    }
    if (job.kind === "mcpServersReplace") {
      // 整段替换：同 job 先清后插（对齐 modelSlot 先例——中间态不可见，
      // 崩溃窗口回落空表，幂等可重建）。多语句包事务：清+插原子，崩溃
      // 不再回落空表而是回滚保留旧声明面。
      this.db.transaction(() => {
        this.clearMcpServers.run();
        const now = new Date().toISOString();
        for (const row of job.rows) this.insertMcpServer.run(row.name, row.config, row.position, now);
      })();
      return;
    }
    if (job.kind === "resourceState") {
      this.upsertResourceState.run(
        job.profileKind,
        job.resourceType,
        job.name,
        job.enabled ? 1 : 0,
        new Date().toISOString(),
      );
      return;
    }
    if (job.kind === "clearResourceState") {
      this.clearResourceStateByType.run(job.profileKind, job.resourceType);
      return;
    }
    if (job.kind === "deleteSkillState") {
      // 单语句即可（SQL 内跨 kind 按 name 删）；无事务包裹必要
      this.deleteSkillStateRows.run(job.name);
      return;
    }
    if (job.kind === "modelSlot") {
      // 原子替换：同 job 先清旧行再插新行（单行不变式不依赖调用方时序）；
      // 多语句包事务——清+插原子，崩溃窗口不留「清空未插」半态
      this.db.transaction(() => {
        this.clearResourceStateByType.run(job.profileKind, "model");
        this.upsertResourceState.run(job.profileKind, "model", job.model, 1, new Date().toISOString());
      })();
      return;
    }
    if (job.kind === "slotValue") {
      // 通用槽位原子替换（同 modelSlot 不变式，resourceType 参数化）；事务同
      this.db.transaction(() => {
        this.clearResourceStateByType.run(job.profileKind, job.resourceType);
        this.upsertResourceState.run(job.profileKind, job.resourceType, job.name, 1, new Date().toISOString());
      })();
      return;
    }
    if (job.kind === "closureRecord") {
      this.insertClosureRecord.run(
        job.sessionId,
        job.agentId,
        job.result,
        job.closure.status,
        job.closure.summary,
        job.closure.reportPath ?? null,
        job.closure.findings === null || job.closure.findings === undefined ? null : JSON.stringify(job.closure.findings),
        job.findingsFile,
        job.closure.taskId ?? null,
        job.occurredAt,
      );
      return;
    }
    if (job.kind === "reportFile") {
      mkdirSync(path.dirname(job.reportPath), { recursive: true });
      writeFileSync(`${job.reportPath}.tmp`, job.content, "utf8");
      renameSync(`${job.reportPath}.tmp`, job.reportPath); // 同目录 rename 原子替换
      return;
    }
    if (job.kind === "taskJob") {
      const row = jobToRow(job.job);
      this.insertTaskJob.run(
        row.id,
        row.type,
        row.params,
        row.projects,
        row.status,
        row.created_by,
        row.created_at,
        row.updated_at,
        row.error,
      );
      return;
    }
    if (job.kind === "taskStage") {
      const row = stageToRow(job.stage);
      this.insertTaskStage.run(
        row.job_id,
        row.seq,
        row.name,
        row.status,
        row.artifact,
        row.updated_at,
      );
      return;
    }
    if (job.kind === "taskJobStatus") {
      this.updateTaskJobStatus.run(job.status, job.error, new Date().toISOString(), job.id);
      return;
    }
    if (job.kind === "taskStageStatus") {
      this.updateTaskStageStatus.run(
        job.status,
        stageArtifactToText(job.artifact),
        new Date().toISOString(),
        job.jobId,
        job.seq,
      );
      return;
    }
    if (job.kind === "taskBatchInsert") {
      // seq 原子化（同阶段并发 insertBatch 竞态修复）：单写线程内 SELECT
      // count + 1——串行链保证 count 与 INSERT 之间无其他写插入，同阶段
      // 并发插入严格 1..n（调用方不预算 seq，预算必重号）。
      const seq = (this.countTaskBatches.get(job.batch.jobId, job.batch.stageSeq) as { c: number }).c + 1;
      const row = batchToRow({ ...job.batch, seq });
      this.insertTaskBatch.run(
        row.id,
        row.job_id,
        row.stage_seq,
        row.seq,
        row.scope,
        row.status,
        row.retry_count,
        row.retry_note,
        row.instance_id,
        row.created_at,
        row.updated_at,
      );
      return;
    }
    if (job.kind === "taskBatchUpdate") {
      const row = batchToRow(job.batch);
      this.updateTaskBatchById.run(
        row.stage_seq,
        row.seq,
        row.scope,
        row.status,
        row.retry_count,
        row.retry_note,
        row.instance_id,
        row.updated_at,
        row.id,
      );
      return;
    }
    if (job.kind === "taskJobCascade") {
      // 子行先清后清 job 行（无外键约束——满载纪律，顺序仅约定俗成）；
      // 返回各表删除计数（write-through：await 返回即可查）。
      // 会话维六表与 deleteSession 同构（任务会话 = task:<jobId>，批次 trace
      // 事件/收口档案/生命周期投影随任务同灭；steer/tool_calls/pending_sync
      // 常态零行，防御性清零防未来孤儿）。多语句包事务：九表清行原子，
      // 崩溃窗口不留「子表清了一半、job 行还在」的半级联投影。
      return this.db.transaction(() => {
        const events = this.deleteSessionEvents.run(job.sessionId).changes;
        const lifecycleRows = this.deleteSessionLifecycle.run(job.sessionId).changes;
        const closures = this.deleteSessionClosures.run(job.sessionId).changes;
        const steerRows = this.deleteSessionSteer.run(job.sessionId).changes;
        const toolCallRows = this.deleteSessionToolCalls.run(job.sessionId).changes;
        const pendingSyncs = this.deleteSessionPendingSync.run(job.sessionId).changes;
        const stages = this.deleteTaskStagesByJob.run(job.jobId).changes;
        const batches = this.deleteTaskBatchesByJob.run(job.jobId).changes;
        const jobs = this.deleteTaskJob.run(job.jobId).changes;
        return { jobs, stages, batches, events, lifecycleRows, closures, steerRows, toolCallRows, pendingSyncs } satisfies TaskDeleteCounts;
      })();
    }
    if (job.kind === "event") {
      const row = domainEventToRow(job.event, job.agentKind);
      this.insertEvent.run(
        row.session_id,
        row.agent_kind,
        row.agent_instance_id,
        row.type,
        row.payload,
        row.ts,
      );
      return;
    }
    const rows = persistedStateToRows(job.state);
    const sessionId = rows.session.session_id;
    // state 投影多语句包事务：upsert 会话/生命周期 + 队列与 tool_calls 整体
    // 替换原子落盘——崩溃窗口不留「tool_calls 清到一半」的部分投影
    //（TR-26 口径 gap 收口；逐语句 fsync 写放大同消）。
    this.db.transaction(() => {
      this.upsertSession.run(
        rows.session.session_id,
        rows.session.created_at,
        rows.session.entries,
        rows.session.turns,
        rows.session.updated_at,
        rows.session.main_instance_id,
        rows.session.mode,
        rows.session.main_agent,
        rows.session.title,
        rows.session.topic,
      );
      this.upsertLifecycle.run(
        rows.lifecycle.session_id,
        rows.lifecycle.instance_id,
        rows.lifecycle.state,
        rows.lifecycle.updated_at,
      );
      // 队列行整体替换（投影语义：与内存当前态一致，顺序保持入队序）
      this.clearSteer.run(sessionId);
      for (const s of rows.steer) this.insertSteer.run(s.session_id, s.entry_id, s.text, s.source);
      // P1 写放大增量化（2026-11-11 087cc66e 事故）：tool_calls 不再随 state
      // job 清空重插（旧行为每事件全量重写全部行含 images——风暴 4 分钟
      // 数百 GB 写放大，disk I/O error 直接推手）。工具行改由投影层经
      // toolCallUpsert 增量直落（同仓 FIFO 保序，事件载荷即真相）；state
      // 载荷 toolCalls 字段保留为恢复读面契约，写侧不消费是预期行为。
    })();
  }
}

// ── 任务表域：work_item 直连写面（O-1；AG-06——helix.db 写语句宿主在本文件） ──

/** work_item 写语句集（在调用方连接上 prepare）。 */
export interface WorkLedgerStatements {
  readonly insertWorkItem: Statement;
  readonly updateWorkItemStatus: Statement;
  readonly updateWorkItemWithNote: Statement;
  /** 前态谓词版（code-review M16 TOCTOU 收口）：WHERE 带 AND status=?，并发变更即 changes=0。 */
  readonly updateWorkItemStatusGuarded: Statement;
  readonly updateWorkItemWithNoteGuarded: Statement;
  readonly deleteWorkItemsByInstance: Statement;
}

/**
 * work_item 写语句工厂：子进程直连面（T1.4 plan 工具）与父进程 F3.6 清理面
 * 共用——SQL 写语句按 AG-06 只出现在本文件，语句在各自连接上 prepare
 * （WorkLedger 类持零写 SQL，表分域判据与白名单登记见 O-4/T2.1）。
 */
export function prepareWorkLedgerStatements(db: Database): WorkLedgerStatements {
  return {
    insertWorkItem: db.prepare(
      "INSERT INTO work_item (instance_id, seq, content, status, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    updateWorkItemStatus: db.prepare(
      "UPDATE work_item SET status = ?, updated_at = ? WHERE instance_id = ? AND seq = ?",
    ),
    updateWorkItemWithNote: db.prepare(
      "UPDATE work_item SET status = ?, note = ?, updated_at = ? WHERE instance_id = ? AND seq = ?",
    ),
    updateWorkItemStatusGuarded: db.prepare(
      "UPDATE work_item SET status = ?, updated_at = ? WHERE instance_id = ? AND seq = ? AND status = ?",
    ),
    updateWorkItemWithNoteGuarded: db.prepare(
      "UPDATE work_item SET status = ?, note = ?, updated_at = ? WHERE instance_id = ? AND seq = ? AND status = ?",
    ),
    deleteWorkItemsByInstance: db.prepare("DELETE FROM work_item WHERE instance_id = ?"),
  };
}

/**
 * 子进程直连 helix.db 连接工厂（T1.4 plan 工具装配；O-1）：**必须自设**
 * WAL + busy_timeout——busy_timeout 是连接级设置，子连接不能依赖父进程
 * （主连接）的设置（KgDatabase.ts 先例）。表域由父进程先行建库保证
 * （子进程总是父进程写入 batch.instance_id 后才被拉起）。
 */
export function openTaskLedgerDatabase(dbPath: string): Database {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;"); // 持久库级设置；崩溃一致 + 页面读不阻塞写
  db.exec("PRAGMA busy_timeout = 10000;"); // 与父进程写者并发时等待而非 BUSY 失败
  return db;
}
