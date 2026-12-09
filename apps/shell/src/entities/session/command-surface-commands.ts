/**
 * 命令面注册表（COMMAND_SURFACE）——SessionContext 命令方法的唯一登记点。
 *
 * P2 体量门 ④ 轻拆批：自 command-surface.ts 机械迁出（零逻辑改动）。切分口径
 * = 「面的内容」与「面的装配」二分：本文件是命令面**内容**（键 = 方法名，值 =
 * deps → 实现 的工厂，按域分组）；装配（deps 契约 / 面类型派生 / 一次性构建）
 * 与订阅面注册表仍在 command-surface.ts。新增域命令 = 本表追加一条，公共 API
 * 面不变（command-surface.ts 原样 re-export COMMAND_SURFACE，消费方零感知）。
 *
 * 纪律：纯工厂模块——无 React / 无 IO（IO 全部经 deps 注入）；命令帧形状一律走
 * shared/api/commands 构造器（E-84 契约不改形状）；FSD 归属 entities/session
 * （TR-23）。
 */
import type {
  AgentBasePromptGetPayload,
  AgentSkillContentGetPayload,
  AuthCredentialType,
  AgentSkillCreatePayload,
  AgentSkillRemovePayload,
  AgentConfigSetEnabledPayload,
  CodeReviewCreatePayload,
  CommandEnvelope,
  EventEnvelope,
  McpServerInput,
  KgAutoAuditPayload,
  KgBootstrapCreatePayload,
  KgCandidatesListPayload,
  KgChangeReportPayload,
  KgGraphPurgePayload,
  KgHealthPayload,
  KgIndexDeletePayload,
  KgTriageCreatePayload,
  KgIndexStatusPayload,
  KgListPayload,
  KgNodeConfirmPayload,
  KgNodeDiscardPayload,
  KgNodeDetailPayload,
  KgReviewCreatePayload,
  TaskArtifactsPayload,
  TaskDetailPayload,
  TaskListPayload,
  TraceQueryPayload,
  DiffGetPayload,
  StewardSetConfigPayload,
  StewardAskSource,
  SurfaceDescriptor,
  SurfaceEventUplinkPayload,
  ProviderDeleteCommand,
  ProviderListCommand,
  ProviderSetCommand,
  ProviderSetPayload,
  ConfigSetImagePayload,
} from "@helix/protocol";
import {
  agentBasePromptGetCommand,
  sttStreamChunkCommand,
  sttStreamFinishCommand,
  sttStreamStartCommand,
  sttStreamStopCommand,
  sttTranscribeCommand,
  stewardAskCommand,
  stewardConfirmCommand,
  stewardGetConfigCommand,
  stewardHistoryCommand,
  stewardCancelCommand,
  stewardInterruptCommand,
  stewardJudgeStopIntentCommand,
  stewardMemoryAppendCommand,
  stewardMemoryDeleteCommand,
  stewardMemoryListCommand,
  stewardMemoryPinCommand,
  stewardMemoryRestoreCommand,
  stewardActivityListCommand,
  stewardActivityClearCommand,
  stewardMemoryUpdateCommand,
  stewardSetConfigCommand,
  stewardSetModelCommand,
  stewardSubscribeCommand,
  stewardUnsubscribeCommand,
  embeddingDeleteCommand,
  embeddingListCommand,
  embeddingSetCommand,
  embeddingSetDefaultCommand,
  embeddingVerifyCommand,
  providerDeleteCommand,
  providerListCommand,
  providerSetCommand,
  voiceSubscribeCommand,
  voiceSynthesizeCommand,
  voiceSynthesizeStopCommand,
  voiceSynthesizeStreamCommand,
  voiceUnsubscribeCommand,
  agentKillCommand,
  agentSkillContentGetCommand,
  agentSkillCreateCommand,
  agentSkillRemoveCommand,
  agentConfigListCommand,
  agentConfigSetEnabledCommand,
  agentSubscribeCommand,
  agentUnsubscribeCommand,
  authDeleteKeyCommand,
  authListCommand,
  authSetKeyCommand,
  authVerifyCommand,
  authLoginCommand,
  authRespondCommand,
  authCancelCommand,
  authLogoutCommand,
  askAnswerCommand,
  chatAbortCommand,
  chatSendCommand,
  chatSendDraftCommand,
  chatSteerCommand,
  codeReviewCreateCommand,
  agentStewardProfileGetCommand,
  configGetCompactionCommand,
  configGetImageCommand,
  configSetImageCommand,
  configSetCompactionCommand,
  configGetSchedulingCommand,
  configSetSchedulingCommand,
  configGetPortCommand,
  configGetSandboxCommand,
  configSetSandboxCommand,
  configGetProxyCommand,
  configSetProxyCommand,
  configGetSummaryCommand,
  configSetSummaryCommand,
  configGetKgCommand,
  configSetKgCommand,
  configGetVoiceModelsCommand,
  configGetImageGenCommand,
  configSetImageGenCommand,
  configVerifyImageGenCommand,
  configSetVoiceModelsCommand,
  configSetPortCommand,
  diffGetCommand,
  kgBootstrapCreateCommand,
  kgCandidatesListCommand,
  kgChangeReportCommand,
  kgAutoAuditCommand,
  kgGraphPurgeCommand,
  kgHealthCommand,
  kgIndexDeleteCommand,
  kgIndexStatusCommand,
  kgTriageCreateCommand,
  kgListCommand,
  kgNodeConfirmCommand,
  kgNodeDiscardCommand,
  kgNodeDetailCommand,
  kgProjectsCommand,
  kgReviewCreateCommand,
  modelCatalogCommand,
  modelCatalogRefreshCommand,
  modelGetDefaultCommand,
  modelSetCommand,
  modelSetDefaultCommand,
  modelSetThinkingDefaultCommand,
  sessionDeleteCommand,
  surfaceActionResultCommand,
  surfaceEventCommand,
  surfaceRegisterCommand,
  surfaceUnregisterCommand,
  sessionListCommand,
  sessionLoadHistoryCommand,
  sessionInstanceChannelsCommand,
  sessionEntryImageCommand,
  taskArtifactsCommand,
  taskCancelCommand,
  taskDeleteCommand,
  taskDetailCommand,
  taskListCommand,
  taskPauseCommand,
  taskResumeCommand,
  taskRetryCommand,
  taskSubscribeCommand,
  taskUnsubscribeCommand,
  thinkingSetCommand,
  traceQueryCommand,
  webStartCommand,
  webStopCommand,
  mcpServersAddCommand,
  mcpServersListCommand,
  mcpServersRemoveCommand,
  mcpServersTestCommand,
  mcpServersUpdateCommand,
  mcpToolsListCommand,
  workspaceGetCommand,
  workspaceOpenCommand,
} from "@/shared/api/commands";
import type { SessionAction, TopologyState } from "./model/state";
import { LOCAL_PREFIX } from "./model/state";
import { selectCanLoadEarlier } from "./model/topology";
import type { SubscriptionLedger } from "./model/subscription-ledger";
import type { CommandSurfaceDeps } from "./command-surface";

/** 命令面工厂形态：deps → 方法实现。 */
type CommandFactory = (deps: CommandSurfaceDeps) => (...args: never[]) => unknown;

/**
 * 命令面注册表（唯一登记点）：键 = SessionContextValue 方法名，值 = 工厂。
 * 按域分组（组注释标域）；新增域命令在本表追加一条即完成全部登记。
 */
export const COMMAND_SURFACE = {
  // ── 草稿 / 发送面 ─────────────────────────────────────────
  setDraft: ({ dispatch }) =>
    (text: string) => dispatch({ type: "ui/set-draft", text }),
  /** 提交输入：生成中自动转 steer（F(7).3），否则 chat.send（草稿 = draft:true 建会话）。
   *  T9（v0.10）：images 可选（base64 data URL，≤4 张）——仅 turn 模式透传
   *  chat.send；steer 带图非目标（生成中附件钮禁用，防御性忽略）。
   *  M9（#2.18，TR-84）：send 返回值必消费——先发出站帧，成功才 dispatch
   *  ui/send（清草稿 / steer echo）；conn=connected 但 socket 断线窗口内
   *  send=false → 草稿原样保留（恢复 = 未清）+ 返回 false（调用侧 err toast
   *  交代，deleteSession 先例）。
   *  turn-echo 批：turn 模式本地 echo——clientId 在 send **之前**生成（命令与
   *  echo 同源：chat.send.clientId = echo entry.id = `local:<seq>`），随命令
   *  上送并随 ui/send 携带；reducer 据此入 entries（发送即显示），daemon
   *  message.completed(user)/快照按 clientId 回带对账。 */
  submit: (deps) =>
    (raw: string, images?: string[]): boolean => {
      const text = raw.trim();
      if (!text) return false;
      const mode = deps.isGenerating() ? "steer" : "turn";
      const { sessionId } = deps.getTopology().active;
      let ok: boolean;
      let clientId: string | undefined;
      if (mode === "steer") {
        // 生成中注入：活跃会话信封（理论上必有会话；防御性缺省 = daemon 当前会话）
        ok = deps.send(chatSteerCommand(text, sessionId ?? undefined));
      } else if (sessionId === null) {
        // 草稿首条消息（契约 B §1.5）：无信封 sessionId + draft:true →
        // daemon 建聚合 + list_changed{created} + 订阅切换 + 新会话快照回推。
        // T3（bug4）：草稿所选模型（ui/set-draft-model 本地暂存）随首条上送；
        // 未选（空串）→ 不携带 model（daemon 用全局默认）。
        // P1 T4：草稿所选模式随首条上送；default 不带（协议缺省，减帧噪音）——
        // 构造器 chatSendDraftCommand 统一裁决
        const active = deps.getTopology().active;
        const draftModel = active.model;
        clientId = `${LOCAL_PREFIX}${active.nextLocalSeq}`;
        // mainAgent 绑定批：草稿所选主 agent 随首条上送（构造器裁决缺省不带）
        ok = deps.send(
          chatSendDraftCommand(
            text,
            draftModel === "" ? undefined : draftModel,
            images,
            active.mode,
            active.mainAgent,
            clientId,
          ),
        );
      } else {
        clientId = `${LOCAL_PREFIX}${deps.getTopology().active.nextLocalSeq}`;
        ok = deps.send(chatSendCommand(text, sessionId, images, clientId));
      }
      if (!ok) return false; // 未连接：草稿/附件未清，echo 未入坞——零静默丢消息
      deps.dispatch({ type: "ui/send", text, mode, ts: Date.now(), images, clientId });
      return true;
    },
  /** 图片附件入草稿（T9）：chips 预览数据源；≤4 上限预检在组件侧 */
  attachImages: ({ dispatch }) =>
    (images: string[]) => dispatch({ type: "ui/attach-images", images }),
  /** 移除第 index 张附件（T9；chips 移除钮） */
  removeAttachment: ({ dispatch }) =>
    (index: number) => dispatch({ type: "ui/remove-attachment", index }),
  /** sendError 一次性消费（零静默丢消息批：Composer toast 弹出后清位） */
  consumeSendError: ({ dispatch }) =>
    () => dispatch({ type: "ui/consume-send-error" }),

  /** 语音转写发送（语音输入批 V1）：音频 base64 data URL → stt.transcribe
   *  （信封 sessionId = 活跃会话——daemon P1 会话词汇表源；草稿态省略 =
   *  裸转写）。回执经 subscribeSttFrames 点对点消费；返回 false = 未连接
   *  （submit 同语义，零静默丢消息）。 */
  sendSttTranscribe: (deps) =>
    (audio: string, opts?: { language?: string; provider?: string }): boolean => {
      const { sessionId } = deps.getTopology().active;
      return deps.send(sttTranscribeCommand(audio, opts, sessionId ?? undefined));
    },

  // ── 流式转写面（V3b-1 stt.stream）────────────────────
  /** 开流（回执 stt.stream.started 两判别经 subscribeSttFrames 点对点消费；
   *  返回 false = 未连接——消费方静默降级非流式链路）。 */
  sendSttStreamStart: (deps) =>
    (opts?: { language?: string; provider?: string }): boolean => deps.send(sttStreamStartCommand(opts)),
  /** 音频块上行（base64 PCM 16k mono ~100ms；无 ack）。 */
  sendSttStreamChunk: (deps) => (audio: string): boolean => deps.send(sttStreamChunkCommand(audio)),
  /** 正常收口（终帧经 stt.stream.final）。 */
  sendSttStreamFinish: (deps) => (): boolean => deps.send(sttStreamFinishCommand()),
  /** 中止（不期终帧；面板卸载/废弃流）。 */
  sendSttStreamStop: (deps) => (): boolean => deps.send(sttStreamStopCommand()),

  // ── 语音播报面（语音播报批 V2 TTS）────────────────────
  /** 试听合成（全局命令；回执 voice.synthesize.result 点对点——设置页
   * 试听按钮消费；返回 false = 未连接）。 */
  sendVoiceSynthesize: (deps) =>
    (text: string, opts?: { voice?: string; language?: string }): boolean =>
      deps.send(voiceSynthesizeCommand(text, opts)),
  /** 播报订阅（连接级闸门登记 + 音色偏好上报；重连重放由 useVoiceBroadcast
   * 连接态 effect 驱动——daemon 不持跨连接订阅状态）。 */
  sendVoiceSubscribe: (deps) =>
    (voice?: string): boolean => deps.send(voiceSubscribeCommand(voice)),
  /** 播报退订（开关关时发送；断连自动等效）。 */
  sendVoiceUnsubscribe: (deps) =>
    (): boolean => deps.send(voiceUnsubscribeCommand()),

  // ── 流式 TTS 面（V3b-2 哑帧修复批：管家朗读流式优先接线）──
  /** 单句流式合成（全局命令；音频经 voice.synthesize.chunk/done/error 帧点对点
   *  回推无命令回执；返回 false = 未连接——消费方降级一次性回退链）。 */
  sendVoiceSynthesizeStream: (deps) =>
    (utterId: string, text: string, opts?: { voice?: string }): boolean =>
      deps.send(voiceSynthesizeStreamCommand(utterId, text, opts)),
  /** 中正在途流式合成（utterId 定向；省略 = 全部在途句；money 纪律零孤儿任务）。 */
  sendVoiceSynthesizeStop: (deps) =>
    (utterId?: string): boolean => deps.send(voiceSynthesizeStopCommand(utterId)),

  // ── 文本管家面（V2.5 steward）────────────────────────────
  /** 管家对话一轮（全局命令；回执 steward.ask.result 五判别经
   * subscribeStewardFrames 点对点消费；返回 false = 未连接）。 */
  sendStewardAsk: (deps) =>
    (text: string, source?: StewardAskSource): boolean => deps.send(stewardAskCommand(text, source)),
  /** 确认闸放行（actionId 单次消费；回执 steward.confirm.result）。 */
  sendStewardConfirm: (deps) =>
    (actionId: string): boolean => deps.send(stewardConfirmCommand(actionId)),
  /** 确认卡作废（B1 两段式确认批；无回执帧——放弃是本地即时收场，daemon 侧
   *  pending 簿记同步；返回 false = 未连接——作废尽力而为）。 */
  sendStewardCancel: (deps) =>
    (actionId: string): boolean => deps.send(stewardCancelCommand(actionId)),
  /** feed 订阅（连接级闸门登记；面板开时发送，重连重放由 useSteward 驱动）。 */
  sendStewardSubscribe: (deps) =>
    (): boolean => deps.send(stewardSubscribeCommand()),
  /** feed 退订（面板关时发送；断连自动等效）。 */
  sendStewardUnsubscribe: (deps) =>
    (): boolean => deps.send(stewardUnsubscribeCommand()),
  /** 设置读面（回执 steward.config.result）。 */
  sendStewardGetConfig: (deps) =>
    (): boolean => deps.send(stewardGetConfigCommand()),
  /** 设置写面（槽位均可选——含任务总结组（独立槽位批 {enabled?,model?}，
   *   model 空串 = 清空）与记忆组（管家记忆 B2 瘦身形态 {enabled?,endpointId?}
   *   + B4a judgeEndpointId）；回执 steward.config.result 新态；参数类型
   *   = 协议 SoT 载荷（TR-159 白名单坑型治本——不再本地重写一份漂移）。 */
  sendStewardSetConfig: (deps) =>
    (patch: StewardSetConfigPayload): boolean => deps.send(stewardSetConfigCommand(patch)),
  /** 管家临时换模（运行期化批；回执 steward.config.result 新态双位；
   *  引擎内存直改不落 KV——对话周期内有效，引擎重建回落默认层；返回
   *  false = 未连接）。 */
  sendStewardSetModel: (deps) =>
    (payload: import("@helix/protocol").StewardSetModelPayload): boolean =>
      deps.send(stewardSetModelCommand(payload)),
  /** 工作记忆读/清（A1 批：回执 steward.history.result 回放同源；clear=true
   *  新对话三处同清）。 */
  sendStewardHistory: (deps) =>
    (clear?: boolean): boolean => deps.send(stewardHistoryCommand(clear)),
  /** 在途轮打断（B2 barge-in 批；批 3b 增 scope——缺省 current 轻停，all =
   *  语音停止判定全停；daemon abortInFlight/interruptAll 幂等；无回执——事件面
   *  loop.run.interrupted + ask 终态已够；返回 false = 未连接）。 */
  sendStewardInterrupt: (deps) =>
    (reason?: string, scope?: "current" | "all"): boolean =>
      deps.send(stewardInterruptCommand(reason, scope)),
  /** 停止意图判定（Jev 单轨——停止词表退役批；回执
   *  steward.judge_stop_intent.result 点对点；返回 false = 未连接——消费方
   *  按「判不出」语义收口（打断链 fail-stop）。 */
  sendStewardJudgeStopIntent: (deps) =>
    (text: string): boolean => deps.send(stewardJudgeStopIntentCommand(text)),

  // ── surface 面（M0 表面协议地基批）：注册/事件上行/动作回执 ─────────
  /** 表面自述注册（连接就绪恒发——navigate 收编不依赖感知开关；重连重放
   *  由 useShellSurface conn 迁移驱动；回执 surface.registered 点对点）。 */
  sendSurfaceRegister: (deps) =>
    (descriptor: SurfaceDescriptor): boolean => deps.send(surfaceRegisterCommand(descriptor)),
  /** 表面注销（对称语义；断连自动等效）。 */
  sendSurfaceUnregister: (deps) =>
    (): boolean => deps.send(surfaceUnregisterCommand()),
  /** 页面级事件上行（感知开关默认 off——off 时 useShellSurface 不调用本面；
   *  payload 类型 = 协议 SoT 上行载荷）。 */
  sendSurfaceEvent: (deps) =>
    (event: SurfaceEventUplinkPayload): boolean => deps.send(surfaceEventCommand(event)),
  /** 动作执行回执（D7-1 seq 对账——toast 呈现即回；返回 false = 未连接）。 */
  sendSurfaceActionResult: (deps) =>
    (seq: number, ok: boolean, detail?: string): boolean =>
      deps.send(surfaceActionResultCommand(seq, ok, detail)),
  // ── 管家记忆 B2：长期记忆条目管理四命令（回执 steward.memory_list.result
  //    四命令共用——写后即回新清单）────────────────────────────
  /** 条目读面（记忆页列表数据源）。 */
  sendStewardMemoryList: (deps) =>
    (): boolean => deps.send(stewardMemoryListCommand()),
  /** 人工新增（embed 入库；kind 缺省 fact；domain 业务领域可选；projectScope
   *  = 项目名显式通道（domain=project 配对））。 */
  sendStewardMemoryAppend: (deps) =>
    (text: string, kind?: "fact" | "preference", domain?: import("@helix/protocol").StewardMemoryDomain, projectScope?: string): boolean =>
      deps.send(stewardMemoryAppendCommand(text, kind, domain, projectScope)),
  /** 条目文本更新（重嵌）。 */
  sendStewardMemoryUpdate: (deps) =>
    (id: number, text: string): boolean => deps.send(stewardMemoryUpdateCommand(id, text)),
  /** 行级删除。 */
  sendStewardMemoryDelete: (deps) =>
    (id: number): boolean => deps.send(stewardMemoryDeleteCommand(id)),
  /** 置顶切换（遗忘机制批：置顶永不淡忘永不 GC；置顶隐含解除淡忘浮顶）。 */
  sendStewardMemoryPin: (deps) =>
    (id: number, pinned: boolean): boolean => deps.send(stewardMemoryPinCommand(id, pinned)),
  /** 淡忘条目恢复（遗忘机制批；active 条目幂等 no-op）。 */
  sendStewardMemoryRestore: (deps) =>
    (id: number): boolean => deps.send(stewardMemoryRestoreCommand(id)),
  // ── 管家活动账（M3-d1 感知兑现批）：时间线页数据源（回执
  //    steward.activity.result 两命令共用；实时帧 steward.activity 经
  //    subscribeStewardFrames 消费）─────────────────────────
  /** 活动账时间窗查询（range 缺省 today；返回 false = 未连接）。 */
  sendStewardActivityList: (deps) =>
    (range?: import("@helix/protocol").StewardActivityRange, limit?: number): boolean =>
      deps.send(stewardActivityListCommand(range, limit)),
  /** 活动账清理（回执空窗新态；幂等）。 */
  sendStewardActivityClear: (deps) =>
    (): boolean => deps.send(stewardActivityClearCommand()),
  // ── embedding 配置域（管家记忆 B2）：端点 CRUD + 连通测试（模型页向量
  //    tab / 管家记忆区下拉数据源）──────────────────────────────
  /** 端点清单读面（回执 embedding.list.result）。 */
  sendEmbeddingList: (deps) =>
    (): boolean => deps.send(embeddingListCommand()),
  /** 端点新增/更新（回执 embedding.list.result 新清单；kind 可选——
   *  classifier = 分类判官端点；variant 可选——classifier 专用，
   *  "pi-ai" 目录通道 baseUrl 免填，缺席 = jev 直连）。 */
  sendEmbeddingSet: (deps) =>
    (payload: {
      id?: string;
      name: string;
      baseUrl?: string;
      apiKey?: string;
      model: string;
      kind?: "embedding" | "classifier";
      variant?: string;
    }): boolean => deps.send(embeddingSetCommand(payload)),
  /** 端点删除（回执 embedding.list.result 新清单）。 */
  sendEmbeddingDelete: (deps) =>
    (id: string): boolean => deps.send(embeddingDeleteCommand(id)),
  /** 设为全局默认端点（批1 向量默认；D1 泛化 kind——缺省 embedding，
   *  "classifier" = 默认分类端点；单选语义——写 embedding.defaultEndpointId /
   *  classifier.defaultEndpointId；校验三拒（不存在/kind 不吻合/未 verify）→
   *  error 帧；回执清单刷新）。 */
  sendEmbeddingSetDefault: (deps) =>
    (id: string, kind?: "embedding" | "classifier"): boolean => deps.send(embeddingSetDefaultCommand(id, kind)),
  /** 连通测试（回执 embedding.verify.result 两判别，id 回携）。 */
  sendEmbeddingVerify: (deps) =>
    (id: string): boolean => deps.send(embeddingVerifyCommand(id)),

  // ── 三方平台域（三方平台批）：自定义 OpenAI 兼容平台 CRUD（模型页
  //    三方平台 tab）──────────────────────────────────────
  /** 平台清单读面（回执 provider.list.result）。 */
  sendProviderList: (deps) =>
    (): boolean => deps.send(providerListCommand()),
  /** 平台新增/更新（按 id upsert；回执 provider.list.result 新清单）。 */
  sendProviderSet: (deps) =>
    (payload: ProviderSetPayload): boolean => deps.send(providerSetCommand(payload)),
  /** 平台删除（回执 provider.list.result 新清单）。 */
  sendProviderDelete: (deps) =>
    (id: string): boolean => deps.send(providerDeleteCommand(id)),
  /** 无条件重拉目录快照（三方平台批 V2 修复：provider.set/delete 后 daemon
   *  目录即时更新，但 shell 的 mc.catalog 缓存不失效——模型清单/上下文窗口
   *  等目录面改动后 P-3 菜单与设置页显示旧值。由 provider.list.result 回执
   *  回调消费（结果帧驱动，与 requestModelConfig 的 catalog===null 首进锁存
   *  互补；model.catalog 回执不会再触发 provider 拉取，链路无环无自激——
   *  TR-169 守卫纪律核对）。 */
  pullModelCatalog: (deps) =>
    (): boolean => deps.send(modelCatalogCommand()),

  // ── 连接 / 会话生命周期面 ─────────────────────────────────
  /** 失败卡「重试连接」（仅 error 态有意义；SM-2 手动重试路径） */
  retry: (deps) =>
    () => {
      deps.dispatch({ type: "conn/manual-retry" });
      deps.retryConnection();
    },
  /** 中断当前生成（chat.abort 信封 sessionId；T3.2 停止按钮消费） */
  abort: (deps) =>
    () => {
      const { sessionId } = deps.getTopology().active;
      if (sessionId !== null) deps.send(chatAbortCommand(sessionId));
    },
  /** 提权申请裁决（permission_request 批：问答卡批准/拒绝按钮消费；
   *  ask.answer 信封 sessionId = 活跃会话——daemon 按信封路由单 pending 槽。
   *  不乐观清卡：resolved 帧必达收口（daemon settle 唯一通道）；双击安全
   * （daemon 侧幂等容忍已终态静默吞）。 */
  answerAsk: (deps) =>
    (askId: string, approved: boolean) => {
      const { sessionId } = deps.getTopology().active;
      if (sessionId !== null) deps.send(askAnswerCommand(askId, approved, sessionId));
    },
  /** 切换会话（unsubscribe 旧 + subscribe 新 + 尾窗重建 loading→success） */
  switchSession: (deps) =>
    (sessionId: string) => {
      const prev = deps.getTopology().active.sessionId;
      if (prev === sessionId) return;
      // v0.3 先升后降（契约 §2.3 / Q-2b③）：subscribe(new, full) 立即发；旧活跃
      // 降档 subscribe(old, monitor) 挂起至 ack（session.snapshot 帧到达，见
      // provider onFrame 快照分支）——瞬时双 full 窗口内旧会话帧不丢。subscribe
      // 触发 daemon 重推目标全量快照（尾窗）→ loading 骨架转 success（P-1s）
      for (const cmd of deps.getLedger().switchTo(sessionId)) {
        deps.send(cmd);
      }
      deps.dispatch({ type: "session/switch-started", sessionId });
    },
  /** 新建草稿（F(1.2).1）：unsubscribe 旧会话 + 活跃 store 置草稿态（零建会话
   *  帧——首条消息发送时才 chat.send{draft:true}）；旧会话转后台照常执行 */
  newDraft: (deps) =>
    () => {
      const prev = deps.getTopology().active.sessionId;
      if (prev === null) return; // 已在草稿：原样（无帧无动作）
      // 旧活跃即降 monitor（v0.3：后台照跑 + 未读徽标语义；取代旧 unsubscribe）
      for (const cmd of deps.getLedger().newDraft()) {
        deps.send(cmd);
      }
      deps.dispatch({ type: "session/new-draft" });
    },
  /** 草稿模式切换（P1 T4；D3/D4 唯一写入口）：纯前端零 daemon 交互——
   *  ui/set-draft-mode 本地置 mode + 丢弃 draft model/thinking 暂存；
   *  mode 随首条 chat.send{draft:true, mode} 上送，建会话后快照收权锁定 */
  setDraftMode: ({ dispatch }) =>
    (mode: string) => dispatch({ type: "ui/set-draft-mode", mode }),
  /** 草稿主 agent 切换（mainAgent 绑定批；set-draft-mode 同构）：纯前端零
   *  daemon 交互——ui/set-draft-main-agent 本地置 mainAgent + 丢弃 draft
   *  model/thinking 暂存；随首条 chat.send{draft:true, mainAgent} 上送，
   *  建会话后快照收权锁定（冷恢复沿用） */
  setDraftMainAgent: ({ dispatch }) =>
    (mainAgent: string) => dispatch({ type: "ui/set-draft-main-agent", mainAgent }),
  /** 删除会话（F(1.2).4）：发 session.delete（daemon 取消全部执行 → 删库 →
   *  list_changed{deleted}）；**先 send 后改**（submit/steerInstance 同式
   *  TR-168）——帧未发出（false）则本地零改动，调用侧 toast 结果驱动失败交代。
   *  返回 send 结果（M51）。 */
  deleteSession: (deps) =>
    (sessionId: string): boolean => {
      // send 先行：false = 断线窗口帧未发出——此时若已切草稿，用户看到空态而
      // 会话并未删除、订阅簿记活跃位也已清空（视图/簿记与 daemon 现实分叉）
      if (deps.send(sessionDeleteCommand(sessionId)) === false) return false;
      // daemon 顺序：取消全部执行 → 删库 → list_changed{deleted}（前端零权威：
      // 卡片移除由事件驱动）；删的是活跃会话 → 本地切草稿态（原型 F(1.2).4：
      // 视图即转空态，不等事件）
      if (deps.getTopology().active.sessionId === sessionId) {
        deps.getLedger().dropActive(); // 订阅簿记活跃位置零（退订归 deleted 帧驱动）
        deps.dispatch({ type: "session/new-draft" });
      }
      return true;
    },
  /** 滚动到顶加载更早历史（selectCanLoadEarlier 门控；发 session.loadHistory） */
  loadEarlierHistory: (deps) =>
    () => {
      const active = deps.getTopology().active;
      if (!selectCanLoadEarlier(active)) return; // hasMore=false 禁用 / 在途去重
      const cursor = active.history.nextCursor;
      if (cursor === null || active.sessionId === null) return;
      deps.send(sessionLoadHistoryCommand(active.sessionId, cursor));
      deps.dispatch({ type: "ui/load-earlier" });
    },
  /** 拉取会话清单（session.list 全局命令；结果 = session.list.result 点对点回推） */
  requestSessionList: (deps) =>
    () => {
      deps.send(sessionListCommand());
    },

  /** 按需拉原图（图片下行三级管线批）：lightbox 打开时发 session.entryImage，回执
   *  经 entry-image 消费者落 originalImages 槽；sessionId = 当前活跃会话。 */
  requestOriginalImage: (deps) =>
    (entryId: string, index: number) => {
      const sessionId = deps.getTopology().active.sessionId;
      if (sessionId === null) return;
      deps.send(sessionEntryImageCommand(sessionId, entryId, index));
    },
  /** 原图槽释放（lightbox 关闭 / 翻页离开当前张）：原图生命周期 = 该张的放大查看期。 */
  releaseOriginalImage: (deps) =>
    (entryId: string, index: number) => {
      deps.dispatch({ type: "ui/release-original-image", entryId, index });
    },

  // ── toast 消费面 ─────────────────────────────────────────
  consumeRestoreToast: ({ dispatch }) =>
    () => dispatch({ type: "ui/consume-restore-toast" }),
  /** spawn 秒回 toast 消费（ChatPage 渲染后置空；F1.5，v0.1） */
  consumeSpawnToast: ({ dispatch }) =>
    () => dispatch({ type: "ui/consume-spawn-toast" }),
  /** kill toast 消费（ChatPage 渲染后置空；agent.killed 终止链末端，T4.3） */
  consumeKillToast: ({ dispatch }) =>
    () => dispatch({ type: "ui/consume-kill-toast" }),

  // ── 实例面（agent.kill/subscribe/unsubscribe + 抽屉定向 steer）──
  /** agent.kill 命令（抽屉两步确认后发送；终态回流经 agent.killed 事件，契约 §4） */
  killInstance: (deps) =>
    (agentId: string) => sendAgentCommand(deps, "agent.kill", agentId),
  /** agent.subscribe（抽屉打开；v0.1 通路语义，契约 §8-1） */
  subscribeInstance: (deps) =>
    (agentId: string) => sendAgentCommand(deps, "agent.subscribe", agentId),
  /** 实例通道全量拉取（channels 惰性化批）：快照只带预览条，抽屉打开时
   *  拉首页全量回填（回执 session.instanceChannels.result → consumers/
   *  instance-history 重建 channel 列表）。游标缺省 = 首页；草稿态无
   *  会话上下文零帧（抽屉不处于草稿，防御分支）。 */
  requestInstanceChannels: (deps) =>
    (agentId: string) => {
      const { sessionId } = deps.getTopology().active;
      if (sessionId === null) return;
      deps.send(sessionInstanceChannelsCommand(sessionId, agentId));
    },
  /** agent.unsubscribe（抽屉关闭/换订） */
  unsubscribeInstance: (deps) =>
    (agentId: string) => sendAgentCommand(deps, "agent.unsubscribe", agentId),
  /** 抽屉定向 steer（CL-3 F(3.3).3，契约 v0.3 §3.3）：chat.steer 携带
   *  instanceId 定向寻址 + 本地 echo 双投影（主轴细条 + 实例 channel 标记）；
   *  发送即清空无阻塞态——失败回执（connection.error）走既有错误提示通道 */
  steerInstance: (deps) =>
    (raw: string, instanceId: string): boolean => {
      // 先 send 后 echo（code-review M，TR-168——M9 submit 同定式）：未发出
      // 零本地 echo（幽灵回显永久残留直至下次快照）；失败回执（connection.error）
      // 走既有错误提示通道。草稿无会话上下文 = 零帧零动作（抽屉在正常流中
      // 不会处于草稿态，防御分支）
      const text = raw.trim();
      if (text === "") return false;
      const { sessionId } = deps.getTopology().active;
      if (sessionId === null) return false;
      const ok = deps.send(chatSteerCommand(text, sessionId, instanceId));
      if (!ok) return false;
      deps.dispatch({ type: "ui/steer-instance", text, instanceId, ts: Date.now() });
      return true;
    },

  // ── model / auth 命令面板（契约 C；T3.3 P-3/P-4）──
  // 命令发送同刻 dispatch started action（in-flight 锁定 + 乐观面；结果帧
  // 到达由 model-config 消费者接管）
  /** 会话模型运行期切换（P-3 选中即切 / 重置为默认；下一 turn 生效）。
   *  返回值（code-review 族A，TR-168）：send 返回值透传（false=未发出）；
   *  草稿本地暂存恒 true。 */
  setSessionModel: (deps) =>
    (model: string): boolean => {
      const { sessionId } = deps.getTopology().active;
      if (sessionId === null) {
        // 草稿无会话上下文（T3，bug4）：本地暂存（ui/set-draft-model）——
        // 徽标即时反映，随首条 chat.send{draft:true, model} 上送生效
        deps.dispatch({ type: "ui/set-draft-model", model });
        return true;
      }
      return deps.send(modelSetCommand(model, sessionId));
    },
  /** 会话 thinking 档覆盖（thinking 批①，T2.1 P-1 滑块选档；下一 turn 生效；
   *  草稿态本地暂存——draft-model 先例对齐，快照建会话后补发 thinking.set）。
   *  返回值（TR-168，code-review 低危组11）：send 返回值透传（false=未发出，
   *  调用方 err toast 交代）；草稿本地暂存恒 true。 */
  setSessionThinking: (deps) =>
    (level: string): boolean => {
      // 仿 setSessionModel 三段先例——命令发送（thinkingSetCommand 信封
      // sessionId）+ 草稿本地暂存（ui/set-draft-thinking；chat.send 零字段 →
      // 转正补发见 provider onFrame 快照分支）+ 生效回执 thinking.changed
      // 广播消费（consumers/thinking-level.ts）
      const { sessionId } = deps.getTopology().active;
      if (sessionId === null) {
        deps.dispatch({ type: "ui/set-draft-thinking", level });
        return true;
      }
      return deps.send(thinkingSetCommand(level, sessionId));
    },
  /** 目录 + 全局默认拉取（P-3 打开 / P-4 进入；未请求态才发，重复打开零重发）。 */
  requestModelConfig: (deps) =>
    () => {
      const mc = deps.getTopology().modelConfig;
      if (mc.catalog === null) deps.send(modelCatalogCommand());
      if (mc.defaultModel === "") deps.send(modelGetDefaultCommand());
    },
  /** provider 凭据清单拉取（P-4 进入；auth.list 全局命令）。 */
  requestAuthList: (deps) =>
    () => {
      deps.send(authListCommand());
    },
  /** 目录强制刷新（P-4 刷新按钮；绕过 4h 缓存）。send 失败（未连接）即回滚
   *  in-flight + 返回 false（TR-84：调用侧 err toast 交代）。 */
  refreshModelCatalog: (deps) =>
    (): boolean => {
      if (deps.getTopology().modelConfig.catalogRefreshing) return true; // 在途去重
      deps.dispatch({ type: "model/catalog-refresh-started" });
      const ok = deps.send(modelCatalogRefreshCommand());
      if (!ok) deps.dispatch({ type: "model/catalog-refresh-aborted" });
      return ok;
    },
  /** 全局默认写入（P-4 选择器；乐观更新 + 回执锁定）。send 失败回滚乐观值
   *  （恢复发送前旧默认）+ 清锁定 + 返回 false。 */
  setDefaultModel: (deps) =>
    (model: string): boolean => {
      const prev = deps.getTopology().modelConfig.defaultModel;
      deps.dispatch({ type: "model/set-default-started", model }); // 乐观更新（选择器即时反映）
      const ok = deps.send(modelSetDefaultCommand(model));
      if (!ok) deps.dispatch({ type: "model/set-default-aborted", model: prev });
      return ok;
    },
  /** R7：全局默认推理强度（null = 清除）。send 消费 + aborted 回滚
   *  （code-review M，TR-168——setDefaultModel 先例；断连窗口乐观值
   *  不残留成假反馈）。 */
  setThinkingDefault: (deps) =>
    (level: string | null): boolean => {
      // R7 全局兜底批：null = 清除回未配置态
      const prev = deps.getTopology().modelConfig.defaultThinking;
      deps.dispatch({ type: "model/set-thinking-default-started", level });
      const ok = deps.send(modelSetThinkingDefaultCommand(level));
      if (!ok) deps.dispatch({ type: "model/set-thinking-default-aborted", level: prev });
      return ok;
    },
  /** 压缩参数拉取（通用配置分区进入；未请求态才发）。 */
  requestCompactionConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.compaction === null) {
        deps.send(configGetCompactionCommand());
      }
    },
  /** 图片压缩配置拉取（通用配置分区进入；未请求态才发；图片治理批）。 */
  requestImageConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.image === null) {
        deps.send(configGetImageCommand());
      }
    },
  /** 图片压缩开关写入（通用配置分区；result 帧驱动更新，无乐观更新；运行期即热；部分更新只提交开关位）。 */
  setImageConfig: (deps) =>
    (downscaleEnabled: boolean): boolean => deps.send(configSetImageCommand({ downscaleEnabled })),
  /** 图片治理数值配置写入（历史图衰减轮数 / 冷恢复重锚张数；部分更新——未提交字段 daemon 保持现值）。 */
  setImageConfigPatch: (deps) =>
    (patch: ConfigSetImagePayload): boolean => deps.send(configSetImageCommand(patch)),
  /** 压缩参数写入（通用配置分区；result 帧驱动更新，无乐观更新）。send 返回值透传（code-review H8：false = 未发出，submit 面消费不置在途）。 */
  setCompactionConfig: (deps) =>
    (reserveTokens: number, keepRecentTokens: number): boolean =>
      deps.send(configSetCompactionCommand(reserveTokens, keepRecentTokens)),
  /** 调度预算拉取（通用配置分区进入；未请求态才发；config 瘦身批）。 */
  requestSchedulingConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.scheduling === null) {
        deps.send(configGetSchedulingCommand());
      }
    },
  /** 调度预算写入（下一次预算判定即生效，无需重启）。send 返回值透传（code-review H8）。 */
  setSchedulingConfig: (deps) =>
    (maxConcurrent: number, maxQueued: number): boolean =>
      deps.send(configSetSchedulingCommand(maxConcurrent, maxQueued)),
  /** 端口配置拉取（通用配置分区进入；未请求态才发；config 瘦身批）。 */
  requestPortConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.port === null) {
        deps.send(configGetPortCommand());
      }
    },
  /** 端口写入（下次启动生效；argv --port 本次运行优先）。send 返回值透传（code-review H8）。 */
  setPortConfig: (deps) =>
    (port: number): boolean => deps.send(configSetPortCommand(port)),
  /** 沙箱开关拉取（通用配置分区进入；未请求态才发；沙箱开关批）。 */
  requestSandboxConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.sandbox === null) {
        deps.send(configGetSandboxCommand());
      }
    },
  /** 沙箱配置写入（enabled/extraRoots 新会话/新任务生效——装配期定格，无热切换；autoApprove 立即生效）。
   * 部分更新语义：enabled/extraRoots/autoApprove 任选至少一项。send 返回值透传（code-review H8）。 */
  setSandboxConfig: (deps) =>
    (patch: { enabled?: boolean; extraRoots?: string[]; autoApprove?: boolean }): boolean => deps.send(configSetSandboxCommand(patch)),
  /** 网络代理拉取（通用配置分区进入；未请求态才发；网络代理批）。 */
  requestProxyConfig: (deps) =>
    (force = false): boolean => {
      if (force || deps.getTopology().modelConfig.proxy === null) {
        return deps.send(configGetProxyCommand());
      }
      return true;
    },
  /** 网络代理写入（保存后下一次出站请求生效，无需重启）。
   *  部分更新语义：enabled/url 任选至少一项，未携带项保留现值——启用时由调用侧
   *  原子带上当前地址（{enabled:true,url}）。send 返回值透传（TR-84：不吞）。 */
  setProxyConfig: (deps) =>
    (patch: { enabled?: boolean; url?: string }): boolean => {
      deps.dispatch({ type: "model/proxy-save-started" });
      const ok = deps.send(configSetProxyCommand(patch));
      if (ok === false) deps.dispatch({ type: "model/proxy-save-aborted" });
      return ok;
    },
  /** 总结配置拉取（通用配置分区进入；未请求态才发；总结器独立化批①）。 */
  requestSummaryConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.summary === null) {
        deps.send(configGetSummaryCommand());
      }
    },
  /** 总结配置写入（运行期即热——下一次锚点按新配置执行）。
   *  部分更新语义：携带项写入，未携带项保留现值。send 返回值透传（code-review H8）。 */
  setSummaryConfig: (deps) =>
    (patch: {
      enabled?: boolean;
      everyTurns?: number;
      model?: string | null;
      task?: { enabled?: boolean; model?: string | null };
    }): boolean => deps.send(configSetSummaryCommand(patch)),
  /** 知识库配置拉取（通用配置分区进入；未请求态才发；批2 WP-C「知识库」配置组）。 */
  requestKgConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.kg === null) {
        deps.send(configGetKgCommand());
      }
    },
  /** 查重阈值写入（运行期即热——下一次建点查重按新阈值执行）。
   *  部分更新语义：携带项写入，未携带项保留现值。send 返回值透传（code-review H8）。 */
  setKgConfig: (deps) =>
    (patch: { similarityWarn?: number; similarityDup?: number }): boolean => deps.send(configSetKgCommand(patch)),
  /** 生图渠道配置拉取（生图设置分区进入；未请求态才发；多渠道生图批 v1）。 */
  requestImageGenConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.imageGen === null) {
        deps.send(configGetImageGenCommand());
      }
    },
  /** 生图渠道配置写入（运行期即热——下一次生图即用新值）。
   *  部分更新语义：携带项写入；空串 = 回落自动/渠道内置默认。send 返回值透传。 */
  setImageGenConfig: (deps) =>
    (patch: { defaultChannel?: string; openaiModel?: string; googleModel?: string }): boolean =>
      deps.send(configSetImageGenCommand(patch)),
  /** 生图渠道连通验证 + 模型清单拉取（免费探活；凭证派生批 v2——结果帧驱动
   *  topology.modelConfig.imageGenVerify，发现清单同步刷 discovered）。 */
  verifyImageGen: (deps) =>
    (channel: string): boolean =>
      deps.send(configVerifyImageGenCommand({ channel })),
  /** ASR/TTS 模型配置拉取（语音设置分区进入；未请求态才发；模型配置接入 P0）。 */
  requestVoiceModelConfig: (deps) =>
    () => {
      if (deps.getTopology().modelConfig.voiceModels === null) {
        deps.send(configGetVoiceModelsCommand());
      }
    },
  /** ASR/TTS 模型配置写入（运行期即热——下一次语音调用即用新模型）。
   *  部分更新语义：携带项写入；字段空串 = 回落默认值。send 返回值透传。 */
  setVoiceModelConfig: (deps) =>
    (patch: {
      sttModel?: string;
      sttSiliconflowModel?: string;
      sttRealtimeModel?: string;
      ttsModel?: string;
      ttsStreamModel?: string;
    }): boolean => deps.send(configSetVoiceModelsCommand(patch)),
  /** 连通验证（P-4 测试连通；started 先清旧态）。send 失败清 in-flight +
   *  恢复发送前凭据条目 + 返回 false。 */
  verifyProvider: (deps) =>
    (providerId: string): boolean => {
      const prev = deps.getTopology().modelConfig.auth[providerId];
      deps.dispatch({ type: "model/verify-started", providerId }); // 先清旧态置 verifying
      const ok = deps.send(authVerifyCommand(providerId));
      if (!ok) deps.dispatch({ type: "model/verify-aborted", providerId, prev });
      return ok;
    },
  /** key 保存（P-4 弹层；写 ~/.helix/auth.json）。send 失败清 in-flight + 返回 false。 */
  setProviderKey: (deps) =>
    (providerId: string, apiKey: string): boolean => {
      deps.dispatch({ type: "model/set-key-started", providerId });
      const ok = deps.send(authSetKeyCommand(providerId, apiKey));
      if (!ok) deps.dispatch({ type: "model/set-key-aborted" });
      return ok;
    },
  /** key 删除（P-4 两段式二击；回执后转未配置）。send 失败清 in-flight + 返回 false。 */
  deleteProviderKey: (deps) =>
    (providerId: string): boolean => {
      deps.dispatch({ type: "model/delete-key-started", providerId });
      const ok = deps.send(authDeleteKeyCommand(providerId));
      if (!ok) deps.dispatch({ type: "model/delete-key-aborted" });
      return ok;
    },
  /** 订阅登录发起（P-4 订阅登录按钮；auth.login）。单登录卡不变式：已有流时拒绝。
   *  send 失败收口登录卡 + 返回 false。 */
  loginProvider: (deps) =>
    (providerId: string, loginType: AuthCredentialType = "oauth"): boolean => {
      if (deps.getTopology().modelConfig.login !== null) return false;
      deps.dispatch({ type: "model/login-started", providerId, loginType });
      const ok = deps.send(authLoginCommand(providerId, loginType));
      if (!ok) deps.dispatch({ type: "model/login-aborted" });
      return ok;
    },
  /** 登录交互 prompt 回填（auth.respond；零回执——后续 auth.prompt/login.result 驱动）。 */
  respondLogin: (deps) =>
    (requestId: string, value: string): boolean => deps.send(authRespondCommand(requestId, value)),
  /** 登录中止（auth.cancel；零回执——终态经 auth.login 的 connection.error 收口）。 */
  cancelLogin: (deps) =>
    (providerId: string): boolean => deps.send(authCancelCommand(providerId)),
  /** 登出发起（auth.logout；auth.logout.result 收口 + auth.changed 同步凭据行）。
   *  send 失败清 in-flight + 返回 false。 */
  logoutProvider: (deps) =>
    (providerId: string): boolean => {
      if (deps.getTopology().modelConfig.logoutInflight !== null) return false;
      deps.dispatch({ type: "model/logout-started", providerId });
      const ok = deps.send(authLogoutCommand(providerId));
      if (!ok) deps.dispatch({ type: "model/logout-aborted" });
      return ok;
    },
  /** 写面失败 toast 消费（F5 批：connection.error 清在途 → writeError →
   *  ModelsSettingsSection err toast 渲染后置空；spawnToast 先例）。 */
  consumeModelConfigError: ({ dispatch }) =>
    () => dispatch({ type: "model/consume-error" }),

  /** 登录成功 toast 消费（loginSucceeded → ModelsSettingsSection 成功 toast
   *  渲染后置空；失败交代走 writeError 既有通道，无对称消费面）。 */
  consumeLoginSuccess: ({ dispatch }) =>
    () => dispatch({ type: "model/consume-login-success" }),

  // ── trace 查询面（CL-5，T2.2；连接私有读面）──
  /** 发送 trace.query（点对点回执；send 失败返回 false）。单飞纪律在页面侧。 */
  sendTraceQuery: (deps) =>
    (payload: TraceQueryPayload) => deps.send(traceQueryCommand(payload)),

  // ── diff 查询面（T3+T4 diff 批；轮次 diff 详情读面）──
  /** 发送 diff.get（session 作用域——信封 sessionId 必填，草稿态无会话
   *  返回 false；点对点回执 diff.get.result 经 subscribeDiffFrames 转发）。
   *  单飞纪律在 DiffOverlay（开窗即查，窗口内不重复发）。 */
  sendDiffGet: (deps) =>
    (payload: DiffGetPayload) => {
      const { sessionId } = deps.getTopology().active;
      return sessionId === null ? false : deps.send(diffGetCommand(payload, sessionId));
    },

  // ── agent.config 查询/写面（M6 T4 智能体页；连接私有读面同构）──
  /** 发送 agent.config.list（全 kind；点对点回执；send 失败返回 false）。 */
  sendAgentConfigList: (deps) =>
    () => deps.send(agentConfigListCommand()),
  /** 发送 agent.config.set_enabled（回执 applied/skipped + applied 时
   *  agent.config.changed 广播 → 拓扑 revision 递增）。 */
  sendAgentConfigSetEnabled: (deps) =>
    (payload: AgentConfigSetEnabledPayload) => deps.send(agentConfigSetEnabledCommand(payload)),
  /** 发送 agent.base_prompt.get（base prompt 批：base 段系统提示词懒查询；
   *  回执 agent.base_prompt.get.result 点对点，经 subscribeAgentConfigFrames
   *  同一转发链到页面 reducer）。 */
  sendAgentBasePromptGet: (deps) =>
    (payload: AgentBasePromptGetPayload) => deps.send(agentBasePromptGetCommand(payload)),
  /** 发送 agent.skill_content.get（skill-content 批：skill 正文懒查询；
   *  回执 agent.skill_content.get.result 点对点，经 subscribeAgentConfigFrames
   *  同一转发链到页面 reducer）。 */
  sendAgentSkillContentGet: (deps) =>
    (payload: AgentSkillContentGetPayload) => deps.send(agentSkillContentGetCommand(payload)),
  /** 发送 agent.skill.create（skills 添加批：用户级技能创建写面；
 *  回执 agent.skill.create.result 点对点，经 subscribeAgentConfigFrames
 *  同一转发链；applied 后页面重拉 agent.config.list 收口）。 */
  sendAgentSkillCreate: (deps) =>
    (payload: AgentSkillCreatePayload) => deps.send(agentSkillCreateCommand(payload)),
  /** 发送 agent.skill.remove（skills 删除批：用户级技能删除写面；按名删
 *  + daemon 同步清六 kind 差异行；回执 agent.skill.remove.result 点对点，
 *  经 subscribeAgentConfigFrames 同一转发链；applied 后页面重拉
 *  agent.config.list 收口）。 */
  sendAgentSkillRemove: (deps) =>
    (payload: AgentSkillRemovePayload) => deps.send(agentSkillRemoveCommand(payload)),
  /** 发送 agent.steward_profile.get（管家公民权批：agent 页管家只读档案
   *  读面；零载荷；回执 agent.steward_profile.get.result 点对点，经
   *  subscribeAgentConfigFrames 同一转发链到页面 reducer）。 */
  sendAgentStewardProfileGet: (deps) =>
    () => deps.send(agentStewardProfileGetCommand()),

  // ── web 族联网状态面（T4，契约 v0.7；IconRail 联网钮）──
  /** 发送 web.stop（停止并清理；回执 applied + 状态回 idle 经
   *  web.status.changed 广播写 topology.webStatus）。 */
  sendWebStop: (deps) =>
    () => deps.send(webStopCommand()),
  /** 发送 web.start（v0.9，T7 显式启动通路；回执 applied/skipped 点对点 +
   *  状态回 connected 经 web.status.changed 广播写 topology.webStatus）。 */
  sendWebStart: (deps) =>
    () => deps.send(webStartCommand()),

  // ── mcp 族六命令面（mcp 批：MCP server 标准接入；设置页 MCP 分区）──
  /** 发送 mcp.servers.list（配置+运行态读面；点对点回执）。 */
  sendMcpServersList: (deps) =>
    () => deps.send(mcpServersListCommand()),
  /** 发送 mcp.servers.add（新增 server；applied/connect_failed 两判别回执）。 */
  sendMcpServersAdd: (deps) =>
    (payload: McpServerInput) => deps.send(mcpServersAddCommand(payload)),
  /** 发送 mcp.servers.update（按 name 覆盖重连）。 */
  sendMcpServersUpdate: (deps) =>
    (payload: McpServerInput) => deps.send(mcpServersUpdateCommand(payload)),
  /** 发送 mcp.servers.remove（断连+落盘；stopped 广播经 mcp.status.changed）。 */
  sendMcpServersRemove: (deps) =>
    (payload: { name: string }) => deps.send(mcpServersRemoveCommand(payload)),
  /** 发送 mcp.servers.test（试连不落盘；applied/failed 两判别）。 */
  sendMcpServersTest: (deps) =>
    (payload: McpServerInput) => deps.send(mcpServersTestCommand(payload)),
  /** 发送 mcp.tools.list（指定 server 工具清单）。 */
  sendMcpToolsList: (deps) =>
    (payload: { server: string }) => deps.send(mcpToolsListCommand(payload)),

  // ── kg 族六命令面（iter-20260825-11fo T5.4，P-1 图谱页；连接私有读面）──
  /** 发送 kg.projects（左栏项目列表；点对点回执；send 失败返回 false）。 */
  sendKgProjects: (deps) =>
    () => deps.send(kgProjectsCommand()),
  /** 发送 kg.list（节点列表+搜索；三路过滤可叠加）。 */
  sendKgList: (deps) =>
    (payload: KgListPayload) => deps.send(kgListCommand(payload)),
  /** 发送 kg.node.detail（六段聚合详情）。 */
  sendKgNodeDetail: (deps) =>
    (payload: KgNodeDetailPayload) => deps.send(kgNodeDetailCommand(payload)),
  /** 发送 kg.change.report（知识变化报告；缺省当前迭代）。 */
  sendKgChangeReport: (deps) =>
    (payload: KgChangeReportPayload) => deps.send(kgChangeReportCommand(payload)),
  /** 发送 kg.node.confirm（页面唯一写：draft 转正；回执翻转后状态回读）。 */
  sendKgNodeConfirm: (deps) =>
    (payload: KgNodeConfirmPayload) => deps.send(kgNodeConfirmCommand(payload)),
  /** 发送 kg.node.discard（P5 草稿人审驳回——supersede 留审计链；回执 superseded 终态回读）。 */
  sendKgNodeDiscard: (deps) =>
    (payload: KgNodeDiscardPayload) => deps.send(kgNodeDiscardCommand(payload)),
  /** 发送 kg.index.status（索引四态；rebuild:true 触发构建，O-6 轮询通道）。 */
  sendKgIndexStatus: (deps) =>
    (payload: KgIndexStatusPayload) => deps.send(kgIndexStatusCommand(payload)),
  // ── kg-bootstrap 批五命令面（iter-20260829-ys7q T3.2，/project 页 bootstrap 数据面）──
  /** 发送 kg.bootstrap.create（CL-1：后端准入复核 + createTask 同源 createdBy="page"）。 */
  sendKgBootstrapCreate: (deps) =>
    (payload: KgBootstrapCreatePayload) => deps.send(kgBootstrapCreateCommand(payload)),
  // ── kg 维护批两命令面（C1，契约 PROTOCOL-CHANGELOG.md §22）──
  /** 发送 kg.graph.purge（清空图谱；危险操作——UI 两步确认，daemon 门禁复核）。 */
  sendKgGraphPurge: (deps) =>
    (payload: KgGraphPurgePayload) => deps.send(kgGraphPurgeCommand(payload)),
  /** 发送 kg.index.delete（删除索引；停 watcher + 删 .codegraph + 状态复位 absent）。 */
  sendKgIndexDelete: (deps) =>
    (payload: KgIndexDeletePayload) => deps.send(kgIndexDeleteCommand(payload)),
  // ── kg.health 批 + kg 评审批命令面（W2-E 体检看板 / W2-F 轨二发起入口）──
  /** 发送 kg.health（五项读面聚合；只列不修零写路径，absent 短路空态）。 */
  sendKgHealth: (deps) =>
    (payload: KgHealthPayload) => deps.send(kgHealthCommand(payload)),
  /** 发送 kg.review.create（发起语义体检任务；准入从简 = 索引存在即可，允许反复发起）。 */
  sendKgReviewCreate: (deps) =>
    (payload: KgReviewCreatePayload) => deps.send(kgReviewCreateCommand(payload)),
  /** 发送 code.review.create（发起代码评审任务，code-review v1.5；无准入门槛，允许反复发起）。 */
  sendCodeReviewCreate: (deps) =>
    (payload: CodeReviewCreatePayload) => deps.send(codeReviewCreateCommand(payload)),
  /** 发送 kg.candidates.list（候选台账列表读面；status 四态过滤，行含 body 全文；只读零裁决）。 */
  sendKgCandidatesList: (deps) =>
    (payload: KgCandidatesListPayload) => deps.send(kgCandidatesListCommand(payload)),
  /** 发送 kg.triage.create（发起待办面裁决任务；准入 = 索引存在 + 待办非空 + 仅禁并发）。 */
  sendKgTriageCreate: (deps) =>
    (payload: KgTriageCreatePayload) => deps.send(kgTriageCreateCommand(payload)),
  /** 发送 kg.auto.audit（自动裁决审计读面：auto: 前缀聚合 + 抽查条目；只读）。 */
  sendKgAutoAudit: (deps) =>
    (payload: KgAutoAuditPayload) => deps.send(kgAutoAuditCommand(payload)),

  // ── task 族九命令面（iter-20260829-ys7q T3.1，P-2 任务页；连接私有读面）──
  /** 发送 task.list（全局平铺；服务端运行中置顶+创建时间倒序）。 */
  sendTaskList: (deps) =>
    (payload: TaskListPayload = {}) => deps.send(taskListCommand(payload)),
  /** 发送 task.detail（阶段条 + 批次 + 实例 plan + 叙述句）。 */
  sendTaskDetail: (deps) =>
    (payload: TaskDetailPayload) => deps.send(taskDetailCommand(payload)),
  /** 发送 task.artifacts（阶段产物只读投影）。 */
  sendTaskArtifacts: (deps) =>
    (payload: TaskArtifactsPayload) => deps.send(taskArtifactsCommand(payload)),
  /** 发送 task.subscribe（连接级订阅；缺省 = 订阅全部任务变更）。 */
  sendTaskSubscribe: (deps) =>
    () => deps.send(taskSubscribeCommand()),
  /** 发送 task.unsubscribe（页面卸载语义位；当前无消费面，对称保留）。 */
  sendTaskUnsubscribe: (deps) =>
    () => deps.send(taskUnsubscribeCommand()),
  /** 发送 task.pause（仅 running→paused 合法）。 */
  sendTaskPause: (deps) =>
    (jobId: string) => deps.send(taskPauseCommand(jobId)),
  /** 发送 task.resume（仅 paused→running）。 */
  sendTaskResume: (deps) =>
    (jobId: string) => deps.send(taskResumeCommand(jobId)),
  /** 发送 task.cancel（pending/running/paused→cancelled 终态）。 */
  sendTaskCancel: (deps) =>
    (jobId: string) => deps.send(taskCancelCommand(jobId)),
  /** 发送 task.retry（仅 failed→running 人工复活；批次预算归零留痕 + failed 阶段重开）。 */
  sendTaskRetry: (deps) =>
    (jobId: string) => deps.send(taskRetryCommand(jobId)),
  /** 发送 task.delete（仅终态；清任务域记录不触 kg 产出）。 */
  sendTaskDelete: (deps) =>
    (jobId: string) => deps.send(taskDeleteCommand(jobId)),

  // ── workspace 族门禁面（W3；契约 PROTOCOL.md §15.10/§16.10）──
  /** 发送 workspace.get（门禁读面；连接就绪自动发一次，重连重发——
   *  webStatus 先例。entities/workspace 状态机消费回执分流 main/gate）。 */
  sendWorkspaceGet: (deps) =>
    () => deps.send(workspaceGetCommand()),
  /** 发送 workspace.open（显式绑定写面；daemon 单点校验，失败回
   *  connection.error 结构化错误码供选择页行内展示）。 */
  sendWorkspaceOpen: (deps) =>
    (root: string) => deps.send(workspaceOpenCommand(root)),
} satisfies Record<string, CommandFactory>;

/** agent 实例三命令共享出站实现（模块内助手，不占注册表键位）。
 *  M9（#2.18）：帧形状走 shared/api/commands 构造器（协议单源 TR-15，
 *  不再内联裸帧字面）。 */
function sendAgentCommand(
  deps: CommandSurfaceDeps,
  type: "agent.kill" | "agent.subscribe" | "agent.unsubscribe",
  agentId: string,
): void {
  deps.send(
    type === "agent.kill"
      ? agentKillCommand(agentId)
      : type === "agent.subscribe"
        ? agentSubscribeCommand(agentId)
        : agentUnsubscribeCommand(agentId),
  );
}
