/**
 * WsServerAdapter —— WS 驱动侧（architecture.md §3.5）。
 *
 * Bun.serve({ hostname: "127.0.0.1", port, websocket }) 原生实现，零新依赖：
 * - HTTP 面：GET /helix-dev-token（浏览器侧 token 获取通道，loopback Origin
 *   反射，见 PROTOCOL.md §9）+ 前端静态产物（组合根注入 driven StaticServe
 *   的 handler，driving 不 import driven——AG-02③）；
 * - WS 面：hello 握手 token 校验（三分支拒绝：发 error 帧后 close）→
 *   welcome + 立即推 session.snapshot（重连恢复 = 快照+增量，AD-16；当前
 *   会话命中零条目内存草稿 → welcome.draft + attach() 无参注册连接、不
 *   订阅草稿会话不推快照——草稿链 subscribeSession 仍可用）→
 *   命令帧路由到 inbound port（只转发不决策，AG-12）→
 *   事件经 EventStream（EventPublisherPort 实现）下发。
 *
 * 会话作用域命令按信封 sessionId 路由（AD-4 多会话：缺省 = 当前
 * 会话，v0/v0.1 兼容）经 SessionDirectoryPort/SessionChatPort 解析目标会话；
 * session 族命令（list/loadHistory/delete）+ 草稿建会话链（chat.send 信封
 * 省略 sessionId + payload.draft=true，契约 B §1.5）在此落地；握手 welcome
 * 快照升级为「当前订阅会话」（当前会话 = 注册表最近活跃会话）。
 *
 * 命令路由：routeCommand 全文件唯一 switch（现行 case 计数以代码为准）
 * 逐 case 一行转发到 handlers/{chat,session,agent,trace,model,auth,kg,task,
 * mcp,resource,thinking,workspace,web,diff,config}.ts——命令结果帧/错误码
 * 契约见 PROTOCOL.md（契约 C §2.2/§4）；依赖接口与族 context 构造器在
 * command-contexts.ts（体量治理拆分，机械迁出零行为差）；
 * sessionStamp/snapshotFrame 盖章链留本类，handler 经上下文回调机械引用
 * 零行为差（不为省行数造成第二份）。
 *
 * 绑定纪律：仅 127.0.0.1，禁止 0.0.0.0/::——构造期即钉死。
 */
/** 依赖接口与十一族 context 构造器拆分至 command-contexts.ts（体量治理；机械迁出零行为差）。 */
export type { McpCommandDeps, WsServerAdapterDeps } from "./command-contexts";
import { createCommandContexts, type WsServerAdapterDeps } from "./command-contexts";
import type {
  AgentStateDto,
  ConnectionErrorEvent,
  ConnectionWelcomeEvent,
  EventEnvelope,
  FrameVersion,
  SessionSnapshotEvent,
} from "@helix/protocol";
import { PROTOCOL_VERSION, SYSTEM_SESSION_ID, VOICEPRINT_MODEL_FILENAME, VOICEPRINT_MODEL_HTTP_PATH, VOICEPRINT_MODEL_MAX_BYTES } from "@helix/protocol";
// AG-12：ws-server 对 domain 仅 type-only——normalize 校验收口在 driven
// adapter 入口（architecture.md §3.5b「调仓储前」）
import type { ServerWebSocket } from "bun";

/** 单连接发送缓冲上限（code-review M 背压）：token 级流式 delta 发慢客户端时
 *  缓冲无监测可无限堆积（内存注入面）；超阈值断开（客户端重连经快照收敛现值）。 */
export const WS_BUFFER_LIMIT_BYTES = 8 * 1024 * 1024;

/** 握手超时窗口缺省（修复批③：10s 内未收到合法 hello → auth.timeout 自清）。 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

/** 原始发送面工厂（code-review M 背压守护，单测缝）：缓冲超阈值 → 断连慢客户端
 * （4000 = 应用自定义关闭码），不发送不堆积；onDrop 供观测（adapter 接 console.warn）。
 * onWatermark（快照体量批日志增强）：缓冲越过半限（慢客户端预警水位线）时回调
 * ——每次发送检查都可能触发，去重归调用方（adapter 侧按连接一次性记录）。 */
export function createRawSender(
  ws: {
    readonly readyState: number;
    send(data: string): unknown;
    getBufferedAmount(): number;
    close(code?: number, reason?: string): void;
  },
  onDrop?: (buffered: number) => void,
  onWatermark?: (buffered: number) => void,
): FrameSender {
  return (frame: EventEnvelope) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const buffered = ws.getBufferedAmount();
    if (buffered > WS_BUFFER_LIMIT_BYTES) {
      onDrop?.(buffered);
      ws.close(4000, "发送缓冲超限（背压断连，重连经快照收敛）");
      return;
    }
    if (buffered > WS_BUFFER_LIMIT_BYTES / 2) onWatermark?.(buffered);
    ws.send(JSON.stringify(frame));
  };
}
import { mkdirSync, writeFileSync } from "node:fs";
import { EventStream, type FrameSender } from "./EventStream";
import { toSnapshotDto, TAIL_WINDOW_SIZE } from "./DtoMapper";
import type { SessionStateView } from "../../../application/ports/inbound/SessionPort";
import type { ConnState } from "./handlers/context";
import {
  handleAgentKill,
  handleAgentSubscribe,
  handleAgentUnsubscribe,
} from "./handlers/agent";
import { handleChatAbort, handleChatSend, handleChatSteer } from "./handlers/chat";
import {
  handleSessionDelete,
  handleSessionInstanceChannels,
  handleSessionLoadHistory,
  handleSessionList,
  handleSessionSubscribe,
  handleSessionUnsubscribe, handleSessionEntryImage } from "./handlers/session";
import { handleTraceQuery } from "./handlers/trace";
import {
  handleKgBootstrapCreate,
  handleKgBootstrapImpact,
  handleKgBootstrapProduce,
  handleKgChangeReport,
  handleKgGraphPurge,
  handleKgHealth,
  handleKgAutoAudit,
  handleKgCandidatesList,
  handleKgIndexDelete,
  handleKgIndexStatus,
  handleKgList,
  handleKgNodeConfirm,
  handleKgNodeDiscard,
  handleKgNodeDetail,
  handleKgProjects,
  handleKgReviewCreate,
  handleKgTriageCreate,
  handleCodeReviewCreate,
  handleKgNodeSupersede,
  handleKgNodeUpdate,
} from "./handlers/kg";
import { handleAgentBasePromptGet, handleAgentConfigList, handleAgentConfigSetEnabled, handleAgentSkillContentGet, handleAgentSkillCreate, handleAgentSkillRemove } from "./handlers/resource";
import { handleWebStart, handleWebStatus, handleWebStop } from "./handlers/web";
import { handleSttStreamChunk, handleSttStreamFinish, handleSttStreamStart, handleSttStreamStop, handleSttTranscribe } from "./handlers/stt";
import {
  handleVoiceSubscribe,
  handleVoiceSynthesize,
  handleVoiceSynthesizeStream,
  handleVoiceSynthesizeStop,
  handleVoiceUnsubscribe,
} from "./handlers/voice";
import {
  handleAgentStewardProfileGet,
  handleStewardAsk,
  handleStewardCancel,
  handleStewardConfirm,
  handleStewardGetConfig,
  handleStewardHistory,
  handleStewardInterrupt,
  handleStewardJudgeStopIntent,
  handleStewardActivityList,
  handleStewardActivityClear,
  handleStewardMemoryAppend,
  handleStewardMemoryDelete,
  handleStewardMemoryList,
  handleStewardMemoryPin,
  handleStewardMemoryRestore,
  handleStewardMemoryUpdate,
  handleStewardSetConfig,
  handleStewardSetModel,
  handleStewardSubscribe,
  handleStewardUnsubscribe,
} from "./handlers/steward";
import {
  handleSurfaceRegister,
  handleSurfaceUnregister,
  handleSurfaceEvent,
  handleSurfaceActionResult,
} from "./handlers/surface";
import {
  handleEmbeddingDelete,
  handleEmbeddingList,
  handleEmbeddingSet,
  handleEmbeddingSetDefault,
  handleEmbeddingVerify,
} from "./handlers/embedding";
import {
  handleProviderDelete,
  handleProviderList,
  handleProviderSet,
} from "./handlers/provider";
import {
  handleMcpServersAdd,
  handleMcpServersList,
  handleMcpServersRemove,
  handleMcpServersTest,
  handleMcpServersUpdate,
  handleMcpToolsList,
} from "./handlers/mcp";
import {
  handleModelCatalog,
  handleModelCatalogRefresh,
  handleModelGet,
  handleModelGetDefault,
  handleModelSet,
  handleModelSetDefault,
  handleModelSetThinkingDefault,
} from "./handlers/model";
import { handleConfigGetImageGen, handleConfigSetImageGen, handleConfigVerifyImageGen, handleConfigGetImage, handleConfigSetImage, handleConfigGetCompaction, handleConfigSetCompaction, handleConfigGetScheduling, handleConfigSetScheduling, handleConfigGetPort, handleConfigSetPort, handleConfigGetSandbox, handleConfigSetSandbox, handleConfigGetProxy, handleConfigSetProxy, handleConfigGetKg, handleConfigSetKg, handleConfigGetSummary, handleConfigSetSummary, handleConfigGetVoiceModels, handleConfigSetVoiceModels } from "./handlers/config";
import { handleThinkingSet } from "./handlers/thinking";
import { handleAskAnswer } from "./handlers/ask";
import { handleWorkspaceGet, handleWorkspaceOpen } from "./handlers/workspace";
import { handleDiffGet } from "./handlers/diff";
import {
  handleTaskArtifacts,
  handleTaskCancel,
  handleTaskDelete,
  handleTaskDetail,
  handleTaskList,
  handleTaskPause,
  handleTaskResume,
  handleTaskRetry,
  handleTaskSubscribe,
  handleTaskUnsubscribe,
} from "./handlers/task";
import {
  handleAuthCancel,
  handleAuthDeleteKey,
  handleAuthList,
  handleAuthLogin,
  handleAuthLogout,
  handleAuthRespond,
  handleAuthSetKey,
  handleAuthVerify,
} from "./handlers/auth";

/** 浏览器侧 token 获取端点路径（vite dev 与 static-serve 生产共用同一机制）。 */
export const DEV_TOKEN_PATH = "/helix-dev-token";

/** JSON 形状守卫后的原始命令帧（onMessage 保证为对象；字段仍 unknown 逐案校验——非协议 CommandEnvelope，校验前的宽松形状）。 */
type RawCommandFrame = { v: FrameVersion | number | string; type: unknown; payload: unknown; sessionId?: unknown };

/** 信任源族：①loopback 开发 Origin（vite dev 等）：localhost / 127.0.0.1 /
 *  [::1] 任意端口；②打包形态应用自有资产协议源：tauri://localhost
 *  （macOS/Linux）与 http(s)://tauri.localhost（Windows）——该协议/主机仅
 *  本应用的 webview 可用（OS 注册专属），信任级不低于 loopback http
 *  （任一本地进程都可 serve loopback http，而 tauri 源只有本应用能开）。
 *  打包前端由此取 token（W6m 实证：缺此两款 → 打包形态永远卡在
 *  「正在连接 daemon…」——token 403，握手无法发起）。 */
const LOOPBACK_ORIGIN_RE =
  /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1])(?::\d+)?|https?:\/\/tauri\.localhost|tauri:\/\/localhost)$/i;

export class WsServerAdapter {
  private readonly deps: WsServerAdapterDeps;
  /** 十一族命令 context 构造器（依赖面组装在 command-contexts.ts；连接绑定回调经闭包注回）。 */
  private readonly contexts: ReturnType<typeof createCommandContexts>;
  private readonly server: Bun.Server<ConnState>;
  /** 握手超时窗口 ms（修复批③：缺省 10s；测试注入口）。 */
  private readonly handshakeTimeoutMs: number;
  /** 握手超时定时器表（修复批③：连接建立起计时，hello 完成/连接关闭清理）。 */
  private readonly handshakeTimers = new Map<ServerWebSocket<ConnState>, ReturnType<typeof setTimeout>>();
  /**
   * 握手进行中的命令帧排队表（F2 握手竞态修复）：hello 通过校验后
   * handleHandshake 有 await 窗口（probeCurrentDraft/getSessionView），窗口内
   * 到达的命令帧不能直接路由——EventStream.attach 尚未执行，subscribeSession
   * 会 connections.get(sender)===undefined 静默落空（订阅永久丢失），且
   * *.result 回执会先于 connection.welcome 到达。排队至握手完成后按序回放。
   */
  private readonly handshakeQueues = new Map<ServerWebSocket<ConnState>, RawCommandFrame[]>();
  /** 水位线预警已记录连接表（快照体量批日志增强：每连接一次性）。 */
  private readonly watermarkLogged = new WeakSet<ServerWebSocket<ConnState>>();

  constructor(deps: WsServerAdapterDeps) {
    this.deps = deps;
    this.handshakeTimeoutMs = deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.contexts = createCommandContexts(deps, {
      // 连接面回调留守本类（握手/事件流共用），闭包注回 context 构造器
      commandError: (ws, type, code, message) => this.commandError(ws, type, code, message),
      rawSender: (ws) => this.rawSender(ws),
      sendNow: (sender, frame) => this.sendNow(sender, frame),
      sessionStamp: (view) => this.sessionStamp(view),
      snapshotFrame: (view, model, agentState) => this.snapshotFrame(view, model, agentState),
    });
    this.server = Bun.serve<ConnState>({
      hostname: "127.0.0.1", // 仅回环监听（结构保证非 loopback 不可达）
      port: deps.port,
      fetch: (req, srv) => this.onFetch(req, srv),
      websocket: {
        open: (ws) => this.onOpen(ws),
        message: (ws, data) => this.onMessage(ws, data),
        close: (ws) => this.onClose(ws),
      },
    });
  }

  /** 实际监听地址（测试断言源）。 */
  get hostname(): string {
    return this.server.hostname ?? "127.0.0.1";
  }

  /** 实际监听端口（port=0 随机分配后的发现面，test-design §5.4）。 */
  get port(): number {
    return this.server.port ?? 0;
  }

  /** WS 端点 URL（启动日志/文档用）。 */
  get url(): string {
    return `ws://${this.server.hostname}:${this.server.port}`;
  }

  /** 停止服务（daemon 优雅关闭：立即关闭活动连接）。 */
  stop(): void {
    this.server.stop(true);
  }

  // ── HTTP 面 ─────────────────────────────────────────────────

  private async onFetch(req: Request, srv: Bun.Server<ConnState>): Promise<Response | undefined> {
    // ① WS 升级（非升级请求返回 false，继续 HTTP 路径）
    if (srv.upgrade(req, { data: { authed: false, welcomed: false, sender: null } satisfies ConnState })) {
      return undefined;
    }

    const url = new URL(req.url);

    // ② 浏览器侧 token 获取端点（仅回环监听 + loopback Origin 反射，PROTOCOL.md §9）
    if (req.method === "GET" && url.pathname === DEV_TOKEN_PATH) {
      return this.devTokenResponse(req);
    }

    // ③ 本地模型资产（固定白名单路径：GET 流式拉取 / HEAD 就绪探测 / PUT
    //    导入上行——文件名 protocol 单源，任意其他 /models/* 一律 404，
    //    不开放任意读写盘）
    if (url.pathname === VOICEPRINT_MODEL_HTTP_PATH && (req.method === "GET" || req.method === "PUT" || req.method === "HEAD")) {
      return this.modelAssetResponse(req);
    }

    // ④ 前端静态产物（driven StaticServe，未配置/未命中由 handler 表达）
    if (this.deps.staticHandler) {
      const resp = await this.deps.staticHandler(req);
      if (resp) return resp;
    }

    return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  /** 本地模型资产路由（读写根 = deps.modelsDir；Origin 校验同 dev-token 面）。 */
  private async modelAssetResponse(req: Request): Promise<Response> {
    const headers = this.loopbackCorsHeaders(req);
    if (headers === null) {
      return new Response("Forbidden\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const filePath = `${this.deps.modelsDir?.() ?? ""}/${VOICEPRINT_MODEL_FILENAME}`;
    if (req.method === "HEAD") {
      // 就绪探测：命中 200 + content-length + 零 body（设置页自动检测面——
      // 磁盘有模型即明示已就绪，不再摆下载/导入姿态）。
      const file = Bun.file(filePath);
      if (this.deps.modelsDir === undefined || !(await file.exists())) {
        return new Response(null, { status: 404, headers: { ...headers, "content-type": "application/octet-stream" } });
      }
      return new Response(null, { status: 200, headers: { ...headers, "content-length": String(file.size), "content-type": "application/octet-stream" } });
    }
    if (req.method === "GET") {
      const file = Bun.file(filePath);
      if (this.deps.modelsDir === undefined || !(await file.exists())) {
        return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      return new Response(file, { headers: { ...headers, "content-type": "application/octet-stream" } });
    }
    // PUT：导入上行（体积护栏 1B~MAX；幂等覆写——同名重导即替换）
    const dir = this.deps.modelsDir?.();
    if (dir === undefined) {
      return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const body = await req.arrayBuffer();
    if (body.byteLength <= 0 || body.byteLength > VOICEPRINT_MODEL_MAX_BYTES) {
      return new Response("Payload Too Large\n", { status: 413, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/${VOICEPRINT_MODEL_FILENAME}`, Buffer.from(body));
    return new Response("OK\n", { status: 200, headers });
  }

  /** loopback Origin 反射头（dev-token 同款：非 loopback Origin 拒绝返回 null）。 */
  private loopbackCorsHeaders(req: Request): Record<string, string> | null {
    const headers: Record<string, string> = {};
    const origin = req.headers.get("origin");
    if (origin !== null) {
      if (!LOOPBACK_ORIGIN_RE.test(origin)) return null;
      headers["access-control-allow-origin"] = origin;
    }
    return headers;
  }

  private devTokenResponse(req: Request): Response {
    const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
    const origin = req.headers.get("origin");
    if (origin !== null) {
      // 浏览器 fetch 受 CORS 约束：仅反射 loopback 开发 Origin（vite dev 等），
      // 外部站点 Origin 拒绝（防任意网页窃取 token 接管本机 agent）。
      if (!LOOPBACK_ORIGIN_RE.test(origin)) {
        return new Response("Forbidden\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      headers["access-control-allow-origin"] = origin;
    }
    return new Response(this.deps.token, { headers });
  }

  // ── WS 面 ───────────────────────────────────────────────────

  private onOpen(ws: ServerWebSocket<ConnState>): void {
    ws.data.authed = false;
    ws.data.welcomed = false;
    ws.data.sender = null;
    this.logConn(ws, "ws open");
    // 修复批③：握手超时自清——连接建立起计时，超时窗口内未完成握手（合法
    // hello 到达且 welcome/快照发出）→ auth.timeout 拒绝帧 + close。事故面：
    // TCP ESTABLISHED 但 daemon 零帧不应答的死锁连接永不清理（对新连接
    // 正常）——定时器在握手完成（onMessage finally）/连接关闭（onClose）
    // 双清理点满除，无泄漏。超时定时器禁用（handshakeTimeoutMs ≤ 0）时跳过
    //（测试/特殊形态兼容）。
    if (this.handshakeTimeoutMs > 0) {
      const timer = setTimeout(() => {
        this.handshakeTimers.delete(ws);
        this.logConn(ws, "handshake timeout");
        this.sendNow(this.rawSender(ws), {
          v: PROTOCOL_VERSION,
          sessionId: SYSTEM_SESSION_ID,
          channel: "notification",
          type: "connection.error",
          payload: {
            code: "auth.timeout",
            message: `握手超时（${this.handshakeTimeoutMs}ms 内未收到合法 hello）——连接已关闭，请重连`,
          },
        });
        ws.data.daemonClose = "handshake-timeout"; // 日志增强：daemon 发起 close 标记
        ws.close(); // 先发帧再 close（E-54 拒绝路径同处置）
      }, this.handshakeTimeoutMs);
      this.handshakeTimers.set(ws, timer);
    }
  }

  private onClose(ws: ServerWebSocket<ConnState>): void {
    const timer = this.handshakeTimers.get(ws);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.handshakeTimers.delete(ws); // 定时器清理点①：连接关闭（含拒绝后 close/客户端主动断）
    }
    this.handshakeQueues.delete(ws); // 窗口内断连：丢弃排队帧（回放面另有 readyState 守卫）
    // 快照体量批日志增强：区分 close 发起方——daemon 主动 close 点（背压/
    // 握手拒绝/握手超时/坏帧）在 close 前置位 daemonClose；未标记 = 客户端
    // 发起（修复前「ws close remote=...」不区分发起方，重连循环排障无从判向）
    this.logConn(ws, `ws close (${ws.data.daemonClose !== undefined ? `daemon: ${ws.data.daemonClose}` : "client"})`);
    if (ws.data.sender) {
      this.deps.events.detach(ws.data.sender);
      // 流式转写批（V3b-1）：连接级单流随断连清理（abort 上游——voice.subscribe
      // 断连清位同构；money 纪律：不留孤儿上游 WS）
      this.deps.stt?.stream?.service.closeSender(ws.data.sender);
      // 流式 TTS 批（V3b-2）：连接级在途句 abort 清位（money 纪律零孤儿任务）
      this.deps.voice?.ttsStream?.closeSender(ws.data.sender);
      // surface 批（M0）：连接级表面注册清账（steward 订阅位断连清位同构）
      this.deps.surface?.registry.unregister(ws.data.sender);
    }
  }

  private onMessage(ws: ServerWebSocket<ConnState>, data: string | Buffer): void {
    let envelope: unknown;
    try {
      envelope = JSON.parse(String(data));
    } catch {
      ws.data.daemonClose = "bad-frame-nonjson"; // 日志增强：daemon 发起 close 标记
      ws.close(); // 非 JSON 帧 = 连接层垃圾数据（契约 §7：不发帧直接 close）
      return;
    }
    // JSON 形状守卫（F2）：null/原始值是合法 JSON 但不是命令信封——未认证路径
    // null.type 会在 async handleHandshake 内抛 TypeError 成 unhandled rejection
    // 且连接悬挂；与非 JSON 帧同口径 ws.close()。
    if (typeof envelope !== "object" || envelope === null) {
      ws.data.daemonClose = "bad-frame-shape"; // 日志增强：daemon 发起 close 标记
      ws.close();
      return;
    }
    const frame = envelope as RawCommandFrame;
    const pending = this.handshakeQueues.get(ws);
    if (pending !== undefined) {
      // 握手进行中（await probeCurrentDraft/getSessionView 窗口）：命令帧排队，
      // 握手完成后按序回放。判别位 = 排队表存在性而非 authed——authed/sender
      // 在 await 之前同步置位，窗口内直路由会致 subscribeSession 落空
      //（attach 尚未执行）且 *.result 回执先于 connection.welcome。
      pending.push(frame);
      return;
    }
    if (!ws.data.authed) {
      this.handshakeQueues.set(ws, []);
      void this.handleHandshake(ws, frame).finally(() => {
        // 定时器清理点②：握手完成（含拒绝路径——连接已 close，onClose 亦会清）
        const timer = this.handshakeTimers.get(ws);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.handshakeTimers.delete(ws);
        }
        const queued = this.handshakeQueues.get(ws) ?? [];
        this.handshakeQueues.delete(ws);
        // 握手拒绝（连接已 close）、链路异常兜底 close 或窗口内断连：丢弃排队帧
        // 不回放。回放门 = welcomed（welcome 已发）而非 authed（评审 B9：链路
        // 中段抛错时 authed 已置位但 welcome 未发——authed 作门会令 *.result
        // 回执早于 welcome，破 E-54③；readyState 守卫仍作为断连面兜底）。
        if (!ws.data.welcomed || ws.readyState !== WebSocket.OPEN) return;
        for (const queuedFrame of queued) this.dispatchCommand(ws, queuedFrame);
      });
      return;
    }
    this.dispatchCommand(ws, frame);
  }

  // ── 握手（三分支） ──────────────────────────────────

  private async handleHandshake(
    ws: ServerWebSocket<ConnState>,
    envelope: RawCommandFrame,
  ): Promise<void> {
    const reject = (code: ConnectionErrorEvent["payload"]["code"], message: string): void => {
      this.logConn(ws, `hello rejected (${code})`);
      this.sendNow(this.rawSender(ws), {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "notification",
        type: "connection.error",
        payload: { code, message },
      });
      ws.data.daemonClose = `handshake-reject-${code}`; // 日志增强：daemon 发起 close 标记
      ws.close(); // error 帧先入发送队列，close 控制帧随后（契约 §2：先发帧再 close）
    };

    // 链路整体兜底（评审 B9）：authed 置位后的异步链（probeCurrentDraft/
    // getStatus/events.attach/freshness/getDefault）任一抛错 → 修复前为
    // unhandledRejection + 连接悬挂（welcome/snapshot 永不发、超时定时器已被
    // finally 清除成永久死锁）+ finally 排队帧照常回放（*.result 早于 welcome
    // 破 E-54③）。与 dispatchCommand H5 兜底同构：connection.error
    // {daemon.internal} 先发帧再 close；拒绝帧自身发送失败时兜底 close 不悬挂。
    try {
    // 首帧必须是 hello（非 hello = 未出示 token）；payload 非对象形状
    // （null/字符串——code-review H4）同拒：null 属性访问抛 TypeError →
    // unhandled rejection → 不发拒绝帧不 close 连接悬挂（E-54 先发帧再 close）
    const payload = (envelope.type === "hello" ? envelope.payload : undefined) as
      | { token?: unknown; protocolVersion?: unknown }
      | undefined
      | null;

    if (
      payload === undefined ||
      payload === null ||
      typeof payload !== "object" ||
      typeof payload.token !== "string" ||
      payload.token === ""
    ) {
      reject("auth.missing_token", "握手缺少 token（首帧应为携带 token 的 hello）");
      return;
    }
    if (payload.token !== this.deps.token) {
      reject("auth.invalid_token", "dev token 不符");
      return;
    }
    if (envelope.v !== PROTOCOL_VERSION || payload.protocolVersion !== PROTOCOL_VERSION) {
      reject("protocol.version_unsupported", `协议版本不支持：服务端 v${PROTOCOL_VERSION}`);
      return;
    }

    // 通过：注册事件流 + welcome（命中零条目内存草稿 → welcome.draft +
    // 不 attach 会话不推快照——attach() 无参注册连接，draft 链 subscribeSession
    // 仍可用；残骸清理由 probeCurrentDraft 侧完成，getStatus 取清理后现值）
    ws.data.authed = true;
    const sender = this.rawSender(ws);
    ws.data.sender = sender;
    this.logConn(ws, "hello accepted");
    const isDraft = (await this.deps.directory.probeCurrentDraft?.()) ?? false;
    const status = this.deps.system.getStatus();
    if (isDraft) {
      this.deps.events.attach(sender); // 注册连接但不订阅草稿会话（草稿态无可推增量）
    } else {
      // 定稿：默认订阅「当前订阅会话」= 注册表当前会话（冷则懒加载）
      this.deps.events.attach(sender, status.sessionId);
    }

    const agentState = status.agentState as AgentStateDto;
    const model = status.model ?? "";
    // stale-indicator 批（§17.15）：握手时现拍源码新鲜度（每连接一次——
    // welcome 每连接恰一帧；未注入/打包态 → undefined 不携带，additive）。
    // E-54 纪律不动：帧序与既有字段语义零改（只拼装 payload 尾部新字段）。
    const daemonFreshness = this.deps.freshness?.();
    // P1 T3：welcome 回带 mode = 当前会话定格值（非草稿分支；与快照同源
    // view——提前组装共享，零额外成本。快照组装失败降级不携带，welcome
    // 必达语义不变，读侧按 default 兜底；草稿态不携带（草稿模式纯前端态，
    // daemon 不知情——P1 取舍，前端回落 default）。
    let view: SessionStateView | undefined;
    if (!isDraft) {
      try {
        view = await this.deps.directory.getSessionView(status.sessionId);
      } catch (err) {
        console.warn(`[ws] 握手快照组装失败（会话 ${status.sessionId}）：${(err as Error).message}`);
      }
    }
    const welcome: ConnectionWelcomeEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID, // 会话无关系统事件（notification 通道，契约 A §3）
      channel: "notification",
      type: "connection.welcome",
      payload: {
        sessionId: status.sessionId,
        model,
        agentState,
        ...(isDraft ? { draft: true } : {}),
        ...(view?.session.mode !== undefined ? { mode: view.session.mode } : {}),
        // mainAgent 绑定批：当前会话主 agent 面（additive；与 mode 同构回带）
        ...(view?.session.mainAgent !== undefined ? { mainAgent: view.session.mainAgent } : {}),
        ...(daemonFreshness !== undefined ? { daemonFreshness } : {}),
      },
    };
    this.sendNow(sender, welcome);
    ws.data.welcomed = true; // 排队帧回放门置位（E-54③：回执不早于 welcome）
    if (isDraft) return; // 草稿握手不推快照（前端按草稿态显示；建会话链另推）
    if (view !== undefined) {
      // M4：快照盖章 = 视图同源组装（sessionStamp——model 缺省回退全局
      // 默认，禁 getStatus 全局投影（缺省回退空串与 sessionStamp 口径不一），
      // E-54 纪律唯一例外点收口；与 handlers/chat.ts/session.ts 同构）。
      // welcome 仍取 getStatus（连接级帧回带全局现值，非 per-session 盖章面）。
      const stamp = this.sessionStamp(view);
      this.sendNow(sender, await this.snapshotFrame(view, stamp.model, stamp.agentState));
    }
    } catch (err) {
      // 兜底拒绝路径（E-54 同处置）：先发帧再 close；发送面自身崩坏时
      // 兜底 close（不悬挂、不留死锁连接）。
      try {
        reject("daemon.internal", `握手链路异常：${(err as Error).message}`);
      } catch {
        ws.data.daemonClose = "handshake-error-fallback";
        try { ws.close(); } catch { /* 连接已断 */ }
      }
    }
  }

  /** session.snapshot 帧（v0.2 章印：sessionId = 会话归属 + channel=session；AD-1 尾窗口径）。 */
  private async snapshotFrame(view: SessionStateView, model: string, agentState: AgentStateDto): Promise<SessionSnapshotEvent> {
    return {
      v: PROTOCOL_VERSION,
      sessionId: view.session.sessionId,
      channel: "session",
      type: "session.snapshot",
      payload: {
        snapshot: await toSnapshotDto(view, model, agentState, { tailSize: this.deps.tailSize ?? TAIL_WINDOW_SIZE }),
      },
    };
  }

  /**
   * per-session 快照盖章（热修）：agentState/model 取视图归属会话自身
   * （注册表 buildView 随视图同源组装）；model 缺省（引擎未暴露）回退全局
   * 默认——与 getStatus() 回退口径一致（container.ts defaultModel.current()
   * ≡ ModelPort.getDefault() SQLite 读面）。禁止改用 system.getStatus()：
   * 那是全局最近活跃投影，多会话下与快照本体错配（串台根因）。
   */
  private sessionStamp(view: SessionStateView): { model: string; agentState: AgentStateDto } {
    return {
      model: view.model ?? this.deps.model.getDefault().model,
      agentState: (view.agentState ?? "idle") as AgentStateDto,
    };
  }

  // ── 命令路由（只转发不决策） ───────────────────────

  /**
   * 命令分发兑底网（哑帧修复批）：handler/依赖面同步抛异常时 Bun message
   * 回调内异常被吞 = 客户端零帧零断连（探针实测哑帧机制类）；包 try/catch
   * 回 connection.error(daemon.internal) 后返回，连接保持（H5 兑底语义上收
   * 到 adapter 层——对全部命令成立，非逐 handler 补丁）。
   */
  private dispatchCommand(ws: ServerWebSocket<ConnState>, frame: RawCommandFrame): void {
    try {
      this.routeCommand(ws, frame);
    } catch (err) {
      const type = typeof frame.type === "string" ? frame.type : "";
      this.commandError(ws, type, "daemon.internal", `命令处理意外异常：${(err as Error).message}`);
    }
  }

  private routeCommand(
    ws: ServerWebSocket<ConnState>,
    envelope: RawCommandFrame,
  ): void {
    const type = typeof envelope.type === "string" ? envelope.type : "";
    const payload = (envelope.payload ?? {}) as Record<string, unknown>;

    switch (type) {
      // ── chat 族（AD-1：case 体机械迁出 handlers/chat.ts，此处一行转发）──
      case "chat.send":
        return handleChatSend(this.contexts.chatContext(ws, type, payload, envelope));
      case "chat.steer":
        return handleChatSteer(this.contexts.chatContext(ws, type, payload, envelope));
      case "chat.abort":
        return handleChatAbort(this.contexts.chatContext(ws, type, payload, envelope));
      // ── session 族（契约 B §1；AD-1 迁出 handlers/session.ts）──
      case "session.subscribe":
        return handleSessionSubscribe(this.contexts.sessionContext(ws, type, payload, envelope));
      case "session.unsubscribe":
        return handleSessionUnsubscribe(this.contexts.sessionContext(ws, type, payload, envelope));
      case "session.list":
        return handleSessionList(this.contexts.sessionContext(ws, type, payload, envelope));
      case "session.loadHistory":
        return handleSessionLoadHistory(this.contexts.sessionContext(ws, type, payload, envelope));
      case "session.instanceChannels":
        return handleSessionInstanceChannels(this.contexts.sessionContext(ws, type, payload, envelope));
      case "session.entryImage":
        return handleSessionEntryImage(this.contexts.sessionContext(ws, type, payload, envelope));
      case "session.delete":
        return handleSessionDelete(this.contexts.sessionContext(ws, type, payload, envelope));
      // ── v0.1 编排命令（契约 §4；AD-1 迁出 handlers/agent.ts）──
      case "agent.kill":
        return handleAgentKill(this.contexts.agentContext(ws, type, payload));
      case "agent.subscribe":
        return handleAgentSubscribe(this.contexts.agentContext(ws, type, payload));
      case "agent.unsubscribe":
        return handleAgentUnsubscribe(this.contexts.agentContext(ws, type, payload));
      // ── v0.4 trace 族（契约 v0.4 §1；AD-1 迁出 handlers/trace.ts）──
      case "trace.query":
        return handleTraceQuery(this.contexts.traceContext(ws, type, payload));
      // ── kg 族（P-1 六命令族，契约 kg-viewer-api，§9；handlers/kg.ts）──
      case "kg.projects":
        return handleKgProjects(this.contexts.kgContext(ws, type, payload));
      case "kg.list":
        return handleKgList(this.contexts.kgContext(ws, type, payload));
      case "kg.node.detail":
        return handleKgNodeDetail(this.contexts.kgContext(ws, type, payload));
      case "kg.change.report":
        return handleKgChangeReport(this.contexts.kgContext(ws, type, payload));
      case "kg.node.confirm":
        return handleKgNodeConfirm(this.contexts.kgContext(ws, type, payload));
      case "kg.node.discard":
        return handleKgNodeDiscard(this.contexts.kgContext(ws, type, payload));
      case "kg.index.status":
        return handleKgIndexStatus(this.contexts.kgContext(ws, type, payload));
      // ── kg-bootstrap 批（T3.2，契约 kg-bootstrap-api；handlers/kg.ts）──
      case "kg.bootstrap.create":
        return handleKgBootstrapCreate(this.contexts.kgContext(ws, type, payload));
      case "kg.bootstrap.produce":
        return handleKgBootstrapProduce(this.contexts.kgContext(ws, type, payload));
      case "kg.node.update":
        return handleKgNodeUpdate(this.contexts.kgContext(ws, type, payload));
      case "kg.node.supersede":
        return handleKgNodeSupersede(this.contexts.kgContext(ws, type, payload));
      case "kg.bootstrap.impact":
        return handleKgBootstrapImpact(this.contexts.kgContext(ws, type, payload));
      // ── kg 维护批（C1，契约 PROTOCOL-CHANGELOG.md §22；handlers/kg.ts）──
      case "kg.graph.purge":
        return handleKgGraphPurge(this.contexts.kgContext(ws, type, payload));
      case "kg.index.delete":
        return handleKgIndexDelete(this.contexts.kgContext(ws, type, payload));
      // ── kg.health 批（W2-E 轨一体检看板；handlers/kg.ts）──
      case "kg.health":
        return handleKgHealth(this.contexts.kgContext(ws, type, payload));
      // ── kg.candidates.list 批（台账读面三件套之三；handlers/kg.ts）──
      case "kg.candidates.list":
        return handleKgCandidatesList(this.contexts.kgContext(ws, type, payload));
      // ── kg.auto.audit 批（P2 自动裁决审计面；handlers/kg.ts）──
      case "kg.auto.audit":
        return handleKgAutoAudit(this.contexts.kgContext(ws, type, payload));
      // ── kg 评审批（W2-F 轨二体检任务发起；handlers/kg.ts）──
      case "kg.review.create":
        return handleKgReviewCreate(this.contexts.kgContext(ws, type, payload));
      // ── kg-triage 批（P1 待办面裁决任务发起；handlers/kg.ts）──
      case "kg.triage.create":
        return handleKgTriageCreate(this.contexts.kgContext(ws, type, payload));
      // ── code-review 批（code-review v1.5 体检区代码评审入口；handlers/kg.ts）──
      case "code.review.create":
        return handleCodeReviewCreate(this.contexts.kgContext(ws, type, payload));
      // ── workspace 族（W1 绑定闭环；handlers/workspace.ts）──
      case "workspace.get":
        return this.deps.workspace === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleWorkspaceGet(this.contexts.workspaceContext(ws, type));
      case "workspace.open":
        return this.deps.workspace === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleWorkspaceOpen(this.contexts.workspaceContext(ws, type, payload));
      // ── task 族（P-2 任务页九命令族，契约 task-api，§8.1；handlers/task.ts）──
      case "task.list":
        return handleTaskList(this.contexts.taskContext(ws, type, payload));
      case "task.detail":
        return handleTaskDetail(this.contexts.taskContext(ws, type, payload));
      case "task.artifacts":
        return handleTaskArtifacts(this.contexts.taskContext(ws, type, payload));
      case "task.subscribe":
        return handleTaskSubscribe(this.contexts.taskContext(ws, type, payload));
      case "task.unsubscribe":
        return handleTaskUnsubscribe(this.contexts.taskContext(ws, type, payload));
      case "task.pause":
        return handleTaskPause(this.contexts.taskContext(ws, type, payload));
      case "task.resume":
        return handleTaskResume(this.contexts.taskContext(ws, type, payload));
      case "task.cancel":
        return handleTaskCancel(this.contexts.taskContext(ws, type, payload));
      case "task.retry":
        return handleTaskRetry(this.contexts.taskContext(ws, type, payload));
      case "task.delete":
        return handleTaskDelete(this.contexts.taskContext(ws, type, payload));
      // ── diff 族（T3+T4 轮次 diff 协议与 UI 闭环；handlers/diff.ts）──
      case "diff.get":
        return handleDiffGet(this.contexts.diffContext(ws, type, payload, envelope));
      // ── v0.6 agent.config 族（智能体配置页；全局命令先例 = model.catalog）──
      case "agent.config.list":
        return handleAgentConfigList(this.contexts.resourceContext(ws, type, payload));
      case "agent.config.set_enabled":
        return handleAgentConfigSetEnabled(this.contexts.resourceContext(ws, type, payload));
      // ── base prompt 批（agent 页 base 段系统提示词懒查询读面；agent.config 同族）──
      case "agent.base_prompt.get":
        return handleAgentBasePromptGet(this.contexts.resourceContext(ws, type, payload));
      // ── skill-content 批（agent 页 skill 正文懒查询读面；base prompt 同族同判据）──
      case "agent.skill_content.get":
        return handleAgentSkillContentGet(this.contexts.resourceContext(ws, type, payload));
      // ── skills 添加批（settings skills 分区创建写面；两渠道统一全文入参）──
      case "agent.skill.create":
        return handleAgentSkillCreate(this.contexts.resourceContext(ws, type, payload));
      // ── skills 删除批（settings skills 分区删除写面；按名删 + 差异行清理）──
      case "agent.skill.remove":
        return handleAgentSkillRemove(this.contexts.resourceContext(ws, type, payload));
      // ── 管家公民权批（agent 页管家只读档案；回挂 steward handler 族——
      //    服务面在 StewardService，回执帧挂 agent 通道）──
      case "agent.steward_profile.get":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleAgentStewardProfileGet(this.contexts.stewardContext(ws, type, payload));
      // ── v0.7 web 族（联网状态图标；全局命令先例 = agent.config 族）──
      // v0.9 +web.start（CDP 显式启动通路）
      case "web.status":
        return handleWebStatus(this.contexts.webContext(ws, type));
      case "web.stop":
        return handleWebStop(this.contexts.webContext(ws, type));
      case "web.start":
        return handleWebStart(this.contexts.webContext(ws, type));
      // ── stt 批（语音输入 V1；会话作用域可选命令——信封 sessionId 缺省 = 裸转写）──
      case "stt.transcribe":
        return this.deps.stt === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleSttTranscribe(this.contexts.sttContext(ws, type, payload, envelope));
      // ── stt.stream 批（V3b-1 流式转写；stream 面未装配 → unimplemented，stt 先例）──
      case "stt.stream.start":
      case "stt.stream.chunk":
      case "stt.stream.finish":
      case "stt.stream.stop": {
        if (this.deps.stt === undefined || this.deps.stt.stream === undefined) {
          return this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`);
        }
        const streamCtx = this.contexts.sttContext(ws, type, payload, envelope);
        if (type === "stt.stream.start") return handleSttStreamStart(streamCtx);
        if (type === "stt.stream.chunk") return handleSttStreamChunk(streamCtx);
        if (type === "stt.stream.finish") return handleSttStreamFinish(streamCtx);
        return handleSttStreamStop(streamCtx);
      }
      // ── voice 批（语音播报 V2 TTS；全局命令先例 = stt 批）──
      case "voice.synthesize":
        return this.deps.voice === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleVoiceSynthesize(this.contexts.voiceContext(ws, type, payload));
      case "voice.subscribe":
        return this.deps.voice === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleVoiceSubscribe(this.contexts.voiceContext(ws, type, payload));
      case "voice.unsubscribe":
        return this.deps.voice === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleVoiceUnsubscribe(this.contexts.voiceContext(ws, type, payload));
      // ── 流式 TTS 批（V3b-2；stream 面未装配 → unimplemented，voice 先例）──
      case "voice.synthesize.stream":
        return this.deps.voice === undefined || this.deps.voice.ttsStream === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleVoiceSynthesizeStream(this.contexts.voiceContext(ws, type, payload));
      case "voice.synthesize.stop":
        return this.deps.voice === undefined || this.deps.voice.ttsStream === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleVoiceSynthesizeStop(this.contexts.voiceContext(ws, type, payload));
      // ── steward 批（V2.5 文本管家；全局命令先例 = voice 批）──
      case "steward.ask":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardAsk(this.contexts.stewardContext(ws, type, payload));
      case "steward.confirm":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardConfirm(this.contexts.stewardContext(ws, type, payload));
      // ── B1 两段式确认批：确认卡作废（pending 簿记同步；无回执帧）──
      case "steward.cancel":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardCancel(this.contexts.stewardContext(ws, type, payload));
      case "steward.subscribe":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardSubscribe(this.contexts.stewardContext(ws, type, payload));
      case "steward.unsubscribe":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardUnsubscribe(this.contexts.stewardContext(ws, type, payload));
      case "steward.get_config":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardGetConfig(this.contexts.stewardContext(ws, type, payload));
      case "steward.set_config":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardSetConfig(this.contexts.stewardContext(ws, type, payload));
      // 运行期化批临时层：临时换模（引擎内存直改不落 KV，引擎重建回落默认层）
      case "steward.set_model":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardSetModel(this.contexts.stewardContext(ws, type, payload));
      case "steward.history":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardHistory(this.contexts.stewardContext(ws, type, payload));
      // ── B2 barge-in 批：在途轮打断（abortInFlight 幂等；无回执帧）──
      case "steward.interrupt":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardInterrupt(this.contexts.stewardContext(ws, type, payload));
      // ── Jev 停止判定单轨：停止意图判定（停止词表退役后单源；回执 judge_stop_intent.result）──
      case "steward.judge_stop_intent":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardJudgeStopIntent(this.contexts.stewardContext(ws, type, payload));
      // ── M3-d1 感知兑现批：活动账两命令（时间线页数据源；activity 回口
      //    缺席 = 零活动降级——读面空清单/清理 no-op，不走 unimplemented）──
      case "steward.activity.list":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardActivityList(this.contexts.stewardContext(ws, type, payload));
      case "steward.activity.clear":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardActivityClear(this.contexts.stewardContext(ws, type, payload));
      // ── 管家记忆 B2：长期记忆条目管理四命令（memory 服务缺席时零记忆
      //    降级形态——读面空清单/写面 error 判别，不走 unimplemented）──
      case "steward.memory_list":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardMemoryList(this.contexts.stewardContext(ws, type, payload));
      case "steward.memory_append":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardMemoryAppend(this.contexts.stewardContext(ws, type, payload));
      case "steward.memory_update":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardMemoryUpdate(this.contexts.stewardContext(ws, type, payload));
      case "steward.memory_delete":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardMemoryDelete(this.contexts.stewardContext(ws, type, payload));
      // ── 遗忘机制批：置顶/淡忘恢复（同四命令降级形态）──
      case "steward.memory_pin":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardMemoryPin(this.contexts.stewardContext(ws, type, payload));
      case "steward.memory_restore":
        return this.deps.steward === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleStewardMemoryRestore(this.contexts.stewardContext(ws, type, payload));
      // ── surface 批（M0 表面协议地基）：表面注册/注销/事件上行/动作回执
      //    （全局命令先例 = steward 批——表面是连接级概念无会话维）──
      case "surface.register":
        return this.deps.surface === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleSurfaceRegister(this.contexts.surfaceContext(ws, type, payload));
      case "surface.unregister":
        return this.deps.surface === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleSurfaceUnregister(this.contexts.surfaceContext(ws, type, payload));
      case "surface.event":
        return this.deps.surface === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleSurfaceEvent(this.contexts.surfaceContext(ws, type, payload));
      case "surface.action.result":
        return this.deps.surface === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleSurfaceActionResult(this.contexts.surfaceContext(ws, type, payload));
      // ── embedding 配置域（管家记忆 B2）：端点 CRUD + 连通测试；
      //    全局命令先例 = auth 族（配置域无会话维）──
      case "embedding.list":
        return this.deps.embedding === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleEmbeddingList(this.contexts.embeddingContext(ws, type, payload));
      case "embedding.set":
        return this.deps.embedding === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleEmbeddingSet(this.contexts.embeddingContext(ws, type, payload));
      case "embedding.delete":
        return this.deps.embedding === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleEmbeddingDelete(this.contexts.embeddingContext(ws, type, payload));
      case "embedding.set_default":
        return this.deps.embedding === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleEmbeddingSetDefault(this.contexts.embeddingContext(ws, type, payload));
      case "embedding.verify":
        return this.deps.embedding === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleEmbeddingVerify(this.contexts.embeddingContext(ws, type, payload));
      // ── 三方平台批（自定义 OpenAI 兼容 provider CRUD）；全局命令先例 =
      //    embedding 族（配置域无会话维）；key/verify 走既有 auth 族 ──
      case "provider.list":
        return this.deps.provider === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleProviderList(this.contexts.providerContext(ws, type, payload));
      case "provider.set":
        return this.deps.provider === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleProviderSet(this.contexts.providerContext(ws, type, payload));
      case "provider.delete":
        return this.deps.provider === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleProviderDelete(this.contexts.providerContext(ws, type, payload));
      // ── mcp 批（MCP server 标准接入六命令；全局命令先例 = web 族）──
      case "mcp.servers.list":
        return this.deps.mcp === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleMcpServersList(this.contexts.mcpContext(ws, type, payload));
      case "mcp.servers.add":
        return this.deps.mcp === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleMcpServersAdd(this.contexts.mcpContext(ws, type, payload));
      case "mcp.servers.update":
        return this.deps.mcp === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleMcpServersUpdate(this.contexts.mcpContext(ws, type, payload));
      case "mcp.servers.remove":
        return this.deps.mcp === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleMcpServersRemove(this.contexts.mcpContext(ws, type, payload));
      case "mcp.servers.test":
        return this.deps.mcp === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleMcpServersTest(this.contexts.mcpContext(ws, type, payload));
      case "mcp.tools.list":
        return this.deps.mcp === undefined
          ? this.commandError(ws, type, "command.unimplemented", `命令未装配：${type}`)
          : handleMcpToolsList(this.contexts.mcpContext(ws, type, payload));
      // ── v0.2 model 族（AD-2，契约 C §1；真行为回口。微批：结果帧点对点回执）──
      // case 体机械迁出 handlers/model.ts（语义逐字节等价），此处一行转发（AD-3）
      case "model.set":
        return handleModelSet(this.contexts.commandContext(ws, type, payload, envelope));
      case "model.get":
        return handleModelGet(this.contexts.commandContext(ws, type, payload, envelope));
      case "model.catalog":
        return handleModelCatalog(this.contexts.commandContext(ws, type, payload, envelope));
      case "model.catalog_refresh":
        return handleModelCatalogRefresh(this.contexts.commandContext(ws, type, payload, envelope));
      case "model.set_thinking_default":
        return handleModelSetThinkingDefault(this.contexts.commandContext(ws, type, payload, envelope));
      case "model.set_default":
        return handleModelSetDefault(this.contexts.commandContext(ws, type, payload, envelope));
      case "model.get_default":
        return handleModelGetDefault(this.contexts.commandContext(ws, type, payload, envelope));
      // ── config 族（压缩参数/调度预算/WS 端口配置；全局命令）──
      case "config.get_image":
        return handleConfigGetImage(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_image":
        return handleConfigSetImage(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.get_imagegen":
        return handleConfigGetImageGen(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_imagegen":
        return handleConfigSetImageGen(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.verify_imagegen":
        return handleConfigVerifyImageGen(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.get_compaction":
        return handleConfigGetCompaction(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_compaction":
        return handleConfigSetCompaction(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.get_scheduling":
        return handleConfigGetScheduling(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_scheduling":
        return handleConfigSetScheduling(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.get_port":
        return handleConfigGetPort(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_port":
        return handleConfigSetPort(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.get_sandbox":
        return handleConfigGetSandbox(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_sandbox":
        return handleConfigSetSandbox(this.contexts.commandContext(ws, type, payload, envelope));
      // ── 网络代理批（config.proxy 族——进程级出站 HTTP 代理，运行期即热）──
      case "config.get_proxy":
        return handleConfigGetProxy(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_proxy":
        return handleConfigSetProxy(this.contexts.commandContext(ws, type, payload, envelope));
      // ── 知识库配置组（批2 WP-C：config.kg 族——查重阈值）──
      case "config.get_kg":
        return handleConfigGetKg(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_kg":
        return handleConfigSetKg(this.contexts.commandContext(ws, type, payload, envelope));
      // ── 动态主题批（config.topic 族）──
      case "config.get_summary":
        return handleConfigGetSummary(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_summary":
        return handleConfigSetSummary(this.contexts.commandContext(ws, type, payload, envelope));
      // ── ASR/TTS 模型配置批（config.voice_models 族，模型配置接入 P0）──
      case "config.get_voice_models":
        return handleConfigGetVoiceModels(this.contexts.commandContext(ws, type, payload, envelope));
      case "config.set_voice_models":
        return handleConfigSetVoiceModels(this.contexts.commandContext(ws, type, payload, envelope));
      // ── v0.11 thinking 族（thinking 批①，契约 §17.11；handlers/thinking.ts，model.set 同构）──
      case "thinking.set":
        return handleThinkingSet(this.contexts.commandContext(ws, type, payload, envelope));
      // ── ask 族（提权申请裁决；permission_request 批，handlers/ask.ts）──
      case "ask.answer":
        return handleAskAnswer(this.contexts.commandContext(ws, type, payload, envelope));
      // ── v0.2 auth 管理族（AD-2，契约 C §1.3；真行为回口 + 结果帧）──
      // case 体机械迁出 handlers/auth.ts（语义逐字节等价），此处一行转发（AD-3）
      case "auth.list":
        return handleAuthList(this.contexts.commandContext(ws, type, payload, envelope));
      case "auth.set_key":
        return handleAuthSetKey(this.contexts.commandContext(ws, type, payload, envelope));
      case "auth.delete_key":
        return handleAuthDeleteKey(this.contexts.commandContext(ws, type, payload, envelope));
      case "auth.verify":
        return handleAuthVerify(this.contexts.commandContext(ws, type, payload, envelope));
      // ── §17.39 订阅登录族（pi-ai 订阅登录批：登录流编排回口）──
      case "auth.login":
        return handleAuthLogin(this.contexts.commandContext(ws, type, payload, envelope));
      case "auth.respond":
        return handleAuthRespond(this.contexts.commandContext(ws, type, payload, envelope));
      case "auth.cancel":
        return handleAuthCancel(this.contexts.commandContext(ws, type, payload, envelope));
      case "auth.logout":
        return handleAuthLogout(this.contexts.commandContext(ws, type, payload, envelope));
      default:
        this.commandError(ws, type, "command.unknown", `未知命令：${type}`);
    }
  }

  private commandError(
    ws: ServerWebSocket<ConnState>,
    type: string,
    code: ConnectionErrorEvent["payload"]["code"],
    message: string,
  ): void {
    this.sendNow(this.rawSender(ws), {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID, // 会话无关系统事件（notification 通道）
      channel: "notification",
      type: "connection.error",
      payload: { code, message: `${message}（命令 ${type}）` },
    });
  }

  // ── 帧发送 ──────────────────────────────────────────────────

  /** 构造连接的协议帧发送端（readyState 守卫：关闭中的连接静默丢弃）。 */
  private rawSender(ws: ServerWebSocket<ConnState>): FrameSender {
    return createRawSender(
      ws,
      (buffered) => {
        ws.data.daemonClose = "backpressure-4000"; // 日志增强：daemon 发起 close 标记
        console.warn(`[ws] 发送缓冲超限（${buffered}B > ${WS_BUFFER_LIMIT_BYTES}B）——背压断连慢客户端（重连经快照收敛）`);
      },
      (buffered) => {
        // 水位线一次性预警（快照体量批）：每连接只记一次——慢客户端在断连前
        // 先留下「何时开始堆缓冲」的轨迹（rawSender 每次构造新闭包，去重靠本表）
        if (this.watermarkLogged.has(ws)) return;
        this.watermarkLogged.add(ws);
        this.logConn(ws, `发送缓冲水位 ${buffered}B ≥ 半限（${Math.floor(WS_BUFFER_LIMIT_BYTES / 2)}B）——慢客户端预警`);
      },
    );
  }

  private sendNow(sender: FrameSender, frame: EventEnvelope): void {
    sender(frame);
  }

  /** 连接级一行式诊断日志（修复批⑤）：ws open/hello accepted/hello rejected
   * (code)/handshake timeout/ws close（daemon: <原因> | client——快照体量批
   * 日志增强：区分 close 发起方）——未来再出现死锁连接/重连循环时有轨迹可查。
   * 别刷屏：仅连接级事件，不含逐帧；deps.connLog 缺省（stub rig）静默。 */
  private logConn(ws: ServerWebSocket<ConnState>, event: string): void {
    const remote = ws.remoteAddress ?? "unknown";
    this.deps.connLog?.info(`[ws] ${event} remote=${remote}`);
  }
}
