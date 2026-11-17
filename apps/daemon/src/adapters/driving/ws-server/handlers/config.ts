import type {
  ConfigGetCompactionResultEvent,
  ConfigGetImageResultEvent,
  ConfigSetImageResultEvent,
  ConfigSetCompactionResultEvent,
  ConfigGetSchedulingResultEvent,
  ConfigSetSchedulingResultEvent,
  ConfigGetPortResultEvent,
  ConfigSetPortResultEvent,
  ConfigGetSandboxResultEvent,
  ConfigSetSandboxResultEvent,
  ConfigGetProxyResultEvent,
  ConfigSetProxyResultEvent,
  ConfigGetKgResultEvent,
  ConfigSetKgResultEvent,
  ConfigGetSummaryResultEvent,
  ConfigSetSummaryResultEvent,
  ConfigGetVoiceModelsResultEvent,
  ConfigSetVoiceModelsResultEvent,
  ConfigSetVoiceModelsPayload,
  ConfigGetImageGenResultEvent,
  ConfigVerifyImageGenResultEvent,
  ConfigSetImageGenResultEvent,
} from "@helix/protocol";
import {
  PROTOCOL_VERSION,
  SYSTEM_SESSION_ID,
  VOICE_MODEL_FIELDS,
  IMAGEGEN_CONFIG_FIELDS,
  IMAGEGEN_CHANNEL_IDS,
} from "@helix/protocol";
import type { WsCommandContext } from "./context";
import {
  IMAGE_HISTORY_MAX_TURNS_LIMIT,
  IMAGE_RESTORE_COUNT_LIMIT,
  type ImageConfigState,
} from "../../../../application/services/imageConfig";
import { reportInternalFailure } from "./payload-guards";
import { isValidProxyUrl } from "@helix/protocol";

/**
 * config 族命令处理（压缩参数/调度预算/WS 端口配置；全局命令，无会话
 * 归属）。依赖面 = WsCommandContext.compactionConfig/schedulingConfig/
 * portConfig（读/写面）+ 共享辅助。结果经 *.result 结果帧点对点回执
 * （model 族同构）。
 */

/** config.get_compaction：压缩参数读面（点对点回执；economicCeilingTokens
 *  回显生效值——null = tiers 自动推导）。 */
export function handleConfigGetCompaction(ctx: WsCommandContext): void {
  if (ctx.compactionConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（compactionConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const c = ctx.compactionConfig.current();
  const frame: ConfigGetCompactionResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_compaction.result",
    payload: {
      reserveTokens: c.reserveTokens,
      keepRecentTokens: c.keepRecentTokens,
      economicCeilingTokens: c.economicCeilingTokens ?? null,
    },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_compaction：压缩参数写面（点对点回执；非负整数校验；
 *  economicCeilingTokens 可选——缺席 = 清除覆盖位回 tiers 自动推导，
 *  0 = 显式关闭经济线；非负整数校验同主字段）。 */
export function handleConfigSetCompaction(ctx: WsCommandContext): void {
  if (ctx.compactionConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（compactionConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const reserveTokens = ctx.payload.reserveTokens;
  const keepRecentTokens = ctx.payload.keepRecentTokens;
  const economicCeilingTokens = ctx.payload.economicCeilingTokens;
  if (
    typeof reserveTokens !== "number" ||
    typeof keepRecentTokens !== "number" ||
    !Number.isInteger(reserveTokens) ||
    !Number.isInteger(keepRecentTokens) ||
    reserveTokens < 0 ||
    keepRecentTokens < 0
  ) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      "payload.reserveTokens/keepRecentTokens 应为非负整数",
    );
  }
  if (
    economicCeilingTokens !== undefined &&
    (typeof economicCeilingTokens !== "number" || !Number.isInteger(economicCeilingTokens) || economicCeilingTokens < 0)
  ) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      "payload.economicCeilingTokens 应为非负整数（可选；0 = 关闭经济线）",
    );
  }
  void ctx.compactionConfig
    .set({ reserveTokens, keepRecentTokens, ...(economicCeilingTokens !== undefined ? { economicCeilingTokens } : {}) })
    .then(() => {
      const frame: ConfigSetCompactionResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_compaction.result",
        payload: {
          reserveTokens,
          keepRecentTokens,
          economicCeilingTokens: economicCeilingTokens ?? null,
        },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

/** config.get_image：图片压缩配置读面（点对点回执；平铺生效态）。 */
export function handleConfigGetImage(ctx: WsCommandContext): void {
  if (ctx.imageConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（imageConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const frame: ConfigGetImageResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_image.result",
    // 单快照：三字段同源于一次 current()（config.get_sandbox 先例——分次读会混装不同时刻）
    payload: { ...ctx.imageConfig.current() },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_image：图片治理配置写面（点对点回执；部分更新合并写 + 三字段校验）。
 *  图片上下文生命周期治理批：两数值字段可选，未提交字段读现值保持；
 *  非法值（非整数/负数/越界）回 command.invalid_payload 而非静默回落——
 *  设置页是显式输入，静默回落会让用户以为保存成功（与 KV 解析的存档防御分层）。 */
export function handleConfigSetImage(ctx: WsCommandContext): void {
  if (ctx.imageConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（imageConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const { downscaleEnabled, historyImageMaxTurns, restoreImageCount } = ctx.payload;
  if (downscaleEnabled !== undefined && typeof downscaleEnabled !== "boolean") {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.downscaleEnabled 应为布尔值");
  }
  const badCount = (v: unknown, limit: number): boolean =>
    v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= limit);
  if (badCount(historyImageMaxTurns, IMAGE_HISTORY_MAX_TURNS_LIMIT)) {
    return ctx.commandError(ctx.type, "command.invalid_payload", `payload.historyImageMaxTurns 应为 0..${IMAGE_HISTORY_MAX_TURNS_LIMIT} 的整数`);
  }
  if (badCount(restoreImageCount, IMAGE_RESTORE_COUNT_LIMIT)) {
    return ctx.commandError(ctx.type, "command.invalid_payload", `payload.restoreImageCount 应为 0..${IMAGE_RESTORE_COUNT_LIMIT} 的整数`);
  }
  const current = ctx.imageConfig.current();
  const next: ImageConfigState = {
    downscaleEnabled: typeof downscaleEnabled === "boolean" ? downscaleEnabled : current.downscaleEnabled,
    historyImageMaxTurns: typeof historyImageMaxTurns === "number" ? historyImageMaxTurns : current.historyImageMaxTurns,
    restoreImageCount: typeof restoreImageCount === "number" ? restoreImageCount : current.restoreImageCount,
  };
  void ctx.imageConfig
    .set(next)
    .then(() => {
      const frame: ConfigSetImageResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_image.result",
        payload: {
          downscaleEnabled: next.downscaleEnabled,
          historyImageMaxTurns: next.historyImageMaxTurns,
          restoreImageCount: next.restoreImageCount,
        },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err: unknown) => reportInternalFailure(ctx, err));
}

/** config.get_scheduling：SubAgent 调度预算读面（点对点回执）。 */
export function handleConfigGetScheduling(ctx: WsCommandContext): void {
  if (ctx.schedulingConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（schedulingConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const b = ctx.schedulingConfig.current();
  const frame: ConfigGetSchedulingResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_scheduling.result",
    payload: { maxConcurrent: b.maxConcurrent, maxQueued: b.maxQueued },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_scheduling：调度预算写面（点对点回执；校验与 domain 同口径）。 */
export function handleConfigSetScheduling(ctx: WsCommandContext): void {
  if (ctx.schedulingConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（schedulingConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const maxConcurrent = ctx.payload.maxConcurrent;
  const maxQueued = ctx.payload.maxQueued;
  if (
    typeof maxConcurrent !== "number" ||
    typeof maxQueued !== "number" ||
    !Number.isInteger(maxConcurrent) ||
    !Number.isInteger(maxQueued) ||
    maxConcurrent < 1 ||
    maxQueued < 0
  ) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      "payload.maxConcurrent 应为 ≥1 整数、maxQueued 应为 ≥0 整数",
    );
  }
  void ctx.schedulingConfig
    .set({ maxConcurrent, maxQueued })
    .then(() => {
      const frame: ConfigSetSchedulingResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_scheduling.result",
        payload: { maxConcurrent, maxQueued },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

/** config.get_port：WS 端口读面（点对点回执；含 argv 覆盖信息）。 */
export function handleConfigGetPort(ctx: WsCommandContext): void {
  if (ctx.portConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（portConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const frame: ConfigGetPortResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_port.result",
    payload: {
      effectivePort: ctx.portConfig.effectivePort(),
      storedPort: ctx.portConfig.storedPort(),
      overriddenByArgv: ctx.portConfig.overriddenByArgv(),
    },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_port：WS 端口写面（点对点回执；下次启动生效）。 */
export function handleConfigSetPort(ctx: WsCommandContext): void {
  if (ctx.portConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（portConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const port = ctx.payload.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      "payload.port 应为 0-65535 整数（0 = 随机端口；默认 7333）",
    );
  }
  void ctx.portConfig
    .setPort(port)
    .then(() => {
      const frame: ConfigSetPortResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_port.result",
        payload: { port },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

/** config.get_sandbox：沙箱开关读面（点对点回执）。 */
export function handleConfigGetSandbox(ctx: WsCommandContext): void {
  if (ctx.sandboxConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（sandboxConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  // 单次取值（低危批）：读面按调用时刻现拍，分三次 current() 在非原子读面下
  // 三字段可能来自不同快照（回执自相矛盾）。
  const current = ctx.sandboxConfig.current();
  const frame: ConfigGetSandboxResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_sandbox.result",
    payload: { enabled: current.enabled, extraRoots: current.extraRoots, autoApprove: current.autoApprove },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_sandbox：沙箱配置写面（点对点回执；enabled/extraRoots 新会话/新任务生效，
 * autoApprove 运行期即热）。
 * 部分更新语义：enabled/extraRoots/autoApprove 任选至少一项，未携带项保留现值合并写。 */
export function handleConfigSetSandbox(ctx: WsCommandContext): void {
  if (ctx.sandboxConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（sandboxConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const enabled = ctx.payload.enabled;
  const extraRoots = ctx.payload.extraRoots;
  const autoApprove = ctx.payload.autoApprove;
  if (enabled === undefined && extraRoots === undefined && autoApprove === undefined) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.enabled / payload.extraRoots / payload.autoApprove 至少携带一项");
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.enabled 应为 boolean");
  }
  if (extraRoots !== undefined && (!Array.isArray(extraRoots) || !extraRoots.every((r) => typeof r === "string"))) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.extraRoots 应为 string[]");
  }
  if (autoApprove !== undefined && typeof autoApprove !== "boolean") {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.autoApprove 应为 boolean");
  }
  const cur = ctx.sandboxConfig.current();
  const next = {
    enabled: enabled ?? cur.enabled,
    extraRoots: extraRoots ?? cur.extraRoots,
    autoApprove: autoApprove ?? cur.autoApprove,
  };
  void ctx.sandboxConfig
    .set(next)
    .then(() => {
      const frame: ConfigSetSandboxResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_sandbox.result",
        payload: next,
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

// ── config.proxy 族（网络代理批：进程级出站 HTTP 代理——运行期即热，
//    set 完成后下一次出站请求生效）────────────────────────────

/** config.get_proxy：网络代理读面（点对点回执）。 */
export function handleConfigGetProxy(ctx: WsCommandContext): void {
  if (ctx.proxyConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（proxyConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const current = ctx.proxyConfig.current();
  const frame: ConfigGetProxyResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_proxy.result",
    payload: { enabled: current.enabled, url: current.url },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_proxy：网络代理写面（点对点回执；运行期即热——下一次出站
 * 请求生效）。部分更新语义：enabled/url 任选至少一项，未携带项保留现值。
 * 非空地址必须满足 HTTP(S) 代理端点契约；启用时地址必填。 */
export function handleConfigSetProxy(ctx: WsCommandContext): void {
  if (ctx.proxyConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（proxyConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const enabled = ctx.payload.enabled;
  const url = ctx.payload.url;
  if (enabled === undefined && url === undefined) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.enabled / payload.url 至少携带一项");
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.enabled 应为 boolean");
  }
  if (url !== undefined && typeof url !== "string") {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.url 应为 string");
  }
  const cur = ctx.proxyConfig.current();
  const next = {
    enabled: enabled ?? cur.enabled,
    url: url ?? cur.url,
  };
  // 合并后终态校验（非单字段校验：enabled=true + 旧存量非法 url 的合并写也拦）
  if ((next.url !== "" && !isValidProxyUrl(next.url)) || (next.enabled && next.url === "")) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      "代理地址须为有效 HTTP/HTTPS 端点，启用时必填；当前不支持 SOCKS5",
    );
  }
  void ctx.proxyConfig
    .set(next)
    .then(() => {
      const frame: ConfigSetProxyResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_proxy.result",
        payload: next,
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

// ── config.kg 族（批2 WP-C「知识库」配置组：查重阈值——部分更新语义；
//    值域 [0,1] 写面类型闸，值语义读面单点裁决（非法/颠倒回退缺省对），
//    回执恒回生效值所见即所得；检索语义化批 additive 扩语义召回对
//    semanticTopK/semanticMinScore——同款类型闸 + 读面裁决）──

/** config.get_kg：知识库配置读面（点对点回执——查重阈值对 + 语义召回对）。 */
export function handleConfigGetKg(ctx: WsCommandContext): void {
  if (ctx.kgConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（kgConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const t = ctx.kgConfig.current();
  const frame: ConfigGetKgResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_kg.result",
    payload: { similarityWarn: t.warn, similarityDup: t.dup, semanticTopK: t.semanticTopK, semanticMinScore: t.semanticMinScore },
  };
  ctx.sendNow(sender, frame);
}

/** config.set_kg：查重阈值/语义召回写面（点对点回执；类型闸——有限数，值语义读面兑底）。 */
export function handleConfigSetKg(ctx: WsCommandContext): void {
  if (ctx.kgConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（kgConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const { similarityWarn, similarityDup, semanticTopK, semanticMinScore } = ctx.payload as {
    similarityWarn?: unknown;
    similarityDup?: unknown;
    semanticTopK?: unknown;
    semanticMinScore?: unknown;
  };
  if (
    similarityWarn === undefined &&
    similarityDup === undefined &&
    semanticTopK === undefined &&
    semanticMinScore === undefined
  ) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      "payload 至少携带一项（similarityWarn/similarityDup/semanticTopK/semanticMinScore）",
    );
  }
  for (const [key, value] of [
    ["similarityWarn", similarityWarn],
    ["similarityDup", similarityDup],
    ["semanticTopK", semanticTopK],
    ["semanticMinScore", semanticMinScore],
  ] as const) {
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      return ctx.commandError(ctx.type, "command.invalid_payload", `payload.${key} 应为有限数`);
    }
  }
  void ctx.kgConfig
    .set({
      ...(similarityWarn !== undefined ? { similarityWarn: similarityWarn as number } : {}),
      ...(similarityDup !== undefined ? { similarityDup: similarityDup as number } : {}),
      ...(semanticTopK !== undefined ? { semanticTopK: semanticTopK as number } : {}),
      ...(semanticMinScore !== undefined ? { semanticMinScore: semanticMinScore as number } : {}),
    })
    .then((t) => {
      const frame: ConfigSetKgResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_kg.result",
        payload: { similarityWarn: t.warn, similarityDup: t.dup, semanticTopK: t.semanticTopK, semanticMinScore: t.semanticMinScore },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

// ── config.summary 族（会话总结器独立化批①；部分更新语义：携带项写入，
//    未携带项保留现值）────────────────────────────────────────

/** 槽位校验（model/task.model：null/空串 = 清空回未配置态；非空须
 *  "provider/model-id" 形态——与管家对话模型槽位同口径）。 */
function validSlot(model: unknown): model is string | null {
  if (model === null) return true;
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  return trimmed === "" || /^[^/\s]+\/[^/\s]+$/.test(trimmed);
}

/** config.get_summary：总结配置读面（点对点回执——总结配置组现态）。 */
export function handleConfigGetSummary(ctx: WsCommandContext): void {
  if (ctx.summaryConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（summaryConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const frame: ConfigGetSummaryResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_summary.result",
    payload: ctx.summaryConfig.current(),
  };
  ctx.sendNow(sender, frame);
}

/** config.set_summary：总结配置写面（点对点回执；部分更新合并写 + 类型闸。
 *  everyTurns 范围闸在写面前置（1-20 整数；值语义读面另有兜底）。 */
export function handleConfigSetSummary(ctx: WsCommandContext): void {
  if (ctx.summaryConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（summaryConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const { enabled, everyTurns, model, task } = ctx.payload as {
    enabled?: unknown;
    everyTurns?: unknown;
    model?: unknown;
    task?: unknown;
  };
  if (enabled === undefined && everyTurns === undefined && model === undefined && task === undefined) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload 至少携带一项（enabled/everyTurns/model/task）");
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.enabled 应为 boolean");
  }
  if (everyTurns !== undefined && (!Number.isInteger(everyTurns) || (everyTurns as number) < 1 || (everyTurns as number) > 20)) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.everyTurns 应为 1-20 的整数");
  }
  if (model !== undefined && !validSlot(model)) {
    return ctx.commandError(ctx.type, "command.invalid_payload", 'payload.model 应为 "provider/model-id" 字符串或 null（空串 = 清空槽位）');
  }
  let taskPatch: { enabled?: boolean; model?: string | null } | undefined;
  if (task !== undefined) {
    if (typeof task !== "object" || task === null) {
      return ctx.commandError(ctx.type, "command.invalid_payload", "payload.task 应为 object");
    }
    const t = task as { enabled?: unknown; model?: unknown };
    if (t.enabled !== undefined && typeof t.enabled !== "boolean") {
      return ctx.commandError(ctx.type, "command.invalid_payload", "payload.task.enabled 应为 boolean");
    }
    if (t.model !== undefined && !validSlot(t.model)) {
      return ctx.commandError(ctx.type, "command.invalid_payload", 'payload.task.model 应为 "provider/model-id" 字符串或 null（空串 = 清空槽位）');
    }
    taskPatch = {
      ...(t.enabled !== undefined ? { enabled: t.enabled as boolean } : {}),
      ...(t.model !== undefined ? { model: t.model as string | null } : {}),
    };
    if (Object.keys(taskPatch).length === 0) taskPatch = undefined;
  }
  void ctx.summaryConfig
    .set({
      ...(enabled !== undefined ? { enabled: enabled as boolean } : {}),
      ...(everyTurns !== undefined ? { everyTurns: everyTurns as number } : {}),
      ...(model !== undefined ? { model: model as string | null } : {}),
      ...(taskPatch !== undefined ? { task: taskPatch } : {}),
    })
    .then((state) => {
      const frame: ConfigSetSummaryResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_summary.result",
        payload: { state },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

// ── config.voice_models 族（ASR/TTS 模型配置接入 P0；部分更新语义：携带项
//    写入，未携带项保留现值；字段空串 = 回落默认值）────────────────

/** config.get_voice_models：语音模型配置读面（点对点回执——全量生效态，含默认值填充）。 */
export function handleConfigGetVoiceModels(ctx: WsCommandContext): void {
  if (ctx.voiceModelConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（voiceModelConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const frame: ConfigGetVoiceModelsResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_voice_models.result",
    payload: ctx.voiceModelConfig.current(),
  };
  ctx.sendNow(sender, frame);
}

/** config.set_voice_models：语音模型配置写面（点对点回执；部分更新合并写 +
 *  类型闸：携带字段须 string（空串 = 回落默认值）；至少携带一项）。 */
export function handleConfigSetVoiceModels(ctx: WsCommandContext): void {
  if (ctx.voiceModelConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（voiceModelConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const patch: ConfigSetVoiceModelsPayload = {};
  let seen = false;
  for (const field of VOICE_MODEL_FIELDS) {
    const value = ctx.payload[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      return ctx.commandError(ctx.type, "command.invalid_payload", `payload.${field} 应为 string（空串 = 回落默认值）`);
    }
    patch[field] = value;
    seen = true;
  }
  if (!seen) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      `payload 至少携带一项（${VOICE_MODEL_FIELDS.join("/")}）`,
    );
  }
  void ctx.voiceModelConfig
    .set(patch)
    .then((state) => {
      const frame: ConfigSetVoiceModelsResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_voice_models.result",
        payload: { state },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

// ── config.imagegen 族（多渠道生图批 v1；默认渠道 + 各渠道默认模型。
//    命名辨析：与「图片压缩配置」config.get/set_image 互不相干）──

/** config.get_imagegen：生图渠道配置读面（点对点回执；全量生效态）。 */
export function handleConfigGetImageGen(ctx: WsCommandContext): void {
  if (ctx.imageGenConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（imageGenConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const frame: ConfigGetImageGenResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID,
    channel: "model",
    type: "config.get_imagegen.result",
    payload: ctx.imageGenConfig.current(),
  };
  ctx.sendNow(sender, frame);
}

/** config.set_imagegen：生图渠道配置写面（点对点回执；部分更新合并写 +
 *  类型闸：携带字段须 string（空串 = 回落自动/渠道默认）；defaultChannel
 *  须为 IMAGEGEN_CHANNEL_IDS 值或空串（自动）；至少携带一项）。 */
export function handleConfigSetImageGen(ctx: WsCommandContext): void {
  if (ctx.imageGenConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（imageGenConfig）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const patch: Record<string, string> = {};
  let seen = false;
  for (const field of IMAGEGEN_CONFIG_FIELDS) {
    const value = (ctx.payload as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      return ctx.commandError(ctx.type, "command.invalid_payload", `payload.${field} 应为 string（空串 = 回落自动/默认）`);
    }
    if (field === "defaultChannel" && !isValidImageGenChannelValue(value)) {
      return ctx.commandError(
        ctx.type,
        "command.invalid_payload",
        `payload.defaultChannel 应为 openai/google 或空串（自动；收到 ${JSON.stringify(value)}）`,
      );
    }
    patch[field] = value;
    seen = true;
  }
  if (!seen) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      `payload 至少携带一项（${IMAGEGEN_CONFIG_FIELDS.join("/")}）`,
    );
  }
  void ctx.imageGenConfig
    .set(patch)
    .then((state) => {
      const frame: ConfigSetImageGenResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID,
        channel: "model",
        type: "config.set_imagegen.result",
        payload: { state },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err));
}

/** defaultChannel 值域闸（IMAGEGEN_CHANNEL_IDS ∪ 空串——协议契约单源）。 */
function isValidImageGenChannelValue(value: string): boolean {
  return value === "" || (IMAGEGEN_CHANNEL_IDS as readonly string[]).includes(value);
}

/**
 * config.verify_imagegen：渠道连通验证 + 模型清单拉取（凭证派生批 v2）。
 *
 * 语义对齐 auth.verify（每次真实请求不缓存）：免费探活（模型列举端点），
 * 不发真实生成请求；成功且可枚举时发现清单落库（discovered 同源回读）。
 * 不可用也回执 ok:false + reason（UI 显示真相——verify 是报事实不是报错）。
 */
export function handleConfigVerifyImageGen(ctx: WsCommandContext): void {
  if (ctx.imageGen === undefined || ctx.imageGenConfig === undefined) {
    return ctx.commandError(ctx.type, "command.unimplemented", "config 族命令未装配（imageGen）");
  }
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const channel = (ctx.payload as Record<string, unknown>)["channel"];
  if (typeof channel !== "string" || !(IMAGEGEN_CHANNEL_IDS as readonly string[]).includes(channel)) {
    return ctx.commandError(
      ctx.type,
      "command.invalid_payload",
      `payload.channel 应为 ${IMAGEGEN_CHANNEL_IDS.join("/")}（收到 ${JSON.stringify(channel)}）`,
    );
  }
  const hit = ctx.imageGen.channels.find((c) => c.id === channel);
  if (hit === undefined) {
    return ctx.commandError(ctx.type, "command.invalid_payload", `未知生图渠道 ${channel}`);
  }
  const sendResult = (payload: ConfigVerifyImageGenResultEvent["payload"]): void => {
    const frame: ConfigVerifyImageGenResultEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "model",
      type: "config.verify_imagegen.result",
      payload,
    };
    ctx.sendNow(sender, frame);
  };
  const availability = hit.available();
  if (!availability.ok) {
    sendResult({ channel, ok: false, reason: availability.reason, enumerable: false });
    return;
  }
  if (hit.listModels === undefined) {
    sendResult({ channel, ok: true, enumerable: false });
    return;
  }
  void hit
    .listModels()
    .then(async (listing) => {
      if (listing.enumerable) {
        await ctx.imageGenConfig!.recordDiscovered(channel, listing.models);
      }
      sendResult({
        channel,
        ok: true,
        models: listing.models,
        enumerable: listing.enumerable,
        ...(listing.enumerable ? { fetchedAt: Date.now() } : {}),
        ...(listing.note !== undefined ? { note: listing.note } : {}),
      });
    })
    .catch((err: unknown) => {
      sendResult({ channel, ok: false, reason: err instanceof Error ? err.message : String(err), enumerable: false });
    });
}

