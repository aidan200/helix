/**
 * 装配函数 ③ 的会话引擎/运行时工厂域（code-review M5 切片，自
 * buildSessionStack 抽出——组合根 AG-02④ 豁免面 infrastructure/assembly/**）。
 * 成员：引擎装配形态类型（EngineAssemblyMode/MainSessionLlmOverride）、
 * main 工具集装配过滤（effectiveMainToolNames）、engineFor（会话绑定引擎
 * 工厂：CoreToolExecutor + PiAgentEngineAdapter 生产/override 两形态）、
 * buildRuntime（SessionRegistry 会话运行时工厂：Session + ChatService 族 +
 * 投影绑定）。抽出为零行为改动纯移动——装配序语义与注释留痕不变；
 * buildSessionStack 经 re-export 保持既有导出面（container/createTestDaemon/
 * main-session-plan 测试 import 路径不变）。
 */

import type { AgentOrchestrationPort } from "../../application/ports/inbound/AgentOrchestrationPort";
import type { AgentEnginePort } from "../../application/ports/outbound/AgentEnginePort";
import type { SessionRepositoryPort } from "../../application/ports/outbound/SessionRepositoryPort";
import type { EventPublisherPort } from "../../application/ports/outbound/EventPublisherPort";
import type { ClockPort } from "../../application/ports/outbound/ClockPort";
import type { BrowserPort } from "../../application/ports/outbound/BrowserPort";
import type { ProfileKind } from "../../application/ports/outbound/ResourceStatePort";
import type { ProfileSnapshotData } from "../../domain/events/DomainEvent";
import { isAbsolute, join } from "node:path";

/** win32 盘符绝对形态（posix 宿主收到同一形态时也按绝对处理——与
 *  application/services/kg/rel-path 的 WIN_DRIVE_ABSOLUTE 同口径）。 */
const WIN_DRIVE_ABSOLUTE = /^[a-zA-Z]:[\\/]/;

/** 写事实登记路径解析（writeHook 面纯函数，导出供单测）：绝对形态（POSIX
 *  `/` 或 win32 盘符 `C:\` / `C:/`）原样返回，相对形态 join 到 toolCwd。
 *  评审 low #36：原内联 `p.startsWith("/")` 硬编码 POSIX，win32 宿主下
 *  盘符路径被误判相对再拼 toolCwd，写事实登记路径错（与 rel-path 的
 *  isAbsolute+WIN_DRIVE 同口径）。 */
export function writeFactPathOf(toolCwd: string, p: string): string {
  return isAbsolute(p) || WIN_DRIVE_ABSOLUTE.test(p) ? p : join(toolCwd, p);
}
import { ChatService } from "../../application/services/ChatService";
import { SessionProjection } from "../../application/services/SessionProjection";
import { resolveMainAgentKind } from "../../application/services/mainAgents";
import { MainGameProfile } from "../../adapters/driven/pi-engine/runtime/profiles/MainGameProfile";
import type { ResourceService } from "../../application/services/ResourceService";
import type { SchedulerService } from "../../application/services/scheduler/SchedulerService";
import type { RuntimeMaterial, SessionRuntime } from "../../application/services/SessionRegistry";
import { createTurnDiffState, TurnDiffService, type TurnDiffState } from "../../application/services/TurnDiffService";
import { workspaceChildEnv } from "../workspacePaths";
import type { WriteFactRegistry } from "../../application/services/WriteFactRegistry";
import type { CoordinationService } from "../../application/services/CoordinationService";
import type { McpRegistry } from "../../adapters/driven/mcp/McpRegistry";
import { createMcpDiscoverTools, createMcpTools } from "../../adapters/driven/mcp/mcp-tool";
import { McpDeferredHooks } from "../../adapters/driven/pi-engine/runtime/hooks/McpDeferredHooks";
import { resolveConfigModel } from "../../adapters/driven/llm";
import { resolveEffectiveThinking } from "../../adapters/driven/llm";
import type { ModelCatalog } from "../../adapters/driven/llm";
import { PiAgentEngineAdapter, type PiEngineOptions } from "../../adapters/driven/pi-engine/PiAgentEngineAdapter";
import { seedMessagesOf, type AgentMessage } from "../../adapters/driven/pi-engine/mappers/SessionMapper";
import { restoreImageMessages } from "../../adapters/driven/pi-engine/mappers/restoreImageMessages";
import { ImageHistoryDecayHook } from "../../adapters/driven/pi-engine/runtime/hooks/ImageHistoryDecayHook";
import { MainSessionProfile } from "../../adapters/driven/pi-engine/runtime/profiles/MainSessionProfile";
import type { CompactionSettings } from "../../adapters/driven/pi-engine/runtime/AgentProfile";
import { CoreToolExecutor, type KgToolOptions } from "../../adapters/driven/tools/CoreToolExecutor";
import type { TodoToolDeps } from "../../adapters/driven/tools/todo/TodoTools";
import type { TaskCreateToolDeps } from "../../adapters/driven/tools/task-create/TaskCreateTool";
import type { TaskReportToolDeps } from "../../adapters/driven/tools/task-report/TaskReportTool";
import type { MemorySearchToolDeps } from "../../adapters/driven/tools/memory-search/MemorySearchTool";
import type { GrepToolDeps } from "../../adapters/driven/tools/grep/GrepTool";
import type { ImageGenToolDeps } from "../../adapters/driven/tools/imagegen/ImageGenTool";
import type { CodegraphToolDeps } from "../../adapters/driven/tools/codegraph/CodegraphTool";
import type { EditToolDeps } from "../../adapters/driven/tools/edit/EditTool";
import type { AuthStore } from "../auth-store";
import type { DefaultModelStore } from "../../adapters/driven/sqlite-session/DefaultModelStore";

/**
 * 引擎装配形态（architecture §4.3 显式模式）：判别字段取代「注入
 * 缺省即生产」的隐式分支——生产入口（createDaemon）恒为 production；
 * 测试工厂（test/helpers/createTestDaemon.ts）注入 Fake 引擎时为 override
 * （工厂已归一：实例注入 → 每会话共享的 () => 实例）。
 */
export type EngineAssemblyMode =
  | { readonly kind: "production" }
  | { readonly kind: "override"; readonly factory: (sessionId: string) => AgentEnginePort };


/**
 * 主会话 LLM 覆盖（测试接缝：fake 剧本 streamFn + 可解析 model + apiKeys）。
 * 缺省 = 生产形态（resolveConfigModel + 真 streamFn）；携带时仅替换 LLM 面
 *（工具族/引擎状态机/事件翻译全真）——与 orchestratorLlmOverride 同哲学。
 */
export interface MainSessionLlmOverride {
  readonly model: () => ReturnType<typeof resolveConfigModel>;
  readonly streamFn: NonNullable<PiEngineOptions["streamFnOverride"]>;
  /** provider → apiKey 测试覆盖（浅合并覆盖生产 authStore 快照）。 */
  readonly apiKeys?: () => Record<string, string>;
}

/** 组装快照（kind 维 tools + systemPrompt 缓存对；启动/toggle 后重算）。 */
export interface AssemblySnapshot {
  readonly tools: readonly string[];
  readonly systemPrompt: string;
}

/** engineFor 的会话绑定入参（T2 turn diff 写钩子闭包绑定；mainAgent 绑定
 *  批加可选 mainAgent——会话定格主 agent kind 透传（引擎装配/profile
 *  本体/槽位键随它解析；缺省 = main-session，旧调用点零破坏）。 */
export type EngineBind = {
  readonly mainInstanceId: string;
  readonly diff: TurnDiffState;
  readonly mainAgent?: string;
};

/** 会话绑定引擎工厂签名（registry buildRuntime 与测试 override 共用）。 */
export type SessionEngineFactory = (
  sessionId: string,
  mode?: string,
  seed?: readonly AgentMessage[],
  bind?: EngineBind,
) => AgentEnginePort;

/**
 * main 工具集装配过滤（W1/taskCreate/plan 同构：声明面 = 注册面一致）：
 * 未注入依赖的名从清单剔除（resolveTools 声明即注册硬校验不破）。
 * 纯函数（main-session plan 批抽出一一供未注入剔除面单测）。
 */
export function effectiveMainToolNames(
  declared: readonly string[],
  injected: { readonly kg: boolean; readonly codegraph: boolean; readonly taskCreate: boolean; readonly taskReport: boolean; readonly plan: boolean; readonly coord: boolean; readonly memorySearch: boolean; readonly permissionRequest: boolean },
): string[] {
  return declared
    .filter((t) => injected.kg || (t !== "kg" && t !== "kg-update"))
    .filter((t) => injected.codegraph || t !== "codegraph")
    .filter((t) => injected.taskCreate || t !== "task_create")
    .filter((t) => injected.taskReport || t !== "task_report")
    .filter(
      (t) =>
        injected.plan || (t !== "todo_write" && t !== "todo_read"),
    )
    .filter(
      (t) =>
        injected.coord || (t !== "coord_claim" && t !== "coord_release" && t !== "coord_query"),
    )
    // 批E：记忆未装配（memorySearchFor 返回 undefined）时剔除——不广告未注册工具
    .filter((t) => injected.memorySearch || t !== "memory_search")
    // 提权申请批：沙箱未开启（executor 未注入 permissionRequest 槽）时剔除
    .filter((t) => injected.permissionRequest || t !== "permission_request");
}

export interface MainEngineFactoryCtx {
  readonly engineMode: EngineAssemblyMode;
  readonly scheduler: SchedulerService;
  /** SubAgent 模型两级链解析单点（engineFor spawn 透传恒无参调用 = worker 链）。 */
  readonly resolveSubagentModelId: () => string;
  readonly resourceService: ResourceService;
  /** main 组装快照现值读面（let 缓存被 refreshAssembly 重算——getter 保现值读取
   * 语义）。mainAgent 绑定批：按会话定格主 agent kind 取对应装配缓存
   *（多主 kind 各自独立缓存；未知/缺省回落 main-session 条目）。 */
  readonly mainAssemblyOf: (mainAgent: string | undefined) => AssemblySnapshot;
  /** U7 会话足迹常驻规则段数据源（可选注入——buildSessionStack 委派
   * deps.residentRulesOf）：engineFor 装配与 instantiatedSnapshot 两接触点
   * 尾拼；缺省不拼（测试形态，栈级快照原样）。
   */
  readonly residentRulesFor?: (sessionId: string) => string | null;
  /**
   * memory_search 工具装配面（批E：编码 agent 记忆消费面工具化——批D
   * 静态段注入退役，改为运行时工具调用）：会话级闭包（service 现值 +
   * 调用时写足迹单项目归约 projectOf）；undefined = service 缺席
   * （vec0 不可解析/记忆未装配）→ 不注册；service 在场即注册，广告面
   * （effectiveMainToolNames）另按 isAvailable 现值门控——分野兑底 toggle
   * 推送崩溃面（声明面=注册面铁律不破：广告 ⊆ 注册恒成立）。
   */
  readonly memorySearchFor?: (sessionId: string) => MemorySearchToolDeps | undefined;
  readonly compactionSettings: () => CompactionSettings;
  /** 图片压缩总闸（图片治理批；缺省 = 启用）。 */
  readonly imageDownscaleEnabled?: () => boolean;
  /** 历史图保留轮数现值读面（图片上下文生命周期治理批；缺省 0 = 不装衰减钩子，测试形态零漂移；运行期即热）。 */
  readonly historyImageMaxTurns?: () => number;
  readonly globalThinking: () => string | undefined;
  readonly toolCwdOf: () => string;
  /** 沙箱运行时现值读面（可选槽——装配层注入则包装 bash/写面；缺省不注入）。 */
  readonly sandboxOf?: () => import("../../adapters/driven/tools/SandboxEnvWrap").SandboxRuntime | undefined;
  /**
   * 提权自动通过现值判定（autoApprove 配置；可选——缺省不注记）：闸制版
   * permission_request 的结果留痕面（审批在闸前被 AskService 短路自动批准，
   * execute 不接触 ask）；每次调用读现值（运行期即热，TR-175 显式透传）。
   */
  readonly autoApproveOf?: () => boolean;
  /** 提权申请仲裁面（提权申请批；沙箱 on 时 executor 注册 permission_request 工具）。 */
  readonly askService?: Pick<import("../../application/services/AskService").AskService, "request">;
  readonly turnDiff: TurnDiffService;
  /** U0a 写事实登记表（跨轮跨会话底座——buildSessionStack 单例透传；未注入不记录）。 */
  readonly writeFacts?: WriteFactRegistry;
  /** U1 manifest 根（bash 子进程 env 注入定位 hook 读面；未注入不设 env）。 */
  readonly writeFactsManifestDir?: () => string;
  readonly browserPort: BrowserPort;
  /** 活跃主会话 executor 登记（refreshAssembly appendTools 目标；生命周期见 engineFor set 点注释）。 */
  readonly sessionExecutors: Map<string, CoreToolExecutor>;
  /** 主会话 todo 双工具服务面（mainPlanStack 切片；undefined = 不注册 + 清单剔除）。 */
  readonly planToolService: TodoToolDeps["service"] | undefined;
  /** U4 占用协调服务（daemon 全局单例——coord 三工具注入面；缺省不注册）。 */
  readonly coordination?: CoordinationService;
  readonly catalog: ModelCatalog;
  readonly authStore: AuthStore;
  readonly defaultModel: DefaultModelStore;
  /** discover 物化回调（MCP catalog 闭包群切片；本工厂恒绑 main-session kind）。 */
  readonly onMcpDiscover: (kind: ProfileKind, server: string, namespacedNames: readonly string[]) => void;
  // ── 组合根 deps 切片（注入面透传，语义注释见 BuildSessionStackDeps） ──
  readonly editDeps?: (sessionId: string) => EditToolDeps | undefined;
  readonly kgTools?: KgToolOptions | (() => KgToolOptions | undefined);
  readonly codegraphTool?: CodegraphToolDeps | (() => CodegraphToolDeps | undefined);
  readonly taskCreate?: TaskCreateToolDeps;
  readonly taskReport?: TaskReportToolDeps;
  readonly grep?: GrepToolDeps;
  /** 生图渠道注入面（多渠道生图批 v1）：提供则注册 generate_image + 声明面
   *  剔除旗标（effectiveMainToolNames imageGen）——组合根构造 ImageGenService
   *  注入（渠道注册序即缺省优先级序）；缺省不注册（测试形态）。 */
  readonly imageGen?: ImageGenToolDeps;
  readonly mcpRegistry?: McpRegistry;
  readonly mainSessionLlmOverride?: MainSessionLlmOverride;
}

/**
 * 会话绑定引擎工厂（engineFor）：测试注入实例 = 全部会话共享（单会话测试
 * 形态）；工厂 = 每会话独立；生产路径 = 真引擎 + 会话绑定工具执行器
 *（编排三工具回口携带会话归属——agent_spawn 经此路由到目标会话的调度
 * 入参）。（AD-2）+ ：新会话模型 = 构建期解析 kind 槽位 ?? 当前默认
 *（set_default/槽位 set 后新建会话跟随新值；既有会话不跟随——per-session
 * 覆盖链不变）；apiKey 经 getter 读 auth.json 现值（换 key 下一请求生效）；
 * resolveModelById = 目录活解析面（运行期换模 overlay 模型可达）。
 * spawn 透传模型 = 组合根两级链解析产物（resolveSubagentModelId，T12 起不再
 * 取会话当前模型——SubAgent 只认自身 profile 链）。
 * P1 T3：槽位 kind 字面量参数化——modelSlot/thinkingSlot 的 kind 从会话定格
 * mode 解析（mainAgent 绑定批：解析源换为定格 mainAgent kind
 * resolveMainAgentKind——default→main-session 行为零变化，P2 多模式再并
 * 入 mode 面）。override 工厂（测试注入）不接 mode/mainAgent——结构兼容
 *（参数少的函数可赋参数多的类型），Fake 引擎无槽位语义不受影响。
 */
export function buildMainEngineFactory(ctx: MainEngineFactoryCtx): SessionEngineFactory {
  const { engineMode } = ctx;
  if (engineMode.kind === "override") {
    return (sessionId: string) => engineMode.factory(sessionId);
  }
  return (sessionId, mode, seed, bind): AgentEnginePort => {
    // mainAgent 绑定批：会话定格主 agent kind 解析（bind 透传；缺省/未知
    // → main-session——旧调用点零行为变化）。本 kind 驱动四装配面：
    // ① 组装快照（mainAssemblyOf）② profile 本体 ③ 模型/思考档槽位键
    // ④ MCP discover 工具的 toggle/onDiscover 归属 kind。
    const mainAgentKind = resolveMainAgentKind(bind?.mainAgent);
    const sessionOrchestration: AgentOrchestrationPort = {
      spawn: (task, profileKind, reportIntervalMs) =>
        ctx.scheduler.spawn(sessionId, task, profileKind, ctx.resolveSubagentModelId(), reportIntervalMs),
      send: (agentId, message) => ctx.scheduler.send(agentId, message),
      status: (agentId) => ctx.scheduler.status(agentId),
      kill: (agentId) => ctx.scheduler.kill(agentId),
      inspect: (agentId) => ctx.scheduler.inspect(agentId), // T3-B
      park: (agentId) => ctx.scheduler.park(agentId), // ⑤ 链 C：reason 缺省 user（chat 域入口）
      resume: (agentId) => ctx.scheduler.resume(agentId), // ⑤ 链 C
    };
    // W1：kg 挂点/双工具经 workspace 持有者读现值（未绑定 → 不注册/
    // 无挂点——edit 行为不变；kg/kg-update 同步从 profile 工具清单
    // 剔除，resolveTools 硬校验（声明即注册）不破，绑定后新会话获得）
    const editDeps = ctx.editDeps?.(sessionId);
    const kgTools = typeof ctx.kgTools === "function" ? ctx.kgTools() : ctx.kgTools;
    // W1-B：codegraph 工具同 kgTools W1 模式（工厂读现值；未绑定 → 不注册 + 清单剔除）
    const codegraphTool =
      typeof ctx.codegraphTool === "function" ? ctx.codegraphTool() : ctx.codegraphTool;
    // main-session plan 批：instanceId = sessionId 作用域注入（工具参数
    // 零 instanceId 防伪造——TodoTools 语义不变）；未注入（隔离测试形态）
    // → 不注册 + 清单剔除（声明面 = 注册面一致）
    const planDeps =
      ctx.planToolService === undefined
        ? undefined
        : { service: ctx.planToolService, instanceId: sessionId };
    // U4 占用协调：coord 三工具身份绑定（sessionId + main 实例——装配面
    // 注入防伪造；未注入（测试形态）→ 不注册 + 清单剔除）
    const coordDeps =
      ctx.coordination === undefined
        ? undefined
        : { service: ctx.coordination, sessionId, instanceId: bind?.mainInstanceId ?? "main" };
    // 提权申请批：裸执行面 = executor.unsandboxedExec（executor 内构造
    // 沙箱装饰前的原始 NodeExecutionEnv 通道——AG-04：pi 符号不出 driven
    // 域，装配面经惰性闭包取 executor 公开成员；permissionRequest 槽仅在
    // 批准后的工具执行期调用，构造期不消费，自引用闭包安全）。
    // 批E：memory_search 工具（service 在场即注册；广告面剔除见下方
    // effectiveMainToolNames 旗标——可用性只管广告/降级文案，不管注册）。
    const memorySearch = ctx.memorySearchFor?.(sessionId);
    const toolExecutor = new CoreToolExecutor({
      cwd: ctx.toolCwdOf(),
      imageDownscaleEnabled: ctx.imageDownscaleEnabled,
      // U1 护栏：bash 子进程携带会话标识 + manifest 根（pre-commit hook
      // 读写集合判定的定位输入；manifest 放 ~/.helix 单点）+ 落点规范批
      // （2026-10-10）：TMPDIR/工具链缓存注入 <workspace>/.helix/ ——全时
      // 生效（不随沙箱开关），与 sandboxSetup cacheEnv 同值双覆盖一致
      shellEnv: {
        ...workspaceChildEnv(ctx.toolCwdOf()),
        HELIX_SESSION_ID: sessionId,
        ...(ctx.writeFactsManifestDir !== undefined ? { HELIX_WRITE_FACTS_DIR: ctx.writeFactsManifestDir() } : {}),
      },
      orchestration: sessionOrchestration,
      grep: ctx.grep,
      ...(ctx.imageGen !== undefined ? { imageGen: ctx.imageGen } : {}),
      // U4：coord 三工具（占用协调声明/查询面；身份绑定装配面注入）
      ...(coordDeps !== undefined ? { coord: coordDeps } : {}),
      // U0b：bash 写感知（main 实例归属闭包——裸事实补 instanceId/sessionId
      // 后进 registry；preciseSince 剧本他人工具写做归属剔除）
      ...(bind !== undefined && ctx.writeFacts !== undefined
        ? {
            bashSense: {
              onObserved: (facts: readonly { path: string; confidence: "precise" | "inferred" | "uncertain" | "unknown"; at: number }[]) => {
                ctx.writeFacts?.recordMany(
                  facts.map((f) => ({
                    instanceId: bind.mainInstanceId,
                    sessionId,
                    path: f.path,
                    at: f.at,
                    confidence: f.confidence,
                  })),
                );
              },
              preciseSince: (cutoffMs: number) =>
                ctx.writeFacts?.preciseWritesSince(cutoffMs, bind.mainInstanceId).map((f) => f.path) ?? [],
            },
          }
        : {}),
      // 沙箱（可选开启，KV sandbox_config；沙箱开关批）：off/自检失败 → undefined 纯透传。
      // workspaceRoot 取 toolCwdOf（buildSessionStack L345 同源口径）
      ...(ctx.sandboxOf !== undefined ? { sandbox: ctx.sandboxOf() } : {}),
      // T2 turn diff：env.writeFile 写前快照钩子（闭包绑 mainInstanceId
      // ——该 executor 每会话一个；hook 内部读旧内容落基线，异常吞咽）。
      // U0a 并联：同一钩子先记写事实（跨轮持久——diff 是轮窗口语义，
      // registry 是 daemon 生命周期累积面；相对路径按 executor cwd 归一）
      ...(bind !== undefined
        ? {
            writeHook: (p: string, content: string | Uint8Array) => {
              const wf = ctx.writeFacts;
              if (wf !== undefined) {
                const abs = writeFactPathOf(ctx.toolCwdOf(), p);
                wf.record({ instanceId: bind.mainInstanceId, sessionId, path: abs, at: Date.now(), confidence: "precise" });
              }
              return ctx.turnDiff.captureWrite(bind.diff, p, bind.mainInstanceId, content);
            },
          }
        : {}),
      ...(editDeps !== undefined ? { edit: editDeps } : {}),
      ...(kgTools !== undefined ? { kg: kgTools } : {}),
      ...(codegraphTool !== undefined ? { codegraph: codegraphTool } : {}),
      // task_create（T2.4，AD-7）：仅主会话 executor（SubAgent 子进程
      // 本地栈不注入——生效集隔离，AD-2 创建按宿主）
      ...(ctx.taskCreate !== undefined ? { taskCreate: ctx.taskCreate } : {}),
      // task_report（D3）：仅主会话 executor（SubAgent 子进程本地栈与
      // 编排主 agent 不注入——生效集隔离，taskCreate 同构）
      ...(ctx.taskReport !== undefined ? { taskReport: ctx.taskReport } : {}),
      ...(memorySearch !== undefined ? { memorySearch } : {}),
      // 主会话 todo 双工具：清单写面 + 广播包装
      ...(planDeps !== undefined ? { plan: planDeps } : {}),
      // 提权申请批：permission_request 工具——沙箱开启 + askService 注入时注册
      //（沙箱 off 无提权语义不注册；effectiveMainToolNames 同步剔除声明名）。
      // 裸执行面 = executor.unsandboxedExec（沙箱装饰前的原始 exec 通道）。
      // 审批闸接线批：闸制开关同步注入——主会话审批前置到 beforeToolCall
      //（execute 切纯裸跑版，防双卡片；与 adapter 的 approvalGate 同批生效）。
      ...(ctx.askService !== undefined && ctx.sandboxOf?.() !== undefined
        ? {
            permissionRequest: {
              ask: ctx.askService,
              sessionId,
              instanceId: bind?.mainInstanceId ?? "main",
              unsandboxedExec: (command: string): Promise<{ output: string; exitCode: number }> =>
                toolExecutor.unsandboxedExec(command),
              ...(ctx.autoApproveOf !== undefined ? { autoApprove: ctx.autoApproveOf } : {}),
            },
            permissionRequestGated: true,
          }
        : {}),
      // 动态族：单 browser 工具注册（ownerId 缺省 "main"——主会话
      // tab 归属）；ChildMain 子进程经 RemoteBrowserPort 转发接入（H-3）
      browser: ctx.browserPort,
      // mcp 批：MCP 命名空间工具现值注入（构造时刻已发现的 server；
      // 后续到位经 refreshAssembly → appendTools 增量推活活跃会话）。
      // deferred 批：同批注入 meta 发现工具（懒加载入口——execute 触发
      // 物化链 onMcpDiscover；主会话 kind 固定 main-session）。
      ...(ctx.mcpRegistry !== undefined
        ? {
            mcp: {
              tools: [
                ...createMcpTools(ctx.mcpRegistry.discoveredTools(), ctx.mcpRegistry),
                ...createMcpDiscoverTools(ctx.mcpRegistry, {
                  isToolEnabled: (name) => ctx.resourceService.isToolEnabled(mainAgentKind, name),
                  onDiscover: (server, names) => ctx.onMcpDiscover(mainAgentKind, server, names),
                }).tools,
              ],
            },
          }
        : {}),
    });
    // mcp 批：活跃会话 executor 登记（refreshAssembly appendTools 目标）。
    // 生命周期 = 会话 id 不复用 + 每 daemon 进程一个 Map；卸载残留为
    // 小对象引用无句柄调用（可接受——避免 SessionRegistry 加卸载回调面）。
    ctx.sessionExecutors.set(sessionId, toolExecutor);
    // U7：会话级常驻规则段拼接（应用时刻足迹现值——栈级快照 + 段尾拼；
    // instantiatedSnapshot 同函数复用，两接触点同源）。批E：批D 记忆召回
    // 静态段已退役——记忆消费改走 memory_search 工具（运行时异步，无组装
    // 链同步限制）。
    const mainSystemPrompt = (): string => {
      let prompt = ctx.mainAssemblyOf(mainAgentKind).systemPrompt;
      if (ctx.residentRulesFor !== undefined) {
        const section = ctx.residentRulesFor(sessionId);
        if (section !== null) prompt = `${prompt}\n\n${section}`;
      }
      return prompt;
    };
    // 新会话装配读组装快照现值（瘦身后 base + 生效工具清单 +
    // 生效技能段；toggle 后新会话/重建会话跟随）；model 四级链读面——
    // kind 槽位 > default_model（per-session 覆盖 = 既有 setModel 直改链）。
    // 活跃 runtime 不随槽位变更强推模型（下一装配生效——实现取舍见任务 report）。
    // 生效工具清单单点（两引擎通道同源）：声明面 = 注册面一致铁律。
    const effectiveToolNames = effectiveMainToolNames(ctx.mainAssemblyOf(mainAgentKind).tools, {
      kg: kgTools !== undefined,
      codegraph: codegraphTool !== undefined,
      taskCreate: ctx.taskCreate !== undefined,
      taskReport: ctx.taskReport !== undefined,
      plan: planDeps !== undefined,
      coord: ctx.coordination !== undefined,
      memorySearch: memorySearch !== undefined && memorySearch.service.isAvailable(),
      permissionRequest: ctx.askService !== undefined && ctx.sandboxOf?.() !== undefined,
    });
    // thinking 解析链（§3.1 落点一/§3.3，thinking 批 T1.2）：链 =
    // [会话覆盖（引擎读面回读）, 会话模式 profileKind 槽位]逐值能力适配
    // 取首个生效值；全链未配置 / reasoning=false / 链值 "off"（显式关
    // 短路）→ undefined → 注入器不动 options（pi-ai 不传 reasoning =
    // 显式关思考，默认关 D 方案）。自引用闭包仅在 turn 开始
    //（streamFn 调用）/currentThinking 观测时触发——构造完成之后
    //（闭包内 adapter 已赋值，测试同形态先例见 thinking-set-chain）。
    let adapter!: PiAgentEngineAdapter;
    adapter = new PiAgentEngineAdapter({
      profile: {
        // mainAgent 绑定批：按会话定格 kind 选 profile 本体（结构/纪律同构，
        // 角色 base prompt 与 kind 各异；缺省回落 main-session）
        ...(mainAgentKind === "main-game" ? MainGameProfile : MainSessionProfile),
        systemPrompt: mainSystemPrompt(),
        // W1 绑定闭环：未绑定（kg 双工具未注册）时剔除 kg/kg-update——
        // profile 声明与 executor 注册面一致（resolveTools 硬校验不破）；
        // 绑定后新建会话自动恢复注册面。
        // task_create/todo 两名同款：未注入（测试形态）时剔除，声明与注册一致。
        // coord 三名（U4）：未注入（测试形态）剔除——声明面 = 注册面。
        tools: effectiveToolNames,
        // 压缩参数可配置（KV 存储值 ?? DEFAULT_COMPACTION）；每会话装配读现值。
        compaction: ctx.compactionSettings(),
      },
      model: ctx.mainSessionLlmOverride?.model() ?? resolveConfigModel(
        ctx.resourceService.modelSlot(mainAgentKind) ?? ctx.defaultModel.current(),
        ctx.catalog.modelsView(),
      ),
      apiKeys: () => ({ ...ctx.authStore.apiKeysSnapshot(), ...(ctx.mainSessionLlmOverride?.apiKeys?.() ?? {}) }),
      // OAuth 分流（订阅登录批）：oauth 凭据存在 → getApiKey 不覆盖，
      // 交 pi-ai store 解析 + 自动 refresh
      getCredentialType: (providerId) => ctx.authStore.credentialTypeOf(providerId),
      models: ctx.catalog.modelsView(),
      resolveModelById: (modelId) => resolveConfigModel(modelId, ctx.catalog.modelsView()),
      resolveThinking: (model) =>
        // R7 全局兜底：链尾追加全局默认（未配槽位且未配全局 → 默认关不变）
        resolveEffectiveThinking(
          [adapter?.thinkingOverride(), ctx.resourceService.thinkingSlot(mainAgentKind), ctx.globalThinking()],
          model,
        ),
      resolveTools: (names) => toolExecutor.resolveTools(names),
      // 审批闸（接线批，最窄档）：permission_request 挂闸——审批前置到
      // beforeToolCall（engine_paused → ChatService 桥 → AskService 卡片 →
      // resume 四态）；与 permissionRequestGated 工具开关同批生效（闸制
      // 版 execute 纯裸跑）。未接 askService/沙箱 off 时不装配（零漂移）。
      ...(ctx.askService !== undefined && ctx.sandboxOf?.() !== undefined
        ? { approvalGate: { shouldGate: (toolName: string) => toolName === "permission_request" } }
        : {}),
      // 钩子链（依序）：Mcp 懒加载（deferred 批，state.tools 漂移检测 →
      // turn 边界替换）+ 历史图轮次衰减（transformContext 纯改写本次请求
      // 消息面，不改 agent.state）。链位序：extraHooks 在 compaction 之后
      // （AgentRuntime 装配序）——压缩触发时其替换 context 已含 state.tools
      // 现值，短路无害；衰减钩子 transformContext 与压缩 prepareRequest 位
      // 互不冲突（图块估算在衰减后的消息面做，水位更准）。
      ...(ctx.mcpRegistry !== undefined || ctx.historyImageMaxTurns !== undefined
        ? { extraHooks: [
            ...(ctx.mcpRegistry !== undefined ? [new McpDeferredHooks()] : []),
            ...(ctx.historyImageMaxTurns !== undefined
              ? [new ImageHistoryDecayHook({ historyImageMaxTurns: ctx.historyImageMaxTurns })]
              : []),
          ] }
        : {}),
      // 测试接缝：mainSessionLlmOverride 恒最高（缺省生产形态）
      ...(ctx.mainSessionLlmOverride !== undefined ? { streamFnOverride: ctx.mainSessionLlmOverride.streamFn } : {}),
      // 恢复回填：mainAgent 实例窗口销毁重建后回填它自己的历史（seed
      // 由 buildRuntime 经 seedMessagesOf 派生；新建会话 = undefined）。
      ...(seed !== undefined ? { initialMessages: seed } : {}),
    });
    return adapter;
  };
}

export interface SessionRuntimeFactoryCtx {
  readonly repository: SessionRepositoryPort;
  readonly clock: ClockPort;
  readonly events: EventPublisherPort;
  readonly scheduler: SchedulerService;
  readonly resourceService: ResourceService;
  readonly defaultModel: DefaultModelStore;
  readonly catalog: ModelCatalog;
  readonly engineFor: SessionEngineFactory;
  /** T3 推送归属反查注册（diff state → sessionId；buildSessionStack 持有的共享面）。 */
  readonly diffSessionIds: WeakMap<TurnDiffState, string>;
  readonly turnDiff: TurnDiffService;
  /** main 组装快照现值读面（mainAgent 绑定批：按会话定格 kind 取对应缓存；未知/缺省回落 main-session）。 */
  readonly mainAssemblyOf: (mainAgent: string | undefined) => AssemblySnapshot;
  /** U7 会话足迹常驻段（engineFor 同款字段——instantiatedSnapshot 接触点尾拼；缺省不拼）。 */
  readonly residentRulesFor?: (sessionId: string) => string | null;
  /** 批E memory_search 旗标源（instantiatedSnapshot 声明面=注册面铁律：记忆未装配时快照不广告该名）。 */
  readonly memorySearchFor?: (sessionId: string) => MemorySearchToolDeps | undefined;
  /** 图片压缩总闸（图片治理批；缺省 = 启用）。 */
  readonly imageDownscaleEnabled?: () => boolean;
  /** 冷恢复重锚张数现值读面（图片上下文生命周期治理批；缺省 0 = 不重锚，测试形态零漂移；门控在 buildRuntime——seedModel.input 含 image 才生效）。 */
  readonly restoreImageCount?: () => number;
  /** U4 占用协调服务（instantiatedSnapshot 声明面=注册面铁律的 coord 旗标源；缺省 = false 剔除）。 */
  readonly coordination?: CoordinationService;
  readonly compactionSettings: () => CompactionSettings;
  /** mainPlanStack 已装配（instantiatedSnapshot 的 plan 注入旗标同源）。 */
  readonly hasMainPlan: boolean;
  /** 转正单点触发面（registry 晚绑闭包——闭包仅运行期触发，注册表已就位）。 */
  readonly promoteDraft: (sessionId: string) => void;
  // ── 组合根 deps 切片（注入面透传） ──
  readonly kgTools?: KgToolOptions | (() => KgToolOptions | undefined);
  readonly codegraphTool?: CodegraphToolDeps | (() => CodegraphToolDeps | undefined);
  readonly taskCreate?: TaskCreateToolDeps;
  readonly taskReport?: TaskReportToolDeps;
  readonly taskInjector?: (sessionId: string, task: string, audience?: "main" | "worker") => string | Promise<string>;
  readonly mainSessionLlmOverride?: MainSessionLlmOverride;
  /** 截断风暴熔断回调（P0 熔断闸）：ChatService 熔断时携 sessionId 触发——
   * 组合根接 SessionRegistry.unloadForReset（软重置卸载，再进懒加载正文种子）。 */
  readonly onCircuitBreak?: (sessionId: string) => void;
  /** 提权申请批：instantiatedSnapshot 的 permissionRequest 旗标源（与 engineFor 同源）。 */
  readonly askService?: Pick<import("../../application/services/AskService").AskService, "request">;
  readonly sandboxOf?: () => import("../../adapters/driven/tools/SandboxEnvWrap").SandboxRuntime | undefined;
}

/**
 * 会话运行时工厂（组合根唯一 new 面）：Session + ChatService 族 + 投影绑定。
 * buildSessionStack 在同装配序位以本工厂产物填 SessionRegistry deps.buildRuntime。
 */
export function buildSessionRuntimeFactory(ctx: SessionRuntimeFactoryCtx): (material: RuntimeMaterial) => SessionRuntime {
  return (material): SessionRuntime => {
    // mainAgent 绑定批：恢复/重建链同样按会话定格 kind 解析（冷恢复沿用
    // 的装配端兑现——与 engineFor 同一 kind 源，material.session.mainAgent）
    const mainAgentKind = resolveMainAgentKind(material.session.mainAgent);
    // 恢复回填（三层模型）：实例窗口（LLM 上下文）销毁重建后，从 Entry 树按
    // mainInstanceId 过滤回填该 mainAgent 自己的 user/assistant 历史——空闲卸载/
    // 重启后的「同一实例复活」延续上下文；新建会话/阶段切换新实例无历史 = 空 seed。
    // model 元数据取当前解析模型（与 engineFor 生产分支同序同值；assistant 回填元数据源）。
    const seedModel = ctx.mainSessionLlmOverride?.model() ?? resolveConfigModel(
      ctx.resourceService.modelSlot(mainAgentKind) ?? ctx.defaultModel.current(),
      ctx.catalog.modelsView(),
    );
    const seed = seedMessagesOf(material.session.entryList(), material.session.mainInstanceId, {
      api: seedModel.api,
      provider: seedModel.provider,
      model: seedModel.id,
    });
    // 图片上下文生命周期治理批：冷恢复重锚——TR-45 工具中间态不回填导致
    // 重启后生成图失忆，这里从 DB 恢复的 toolCalls 取最近 K 张生成类图块
    // 合成 user 消息拼进 seed 尾部。门控：模型 input 声明含 image（E-335
    // 同款判据——纯文本模型合成图块会被降级占位符，零收益白占请求）；
    // 张数现值读面缺省（测试形态）= 0 不重锚，行为零漂移。
    if (
      ctx.restoreImageCount !== undefined &&
      seedModel.input.includes("image") &&
      material.toolCalls.length > 0
    ) {
      const anchors = restoreImageMessages(
        material.toolCalls,
        ctx.restoreImageCount(),
        material.session.mainInstanceId,
        0,
        material.restoredImageCache,
      );
      if (anchors.length > 0) seed.push(...anchors);
    }
    // T2 turn diff：会话级 diff 状态（挂 runtime——全内存零持久化；
    // engineFor 写钩子与 ChatService 轮次挂点同一状态闭包绑定）
    const diffState = createTurnDiffState();
    ctx.diffSessionIds.set(diffState, material.session.id); // T3 推送归属反查注册
    const engine = ctx.engineFor(material.session.id, material.session.mode, seed, {
      mainInstanceId: material.session.mainInstanceId,
      diff: diffState,
      // mainAgent 绑定批：定格 kind 透传（engineFor 装配链消费——TR-175
      // 透传显式书写）
      mainAgent: material.session.mainAgent,
    });
    // U7：会话级常驻段拼接（buildRuntime 侧接触点——engineFor 同款局部
    // helper，两函数各自作用域定义；sessionId = material.session.id）。
    // 批E：批D 记忆静态段已退役——消费改走 memory_search 工具。
    const mainSystemPrompt = (): string => {
      let prompt = ctx.mainAssemblyOf(mainAgentKind).systemPrompt;
      if (ctx.residentRulesFor !== undefined) {
        const section = ctx.residentRulesFor(material.session.id);
        if (section !== null) prompt = `${prompt}\n\n${section}`;
      }
      return prompt;
    };
    // thinking 批③跨冷恢复（AD-4③）：回放末值覆盖直写引擎内存态——
    // 不走 ChatService.setThinking 发布面（零新事件流零落盘铁律，恢复不重放）；
    // 区别于 model.set 不跨冷恢复现状（TR-AD-41 反例钉死，差异不动）。
    if (material.thinkingOverride !== undefined) engine.setThinking?.(material.thinkingOverride);
    const chatService = new ChatService({
      engine,
      events: ctx.events,
      clock: ctx.clock,
      // 审批闸接线批：挂闸仲裁面（engine_paused → ask.request 卡片 →
      // resume 映射）；与 adapter approvalGate 同批注入（闸制主会话恒配）。
      ...(ctx.askService !== undefined ? { ask: ctx.askService } : {}),
      session: material.session,
      restoredToolCalls: material.toolCalls,
      // P0 熔断闸：截断风暴 → 卸载软重置（registry 晚绑闭包，promoteDraft 同款）
      ...(ctx.onCircuitBreak !== undefined
        ? { onCircuitBreak: () => ctx.onCircuitBreak!(material.session.id) }
        : {}),
      // 定向 steer 转投面——AgentOrchestrationPort.send（契约 v0.3 §3.2）
      // 同链路（目标状态前置判定归调度侧既有 send 链，编排泄零入 driving）
      sendToInstance: (agentId, message) => ctx.scheduler.send(agentId, message),
      // model.changed 的 from 兜底（AD-6：引擎未暴露观测值时
      // 回退全局默认，与 ModelService previous 口径一致）
      modelFallback: () => ctx.defaultModel.current(),
      // 主实例 instantiated 快照供给（AD-5）：读组装缓存
      // 缓存（与 engineFor 实际装配同源，消观测漂移；模型仍取创建时引擎
      // 观测值 ?? 全局默认）；起发布触发在注册表 promoteDraft（转正：
      // 首个用户条目；恢复路径不重发）。
      instantiatedSnapshot: (): ProfileSnapshotData => ({
        systemPrompt: mainSystemPrompt(),
        // 声明面=注册面铁律（code-review M33）：快照 tools 与引擎装配面同过
        // effectiveMainToolNames——未绑定/测试形态时不得快照广告未注册工具。
        tools: effectiveMainToolNames(ctx.mainAssemblyOf(mainAgentKind).tools, {
          kg: (typeof ctx.kgTools === "function" ? ctx.kgTools() : ctx.kgTools) !== undefined,
          codegraph: (typeof ctx.codegraphTool === "function" ? ctx.codegraphTool() : ctx.codegraphTool) !== undefined,
          taskCreate: ctx.taskCreate !== undefined,
          taskReport: ctx.taskReport !== undefined,
          plan: ctx.hasMainPlan,
          coord: ctx.coordination !== undefined,
          memorySearch: (() => {
            // 批E：广告面门控 = isAvailable 现值（engineFor 同口径——注册面
            // 是 service 在场超集，可用性翻转不致注册面缺口，toggle 推送
            // （raw catalog 名直推 setTools）永不撞未注册名）
            const deps = ctx.memorySearchFor?.(material.session.id);
            return deps !== undefined && deps.service.isAvailable();
          })(),
          permissionRequest: ctx.askService !== undefined && ctx.sandboxOf?.() !== undefined,
        }),
        model: engine.currentModel?.() ?? ctx.defaultModel.current(),
        ...(MainSessionProfile.compaction !== undefined
          ? { compaction: ctx.compactionSettings() }
          : {}),
        hooks: MainSessionProfile.hooks.map((H) => H.hookName),
      }),
      // 转正单点触发面：零条目草稿首个用户条目落聚合 → 注册表
      // promoteDraft（恰好一次 instantiated + 补 created；闭包仅在运行期
      // 触发——createFresh 发生在 initialize/运行期，注册表已就位）
      onFirstUserEntry: () => ctx.promoteDraft(material.session.id),
      // W2-D R9/R10 主会话切片注入：复用 spawn 派发同一注入器（KgQueryService
      // .injectTaskSlice——sessionId 跨通道去重同键）；空串回退（未绑定工作
      // 空间时容器注入面回 ""）视为空命中原文透传。D8 W-R6：主会话链恒
      // main 受众（协议行 kg-update 直落措辞——与 spawn 链 worker 版分叉）。
      ...(ctx.taskInjector !== undefined
        ? {
            taskSliceInjector: async (sid: string, text: string) =>
              (await ctx.taskInjector!(sid, text, "main")) || text,
          }
        : {}),
      // T2 turn diff：轮次挂点（开轮重置/收轮冻结——挂点在编排层，不改
      // Session 聚合；endTurn fire-and-forget，冻结流水线后台完成）
      turnDiff: {
        onTurnBegin: (turnId, startedAt) => ctx.turnDiff.beginTurn(diffState, turnId, startedAt),
        onTurnEnd: (turnId, outcome, endedAt) => {
          void ctx.turnDiff.endTurn(diffState, outcome, endedAt);
        },
      },
    });
    // 会话投影消费者（AD-3 §3.2②；多会话 = 按 sessionId 分实例化，
    // architecture-feedback #20 建议采纳）：SubAgent Entry 落聚合 + 账本入账
    // + write-through（fan-out 投影路由按事件 sessionId 分发到本投影）。
    const projection = new SessionProjection({
      repository: ctx.repository,
      getSession: () => chatService.sessionView,
      getMainState: () => ({ agentState: chatService.agentState, toolCalls: chatService.toolCallData }),
      initialUsage: material.usage,
    });
    return { sessionId: material.session.id, chatService, projection, diff: diffState };
  };
}
