import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { HookSet } from "../HookSet";

/**
 * ImageHistoryDecayHook —— 历史图轮次衰减（图片上下文生命周期治理批）。
 *
 * 挂 transformContext：每次 provider 请求前把「超过 N 个 user-turn 之前」的
 * toolResult image 块替换成文本注记——热会话里 pi 每轮请求全量回放历史，
 * 生成图/截图的视觉 token 线性累积，压缩被图片推着提前触发。衰减只改写
 * 本次请求的 messages（纯函数、不碰 agent.state），保证：
 * - 缓存前缀稳定性：图块在请求面按需摘除，state 原文不动；
 * - 运行期即热：配置 getter 每次请求读现值，0 = 禁用；
 * - 可找回：注记保留原文本（含 E-334 落盘路径），模型可 read 原图。
 *
 * 轮次定义：user 消息计数（"轮"的直觉口径）；从尾部回溯，第 N 个 user
 * 消息及其之后的消息保留图块，更早的 toolResult 图衰减。
 * 只动 toolResult：user 上传的附件图是用户本轮意图，永不衰减。
 */

/** 注记常量（模型可读的事实陈述，不带计数快照）。 */
export const IMAGE_DECAY_NOTE = (count: number): string =>
  `\n[图片已移出上下文：${count} 张历史工具结果图超过保留轮数；需要查看原图请用 read 工具读取落盘路径或重新展示]`;

interface ContentBlock {
  readonly type?: string;
  readonly text?: string;
}

/** 单条 toolResult 的 image 块 → 文本注记（无图返回原引用；畸形 content 原样保留）。 */
function decayToolResult(message: AgentMessage): AgentMessage {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return message;
  const images = (content as ContentBlock[]).filter((b) => b?.type === "image").length;
  if (images === 0) return message;
  const kept = (content as ContentBlock[]).filter((b) => b?.type !== "image");
  // 注记幂等：已注记过的消息不再叠加（transformContext 可能在同轮多次调用）
  if (kept.some((b) => b?.type === "text" && (b.text ?? "").includes("图片已移出上下文"))) return message;
  return {
    ...message,
    content: [...kept, { type: "text", text: IMAGE_DECAY_NOTE(images) }],
  } as AgentMessage;
}

/**
 * 纯函数：按 user-turn 分界衰减历史图。
 * - maxTurns <= 0 → 原数组同引用返回（禁用、零改写）；
 * - user 消息不足 N+1 条（全部历史都在保留窗内）→ 原数组同引用返回；
 * - 不抛错：任何畸形消息原样保留（transformContext 契约）。
 */
export function decayHistoryImages(messages: readonly AgentMessage[], maxTurns: number): readonly AgentMessage[] {
  if (maxTurns <= 0 || messages.length === 0) return messages;
  // 尾部回溯找第 N 个 user 消息的索引：它及之后 = 保留窗
  let seen = 0;
  let boundary = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if ((messages[i] as { role?: string }).role !== "user") continue;
    seen += 1;
    if (seen === maxTurns) {
      boundary = i;
      break;
    }
  }
  if (seen < maxTurns) return messages; // 历史不足 N 轮 → 全保留
  let changed = false;
  const out = messages.map((m, i) => {
    if (i >= boundary) return m;
    if ((m as { role?: string }).role !== "toolResult") return m;
    const next = decayToolResult(m);
    if (next !== m) changed = true;
    return next;
  });
  return changed ? out : messages;
}

/** 配置 getter 注入面（运行期即热——装配期闭包读 image_config 现值）。 */
export interface ImageHistoryDecayDeps {
  readonly historyImageMaxTurns: () => number;
}

export class ImageHistoryDecayHook implements HookSet {
  readonly name = "image-history-decay";

  constructor(private readonly deps: ImageHistoryDecayDeps) {}

  async transformContext(messages: AgentMessage[]): Promise<AgentMessage[]> {
    try {
      return decayHistoryImages(messages, this.deps.historyImageMaxTurns()) as AgentMessage[];
    } catch {
      // 契约：transformContext 不得抛错，安全降级返回原消息
      return messages;
    }
  }
}
