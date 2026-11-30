import type { SessionRepositoryPort, SessionMetadataRow } from "../ports/outbound/SessionRepositoryPort";
import type { ClockPort } from "../ports/outbound/ClockPort";
import type { DomainEvent } from "../../domain/events/DomainEvent";
import { Session } from "../../domain/session/Session";
import { isMainInstanceId } from "../../domain/agent/AgentInstance";
import type { ErrorCode } from "@helix/protocol";
import type { ToolCallRecordData } from "../../domain/tools/ToolCallRecord";
// 投影收敛：账本形状单源 @helix/protocol projection
import type { UsageLedgerData } from "@helix/protocol";
import { parseDataUrlImages } from "./images";
import { resolveModeId } from "./modes";
import { resolveMainAgentKind } from "./mainAgents";
import type { InstanceSnapshotEntry, SessionStateView } from "../ports/inbound/SessionPort";
import type { WorkItemData } from "../ports/outbound/WorkLedgerPort";
import type {
  SessionDirectoryPort,
  SessionListChange,
  SessionMetaView,
  SessionRunState,
} from "../ports/inbound/SessionDirectoryPort";
import type { ChatService } from "./ChatService";
import type { SessionProjection } from "./SessionProjection";
import type { SchedulerService } from "./scheduler/SchedulerService";
import type { RestoredDomainState } from "./RestoreService";
import type { TurnDiffState } from "./TurnDiffService";

/**
 * SessionRegistry —— 多会话容器（AD-4，architecture.md §4）。
 *
 * 【业务语义】daemon 内全部会话运行时的注册表：Map<sessionId, 会话运行时>。
 * - **懒加载**：冷会话（未在注册表）被 get/resolveTarget 触达时从 SQLite
 *   快照重建完整聚合（复用 RestoreService 面：快照 + 事件流重放），重建后
 *   行为与热会话等价；
 * - **空闲卸载**（G-5，默认 30min，ClockPort 计时/测试可缩短）：无活动且
 *   不在执行（主线 idle 且无活跃 SubAgent）的热会话移出注册表——快照已由
 *   write-through 落盘（卸载零丢失）；执行中会话不卸载；
 * - **草稿建会话**（契约 B §1.5 定稿）：首条用户消息建聚合——注册表登记
 *   热运行时（未落库），首事件 write-through 才 INSERT session_state；
 * - **内存草稿「不可见 + 转正」**（bug1/bug4 daemon 侧）：零条目热
 *   草稿（initialize 空库 / rotateCurrent 删空后 createFresh 的恒有当前
 *   会话）对外不可见——不进 listSessions 清单、createFresh 不写
 *   agent.instantiated（trace 查询面无幻影）；任何路径让零条目热会话获
 *   首个用户条目时经转正单点 promoteDraft 恰好一次：① 发布
 *   agent.instantiated；② 未广播过 list_changed{created} 则补广播
 *   （createdAnnounced 去重——draft 链的显式即知广播不双发）。
 * - **删除收口链**（顺序硬约束）：取消全部执行**完成** → 删库 → 注册表
 *   移除 → list_changed{deleted}。
 *
 * 【接线】组合根工厂化：会话相关件（Session 聚合 + ChatService 族 + 投影
 * 绑定 + 会话绑定引擎/工具）由容器注入的 buildRuntime 工厂按需创建（组合
 * 根外不 new 具体实现，AG 守护）；本服务只管生命周期编排。ChatService:
 * Session 1:1 与 write-through 机制不变（AD-4 取代边界）。
 *
 * 【事件消费】组合根把 fan-out 事件回灌 onDomainEvent（活动标记 + 运行态
 * 变化推 list_changed{state_changed}——去重：与上次广播态比较）；投影路由
 * 由组合根 closure 直连各运行时（projectionRouter）。
 */

/** 会话运行时（会话相关件整体：聚合编排 + 投影；组合根工厂产物）。 */
export interface SessionRuntime {
  readonly sessionId: string;
  readonly chatService: ChatService;
  readonly projection: SessionProjection;
  /**
   * 轮次级内存态 diff（T2 turn diff 数据链）：全内存零持久化——daemon
   * 重启/会话卸载即丢（冷态 runtime=undefined 天然无 diff）。会话级状态
   * 进 runtime 字段（TR-92 纪律：不开服务级 Map）；ChatService 轮次挂点
   * 与 executor env 写钩子均指向此状态（组合根 buildRuntime 闭包绑定）。
   */
  readonly diff: TurnDiffState;
}

/**
 * 单台账记录（H2.1：原六台账收敛——生命周期随 record 整体销毁，清理点 N→1）。
 * 六类状态（原 runtimes / lastActivityMs / lastBroadcastRunState / deleting /
 * unpromotedDrafts / createdAnnounced 平行台账）聚合为单一 record：
 * - delete / unload = record 整体销毁（sessions.delete 恰一次）；
 * - promoteDraft = 字段翻转（unpromotedDraft→false、createdAnnounced→true）。
 *
 * runtime = undefined 表示「冷删除占位」：库有行未热加载的会话删除进行中，
 * 承载 deleting 标记（原独立 deleting Set 的冷会话覆盖面——重复 delete 仍回
 * delete_in_progress）；删除链完成后 record 整体销毁，占位永不发展为完整
 * record。
 */
interface SessionRecord {
  readonly runtime: SessionRuntime | undefined;
  /** G-5 空闲卸载计时基线 + 清单排序数据源（原 lastActivityMs 台账）。 */
  lastActivityMs: number;
  /** state_changed 广播去重基线（原 lastBroadcastRunState 台账；undefined = 尚未建立）。 */
  lastBroadcastRunState: SessionRunState | undefined;
  /** 删除进行中（原 deleting Set；delete_in_progress 判定，finally 语义解除）。 */
  deleting: boolean;
  /** 未转正内存草稿（原 unpromotedDrafts Set；转正单点守卫）。 */
  unpromotedDraft: boolean;
  /** 已广播 list_changed{created}（原 createdAnnounced Set；补广播去重基线）。 */
  createdAnnounced: boolean;
}

/** buildRuntime 工厂入参（恢复产物或新建材料）。 */
export interface RuntimeMaterial {
  readonly session: Session;
  readonly toolCalls: readonly ToolCallRecordData[];
  readonly usage?: UsageLedgerData;
  /** thinking 覆盖恢复值（thinking 批③跨冷恢复；回放末值，缺省 = 无覆盖）。 */
  readonly thinkingOverride?: string;
  /**
   * 恢复路径图片预热缓存（图片双面分离批）：键 = 原 data URL，值 = 降采样
   * 副本——冷恢复重锚灌模型前的压缩面（DB images 已是 UI 原图）。doLoad
   * 经 deps.prewarmImages 生成注入；新建路径（createFresh）恒缺省。
   */
  readonly restoredImageCache?: ReadonlyMap<string, { mimeType: string; data: string }>;
}

export interface SessionRegistryDeps {
  readonly repository: SessionRepositoryPort;
  readonly clock: ClockPort;
  /** 全局调度器（多会话共用；实例归属/取消/恢复注入）。 */
  readonly scheduler: SchedulerService;
  /** 单会话恢复（容器闭包 RestoreService.restore）。 */
  readonly restore: (sessionId: string) => Promise<RestoredDomainState | undefined>;
  /** 会话运行时工厂（组合根：new ChatService/SessionProjection + 会话绑定引擎）。 */
  readonly buildRuntime: (material: RuntimeMaterial) => SessionRuntime;
  /**
   * 恢复路径图片降采样预热（图片双面分离批；组合根闭包 driven prewarm）：
   * doLoad async 上下文调用，产物经 material.restoredImageCache 传给同步
   * buildRuntime（装配链无 await 面——createFresh 同步防御路径不受波及）。
   * 缺省 = 无预热（重锚走 >2MB 保底跳过路径）。
   */
  readonly prewarmImages?: (
    toolCalls: readonly ToolCallRecordData[],
  ) => Promise<ReadonlyMap<string, { mimeType: string; data: string }>>;
  /** list_changed 广播出海（容器接 EventStream）。 */
  readonly onListChanged: (change: SessionListChange) => void;
  /** U1 护栏：会话卸载回调（写集合 manifest 清理——unloadIdle/unloadAll/delete 三点统一触发）。 */
  readonly onSessionUnload?: (sessionId: string) => void;
  /** 空闲卸载窗口 ms（G-5：默认 30min；测试经 ClockPort+短窗口验证）。 */
  readonly idleUnloadMs?: number;
  /** 卸载轮询间隔 ms（缺省 min(60s, idleUnloadMs/10)；测试注入小值）。 */
  readonly idlePollMs?: number;
  /** 删除等待主线 run 收口的超时 ms（缺省 5s；超时继续删——活跃被删不崩优先）。 */
  readonly settleTimeoutMs?: number;
  /** 日志（容器接 file logger；缺省静默）。 */
  readonly logger?: { info: (message: string) => void; warn: (message: string) => void };
  /**
   * 主会话工作台账读面（main-session plan 批）：快照组装附 plan 全行
   *（instanceId 维度 = sessionId）。缺省不携带（未接 plan 栈——旧装配兼容）。
   */
  readonly mainPlanOf?: (sessionId: string) => readonly WorkItemData[];
  /**
   * 实例工作台账读面（SubAgent 抽屉 plan 面，additive）：快照组装对
   * scheduler 实例附 plan 全行（键 = 实例 id——与 mainPlanOf 的键 =
   * sessionId 分流）。缺省不携带（未接读面——旧装配兼容）；零行不附
   *（DTO 缺省携带语义）。
   */
  readonly instancePlanOf?: (instanceId: string) => readonly WorkItemData[];
  /**
   * 未收口提权申请读面（permission_request 批）：快照组装附 pendingAsk
   *（重连/切换后 ask 卡片重建）。缺省不携带（未接 ask 栈——旧装配兼容）。
   */
  readonly pendingAskOf?: (sessionId: string) => SessionStateView["pendingAsk"];
}

/** 触发 runState 重算（list_changed{state_changed} 判定）的事件集。 */
const RUN_STATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "agent.state.changed",
  "agent.spawned",
  "agent.queued",
  "agent.started",
  "agent.completed",
  "agent.failed",
  "agent.killed",
]);

/** G-5 默认空闲卸载窗口（30 分钟）。 */
export const DEFAULT_IDLE_UNLOAD_MS = 30 * 60 * 1000;

/** 自动命名长度（契约 B §1.5：首条用户消息截 20 Unicode 码点）。 */
const TITLE_CODEPOINTS = 20;

/** 操作不存在的会话（subscribe / loadHistory / delete；契约 B §3 session.not_found）。 */
export class SessionNotFoundError extends Error {
  /** 错误码（additive）：值 = 既有回码，判别契约从 name 字符串改码匹配。 */
  readonly code: ErrorCode = "session.not_found";
  constructor(sessionId: string) {
    super(`会话 ${sessionId} 不存在`);
    this.name = "SessionNotFoundError";
  }
}

/** 同会话删除进行中（重复 delete 请求；契约 B §3 session.delete_in_progress）。 */
export class SessionDeleteInProgressError extends Error {
  /** 错误码（additive）：值 = 既有回码，判别契约从 name 字符串改码匹配。 */
  readonly code: ErrorCode = "session.delete_in_progress";
  constructor(sessionId: string) {
    super(`会话 ${sessionId} 删除进行中（重复请求）`);
    this.name = "SessionDeleteInProgressError";
  }
}

/** 标题推导（`[...msg].slice(0,20).join("")`——中文边界安全）。 */
export function deriveTitle(firstUserText: string | null): string {
  if (firstUserText === null) return "";
  return [...firstUserText].slice(0, TITLE_CODEPOINTS).join("");
}

export class SessionRegistry implements SessionDirectoryPort {
  /** 六台账收敛单台账（H2.1）：record 聚合六类状态（SessionRecord）——
   *  delete/unload = record 整体销毁、promoteDraft = 字段翻转，清理点 N→1。 */
  private readonly sessions = new Map<string, SessionRecord>();
  /** 冷会话懒加载在飞去重登记（M3：并发触达共享同一 restore promise；finally 摘除）。 */
  private readonly loading = new Map<string, Promise<SessionRuntime>>();
  private current: string | undefined;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private readonly idleUnloadMs: number;

  constructor(private readonly deps: SessionRegistryDeps) {
    this.idleUnloadMs = deps.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
    const poll = deps.idlePollMs ?? Math.min(60_000, Math.max(1, Math.floor(this.idleUnloadMs / 10)));
    this.monitor = setInterval(() => this.unloadIdle(), poll);
  }

  /** 停卸载监视定时器（daemon shutdown / 测试收尾；幂等）。 */
  stop(): void {
    if (this.monitor !== undefined) {
      clearInterval(this.monitor);
      this.monitor = undefined;
    }
  }

  // ── 启动装配（组合根调用一次） ────────────────────────────

  /**
   * 启动初始化：全部会话元数据可见（不热加载全部聚合——懒加载）；当前会话
   * = 最近活动会话（welcome/CLI 缺省路由目标），显式热加载保证同步读面
   * （SessionService.getSnapshot 兼容路径）。无持久化 → 新建空会话。
   */
  async initialize(): Promise<void> {
    const rows = await this.deps.repository.listSessionMetadata();
    if (rows.length === 0) {
      this.createFresh();
      return;
    }
    const latest = rows[0]!; // updatedAt DESC 首行 = 最近活动
    await this.load(latest.sessionId);
    this.deps.logger?.info(
      `已恢复会话 ${latest.sessionId}（全部会话 ${rows.length} 个元数据可见，懒加载）`,
    );
  }

  // ── SessionDirectoryPort 实现 ─────────────────────────────

  async listSessions(): Promise<readonly SessionMetaView[]> {
    const rows = await this.deps.repository.listSessionMetadata();
    const rowIds = new Set(rows.map((r) => r.sessionId)); // Set 判存（some 线扫 → O(1)，会话量大时热路径）
    const metas: SessionMetaView[] = rows.map((row) => this.metaFromRow(row));
    for (const [sessionId, record] of this.sessions) {
      const runtime = record.runtime;
      if (runtime === undefined) continue; // 冷删除占位不进清单（原不在 runtimes）
      if (rowIds.has(sessionId)) continue;
      // 零条目热草稿不可见（未落盘内存草稿不进清单——bug1 泄漏面封堵，
      // 与 sealAll 跳过零条目会话同哲学：空草稿自然消亡不污染清单）；
      // 有内容的热未落库会话仍合并（回归）。
      if (runtime.chatService.sessionView.isEmpty()) continue;
      metas.push(this.metaFromRuntime(runtime));
    }
    metas.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return metas;
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    if (this.isHot(sessionId)) return true;
    const ids = await this.deps.repository.listSessionIds();
    return ids.includes(sessionId);
  }

  async resolveTarget(sessionId: string | undefined): Promise<string> {
    if (sessionId === undefined || sessionId === null || sessionId === "") {
      return this.currentSessionId();
    }
    if (!this.isHot(sessionId)) {
      await this.load(sessionId); // 懒加载入口（不存在抛 SessionNotFoundError）
    }
    return sessionId;
  }

  async getSessionView(sessionId?: string): Promise<SessionStateView> {
    const target = sessionId ?? this.currentSessionId();
    const runtime = this.sessions.get(target)?.runtime ?? (await this.load(target));
    return this.buildView(runtime);
  }

  async startDraftSession(
    text: string,
    model?: string,
    images?: readonly string[],
    mode?: string,
    mainAgent?: string,
    clientId?: string,
  ): Promise<{ sessionId: string }> {
    // 图片附件建会话前同步校验（fire-and-forget sendMessage 前的早期
    // 报错面——超限/坏格式抛 ImageValidationError，零副作用不建会话；WS
    // handler 据 name 转 connection.error 点对点回执）
    if (images !== undefined && images.length > 0) parseDataUrlImages(images);
    // 转正复用：当前会话命中零条目热草稿且 mainAgent 与目标一致 → 直接
    // 转正复用（同 id，不裂变新会话；转正后不立刻新建下一个内存草稿——
    // 下一个由 initialize/rotateCurrent 等既有点懒建）；不一致或当前会话
    // 有内容 → createFresh 按目标构造（丢弃旧零条目热草稿——无成本，
    // 不可见自然消亡）。复用判据 = mainAgent（主实例装配类型——引擎
    // 装配/槽位键随它走；mode 单一 default 恒一致，P2 多模式激活后再并入）。
    const currentId = this.currentSessionId();
    const hotCurrent = this.sessions.get(currentId)?.runtime;
    const runtime =
      hotCurrent !== undefined &&
      hotCurrent.chatService.sessionView.isEmpty() &&
      resolveMainAgentKind(hotCurrent.chatService.sessionView.mainAgent) === resolveMainAgentKind(mainAgent)
        ? hotCurrent
        : this.createFresh(mode, { mainAgent });
    // 建会话广播（created）：title = 首条用户消息截断（此刻即知——不等落库）。
    // 时序硬约束：必须同步先于 sendMessage（前端先登记 pendingActivation 再收
    // 快照，推迟会产生快照被吞的竞态）；登记 createdAnnounced 使转正单点的
    // 补广播去重（不双发）。提到模型处理之前——异模型路径先转正
    // （promoteDraft）时其 created 补广播经 createdAnnounced 去重，title 仍取
    // 本处显式广播的首条消息截断（转正补广播此刻无条目可推导 title）。
    // 修复批①精化：复用命中显式标题会话（createTitledSession 建、已是一等
    // 可见会话）不重播 created——title 保持显式值不被首条消息派生覆盖；
    // createdAnnounced 置位使转正补广播同样静默。
    const announceRecord = this.requireRecord(runtime.sessionId);
    const hasExplicitTitle = runtime.chatService.sessionView.title !== undefined;
    announceRecord.createdAnnounced = true;
    if (!hasExplicitTitle) {
      this.deps.onListChanged({
        kind: "created",
        sessionId: runtime.sessionId,
        session: this.metaFromRuntime(runtime, deriveTitle(text)),
      });
    }
    // 建会话前用户选定模型（chat.send draft 链透传；引擎不支持等抛错
    // → warn 降级全局默认，不阻断首条消息）
    // （trace e2e 回归两根因）
    // ① 同模型短路——引擎观测值与选定一致（currentModel === model）→ 跳过
    //   setModel：零调用零事件（同模型值也发布 agent.model.changed[from===to]
    //   会产生无意义的「已切换」记录；只落在 draft 建会话路径，不改
    //   ChatService.setModel 全局语义/model.set 命令路径）；
    // ② 确需换模时先转正——setModel 之前显式 promoteDraft（unpromotedDraft
    //   标记守卫幂等，随后 sendMessage 首条目回调自然 no-op），保证事件次序
    //   = instantiated → model.changed → 首个用户条目。
    if (model !== undefined && runtime.chatService.currentModel !== model) {
      this.promoteDraft(runtime.sessionId);
      try {
        runtime.chatService.setModel(model);
      } catch (err) {
        this.deps.logger?.warn(
          `草稿会话 ${runtime.sessionId} 建会话前换模 ${model} 失败（降级全局默认）：${(err as Error).message}`,
        );
      }
    }
    // 首条消息发送（fire-and-forget）：首个里程碑事件（user entry）经投影
    // write-through INSERT session_state——「daemon 收首条消息才落库」。
    // 首个用户条目落聚合时经转正单点恰好一次发布 agent.instantiated。
    void runtime.chatService.sendMessage(text, images, undefined, { clientId }).catch((err) => {
      this.deps.logger?.warn(`草稿会话 ${runtime.sessionId} 首条消息发送失败：${(err as Error).message}`);
    });
    return { sessionId: runtime.sessionId };
  }

  /**
   * 显式建标题会话（修复批① 管家建会话死锁链）：走 createFresh 同一构造
   * 路径（同轨：SessionRegistry 热登记/buildRuntime 快照恢复全复用），但
   * **不发送任何消息、不点火引擎**——对照事故：createSession 调
   * startDraftSession(title) 把 title 当首条用户消息发送，触发完整幽灵
   * agent run（thinking+搜索工具）。
   *
   * 零条目可见性规则精化：现行「零条目热草稿不可见」保护的是自动懒建
   * 草稿（无标题无用户意图）；显式建标题会话是一等可见会话——**显式
   * 建立即 INSERT**（title 进 meta 列，非首条消息派生）；用户后续在该
   * 会话发首条消息走既有转正/promote 链（title 保留不覆盖：注册时
   * unpromotedDraft=true，首个用户条目回调恰好一次 publishInstantiated；
   * createdAnnounced=true 使补广播静默）。
   *
   * current 不轮换（M6 #2.4 用户交互面纪律）：管家建会话是后台动作，
   * 用户所在会话不变——切换由用户显式 subscribe。
   */
  async createTitledSession(title: string): Promise<{ sessionId: string }> {
    const trimmed = title.trim();
    if (trimmed === "") {
      throw new Error("会话标题不能为空（createTitledSession）");
    }
    const runtime = this.createFresh(undefined, { title: trimmed, keepCurrent: true });
    // 显式建立即落库（write-through save 幂等覆盖同形；后续首条消息的
    // 里程碑 write-through 会带同一 title 列重写，不丢不裂变）
    await this.deps.repository.save(runtime.chatService.persistedState);
    // 建会话广播（created）：title 显式即知；createdAnnounced 登记使转正
    // 单点补广播去重（不双发）
    this.requireRecord(runtime.sessionId).createdAnnounced = true;
    this.deps.onListChanged({
      kind: "created",
      sessionId: runtime.sessionId,
      session: this.metaFromRuntime(runtime, trimmed),
    });
    return { sessionId: runtime.sessionId };
  }

  async deleteSession(sessionId: string): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (existing?.deleting) throw new SessionDeleteInProgressError(sessionId);
    const hot = existing?.runtime;
    if (existing === undefined && !(await this.sessionExists(sessionId))) {
      throw new SessionNotFoundError(sessionId);
    }
    if (existing !== undefined) {
      existing.deleting = true;
    } else {
      // 冷会话删除（未热加载、库有行）：占位 record 承载 deleting 标记（原
      // 独立 deleting Set 的冷会话覆盖面——重复 delete 仍回 delete_in_progress）
      this.sessions.set(sessionId, {
        runtime: undefined,
        lastActivityMs: this.deps.clock.nowMs(),
        lastBroadcastRunState: undefined,
        deleting: true,
        unpromotedDraft: false,
        createdAnnounced: false,
      });
    }
    try {
      if (hot !== undefined) {
        // ① 取消链（顺序硬约束第一步）：主线 abort + 封口（stopped 终态——
        //    closure 注入丢弃/新输入拒收，防删除竞态复活）→ 等 run 收口完成
        // （捕获语义：whenSettled 等待调用时刻的在飞 run——abort/stop
        //    与等待发起同处一个同步块，activeRun 其间不可能变化，捕获点等价
        //    于「abort 前捕获」；窗口内新起飞的 run 不延长本删除等待）
        hot.chatService.abort();
        hot.chatService.stop();
        await withTimeout(
          hot.chatService.whenSettled(),
          this.deps.settleTimeoutMs ?? 5_000,
          (message) => this.deps.logger?.warn(message),
        );
      }
      // SubAgent 取消（同步收口：queued→cancelled / running→kill 完成）
      this.deps.scheduler.cancelSession(sessionId);
      // ② 删库（单写通道同会话仓 FIFO：①的收口写全部先落盘）
      await this.deps.repository.deleteSession(sessionId);
      // ③ 注册表移除：record 整体销毁（六类状态无残留——清理点 N→1 的单点）
      this.sessions.delete(sessionId);
      this.deps.onSessionUnload?.(sessionId);
      if (this.current === sessionId) {
        // 轮换失败不得吞掉删除广播（评审 low #57）：库已删、注册表已移除，
        // 前端会话清单不刷新会留下幽灵条目——轮换异常只 warn。
        try {
          await this.rotateCurrent();
        } catch (err) {
          this.deps.logger?.warn(`当前会话轮换失败（删除已生效，继续广播）：${(err as Error).message}`);
        }
      }
      // ④ 广播
      this.deps.onListChanged({ kind: "deleted", sessionId });
    } finally {
      // deleting 语义保持（原 finally 独走 Set 清理）：异常路径也解除标记；
      // 成功路径 record 已整体销毁，此处天然 no-op。
      // 冷会话失败路径（评审 low #58）：占位 record（runtime=undefined）是
      // 删除过程中的临时载体，删除失败后必须在册清理——否则占位行永驻
      // sessions Map（unloadIdle/清单面都跳过无 runtime 的行）。
      const record = this.sessions.get(sessionId);
      if (record !== undefined) {
        if (record.runtime === undefined) this.sessions.delete(sessionId);
        else record.deleting = false;
      }
    }
  }

  /**
   * 当前会话 id 观测（无副作用）：current 现值直读，缺席（initialize 前 /
   * 重绑卸载窗口）返回 undefined——**不**懒建草稿。事件 fan-out 等观测性
   * 判等面必须用本读面（TR-141 口径：current 轮换只在用户交互面——后台
   * 事件不得隐式建会话抢 current）；需要「恒有当前会话」不变式的会话面
   * 路径（resolveTarget/握手 getStatus 等）仍用 currentSessionId()。
   */
  peekCurrentSessionId(): string | undefined {
    return this.current;
  }

  /**
   * 热会话运行时直读（会话总结器批①：SessionSummaryService 取聚合/ChatService
   * 演进面；观测性读面——无副作用，冷会话/已删除/未加载 → undefined，
   * 不触懒加载）。锚点事件必热（turn 完成只发生在热会话），冷返回安全。
   */
  peekHotRuntime(sessionId: string): SessionRuntime | undefined {
    return this.sessions.get(sessionId)?.runtime;
  }

  /**
   * 演进主题变更广播（动态主题批）：复用 list_changed{state_changed}
   * 出海（metaFromRuntime 的 title 已含新 topic——displayTitle 单源），
   * shell 会话列表实时刷；冷会话跳过（无运行时可观测面，与
   * broadcastRunStateIfChanged 同口径；不去重——主题变更必发）。
   */
  announceTopicChanged(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (record?.runtime === undefined) return;
    this.deps.onListChanged({ kind: "state_changed", sessionId, session: this.metaFromRuntime(record.runtime) });
  }

  currentSessionId(): string {
    if (this.current === undefined) {
      // initialize 前的防御：daemon 存续期恒有当前会话
      this.createFresh();
    }
    return this.current!;
  }

  // ── 组合根接线面（非 SessionDirectoryPort：内部编排） ──────

  /** 热运行时只读观测（组合根装配 SessionService/ChatRouter；不存在 undefined）。 */
  peek(sessionId: string): SessionRuntime | undefined {
    return this.sessions.get(sessionId)?.runtime;
  }

  /**
   * 全部热会话运行时快照（kind 变更→刷新活跃 runtime 的遍历入口，
   * 组合根 refreshAssembly 消费；均为主会话型——SubAgent 实例是独立子进程
   * （spawn 时刻定格，代际生效，不在本注册表）。供 WS 命令复用。
   */
  hotRuntimes(): readonly SessionRuntime[] {
    return [...this.sessions.values()].flatMap((record) =>
      record.runtime === undefined ? [] : [record.runtime],
    );
  }

  /** 当前会话热运行时（SessionService 同步读面；不存在抛——调用方保证热）。 */
  currentRuntime(): SessionRuntime {
    const rt = this.sessions.get(this.currentSessionId())?.runtime;
    if (rt === undefined) {
      throw new Error(
        `当前会话 ${this.currentSessionId()} 未在注册表（懒加载走 getSessionView/resolveTarget 异步面）`,
      );
    }
    return rt;
  }

  /** 当前会话快照视图（同步读面；冷会话抛错——异步读面走 getSessionView）。 */
  currentView(): SessionStateView {
    return this.buildView(this.currentRuntime());
  }

  /** 懒加载入口（热即返；冷则恢复重建）。 */
  async get(sessionId: string): Promise<SessionRuntime> {
    return this.sessions.get(sessionId)?.runtime ?? this.load(sessionId);
  }

  /** fan-out 事件回灌（组合根接线）：活动标记 + runState 变化广播（去重）。 */
  onDomainEvent(event: DomainEvent): void {
    this.touch(event.sessionId);
    if (RUN_STATE_EVENT_TYPES.has(event.type)) {
      this.broadcastRunStateIfChanged(event.sessionId);
    }
  }

  /** 流式 delta 活动标记（不触 runState 重算——中间态不改运行态词汇）。 */
  touchActivity(sessionId: string | undefined): void {
    if (sessionId !== undefined) this.touch(sessionId);
  }

  /** 投影路由（组合根 closure）：事件 → 归属会话运行时的投影消费者。 */
  projectEvent(event: DomainEvent): void {
    this.sessions.get(event.sessionId)?.runtime?.projection.publish(event);
  }

  /**
   * 主实例判别（kind 判别的会话上下文挂载点，T10a）：id === 该会话主实例 id，
   * 或 legacy "main"（历史行只读兼容），或缺省。fan-out 持久化目标
   * （agent_kind 判别）/EventStream（engine.error 抑制判别）经本面查询；
   * 会话未热加载时退化 legacy 判别（事件只自热运行时发布，结构性可达面窄）。
   */
  isMainInstance(sessionId: string, instanceId: string | undefined): boolean {
    if (instanceId === undefined) return true;
    const mainId = this.sessions.get(sessionId)?.runtime?.chatService.sessionView.mainInstanceId;
    return mainId === undefined ? instanceId === "main" : isMainInstanceId(instanceId, mainId);
  }

  /** 优雅停机：全部热会话封口（stopped 里程碑落盘；空草稿不封——零条目
   *  会话无里程碑可落，「首条消息才落库」哲学下自然消亡，不污染清单）。 */
  sealAll(): void {
    for (const record of this.sessions.values()) {
      const runtime = record.runtime;
      if (runtime === undefined) continue; // 冷删除占位不封口
      if (runtime.chatService.sessionView.isEmpty()) continue;
      runtime.chatService.stop();
    }
  }

  /**
   * 重绑卸载全部现有会话（W4 债清偿：workspace 换绑时旧会话 executor 闭包
   * 持已 dispose 的旧栈——回旧会话用 kg/edit 族工具会打到死栈；卸载后回访
   * 经懒加载按新栈重建，快照已 write-through 落盘零丢失）。卸载语义同空闲
   * 卸载（G-5：record 整体销毁；零条目热草稿随销毁自然消亡不污染清单），
   * 但由重绑方调用（F2 门禁保证重绑时刻恒 idle——执行中/删除中记录防御性
   * 跳过而非强卸）。current 置空：下一次 currentSessionId() 懒建新草稿
   * （按新栈构建）。
   */
  unloadAll(): void {
    for (const [sessionId, record] of this.sessions) {
      if (record.deleting) continue; // 删除链进行中不卸载（含冷删除占位，防删除竞态）
      const runtime = record.runtime;
      if (runtime === undefined) continue; // 占位防御（deleting 已判，类型收窄双保险）
      if (runtime.chatService.agentState !== "idle") continue; // 执行中防御（F2 门禁前提破坏容错）
      if (this.deps.scheduler.hasActiveInstances(sessionId)) continue; // SubAgent 活跃防御
      this.sessions.delete(sessionId);
      this.deps.onSessionUnload?.(sessionId);
    }
    this.current = undefined;
    this.deps.logger?.info("workspace 重绑：现有会话已全部卸载（回访懒加载按新栈重建）");
  }

  // ── 内部 ─────────────────────────────────────────────────

  /** 热判定（原 runtimes.has 口径；冷删除占位不算热——record 在册但 runtime 缺位）。 */
  private isHot(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.runtime !== undefined;
  }

  /** 台账记录必在读取（调用方保证已 register 完整 record；防御抛错）。 */
  private requireRecord(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (record === undefined) {
      throw new Error(`会话 ${sessionId} 不在注册表（requireRecord 防御）`);
    }
    return record;
  }

  private touch(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (record !== undefined) record.lastActivityMs = this.deps.clock.nowMs();
    // current 不随 touch 轮换（code-review M6 #2.4 守卫）：本面经
    // onDomainEvent/touchActivity 由**任意会话**的领域事件/流式 delta 触发
    // ——后台会话（SubAgent 归属会话、在飞后台 turn）活动会把 current 从
    // 用户正在操作的会话抢走（实证：draft 链快照盖章竞态/「current 恒被后台
    // 流式会话锚定」两处热修注释）；record 不存在时更会让 current 指向
    // 注册表外 id。「最近活跃」与「当前选中」分离：lastActivityMs 承载最近
    // 活跃（清单排序/空闲卸载基线），current 轮换只发生在用户交互面——
    // register（建会话 createFresh / 显式触达冷会话懒加载 doLoad）与
    // 删除后 rotateCurrent。
  }

  /** 冷会话恢复重建（快照 + 事件流重放；不存在抛 SessionNotFoundError）。 */
  private async load(sessionId: string): Promise<SessionRuntime> {
    const existing = this.sessions.get(sessionId)?.runtime;
    if (existing !== undefined) return existing;
    // in-flight 去重（code-review M3）：并发触达同一冷会话共享同一 restore
    // promise——否则各自 restore+buildRuntime+register，后注册覆盖先注册，
    // 首个调用方拿到的 runtime 收不到投影事件且完整运行时泄漏。
    const inFlight = this.loading.get(sessionId);
    if (inFlight !== undefined) return inFlight;
    const promise = this.doLoad(sessionId).finally(() => {
      this.loading.delete(sessionId);
    });
    this.loading.set(sessionId, promise);
    return promise;
  }

  private async doLoad(sessionId: string): Promise<SessionRuntime> {
    const restored = await this.deps.restore(sessionId);
    if (restored === undefined) throw new SessionNotFoundError(sessionId);
    // 调度器注册表/序号基线注入（幂等：已登记实例跳过重注册——卸载后重载场景）
    this.deps.scheduler.restoreInstances(restored.instances);
    // 图片双面分离批：恢复路径重锚候选图预热降采样（async 面在此完成，
    // buildRuntime 同步查缓存——压缩意图不因装配链同步而丢失）
    const restoredImageCache = await this.deps.prewarmImages?.(restored.toolCalls);
    const runtime = this.deps.buildRuntime({
      session: restored.session,
      toolCalls: restored.toolCalls,
      usage: restored.usage,
      ...(restored.thinkingOverride !== undefined ? { thinkingOverride: restored.thinkingOverride } : {}),
      ...(restoredImageCache !== undefined ? { restoredImageCache } : {}),
    });
    this.register(runtime);
    // 悬挂轮收口可见化（M）：恢复收口了 open turn（上次 daemon 未正常退出
    // 或收口未及落盘）→ WARN 留痕 + 补发 turn.interrupted 标记事件（新事件非
    // 历史重放；live 订阅者收到 chat.turn.completed(aborted)，事件行落盘可追溯；
    // 发后投影 write-through 重写快照——收口持久化，下次冷加载不再重复发布）。
    if (restored.collapsedTurn !== undefined) {
      this.deps.logger?.warn(
        `会话 ${sessionId} 恢复：悬挂轮 ${restored.collapsedTurn.id} 收口为 interrupted（上次 daemon 未正常退出），可发消息继续`,
      );
      runtime.chatService.publishRestoreInterrupted(restored.collapsedTurn.id);
    }
    return runtime;
  }

  /** 新建会话（草稿/首启缺省/显式建标题）：热登记、未落库（首事件
   * write-through 才 INSERT——titled 形态由 createTitledSession 显式落库）；
   * mode/title 建会话定格（resolveModeId 归一——session.mode 恒为注册表
   * 成员 id）；keepCurrent=true 不轮换 current（后台建会话不抢用户会话）。
   */
  private createFresh(
    mode?: string,
    opts?: { readonly title?: string; readonly keepCurrent?: boolean; readonly mainAgent?: string },
  ): SessionRuntime {
    // mode/mainAgent/title 建会话定格（resolveModeId/resolveMainAgentKind
    // 归一——session.mode/mainAgent 恒为注册表成员；mainAgent 缺省 =
    // main-session，与旧链行为零变化）
    const session = Session.create(
      undefined,
      this.deps.clock.now(),
      resolveModeId(mode),
      opts?.title,
      resolveMainAgentKind(opts?.mainAgent),
    );
    const runtime = this.deps.buildRuntime({ session, toolCalls: [], usage: undefined });
    // agent.instantiated 发布点从「会话创建」推迟到「转正」（bug1/bug4 修复）
    // 「转正」（首个用户条目，promoteDraft）——零条目内存草稿不写 domain_events
    //（trace 查询面无幻影）；恢复路径 load() 不调（历史快照经查询面直读；
    // 快照缺省供给时 no-op）。unpromotedDraft=true 收进 register 参数（原独立
    // Set 登记点）。
    this.register(runtime, true, opts?.keepCurrent === true);
    return runtime;
  }

  /**
   * 转正单点：零条目热草稿获首个用户条目时恰好一次——
   * ① 发布 agent.instantiated（chatService.publishInstantiated，只落盘不广播）；
   * ② 尚未广播过 list_changed{created} 则补广播（metaFromRuntime 此刻可从
   *   entries 推导 title；draft 链显式广播经 createdAnnounced 去重不双发）。
   * 触发面：ChatService 首个用户条目落聚合回调（组合根接线，覆盖 draft 链 /
   * v0 兼容路由 / CLI 等一切 sendMessage 路径）；未转正草稿标记守卫幂等。
   */
  promoteDraft(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (record === undefined || !record.unpromotedDraft) return; // 幂等守卫（原集合守卫）
    record.unpromotedDraft = false; // 字段翻转（原 unpromotedDrafts.delete）
    const runtime = record.runtime;
    if (runtime === undefined) return; // 冷删除占位竞态（防御；占位非草稿结构性不达）
    runtime.chatService.publishInstantiated();
    if (!record.createdAnnounced) {
      record.createdAnnounced = true;
      this.deps.onListChanged({ kind: "created", sessionId, session: this.metaFromRuntime(runtime) });
    }
  }

  /**
   * 握手草稿探测（WsServerAdapter 握手面）：当前会话是零条目热草稿 →
   * true（welcome.draft + 不 attach 会话不推快照）；current 残骸（热运行时
   * 被空闲卸载且库无行——不可恢复的零条目草稿）→ 丢弃该 current 并
   * createFresh 新草稿（避免握手快照 SessionNotFoundError 噪声），新草稿
   * 同样是零条目草稿 → true；真实会话（含被卸载可懒加载恢复的）→ false。
   */
  async probeCurrentDraft(): Promise<boolean> {
    const id = this.currentSessionId();
    const hot = this.sessions.get(id)?.runtime;
    if (hot !== undefined) {
      return hot.chatService.sessionView.isEmpty();
    }
    if (!(await this.sessionExists(id))) {
      // current 残骸清理：换新草稿（createFresh 内 register 轮换 current）
      this.deps.logger?.warn(`当前会话 ${id} 为不可恢复草稿残骸（热缺失且库无行），已丢弃并新建草稿`);
      this.createFresh();
      return true;
    }
    return false; // 真实会话被空闲卸载——握手快照经懒加载恢复（现状路径）
  }

  private register(runtime: SessionRuntime, unpromotedDraft = false, keepCurrent = false): void {
    const prev = this.sessions.get(runtime.sessionId);
    this.sessions.set(runtime.sessionId, {
      runtime,
      lastActivityMs: this.deps.clock.nowMs(),
      lastBroadcastRunState: this.runStateOf(runtime.sessionId), // 基线语义：register 时点现算——新建 runtime 恒 idle（现状无「带运行态注册」路径；若未来出现，需改显式传基线参防首次 state_changed 被吞）
      deleting: prev?.deleting ?? false, // 冷删除占位标记保持（原 Set 独立不随 register 重置）
      unpromotedDraft,
      createdAnnounced: false,
    });
    // current 轮换的用户交互面（M6 #2.4：touch 不再轮换——建会话/显式触达
    // 冷会话懒加载在此定格；后台会话事件活动不抢 current）。例外：显式建
    // 标题会话（createTitledSession keepCurrent）不轮换——管家后台建会话
    // 不抢用户所在会话，切换由用户显式 subscribe。
    if (!keepCurrent) {
      this.current = runtime.sessionId;
    }
  }

  /** 当前会话被删后的轮换：最近活动会话（懒加载）或新建空会话。 */
  private async rotateCurrent(): Promise<void> {
    const rows = await this.deps.repository.listSessionMetadata();
    if (rows.length === 0) {
      this.createFresh();
      return;
    }
    await this.load(rows[0]!.sessionId);
  }

  /**
   * 熔断软重置卸载（P0 熔断闸，2026-11-11 087cc66e 事故）：单会话强制移出
   * 注册表——不检查空闲/执行态（熔断场景必然刚活动且 lifecycle 处 aborting）。
   * 销毁前 chatService.stop() 清 abort 宽限定时器；悬挂轮由懒加载 collapsedTurn
   * 收口 interrupted 兔底；快照已含熔断告警（write-through 先于本调用）。
   * 再进懒加载 = seedMessagesOf 对话正文种子（工具中间态/截图清除）。幂等。
   */
  unloadForReset(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (record === undefined || record.deleting) return; // 不存在/删除中：幂等跳过
    record.runtime?.chatService.stop(); // 清 abort 宽限定时器 + 终态停机
    this.sessions.delete(sessionId);
    this.deps.onSessionUnload?.(sessionId);
    this.deps.logger?.info(`会话 ${sessionId} 熔断软重置卸载（再进按对话正文种子重建）`);
  }

  /** 空闲卸载（G-5）：无活动且不在执行的热会话移出注册表（快照已落盘）。 */
  private unloadIdle(): void {
    const now = this.deps.clock.nowMs();
    for (const [sessionId, record] of this.sessions) {
      if (record.deleting) continue; // 删除进行中不卸载（含冷删除占位——防删除链竞态）
      const runtime = record.runtime;
      if (runtime === undefined) continue; // 占位防御（deleting 已判，类型收窄双保险）
      if (now - record.lastActivityMs < this.idleUnloadMs) continue;
      if (runtime.chatService.agentState !== "idle") continue; // 执行中不卸载（主线）
      if (this.deps.scheduler.hasActiveInstances(sessionId)) continue; // 执行中不卸载（SubAgent）
      // record 整体销毁（H2.1 决策消解：原 unload 不清的 lastBroadcastRunState /
      // createdAnnounced 残留随整体销毁自然消解——前者重载经 register 重设基线
      // 自愈、后者按 id 唯一性有界且补广播链路结构性不触发）
      this.sessions.delete(sessionId);
      this.deps.onSessionUnload?.(sessionId);
      this.deps.logger?.info(`会话 ${sessionId} 空闲超过 ${Math.round(this.idleUnloadMs / 1000)}s，已卸载（快照已落盘，再进懒加载恢复）`);
    }
  }

  /** 会话运行态（协议 SessionMeta.runState 词汇；冷会话 = idle——无执行载体）。 */
  private runStateOf(sessionId: string): SessionRunState {
    const runtime = this.sessions.get(sessionId)?.runtime;
    if (runtime === undefined) return "idle";
    if (this.deps.scheduler.hasActiveInstances(sessionId)) return "subagent_running";
    return runtime.chatService.agentState === "idle" ? "idle" : "streaming";
  }

  /**
   * 会话运行态公开读口（U2 观测态）：main 实例 displayState 编译输入。
   * 组合根晚绑注入 SchedulerService.sessionRunStateOf（scheduler 先于
   * registry 构造——闭包回填）；冷会话/已卸载 = idle 同私有面语义。
   */
  sessionRunStateOf(sessionId: string): SessionRunState {
    return this.runStateOf(sessionId);
  }

  /** state_changed 广播（去重：与上次广播态比较；冷会话无运行时可观测面——跳过）。 */
  private broadcastRunStateIfChanged(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (record?.runtime === undefined) return; // 冷会话跳过（原孤儿基线更新不可观测，等价）
    const next = this.runStateOf(sessionId);
    if (record.lastBroadcastRunState === next) return;
    record.lastBroadcastRunState = next;
    this.deps.onListChanged({ kind: "state_changed", sessionId, session: this.metaFromRuntime(record.runtime) });
  }

  /** 热会话元数据（title 优先级：显式建会话即知 override > 会话定格 title
   *  > 演进主题 topic > 聚合首条用户消息推导；override 供建会话即知场景）。 */
  private metaFromRuntime(runtime: SessionRuntime, titleOverride?: string): SessionMetaView {
    const entries = runtime.chatService.sessionView.entryList();
    const firstUser = entries.find((e): e is (typeof e) & { role?: string; text?: string } => "role" in e && e.role === "user");
    return {
      sessionId: runtime.sessionId,
      title:
        titleOverride ??
        runtime.chatService.sessionView.title ??
        runtime.chatService.sessionView.currentTopic() ??
        deriveTitle(firstUser?.text ?? null),
      lastActivityAt: this.sessions.get(runtime.sessionId)?.lastActivityMs ?? this.deps.clock.nowMs(),
      runState: this.runStateOf(runtime.sessionId),
      loaded: true,
    };
  }

  private metaFromRow(row: SessionMetadataRow): SessionMetaView {
    return {
      sessionId: row.sessionId,
      // 显式标题列优先（修复批①：createTitledSession 定格——首条消息派生
      // 不覆盖；旧行/自动命名会话无列值回落 firstUserText 截断推导）
      title: row.title ?? deriveTitle(row.firstUserText),
      lastActivityAt: Date.parse(row.updatedAt),
      runState: this.runStateOf(row.sessionId),
      loaded: this.isHot(row.sessionId),
    };
  }

  /** 快照视图组装（原组合根 SessionService 装配面迁入：实例清单/账目/工具记录合并；组合根/目录口共用）。 */
  buildView(runtime: SessionRuntime): SessionStateView {
    const session = runtime.chatService.sessionView;
    return {
      session: session.toSnapshot(),
      toolCalls: [...runtime.chatService.toolCallData, ...runtime.projection.subAgentToolCallData()],
      // 热修：per-session 盖章数据源（快照 agentState/model 随视图同源
      // 组装——subscribe/draft 快照不再经 system.getStatus() 全局投影）
      agentState: runtime.chatService.agentState,
      ...(runtime.chatService.currentModel !== undefined
        ? { model: runtime.chatService.currentModel }
        : {}),
      // thinking 批③：additive 携带覆盖/生效双位（引擎未实现观测面 → 缺省不携带）
      ...(runtime.chatService.currentThinking !== undefined
        ? { thinking: runtime.chatService.currentThinking }
        : {}),
      // 主会话工作台账（main-session plan 批，additive）：读面注入才携带
      //（未接 plan 栈的旧装配/测试形态不附带——快照缺省兼容）
      ...(this.deps.mainPlanOf !== undefined
        ? { plan: this.deps.mainPlanOf(runtime.sessionId) }
        : {}),
      // 未收口提权申请（permission_request 批，additive）：读面注入才携带
      ...(this.deps.pendingAskOf !== undefined
        ? { pendingAsk: this.deps.pendingAskOf(runtime.sessionId) }
        : {}),
      instances: [
        {
          // T10a 方案 A：主实例 instanceId = 会话创建时生成的 agent-<唯一串>
          //（kind 恒 "main"；legacy 会话恢复后保持 "main" 与历史行自闭合）
          instanceId: session.mainInstanceId,
          kind: "main",
          // 主实例 profileKind 从会话定格 mainAgent 解析（mainAgent 绑定批：
          // 定格主 agent kind——引擎装配/槽位键同源；旧会话未定格 →
          // main-session 行为不变）
          profileKind: resolveMainAgentKind(session.mainAgent),
          sessionId: runtime.sessionId,
          // 定稿（architecture-feedback #15）：InstanceState 无常驻待命
          // 词汇——主实例态读 ChatService.agentState（stopped→cancelled，其余
          // running＝存活语义）；会话运行态由快照顶层 agentState 表达
          state: runtime.chatService.agentState === "stopped" ? "cancelled" : "running",
          createdAt: session.createdAt,
          usage: runtime.projection.instanceUsage(session.mainInstanceId),
          // 主实例槽位 = 会话当前模型（引擎可观测面；undefined = 引擎未暴露）
          ...(runtime.chatService.currentModel !== undefined
            ? { model: runtime.chatService.currentModel }
            : {}),
        },
        ...this.deps.scheduler.snapshotInstances(runtime.sessionId).map((instance) => {
          // 实例台账种子（SubAgent 抽屉 plan 面）：读面注入才读；零行不附
          //（主实例键 = sessionId 不在 instancePlanOf 读面→自然零行，无需特判）
          const rows = this.deps.instancePlanOf?.(instance.instanceId) ?? [];
          return {
            ...instance,
            usage: runtime.projection.instanceUsage(instance.instanceId),
            ...(rows.length > 0 ? { plan: rows } : {}),
          };
        }),
      ] satisfies InstanceSnapshotEntry[],
      usage: runtime.projection.usageSummary(),
    };
  }
}

/**
 * 超时包裹（删除收口链的防御上界：活跃被删不崩优先于严格等待）。
 * 双通道可观测区分：超时 / 被等 promise 异常均先 warn 后 resolve
 * （永不 reject——删除链「不崩」语义不变，错误不再静默）。
 */
function withTimeout(p: Promise<void>, ms: number, warn: (message: string) => void): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      warn(`[registry] 删除收口 settle 超时（${ms}ms）：等待主线 run 收口未完成，继续删除（活跃被删不崩优先）`);
      resolve();
    }, ms);
    p.finally(() => {
      clearTimeout(timer);
      resolve();
    }).catch((err) => {
      warn(`[registry] 删除收口 settle 异常：${(err as Error).message}——继续删除（不崩语义）`);
      resolve();
    });
  });
}
