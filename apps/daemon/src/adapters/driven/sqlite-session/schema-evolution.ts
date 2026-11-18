/**
 * 守护式 schema 演进（architecture.md §8.1；WriteQueue 拆分，体量治理）。
 * helix.db 会话域列级演进 + legacy 数据迁移的宿主——AG-06 白名单成员
 * （DDL/exec 写语句宿主；任务四表 DML 仍在 WriteQueue.ts，O-1 表分域）。
 */
import type { Database } from "bun:sqlite";
import { LEGACY_MAIN_INSTANCE_ID } from "../../../domain/agent/AgentInstance";

/**
 * 启动期列级演进（幂等，每次打开执行，已演进则全部 no-op）：
 *
 * - domain_events.agent_instance_id / tool_calls.instance_id 缺列 →
 *   ALTER TABLE ADD COLUMN TEXT NOT NULL DEFAULT 'main'——SQLite 对
 *   NOT NULL 补列强制要求 DEFAULT，恰与旧行回填机制吻合：
 *   存量行自动落 'main'（主实例固定 id），新行恒显式写入。
 * - agent_lifecycle 单列 PK → (session_id, instance_id)：SQLite 无法
 *   ALTER 主键，走守护式重建（rename→create→copy→drop，事务包裹原子；
 *   旧行 instance_id 回填 'main'）。重建表形状与 schema.ts 新建表一致。
 *
 * 不做迁移框架（迭代边界）：无版本表、无回滚——检测即修。崩溃安全分工：
 * DDL 单语句原子；数据回填走 runBatchedBackfill 分批可续传（TR-245——
 * 单事务大回填被杀即全量回滚、每次开库从零重跑，会与壳侧握手窗形成
 * 启动死循环）。
 */
export function ensureSchemaEvolved(db: Database): void {
  if (!hasColumn(db, "domain_events", "agent_instance_id")) {
    db.exec("ALTER TABLE domain_events ADD COLUMN agent_instance_id TEXT NOT NULL DEFAULT 'main'");
  }
  if (!hasColumn(db, "tool_calls", "instance_id")) {
    db.exec("ALTER TABLE tool_calls ADD COLUMN instance_id TEXT NOT NULL DEFAULT 'main'");
  }
  // 图片下行：tool_calls.images（data URL 数组 JSON 文本；可空无默认——
  // 旧行 NULL = 无图，读取侧 undefined 前向兼容）
  if (!hasColumn(db, "tool_calls", "images")) {
    db.exec("ALTER TABLE tool_calls ADD COLUMN images TEXT");
  }
  // 工具调用监控 kind 列（形态区分 main/subagent/steward——T10a 后主实例 id
  // 为 agent-<唯一串>，与 SubAgent 不可按 id 形态区分；可空无默认——旧行
  // NULL = 回填迁移判定面）。回填见下方（需 session_state.main_instance_id
  // 列就位后执行）。
  if (!hasColumn(db, "tool_calls", "kind")) {
    db.exec("ALTER TABLE tool_calls ADD COLUMN kind TEXT");
  }
  // T11a：steer_queue.source（注入来源 user/closure/progress；可空无默认——
  // 旧行 NULL = 缺省 user 语义，读取侧键不携带前向兼容）
  if (!hasColumn(db, "steer_queue", "source")) {
    db.exec("ALTER TABLE steer_queue ADD COLUMN source TEXT");
  }
  // T10a 方案 A：session_state.main_instance_id（会话主实例 id，agent-<唯一串>；
  // 可空无默认——旧行 NULL = legacy "main"，读取侧兜底前向兼容）
  if (!hasColumn(db, "session_state", "main_instance_id")) {
    db.exec("ALTER TABLE session_state ADD COLUMN main_instance_id TEXT");
  }
  // findings 文件 canonical（信封 findings 退役）：closure_records.findings_file
  // 指针列（daemon 机械探测注入；可空无默认——旧行 NULL = 内嵌 findings 兼容
  // 读面双源，读取侧 findingsFile 优先/内嵌兜底）
  if (!hasColumn(db, "closure_records", "findings_file")) {
    db.exec("ALTER TABLE closure_records ADD COLUMN findings_file TEXT");
  }
  // P1 T3：session_state.mode（会话模式，建会话定格；可空无默认——旧行
  // NULL = default 语义，读取侧恢复链归一，与 main_instance_id 同构）
  if (!hasColumn(db, "session_state", "mode")) {
    db.exec("ALTER TABLE session_state ADD COLUMN mode TEXT");
  }
  // mainAgent 绑定批：session_state.main_agent（会话主 agent，建会话定格
  // 的主实例 profileKind；可空无默认——旧行 NULL = main-session 语义，
  // 读取侧恢复链归一，与 mode 同构）
  if (!hasColumn(db, "session_state", "main_agent")) {
    db.exec("ALTER TABLE session_state ADD COLUMN main_agent TEXT");
  }
  // 修复批①：session_state.title（显式会话标题，createTitledSession 定格；
  // 可空无默认——旧行 NULL = 首条用户消息截断推导，与 mode 同构）
  if (!hasColumn(db, "session_state", "title")) {
    db.exec("ALTER TABLE session_state ADD COLUMN title TEXT");
  }
  // 动态主题批：session_state.topic（阶段演进主题，轮次锚点矫正——可空无
  // 默认；旧行 NULL = 无演进主题，读面回落 title/首条消息推导，同构口径）
  if (!hasColumn(db, "session_state", "topic")) {
    db.exec("ALTER TABLE session_state ADD COLUMN topic TEXT");
  }
  // 工具调用监控 kind 回填（幂等，WHERE kind IS NULL）：instance_id =
  // legacy 'main' 或 = 该会话 main_instance_id → 'main'；其余 → 'subagent'
  //（steward 形态在 kind 列引入后才有直书行，历史无）。前置：
  // session_state.main_instance_id 列已在上方就位（子查询引用）。
  // 分批可续传（TR-245）：6 万行级回填若单事务整表跑，迁移中途被壳
  // SIGKILL（15s 握手窗）即全量回滚、下次开库从零重跑——跑不完的启动
  // 死循环（2026-10-07 事故）。
  if (tableColumns(db, "tool_calls").length > 0) {
    runBatchedBackfill(
      db,
      "tool_calls",
      "kind = CASE " +
        `WHEN instance_id = '${LEGACY_MAIN_INSTANCE_ID}' OR instance_id = (SELECT main_instance_id FROM session_state WHERE session_state.session_id = tool_calls.session_id) ` +
        "THEN 'main' ELSE 'subagent' END",
      "kind IS NULL",
    );
  }
  const lifecycleCols = tableColumns(db, "agent_lifecycle");
  if (lifecycleCols.length > 0 && !lifecycleCols.includes("instance_id")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DROP TABLE IF EXISTS agent_lifecycle_rebuild"); // 上次崩溃残留防御（事务内不可达，保险）
      db.exec("ALTER TABLE agent_lifecycle RENAME TO agent_lifecycle_rebuild");
      db.exec(
        "CREATE TABLE agent_lifecycle (" +
          "session_id TEXT NOT NULL, " +
          `instance_id TEXT NOT NULL DEFAULT '${LEGACY_MAIN_INSTANCE_ID}', ` +
          "state TEXT NOT NULL, " +
          "updated_at TEXT NOT NULL, " +
          "PRIMARY KEY (session_id, instance_id))",
      );
      db.exec(
        "INSERT INTO agent_lifecycle (session_id, instance_id, state, updated_at) " +
          `SELECT session_id, '${LEGACY_MAIN_INSTANCE_ID}', state, updated_at FROM agent_lifecycle_rebuild`,
      );
      db.exec("DROP TABLE agent_lifecycle_rebuild");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error; // 迁移失败快速失败：daemon 不带病启动
    }
  }
  // updated_at 语义修复回填（R-会话排序）：updated_at 历史上取「落盘墙钟」，
  // daemon 关闭 sealAll（stopped 里程碑落盘）/空闲卸载会把全部会话 updated_at
  // 抹平成同一时刻——清单 ORDER BY updated_at 的「最近使用」排序被破坏。
  // 写面已改取最后一条 entry 的 createdAt（RowMapper.persistedStateToRows），
  // 此处把历史脏行一次性回填为真实活动时间（空 entries 兑底 created_at）。
  // 幂等：已修好的行不满足 WHERE（IS NOT 处理 NULL 三值比较），重跑零写；
  // 表不存在（新库——随后 SCHEMA_SQL 直建）= 无需回填。
  if (tableColumns(db, "session_state").length > 0) {
    runBatchedBackfill(
      db,
      "session_state",
      "updated_at = COALESCE(json_extract(entries, '$[#-1].createdAt'), created_at)",
      "updated_at IS NOT COALESCE(json_extract(entries, '$[#-1].createdAt'), created_at)",
    );
  }
}

/**
 * 数据回填批大小：每批一行 UPDATE 语句 = 一个独立事务。低数千行量级——
 * 单批耗时远小于壳侧 15s 握手窗（HANDSHAKE_TIMEOUT），被杀只回滚当前批。
 */
const BACKFILL_BATCH_ROWS = 5000;

/**
 * 整表谓词回填分批执行器（可续传，TR-245 根修）。
 *
 * 每批一条「UPDATE <table> SET <setSql> WHERE rowid IN (SELECT rowid FROM
 * <table> WHERE <whereSql> LIMIT ?)」——独立事务提交；进程中途被 SIGKILL
 * 只回滚当前批，幂等谓词（如 WHERE kind IS NULL）即续传判据：下次开库
 * 自动跳过已回填行、从剩余行继续。消除「单事务大回填被杀 → 全量回滚 →
 * 每次开库从零重跑」与壳侧握手窗叠加的启动死循环。
 *
 * 约束：SET 后行必须不再匹配谓词，否则循环不终止（现有两处回填均满足）。
 * maxBatches 为测试预算口（模拟迁移中途被杀）；缺省跑至谓词行清空。预算
 * 耗尽保守回报 done=false（即便恰好完成——重跑得 done=true 零批）。
 */
export function runBatchedBackfill(
  db: Database,
  table: string,
  setSql: string,
  whereSql: string,
  options: { readonly batchSize?: number; readonly maxBatches?: number } = {},
): { done: boolean; batches: number } {
  const batchSize = options.batchSize ?? BACKFILL_BATCH_ROWS;
  const stmt = db.prepare(
    `UPDATE ${table} SET ${setSql} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${whereSql} LIMIT ?)`,
  );
  let batches = 0;
  while (options.maxBatches === undefined || batches < options.maxBatches) {
    const { changes } = stmt.run(batchSize);
    if (changes === 0) return { done: true, batches };
    batches += 1;
  }
  return { done: false, batches };
}

/** 列存在性（表不存在视为"无需演进"——随后的 CREATE TABLE 直建新形状）。 */
function hasColumn(db: Database, table: string, column: string): boolean {
  const cols = tableColumns(db, table);
  return cols.length === 0 || cols.includes(column);
}

/**
 * legacy default_model 单行表 → runtime_config KV 一次性数据迁移（P1 T1，
 * 决策 D1：独占单行表改通用 KV；构造期守护执行，与 ensureSchemaEvolved
 * 同族——SQL 内表→表数据迁移先例 agent_lifecycle PK 重建）。
 *
 * 规则（幂等）：旧表存在 → 拷贝（旧表有值且 KV 无 default_model 键时）后
 * drop 旧表；旧表不存在（新库/已迁移）→ no-op。事务包裹：拷贝+drop 同
 * 生共死，崩溃重开重试不双写（KV 有键即跳过拷贝）。选 drop 不选保留：
 * 表已出 SCHEMA_SQL，保留即孤儿双源；drop 后幂等性结构化（表不在 = 迁完）。
 */
export function migrateLegacyDefaultModel(db: Database): void {
  const legacyTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'default_model'")
    .get();
  if (legacyTable === null) return; // 新库/已迁移：no-op
  db.exec("BEGIN IMMEDIATE");
  try {
    const legacy = db.prepare("SELECT model FROM default_model WHERE id = 1").get() as
      | { model: string }
      | null;
    const kv = db.prepare("SELECT value FROM runtime_config WHERE key = 'default_model'").get() as
      | { value: string }
      | null;
    if (legacy !== null && kv === null) {
      db.prepare("INSERT INTO runtime_config (key, value) VALUES ('default_model', ?)").run(
        legacy.model,
      );
    }
    db.exec("DROP TABLE default_model");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error; // 迁移失败快速失败：daemon 不带病启动（与 ensureSchemaEvolved 同调）
  }
}

function tableColumns(db: Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}
