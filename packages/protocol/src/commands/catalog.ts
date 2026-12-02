/**
 * 命令信封联合与命令目录常量（判别式：type 字段窄化）。成员与
 * COMMAND_TYPES 常量一一对应，由 catalog.test.ts 双向一致性断言机械
 * 守护——不记手维护批次计数链（曾漂移失真）；批次史见
 * PROTOCOL-CHANGELOG.md。
 */
import type { CommandFrame } from "../envelope";
import type {
  ChatSendCommand,
  ChatSteerCommand,
  ChatAbortCommand,
  SessionSubscribeCommand,
  SessionUnsubscribeCommand,
  AgentKillCommand,
  AgentSubscribeCommand,
  AgentUnsubscribeCommand,
  SessionListCommand,
  SessionLoadHistoryCommand,
  SessionInstanceChannelsCommand,
  SessionEntryImageCommand,
  SessionDeleteCommand,
  AskAnswerCommand,
} from "./session";
import type {
  ModelSetCommand,
  ModelGetCommand,
  ModelCatalogCommand,
  ModelCatalogRefreshCommand,
  ModelSetDefaultCommand,
  ModelSetThinkingDefaultCommand,
  ModelGetDefaultCommand,
  ConfigSetCompactionCommand,
  ConfigGetCompactionCommand,
  ConfigGetImageCommand,
  ConfigSetImageCommand,
  ConfigSetSchedulingCommand,
  ConfigGetSchedulingCommand,
  ConfigSetPortCommand,
  ConfigGetPortCommand,
  ConfigSetSandboxCommand,
  ConfigGetSandboxCommand,
  ConfigGetProxyCommand,
  ConfigSetProxyCommand,
  ConfigSetKgCommand,
  ConfigGetKgCommand,
  ConfigSetSummaryCommand,
  ConfigGetSummaryCommand,
  ConfigSetVoiceModelsCommand,
  ConfigGetVoiceModelsCommand,
  ConfigSetImageGenCommand,
  ConfigGetImageGenCommand,
  ConfigVerifyImageGenCommand,
  AuthListCommand,
  AuthSetKeyCommand,
  AuthDeleteKeyCommand,
  AuthVerifyCommand,
  AuthLoginCommand,
  AuthRespondCommand,
  AuthCancelCommand,
  AuthLogoutCommand,
  ThinkingSetCommand,
} from "./model-config";
import type {
  TraceQueryCommand,
  AgentConfigListCommand,
  AgentConfigSetEnabledCommand,
  AgentBasePromptGetCommand,
  AgentSkillContentGetCommand,
  AgentSkillCreateCommand,
  AgentSkillRemoveCommand,
  AgentStewardProfileGetCommand,
  WebStatusCommand,
  WebStopCommand,
  WebStartCommand,
} from "./resource";
import type {
  KgProjectsCommand,
  KgListCommand,
  KgNodeDetailCommand,
  KgChangeReportCommand,
  KgNodeConfirmCommand,
  KgNodeDiscardCommand,
  KgIndexStatusCommand,
  KgBootstrapCreateCommand,
  KgBootstrapProduceCommand,
  KgNodeUpdateCommand,
  KgNodeSupersedeCommand,
  KgBootstrapImpactCommand,
  KgGraphPurgeCommand,
  KgIndexDeleteCommand,
  KgHealthCommand,
  KgCandidatesListCommand,
  KgReviewCreateCommand,
  KgTriageCreateCommand,
  KgAutoAuditCommand,
  CodeReviewCreateCommand,
} from "./kg";
import type {
  WorkspaceGetCommand,
  WorkspaceOpenCommand,
  TaskListCommand,
  TaskDetailCommand,
  TaskArtifactsCommand,
  TaskSubscribeCommand,
  TaskUnsubscribeCommand,
  TaskPauseCommand,
  TaskResumeCommand,
  TaskCancelCommand,
  TaskRetryCommand,
  TaskDeleteCommand,
  DiffGetCommand,
} from "./task";
import type {
  McpServersListCommand,
  McpServersAddCommand,
  McpServersUpdateCommand,
  McpServersRemoveCommand,
  McpServersTestCommand,
  McpToolsListCommand,
} from "./mcp";
import type { SttStreamChunkCommand, SttStreamFinishCommand, SttStreamStartCommand, SttStreamStopCommand, SttTranscribeCommand } from "./stt";
import type {
  VoiceSubscribeCommand,
  VoiceSynthesizeCommand,
  VoiceSynthesizeStreamCommand,
  VoiceSynthesizeStopCommand,
  VoiceUnsubscribeCommand,
} from "./voice";
import type {
  StewardAskCommand,
  StewardConfirmCommand,
  StewardSubscribeCommand,
  StewardUnsubscribeCommand,
  StewardGetConfigCommand,
  StewardSetConfigCommand,
  StewardSetModelCommand,
  StewardHistoryCommand,
  StewardInterruptCommand,
  StewardJudgeStopIntentCommand,
  StewardCancelCommand,
  StewardMemoryListCommand,
  StewardMemoryAppendCommand,
  StewardMemoryUpdateCommand,
  StewardMemoryDeleteCommand,
  StewardMemoryPinCommand,
  StewardMemoryRestoreCommand,
  StewardActivityListCommand,
  StewardActivityClearCommand,
} from "./steward";
import type {
  SurfaceRegisterCommand,
  SurfaceUnregisterCommand,
  SurfaceEventCommand,
  SurfaceActionResultCommand,
} from "./surface";
import type {
  EmbeddingListCommand,
  EmbeddingSetCommand,
  EmbeddingDeleteCommand,
  EmbeddingSetDefaultCommand,
  EmbeddingVerifyCommand,
} from "./embedding";
import type {
  ProviderListCommand,
  ProviderSetCommand,
  ProviderDeleteCommand,
} from "./provider";

export type CommandEnvelope =
  | ChatSendCommand
  | ChatSteerCommand
  | ChatAbortCommand
  | SessionSubscribeCommand
  | SessionUnsubscribeCommand
  | AgentKillCommand
  | AgentSubscribeCommand
  | AgentUnsubscribeCommand
  | SessionListCommand
  | SessionLoadHistoryCommand
  | SessionInstanceChannelsCommand
  | SessionEntryImageCommand
  | SessionDeleteCommand
  | ModelSetCommand
  | ModelGetCommand
  | ModelCatalogCommand
  | ModelCatalogRefreshCommand
  | ModelSetDefaultCommand
  | ModelSetThinkingDefaultCommand
  | ModelGetDefaultCommand
  | ConfigSetCompactionCommand
  | ConfigGetCompactionCommand
  | ConfigGetImageCommand
  | ConfigSetImageCommand
  | ConfigSetSchedulingCommand
  | ConfigGetSchedulingCommand
  | ConfigSetPortCommand
  | ConfigGetPortCommand
  | ConfigSetSandboxCommand
  | ConfigGetSandboxCommand
  | ConfigGetProxyCommand
  | ConfigSetProxyCommand
  | ConfigSetKgCommand
  | ConfigGetKgCommand
  | ConfigSetSummaryCommand
  | ConfigGetSummaryCommand
  | ConfigSetVoiceModelsCommand
  | ConfigGetVoiceModelsCommand
  | ConfigSetImageGenCommand
  | ConfigGetImageGenCommand
  | ConfigVerifyImageGenCommand
  | AuthListCommand
  | AuthSetKeyCommand
  | AuthDeleteKeyCommand
  | AuthVerifyCommand
  | AuthLoginCommand
  | AuthRespondCommand
  | AuthCancelCommand
  | AuthLogoutCommand
  | TraceQueryCommand
  | AgentConfigListCommand
  | AgentConfigSetEnabledCommand
  | AgentBasePromptGetCommand
  | AgentSkillContentGetCommand
  | AgentSkillCreateCommand
  | AgentSkillRemoveCommand
  | AgentStewardProfileGetCommand
  | WebStatusCommand
  | WebStopCommand
  | WebStartCommand
  | ThinkingSetCommand
  | KgListCommand
  | KgNodeDetailCommand
  | KgChangeReportCommand
  | KgNodeConfirmCommand
  | KgNodeDiscardCommand
  | KgIndexStatusCommand
  | KgProjectsCommand
  | KgBootstrapCreateCommand
  | KgBootstrapProduceCommand
  | KgNodeUpdateCommand
  | KgNodeSupersedeCommand
  | KgBootstrapImpactCommand
  | KgGraphPurgeCommand
  | KgIndexDeleteCommand
  | KgHealthCommand
  | KgReviewCreateCommand
  | KgTriageCreateCommand
  | KgAutoAuditCommand
  | CodeReviewCreateCommand
  | KgCandidatesListCommand
  | WorkspaceGetCommand
  | WorkspaceOpenCommand
  | TaskListCommand
  | TaskDetailCommand
  | TaskArtifactsCommand
  | TaskSubscribeCommand
  | TaskUnsubscribeCommand
  | TaskPauseCommand
  | TaskResumeCommand
  | TaskCancelCommand
  | TaskRetryCommand
  | TaskDeleteCommand
  | DiffGetCommand
  | McpServersListCommand
  | McpServersAddCommand
  | McpServersUpdateCommand
  | McpServersRemoveCommand
  | McpServersTestCommand
  | McpToolsListCommand
  | SttTranscribeCommand
  | SttStreamStartCommand
  | SttStreamChunkCommand
  | SttStreamFinishCommand
  | SttStreamStopCommand
  | VoiceSynthesizeCommand
  | VoiceSynthesizeStreamCommand
  | VoiceSynthesizeStopCommand
  | VoiceSubscribeCommand
  | VoiceUnsubscribeCommand
  | StewardAskCommand
  | StewardConfirmCommand
  | StewardSubscribeCommand
  | StewardUnsubscribeCommand
  | StewardGetConfigCommand
  | StewardSetConfigCommand
  | StewardSetModelCommand
  | StewardHistoryCommand
  | StewardInterruptCommand
  | StewardJudgeStopIntentCommand
  | StewardCancelCommand
  | StewardMemoryListCommand
  | StewardMemoryAppendCommand
  | StewardMemoryUpdateCommand
  | StewardMemoryDeleteCommand
  | StewardMemoryPinCommand
  | StewardMemoryRestoreCommand
  | StewardActivityListCommand
  | StewardActivityClearCommand
  | SurfaceRegisterCommand
  | SurfaceUnregisterCommand
  | SurfaceEventCommand
  | SurfaceActionResultCommand
  | EmbeddingListCommand
  | EmbeddingSetCommand
  | EmbeddingDeleteCommand
  | EmbeddingSetDefaultCommand
  | EmbeddingVerifyCommand
  | ProviderListCommand
  | ProviderSetCommand
  | ProviderDeleteCommand
  | AskAnswerCommand;

/** 命令目录常量（运行时可用；与 CommandEnvelope 联合由测试双向一致性守护） */
export const COMMAND_TYPES = [
  "chat.send",
  "chat.steer",
  "chat.abort",
  "ask.answer",
  // 语音输入批（V1 云转写）：一次性音频转写（点对点回执）
  "stt.transcribe",
  // 流式转写批（V3b-1）：边说边转写（开流/音频块上行/正常收口/中止）
  "stt.stream.start",
  "stt.stream.chunk",
  "stt.stream.finish",
  "stt.stream.stop",
  // 语音播报批（V2 TTS）：一次性合成（试听）+ 连接级订阅闸门；
  // 流式 TTS 批（V3b-2）：单句流式合成 + 中止（管家回答边出边播）
  "voice.synthesize",
  "voice.synthesize.stream",
  "voice.synthesize.stop",
  "voice.subscribe",
  "voice.unsubscribe",
  // 文本管家批（V2.5）：对话（LLM 循环）+ 确认闸 + feed 订阅 + 设置面；
  // A1 工作记忆批 +steward.history（读/清同命令，回放链路）
  "steward.ask",
  "steward.confirm",
  "steward.subscribe",
  "steward.unsubscribe",
  "steward.get_config",
  "steward.set_config",
  // 管家临时换模（运行期化批：引擎内存直改不落 KV，引擎重建回落默认层）
  "steward.set_model",
  "steward.history",
  // B2 barge-in 批：在途轮打断（V3b-3 全双工触发面；无回执——事件面已够）
  "steward.interrupt",
  // Jev 停止意图判定单轨（停止词表退役批）：停止意图语义判定（零生成
  // token 分类判定——停止判定单源）；回执 steward.judge_stop_intent.result
  // （原始判定：stop/score/degraded——判不出携 degraded，fail-stop 归消费面）
  "steward.judge_stop_intent",
  // B1 两段式确认批：确认卡作废（无回执——放弃是本地即时收场，作废是
  // daemon 侧簿记同步，interrupt 同构先例）
  "steward.cancel",
  // 管家记忆 B2：长期记忆条目管理（读/人工新增/重嵌更新/行级删除）
  "steward.memory_list",
  "steward.memory_append",
  "steward.memory_update",
  "steward.memory_delete",
  // 遗忘机制批：置顶（永不淡忘永不 GC）+ 淡忘恢复（共用 memory_list.result 回执）
  "steward.memory_pin",
  "steward.memory_restore",
  // 管家活动账批 M3-d1：时间线查询 + 清理（共用 steward.activity.result 回执）
  "steward.activity.list",
  "steward.activity.clear",
  // 表面协议地基批（M0）：表面注册/注销/事件上行/动作回执（全局命令——
  // 信封省略 sessionId，E-84；上行 = 表面→daemon）
  "surface.register",
  "surface.unregister",
  "surface.event",
  "surface.action.result",
  // embedding 配置域（管家记忆 B2）：向量端点 CRUD + 连通测试（独立配置域，
  // 模型页向量 tab 消费；apiKey 只进不出）；批1 + set_default（全局默认
  // embedding 端点——全消费面 resolveDefault 单点）
  "embedding.list",
  "embedding.set",
  "embedding.delete",
  "embedding.set_default",
  "embedding.verify",
  "provider.list",
  "provider.set",
  "provider.delete",
  "session.subscribe",
  "session.unsubscribe",
  "agent.kill",
  "agent.subscribe",
  "agent.unsubscribe",
  "session.list",
  "session.loadHistory",
  "session.instanceChannels",
  "session.entryImage",
  "session.delete",
  "model.set",
  "model.get",
  "model.catalog",
  "model.catalog_refresh",
  "model.set_default",
  "model.set_thinking_default",
  "model.get_default",
  "config.set_compaction",
  "config.get_compaction",
  "config.set_scheduling",
  "config.get_scheduling",
  "config.set_port",
  "config.get_port",
  "config.set_image",
  "config.get_image",
  "config.set_sandbox",
  "config.get_sandbox",
  "config.set_proxy",
  "config.get_proxy",
  "config.set_kg",
  "config.get_kg",
  "config.set_summary",
  "config.get_summary",
  "config.set_voice_models",
  "config.get_voice_models",
  "config.set_imagegen",
  "config.get_imagegen",
  "config.verify_imagegen",
  "auth.list",
  "auth.set_key",
  "auth.delete_key",
  "auth.verify",
  // pi-ai 订阅登录批（§17.39）：登录流程发起/交互回填/中止/登出
  "auth.login",
  "auth.respond",
  "auth.cancel",
  "auth.logout",
  "trace.query",
  "agent.config.list",
  "agent.config.set_enabled",
  "agent.base_prompt.get",
  "agent.skill_content.get",
  "agent.skill.create",
  "agent.skill.remove",
  // 管家公民权批：管家只读档案读面（独立命令——不进 agent.config.list 五 kind 语义）
  "agent.steward_profile.get",
  "web.status",
  "web.stop",
  "web.start",
  "thinking.set",
  "kg.list",
  "kg.node.detail",
  "kg.change.report",
  "kg.node.confirm",
  "kg.node.discard",
  "kg.index.status",
  "kg.projects",
  "kg.bootstrap.create",
  "kg.bootstrap.produce",
  "kg.node.update",
  "kg.node.supersede",
  "kg.bootstrap.impact",
  "kg.graph.purge",
  "kg.index.delete",
  "kg.health",
  "kg.review.create",
  "kg.triage.create",
  "kg.auto.audit",
  "code.review.create",
  "kg.candidates.list",
  "workspace.get",
  "workspace.open",
  "task.list",
  "task.detail",
  "task.artifacts",
  "task.subscribe",
  "task.unsubscribe",
  "task.pause",
  "task.resume",
  "task.cancel",
  "task.retry",
  "task.delete",
  "diff.get",
  "mcp.servers.list",
  "mcp.servers.add",
  "mcp.servers.update",
  "mcp.servers.remove",
  "mcp.servers.test",
  "mcp.tools.list",
] as const;

export type CommandType = (typeof COMMAND_TYPES)[number];
