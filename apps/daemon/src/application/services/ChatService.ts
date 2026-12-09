import type { ChatPort, SendOutcome } from "../ports/inbound/ChatPort";
import type { AgentOrchestrationPort } from "../ports/inbound/AgentOrchestrationPort";
import type { AgentEngineEvent, AgentEnginePort, AgentThinkingState } from "../ports/outbound/AgentEnginePort";
import type { EventPublisherPort } from "../ports/outbound/EventPublisherPort";
import type { ClockPort } from "../ports/outbound/ClockPort";
import { AgentLifecycle, type AgentLifecycleState } from "../../domain/agent/AgentLifecycle";
import type { SteerSource, SteerItem } from "../../domain/agent/SteerQueue";
import { Session } from "../../domain/session/Session";
import type { ThinkingEntryData } from "../../domain/session/ThinkingEntry";
import { ZERO_USAGE, type ErrorCode } from "@helix/protocol"; // ZERO_USAGE = projection 单源
import { isMainInstanceId } from "../../domain/agent/AgentInstance";
import { ToolCallRecord, type ToolCallRecordData } from "../../domain/tools/ToolCallRecord";
import { parseDataUrlImages, ImageValidationError } from "./images";
import type { AskOutcome, AskService } from "./AskService";
import type {
  AgentInstantiatedPayload, AgentModelChangedPayload, AgentStateChangedPayload, AgentThinkingChangedPayload, CompactionCompletedPayload,
  DomainEvent, ErrorEntryPayload, MessageCompletedPayload, ProfileSnapshotData, SessionTopicUpdatedPayload, SteerDiscardedPayload, SteerPayload, ThinkingCompletedPayload,
  ToolCallPayload, ToolResultPayload, TurnCompletedPayload, UsageRecordedPayload,
} from "../../domain/events/DomainEvent";

type EngineEventOf<T extends AgentEngineEvent["type"]> = Extract<AgentEngineEvent, { type: T }>;

/** ThinkingBuffer —— thinking 块计时缓冲（T35 即时化后仅存墙钟起点：thinking_end 即时落账，不再暂存块）。“已落账”态归 domain ThinkingEntry。streamEntryId 不入 Buffer——message_update（非 thinking 事件）也消费，归 ChatService 流式族。 */
class ThinkingBuffer {
  private readonly starts = new Map<number, string>();

  /** thinking_started：记墙钟起点（durationMs = start→end，ClockPort）。 */
  start(contentIndex: number, startedAt: string): void {
    this.starts.set(contentIndex, startedAt);
  }

  /** thinking_end：计时取出（起点缺失防御取 now——thunk 惰性求值，clock 调用面不变）。 */
  end(contentIndex: number, now: () => string): string {
    const startedAt = this.starts.get(contentIndex) ?? now();
    this.starts.delete(contentIndex);
    return startedAt;
  }

  /** message_start(assistant)：新消息计时整体重置（上轮残留不串入新消息）。 */
  reset(): void {
    this.starts.clear();
  }
}

/** ChatService —— 对话全流程编排（AD-17.1，architecture.md §3.4）。idle 落 user Entry → 开 Turn → running → 驱动引擎（事件经 onEngineEvent 薄路由回流，按四关注点分族私有方法处理）；running/steering 输入转 steer 注入（domain SteerQueue 权威 + 引擎队列，turn 边界 drain §5.3）；abort 非销毁（interrupted 后回 idle）；closure 注入（AD-8）同队列同语义。状态所有权（AD-16）全在 domain；持久化（AD-3 §3.2②）只产事件，write-through 归会话投影消费者。 */
/** deps 基础字段面（两形态共通，架构 §4.2.6）：3 必填 + 2 恢复场景参数（非钩子——两形态均保持可选）。 */
interface ChatServiceDepsBase {
  /** agent 引擎（pi 防腐墙后的驱动出口）。 */
  readonly engine: AgentEnginePort;
  /** 事件流发布（领域事件 + 流式 delta；write-through 归会话投影消费者）。 */
  readonly events: EventPublisherPort;
  /** 时间源（领域事件/条目时间戳，测试可控）。 */
  readonly clock: ClockPort;
  /** 恢复场景传入重建聚合（RestoreService）；默认新建会话。 */
  readonly session?: Session;
  /** 恢复场景传入历史工具调用记录（重启后工具历史随快照延续）。 */
  readonly restoredToolCalls?: readonly ToolCallRecordData[];
  /** abort 宽限期 ms（P0 abort 收口批）：缺省 30s；测试注入小值免真等。 */
  readonly abortGraceMs?: number;
  /**
   * 截断风暴熔断回调（P0 熔断闸，2026-11-11 087cc66e 事故）：轮内连续
   * TRUNCATION_STORM_THRESHOLD 条「输出撞 token 上限截断失败」→ 告警 +
   * abort 本轮 + 本回调恰一次。组合根接 SessionRegistry.unload（软重置 =
   * 冷恢复同款 seedMessagesOf 正文种子——工具中间态/截图清除）。未注入
   *（测试形态）时仅 abort + 告警，不崩会话。
   */
  readonly onCircuitBreak?: () => void;
  /**
   * 提权审批仲裁面（审批闸接线批）：engine_paused 挂闸时走 ask.request
   * 发卡片（ask.started UI 双帧/60s 超时/answer 收口全复用）；裁决映射
   * resume 四态。未注入（测试形态）时挂闸防御性 resume(reject)——
   * 不挂死 run。注入面 = AskService 单例（主会话；SubAgent 子进程闸制
   * 面未接——异步工具制不变）。
   */
  readonly ask?: Pick<AskService, "request">;
  /**
   * 主会话任务切片注入器（W2-D R9/R10，设计 D2 段①）：idle 分支真实用户
   * 消息（source 缺省）首轮开工前一次性过 kg 约束切片注入（双轨并集——
   * 检索语义化批）——返回引擎实际收到的文本；空命中/失败须原文透传
   *（宁可沉默）。steer/closure 注入（source 携带）不经过——不每轮注入。
   * 跨通道去重由注入器内 markInjected（sessionId 维）保证（orchestrator
   * 派发路径同键）。缺省不注入。
   * 契约：实现必须不抛——注入是增强不是阻断（F3 修复：调用点另有
   * try/catch 兜底回退原文，双保险）。异步落定（嵌入往返超时上限 800ms
   * ——检索语义化批 async 化，用户裁决：延迟预算放开）。
   */
  readonly taskSliceInjector?: (sessionId: string, text: string) => string | Promise<string>;
  /**
   * 轮次 diff 挂点（T2 turn diff 数据链，照 editDeps 先例可选注入容缺空
   * 操作）：开轮（sendMessage 空闲路径/steer drain dequeueSteer 后的
   * beginTurn）→ onTurnBegin（重置清零）；收轮（settleRunEnd/
   * finishOpenTurn 的 completeTurn/interruptTurn）→ onTurnEnd（冻结）。
   * 组合根接 TurnDiffService（挂 SessionRuntime.diff）；不改 Session 聚合。
   */
  readonly turnDiff?: {
    readonly onTurnBegin: (turnId: string, startedAt: string) => void;
    readonly onTurnEnd: (turnId: string, outcome: "completed" | "interrupted", endedAt: string) => void;
  };
}

/** 完整形态（生产装配面，架构 §4.2.6）：四钩子必填——组合根装配缺钩子 = 编译红，消灭「未装配静默降级」。 */
/** abort 宽限期（P0 abort 收口批，2026-11-03 事故）：abort 发出但引擎不回
 * agent_end（实证：执行中工具无 abort 感知——裸跑 cargo 挂 20 分钟，aborting
 * 永挂 UI「正在中断」只能重启）——宽限到点机械 settleRunEnd 回 idle。停止
 * 按钮必须永远有效；引擎侧后台自然收尾，late agent_end 由 settleRunEnd 幂等面
 * （openTurn 短路 + canTransition 守卫）无害吞。 */
const ABORT_GRACE_MS = 30_000; // 宽限取 30s：覆盖正常 agent_end 秒级回程，30s 未到即判收尾链死亡

/** 截断风暴熔断阈值（P0 熔断闸）：轮内连续截断失败达到即熔断。20 取向：
 * 正常重试（模型重发完整参数的 1-3 次）远低于此；病态风暴（087cc66e
 * 实证 3513 条/4 分钟）远高于此——两分布间取宽松信噪分界，宁可迟一步不误伤。 */
const TRUNCATION_STORM_THRESHOLD = 20;

export interface ChatServiceDeps extends ChatServiceDepsBase {
  /** 定向 steer 转投面（契约 v0.3 §3.2）：组合根接 SchedulerService.send；delivered=false 时本服务抛 SteerTargetNotRunningError（不落 Entry 不入队）。 */
  readonly sendToInstance: AgentOrchestrationPort["send"];
  /** 模型回退读面（AD-6）：换模 from 兜底；组合根接默认模型读面。 */
  readonly modelFallback: () => string;
  /** 主实例 instantiated 快照供给（AD-5，契约 v0.4 §2）：driven 常量不进 application。 */
  readonly instantiatedSnapshot: () => ProfileSnapshotData;
  /** 首个用户条目落聚合回调（转正单点触发面）：组合根接 SessionRegistry.promoteDraft（恰好一次 instantiated + 补 created 广播；恢复会话结构性不触发）。 */
  readonly onFirstUserEntry: () => void;
}

/** 测试形态（宽松）：四钩子可选——缺省行为与旧单接口一致。 */
export interface ChatServiceTestDeps extends ChatServiceDepsBase {
  readonly sendToInstance?: AgentOrchestrationPort["send"];
  readonly modelFallback?: () => string;
  readonly instantiatedSnapshot?: () => ProfileSnapshotData;
  readonly onFirstUserEntry?: () => void;
}

/** 定向 steer 目标非运行中（契约 v0.3 §3.2）：WS 据 code 判别转 connection.error 点对点回执（TR-AD-21）；message 复用 SendOutcome.detail。 */
export class SteerTargetNotRunningError extends Error {
  /** 错误码（additive）：值 = 既有回码，判别契约从 name 改码匹配。 */
  readonly code: ErrorCode = "command.invalid_payload";
  constructor(message: string) {
    super(message);
    this.name = "SteerTargetNotRunningError";
  }
}

export class ChatService implements ChatPort {
  private readonly session: Session;
  private readonly lifecycle = new AgentLifecycle();
  /** 本会话的工具调用记录（id → 聚合；pending→running→completed/failed）。 */
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  /** 流式期间预分配的 assistant entry id（D-2：delta.messageId 对齐最终 entry id；归流式族非 ThinkingBuffer）。 */
  private streamEntryId: string | null = null;
  /** drain 暂存（steer 时序修复）：pi 引擎 steer 注入时 message_start(user, steer-drain) 先于 message_end(assistant) 到达——若 message_start 时立即落盘 steer，steer 会排在旧轮回复之前（entries push 序）。故 drain 时暂存条目，待 message_end(assistant) 落盘回复后再落盘 steer + 开新 turn（对话时序原位）。
   *  FIFO 队列而非单槽（评审 F1 续）：pi 在 turn 边界**整批**注入排队 steer，逐条
   *  发 drain 帧且都先于旧轮 message_end——单槽会在同窗口第二次 drain 时覆盖首条
   *  （用户输入已广播 steer.drained 却永不进时间轴）。队列化后整批保序落盘。 */
  private readonly pendingDrainSteerItems: SteerItem[] = [];
  /** thinking 块两态缓冲（原 thinkingStarts/pendingThinking 收编）。 */
  private readonly thinking = new ThinkingBuffer();
  /** 在飞 run 的 promise（AD-4 删除收口链）：开 run 登记、收口清空——currentRun()/whenSettled() 等待面。 */
  private activeRun: Promise<void> | null = null;
  /** closure 暂存缓冲（T2 送达补齐）：aborting 窗口 FIFO 暂存，abort 收尾回 idle 后逐条 flush（fire-and-forget sendMessage，失败 engine.error 可观测不崩链）。aborting 是瞬时窗口，内存缓冲即可（不做持久化）。 */
  private readonly closureBuffer: { text: string; source: "closure" | "progress" | "coord" }[] = [];
  /** abort 宽限定时器（P0 abort 收口批）：在飞时非 null；settleRunEnd/stop 清。 */
  private abortGraceTimer: ReturnType<typeof setTimeout> | null = null;
  /** 截断连击计数（P0 熔断闸）：本轮连续「输出撞限截断失败」tool 结果数；成功/其他错误归零，轮收口清。 */
  private truncationStreak = 0;
  /** 用户主动中断标记（turn.interrupted reason 分流）：abort() 入口置位，settleRunEnd
   *  消费后清——收口时为 true 则发 aborted_by_user（通知面不弹），否则 aborted
   *  （引擎报错/宽限超时等异常，通知照发）。不用 lifecycle 推断：aborting 期间引擎
   *  若恰好抛错，用户确实按了停止，归用户主动。 */
  private userAbortRequested = false;

  constructor(private readonly deps: ChatServiceDeps | ChatServiceTestDeps) {
    this.session = deps.session ?? Session.create();
    for (const data of deps.restoredToolCalls ?? []) {
      const record = ToolCallRecord.restore(data);
      // D-1 恢复收口：非终态重启后不可能继续跑，收口 failed（pending 先 markRunning 保持迁移合法性）。
      if (data.status === "pending") {
        record.markRunning();
        record.fail("daemon 重启，工具调用未完成（恢复时收口）");
      } else if (data.status === "running") {
        record.fail("daemon 重启，工具调用未完成（恢复时收口）");
      }
      this.toolCalls.set(data.id, record);
    }
  }

  // ── 观测面（SessionService/SystemPort 经组合根取，不走私有状态） ──

  get sessionId(): string {
    return this.session.id;
  }
  get agentState(): AgentLifecycleState {
    return this.lifecycle.current;
  }
  /** 会话当前模型 id（AD-2："provider/model-id"；引擎不暴露时 undefined）。 */
  get currentModel(): string | undefined {
    return this.deps.engine.currentModel?.();
  }
  /** 主实例 agent.instantiated 发布（转正语义，AD-5 契约 v0.4 §2）：发布点 = 会话**转正**（promoteDraft 触发一次；内存草稿不写 domain_events 无幻影；恢复路径不调；只落盘不广播；re-profile 不存在）。 */
  publishInstantiated(): void {
    if (this.deps.instantiatedSnapshot === undefined) return;
    this.publish<AgentInstantiatedPayload>(
      "agent.instantiated",
      { instanceId: this.session.mainInstanceId, profileKind: "main-session", profileSnapshot: this.deps.instantiatedSnapshot() },
      undefined,
      this.session.mainInstanceId,
    );
  }
  /** 悬挂轮收口标记（M：崩溃恢复可见化——RestoreService 收口 open turn 后由
   * 注册表补发；turnId 显式携带——此时聚合 openTurn 已收 null，不能走缺省回
   * 落）。reason=daemon_restarted 与用户主动 abort 区分（wire 面统一映射 aborted，
   * 领域事件行自描述可追溯）。 */
  publishRestoreInterrupted(turnId: string): void {
    this.publish<TurnCompletedPayload>("turn.interrupted", { reason: "daemon_restarted" }, turnId);
  }
  /** 运行期换模（AD-2：AgentEnginePort.setModel 域内扩面，下一 turn 生效；不支持即抛错；AD-6 契约 v0.4 §3：成功同点发布 agent.model.changed——from 缺省回退全局默认，只落盘不广播）。 */
  setModel(modelId: string): void {
    if (this.deps.engine.setModel === undefined) {
      throw new Error(`引擎未实现运行期换模接口（AgentEnginePort.setModel），无法切换到 ${modelId}`);
    }
    const from = this.deps.engine.currentModel?.() ?? this.deps.modelFallback?.() ?? modelId;
    this.deps.engine.setModel(modelId);
    this.publish<AgentModelChangedPayload>(
      "agent.model.changed",
      { instanceId: this.session.mainInstanceId, from, to: modelId },
      undefined,
      this.session.mainInstanceId,
    );
  }
  /** 运行期改生效工具集/系统提示（setModel 同构 per-session 入口）：直达 AgentEnginePort 直改面（下一 turn 生效）；不支持即抛错；契约广播（agent.config.changed）归 EventStream 广播链。 */
  setTools(names: readonly string[]): void {
    if (this.deps.engine.setTools === undefined) {
      throw new Error(`引擎未实现运行期工具集直改接口（AgentEnginePort.setTools），无法设置为 ${names.join(", ")}`);
    }
    this.deps.engine.setTools(names);
  }
  setSystemPrompt(text: string): void {
    if (this.deps.engine.setSystemPrompt === undefined) {
      throw new Error("引擎未实现运行期系统提示直改接口（AgentEnginePort.setSystemPrompt），无法刷新提示");
    }
    this.deps.engine.setSystemPrompt(text);
  }
  /** 运行期 thinking 覆盖（thinking 批①，AD-4①：AgentEnginePort.setThinking 域内扩面，下一 turn 生效；不支持即抛错；成功同点发布 agent.thinking.changed——只落盘不广播，跨冷恢复数据源；广播归 thinking.changed 链）。level 字符串透传（AD-2：helix 不做档位校验，未知档由引擎按能力适配）。 */
  setThinking(level: string): void {
    if (this.deps.engine.setThinking === undefined) {
      throw new Error(`引擎未实现运行期 thinking 覆盖接口（AgentEnginePort.setThinking），无法设置为 ${level}`);
    }
    this.deps.engine.setThinking(level);
    this.publish<AgentThinkingChangedPayload>(
      "agent.thinking.changed",
      { instanceId: this.session.mainInstanceId, level },
      undefined,
      this.session.mainInstanceId,
    );
  }
  /** 会话 thinking 覆盖/生效（观测面：快照 thinking 位 + thinking.changed 广播数据源；引擎未实现 → undefined，additive 缺省）。 */
  get currentThinking(): AgentThinkingState | undefined {
    return this.deps.engine.currentThinking?.();
  }
  /** 聚合只读访问（SessionService 快照取数；组合根接线用）。 */
  get sessionView() {
    return this.session;
  }

  /**
   * 演进主题更新（动态主题批）：topic 面唯一写入口（单一写路径口径——
   * SessionSummaryService 经组合根闭包调用，不直接碰聚合）；聚合变更 +
   * session.topic.updated 领域事件（落盘经投影 write-through、广播经
   * registry.announceTopicChanged，本方法不重复触达）。域守卫（显式标题
   * 保护/空串拒绝）在 Session.updateTopic。
   */
  updateTopic(topic: string, previous: string, anchorTurn: number): void {
    this.session.updateTopic(topic);
    this.publish<SessionTopicUpdatedPayload>("session.topic.updated", { topic, previous, anchorTurn });
  }

  get sessionSnapshot() {
    return this.session.toSnapshot();
  }
  /** 领域状态整体（持久化载荷，AD-16）：会话聚合 + 生命周期 + 工具记录。 */
  get persistedState() {
    return {
      session: this.session.toSnapshot(),
      agentState: this.lifecycle.current,
      toolCalls: [...this.toolCalls.values()].map((r) => r.toData()),
    };
  }
  /** 工具调用记录只读观测面（D-1：SessionService 快照取数经组合根接线）。 */
  get toolCallData(): readonly ToolCallRecordData[] {
    return [...this.toolCalls.values()].map((r) => r.toData());
  }

  // ── ChatPort 实现 ────────────────────────────────────────

  /** 发送用户消息：空闲开新轮次并驱动引擎；生成中转 steer 注入（返回值告诉 driving 侧去向——CLI/WS 据此回执）。图片上行：images 可选（base64 data URL）——入口统一校验（parseDataUrlImages：≤4 张/格式/单张 ≤2MB）；仅 idle 分支消费；生成中携带抛错（steer 不带图，不静默丢图）。
   *
   *  B1 管家投递链：source 透传（SteerSource +"steward"——徽标渲染数据源，
   *  idle 落 Entry/message.completed、running 转 steer 均携带）；opts.fireAndForget
   *  = 受理即回（对齐手动 chat.send 的 handler void 模式——idle 分支不 await
   *  全轮，同步校验/状态拒绝段照常同步抛，引擎轮次照常驱动）。
   *  opts.clientId（turn-echo 批）：shell 客户端消息标识透传落 Entry——仅 idle
   *  分支消费（running 分支转 steer，steer 自有 entryId 对账链不携带）。 */
  async sendMessage(
    text: string,
    images?: readonly string[],
    source?: SteerSource,
    opts?: { readonly fireAndForget?: boolean; readonly clientId?: string },
  ): Promise<SendOutcome> {
    if (text.trim() === "") {
      throw new Error("消息内容不能为空");
    }
    // 入口统一校验（两分支共用；idle 分支随后透传，running 分支拒收）
    if (images !== undefined && images.length > 0) {
      parseDataUrlImages(images);
    }
    switch (this.lifecycle.current) {
      case "idle": {
        // ① 消息落聚合：user Entry；零条目会话首个用户条目落聚合后同步
        //    触发转正回调（promoteDraft：instantiated 先于 message.completed 落盘）
        const isFirstEntry = this.session.isEmpty();
        const entry = this.session.appendUserEntry(text, this.now(), images, source, opts?.clientId);
        if (isFirstEntry) this.deps.onFirstUserEntry?.();
        this.publishMessageCompleted(entry.toData().id, "user", text, false, images, source, undefined, undefined, opts?.clientId);
        // ② 开新轮次（Turn=generating）并广播开始
        const turn = this.session.beginTurn(entry.id, this.now());
        this.publish("turn.started", { turnId: turn.id });
        // T2 turn diff：开轮挂点（重置清零——diff 以轮为单位累积）
        this.deps.turnDiff?.onTurnBegin(turn.id, this.now());
        // ③ idle→running，驱动引擎（await 整个 run：含工具轮与 steer drain 轮）
        this.setLifecycle("running");
        // W2-D R9/R10：真实用户消息（source 缺省）首轮开工前过一次切片注入——
        // 仅引擎收到的文本注入，聚合 Entry 恒为用户原文（注入是瞬时提示上下文）。
        // F3 修复：注入器异常兜底回退原文——此处 lifecycle 已置 running，异常
        // 逃逸将无 settleRunEnd（会话卡死 running）；注入是增强，绝不阻断轮次。
        // 检索语义化批 async 化：注入链可含嵌入往返（超时上限 800ms）——注入
        // 移入 run 体先于 engine.start（顺序语义不变：注入完成先于引擎驱动）；
        // activeRun 登记仍在 sendMessage 同步前缀内落定（TP-1.4a 捕获语义不变式
        // ——whenSettled 取调用时刻 activeRun，登记不得让位给 await）。
        const run = (async () => {
          const engineText = source === undefined ? await this.injectTaskSlice(text) : text;
          try {
            await this.deps.engine.start(engineText, (e) => this.onEngineEvent(e), images);
          } catch (err) {
            // 引擎异常不崩会话：可观测（engine.error）+ 轮次失败收尾时先落
            // 错误条目（时间轴原位红条）再收口为中断 + 回 idle
            this.recordEngineError((err as Error).message);
            this.settleRunEnd("aborted");
          }
        })();
        this.activeRun = run; // 在飞 run 登记（whenSettled 等待面）
        if (opts?.fireAndForget === true) {
          // B1 受理即回：不 await 全轮（引擎闭包内已自收口——recordEngineError
          // + settleRunEnd；轮次失败走会话事件面不进调用方回执）——仅清理
          // activeRun 登记，保持 whenSettled 语义不残留。
          void run.then(() => {
            if (this.activeRun === run) this.activeRun = null;
          });
          return { mode: "turn", turnId: turn.id, entryId: entry.id };
        }
        try {
          await run;
        } finally {
          if (this.activeRun === run) this.activeRun = null;
        }
        return { mode: "turn", turnId: turn.id, entryId: entry.id };
      }
      case "running":
      case "steering": {
        // 非目标防护：steer 注入不带图——生成中携带 images 抛错
        if (images !== undefined && images.length > 0) {
          throw new ImageValidationError("生成中发送图片暂不支持（注入不带图），请等待本轮结束后再发");
        }
        // ④ 生成中的输入 = steer 注入（domain 队列可观测 + 引擎即时入队）
        //    B1：source 透传（管家投递与手动输入可辨）
        const { entryId } = await this.steer(text, undefined, source);
        return { mode: "steered", entryId };
      }
      case "aborting":
        throw new Error("正在中断当前生成，请稍候再发送（abort 收尾后即恢复输入）");
      case "stopped":
        throw new Error("daemon 已停止，不再接受新消息");
    }
  }

  /** 显式 steer 注入：instanceId 缺省/显式 main = 主实例路径（要求运行中）——applySteer 落 isSteer entry + SteerQueue.enqueue（domain 权威）+ 引擎 steer（执行机制）；instanceId = SubAgent id = 定向分支。B1：source 透传（缺省 user——手动输入老口径不变）。 */
  async steer(text: string, instanceId?: string, source?: SteerSource): Promise<{ entryId: string }> {
    if (instanceId !== undefined && !isMainInstanceId(instanceId, this.session.mainInstanceId)) {
      return this.steerInstance(instanceId, text);
    }
    this.lifecycle.assertIn("running", "steering");
    const src = source ?? "user";
    const entryId = this.session.applySteer(text, this.now(), src);
    if (this.lifecycle.current === "running") {
      this.setLifecycle("steering"); // running→steering：有注入待 drain
    }
    this.publish<SteerPayload>("steer.queued", { entryId, text, source: src });
    this.deps.engine.steer(text);
    return { entryId };
  }

  /** 切片注入防御面（F3）：契约要求注入器不抛（增强不是阻断），此处仍兜底——
   * 调用点 lifecycle 已置 running，异常逃逸无 settleRunEnd 会卡死会话；抛错回退原文。 */
  private async injectTaskSlice(text: string): Promise<string> {
    try {
      return (await this.deps.taskSliceInjector?.(this.session.id, text)) ?? text;
    } catch {
      return text;
    }
  }

  /** 定向 steer 分支（契约 v0.3 §3.2，Q-3a）：① 转投 AgentOrchestrationPort.send（agent_send 同链路）；② delivered=false → SteerTargetNotRunningError，不落 Entry 不入队（TR-AD-21）；③ 已投递 → applyDirectedSteer 落主时间轴（不入主 SteerQueue、不双写实例 channel）+ steer.queued 信封挂 instanceId=目标。 */
  private steerInstance(instanceId: string, text: string): { entryId: string } {
    if (this.deps.sendToInstance === undefined) {
      throw new Error("定向 steer 通道未装配（ChatServiceDeps.sendToInstance 未注入，契约 v0.3 §3.2）");
    }
    const outcome = this.deps.sendToInstance(instanceId, text);
    if (!outcome.delivered) {
      throw new SteerTargetNotRunningError(outcome.detail);
    }
    const entry = this.session.applyDirectedSteer(text, instanceId, this.now());
    this.publish<SteerPayload>(
      "steer.queued",
      { entryId: entry.id, text, ts: Date.parse(entry.createdAt) },
      undefined,
      instanceId,
    );
    return { entryId: entry.id };
  }

  /** 中断当前生成：running/steering→aborting + 引擎 abort()；空闲/已中断幂等忽略。
   * P0 abort 收口批：abort 后挂宽限定时器——引擎在宽限内回 agent_end 则
   * settleRunEnd 清表；到点仍 aborting（工具执行中无 abort 感知类挂起）机械
   * 收口回 idle + engine.error 可观测。 */
  abort(): void {
    this.abortRun("user");
  }

  /** 中断当前生成（abort 内部分发，按来源分流 turn.interrupted reason）：
   *  - source="user"（abort() 公开入口：WS 中断命令 / CLI 中断命令）→ 收口发 aborted_by_user
   *   （通知面不弹——用户自己按的）；
   *  - source="system"（熔断闸等自动触发）→ 收口发 aborted（通知照发——熔断是用户
   *   最该被叫回来看的事件之一，不得伪装成用户主动）。
   *  running/steering→aborting + 引擎 abort()；空闲/已中断幂等忽略。P0 abort 收口批：abort 后挂
   *  宽限定时器——引擎在宽限内回 agent_end 则 settleRunEnd 清表；到点仍 aborting
   *  （工具执行中无 abort 感知类挂起）机械收口回 idle + engine.error 可观测。 */
  private abortRun(source: "user" | "system"): void {
    if (this.lifecycle.current === "running" || this.lifecycle.current === "steering") {
      if (source === "user") this.userAbortRequested = true;
      this.setLifecycle("aborting");
      this.deps.engine.abort();
      this.armAbortGraceTimer();
    }
  }

  /** abort 宽限定时器挂载（P0 abort 收口批）：旧表先清（重复点停止重挂）。 */
  private armAbortGraceTimer(): void {
    this.clearAbortGraceTimer();
    const graceMs = this.deps.abortGraceMs ?? ABORT_GRACE_MS;
    this.abortGraceTimer = setTimeout(() => {
      this.abortGraceTimer = null;
      if (this.lifecycle.current !== "aborting") return; // 已收口（agent_end 先到）
      this.publish("engine.error", {
        message: `中断宽限期（${Math.round(graceMs / 1000)}s）已到，引擎未收口（可能有执行中的工具不响应中断），已强制恢复会话可用——后台引擎调用会自行收尾，若新消息立即报错请稍候重试`,
      });
      this.settleRunEnd("aborted");
    }, graceMs);
  }

  /** abort 宽限定时器清理（settleRunEnd/stop 收口面）。 */
  private clearAbortGraceTimer(): void {
    if (this.abortGraceTimer !== null) {
      clearTimeout(this.abortGraceTimer);
      this.abortGraceTimer = null;
    }
  }

  /** closure 注入主线（AD-8 双通道之一；组合根接 SchedulerService 收口回调，非 ChatPort 成员）：idle 立即新 turn / running·steering 同队列同语义入队（FIFO 保序）/ aborting FIFO 暂存（T2 送达补齐：abort 收尾回 idle 后逐条 flush）/ stopped 可观测丢弃。source（T11a）：注入来源贯通 Entry/steer 事件载荷/SQLite——closure=SubAgent 收口（缺省）；progress=周期进展报告（SchedulerService 同通道）。同步方法（调度链不 await）；新 turn fire-and-forget，异常经 engine.error 可观测不崩会话。 */
  injectClosure(text: string, source: "closure" | "progress" | "coord" = "closure"): void {
    switch (this.lifecycle.current) {
      case "idle":
        void this.sendMessage(text, undefined, source).catch((err) => {
          this.publish("engine.error", { message: `closure 注入失败：${(err as Error).message}` });
        });
        return;
      case "running":
      case "steering": {
        try {
          const entryId = this.session.applySteer(text, this.now(), source);
          if (this.lifecycle.current === "running") {
            this.setLifecycle("steering"); // 同用户 steer：有注入待 drain
          }
          this.publish<SteerPayload>("steer.queued", { entryId, text, source });
          this.deps.engine.steer(text);
        } catch (err) {
          this.publish("engine.error", { message: `closure 注入失败：${(err as Error).message}` });
        }
        return;
      }
      case "aborting":
        // T2 送达补齐：中断收尾窗口不丢弃——FIFO 暂存，abort 收尾回 idle 后逐条 flush（settleRunEnd 触发）。
        this.closureBuffer.push({ text, source });
        return;
      case "stopped":
        // 终态无可投递对象：可观测丢弃（closure 已在 closure_records 落盘，恢复会话可见）。
        this.publish("engine.error", {
          message: `closure 注入被丢弃（生命周期 ${this.lifecycle.current}）：${text.slice(0, 80)}`,
        });
        return;
    }
  }

  /** 触发缓冲 closure 续送（T2）：有在飞/收尾中 run → 挂其 promise settle 后再 drain——本方法常在 agent_end 同步回流段内被调（settleRunEnd），此刻引擎仍视为在飞，此窗再 start 会撞在飞守卫（delete-settle-race 同款竞态窗口）；无 run → 即刻 drain。 */
  private scheduleClosureDrain(): void {
    const run = this.activeRun;
    if (run !== null) void run.then(() => this.drainClosureBuffer(), () => this.drainClosureBuffer());
    else this.drainClosureBuffer();
  }

  /** 逐条 flush 缓冲 closure（T2）：idle 即发一条（fire-and-forget sendMessage，失败 engine.error——与 idle 分支同语义），该条 promise settle 后续发下一条（链式保 FIFO，单条失败不崩链）；非 idle（flush 窗口被新 run 占用）挂该 run 收口后重试（settleRunEnd 亦会再触发，幂等守卫收敛）；stopped/无 run 可挂时不投递（终态无可投递对象）。 */
  private drainClosureBuffer(): void {
    if (this.closureBuffer.length === 0) return;
    if (this.lifecycle.current !== "idle") {
      if (this.activeRun !== null) this.scheduleClosureDrain();
      return;
    }
    const item = this.closureBuffer.shift()!;
    void this.sendMessage(item.text, undefined, item.source)
      .catch((err) => {
        this.publish("engine.error", { message: `closure 注入失败：${(err as Error).message}` });
      })
      .then(() => this.drainClosureBuffer());
  }

  /** 系统停止（SystemPort.shutdown 经组合根调用）：终态，拒绝后续输入。stop 时 closureBuffer 残留（aborting 暂存窗未 flush）逐条补发可观测丢弃 engine.error（与 injectClosure stopped 分支同族文案；closure_records 已落盘，只补可观测性），随后清空（终态无可投递对象，防残留滞留）。 */
  stop(): void {
    this.clearAbortGraceTimer(); // P0 abort 收口批：终态停机撤宽限（定时器触发已无意义）
    if (this.lifecycle.current !== "stopped") {
      this.lifecycle.transition("stopped");
      this.publish<AgentStateChangedPayload>("agent.state.changed", { state: "stopped" });
    }
    if (this.closureBuffer.length > 0) {
      for (const item of this.closureBuffer) {
        this.publish("engine.error", {
          message: `closure 注入被丢弃（生命周期 stopped）：${item.text.slice(0, 80)}`,
        });
      }
      this.closureBuffer.length = 0;
    }
  }

  /** 当前在飞 run 的 promise 引用（捕获语义等待面）：无 run 时 null。调用方捕获引用后等待——期间新登记的 run 不延长等待（消灭原 while 轮询的「等到无 run」语义漂移）。 */
  currentRun(): Promise<void> | null {
    return this.activeRun;
  }

  /** 等待**调用时刻**的在飞 run 收口（AD-4；捕获语义）：等待对象 = 调用时刻快照；run 异常向上抛（删除链 withTimeout 双通道 warn 兜底）。仅等待主线引擎 run；SubAgent 由调度器 cancelSession 同步收口。 */
  async whenSettled(): Promise<void> {
    const run = this.currentRun();
    if (run !== null) await run;
  }

  // ── 引擎事件回流：薄路由（按四关注点分族私有方法，本体无业务逻辑；case 数随事件面增减不计数化） ──

  private onEngineEvent(e: AgentEngineEvent): void {
    switch (e.type) {
      // 流式透传族：中间态直达事件流（不落盘不改聚合，TR-AD-5）
      case "message_update": this.forwardMessageDelta(e); break;
      case "thinking_delta": this.forwardThinkingDelta(e); break;
      // 状态机族
      case "turn_end": this.resumeGeneratingAfterToolBatch(e); break;
      case "agent_end": this.settleAgentRun(); break;
      // 落盘族（多为混合 case：按主导关注点归族、usage 拆子调用）
      case "message_start":
        if (e.role === "assistant") this.prepareAssistantStream();
        if (e.role === "user" && e.source === "steer-drain") this.drainSteerTurn();
        break;
      case "message_end":
        if (e.role === "assistant") this.recordAssistantMessage(e);
        break;
      case "thinking_started": this.thinking.start(e.contentIndex, this.now()); break;
      case "thinking_end": this.recordThinkingBlock(e); break;
      case "compaction_completed": this.recordCompaction(e); break;
      case "tool_execution_start": this.recordToolExecutionStart(e); break;
      case "tool_execution_end": this.recordToolExecutionEnd(e); break;
      // 可观测+失败落账（不崩会话）：engine_error 落 error 条目（error entry 批）
      case "engine_error": this.recordEngineError(e.message); break;
      // 审批闸接线批：挂闸暂停 → AskService 卡片仲裁 → 裁决映射 resume
      case "engine_paused": this.handleEnginePaused(e); break;
      // P2 ⑦：LLM 瞬时失败退避重试——chat 可见反馈（状态行数据源；瞬态非
      // 里程碑：流恢复（chat.stream.delta）/engine.error/轮终由前端清除）
      case "engine_retrying":
        this.publish("engine.retrying", {
          attempt: e.attempt,
          totalAttempts: e.totalAttempts,
          waitMs: e.waitMs,
          message: e.message,
        });
        break;
      default:
        break; // agent_start/turn_start 无领域动作
    }
  }

  // ── 审批闸桥（最窄档：permission_request 闸制化） ─────────────

  /**
   * engine_paused 消费（审批闸接线批）：提取挂闸参数 → AskService 卡片
   * 仲裁（ask.started UI 双帧/60s 超时/answer 收口全复用——闸制与异步
   * 工具制同链路）→ 裁决映射 resume：approved/auto_approved → approve
   *（放行工具裸跑；auto_approved = autoApprove 配置短路自动批准，留痕在
   * 工具结果注记行）；denied/timeout/异常/防御面 → reject + 引导文案
   *（模型知情改道）。
   * 异步链路（不 await——挂闸期间 run 挂起，事件流照常流转）。
   */
  private handleEnginePaused(e: EngineEventOf<"engine_paused">): void {
    const args = (e.args ?? {}) as { command?: unknown; reason?: unknown };
    const command = typeof args.command === "string" ? args.command : undefined;
    const reason = typeof args.reason === "string" ? args.reason : "";
    void this.resolveGate(
      e.pauseToken,
      command !== undefined
        ? this.requestApproval(command, reason)
        : Promise.reject(new Error("挂闸参数形状异常（非 permission_request 载荷）")),
    );
  }

  /** ask.request 同步 throw（单 pending 冲突——AskService 方法非 async，返
   * promise 前抛）转 rejected promise：保证 resolveGate 必被调用（闸必收敛
   * 不悬挂），异常经防御文案 reject 收口而非冒泡进引擎事件循环。 */
  private requestApproval(command: string, reason: string): Promise<AskOutcome> | undefined {
    try {
      return this.deps.ask?.request({
        sessionId: this.session.id,
        instanceId: "main",
        command,
        reason,
        kind: "permission_request",
      });
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** 裁决收敛：outcome/异常 → resume 决策（全部出口都收口，不挂死）。 */
  private async resolveGate(
    pauseToken: string,
    pending: Promise<AskOutcome> | undefined,
  ): Promise<void> {
    let decision: { kind: "approve" } | { kind: "reject"; text: string };
    if (pending === undefined) {
      decision = { kind: "reject", text: "审批面不可用（会话未接仲裁服务），本次申请已拒绝——请改道沙箱内方案或向用户说明。" };
    } else {
      try {
        const outcome = await pending;
        decision =
          outcome === "approved" || outcome === "auto_approved"
            ? { kind: "approve" }
            : {
                kind: "reject",
                text:
                  outcome === "timeout"
                    ? "提权执行申请被拒绝（60 秒内未获用户裁决，超时自动拒绝）——请改道沙箱内方案（写入工作区或 ~/.helix 下路径），或向用户说明后请其在设置页调整沙箱配置。"
                    : "提权执行申请被拒绝（用户拒绝）——请改道沙箱内方案（写入工作区或 ~/.helix 下路径），或向用户说明后请其在设置页调整沙箱配置。",
              };
      } catch (err) {
        decision = { kind: "reject", text: `提权申请未能发起：${(err as Error).message}——请稍后重试或改道沙箱内方案。` };
      }
    }
    await this.deps.engine.resume?.(pauseToken, decision);
  }

  // ── 流式透传族（中间态不落盘、不改聚合） ──────────────────

  /** message_update：文本 delta 直达事件流（messageId = 预分配 entry id，D-2 契约 §5 字段语义对齐；fallback 仅防御）。 */
  private forwardMessageDelta(e: EngineEventOf<"message_update">): void {
    this.deps.events.publishDelta({
      messageId: this.streamEntryId ?? this.currentTurnId(),
      delta: e.delta,
      sessionId: this.session.id, // v0.2 信封 sessionId 必发纪律（章印在 EventStream）
    });
  }

  /** thinking_delta：thinking 频道 delta 直达（instanceId=main；messageId 对齐面同上）。 */
  private forwardThinkingDelta(e: EngineEventOf<"thinking_delta">): void {
    this.deps.events.publishDelta({
      messageId: this.streamEntryId ?? this.currentTurnId(),
      delta: e.delta,
      channel: "thinking",
      instanceId: this.session.mainInstanceId,
      sessionId: this.session.id,
    });
  }

  /** message_start(assistant)：流式准备——预分配最终 entry id（D-2：放弃不回收，计数器空洞无害）+ thinking 两态重置。 */
  private prepareAssistantStream(): void {
    this.streamEntryId = this.session.reserveEntryId();
    this.thinking.reset();
  }

  // ── 状态机族（生命周期/Turn 状态推进） ─────────────────────

  /** message_start(user, steer-drain)：注入消费——收口旧 Turn（reason=steerDrained）+ domain 队列出账 + steer 落盘（位置 = 生效时机）+ 以注入消息开新 Turn + steering→running 回转。
   *  时序分支：真实 pi 引擎 steer 注入时 message_start(user, steer-drain) 先于 message_end(assistant)（steer 打断当前回复）——此时 streamEntryId 非空（旧轮有 pending 回复），steer 落盘延迟到 recordAssistantMessage 后（回复落盘后，对话时序原位）。FakeAgentEngine 的 steer drain 在旧轮 turn_end 之后（新轮开始）——streamEntryId 为空，steer 立即落盘。 */
  private drainSteerTurn(): void {
    this.finishOpenTurn("steerDrained");
    const item = this.session.dequeueSteer();
    if (item) {
      if (this.streamEntryId !== null) {
        // 真实 pi 事件序：旧轮回复未落盘，steer 落盘延迟到 recordAssistantMessage 后（同窗口可多条，FIFO 入队）
        this.pendingDrainSteerItems.push(item);
      } else {
        // FakeAgentEngine 事件序：旧轮已结束，steer 立即落盘 + 开新 turn
        this.landDrainedSteer(item);
      }
      this.publish<SteerPayload>("steer.drained", {
        entryId: item.entryId,
        text: item.text,
        ...(item.source !== undefined ? { source: item.source } : {}),
      });
    }
    if (this.lifecycle.current === "steering") {
      this.setLifecycle("running");
    }
  }

  /** drain steer 落盘共用段（drainSteerTurn 即时分支与 recordAssistantMessage
   *  延迟分支两处同构收口）：steer 条目时间轴原位落盘 + message.completed
   * （drained 两态）+ 以注入消息开新 Turn + turn.started + turn diff 开轮挂点。 */
  private landDrainedSteer(item: SteerItem): void {
    const entry = this.session.appendSteerEntryAtDrain(item, this.now());
    this.publishMessageCompleted(entry.id, "user", item.text, true, undefined, item.source, "drained");
    const turn = this.session.beginTurn(item.entryId, this.now());
    this.publish("turn.started", { turnId: turn.id });
    this.deps.turnDiff?.onTurnBegin(turn.id, this.now()); // T2 turn diff：drain 轮开轮挂点
  }

  /** 延迟暂存整批落盘（recordAssistantMessage 消费点）：首条走 landDrainedSteer
   *  （开新轮 + turn.started），同批余条只落条目 + message.completed——不二次
   *  beginTurn（TR-25 同 lane 防重入：单轮不变式），时间轴顺序 = drain 顺序。 */
  private landPendingDrainedSteers(): void {
    const [head, ...rest] = this.pendingDrainSteerItems.splice(0);
    if (head === undefined) return;
    this.landDrainedSteer(head);
    for (const item of rest) {
      const entry = this.session.appendSteerEntryAtDrain(item, this.now());
      this.publishMessageCompleted(entry.id, "user", item.text, true, undefined, item.source, "drained");
    }
  }

  /** turn_end：带工具结果 = assistant 将带结果续生成（新 pi turn）——Turn 保持 open、toolRunning 回 generating；无工具结果的 turn_end 不动（run 收尾归 agent_end 兜底收口）。 */
  private resumeGeneratingAfterToolBatch(e: EngineEventOf<"turn_end">): void {
    if (e.toolResultCount > 0 && this.session.openTurn?.status === "toolRunning") {
      this.session.resumeTurnGenerating();
    }
  }

  /** agent_end：run 收口入口（abort→interrupted / 正常→completed 或 stalled）+ 回 idle。 */
  private settleAgentRun(): void {
    this.settleRunEnd(this.lifecycle.current === "aborting" ? "aborted" : this.turnHadAssistantReply() ? "done" : "stalled");
  }

  /** 零产出收口判定（E-340）：本轮 open turn 内有无任何 assistant 正文 Entry。
   *  有→done（正常回复）；无→stalled（模型停火：纯 thinking 收口/空消息——
   *  GLM 家族工具调用泄漏进 reasoning 通道的停滞形态）。中轮收口不适用
   *  （steerDrained 走 finishOpenTurn 独立链，不经本判定）。 */
  private turnHadAssistantReply(): boolean {
    const open = this.session.openTurn;
    if (open === null) return true; // 无开轮不判定（防御：保持 done 不变语义）
    // message 变体无 kind 判别键（SessionSnapshot 联合注释）——以 "role" in 收窄；
    // 空 text 的 assistant Entry 也计入（消息落地即产出事实，不以字数深判）
    return this.session.entryList().some(
      (e) => "role" in e && e.role === "assistant" && e.turnId === open.id,
    );
  }

  /** run 结束统一收口：Turn 终态 + 生命周期 idle。 */
  private settleRunEnd(reason: TurnCompletedPayload["reason"]): void {
    this.clearAbortGraceTimer(); // P0 abort 收口批：收口即撤宽限（正常 agent_end 先到）
    this.truncationStreak = 0; // P0 熔断闸：轮收口清零（连击不跨轮）
    // 中断类收口按用户主动标记分流 reason（aborted_by_user vs aborted）——
    // 标记一次性消费：收口即清，下轮从干净态开始
    const interruptedReason: TurnCompletedPayload["reason"] =
      reason === "aborted" && this.userAbortRequested ? "aborted_by_user" : reason;
    this.userAbortRequested = false;
    if (this.session.openTurn) {
      // 直接语句调用不接返回值（与 finishOpenTurn 同构；Turn 返回面归口在 publish 落盘链，此处丢弃即原 void t 语义）
      const diffTurnId = this.session.openTurn.id; // T2 turn diff：收口前取轮 id（收口后 openTurn=null）
      if (reason === "aborted") {
        this.session.interruptTurn(this.now());
        this.publish<TurnCompletedPayload>("turn.interrupted", { reason: interruptedReason, replyEntryId: undefined });
      } else {
        this.session.completeTurn(this.now());
        // stalled 同走 complete（轮次正常终态——停滞不是中断，时间轴无红条；
        // 区分只在事件 reason，通知面据此换文案）
        this.publish<TurnCompletedPayload>("turn.completed", { reason, replyEntryId: undefined });
      }
      this.deps.turnDiff?.onTurnEnd(diffTurnId, reason === "aborted" ? "interrupted" : "completed", this.now()); // T2 turn diff：收轮冻结挂点
    }
    if (this.lifecycle.current !== "idle" && this.lifecycle.canTransition("idle")) {
      this.setLifecycle("idle");
    }
    // code-review M：drain 暂存 steer 兜底（abort/引擎错误窗口：steer 已 drain
    // 广播、回复未落盘即收口）——recordAssistantMessage 的消费机会永久消失，
    // 残留至下一轮 landDrainedSteer 会在已有 openTurn 上调 beginTurn（TR-25
    // 防重入 DomainError）。此处只落盘条目（drain 落盘语义保住用户输入事实），
    // 不开新轮（run 已终结，无回复对象；下轮正常 beginTurn）。
    for (const item of this.pendingDrainSteerItems.splice(0)) {
      const entry = this.session.appendSteerEntryAtDrain(item, this.now());
      this.publishMessageCompleted(entry.id, "user", item.text, true, undefined, item.source, "drained");
    }
    // B 收口清账（task-20260824 steer_queue 孤儿）：run 收尾后双通道的引擎侧
    // 消费机会已永久消失（pi run 收尾不消费残留 pending，现场 00386a2c）——
    // domain 队列残留若不清即孤儿（永久滞留 steer_queue 表，下次发消息还可能
    // 被补注入过时内容）。清账按 source 分流（task-20260909 8c1c closure 丢失
    // 修复）：
    // - closure/progress/coord（SubAgent 收口/进展报告/U6 协调冲突通知）＝必须
    //   落时间轴的终态事实，不是待回复的对话 steer——转 closureBuffer 走 T2 续送
    //   链（idle 后 fire-and-forget sendMessage 落条目）。被清项从未 drain（drain
    //   才落盘，appendSteerEntryAtDrain），续送无重复注入风险。coord 曾漏在本分流
    //   外（评审 low #56）：与 closure 同为机械事实，落丢弃分支会永久丢冲突通知。
    // - user/缺省＝对话 steer，丢弃防过时注入（原 B 语义不变）：与 stopped
    //   分支同族文案可观测丢弃——注入对象已不在即放弃，不强行补注入（避免
    //   重复回复）；丢弃项未落时间轴条目（drain 落盘语义）——文本随本条
    //   engine.error 可观测留存。
    // closureBuffer 走下方既有 T2 续送链。
    const orphaned = this.session.drainAllSteer();
    const droppedIds: string[] = [];
    const bufferedIds: string[] = [];
    for (const item of orphaned) {
      if (item.source === "closure" || item.source === "progress" || item.source === "coord") {
        this.closureBuffer.push({ text: item.text, source: item.source });
        bufferedIds.push(item.entryId);
      } else {
        this.publish("engine.error", {
          message: `注入被丢弃（轮次已收口，引擎侧无后续消费轮）：${item.text.slice(0, 80)}`,
        });
        droppedIds.push(item.entryId);
      }
    }
    // 队列出账广播（前端队列坞对账，bug 修复）：非 drain 离队的残留必须
    // 显式出账——否则队列坞条目永不出坞（drain 落盘语义：丢弃/转续送均不落
    // 时间轴，无 message.completed 可对账），残留到下次快照重建。
    if (bufferedIds.length > 0) {
      this.publish<SteerDiscardedPayload>("steer.discarded", { entryIds: bufferedIds, reason: "buffered" });
    }
    if (droppedIds.length > 0) {
      this.publish<SteerDiscardedPayload>("steer.discarded", { entryIds: droppedIds, reason: "dropped" });
    }
    // T2 送达补齐：run 收口回 idle 后续送缓冲 closure（经 scheduleClosureDrain 挂本 run
    // promise settle 后再发——本同步段内引擎仍在飞，直接 sendMessage 会撞在飞守卫）。
    if (this.closureBuffer.length > 0) this.scheduleClosureDrain();
  }

  /** 收口当前 open Turn（steer drain 收口落点；settleRunEnd 前半同构）。 */
  private finishOpenTurn(reason: TurnCompletedPayload["reason"]): void {
    const open = this.session.openTurn;
    if (!open) return;
    if (reason === "aborted") {
      this.session.interruptTurn(this.now());
      this.publish<TurnCompletedPayload>("turn.interrupted", { reason });
    } else {
      this.session.completeTurn(this.now());
      this.publish<TurnCompletedPayload>("turn.completed", { reason });
    }
    this.deps.turnDiff?.onTurnEnd(open.id, reason === "aborted" ? "interrupted" : "completed", this.now()); // T2 turn diff：收轮冻结挂点（steerDrained → completed）
  }

  private setLifecycle(to: AgentLifecycleState): void {
    this.lifecycle.transition(to);
    this.publish<AgentStateChangedPayload>("agent.state.changed", { state: to });
  }

  // ── 落盘族（领域状态落聚合 + 里程碑事件） ─────────────────

  /** message_end(assistant)：非空文本落 Entry + message.completed → usage 入账子调用 → 预留清空。thinking 块已在 thinking_end 即时落账（T35），此处无 thinking 收口；user/toolResult 已在注入/工具事件落账，不重复。回复落盘后检查 drain 暂存 steer item——pi 事件序 message_start(user, steer-drain) 先于 message_end(assistant)，steer 落盘延迟至此（回复落盘后，对话时序原位）。 */
  private recordAssistantMessage(e: EngineEventOf<"message_end">): void {
    if (e.text.trim() !== "") {
      const entry = this.session.appendAssistantEntry(e.text, this.now(), this.streamEntryId ?? undefined);
      // 轮末 token 显示面查表键：载荷携带条目 turnId（发布点单源=持久化条目值；
      // appendAssistantEntry 恒挂 open turn，null 仅防御缺省不携带键）
      this.publishMessageCompleted(entry.id, "assistant", e.text, false, undefined, undefined, undefined, entry.turnId ?? undefined);
    }
    if (e.usage !== undefined && e.stopReason !== "error") {
      this.publishTurnUsage(e.usage);
    }
    this.streamEntryId = null; // 预留消耗完毕（空文本/abort 轮同样清空）
    // drain 暂存 steer 落盘：回复已落盘（或空回复轮），整批 steer 此刻进时间轴原位
    //（pi 事件序延迟分支——两分支事件序差异见 drainSteerTurn 头注释）
    this.landPendingDrainedSteers();
  }

  /**
   * 引擎失败统一落点（error entry 批）：engine.error 可观测事件（不变，
   * trace 链）+ open turn 内落 error 条目（时间轴原位红条：挂出错轮）+
   * error.entry 事件（携带完整 entry，仿 compaction.completed 先例——
   * 前端据帧把瞬态 engineError 卡转正）。无 open turn 时只发 engine.error
   * （防御：错误条目属于某个失败轮，无轮不落——turn 失败收尾路径在
   * 收口前调用本方法，open turn 恒在）。
   */
  private recordEngineError(message: string): void {
    this.publish("engine.error", { message });
    if (this.session.openTurn === null) return;
    const entry = this.session.appendErrorEntry({
      kind: "error",
      instanceId: this.session.mainInstanceId,
      message,
      createdAt: this.now(),
    });
    this.publish<ErrorEntryPayload>("error.entry", { entry: entry.toData() }, undefined, this.session.mainInstanceId);
  }

  /** thinking_end：完成块即时落账——ThinkingEntry 落树 + thinking.completed 事件（T35：块结束是实时事实，不等 message_end 账目收口；durationMs = start→end 真实墙钟差，无 flush 时刻虚高；CAND-35 方向②）。 */
  private recordThinkingBlock(e: EngineEventOf<"thinking_end">): void {
    if (e.content.trim() === "") return; // 空文本不是语义单元（与 abort 锚定面旧口径一致）
    const startedAt = this.thinking.end(e.contentIndex, () => this.now());
    const entry = this.session.appendThinkingEntry({
      kind: "thinking",
      instanceId: this.session.mainInstanceId,
      text: e.content,
      durationMs: Math.max(0, Date.parse(this.now()) - Date.parse(startedAt)),
      createdAt: this.now(),
    });
    const data: ThinkingEntryData = entry.toData();
    this.publish<ThinkingCompletedPayload>("thinking.completed", { entry: data }, undefined, this.session.mainInstanceId);
  }

  /** compaction_completed：CompactionEntry 落树 + 里程碑事件 + usage 入账子调用（AD-9③；provider 未报 usage 时零值占位仍入账——账目行完整）。 */
  private recordCompaction(e: EngineEventOf<"compaction_completed">): void {
    const entry = this.session.appendCompactionEntry({
      kind: "compaction",
      instanceId: this.session.mainInstanceId,
      tokensBefore: e.tokensBefore,
      tokensAfter: e.tokensAfter,
      summary: e.summary,
      usage: e.usage ?? ZERO_USAGE,
      createdAt: this.now(),
    });
    this.publish<CompactionCompletedPayload>("compaction.completed", { entry: entry.toData() }, undefined, this.session.mainInstanceId);
    this.publishCompactionUsage(entry.toData().usage);
  }

  /** tool_execution_start：建记录（pending→running）、轮次切 toolRunning、广播。 */
  private recordToolExecutionStart(e: EngineEventOf<"tool_execution_start">): void {
    const record = ToolCallRecord.create(e.toolCallId, e.toolName, e.args, this.session.mainInstanceId, "main");
    record.markRunning(this.now());
    this.toolCalls.set(e.toolCallId, record);
    if (this.session.openTurn?.status === "generating") {
      this.session.markTurnToolRunning();
    }
    this.publish<ToolCallPayload>("tool.call.started", { toolCallId: e.toolCallId, toolName: e.toolName, args: e.args });
  }

  /** tool_execution_end：记录收口（completed/failed）+ 广播结果。下行：images（工具截图 data URL）随记录/事件同点落账（工具卡缩略图源）。 */
  private recordToolExecutionEnd(e: EngineEventOf<"tool_execution_end">): void {
    const record = this.toolCalls.get(e.toolCallId);
    if (record) {
      if (e.isError) record.fail(e.result, this.now());
      else record.complete(e.result, this.now(), e.images);
    }
    this.publish<ToolResultPayload>("tool.call.result", {
      toolCallId: e.toolCallId, toolName: e.toolName, args: record?.args, isError: e.isError, result: e.result,
      ...(e.images !== undefined && e.images.length > 0 ? { images: [...e.images] } : {}),
    });
    this.noteTruncationResult(e);
  }

  // ── 截断风暴熔断（P0 熔断闸，2026-11-11 087cc66e 事故） ─────────────

  /**
   * 截断失败甄别：pi failToolCallsFromTruncatedMessage 的固定文案子串
   *（agent-loop.js 1.3.0：「was not executed … the response hit the output
   * token limit」）。双子串匹配防文案微调脆断；非该文案的工具错误（正常
   * 失败）不计入——甄别错会误伤正常调试工作流。
   */
  private isTruncationFailure(result: string): boolean {
    return result.includes("was not executed") && result.includes("output token limit");
  }

  /** 截断连击计数：成功/其他错误归零；连击达阈值熔断（恰一次——触发即置零）。 */
  private noteTruncationResult(e: EngineEventOf<"tool_execution_end">): void {
    if (!this.isTruncationFailure(e.result)) {
      this.truncationStreak = 0;
      return;
    }
    this.truncationStreak++;
    if (this.truncationStreak < TRUNCATION_STORM_THRESHOLD) return;
    this.truncationStreak = 0; // 防重复触发（abort 后残余事件无害）
    this.circuitBreak();
  }

  /** 熔断动作：用户可见告警 + unload 回调（软重置）+ abort 本轮（复用宽限收口链）。 */
  private circuitBreak(): void {
    this.recordEngineError(
      `检测到模型输出失控（连续 ${TRUNCATION_STORM_THRESHOLD} 次工具调用因输出长度截断失败），已熔断本轮并重置上下文——工具中间结果与截图已清除，如需此前查看的截图请重新读取。可直接发消息继续。`,
    );
    this.deps.onCircuitBreak?.();
    this.abortRun("system"); // 系统触发：不得记为用户主动（通知照发）
  }

  // ── usage 族（AD-4 事件即账：账本投影归组合根 fan-out 末端） ──

  /** turn 入账：message_end 携带 usage 即一条 usage.recorded(source=turn)。error 轮零值不入账（终验热修——零成本非真实计费）；工具轮中间 message_end(stopReason=toolUse) 无 usage 不入账。turnId 载荷携带（轮末 token 用量显示面挂载源；轮次在飞恒存在——message_end 先于 agent_end 收口）。 */
  private publishTurnUsage(usage: UsageRecordedPayload["usage"]): void {
    this.publish<UsageRecordedPayload>(
      "usage.recorded",
      {
        instanceId: this.session.mainInstanceId,
        usage,
        source: "turn",
        ...(this.session.openTurn !== null ? { turnId: this.session.openTurn.id } : {}),
      },
      undefined,
      this.session.mainInstanceId,
    );
  }

  /** compaction 入账：source=compaction（与 turn 账并存不重复）。 */
  private publishCompactionUsage(usage: UsageRecordedPayload["usage"]): void {
    this.publish<UsageRecordedPayload>(
      "usage.recorded",
      { instanceId: this.session.mainInstanceId, usage, source: "compaction" },
      undefined,
      this.session.mainInstanceId,
    );
  }

  // ── 事件信封/工具 ─────────────────────────────────────────

  private currentTurnId(): string {
    return this.session.openTurn?.id ?? "idle";
  }

  private publishMessageCompleted(
    entryId: string, role: MessageCompletedPayload["role"], text: string, isSteer: boolean, images?: readonly string[], source?: SteerSource, steerState?: "queued" | "drained", turnId?: string, clientId?: string,
  ): void {
    this.publish<MessageCompletedPayload>("message.completed", {
      entryId,
      role,
      text,
      isSteer,
      // 落盘时点两态（drain 落盘 = drained；缺省 = 旧路径回退 queued）
      ...(steerState !== undefined ? { steerState } : {}),
      // 注入来源透传（T11b：idle closure/progress 注入实时帧区分；缺省不携带键）
      ...(source !== undefined ? { source } : {}),
      // 图片上行：user 消息携带图片附件（data URL 原样，事件/投影同源）
      ...(images !== undefined && images.length > 0 ? { images: [...images] } : {}),
      // 条目所属轮次（assistant 发布点单源=持久化条目 turnId；user/SubAgent 不携带键）
      ...(turnId !== undefined ? { turnId } : {}),
      // 客户端消息标识（turn-echo 批：实时帧路透传进 MessageEntryDto，与快照路双路同源）
      ...(clientId !== undefined ? { clientId } : {}),
    });
  }

  private publish<P>(type: DomainEvent["type"], payload: P, turnId?: string, instanceId?: string): void {
    // 只产事件——write-through 由会话投影消费者（SessionProjection）在 fan-out 末端触发（先事件行后状态行，全局 FIFO；AD-3）。
    // instanceId 缺省 = 本会话主实例 id（T10a：发布侧显式携带，不再依赖"省略=main"优化；
    // 读侧/解析侧"省略=main"推断保留——旧事件/旧快照兼容）
    this.deps.events.publish({
      type,
      sessionId: this.session.id,
      turnId: turnId ?? this.session.openTurn?.id,
      instanceId: instanceId ?? this.session.mainInstanceId,
      payload,
      occurredAt: this.now(),
    });
  }

  private now(): string {
    return this.deps.clock.now();
  }
}
