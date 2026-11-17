/** 全局配置域命令族：model.* / config.* / auth.* / thinking.set（全局命令，信封 sessionId 省略）。 */
import type { CommandFrame } from "../envelope";
import type { AuthCredentialType } from "../types/auth";
import type {
  AuthListResultPayload,
  AuthSetKeyResultPayload,
  AuthVerifyResultPayload,
  ModelCatalogResultPayload,
  ModelGetDefaultResultPayload,
  ModelGetResultPayload,
  ModelSetDefaultResultPayload,
} from "../events/model";
import type { EmptyPayload } from "./session";

// ── v0.2 新增：model 族（契约 C §1；AD-2，G-6 定名） ──

/** model.set 载荷：运行期切换（P-3，F(3.3).2）——信封 sessionId 必填（per-session），下一 turn 生效 */
export interface ModelSetPayload {
  /** "provider/model-id" 完整 id */
  model: string;
}
export interface ModelSetCommand extends CommandFrame<ModelSetPayload> {
  type: "model.set";
}

/**
 * model.get 结果载荷（与 events/model.ts ModelGetResultPayload 同形双定义
 * 收敛为别名——SessionListResult 同规先例：权威位 = 事件线载荷，本名为
 * 兼容别名，协议面 additive 纪律 TR-AD-18 不删导出名）。
 */
export type ModelGetResult = ModelGetResultPayload;

/** model.get 载荷：信封 sessionId 必填（per-session） */
export interface ModelGetCommand extends CommandFrame<EmptyPayload> {
  type: "model.get";
}

/** 目录结果载荷（model.catalog / model.catalog_refresh 共用；事件线载荷别名，同 ModelGetResult 收敛先例） */
export type ModelCatalogResult = ModelCatalogResultPayload;

/** model.catalog 载荷：全局命令（4h 缓存口径，T2.3 落地） */
export interface ModelCatalogCommand extends CommandFrame<EmptyPayload> {
  type: "model.catalog";
}

/** model.catalog_refresh 载荷：绕过 4h 缓存强制拉 pi.dev（失败降级 builtin，响应含说明） */
export interface ModelCatalogRefreshCommand extends CommandFrame<EmptyPayload> {
  type: "model.catalog_refresh";
}

/** model.set_default 结果载荷（事件线载荷别名，同 ModelGetResult 收敛先例） */
export type ModelSetDefaultResult = ModelSetDefaultResultPayload;

/** model.set_default 载荷：全局默认值（无信封 sessionId；SQLite 读面，T2.3 落地） */
export interface ModelSetDefaultPayload {
  model: string;
}
export interface ModelSetDefaultCommand extends CommandFrame<ModelSetDefaultPayload> {
  type: "model.set_default";
}

/**
 * model.set_thinking_default 载荷（R7 全局推理强度兜底批）：全局默认推理
 * 强度——level = 档位字符串透传（pi-ai ThinkingLevel，AD-2）；null = 清除
 *（回退未配置态：各 agent 未配槽位 → 默认关）。与 model.set_default 同构
 *（全局命令，无信封 sessionId；runtime_config 单键存储）。
 */
export interface ModelSetThinkingDefaultPayload {
  level: string | null;
}
export interface ModelSetThinkingDefaultCommand extends CommandFrame<ModelSetThinkingDefaultPayload> {
  type: "model.set_thinking_default";
}

/**
 * model.get_default 结果载荷（事件线载荷别名，同 ModelGetResult 收敛先例——
 * 别名化同时修复双定义漂移：本地旧定义缺 thinkingDefault，权威形以
 * ModelGetDefaultResultPayload 为准）。
 */
export type ModelGetDefaultResult = ModelGetDefaultResultPayload;

/** model.get_default 载荷：全局命令 */
export interface ModelGetDefaultCommand extends CommandFrame<EmptyPayload> {
  type: "model.get_default";
}

// ── config 族（压缩参数配置；全局命令，无信封 sessionId；runtime_config 单键 JSON） ──

/** config.set_compaction 载荷：压缩参数（token 绝对值；economicCeilingTokens 可选——
 * undefined = tiers 自动推导，0 = 显式关闭经济线）。 */
export interface ConfigSetCompactionPayload {
  reserveTokens: number;
  keepRecentTokens: number;
  economicCeilingTokens?: number;
}
export interface ConfigSetCompactionCommand extends CommandFrame<ConfigSetCompactionPayload> {
  type: "config.set_compaction";
}

/** config.get_compaction 载荷：全局命令。 */
export interface ConfigGetCompactionCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_compaction";
}

/** config.set_image 载荷：图片治理三配置（运行期即热；单次可只提交部分字段——
 *  daemon 读现值合并写，未提交字段保持原值）。 */
export interface ConfigSetImagePayload {
  downscaleEnabled?: boolean;
  /** 历史工具结果图片保留轮数（0 = 不衰减；合法区间 0..100）。 */
  historyImageMaxTurns?: number;
  /** 冷恢复重锚张数（0 = 不重锚；合法区间 0..20）。 */
  restoreImageCount?: number;
}
export interface ConfigSetImageCommand extends CommandFrame<ConfigSetImagePayload> {
  type: "config.set_image";
}

/** config.get_image：图片压缩配置读面（全局命令；图片治理批）。 */
export interface ConfigGetImageCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_image";
}

/** config.set_scheduling 载荷：SubAgent 调度预算（运行期可调——下一次预算判定生效）。 */
export interface ConfigSetSchedulingPayload {
  maxConcurrent: number;
  maxQueued: number;
}
export interface ConfigSetSchedulingCommand extends CommandFrame<ConfigSetSchedulingPayload> {
  type: "config.set_scheduling";
}

/** config.get_scheduling 载荷：全局命令。 */
export interface ConfigGetSchedulingCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_scheduling";
}

/** config.set_port 载荷：WS 监听端口（重启生效；argv --port 本次运行优先）。 */
export interface ConfigSetPortPayload {
  port: number;
}
export interface ConfigSetPortCommand extends CommandFrame<ConfigSetPortPayload> {
  type: "config.set_port";
}

/** config.get_port 载荷：全局命令。 */
export interface ConfigGetPortCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_port";
}

/**
 * config.set_sandbox 载荷：沙箱配置（enabled/extraRoots 新会话/新任务生效
 * ——装配期定格读取；autoApprove 运行期即热——每次提权申请现值判定）。
 * 部分更新语义：三项任选至少一项，未携带项保留现值。
 * **空载荷裁决**：三项全缺省（`{}`，类型层三可选无法表达「至少一项」）→
 * daemon 以 command.invalid_payload 拒绝（不是 no-op 成功）——错误码单源 =
 * daemon handlers/config.ts 的 set_sandbox 前置校验。
 */
export interface ConfigSetSandboxPayload {
  enabled?: boolean;
  /** 额外可写根（全局清单，绝对路径；工具链/环境目录逃生门）。 */
  extraRoots?: string[];
  /** 提权申请自动通过（permission_request 免弹卡确认自动批准；仅该 kind 生效，缺省 false）。 */
  autoApprove?: boolean;
}
export interface ConfigSetSandboxCommand extends CommandFrame<ConfigSetSandboxPayload> {
  type: "config.set_sandbox";
}

/** config.get_sandbox 载荷：全局命令。 */
export interface ConfigGetSandboxCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_sandbox";
}

// ── config.proxy 族（网络代理批——进程级出站 HTTP 代理，运行期即热）──

/**
 * config.set_proxy 载荷：网络代理（部分更新语义：enabled/url 任选至少
 * 一项，未携带项保留现值；**空载荷裁决**——两项全缺省 → daemon 以
 * command.invalid_payload 拒绝，错误码单源 = daemon handlers/config.ts
 * 的 set_proxy 前置校验）。非空 url 必须是合法 HTTP(S) 端点
 * （校验单源 isValidProxyUrl，可内嵌认证，禁止路径/查询/片段）；启用时 url
 * 必填。当前不支持 SOCKS5。生效时机：写后即热（下一次出站请求）。
 */
export interface ConfigSetProxyPayload {
  enabled?: boolean;
  /** 代理地址（HTTP/HTTPS；enabled=false 时允许空串占位）。 */
  url?: string;
}
export interface ConfigSetProxyCommand extends CommandFrame<ConfigSetProxyPayload> {
  type: "config.set_proxy";
}

/** config.get_proxy 载荷：全局命令。 */
export interface ConfigGetProxyCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_proxy";
}

// ── config.kg 族（批2 WP-C「知识库」配置组——查重阈值；全局命令） ──

/**
 * config.set_kg 载荷：知识库配置（部分更新语义：携带项写入，未携带项保留
 * 现值；查重阈值 = kg.similarityWarn / kg.similarityDup，语义召回 =
 * kg.semanticTopK / kg.semanticMinScore）。查重阈值值域 [0,1]、semanticTopK
 * 为正整数、semanticMinScore 值域 [0,1]——写面只做类型闸（有限数），值
 * 语义（非法/颠倒回退缺省）读面单点裁决（memoryConfig 哲学）；回执恒回
 * **生效值**（所见即所得）。后续 kg 新增可配置项落本组（D4 归宿纪律
 * ——「知识库」配置组是 kg 展面配置的归宿）。
 */
export interface ConfigSetKgPayload {
  /** 查重软警告阈值（+similarTo 连线触发线；缺省 0.80）。 */
  similarityWarn?: number;
  /** 疑似重复阈值（+自动疑似重复候选触发线；缺省 0.92）。 */
  similarityDup?: number;
  /** 语义召回轨 top-K（向量轨最多贡献命中数；缺省 5，合法整数 [1,50]——读面裁决）。 */
  semanticTopK?: number;
  /** 语义召回最低相似度（余弦；缺省 0.35，值域 [0,1]——读面裁决）。 */
  semanticMinScore?: number;
}
export interface ConfigSetKgCommand extends CommandFrame<ConfigSetKgPayload> {
  type: "config.set_kg";
}

/** config.get_kg 载荷：全局命令。 */
export interface ConfigGetKgCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_kg";
}

// ── config.summary 族（会话总结器独立化批①；总结配置组独立收口）──

/**
 * config.set_summary 载荷：总结配置（部分更新语义：携带项写入，未携带项
 * 保留现值）。总结是平台能力（标题 + 进展 + 记忆点三产物 + 任务总结子功能），
 * 配置收编 summary.* 通用域——管家配置零总结项（steward.set_config 已摘
 * summary/sessionMemory 组）。
 */
export interface ConfigSetSummaryPayload {
  /** 三产物总开关（标题/进展/记忆点——任务总结开关独立归 task.enabled）。 */
  enabled?: boolean;
  /** 锚点轮次间隔（合法 1-20 整数；非法回执 invalid_payload——写面类型闸，
   *  值语义读面单点兜底）。 */
  everyTurns?: number;
  /** 总结模型槽位（"provider/model-id"；空串/null = 清空回未配置态——显式配
   *  才产进展+记忆点（无默认纪律），标题回落链 summary.model → flash 默认）。 */
  model?: string | null;
  /** 任务总结子功能组（语音播报摘要 + 感知分诊 gate 共用；全部位可选）。 */
  task?: {
    /** 任务总结开关（默认关）。 */
    enabled?: boolean;
    /** 任务总结模型槽位（空串/null = 清空；**无默认模型**——未配 = 任务总结
     *  面不可用，回退极简终态通知）。 */
    model?: string | null;
  };
}
export interface ConfigSetSummaryCommand extends CommandFrame<ConfigSetSummaryPayload> {
  type: "config.set_summary";
}

/** config.get_summary 载荷：全局命令。 */
export interface ConfigGetSummaryCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_summary";
}

// ── config.voice_models 族（ASR/TTS 模型配置接入 P0；语音模型槽位）──

/**
 * config.set_voice_models 载荷：ASR/TTS 模型配置（部分更新语义：携带项写入，
 * 未携带项保留现值；字段空串 = 回落默认值）。非 string 字段回执 invalid_payload。
 */
export interface ConfigSetVoiceModelsPayload {
  /** STT 一次性转写 · DashScope 模型 id。 */
  sttModel?: string;
  /** STT 一次性转写 · SiliconFlow 模型 id。 */
  sttSiliconflowModel?: string;
  /** STT 流式转写 · DashScope realtime 模型 id。 */
  sttRealtimeModel?: string;
  /** TTS 一次性合成 · DashScope 模型 id。 */
  ttsModel?: string;
  /** TTS 流式合成 · DashScope 模型 id。 */
  ttsStreamModel?: string;
}
export interface ConfigSetVoiceModelsCommand extends CommandFrame<ConfigSetVoiceModelsPayload> {
  type: "config.set_voice_models";
}

/** config.get_voice_models 载荷：全局命令。 */
export interface ConfigGetVoiceModelsCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_voice_models";
}

/** 语音模型槽位五件（载荷字段名协议契约单源——daemon 驱动侧 import 白名单
 *  放行 @helix/protocol，字段遍历面从这里取）。 */
export const VOICE_MODEL_FIELDS = [
  "sttModel",
  "sttSiliconflowModel",
  "sttRealtimeModel",
  "ttsModel",
  "ttsStreamModel",
] as const;

// ── config.imagegen 族（多渠道生图批 v1；命名辨析：与「图片压缩配置」
//    config.get/set_image 互不相干）──

/**
 * config.set_imagegen 载荷：生图渠道配置（部分更新语义：携带项写入，
 * 未携带项保留现值；空串 = 回落自动/渠道内置默认）。非 string 字段回执
 * invalid_payload；defaultChannel 非 IMAGEGEN_CHANNEL_IDS 值且非空串回执
 * invalid_payload（渠道 id 枚举单源在协议面——shell 下拉与 daemon 校验同源）。
 */
export interface ConfigSetImageGenPayload {
  /** 缺省生图渠道（"" = 自动：注册序取首个可用；枚举 IMAGEGEN_CHANNEL_IDS）。 */
  defaultChannel?: string;
  /** openai 渠道默认模型 id（"" = 渠道内置默认 = 基线清单首位）。 */
  openaiModel?: string;
  /** google 渠道默认模型 id（"" = 渠道内置默认 = 基线清单首位）。 */
  googleModel?: string;
}
export interface ConfigSetImageGenCommand extends CommandFrame<ConfigSetImageGenPayload> {
  type: "config.set_imagegen";
}

/** config.get_imagegen 载荷：全局命令。 */
export interface ConfigGetImageGenCommand extends CommandFrame<EmptyPayload> {
  type: "config.get_imagegen";
}

/**
 * config.verify_imagegen 载荷：渠道连通验证 + 模型清单拉取（免费探活，
 * 不发真实生成请求；对齐 auth.verify「每次真实请求不缓存」语义）。回执
 * ConfigVerifyImageGenResultEvent。
 */
export interface ConfigVerifyImageGenPayload {
  /** 待验证渠道 id（枚举 IMAGEGEN_CHANNEL_IDS；非法值回执 invalid_payload）。 */
  channel: string;
}
export interface ConfigVerifyImageGenCommand extends CommandFrame<ConfigVerifyImageGenPayload> {
  type: "config.verify_imagegen";
}

/**
 * 生图渠道 id 枚举（v1：openai/google；daemon 渠道注册表与 shell 下拉同源
 * 消费。新渠道接入时此处追加 + daemon 落驱动实现，配置字段同步扩）。注意：
 * 这是「协议面已知的渠道名清单」——渠道可用性（是否配了 key）是运行时
 * 事实，不在此表达。
 */
export const IMAGEGEN_CHANNEL_IDS = ["openai", "google"] as const;

/**
 * 生图渠道静态基线模型清单（v2 凭证派生批）：随 helix 版本维护的已知模型
 * 建议；渠道默认模型 = 清单首位。UI 模型下拉 = 基线 ∪ verify 动态发现
 *（后端订阅通道不可枚举——服务端决定实际模型，仅静态建议）。
 *
 * 维护策略三层：①本静态基线（随版本更新）②可枚举渠道 verify 动态拉取
 * 合并（openai key 模式 /v1/models；google v1beta/models）③用户自由覆写
 *（datalist 形态，永远兜底——新模型上线当天即可用）。
 */
export const IMAGEGEN_BASELINE_MODELS: Readonly<Record<(typeof IMAGEGEN_CHANNEL_IDS)[number], readonly string[]>> = {
  openai: ["gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini"],
  google: [
    "gemini-nano-banana-2.1",
    "gemini-3-pro-image",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-lite-image",
  ],
};

// ── v0.2 新增：auth 管理族（契约 C §1.3；G-6 定名） ──

/** auth.list 结果载荷（事件线载荷别名，同 ModelGetResult 收敛先例） */
export type AuthListResult = AuthListResultPayload;

/** auth.list 载荷：全局命令 */
export interface AuthListCommand extends CommandFrame<EmptyPayload> {
  type: "auth.list";
}

/** auth.set_key 结果载荷（事件线载荷别名，同 ModelGetResult 收敛先例） */
export type AuthSetKeyResult = AuthSetKeyResultPayload;

/** auth.set_key 载荷：daemon 写 ~/.helix/auth.json（0600 + 文件锁）；空 apiKey = 协议层 error */
export interface AuthSetKeyPayload {
  providerId: string;
  apiKey: string;
}
export interface AuthSetKeyCommand extends CommandFrame<AuthSetKeyPayload> {
  type: "auth.set_key";
}

/** auth.delete_key 载荷 */
export interface AuthDeleteKeyPayload {
  providerId: string;
}
export interface AuthDeleteKeyCommand extends CommandFrame<AuthDeleteKeyPayload> {
  type: "auth.delete_key";
}

/** auth.verify 结果载荷：不缓存，每次真实请求（provider 最小请求探活）；事件线载荷别名，同 ModelGetResult 收敛先例 */
export type AuthVerifyResult = AuthVerifyResultPayload;

/** auth.verify 载荷 */
export interface AuthVerifyPayload {
  providerId: string;
}
export interface AuthVerifyCommand extends CommandFrame<AuthVerifyPayload> {
  type: "auth.verify";
}

// ── §17.39 新增：pi-ai 订阅登录族（OAuth 登录流） ──

/**
 * auth.login 载荷：发起登录流程（订阅登录批）。type 缺省 "oauth"
 *（订阅登录主路径）；交互过程经 auth.prompt / auth.notify 推送帧回流，
 * 回填走 auth.respond，中止走 auth.cancel。
 */
export interface AuthLoginPayload {
  providerId: string;
  type?: AuthCredentialType;
}
export interface AuthLoginCommand extends CommandFrame<AuthLoginPayload> {
  type: "auth.login";
}

/** auth.respond 载荷：登录交互 prompt 回填（requestId 取自 auth.prompt 帧；select 型回填 option id） */
export interface AuthRespondPayload {
  requestId: string;
  value: string;
}
export interface AuthRespondCommand extends CommandFrame<AuthRespondPayload> {
  type: "auth.respond";
}

/** auth.cancel 载荷：中止进行中的登录流程（幂等：无进行中流程静默收口） */
export interface AuthCancelPayload {
  providerId: string;
}
export interface AuthCancelCommand extends CommandFrame<AuthCancelPayload> {
  type: "auth.cancel";
}

/** auth.logout 载荷：登出（清除 auth.json 凭据行；幂等） */
export interface AuthLogoutPayload {
  providerId: string;
}
export interface AuthLogoutCommand extends CommandFrame<AuthLogoutPayload> {
  type: "auth.logout";
}


// ── v0.11 新增：thinking 族（thinking 批 ①，iter-20260823-6ps5 T1.1；AD-2/AD-4，契约 = PROTOCOL-CHANGELOG.md §17.11） ──

/**
 * thinking.set 载荷：会话 thinking 档覆盖（P-1/F1.1）——信封 sessionId 必填
 *（per-session，仿 model.set（ModelSetPayload）形态），下一 turn 生效。level 为 pi-ai
 * ThinkingLevel 字符串透传（AD-2：helix 不维护第二份档位枚举，SoT 在 pi-ai，
 * 协议层不校验未知档位）；无关闭态（未覆盖 = 不发命令）。chat.send 零字段
 *（AD-4①：thinking 是会话状态非逐消息参数，引擎 turn 开始读解析结果）。
 * 生效回执 = thinking.changed 广播（events/thinking.ts）。
 */
export interface ThinkingSetPayload {
  /** pi-ai ThinkingLevel 字符串透传（如 "medium" / "high"；未知档位由引擎按能力过滤） */
  level: string;
}
export interface ThinkingSetCommand extends CommandFrame<ThinkingSetPayload> {
  type: "thinking.set";
}


/** 生图配置三字段（载荷字段名协议契约单源；daemon 配置域 import 消费）。 */
export const IMAGEGEN_CONFIG_FIELDS = [
  "defaultChannel",
  "openaiModel",
  "googleModel",
] as const;
