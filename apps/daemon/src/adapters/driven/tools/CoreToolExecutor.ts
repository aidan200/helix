import type {
  AgentHarnessTool,
  AgentHarnessToolInvocation,
  AgentTool,
  AgentToolResult,
  Context,
  ExecutionToolContext,
} from "../../../adapters/driven/tools/vendor/pi-harness";
import { BACKGROUND_CONTEXT, withAbortSignal } from "../../../adapters/driven/tools/vendor/pi-harness";
import type { JsonObject, TextContent } from "@earendil-works/pi-ai";
import {
  createBashTool,
  createEditTool as createPiEditTool,
  createReadTool as createPiReadTool,
  createWriteTool,
  NodeExecutionEnv,
} from "../../../adapters/driven/tools/vendor/pi-harness";
import type {
  ToolCallRequest,
  ToolExecutionResult,
  ToolExecutorPort,
} from "../../../application/ports/outbound/ToolExecutorPort";
import type { AgentOrchestrationPort } from "../../../application/ports/inbound/AgentOrchestrationPort";
import type { BrowserPort } from "../../../application/ports/outbound/BrowserPort";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createGrepTool, type GrepToolDeps } from "./grep/GrepTool";
import {
  createPermissionRequestGatedTool,
  createPermissionRequestTool,
  type PermissionRequestToolDeps,
} from "./permission-request/PermissionRequestTool";
import { DEPRECATED_TOOL_NAMES } from "./deprecated-tool-names";
import { createEditTool, type EditToolDeps } from "./edit/EditTool";
import { createReadTool } from "./read/ReadTool";
import { createEditLinesTool } from "./edit-lines/EditLinesTool";
import { createKgTool } from "./kg/KgTool";
import { createKgUpdateTool, type KgUpdateToolDeps } from "./kg-update/KgUpdateTool";
import { createCodegraphTool, type CodegraphToolDeps } from "./codegraph/CodegraphTool";
import { createTaskCreateTool, type TaskCreateToolDeps } from "./task-create/TaskCreateTool";
import { createTaskReportTool, type TaskReportToolDeps } from "./task-report/TaskReportTool";
import { createMemorySearchTool, type MemorySearchToolDeps } from "./memory-search/MemorySearchTool";
import { createTaskOpsTools, type TaskOpsToolDeps } from "./task-ops/TaskOpsTools";
import { createCodemodeTool } from "./codemode/CodemodeTool";
import {
  createTodoReadTool,
  createTodoWriteTool,
  type TodoToolDeps,
} from "./todo/TodoTools";
import { createWebSearchTool } from "./web/WebSearchTool";
import { createWebFetchTool } from "./web/WebFetchTool";
import { createBrowserTool } from "./web/BrowserTools";
import { createImageGenTool, type ImageGenToolDeps } from "./imagegen/ImageGenTool";
import { createDisplayImageTool } from "./imagegen/DisplayImageTool";
import { createAgentSpawnTool, createAgentSendTool, createAgentStatusTool, createAgentInspectTool, createAgentParkTool, createAgentResumeTool } from "./agent/AgentOrchestrationTools";
import { type CoordToolDeps, createCoordClaimTool, createCoordQueryTool, createCoordReleaseTool } from "./coord/CoordTools";
import { imagesOfContent } from "../../../application/services/images";
import type { KgQueryService } from "../../../application/services/kg/KgQueryService";
import type { KnowledgeWriteOp, WriteResult } from "../../../domain/kg/types";
import { wrapEnvForDiff, type EnvWriteHook } from "./TurnDiffEnvWrap";
import { wrapEnvForSandbox, type SandboxRuntime } from "./SandboxEnvWrap";
import { wrapEnvForBashSense, type BashSenseRuntime } from "./BashSenseEnvWrap";
/**
 * CoreToolExecutor —— ToolExecutorPort 的真实现（architecture.md §3.4，
 * 落位 adapters/driven/tools，AD-17/AD-10）。
 *
 * 两件事：
 * 1. **执行**（ToolExecutorPort.execute）：service 层工具编排的出口——
 *    按名查找注册表工具并真实执行（bash/write 来自 `pi-agent-core/node`
 *    内置，ExecutionEnv 用其 Node 实现；edit/read/edit-lines 为自写
 *    （AD-12 同名覆盖 + 失败推荐管线/行号输出），同 env 同沙箱 cwd；
 *    grep 为自写，同 env 同沙箱 cwd）。
 * 2. **装配**（resolveTools）：把 profile 声明的工具集装配成 pi
 *    AgentTool 清单交给 AgentRuntime——内置工具是 AgentHarnessTool
 *    （execute 多一个 context 参数），经 bindToolContext 闭包绑定
 * （闭包绑定，~5 行/工具）。
 *
 * 封装边界：pi 工具符号只出现在本目录；pi-engine 与
 * 本目录互不 import，装配经组合根（AG 套件守护）。日后整体替换本目录
 * （如换工具实现）不动其他层。
 *
 * 历史：loop 投影面（resolveLoopTools 工具桥，Phase 4）随主会话 loop
 * 通道退役（loop 通道退役批）移除——git 历史可考。
 */

/**
 * AgentHarnessTool → AgentTool 的 context 绑定（签名差异闭包消解）：
 * pi 0.85 后内置工具 execute 为六参形态（onUpdate/toolContext/invocation/
 * context），Agent 期望四参形态（signal/onUpdate 可选）——用闭包把
 * {env} toolContext 绑进去；signal 折进 chord Context（withAbortSignal），
 * invocation 用无备忘能力的占位实现（经典 Agent 驱动面无 harness
 * invocation 概念）。
 */
export function bindToolContext<T extends ExecutionToolContext>(
  tool: AgentHarnessTool<T, any, any>,
  context: T,
): AgentTool<any> {
  return {
    ...tool,
    execute: (toolCallId, params, signal, onUpdate) =>
      tool.execute(
        toolCallId,
        params,
        onUpdate ?? (() => {}),
        context,
        noopInvocation(toolCallId),
        contextOfSignal(signal),
      ),
  } as AgentTool<any>;
}

/** 裸跑面超时（秒，P0 裸跑超时批）：permission_request 批准后裸执行的上限——
 * 防无限挂（2026-11-03 事故：autoApprove 短路后裸跑 cargo 冷编译挂 20 分钟
 * 且 abort 无感）；编译类长命令合法，600s 平衡。 */
export const UNSANDBOXED_EXEC_TIMEOUT_SECONDS = 600; // 600s：覆盖 cargo 冷编译实测 ~440s 类合法长任务，仍根治无限挂

/** AbortSignal → chord Context（无信号 = BACKGROUND_CONTEXT）。 */
function contextOfSignal(signal: AbortSignal | undefined): Context {
  return signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
}

/** 经典 Agent 驱动面的 invocation 占位（memo 无持久后备，恒 undefined/空操作）。 */
function noopInvocation(toolCallId: string): AgentHarnessToolInvocation {
  return {
    invocationId: toolCallId,
    operationId: toolCallId,
    turnId: toolCallId,
    getMemo: () => Promise.resolve(undefined),
    setMemo: () => Promise.resolve(),
  };
}

/** kg 双工具注入面（T3.3；query/write 均为结构化面——KgQueryService/
 * KgWriteService 与测试替身同形）。 */
export interface KgToolOptions {
  readonly query: Pick<KgQueryService, "search" | "searchUnion" | "get" | "locate" | "affected" | "listCandidates">;
  /**
   * kg 写面（kg-update 注册开关，T2.2 起可选）：缺席 = 只注册只读 kg 工具
   * ——编排主 agent 会话（AD-10：编排器不持 kg 写工具）的装配形态；
   * 主会话/子进程注入 write 则双工具全注册（既有行为不变）。
   */
  readonly write?: { write(projectRoot: string, op: KnowledgeWriteOp): WriteResult };
  /**
   * 写入口语义查重闸（批2 WP-C，可选件——缺席零查重）：createNode/
   * batchCreateNodes 成功后软警告 + similarTo 连线 + 疑似重复候选；
   * updateNode 不触发。实现 = KgDedupService（主会话/子进程两装配面同源注入），
   * 结构面 = KgUpdateToolDeps["dedup"]（同形透传）。
   */
  readonly dedup?: KgUpdateToolDeps["dedup"];
  readonly workspaceRoot: string;
  readonly scanProjects: () => readonly string[];
  /**
   * 任务归属上下文（T4.2 机械注入，AD-10）：批次子进程接线层注入——
   * kg-update 三写路径的 taskId/originBatchId 默认值源（LLM 显式传参
   * 优先）。缺席 = 非任务上下文（主会话/chat 子进程）→ 零注入。
   */
  readonly taskContext?: () => { readonly taskId: string; readonly originBatchId: string } | undefined;
}

export interface CoreToolExecutorOptions {
  /** 工具沙箱 cwd（相对路径的解析根；daemon 侧为进程工作区，测试指向 tmp）。 */
  readonly cwd: string;
  /** 图片压缩总闸注入（图片治理批）：read/browser 工具构造共享；缺省 = 启用。 */
  readonly imageDownscaleEnabled?: () => boolean;
  /** shell 覆盖（透传 NodeExecutionEnv；测试/特殊环境用）。 */
  readonly shellPath?: string;
  readonly shellEnv?: Record<string, string>;
  /**
   * 编排端口：提供则注册 agent_spawn/agent_send/agent_status/agent_inspect
   * + agent_park/agent_resume（⑤ 链 C，仅 Main 声明）六工具
   * （经 port 回 SchedulerService，TR-AD-9）；缺省不注册（SubAgent 子进程
   * 装配/无编排场景的 profile 不声明这些名）。
   */
  readonly orchestration?: AgentOrchestrationPort;
  /**
   * 占用协调注入面（U4）：提供则注册 coord_claim/coord_release/coord_query
   * 三工具（仅 MainSessionProfile 声明——决策主体；SubAgent 执行者不拿
   * 决策工具）。缺省不注册。
   */
  readonly coord?: CoordToolDeps;
  /**
   * 浏览器连接端口（动态族）：提供则注册单 browser 工具（action 参数
   * 分发，纯薄转投，CDP 知识全在 port 实现）；缺省不注册——ChildMain
   * （SubAgent 子进程）只传 cwd，子进程无动态族。
   */
  readonly browser?: BrowserPort;
  /**
   * 生图渠道注入面（多渠道生图批 v1）：generate_image 无条件注册
   *（codemode 同款——声明面可见性归 profile；缺席 = stub 版执行响亮报
   * 「未装配」，resolveNames 声明即注册恒成立，测试 rig 零适配）。
   * 渠道可用性是运行时事实——无 key 环境工具报错教配置，不静默缺席。
   */
  readonly imageGen?: ImageGenToolDeps;
  /** browser open 的 tab 归属（owner 维度回收/观测；缺省 "main"）。 */
  readonly ownerId?: string;
  /**
   * grep 后端定格注入（AF-1 启动定格产物：组合根一次性 resolve+探针后
   * 经此注入 rg 路径；rg 单后端——缺省 = unavailable 定格，工具响亮失败。
   * ChildMain 子进程经 HELIX_RG_PATH env 透传消费）。
   */
  readonly grep?: GrepToolDeps;
  /**
   * 自写 edit/edit-lines 注入面（T3.1）：notifyWrite 写后通知（T2.2
   * KgSyncService 契约签名，未到位时容缺空操作）+ onEditApplied 成功路径
   * 挂点（T3.2 附着接线预留）。缺省 = 全容缺。
   */
  readonly edit?: EditToolDeps;
  /**
   * kg 双工具注入面（T3.3）：提供则注册 kg（只读 search/get）与
   * kg-update（即时落账/supersede）。主会话（buildSessionStack）与
   * SubAgent 子进程（ChildMain 本地栈）均注入；D8 W-R6 后工具集归属：
   * subagent-worker 只声明 kg、subagent-kg-writer（图谱产出型批次）声明
   * 双工具；注册面恒宽（声明面管控谁可见）；缺省不注册（既有测试形态）。
   */
  readonly kg?: KgToolOptions;
  /**
   * codegraph 工具注入面（W1-B，R5/R7）：提供则注册 codegraph（只读六 op）。
   * 主会话（buildSessionStack）与 SubAgent 子进程（ChildMain 本地栈）注入——
   * Orchestrator 不挂（R7，OrchestratorProfile 不声明该名）。缺省不注册
   * （既有测试形态/未绑定 workspace 时 profile 同步剔除该名）。
   */
  readonly codegraph?: CodegraphToolDeps;
  /**
   * todo 双工具注入面（plan 三工具改名批，C+B）：实例待办清单写口
   * （todo_write 全量替换 / todo_read）。SubAgent 子进程
   * （ChildMain 本地栈）与主会话（buildSessionStack 主会话 executor——
   * instanceId = sessionId 作用域）均注入；instanceId 由装配面注入（工具
   * 参数零 instanceId，防伪造）。缺省不注册（既有测试形态——profile 声明
   * 两名时必须注入，resolveTools fail-fast；主会话未注入时 engineFor 同步
   * 剔除两名）。
   */
  readonly plan?: TodoToolDeps;
  /**
   * task_create 工具注入面（T2.4，AD-7 chat 第二创建入口）：TaskEngine
   * createTask 面 + 回执读面。仅主会话（buildSessionStack engineFor）注入
   * ——task_create 不进 SubAgent 生效集（批次 SubAgent 不能建任务，AD-2
   * 创建按宿主）；ChildMain 子进程本地栈不注入。缺省不注册（既有测试
   * 形态/SubAgent 装配——MainSessionProfile 声明该名时必须注入，
   * resolveTools fail-fast）。
   */
  readonly taskCreate?: TaskCreateToolDeps;
  /**
   * task_report 工具注入面（D3，chat 回流通用报告查询面）：任务读面
   *（TaskQueryService list/detail 投影）+ closure_records 读面 + 报告目录
   * 约定。仅主会话（buildSessionStack engineFor）注入——task_report 不进
   * SubAgent/编排主 agent 生效集（批次/编排面无查询其他任务报告职责）；
   * ChildMain 子进程本地栈不注入。缺省不注册（既有测试形态——
   * MainSessionProfile 声明该名时必须注入，resolveTools fail-fast）。
   */
  readonly taskReport?: TaskReportToolDeps;
  /**
   * memory_search 工具注入面（批E 编码 agent 记忆消费面工具化）：提供则
   * 注册 memory_search（长期记忆只读语义检索）。主会话
   * （sessionEngineFactory engineFor，会话级闭包供 projectOf）与 SubAgent
   * 子进程（ChildMain 本地栈）注入——Orchestrator 不声明该名（栈级无会话
   * 项目上下文，与批D 不注入同口径）。检索面 = StewardMemoryService 窄面
   * （searchMemories/isAvailable）；项目 scope 由 projectOf 装配面闭包供给
   * （工具参数无 project 防伪造）。缺省不注册（测试形态——profile 声明该名
   * 时 engineFor 同步剔除，kg/codegraph W1 模式同构；ChildMain 恒注册，
   * 记忆未装配时调用降级文案不炸）。
   */
  readonly memorySearch?: MemorySearchToolDeps;
  /**
   * 任务引擎回口工具族注入面（T2.2，AD-3③）：七工具（划批次落行/派发落章/
   * 阶段推进/阶段产物聚合/任务收口/装配完成回执）+ 编排者台账读变体。仅编排主 agent
   * 会话（组合根 orchestrator-runtime 工厂）注入——不进主会话/SubAgent
   * 生效集（批次成败收口不在 LLM 面，硬约束判定归 TaskOrchestratorService
   * 代码机械执行）。jobId 由装配面绑定。缺省不注册。
   */
  readonly taskOps?: TaskOpsToolDeps;
  /**
   * MCP 命名空间工具注入面（mcp 批）：提供则注册全部动态发现工具
   * （`${server}__${tool}`，适配器产物 McpRegistry.currentTools 现值）。
   * 注册面不认识 MCP——只收 AgentHarnessTool[]（发现/适配在组合根）；
   * 运行期增量经 appendTools（McpRegistry 到位即推）。缺省不注册
   * （无 MCP server / 未就绪形态）。
   */
  readonly mcp?: { readonly tools: readonly AgentHarnessTool<ExecutionToolContext, any, any>[] };
  /**
   * env.writeFile 写前快照钩子（T2 turn diff 数据链）：提供则包装本
   * executor 的共享 env（writeFile 前触发——此时磁盘仍是旧内容，读旧
   * 内容快照/上报元数据）；hook 异常吞咽不影响写入；缺省不包装（行为
   * 零差）。主会话绑 mainInstanceId（buildSessionStack 闭包），SubAgent
   * 子进程绑 stdout file-write 行（ChildMain）。
   */
  readonly writeHook?: EnvWriteHook;
  /**
   * 沙箱运行时（可选槽——off/未注入 = 零包装零差）：注入则包装 env 的
   * exec（bash → /usr/bin/sandbox-exec）与写方法族（writeFile/appendFile/
   * renameFile/remove/createDir 路径判定）。包装在 writeHook（diff 快照）
   * 之外层：被拒的写不产生 diff 事实。装配面见 sandboxSetup.readSandboxRuntime
   * （配置读取 + 自检降级）；main（sessionEngineFactory）与 SubAgent 子进程
   * （ChildMain）两端同构注入。
   */
  readonly sandbox?: SandboxRuntime;
  /**
   * bash 写感知运行时（可选槽——U0b；未注入 = 零包装零差）：注入则包装
   * env 的 exec（前快照 → 原执行 → 后快照差集 → onObserved 出口）。
   * 包装在沙箱之外最外层（看到原始 command，快照口径覆盖沙箱执行）。
   * main（sessionEngineFactory → registry.recordMany）与 SubAgent 子进程
   * （ChildMain → wire bash-fact 行上报）两端同构注入。
   */
  readonly bashSense?: BashSenseRuntime;

  /**
   * permission_request（agent 主动申请一次性沙箱外执行——批准后走
   * unsandboxedExec 裸跑）。仅沙箱开启时注入（装配面判定）；off 态不注册。
   * 缺省不注册（既有测试形态）。
   */
  readonly permissionRequest?: PermissionRequestToolDeps;
  /**
   * 闸制版开关（审批闸接线批）：true 时注册 createPermissionRequestGatedTool
   *（纯裸跑版——审批在 beforeToolCall 闸完成，execute 不再走 ask.request
   * 防双卡片）；主会话闸装配时与 approvalGate 同批注入。异步版（SubAgent
   * 子进程 RemoteAskPort 链）不受影响。
   */
  readonly permissionRequestGated?: boolean;
}

export class CoreToolExecutor implements ToolExecutorPort {
  private readonly context: ExecutionToolContext;
  private readonly registry: Map<string, AgentHarnessTool<ExecutionToolContext, any, any>>;
  /** 提权申请批：permission_request 裸执行面（构造时绑 baseEnv；批准后的执行通道）。 */
  /** 裸执行面结果：**合并输出流**（pi exec 不分 stdout/stderr）+ 退出码。 */
  readonly unsandboxedExec: (command: string) => Promise<{ output: string; exitCode: number }>;

  constructor(options: CoreToolExecutorOptions) {
    const baseEnv = new NodeExecutionEnv({
      cwd: options.cwd,
      shellPath: options.shellPath,
      shellEnv: options.shellEnv,
    });
    // T2 turn diff：写前快照钩子包装（缺省零包装零差；hook 异常吞咽）。
    // 沙箱包装在外层（先判定拒绝、后快照——被拒写不进 diff 事实）；
    // bash 感知最外层（原始 command 定快照计划，覆盖沙箱执行效果）
    const env = wrapEnvForBashSense(
      wrapEnvForSandbox(
        wrapEnvForDiff(baseEnv, options.writeHook),
        options.sandbox,
      ),
      options.bashSense,
    );
    this.context = { env };
    // 提权申请批：permission_request 裸执行面 = baseEnv（沙箱装饰前的原始
    // NodeExecutionEnv——批准后绕开 sandbox-exec 的唯一通道；与共享 env
    // 同 cwd/shellEnv）。pi 0.85 exec 结果只携 exitCode+元数据，输出经
    // onUpdate 投递——本面挂一级折叠 tap 收全文（SandboxEnvWrap.tapOutput
    // 同手法）。
    // P0 裸跑超时批（2026-11-03 事故）：裸跑面必带 timeout（600s）——此前无
    // 限挂（实证：autoApprove 短路后裸跑 cargo 全量冷编译挂 20 分钟，abort
    // 无感永挂）。超时 exec 面自动 killProcessTree 并返 timeout 错误。编译
    // 类长命令合法（spike 冷编译 10 分钟+），600s 平衡。
    this.unsandboxedExec = async (command: string) => {
      let text = "";
      const res = await baseEnv.exec(
        command,
        {
          timeout: UNSANDBOXED_EXEC_TIMEOUT_SECONDS,
          onUpdate: (update: { kind: string; text?: string; output?: { text: string } }) => {
            if (update.kind === "append") text += update.text ?? "";
            else if (update.kind === "replace") text = update.output?.text ?? "";
          },
        },
        BACKGROUND_CONTEXT,
      );
      if (!res.ok) throw new Error(res.error.message);
      return { output: text, exitCode: res.value.exitCode };
    };
    const tools: AgentHarnessTool<ExecutionToolContext, any, any>[] = [
      // pi 内置四工具基线注册（F-20：registry 按 name 平铺，内置无特权）
      createBashTool(),
      createPiReadTool(),
      createWriteTool(),
      createPiEditTool(),
      // 自写三件（AD-12）：同名覆盖 pi 内置 edit/read（后注册者胜）+
      // 新增 edit-lines 行锚编辑；write/bash 保留 pi 注册
      createReadTool({ isDownscaleEnabled: options.imageDownscaleEnabled }),
      createEditTool(options.edit),
      createEditLinesTool(options.edit),
      createGrepTool(options.grep),
      createWebSearchTool(),
      createWebFetchTool(),
    ];
    if (options.orchestration !== undefined) {
      tools.push(
        createAgentSpawnTool(options.orchestration),
        createAgentSendTool(options.orchestration),
        createAgentStatusTool(options.orchestration),
        createAgentInspectTool(options.orchestration), // T3-B
        createAgentParkTool(options.orchestration), // ⑤ 链 C：挂起（仅 Main 声明）
        createAgentResumeTool(options.orchestration), // ⑤ 链 C：恢复（仅 Main 声明）
      );
    }
    if (options.coord !== undefined) {
      // U4：coord 三工具（占用协调声明/查询面——身份绑定装配面注入）
      tools.push(
        createCoordClaimTool(options.coord),
        createCoordReleaseTool(options.coord),
        createCoordQueryTool(options.coord),
      );
    }
    if (options.browser !== undefined) {
      tools.push(
        createBrowserTool(options.browser, options.ownerId ?? "main", {
          isDownscaleEnabled: options.imageDownscaleEnabled,
        }),
      );
    }
    // 多渠道生图批 v1：generate_image 无条件注册（codemode 模式——可见性
    // 归 profile 声明面；deps 缺席 = stub 版响亮报错，渠道可用性运行时判定）。
    // 生图产物豁免批：总闸 + 原图落盘统一在此合并注入（此前 imageGen 注入时
    // 总闸漏透传——生图压缩恒开，设置页开关从未生效，顺手修复）；落盘 =
    // <cwd>/.helix/generated-images/（cwd = 工具沙箱 cwd = workspace 绑定根）。
    tools.push(
      createImageGenTool({
        ...options.imageGen,
        generate:
          options.imageGen?.generate ??
          (() => {
            throw new Error("生图渠道未装配（executor 未注入 imageGen deps——测试/子进程形态）");
          }),
        ...(options.imageDownscaleEnabled !== undefined
          ? { isDownscaleEnabled: options.imageDownscaleEnabled }
          : {}),
        persistOriginal: persistGeneratedOriginal(options.cwd),
      }),
    );
    // 图片显示工具批：display_image 无条件注册（markdown 本地路径图片在
    // 聊天窗渲染不了的补充通道——仅 main 声明，见 MainSessionProfile）。
    // 图片治理总闸同源注入（与 browser/generate_image 同开关）。
    tools.push(
      createDisplayImageTool(
        options.imageDownscaleEnabled !== undefined
          ? { isDownscaleEnabled: options.imageDownscaleEnabled }
          : undefined,
      ),
    );
    if (options.kg !== undefined) {
      // kg 双工具（T3.3）：kg 只读面恒注册；kg-update 即时落账面仅在 write
      // 注入时注册（T2.2 write 转可选——编排主 agent 只读形态不注册写面）
      tools.push(createKgTool({ query: options.kg.query }));
      if (options.kg.write !== undefined) {
        tools.push(
          createKgUpdateTool({
            query: options.kg.query,
            write: options.kg.write,
            workspaceRoot: options.kg.workspaceRoot,
            scanProjects: options.kg.scanProjects,
            ...(options.kg.taskContext !== undefined ? { taskContext: options.kg.taskContext } : {}),
            ...(options.kg.dedup !== undefined ? { dedup: options.kg.dedup } : {}),
          }),
        );
      }
    }
    if (options.codegraph !== undefined) {
      // codegraph（W1-B，R5）：只读六 op 薄壳（注册即只读——工具面零写路径）
      tools.push(createCodegraphTool(options.codegraph));
    }
    if (options.plan !== undefined) {
      // todo 双工具（plan 三工具改名批）：实例待办清单（薄壳调 WorkLedgerService；
      // 子进程本地栈 + 主会话栈两域同构注入）
      tools.push(
        createTodoWriteTool(options.plan),
        createTodoReadTool(options.plan),
      );
    }
    if (options.taskCreate !== undefined) {
      // task_create（T2.4，AD-7）：chat 第二创建入口薄壳（与 /project 入口
      // 同一 createTask API；仅 MainAgent 生效集）
      tools.push(createTaskCreateTool(options.taskCreate));
    }
    if (options.taskReport !== undefined) {
      // task_report（D3）：chat 回流通用报告查询面（list/get 只读；
      // 仅 MainAgent 生效集——报告全文不进回执，MainAgent 用 read 按需读）
      tools.push(createTaskReportTool(options.taskReport));
    }
    if (options.memorySearch !== undefined) {
      // memory_search（批E）：长期记忆只读语义检索薄壳（复用管家 recall
      // 管线底层；主动检索记 markRecalled 复习强化）
      tools.push(createMemorySearchTool(options.memorySearch));
    }
    if (options.taskOps !== undefined) {
      // 任务引擎回口工具族（T2.2，AD-3③）：仅编排主 agent 会话生效集
      tools.push(...createTaskOpsTools(options.taskOps));
    }
    if (options.permissionRequest !== undefined) {
      // permission_request（提权申请批）：沙箱开启时装配面注入——agent 一次性
      // 提权执行申请通道（批准后裸跑，不记 always-allow）；闸制开关（审批闸
      // 接线批）切纯裸跑版（审批前置到 beforeToolCall，execute 防双卡片）。
      tools.push(
        options.permissionRequestGated === true
          ? createPermissionRequestGatedTool({
              unsandboxedExec: options.permissionRequest.unsandboxedExec,
              ...(options.permissionRequest.autoApprove !== undefined ? { autoApprove: options.permissionRequest.autoApprove } : {}),
            })
          : createPermissionRequestTool(options.permissionRequest),
      );
    }
    if (options.mcp !== undefined && options.mcp.tools.length > 0) {
      // 第九族（mcp 批）：MCP 动态发现工具——组合根先行发现适配后注入
      //（注册面零 MCP 知识；后注册者胜同内置语义——MCP 追加在末尾，撞名时
      // MCP 覆盖内置；防撞靠 MCP 名带 `${server}__${tool}` 命名空间前缀的
      // 发现面纪律，内置名无前缀不会与之相撞）。
      tools.push(...options.mcp.tools);
    }
    const registry = new Map<string, AgentHarnessTool<ExecutionToolContext, any, any>>();
    for (const tool of tools) registry.set(tool.name, tool);
    // codemode（pi-codemode 接入批）：**注册面恒宽、声明面管控**（kg 同款
    // 先例——MainSessionProfile 声明才可见，SubAgent/编排面不声明即不可见）。
    // 无外部注入依赖（仅 pi-codemode 包），无条件注册；getTools 读现值快照
    //（MCP appendTools 增量后即时可见；排除集在 CodemodeTool 侧管）。
    registry.set("codemode", createCodemodeTool({ getTools: () => [...registry.values()] }));
    this.registry = registry;
  }

  /**
   * 运行期追加工具（mcp 批）：MCP server 到位即推——组合根对活跃会话
   * executor 调用（配合 resources.changed 刷新链的 setTools 直改面）。
   * 同名覆盖（Map.set 幂等语义）；新会话不受影响（构造时现值注入）。
   */
  appendTools(tools: readonly AgentHarnessTool<ExecutionToolContext, any, any>[]): void {
    for (const tool of tools) this.registry.set(tool.name, tool);
  }

  /** profile 声明的工具集 → AgentRuntime 装配用 AgentTool 清单（组合根接线）。 */
  resolveTools(names: readonly string[]): AgentTool<any>[] {
    return this.resolveNames(names, { lenient: false });
  }

  /**
   * 弹性装配面（幽灵工具名复发修复批）：子进程（ChildMain）专用——与
   * resolveTools 同一解析链，差异仅在未注册名分支：**永不抛错**，改返
   * 「未知工具+可用清单」错误占位工具（执行时返回引导文本让模型自纠）。
   *
   * 为什么子进程面要弹性：profile.tools 来自父进程 spawn 快照 env
   * （HELIX_TOOLS_JSON，父进程内存态定格）——父进程 stale 时可携带子
   * 进程注册表不认识的名（版本斜差：工具改名后旧父进程仍发旧名），
   * resolveTools 抛错 = 子进程整崩（实证：四实例「工具 "sandbox_request"
   * 不在注册表」崩溃收口）。主会话面（engineFor）仍走 resolveTools
   * fail-fast（装配名来自本进程目录，无斜差向量，fail-fast 保留接线
   * 错误的即时间可见性）。
   */
  resolveToolsResilient(names: readonly string[]): AgentTool<any>[] {
    return this.resolveNames(names, { lenient: true });
  }

  /** 共享解析循环（resolveTools / resolveToolsResilient 单点）：lenient
   *  仅分叉未注册名分支（throw vs 占位）；已废弃名别名分支两者共享。 */
  private resolveNames(names: readonly string[], opts: { lenient: boolean }): AgentTool<any>[] {
    const resolved: AgentTool<any>[] = [];
    for (const name of names) {
      const tool = this.registry.get(name);
      if (tool !== undefined) {
        resolved.push(bindToolContext(tool, this.context));
        continue;
      }
      // permission_request（提权申请批）：「声明恒在、注册面门控」特例——沙箱
      // off 时 executor 未注入该槽，本名单点容忍跳过（其余名维持硬校验防
      // 吊名；装配面 effectiveMainToolNames/ChildMain 剔除是生效集观测面，
      // 与本容忍互补不冲突）
      if (name === "permission_request") continue;
      // 已废弃工具名（幽灵工具名复发修复批）：映射目标在注册表 → 委派别名
      // （工具名保留声明名与声明面一致，执行自动改写到新名 + 结果首行改写
      // 注记——版本斜差的旧名不再整崩）；映射目标缺席（如沙箱 off 未注册）
      // → 落入未注册名分支（lenient ? 占位 : throw）。
      const deprecatedTo = DEPRECATED_TOOL_NAMES.get(name);
      if (deprecatedTo !== undefined) {
        const target = this.registry.get(deprecatedTo);
        if (target !== undefined) {
          resolved.push(this.deprecatedAliasTool(name, target, deprecatedTo));
          continue;
        }
      }
      if (opts.lenient) {
        resolved.push(this.unknownToolStub(name)); // 占位兜底：绝不崩进程
        continue;
      }
      throw new Error(
        `工具 "${name}" 不在注册表（已注册：${[...this.registry.keys()].join(", ")})——检查 profile 的 tools 声明`,
      );
    }
    return resolved;
  }

  /**
   * 已废弃名 → 新名委派别名：名字面保留声明名（provider 工具清单与声明面
   * 一致），parameters/description 承自新名（模型按新名 schema 出参），
   * execute 全参透传新名实现，结果首行前插改写注记（调用方可观测改写事实）。
   */
  private deprecatedAliasTool(
    deprecatedName: string,
    target: AgentHarnessTool<ExecutionToolContext, any, any>,
    newName: string,
  ): AgentTool<any> {
    const note = `（已自动改写：${deprecatedName} → ${newName}）`;
    const alias: AgentHarnessTool<ExecutionToolContext, any, any> = {
      ...target,
      name: deprecatedName,
      execute: async (toolCallId, params, onUpdate, context, invocation, ctx) => {
        const result = await target.execute(toolCallId, params, onUpdate, context, invocation, ctx);
        const blocks = result.content.length > 0 ? [...result.content] : [{ type: "text", text: "" } as TextContent];
        return { ...result, content: [{ type: "text", text: note } as TextContent, ...blocks] };
      },
    };
    return bindToolContext(alias, this.context);
  }

  /** 未注册名错误占位（lenient 装配面专用）：执行返回「未知工具+可用清单」
   *  引导文本——模型收到后可自纠（改用可用工具）；注册零动作零副作用。 */
  private unknownToolStub(name: string): AgentTool<any> {
    const text =
      `未知工具 "${name}"（可用：${[...this.registry.keys()].join(", ")}）——` +
      `该名字不在本实例注册表（可能是任务描述引用了已改名/不存在的工具名）；请改用可用工具重试。`;
    const stub: AgentHarnessTool<ExecutionToolContext, any, any> = {
      name,
      label: name,
      description: text,
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async (): Promise<{ content: TextContent[]; details: undefined }> => ({
        content: [{ type: "text", text }],
        details: undefined,
      }),
    };
    return bindToolContext(stub, this.context);
  }

  async execute(request: ToolCallRequest): Promise<ToolExecutionResult> {
    const tool = this.registry.get(request.toolName);
    if (!tool) {
      return {
        content: `未知工具 "${request.toolName}"（可用：${[...this.registry.keys()].join(", ")}）`,
        isError: true,
      };
    }
    try {
      const result: AgentToolResult<any> = await tool.execute(
        request.toolCallId,
        request.args as never,
        () => {},
        this.context,
        noopInvocation(request.toolCallId),
        contextOfSignal(request.signal),
      );
      // 图片下行：工具结果 content 内的 image 块 → images data URL 数组
      //（textOfResult 不动——文本拼接仍是纯文本 + (image) 占位）
      const images = imagesOfContent(result.content);
      return {
        content: textOfResult(result),
        isError: false,
        ...(images.length > 0 ? { images } : {}),
      };
    } catch (error) {
      // 工具以异常表达失败（如 bash exit≠0）：转结构化 error 结果（不抛出——
      // 调用方（service/loop）决定如何记录与回注）
      return {
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      };
    }
  }
}

/** AgentToolResult.content → 回注文本（text 块拼接；非文本块以占位符标记）。 */
function textOfResult(result: AgentToolResult<any>): string {
  return result.content
    .map((block) => (block as TextContent).type === "text" ? (block as TextContent).text : `(${(block as TextContent).type})`)
    .join("\n");
}

/**
 * 生图产物原图落盘闭包（生图产物豁免批）：>2MB 产物触发压缩时原图写
 * <cwd>/.helix/generated-images/helix-gen-<stamp>-<rand>.<ext>（cwd = 工具
 * 沙箱 cwd = workspace 绑定根——隐藏目录不污染可见文件树；持久保留不随
 * tmp 清理纪律回收——用户作品，正式归档由模型按用户指定路径 cp）。
 */
function persistGeneratedOriginal(
  cwd: string,
): (image: { data: string; mimeType: string }) => Promise<string> {
  return async (image) => {
    const dir = path.join(cwd, ".helix", "generated-images");
    await mkdir(dir, { recursive: true });
    const ext =
      image.mimeType === "image/png"
        ? "png"
        : image.mimeType === "image/webp"
          ? "webp"
          : image.mimeType === "image/gif"
            ? "gif"
            : "jpg";
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const rand = Math.random().toString(36).slice(2, 8);
    const file = path.join(dir, `helix-gen-${stamp}-${rand}.${ext}`);
    await writeFile(file, Buffer.from(image.data, "base64"));
    return file;
  };
}
