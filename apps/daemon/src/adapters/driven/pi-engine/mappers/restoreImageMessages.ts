import type { UserMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { parseDataUrlImages } from "../../../../application/services/images";
import type { ToolCallRecordData } from "../../../../domain/tools/ToolCallRecord";

/**
 * 冷恢复图片重锚（图片上下文生命周期治理批）。
 *
 * TR-45 恢复回填只回填 user/assistant 正文——工具中间态不回填，导致重启后
 * 模型对 generate_image/display_image 产物只剩一行路径文本（"失忆"）。本模块
 * 从 DB 恢复的 tool_calls（RuntimeMaterial.toolCalls）里取最近 K 张**生成类**
 * 工具结果图，合成一条 user 消息拼进 seed transcript：
 * - 数据源是已持久化的对话内压缩副本（entry/工具记录 images），不读磁盘，
 *   与 E-334 的 >2MB 原图落盘解耦；注记带 result 文本（含落盘路径）供 read。
 * - 只认生成类工具（generate_image/display_image）：browser 截图等观测类
 *   图片是过程数据，冷恢复不值得占视觉 token。
 * - 门控在调用方（seedModel.input 含 "image" 才调用——E-335）；纯文本模型
 *   合成图块会被降级占位符，白白撑大请求。
 * - 合成 user 消息放 seed 尾部（最新事实在前沿），不伪造 assistant 回复。
 */

/** 冷恢复重锚的生成类工具名（与工具注册名同源；新增展示通道在此登记）。 */
export const RESTORE_IMAGE_TOOL_NAMES: readonly string[] = ["generate_image", "display_image"];

interface RestoreImage {
  readonly mimeType: string;
  readonly data: string;
  readonly toolName: string;
  readonly result: string;
  readonly id: string;
  readonly endedAt: string | undefined;
}

/** 单张 data URL 解码（坏 URL 跳过——parseDataUrlImages 是整批抛错，逐张隔离）。 */
function decodeOne(url: string): { mimeType: string; data: string } | undefined {
  try {
    return parseDataUrlImages([url])[0];
  } catch {
    return undefined;
  }
}

/** 记录合格判定：completed + 生成类 + 主实例归属 + 带图。 */
function isEligible(record: ToolCallRecordData, mainInstanceId: string): boolean {
  if (record.status !== "completed") return false;
  if (!RESTORE_IMAGE_TOOL_NAMES.includes(record.toolName)) return false;
  if (record.instanceId !== undefined && record.instanceId !== mainInstanceId) return false;
  return (record.images?.length ?? 0) > 0;
}

/**
 * 纯函数：tool_calls → 重锚 user 消息（0/1 条）。
 * 排序：endedAt 降序（无时间戳排最后，DB 行序兜底）；单记录多图按原序，
 * 全局截断到最近 K 张。空结果 → []（调用方直接拼进 seed）。
 */
export function restoreImageMessages(
  toolCalls: readonly ToolCallRecordData[],
  count: number,
  mainInstanceId: string,
  now = 0,
): AgentMessage[] {
  if (count <= 0 || toolCalls.length === 0) return [];
  const stamped = toolCalls
    .map((r, index) => ({ record: r, index }))
    .filter(({ record }) => isEligible(record, mainInstanceId))
    .sort((a, b) => {
      const ta = a.record.endedAt === undefined ? -Infinity : Date.parse(a.record.endedAt);
      const tb = b.record.endedAt === undefined ? -Infinity : Date.parse(b.record.endedAt);
      // Invalid Date → NaN 按无时间戳处理（-Infinity）；稳定排序按原行序
      const va = Number.isFinite(ta) ? ta : -Infinity;
      const vb = Number.isFinite(tb) ? tb : -Infinity;
      return vb - va || a.index - b.index;
    });
  const picked: RestoreImage[] = [];
  for (const { record } of stamped) {
    for (const url of record.images ?? []) {
      const decoded = decodeOne(url);
      if (decoded === undefined) continue;
      picked.push({
        ...decoded,
        toolName: record.toolName,
        result: record.result ?? "",
        id: record.id,
        endedAt: record.endedAt,
      });
      if (picked.length >= count) break;
    }
    if (picked.length >= count) break;
  }
  if (picked.length === 0) return [];
  // 张序回到时间正序（最近 K 张内部按发生先后呈现，模型读图顺序符合叙事）
  picked.reverse();
  const note = `[冷恢复重锚：以下 ${picked.length} 张是本次会话此前生成的图片（重启/恢复后从历史工具结果重新载入；需要原图细节可按注记中的落盘路径用 read 查看）]`;
  const captions = picked.map((p) => `[${p.toolName} · ${p.id}] ${p.result}`);
  const content: ({ type: "text"; text: string } | { type: "image"; mimeType: string; data: string })[] = [
    { type: "text", text: `${note}\n${captions.join("\n")}` },
    ...picked.map((p) => ({ type: "image" as const, mimeType: p.mimeType, data: p.data })),
  ];
  return [{ role: "user", content, timestamp: now } as unknown as UserMessage as AgentMessage];
}
