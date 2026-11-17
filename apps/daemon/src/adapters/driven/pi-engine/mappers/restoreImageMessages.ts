import type { UserMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { MAX_IMAGE_BYTES, base64ByteLength, parseDataUrlImages } from "../../../../application/services/images";
import { downscaleForContext } from "../../../../application/services/imageDownscale";

/** 恢复路径候选图预热（doLoad async 上下文调；cache 键 = 原 data URL）。 */
export async function prewarmRestoreImages(
  toolCalls: readonly ToolCallRecordData[],
): Promise<Map<string, { mimeType: string; data: string }>> {
  const cache = new Map<string, { mimeType: string; data: string }>();
  const urls = new Set<string>();
  for (const record of toolCalls) {
    if (!RESTORE_IMAGE_TOOL_NAMES.includes(record.toolName)) continue;
    for (const url of record.images ?? []) urls.add(url);
  }
  for (const url of urls) {
    const decoded = decodeOne(url);
    if (decoded === undefined) continue;
    const outcome = await downscaleForContext(
      new Uint8Array(Buffer.from(decoded.data, "base64")),
      decoded.mimeType,
    );
    if (outcome === null) cache.set(url, decoded); // 管线直通（小图）原样
    else cache.set(url, { mimeType: outcome.mimeType, data: Buffer.from(outcome.bytes).toString("base64") });
  }
  return cache;
}
import type { ToolCallRecordData } from "../../../../domain/tools/ToolCallRecord";

/**
 * 冷恢复图片重锚（图片上下文生命周期治理批；图片双面分离批连带修订）。
 *
 * TR-45 恢复回填只回填 user/assistant 正文——工具中间态不回填，导致重启后
 * 模型对 generate_image 产物只剩一行路径文本（"失忆"）。本模块从 DB 恢复的
 * tool_calls（RuntimeMaterial.toolCalls）里取最近 K 张生成类工具结果图，合成
 * 一条 user 消息拼进 seed transcript：
 * - 数据源是 DB images（双面分离后为 UI 面原图）——重锚用降采样副本
 *   （doLoad 预热缓存注入，保 LLM 压缩意图；缓存缺席 >2MB 保底跳过）；
 *   不读磁盘，注记带 result 文本（含落盘路径）供 read。
 * - 只认 generate_image（双面分离批：display_image 剔出——展示图走 UI
 *   专用通道，模型从未见过其内容，重锚不是它的记忆）；browser 截图等
 *   观测类图片是过程数据，冷恢复不值得占视觉 token。
 * - 门控在调用方（seedModel.input 含 "image" 才调用——E-335）；纯文本模型
 *   合成图块会被降级占位符，白白撑大请求。
 * - 合成 user 消息放 seed 尾部（最新事实在前沿），不伪造 assistant 回复。
 */

/** 冷恢复重锚的生成类工具名（与工具注册名同源；展示类通道不在此登记）。 */
export const RESTORE_IMAGE_TOOL_NAMES: readonly string[] = ["generate_image"];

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
  downscaleCache?: ReadonlyMap<string, { mimeType: string; data: string }>,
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
      // 双面分离批：DB 存 UI 面原图——重锚用降采样副本（保 LLM 压缩意图）。
      // 装配链同步（createFresh 无 await 面）→ 降采样产物经 doLoad 预热缓存
      // 传入（恢复路径恒预热门控内全部候选）；缓存缺席（测试直调/未来路径）
      // 保底：>2MB 原图跳过（不灌未压缩大图；result 注记含落盘路径可 read 自救）
      const cached = downscaleCache?.get(url);
      if (cached !== undefined) {
        picked.push({ ...cached, toolName: record.toolName, result: record.result ?? "", id: record.id, endedAt: record.endedAt });
      } else {
        if (base64ByteLength(decoded.data) > MAX_IMAGE_BYTES) continue;
        picked.push({ ...decoded, toolName: record.toolName, result: record.result ?? "", id: record.id, endedAt: record.endedAt });
      }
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
