import type { ImageGenConfigPatch, ImageGenConfigPort, ImageGenConfigState } from "../../ports/outbound/ImageGenConfigPort";
import { IMAGEGEN_CHANNEL_IDS, IMAGEGEN_CONFIG_FIELDS } from "@helix/protocol";

/**
 * imagegenConfig —— 生图渠道配置域（多渠道生图批 v1；凭证派生批 v2 扩 discovered）。
 *
 * 定位：3 字段（defaultChannel + openaiModel/googleModel）+ discovered 的
 * 配置语义单源（默认值 + 部分更新合并 + KV 解析），照 voiceModelConfig.ts
 * 单源先例。字段名契约单源在 @helix/protocol（IMAGEGEN_CONFIG_FIELDS——
 * 协议载荷、KV JSON、store 合并遍历同一份）。
 *
 * 默认纪律：defaultChannel 默认 ""（= 自动：按渠道注册序取首个可用——
 * 注册序即优先级序）；模型字段默认 ""（= 渠道内置默认模型）；discovered
 * 默认 {}（verify 后 daemon 内部写，set 命令面不接受此字段）。空串写入
 * 一律回落 ""（「恢复默认」语义）。
 */

export type { ImageGenConfigPatch, ImageGenConfigState };

/** 缺省值（全 "" = 自动渠道 + 渠道内置默认模型——零配置开箱即用）。 */
export const DEFAULT_IMAGE_GEN_CONFIG: ImageGenConfigState = {
  defaultChannel: "",
  openaiModel: "",
  googleModel: "",
  discovered: {},
};

/** defaultChannel 合法值域（IMAGEGEN_CHANNEL_IDS ∪ {""}——空串 = 自动）。 */
export function isValidImageGenChannel(value: string): boolean {
  return value === "" || (IMAGEGEN_CHANNEL_IDS as readonly string[]).includes(value);
}

/**
 * 部分更新合并：携带项写入（trim），未携带项保留现值；trim 后空串 = ""。
 * defaultChannel 非法值由 ws handler 层前置校验拦截（协议契约 invalid_payload）
 * ——纯函数不做拒绝，保持合并语义单一。
 */
export function applyImageGenPatch(current: ImageGenConfigState, patch: ImageGenConfigPatch): ImageGenConfigState {
  const pick = (next: string, value: string | undefined): string =>
    value === undefined ? next : value.trim();
  return {
    defaultChannel: pick(current.defaultChannel, patch.defaultChannel),
    openaiModel: pick(current.openaiModel, patch.openaiModel),
    googleModel: pick(current.googleModel, patch.googleModel),
    discovered: current.discovered, // daemon 内部写面（recordDiscovered），patch 不携带
  };
}

/** KV JSON 原值 → 全量态（非法 JSON/非对象 → undefined 保持最近已知值；脏字段回落 ""）。 */
export function parseImageGenConfig(raw: string | undefined): ImageGenConfigState | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  const field = (name: string): string => {
    const value = rec[name];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
  };
  const discovered: Record<string, { models: readonly string[]; fetchedAt: number }> = {};
  const rawDiscovered = rec["discovered"];
  if (typeof rawDiscovered === "object" && rawDiscovered !== null && !Array.isArray(rawDiscovered)) {
    for (const [channelId, entry] of Object.entries(rawDiscovered as Record<string, unknown>)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      if (!Array.isArray(e["models"]) || typeof e["fetchedAt"] !== "number") continue;
      const models = e["models"].filter((m): m is string => typeof m === "string");
      discovered[channelId] = { models, fetchedAt: e["fetchedAt"] };
    }
  }
  return {
    defaultChannel: field("defaultChannel"),
    openaiModel: field("openaiModel"),
    googleModel: field("googleModel"),
    discovered,
  };
}
