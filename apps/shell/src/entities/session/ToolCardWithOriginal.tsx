/**
 * ToolCardWithOriginal —— ToolCard + 原图按需接线（图片下行三级管线批）。
 *
 * entities 层薄包装（store 接线本体）：useOriginalImage → ToolCard（shared 纯展示）
 * 的 loadOriginal/onImageClose props。ToolCard 零 entities 依赖（FSD 下层）；两处
 * widgets 使用点（chat-stream/MessageFlow 主轴 + subagent-drawer/ChannelTimeline
 * 实例通道）统一经本组件——同层 widgets 跨 slice 互引被 FSD 守护禁止，接线
 * 归属 entities 是唯一同时合法于两侧的落点。
 * 只在 entry 带图时才调 hook 之外的命令面——hook 身体无副作用，无图时零开销。
 */
import { memo } from "react";
import type { ToolCallEntryDto } from "@helix/protocol";
import ToolCard from "@/shared/ui/ToolCard";
import { useOriginalImage } from "./useOriginalImage";

export const ToolCardWithOriginal = memo(function ToolCardWithOriginal({ entry }: { entry: ToolCallEntryDto }) {
  const { loadOriginal, release } = useOriginalImage(entry.id);
  const hasImages = entry.images !== undefined && entry.images.length > 0;
  if (!hasImages) return <ToolCard entry={entry} />;
  return <ToolCard entry={entry} loadOriginal={loadOriginal} onImageClose={release} />;
});

export default ToolCardWithOriginal;
