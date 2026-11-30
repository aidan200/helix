/**
 * 对话入口端口（inbound，architecture.md §3.4）。
 *
 * CLI 与 WS 两个 driving adapter 共用同一入口：收输入 → ChatService 编排
 * （判新轮次或 steer 注入 → 驱动 AgentEnginePort → 发领域事件）。
 * 本文件只有接口定义（port 铁律 AG-01：零实现）。
 */
import type { SteerSource } from "../../../domain/agent/SteerQueue";

/** sendMessage 的路由结果：开了新轮次，还是注入进了 steer 队列。 */
export type SendOutcome =
  | { readonly mode: "turn"; readonly turnId: string; readonly entryId: string }
  | { readonly mode: "steered"; readonly entryId: string };

export interface ChatPort {
  /**
   * 发送用户消息。空闲时开新轮次并驱动引擎（Promise 在本轮 run 结束时 resolve）；
   * 生成中自动转为 steer 注入（入队可观测，turn 边界 drain）。
   * 图片上行：images 可选（base64 data URL 数组，校验 ≤4 张/单张解码后
   * ≤2MB，超限抛中文 Error 不落消息）；仅空闲分支消费——生成中携带 images
   * 抛错（steer 不带图，非目标防护）。
   */
  sendMessage(
    text: string,
    images?: readonly string[],
    source?: SteerSource,
    opts?: { readonly fireAndForget?: boolean; readonly clientId?: string },
  ): Promise<SendOutcome>;
  /**
   * 显式注入。instanceId 缺省/=main = 主实例（要求正在运行中；空闲时是业务
   * 错误，走 sendMessage）；携带 SubAgent id = 定向 steer（契约 v0.3
   * §3.2：转投 AgentOrchestrationPort.send，目标非运行中抛
   * SteerTargetNotRunningError，不落 Entry 不入队）。
   */
  steer(text: string, instanceId?: string): Promise<{ entryId: string }>;
  /** 中断当前生成（abort 非销毁：会话仍可继续新消息）。空闲时幂等忽略。 */
  abort(): void;
}

/**
 * 会话路由版 ChatPort（AD-4，driving 侧路由面）：sessionId 可选入参
 * 缺省 = 当前会话；多会话路由由实现（组合根 ChatRouter）解析目标运行时。
 * 少参实现（ChatService）可赋值，但机制是 **TS 方法双变**（method syntax 不做
 * strictFunctionTypes 逆变检查）——旧注释把它写成参数位逆变，属误归因；且两
 * 接口第 2 位语义并不同（本接口 = 路由 sessionId；基接口 ChatPort = images），
 * 跨接口赋值只在本文件声明的占位兼容前提下成立，语义适配由实现面（ChatRouter）
 * 负责。
 *
 * 注：不再 `extends ChatPort`——images 参数位（基接口第 2 位）与路由
 * sessionId（本接口第 2 位） positional 冲突，接口继承会拒绝重载；两接口
 * 方法集独立声明，结构兼容性由「少参实现可赋值」保证（与既有惯例同源）。
 */
export interface SessionChatPort {
  sendMessage(
    text: string,
    sessionId?: string,
    images?: readonly string[],
    opts?: { readonly clientId?: string },
  ): Promise<SendOutcome>;
  /** sessionId = 会话路由位；instanceId = 定向 steer 目标（v0.3 §3.2，透传位）。 */
  steer(text: string, sessionId?: string, instanceId?: string): Promise<{ entryId: string }>;
  abort(sessionId?: string): void;
}
