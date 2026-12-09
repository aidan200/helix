/**
 * 聊天消息 DTO（契约 §6；review.md mock 载体字段结构对齐：role/content/ts）。
 */

/** 消息角色 */
export type ChatRole = "user" | "assistant";

/**
 * steer 消息状态（仅 chat.steer 产生的用户消息携带）。
 * queued = 已入 SteerQueue（steer.queued 事件）；drained = turn 边界注入完成
 * （steer.drained 事件）。对应前端徽标两态「STEER·已入队 / 已注入·本轮结束」。
 */
export type SteerState = "queued" | "drained";

/** 轮次结束原因（chat.turn.completed.reason）。
 *  - completed：正常收口；stalled：零产出收口（模型停火：本轮无任何 assistant 正文——通知面换文案，E-340）；
 *  - aborted：异常中断（引擎报错 / 宽限超时强制收口 / daemon 重启）——非用户触发，通知照发；
 *  - superseded：steer 注入切换轮——旧 Turn 被新 Turn 取代，对话没结束；
 *  - aborted_by_user：用户手动点停止。
 *  后两者是用户主动收口：系统通知面短路不弹（通知的存在理由是「人不在看，事完了叫你回来」——
 *  你亲手触发的收口不需要叫）。 */
export type TurnCompletionReason = "completed" | "stalled" | "aborted" | "superseded" | "aborted_by_user";

/**
 * 注入来源（v0.11 批内补登，T11a closure/steer source 贯通）：helix 自有
 * **封闭词表**（AD-2 字符串透传原则不适用——协议面定死；成员清单以本联合
 * 为单源，新增来源先落本类型再接线）。
 * user=用户 steer；closure=SubAgent 收口注入（AD-8）；progress=周期进展
 * 报告（SchedulerService injectClosure 同通道）；coord=占用冲突通知
 *（U6 CoordinationService 同通道，escalated 随文案）；steward=管家投递
 *（B1 管家投递链：StewardService 向主会话注入的消息/steer，idle 落条目与
 * running 转 steer 均携带——shell 据此渲「管家来源」徽标）。
 * 可选 additive：老事件/老快照缺省 = undefined，消费侧按 user 渲染。
 */
export type SteerSource = "user" | "closure" | "progress" | "coord" | "steward";

/**
 * 消息条目（EntryDto 的 message 变体）。
 * `steerState` 仅 chat.steer 产生的用户消息携带；普通消息不携带。
 */
export interface MessageEntryDto {
  kind: "message";
  id: string;
  role: ChatRole;
  /** 最终内容（流式中间态走 chat.stream.delta，不落盘，AD-16） */
  content: string;
  /** 创建时间（epoch 毫秒）——T1.2 定稿：线格式为 number（回填契约 §9） */
  ts: number;
  steerState?: SteerState;
  /** 实例归属（v0.1 新增，AD-3）：可选；T10 起写侧显式携带（agent-<唯一串>）；缺省 = legacy 主实例读侧推断 */
  instanceId?: string;
  /** 注入来源（v0.11 批内补登 T11a）：仅注入类 user 消息携带；缺省 = 用户输入 */
  source?: SteerSource;
  /**
   * 所属轮次 id（additive，轮末 token 用量显示面）：assistant/user 主线
   * 条目携带（domain Entry.turnId 透传）；SubAgent 条目/恢复注入
   * （turnId=null）不携带。缺省 = 旧 daemon 未携带（meta 行无轮用量）。
   */
  turnId?: string;
  /**
   * 图片附件（v0.10 新增，T9 图片上下行）：base64 data URL 数组
   * （`data:image/png;base64,…`，自包含免文件服务）；仅 user 消息携带
   * （chat.send.images 透传；assistant 不产图不带）。缺省 = 纯文本旧形态
   * （additive 纪律，旧客户端零破坏）。数量 ≤4、单张 ≤2MB（daemon
   * ChatService 校验，协议面仅形状）。
   */
  images?: readonly string[];
  /**
   * 客户端消息标识（turn-echo 批，additive）：仅用户经 shell 发送的 user 消息
   * 携带（chat.send.clientId 透传落盘）；快照路与实时帧路同源回带（TR-67
   * 双路同源）。shell 对账键——按此把本地 echo（id=同值）换成权威条目。
   * 缺省 = 旧客户端 / 旧 daemon / 非 shell 来源（管家投递、closure 注入）。
   */
  clientId?: string;
}
