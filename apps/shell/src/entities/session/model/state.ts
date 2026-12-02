/**
 * entities/session —— 会话状态面（类型 / 常量 / 初始状态工厂）。
 *
 * C2 拆分（AD-3 前端形态，T1.1）自 session-reducer.ts 迁出的状态契约单点：
 * 消费者模块与 dispatcher 共同依赖的类型 / 常量 / 工厂落此，主文件经组合
 * 导出保持原导入路径（@/entities/session/model/session-reducer）不变，
 * 零消费方改动。纯函数纪律（AG-14）不变：无 React / 无 IO / 无 Date.now。
 */
import type {
  AgentInstanceDto,
  AgentStateDto,
  AuthCredentialType,
  AuthNotifyPayload,
  AuthPromptPayload,
  CatalogModel,
  ClosureDto,
  DaemonFreshnessDto,
  DiffChangedPayload,
  EntryDto,
  EventEnvelope,
  InstanceState,
  SessionMeta,
  SessionUsageDto,
  SteerSource,
  TaskBatchLedgerDto,
  ThinkingEntryDto,
  ToolCallEntryDto,
  UsageDto,
  WebStatusPayload,
  WorkItemDto,
  PendingAskDto,
  ProxyConfigStatePayload,
} from "@helix/protocol";
import { DEFAULT_MAIN_AGENT, DEFAULT_MODE_ID, ZERO_USAGE as PROTOCOL_ZERO_USAGE } from "@helix/protocol";

/**
 * legacy 主实例 id 字面（"main"，T10 实例 ID 统一 T10c）：历史快照/事件中
 * 字面 "main" 的读侧推断专用——现行写侧（T10a 起）全实例（含 main）
 * instanceId = agent-<唯一串>，main 归属判别走 kind；本字面是 shell 内
 * 唯一落点（MAIN_INSTANCE_ID 常量已退役，全仓零残留）。
 */
export const LEGACY_MAIN_INSTANCE_ID = "main" as const;

/**
 * 主通道判别单点（T10c kind 判别替代值判等）：instanceId === 该会话主
 * 实例 id（快照 instances kind=main 条目习得，state.mainInstanceId），
 * 或 legacy 值（缺省 = 旧帧省略语义 / 字面 "main" = 历史行）——与 daemon
 * isMainInstanceId 同构（读侧兼容：历史快照/事件仍按主流渲染）。
 */
export function isMainChannel(instanceId: string | undefined, mainInstanceId: string): boolean {
  return (
    instanceId === undefined ||
    instanceId === mainInstanceId ||
    instanceId === LEGACY_MAIN_INSTANCE_ID
  );
}

/**
 * 零账面（七字段全零；只读基线，累加永远产生新对象）。T3.1（M4 投资批）：
 * 单源迁 @helix/protocol projection（原本地平行副本退役）；本地 re-export
 * 保持既有导入路径零消费方改动。
 */
export const ZERO_USAGE = PROTOCOL_ZERO_USAGE;

/** 本地 steer echo id 前缀（确定性 id，保证重放幂等；消费：chat 消费者对账 + ui/send echo）。 */
export const LOCAL_PREFIX = "local:";

/** steer 队列坞条目（drain 落盘语义：queued 不上时间轴——本地 echo 经
 *  steer.queued 换 daemon 预分配 entryId 确认；steer.drained 移除）。 */
export interface SteerQueueDockItem {
  /** 本地 echo = local:N；steer.queued 确认后 = daemon 预分配 entryId */
  id: string;
  text: string;
  /** 注入来源（closure/progress 徽标变体依据；缺省 = user） */
  source?: SteerSource;
  /** true = 已经 daemon steer.queued 确认（echo → 权威对账完成） */
  confirmed: boolean;
  ts: number;
}

/** 连接四态（互斥；SM-1）。loading = connecting 的可视形态，不设第五态。 */
export type ConnState = "connecting" | "connected" | "disconnected" | "error";

/** 流式中间态投影（chat.stream.delta 累积；不落盘语义的前端侧镜像）。 */
export interface StreamingState {
  messageId: string;
  text: string;
  /** 首 delta 到达时刻（流开始定格，后续 delta 不漂移）——MessageFlow 合成
   *  streaming entry 的 ts 消费：气泡 meta 时间戳稳定为流开始时刻（原先
   *  Date.now() 每渲染漂移，code-review 低危组9）。帧到达 ts 入参，AG-14
   *  纯函数纪律不破（消费者内零 Date.now）。 */
  ts: number;
}

/** 恢复 toast（重连成功后由快照条数填满，UI 消费后置空）。 */
export interface RestoreToast {
  kind: "restore" | "retry";
  count: number;
}

/**
 * SubAgent 卡片投影（agent.* 编排事件族驱动；快照 instances 重建）。
 * 四态互斥单值；终态（done/failed/cancelled）吸收后续事件（F1.9：
 * 实例不复活，重派 = 新 agentId 新卡）；cancelled 仅快照恢复态（AD-10）。
 */
export interface InstanceCardState {
  instanceId: string;
  /** 四态 + cancelled（恢复态）；互斥单值 */
  state: InstanceState;
  /** spawn 携带的任务描述 */
  task: string;
  profileKind: string;
  /** 累计执行毫秒基线（park/resume 结算；不含当前段——真实总时长 = 基线 + 段增量） */
  elapsedMs?: number;
  /** 当前 running 段起点（epoch ms；agent.started/resumed 帧与快照携带） */
  startedAtMs?: number;
  /** "provider/model-id"；未声明时缺省继承当前模型（AD-6） */
  model?: string;
  /** 仅 state=queued；位次随出队递减由 agent.queued 重发驱动（不自行计算） */
  queuedPosition?: number;
  /** agent.failed 错误行文本 */
  error?: string;
  /** 终态收口（agent.completed/failed/killed；快照终态实例） */
  closure?: ClosureDto;
  /** agent.killed → failed 渲染 + terminated 交代（P-2 消费，不设第五态） */
  terminated?: boolean;
  /** agent.stalled 最近一次 idle 毫秒（非状态迁移；仅 running 态有意义） */
  stalledMs?: number;
  /** 挂起标记（park/resume 批）：parked 非终态（进程驻留、上下文原封、不干活）
   *  ——事件路与快照路同源落此位；「运行态徽标/计时」以此位排除（挂起 ≠ 执行中），
   *  专用卡片形态（挂起徽标/文案）归后续波次。 */
  parked?: boolean;
  /** running 态 streaming 摘要尾窗（该实例 assistant delta 的尾段，滚动截断） */
  streamSummary: string;
  /**
   * spawn 时间轴锚点（T5.5）：卡片渲染插入位 = 该 id 的 main entry 之后
   * （null = 流首）。id 引用天然抗分页前插（prepend 不改 id）；spawn 时取
   * 当时最后一条 main entry；快照恢复 = 实例首 Entry 前最后一条 main entry
   * （无实例 Entry = 尾部）；同会话重连合入保留 live 锚点（重放幂等）。
   */
  anchorEntryId: string | null;
}

/** SubAgent 实例台账投影（SubAgent 抽屉 plan 面）：plan 全行 + 服务端计数摘要
 * （非 null 成对携带——主会话 state.plan/ledger 双 null 语义的分片形态）。 */
export interface InstancePlanProjection {
  plan: WorkItemDto[];
  ledger: TaskBatchLedgerDto;
}

/** 会话账目投影（F3.3/F3.4；渲染归 T4.2）。 */
export interface SessionUsageProjection {
  /** 徽标值 = 各实例行合计 + compaction 行（popover 行自洽） */
  total: UsageDto;
  /** compaction 摘要调用小计（popover 独立行） */
  compaction: UsageDto;
  /** per-instance 小计（popover 行数据） */
  byInstance: Record<string, UsageDto>;
  /** per-instance 当前上下文 token 水位（非账目——运行时观测面）：
   *  最近一条 usage.recorded(source=turn) 的 totalTokens 覆盖（本轮 LLM
   *  调用实测的上下文+生成量 ≈ 会话当前占用）；compaction.completed 归位
   *  tokensAfter（压缩后复算值）。source=compaction 不覆盖（摘要调用 input
   *  是压缩前全文，不代表压缩后水位）。快照面无逐实例水位——恢复后由最后
   *  一条 compaction entry 的 tokensAfter 兜底 main，其余实例待下一条 turn。 */
  ctxByInstance: Record<string, number>;
}

/** spawn 秒回 toast（agent.spawned 置位，UI 消费后置空；F1.5）。 */
export interface SpawnToast {
  instanceId: string;
  profileKind: string;
}

/** kill 到达 toast（agent.killed 置位，UI 消费后置空；F1.2 终止链末端交代）。 */
export interface KillToast {
  instanceId: string;
}

// ── v0.2 store 拓扑（AD-3 §3.4；T3.1）──────────────────

/**
 * 切换两阶段（原型 P-1s 状态模型）：loading 骨架 ↔ ready(success) 互斥；
 * 快照到达即转 ready + 输入恢复。首连/切换共用同一状态位。
 */
export type SessionViewPhase = "loading" | "ready";

/**
 * 向上分页状态（AD-1）：hasMore=false 禁用加载更早（不再发命令）。
 * v0.2（T3.2）：total = 快照 totalEntries（「已载 N / M」胶囊的分母；
 * null = 旧快照未携带 → 不渲染胶囊）；paged = 曾有更早历史可载（胶囊
 * 可见性判据：加载尽后保留禁用态胶囊，从未有则不渲染）。
 */
export interface HistoryPaging {
  hasMore: boolean;
  /** 下一页游标（= 快照 tailStartCursor / 上一页 nextCursor）；null = 已含全部 */
  nextCursor: string | null;
  /** 在途分页请求（loading 中不重复触发） */
  loading: boolean;
  /** 快照 totalEntries（分页胶囊分母；null = 未携带（v0/v0.1 旧快照兼容）） */
  total: number | null;
  /** 曾有更早历史（P-1s 分页胶囊可见性：加载尽保留禁用态） */
  paged: boolean;
}

/**
 * 降级时刻「活跃期已见」游标（未读存量对账锚）：
 * 降级（切走/新建草稿）后、daemon 降档生效前的竞态窗口内，该会话 full 档
 * 推送的存量帧（轮次收尾/伴随事件）会晚到——其锚（entry id / turnId）若
 * 命中本游标，即为用户活跃期已见内容，不计未读。list 直接播种的后台会话
 * = 空游标（从未活跃过，保守全计）。
 */
export interface BackgroundSeenCursor {
  /** entries 全量装载窗口 id + 流式中 messageId + 实例流式 messageId
   *  （D-2：与最终 entry id 同源）；Set 承载（M35：O(1) 存量对账） */
  entryIds: ReadonlySet<string>;
  /** 降级时进行中的轮次 id（turn.completed 已消费后为 null——无锚可免，保守计） */
  turnId: string | null;
}

/**
 * 后台会话轻量 store（AD-3 §3.4：标题/运行态徽标/未读，**不存 entries**——
 * 类型级机械判据：键集恰为轻量六字段，无 entries/channelStreams）。
 * 数据源：session.list/list_changed 元数据 + 该会话事件帧驱动（未读 +1、
 * runState 投影）；切回该会话时移除（转活跃完整 store，未读随之消解）。
 */
export interface BackgroundSessionState {
  sessionId: string;
  title: string;
  /** 运行态徽标三态（SessionMeta.runState 同源） */
  runState: "idle" | "streaming" | "subagent_running";
  /** epoch ms（session.list/list_changed 元数据同源） */
  lastActivityAt: number;
  /** 未读计数：白名单 3 类帧且存量对账未命中才 +1（frame.ts consumeBackground） */
  unread: number;
  /** 降级时刻已见游标（存量对账；list 播种 = 空游标） */
  seen: BackgroundSeenCursor;
}

/**
 * store 拓扑根（AD-3 §3.4）：活跃会话完整 store + 后台会话轻量 store +
 * 会话清单数据面（session.list.result / session.list_changed 维护）。
 * 帧经 dispatcher（dispatcher/frame.ts dispatchFrame）按信封 sessionId 路由。
 */
export interface TopologyState {
  /** 活跃会话完整 store（现 SessionState 全量） */
  active: SessionState;
  /** 后台会话轻量 store（sessionId → 轻量态；不含活跃会话） */
  background: Record<string, BackgroundSessionState>;
  /** 会话清单（按 lastActivityAt 降序；T3.2 侧栏数据面） */
  list: SessionMeta[];
  /** 模型/厂商全局配置面（model/auth 结果帧拓扑级消费；T3.3 P-3/P-4 数据源） */
  modelConfig: ModelConfigState;
  /** 智能体配置失效面（agent.config.changed 拓扑级消费；M6 T4 智能体页
   *  失效重拉触发：每广播 revision +1，页面 effect 观测变更重拉 list）。
   *  P1 T4 扩 slots 槽位轻量读面（草稿徽标链/刻度基准第二级回退）：
   *  list.result 全量覆盖；null = 未拉取（provider 连接就绪拉一次 +
   *  revision 失效重拉）。 */
  agentConfig: { revision: number; slots: Record<string, AgentConfigSlot> | null };
  /** CDP 连接状态面（web 族拓扑级消费；T4 联网状态图标数据源：
   *  web.status.result 启动查询回执 + web.status.changed 四时机广播写入；
   *  null = 未收到任何状态帧（首连前，图标灰态）） */
  webStatus: WebStatusPayload | null;
  /** 会话切走时刻的输入草稿暂存（per-session 输入框保留批：内存态——刷新/
   *  重启即失不落盘；demote 时写入/空串清条目，切换回填时取出即删——map
   *  恒只含后台会话的最后草稿快照，在场会话单一数据源在活跃 store.draft） */
  sessionDrafts: Map<string, string>;
}

/**
 * provider 连通徽标四态（review.md §6 状态模型：互斥）。
 * verifying 为前端 in-flight 态（auth.verify 结果帧到达即转 ok/fail）；
 * unverified/ok/fail 由帧驱动（auth.list / auth.verify.result）。
 */
export type VerifyBadgeState = "unverified" | "verifying" | "ok" | "fail";

/** 单 provider 凭据状态（auth.list.result 行 + 本地 verify 派生；P-4 列表行数据）。 */
export interface AuthProviderEntry {
  providerId: string;
  configured: boolean;
  /** 掩码（如 `····7f3a`；daemon 权威） */
  keyMasked?: string;
  /** 连通徽标四态（互斥单值） */
  verifyStatus: VerifyBadgeState;
  /** ok 态延迟（ms；auth.verify.result） */
  latencyMs?: number;
  /** fail 态原因（auth.verify.result；如 `401 · key 无效`） */
  failReason?: string;
  /** 当前凭据类型（订阅登录批；缺省 = 未配置） */
  credentialType?: AuthCredentialType;
  /** OAuth 订阅登录可用面（存在 = 显示订阅登录按钮） */
  oauth?: { loginLabel: string; isSubscription: boolean; expires?: number };
}

/**
 * 登录流程状态（订阅登录批）：单登录卡不变式（UI 串行——同时最多一个）。
 * notify = 最近一次过程事件（auth_url/device_code/progress/info）；
 * prompt = 挂起回填（submit → auth.respond；null = 无挂起）。
 */
export interface AuthLoginFlowState {
  providerId: string;
  loginType: AuthCredentialType;
  notify?: AuthNotifyPayload;
  prompt?: { requestId: string; prompt: AuthPromptPayload };
}

/** 目录快照（model.catalog / model.catalog_refresh 结果面）。 */
export interface ModelCatalogState {
  models: CatalogModel[];
  /** 上次远端核对（epoch ms；0 = 无 overlay 历史） */
  refreshedAt: number;
  source: "cache" | "builtin" | "remote";
  /** 刷新降级说明（仅 catalog_refresh 携带；空 = 全部成功） */
  degraded: string[];
}

/**
 * 模型/厂商全局配置面（channel="model" 结果帧拓扑级消费者维护；T3.3）。
 *
 * 结果帧 payload 无 providerId 回携（契约 C §2.2）——归属经 in-flight 单值
 * 锁定（UI 串行化：同类 in-flight 期间其余入口禁用），stale 帧丢弃。
 */
export interface ModelConfigState {
  /** 目录快照（null = 未请求；P-3 打开 / P-4 进入时拉取） */
  catalog: ModelCatalogState | null;
  /** 全局默认模型（"" = 未请求；model.get_default / set_default 乐观同步） */
  defaultModel: string;
  /** 全局默认推理强度（R7 全局兜底批；null = 未配置；get_default 随行 + set_thinking_default 乐观同步） */
  defaultThinking: string | null;
  /** provider 凭据行（auth.list 整体替换 + verify/set_key/delete_key 增量） */
  auth: Record<string, AuthProviderEntry>;
  /** auth.list 首批到达标记（T5.3：P-3 可用性过滤在首批到达前不生效，
   *  避免菜单开启瞬间误闪零可用空态） */
  authLoaded: boolean;
  /** auth.verify in-flight（结果帧归属锁定；串行单值） */
  verifyInflight: string | null;
  /** auth.set_key in-flight（同上） */
  setKeyInflight: string | null;
  /** auth.delete_key in-flight（同上） */
  deleteKeyInflight: string | null;
  /** 登录流程（订阅登录批；null = 无进行中——单登录卡不变式） */
  login: AuthLoginFlowState | null;
  /** 登录成功终态（成功 toast 一次性消费；失败交代走 writeError 既有通道） */
  loginSucceeded: { providerId: string } | null;
  /** auth.logout in-flight（结果帧收口；串行单值） */
  logoutInflight: string | null;
  /** model.set_default 乐观值回执锁定（result.previous 到达即清） */
  setDefaultInflight: string | null;
  /** 目录强制刷新 in-flight（按钮转动反馈；catalog_refresh.result 到达即清） */
  catalogRefreshing: boolean;
  /** 写面失败交代（F5 批：connection.error 清在途后置位，页面 err toast 一次性
   *  消费——spawnToast/killToast 先例；ts = 帧到达时刻，供效应去重） */
  writeError: { message: string; ts: number } | null;
  /** 压缩参数配置（null = 未请求；config.get/set_compaction 帧驱动） */
  compaction: CompactionConfigState | null;
  /** SubAgent 调度预算（null = 未请求；config.get/set_scheduling 帧驱动，config 瘦身批） */
  scheduling: SchedulingConfigState | null;
  /** WS 端口配置（null = 未请求；config.get/set_port 帧驱动，config 瘦身批） */
  port: PortConfigState | null;
  /** 沙箱开关（null = 未请求；config.get/set_sandbox 帧驱动，沙箱开关批） */
  sandbox: SandboxConfigState | null;
  /** 图片治理三配置（null = 未请求；config.get/set_image 帧驱动，图片治理批 + 图片上下文生命周期治理批） */
  image: ImageConfigView | null;
  /** 总结配置（null = 未请求；config.get/set_summary 帧驱动，总结器独立化批①） */
  summary: SummaryConfigState | null;
  /** 知识库配置（null = 未请求；config.get/set_kg 帧驱动，批2 WP-C「知识库」配置组） */
  kg: KgConfigState | null;
  /** ASR/TTS 模型配置（null = 未请求；config.get/set_voice_models 帧驱动，模型配置接入 P0） */
  voiceModels: VoiceModelConfigState | null;
  /** 生图渠道配置（null = 未请求；config.get/set_imagegen 帧驱动，多渠道生图批 v1） */
  imageGen: ImageGenConfigState | null;
  /** 生图渠道 verify 回执态（渠道 id → 最近结果；config.verify_imagegen 帧驱动，凭证派生批 v2） */
  imageGenVerify: Record<string, ImageGenVerifyState>;
  /** 网络代理现态（null = 未请求；config.get/set_proxy 帧驱动，网络代理批） */
  proxy: ProxyConfigState | null;
  /** config.set_proxy 在途（结果帧/错误/断连三面清位；不开乐观态——回执驱动） */
  proxyInflight: boolean;
  /** 「已保存」反馈位（仅 config.set_proxy.result 置位；读回执与断连不置） */
  proxySaved: boolean;
}

/** 压缩参数配置（token 绝对值；与协议 config.*.result payload 同构）。 */
export interface CompactionConfigState {
  reserveTokens: number;
  keepRecentTokens: number;
}

/** 图片治理三配置（与协议 config.get/set_image.result payload 同构）。 */
export interface ImageConfigView {
  downscaleEnabled: boolean;
  historyImageMaxTurns: number;
  restoreImageCount: number;
}

/** SubAgent 调度预算（与协议 payload 同构）。 */
export interface SchedulingConfigState {
  maxConcurrent: number;
  maxQueued: number;
}

/** WS 端口配置（get_port.result 三态：实际/存储/argv 覆盖）。 */
export interface PortConfigState {
  effectivePort: number;
  storedPort: number | null;
  overriddenByArgv: boolean;
}

/** 沙箱开关（与协议 payload 同构；enabled/extraRoots 新会话/新任务生效，autoApprove 立即生效）。 */
export interface SandboxConfigState {
  enabled: boolean;
  /** 额外可写根全局清单（缺省 []——旧 daemon 回执缺键的兑底）。 */
  extraRoots: string[];
  /** 提权申请自动通过（缺省 false——旧 daemon 回执缺键的兑底）。 */
  autoApprove: boolean;
}

/** 总结配置（与协议 SummaryConfigStatePayload 同构——summary.* 通用域：
 *  三产物开关/锚点节奏/总结模型 + 任务总结子功能；总结器独立化批①）。 */
export interface SummaryConfigState {
  enabled: boolean;
  everyTurns: number;
  model: string | null;
  task: { enabled: boolean; model: string | null };
}

/** 知识库配置（与协议 KgConfigStatePayload 同构——查重阈值生效对；
 *  回执恒回生效值（读面裁决后），批2 WP-C「知识库」配置组）。 */
export interface KgConfigState {
  similarityWarn: number;
  similarityDup: number;
}

/** 网络代理现态（直接复用协议 ProxyConfigStatePayload——禁平行协议定义；
 *  get/set 回执同形：enabled + url，loopback 目标与未启用态不经代理）。 */
export type ProxyConfigState = ProxyConfigStatePayload;

/** 生图渠道配置（与协议 ImageGenConfigStatePayload 同构；defaultChannel 空串 =
 *  自动（注册序取首个可用）；模型字段空串 = 渠道内置默认；discovered =
 *  verify 动态发现清单；多渠道生图批 v1 + 凭证派生批 v2）。 */
export interface ImageGenConfigState {
  defaultChannel: string;
  openaiModel: string;
  googleModel: string;
  discovered: Record<string, { models: readonly string[]; fetchedAt: number }>;
}

/** 生图渠道 verify 回执态（渠道 id → 最近一次验证结果；凭证派生批 v2）。 */
export interface ImageGenVerifyState {
  ok: boolean;
  reason?: string;
  models?: string[];
  enumerable: boolean;
  note?: string;
  at: number;
}

/** ASR/TTS 模型配置（与协议 VoiceModelConfigStatePayload 同构；5 槽位全量
 *  生效态含默认值填充；模型配置接入 P0）。 */
export interface VoiceModelConfigState {
  sttModel: string;
  sttSiliconflowModel: string;
  sttRealtimeModel: string;
  ttsModel: string;
  ttsStreamModel: string;
}

/** 初始配置面（未请求态；数据由命令结果帧驱动填充）。 */
export function createInitialModelConfigState(): ModelConfigState {
  return {
    catalog: null,
    defaultModel: "",
    defaultThinking: null,
    auth: {},
    authLoaded: false,
    verifyInflight: null,
    setKeyInflight: null,
    deleteKeyInflight: null,
    login: null,
    loginSucceeded: null,
    logoutInflight: null,
    setDefaultInflight: null,
    catalogRefreshing: false,
    writeError: null,
    compaction: null,
    scheduling: null,
    port: null,
    sandbox: null,
  image: null,
    summary: null,
    kg: null,
    voiceModels: null,
    imageGen: null,
    imageGenVerify: {},
    proxy: null,
    proxyInflight: false,
    proxySaved: false,
  };
}

// ── v0.1 per-instance channel（P-2 抽屉单一时间线；T4.3）────────

/** lifecycle 行键（视图映射 drawer.lc.* 词条；reducer 不持渲染文本）。 */
export type ChannelLcKey = "spawned" | "modelResolved" | "stalled" | "crashed" | "terminated";

/**
 * channel 条目物种（F1.2 五物种）：lifecycle 行 / SA 消息 / steer 注入标记 /
 * thinking 完成块 / 工具卡 / closure 卡。纯投影（agent.* 事件族 + 通道事件
 * instanceId 分流 + 快照重建），视图零权威；seq 单调递增（React key / 到达序）。
 */
export type ChannelItem =
  | {
      kind: "lifecycle";
      seq: number;
      lc: ChannelLcKey;
      tone: "info" | "warn" | "err";
      /** 事件到达时间（调用方注入，重放确定性；快照重建行无 → 视图省略时间戳） */
      ts?: number;
      /** modelResolved：解析值（声明值或继承的会话模型）与槽位来源 */
      model?: string;
      slot?: "declared" | "inherited";
      /** stalled：idle 毫秒（视图 formatDuration 消费） */
      idleMs?: number;
      /** crashed：daemon error 原文透传（领域数据） */
      error?: string;
    }
  | { kind: "message"; seq: number; text: string; ts?: number }
  | { kind: "steer"; seq: number; text: string; ts?: number }
  /** 定向 steer 标记（CL-3，契约 v0.3 §3.2 Q-3a 抽屉侧投影）：user+isSteer
   *  且 instanceId=本实例的干预条目——与时间轴侧同物种（violet 细条 +
   *  「steer → {target}」chip + 正文）；target = 归属实例（= 本 channel）。
   *  id（快照合并去重批）：daemon 落盘条目权威 entryId——本地 echo 无此位，
   *  steer.queued 定向对账时补入（channelItemIdentity id 优先）；断连窄窗口
   *  内未及对账的 echo 行由 mergeChannelItems 同 text+target 吸收。 */
  | { kind: "steer-directed"; seq: number; text: string; ts?: number; target: string; id?: string }
  | { kind: "thinking-entry"; seq: number; entry: ThinkingEntryDto }
  | { kind: "tool"; seq: number; entry: ToolCallEntryDto }
  | { kind: "closure"; seq: number; closure: ClosureDto };

/** channel 流式消息中间态（SubAgent assistant delta 镜像；完成即清，不落盘语义）。 */
export interface ChannelStream {
  messageId: string;
  text: string;
}

/**
 * 会话 thinking 档切片（thinking 批①③，AD-4；T2.1）：覆盖意图（override）与
 * 引擎按当前模型能力解析的生效档（effective）双位分离（F1.3 意图/生效分离）。
 * 权威来源 = thinking.changed 广播 + 快照 thinking 读面；UI 只消费不解析
 * （换模重解析归 daemon 引擎侧，前端零过滤逻辑）。
 */
export interface ThinkingSlice {
  /** 会话覆盖意图（用户拖到的档）；null = 无覆盖 */
  override: string | null;
  /** 引擎解析的生效档；null = 全链不支持（不传参，provider 默认） */
  effective: string | null;
}

/** agent 槽位轻量读值（P1 T4 草稿回退链第二级；数据源 = agent.config 族
 *  结果帧，consumers/agent-config.ts 提升为拓扑级——不新建第三条平行配置
 *  读面）。null = 槽位未设（未配置，回退链继续向下）。 */
export interface AgentConfigSlot {
  /** profile.model 槽位现值（未设 = null） */
  model: string | null;
  /** profile.thinking 槽位现值（未设 = null） */
  thinking: string | null;
}

export interface SessionState {
  /** 连接态（SM-1 四态互斥） */
  conn: ConnState;
  /** 当前重连尝试次数（横幅「第 n 次尝试」） */
  connAttempts: number;
  /** error 态失败卡数据（gave-up 时由客户端填入真实错误信息） */
  connError: { message: string; attempts: number } | null;
  /**
   * daemon 新鲜度（stale-indicator 批，§17.15）：welcome 携带的 daemon
   * 进程启动时刻 + 源码新鲜度自检（连接级字段——切换/新建草稿保留，
   * 同一 WS 不重握手）。null = 未携带（旧 daemon / 打包态，按新鲜处理）。
   * stale=true → 顶栏连接状态区琥珀 chip「daemon 代码已更新，建议重启」。
   */
  daemonFreshness: DaemonFreshnessDto | null;
  /** 引擎/模型调用失败（终验热修：engine.error 帧 → 聊天流错误卡片；
   *  瞬态不落盘——新轮开始即清；持久事实在 daemon 日志与领域事件流） */
  engineError: { message: string } | null;
  /**
   * 挂起的提权执行申请（permission_request 批：ask.started 帧 → 会话底部问答卡
   * 「命令 + 理由 + 倒计时 + 批准/拒绝」；ask.resolved 帧或快照权威清除）。
   * 瞬态不落盘——重建权威 = 快照 pendingAsk 字段（重连/切换会话原位复活，
   * 倒计时按 expiresAt 剩余量续走）；daemon 侧 60s 机械超时是终裁，前端
   * 倒计时到零仅作展示置灰（resolved 帧必达收口）。
   */
  pendingAsk: PendingAskDto | null;
  /**
   * LLM 网络重试等待中（P2 ⑦ 网络重试批：engine.retrying 帧 → 聊天流
   * 状态卡「网络重试中（第 N/3 次，约 Xs 后）」）。瞬态不落盘——主线
   * 流恢复（chat.stream.delta）/ 最终失败（engine.error，换错误卡）/ 轮次
   * 终制即清；重试本体在 daemon 引擎层（退避 10/30/60s×3）。
   */
  engineRetrying: { attempt: number; totalAttempts: number; waitMs: number; message: string } | null;
  /**
   * 轮次 diff 状态切片（T3+T4 diff 批；diff.changed 广播帧驱动——consumers/diff）：
   * 载荷整体落切片（turnId/phase/adds/dels/fileCount）。瞬态不落盘——
   * daemon 侧内存态随轮滚动（开轮 cleared 帧 → null 清零重计；收轮 frozen
   * 定格灰态）；重启丢失/快照不携带 = 如实呈现无记录（初始 null）。
   * 两 chip 口径（已裁）：只有 +N/−N 两维，无第三统计。
   */
  diff: DiffChangedPayload | null;
  /** 手动重试挂起（welcome 后 toast 走 retry 文案而非 restore） */
  pendingManualRetry: boolean;
  /** 是否曾连接成功过（区分首连与重连：仅重连触发恢复 toast） */
  hasConnected: boolean;
  /** welcome/snapshot 待填的 toast 类型（快照到达时取条数） */
  toastPending: "restore" | "retry" | null;
  /** 恢复 toast（一次性，UI 消费） */
  restoreToast: RestoreToast | null;
  sessionId: string | null;
  /**
   * 主实例 id（T10c kind 判别）：快照 instances kind=main 条目习得
   * （agent-<唯一串>；legacy 会话 = 字面 "main" 自闭合）。初始 = legacy
   * 字面（快照未达时 isMainChannel 判别退化 legacy 推断，与 daemon
   * 「会话未热加载退化 legacy 判别」同语义）；切换/新建重建 store 归零。
   */
  mainInstanceId: string;
  model: string;
  /**
   * 会话模式（P1 T4；mode-framework-p1 D3/D4）：草稿态 = 本地所选
   *（ui/set-draft-mode 唯一写入口，纯前端零 daemon 交互）；建会话后 =
   * 快照/welcome 回带的定格值（只读收权，无第二条写路径——锁定语义 =
   * 结构不可能）。初始 DEFAULT_MODE_ID；new draft / 切换会话重建时重置。
   */
  mode: string;
  /**
   * 会话主 agent（mainAgent 绑定批；与 mode 同构的定格语义）：草稿态 =
   * 本地所选（ui/set-draft-main-agent 唯一写入口，纯前端零 daemon 交互）；
   * 建会话后 = 快照/welcome 回带的定格值（只读收权）。初始
   * DEFAULT_MAIN_AGENT；new draft / 切换会话重建时重置。
   */
  mainAgent: string;
  /** 会话 thinking 档切片（thinking 批；广播 + 快照驱动，纯投影） */
  thinking: ThinkingSlice;
  agentState: AgentStateDto;
  /**
   * 进行中轮次 id（chat.turn.started 写入 / turn.completed 清空）：后台未读
   * 游标对账锚（demote 时入 background.seen.turnId）。快照 spread 保留——
   * 重连恢复 open turn 同 id 续跑恰好对上；loading 重建归零。
   */
  currentTurnId: string | null;
  /** 会话投影（daemon 权威；快照整体替换 + 增量事件 upsert） */
  entries: EntryDto[];
  streaming: StreamingState | null;
  /** 输入草稿（纯 UI 态；跨连接态保留，发送成功才清空） */
  draft: string;
  /**
   * 图片附件草稿（T9 图片上行，纯 UI 态）：base64 data URL 数组（≤4 张，
   * 上限预检在 Composer 侧）；随 ui/send 一起消费清空；生成中不可新增
   * （steer 带图非目标）。
   */
  attachments: string[];
  /**
   * chat.send 在途快照（零静默丢消息批）：ui/send（turn）发送成功即置位
   * ——daemon 拒绝回执（connection.error 归因 chat.send，conn 消费者）恢复
   * 草稿/附件的依据；chat.message.completed（user）到达 = 已接受，清位。
   * 单值单飞：连续发送后一条覆盖前一条（覆盖窗口内前条失败不恢复文本，
   * 附件恢复面同快照——低概率取舍，宁少恢复不误覆盖新输入）。
   * clientId（turn-echo 批）：本地 echo 条目 id——拒绝回执时据此从 entries 移除
   * echo（气泡收回）；对账成功（message.completed/快照）清位。旧 action 不携带
   * = undefined（无 echo 可移，恢复面不变）。
   */
  pendingSend: { text: string; images: string[]; ts: number; clientId?: string } | null;
  /** chat.send 失败交代（零静默丢消息批；connection.error 归因 chat.send 置位；
   * Composer toast 一次性消费——ui/consume-send-error 清位） */
  sendError: { message: string; ts: number } | null;
  /** 本地 steer echo 序号（确定性 id，保证重放幂等） */
  nextLocalSeq: number;
  /** steer 队列坞（drain 落盘语义：queued 期间的可观测面——本地 echo与
   *  daemon steer.queued 确认对账；steer.drained/快照重建移除；渲染归
   *  ChatStatusBar 状态行左槽 SteerQueueDock 行内形态） */
  steerQueue: SteerQueueDockItem[];
  /** SubAgent 卡片投影（agent.* 事件族 + 快照 instances；v0.1） */
  instances: InstanceCardState[];
  /** per-instance channel 单一时间线（P-2 抽屉消费；五物种；T4.3） */
  instanceChannels: Record<string, ChannelItem[]>;
  /** 原图按需槽（图片下行三级管线批）：entryId#index → 原图 dataURL（null = 库中
   *  无原图的回执哨兵——等待者立即 resolve null）。只在 lightbox 放大期有值（关闭
   *  即 release）；时间轴 entries 的 images 恒为缩略副本。 */
  originalImages: Record<string, string | null>;
  /** channel 流式消息中间态（实例 assistant delta 镜像；完成即清） */
  channelStreams: Record<string, ChannelStream>;
  /** channel 条目序号（单调递增；重放确定性） */
  nextChannelSeq: number;
  /** thinking 流式槽位（按 instanceId 累积；completed 落 Entry 并清槽；渲染归 T4.2） */
  thinkingStreams: Record<string, string>;
  /** 最近主线流式通道（T-glm-stream：GLM 同消息 thinking→正文连流，daemon
   *  thinking.completed 待 message_end 才发——phase 派生需按最近到达的 delta
   *  通道判段，不能只看槽位非空；快照重建重置 null，与 thinkingStreams 同生命周期） */
  lastStreamKind: "chat" | "thinking" | null;
  /** 账目投影（usage.recorded/快照驱动；流式中冻结；渲染归 T4.2） */
  usage: SessionUsageProjection;
  /**
   * per-turn 账目（轮末 token 用量显示面，additive）：turnId → 该轮
   * usage.recorded(source=turn) 入账累计。与 usage 投影同一事件流的挂载面
   * （AD-9③ 不双计——增量 = usage.recorded 携带 turnId 时记录；快照 =
   * usage.byTurn 重建，快照为权威整体替换）。气泡 meta 行按 entry.turnId
   * 查本表显示；无 turnId/无账目 = 不显示。缺省 = 空表。
   */
  turnUsage: Record<string, UsageDto>;
  /** spawn 秒回 toast（一次性，UI 消费） */
  spawnToast: SpawnToast | null;
  /** kill 到达 toast（一次性，UI 消费；agent.killed 终止链末端） */
  killToast: KillToast | null;
  /** 切换两阶段（P-1s）：loading 骨架 ↔ ready 互斥；快照到达即转 ready */
  view: SessionViewPhase;
  /**
   * 主会话工作台账（main-session plan 批）：plan 全行 + ledger 服务端计数
   * 摘要（双 null = 无台账——观察面条整条隐藏）。写面：session.plan.changed
   * 增量（consumers/plan）+ session.snapshot 恢复种子（additive——缺省保留
   * 现值，旧 daemon 兼容）。UI 消费 = chat 页工作台账条（WorkLedgerBar）。
   */
  plan: WorkItemDto[] | null;
  /** 台账计数摘要（与 plan 同源同 null 语义；服务端组装，前端零拼装）。 */
  ledger: TaskBatchLedgerDto | null;
  /**
   * SubAgent 实例工作台账分片（SubAgent 抽屉 plan 面）：instanceId →
   * plan 全行 + ledger 计数摘要（服务端组装，前端零拼装）。写面：
   * session.plan.changed payload.instanceId 路由增量（consumers/plan）+
   * 快照 instances[].plan 种子重建（consumers/snapshot）；无台账实例无键
   * （观察面条整条隐藏——与主会话 plan 双 null 同规，实例消亡随快照清理）。
   * UI 消费 = 抽屉 DrawerPlanBar。
   */
  instancePlans: Record<string, InstancePlanProjection>;
  /** 向上分页状态（AD-1；快照 tailStartCursor 初始化，loadHistory.result 推进） */
  history: HistoryPaging;
}

export type SessionAction =
  // ── 连接态（shared/api 客户端驱动；SM-1/2 转换矩阵）──
  /** 一次连接尝试开始（首连 attempt=1；自动重连递增） */
  | { type: "conn/connecting"; attempt: number }
  /** 已建立的连接意外断开（自动重连序列随后启动） */
  | { type: "conn/disconnected" }
  /** 自动重试耗尽 / 握手持续被拒（失败卡；等待手动重试） */
  | { type: "conn/gave-up"; message: string; attempts: number }
  /** 用户点击失败卡「重试连接」（error → connecting） */
  | { type: "conn/manual-retry" }
  // ── 协议事件（唯一领域数据来源）──
  | { type: "event"; event: EventEnvelope; ts?: number }
  // ── 纯 UI 态 ──
  | { type: "ui/set-draft"; text: string }
  /** 图片附件入草稿（T9）：追加（≤4 上限预检在组件侧，reducer 仅承载） */
  | { type: "ui/attach-images"; images: string[] }
  /** 移除第 index 张附件（T9；chips 移除钮） */
  | { type: "ui/remove-attachment"; index: number }
  /** 草稿模型本地暂存（T3，bug4）：仅 sessionId===null（草稿态）生效置
   *  state.model（徽标/首条 chat.send{draft:true, model} 数据源）；真实会话
   *  原样（防御——真实会话换模走 model.set 帧语义） */
  | { type: "ui/set-draft-model"; model: string }
  /** 草稿 thinking 档本地暂存（thinking 批，T2.1；draft-model 先例对齐）：
   *  仅 sessionId===null（草稿态）生效置 thinking 切片（override + effective
   *  乐观镜像——徽标即时反映；chat.send 零字段负断言（AD-4①）使覆盖无法随
   *  首条上送，转正由 provider 在快照建会话后补发 thinking.set）；真实会话
   *  原样（防御——真实会话选档走 thinking.set 帧语义） */
  | { type: "ui/set-draft-thinking"; level: string }
  /** 草稿模式切换（P1 T4；D3/D4 唯一写入口）：仅 sessionId===null（草稿态）
   *  生效置 mode + **丢弃本地 draft model/thinking 暂存**（会话将是新的，
   *  用户重选）；真实会话原样（防御——锁定语义 = 结构不可能，无 mode.set
   *  命令、无会话内切换路径） */
  | { type: "ui/set-draft-mode"; mode: string }
  | { type: "ui/set-draft-main-agent"; mainAgent: string }
  /** 发送提交（turn = chat.send / steer = chat.steer；ts 由调用方注入保证重放确定） */
  | { type: "ui/send"; text: string; mode: "turn" | "steer"; ts: number; images?: readonly string[]; clientId?: string }
  /** sendError 消费位（Composer toast 弹出后清；一次性语义） */
  | { type: "ui/consume-send-error" }
  /** 抽屉定向 steer 提交（CL-3）：本地 echo 双投影——主轴定向 entry（时间轴
   *  细条即时可见）+ 目标实例 channel steer-directed 标记（抽屉 feed 即时
   *  可见）；daemon steer.queued（信封 instanceId=目标）到达后对账 */
  | { type: "ui/steer-instance"; text: string; instanceId: string; ts: number }
  | { type: "ui/consume-restore-toast" }
  /** spawn toast 消费（ChatPage 渲染后置空；v0.1） */
  | { type: "ui/consume-spawn-toast" }
  /** kill toast 消费（ChatPage 渲染后置空；T4.3） */
  | { type: "ui/consume-kill-toast" }
  /** 原图槽释放（图片下行三级管线批）：lightbox 关闭即清——原图生命周期 =
   *  放大查看期，不常驻 store。 */
  | { type: "ui/release-original-image"; entryId: string; index: number }
  // ── v0.2 store 拓扑 action（T3.1；由 topologyReducer 承接）──
  /** 切换会话开始（provider 已发 unsubscribe 旧 + subscribe 新；旧活跃转轻量、
   *  目标尾窗重建 loading——P-1s 两阶段） */
  | { type: "session/switch-started"; sessionId: string }
  /** 新建草稿（F(1.2).1）：活跃会话转后台轻量照常执行，活跃 store 置空
   *  草稿态（sessionId=null + view=ready；provider 已发 unsubscribe 旧会话） */
  | { type: "session/new-draft" }
  /** 加载更早历史（H-2：唯一触发面 = 分页胶囊点击；hasMore 门控；provider 据此发 loadHistory 命令） */
  | { type: "ui/load-earlier" }
  // ── 模型/厂商配置 action（T3.3；UI 命令发送同刻 dispatch，终态由结果帧驱动）──
  /** 点击「测试连通」：目标 provider 置 verifying（先清旧 ok/fail）+ in-flight 锁定 */
  | { type: "model/verify-started"; providerId: string }
  /** key 弹层保存：in-flight 锁定（脱敏更新由 auth.set_key.result 驱动） */
  | { type: "model/set-key-started"; providerId: string }
  /** 删除二击确认：in-flight 锁定（转未配置由 auth.delete_key.result 驱动） */
  | { type: "model/delete-key-started"; providerId: string }
  /** 默认模型选择：乐观更新 defaultModel + in-flight（set_default.result 清） */
  | { type: "model/set-default-started"; model: string }
  | { type: "model/set-thinking-default-started"; level: string | null }
  /** send false 回滚（code-review M：未发出即复原乐观值——TR-168 消费纪律）。 */
  | { type: "model/set-thinking-default-aborted"; level: string | null }
  /** 刷新目录：置 catalogRefreshing（catalog_refresh.result 到达即清） */
  | { type: "model/catalog-refresh-started" }
  // ── F5 批：send 失败回滚族（TR-84——send 返回 false 即收口在途态，不假反馈）──
  /** catalog_refresh 未发出：回滚 catalogRefreshing */
  | { type: "model/catalog-refresh-aborted" }
  /** set_default 未发出：回滚乐观值（model = 发送前捕获的旧默认）+ 清锁定 */
  | { type: "model/set-default-aborted"; model: string }
  /** verify 未发出：清 in-flight + 恢复发送前捕获的凭据条目（prev undefined = 发送前无条目，删除） */
  | { type: "model/verify-aborted"; providerId: string; prev: AuthProviderEntry | undefined }
  /** set_key 未发出：清 in-flight */
  | { type: "model/set-key-aborted" }
  /** delete_key 未发出：清 in-flight */
  | { type: "model/delete-key-aborted" }
  // ── 订阅登录批（§17.39）：登录流/登出 in-flight（终态由结果帧驱动）──
  /** 订阅登录发起：登录卡展开（providerId + 登录类型；auth.prompt/notify 帧驱动过程） */
  | { type: "model/login-started"; providerId: string; loginType: AuthCredentialType }
  /** login 未发出：收口登录卡 */
  | { type: "model/login-aborted" }
  /** 登出发起：in-flight 锁定（auth.logout.result 收口） */
  | { type: "model/logout-started"; providerId: string }
  /** logout 未发出：清 in-flight */
  | { type: "model/logout-aborted" }
  // ── 网络代理批：config.set_proxy 在途/失败收口（结果帧驱动，无乐观态）──
  /** 代理保存发起（在途置位 + 清「已保存」；结果帧/错误/断连收口） */
  | { type: "model/proxy-save-started" }
  /** 代理保存未发出（send false）：清在途，不假「已保存」 */
  | { type: "model/proxy-save-aborted" }
  /** 写面失败 toast 消费（ModelsSettingsSection 渲染后置空 writeError） */
  | { type: "model/consume-error" }
  /** 登录成功终态消费（toast 弹出后清零） */
  | { type: "model/consume-login-success" };

/** 零账面（UsageDto 七字段全零）由 @helix/protocol projection 单源供出（上方
 *  re-export）；本文件不再持有平行定义。 */

export function createInitialSessionState(): SessionState {
  return {
    conn: "connecting",
    connAttempts: 1,
    connError: null,
    daemonFreshness: null,
    engineError: null,
    pendingAsk: null,
    pendingSend: null,
    sendError: null,
    engineRetrying: null,
    diff: null,
    pendingManualRetry: false,
    hasConnected: false,
    toastPending: null,
    restoreToast: null,
    sessionId: null,
    mainInstanceId: LEGACY_MAIN_INSTANCE_ID,
    model: "",
    mode: DEFAULT_MODE_ID,
    mainAgent: DEFAULT_MAIN_AGENT,
    thinking: { override: null, effective: null },
    agentState: "idle",
    currentTurnId: null,
    entries: [],
    streaming: null,
    draft: "",
    attachments: [],
    nextLocalSeq: 1,
    steerQueue: [],
    instances: [],
    instanceChannels: {},
    originalImages: {},
    channelStreams: {},
    nextChannelSeq: 1,
    thinkingStreams: {},
    lastStreamKind: null,
    usage: { total: ZERO_USAGE, compaction: ZERO_USAGE, byInstance: {}, ctxByInstance: {} },
    turnUsage: {},
    spawnToast: null,
    killToast: null,
    view: "loading",
    plan: null, // 主会话工作台账（main-session plan 批）：无台账基线（快照/plan.changed 写入）
    ledger: null,
    instancePlans: {}, // SubAgent 实例台账分片（抽屉 plan 面）：无键 = 无台账基线
    history: { hasMore: false, nextCursor: null, loading: false, total: null, paged: false },
  };
}

/** store 拓扑初始态（T3.1）：活跃完整 store（首连前 loading）+ 空后台/清单。 */
export function createInitialTopologyState(): TopologyState {
  return {
    active: createInitialSessionState(),
    background: {},
    list: [],
    modelConfig: createInitialModelConfigState(),
    agentConfig: { revision: 0, slots: null },
    webStatus: null,
    sessionDrafts: new Map(),
  };
}
