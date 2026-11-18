/**
 * helix.db schema（architecture.md §5.5/§8.1；本文件只有 DDL 常量与表名，
 * **不含任何 SQLite 调用**：建库（new Database）、建表/守护式列级演进
 * （exec/ALTER）、全部写语句只在 WriteQueue.ts 内（AG-06 写点唯一）。
 * v0 建表即用（IF NOT EXISTS 幂等），不做迁移框架（迭代边界）；旧库
 * 升级的列级演进（ALTER 补列/PK 重建）由 WriteQueue 构造期守护执行。
 *
 * 表清单：
 * - domain_events：领域事件流（trace 数据面，四维可查询——session/instance/类型/时间）；
 * - session_state：会话聚合快照投影（entries/turns 贫血 JSON 行；instances/usage
 *   由领域事件流投影重建，非本表列）；
 * - agent_lifecycle：实例生命周期投影（每会话每实例一行，PK (session_id, instance_id)）；
 * - steer_queue：steer 待注入队列投影（未消费项）；
 * - tool_calls：工具调用记录投影（pending/running/completed/failed 全态，挂实例）；
 * - closure_records：实例收口记录行（O-5 任务报告本体：closure 五字段
 *   + findings JSON；每收口一行，追加重语义）；
 * - runtime_config：通用运行时配置 KV 表（P1 T1：`key TEXT PRIMARY KEY,
 *   value TEXT NOT NULL`——决策 D1/D2 取代 default_model 独占单行表；
 *   DefaultModel 语义成为 KV 上第一个键的包装，后续运行时键位复用；
 *   旧表数据迁移由 WriteQueue 构造期守护执行，见 migrateLegacyDefaultModel）；
 * - resource_state：profile kind 维资源启停差异行（主键
 *   (profile_kind, resource_type, name)；缺省无记录 = 启用的语义在 service
 *   层——本表只存用户显式选择过的差异，零配置兼容现状、存量零迁移）；
 * - pending_sync：「已变更未同步」台账（W2-D，R13/R22：session 单位——
 *   SubAgent 闭环时机械查 tool_calls 有 write 类成功调用才 upsert；job 终态
 *   扫描 notified=0 行提示用户确认 kg sync。运行时状态非知识，落
 *   sqlite-session 侧）；
 * - mcp_server：MCP server 声明面（config 瘦身批 2026-09-05：config.json
 *   mcpServers 段迁入——name PK + config JSON 列（McpServerConfig 行整体
 *   序列化，加字段零 DDL 演进）+ position 保序 + 全量读消费面（无单条
 *   SQL 查询需求，故非关系表用法）；写面整段替换 job（WriteQueue
 *   mcpServersReplace——同 job 先清后插，崩溃窗口回落空表幂等可重建）；
 * - job/stage/batch/work_item：任务四表新表域（O-1 用户裁决 2026-08-29，
 *   architecture.md §3.2 列为权威）：daemon 全局状态（任务可无项目关联
 *   AD-8），与任务四表分域同库承载。状态列无 CHECK（TR-AD-3：行模型哑、
 *   domain 聪明）；params/projects/artifact 为 JSON 文本列（projects 空数组
 *   合法，AD-8）；stage/work_item 复合主键。写者：job/stage/batch 经
 *   WriteQueue 任务链（父进程单写通道）；work_item 子进程 plan 工具直连
 *   + 父进程 F3.6 清理面（见 WriteQueue.ts openTaskLedgerDatabase）。
 *
 * 列演进补充（P1 T3）：session_state.mode（会话模式，建会话定格——可空无
 * 默认；旧行 NULL = default 语义，恢复侧 RestoreService 归一，与
 * main_instance_id 同构的守护式补列）。
 *
 * 列演进补充（修复批①）：session_state.title（显式会话标题，createTitledSession
 * 定格——可空无默认；旧行 NULL = 首条用户消息截断推导，与 mode 同构）。
 * 列演进补充（动态主题批）：session_state.topic（阶段演进主题，LLM 轮次锚点
 * 矫正——可空无默认；与 title 语义分野：title = 用户显式定格只读，topic =
 * 自动演进可更新，清单读面 title > topic > firstUserText）。
 *
 * 列演进（守护式列级演进，不进迁移框架）：agent_instance_id / instance_id 列与复合 PK；
 * DEFAULT 'main' = 主实例固定 id，与旧行回填常量同源。
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS domain_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  agent_instance_id TEXT NOT NULL DEFAULT 'main',
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_domain_events_session ON domain_events(session_id);
CREATE INDEX IF NOT EXISTS idx_domain_events_agent_kind ON domain_events(agent_kind);
CREATE INDEX IF NOT EXISTS idx_domain_events_instance ON domain_events(agent_instance_id);
CREATE INDEX IF NOT EXISTS idx_domain_events_type ON domain_events(type);
CREATE INDEX IF NOT EXISTS idx_domain_events_ts ON domain_events(ts);

CREATE TABLE IF NOT EXISTS session_state (
  session_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  entries TEXT NOT NULL,
  turns TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  main_instance_id TEXT,
  mode TEXT,
  main_agent TEXT,
  title TEXT,
  topic TEXT
);

CREATE TABLE IF NOT EXISTS agent_lifecycle (
  session_id TEXT NOT NULL,
  instance_id TEXT NOT NULL DEFAULT 'main',
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, instance_id)
);

CREATE TABLE IF NOT EXISTS steer_queue (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT
);
CREATE INDEX IF NOT EXISTS idx_steer_queue_session ON steer_queue(session_id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  instance_id TEXT NOT NULL DEFAULT 'main',
  kind TEXT,
  tool_name TEXT NOT NULL,
  args TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  images TEXT,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id);

CREATE TABLE IF NOT EXISTS closure_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  result TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  report_path TEXT,
  findings TEXT,
  findings_file TEXT,
  task_id TEXT,
  created_at TEXT NOT NULL
);
-- idx_closure_records_session（单列 session_id）已删：被 idx_closure_records_agent
-- 左前缀（session_id, agent_id）完全覆盖，属冗余索引
CREATE INDEX IF NOT EXISTS idx_closure_records_agent ON closure_records(session_id, agent_id);

CREATE TABLE IF NOT EXISTS runtime_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_state (
  profile_kind TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (profile_kind, resource_type, name)
);
CREATE INDEX IF NOT EXISTS idx_resource_state_kind ON resource_state(profile_kind, resource_type);

CREATE TABLE IF NOT EXISTS pending_sync (
  session_id TEXT NOT NULL,
  job_id TEXT,
  changed_at TEXT NOT NULL,
  notified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id)
);

CREATE TABLE IF NOT EXISTS mcp_server (
  name TEXT PRIMARY KEY,
  config TEXT NOT NULL,
  position INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/**
 * 任务四表域 DDL（O-1：helix.db 新表域；§3.2 列为权威）：与 SCHEMA_SQL
 * 同构幂等（CREATE TABLE IF NOT EXISTS——新库直建 / 老库 additive 补建，
 * 二次装配 no-op）。状态列不加 CHECK（TR-AD-3：状态机收口在 domain）；
 * batch 双索引：job/stage 维按 (job_id, stage_seq)（查询/级联删），instance
 * 维单列（readTaskContextByInstance 等值查——子进程 kg-update 惰性解析
 * 批次归属的热路径；stage/work_item 的复合主键前缀已覆盖各自 job/instance
 * 维查询）。
 */
export const TASK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS job (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  params TEXT NOT NULL,
  projects TEXT NOT NULL,
  status TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error TEXT
);

CREATE TABLE IF NOT EXISTS stage (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  artifact TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (job_id, seq)
);

CREATE TABLE IF NOT EXISTS batch (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  stage_seq INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  retry_note TEXT,
  instance_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batch_job_stage ON batch(job_id, stage_seq);
CREATE INDEX IF NOT EXISTS idx_batch_instance ON batch(instance_id);

CREATE TABLE IF NOT EXISTS work_item (
  instance_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (instance_id, seq)
);
`;
