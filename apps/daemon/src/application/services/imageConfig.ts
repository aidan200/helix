/**
 * 图片压缩配置域（图片治理批）：KV 单键 `image_config` 全量态 JSON——
 * 语义单源本文件（键常量/默认值/解析），ImageConfigStore（adapters，
 * makeKvConfigStore 骨架）只做薄壳，E-274（voice_model_config）同构。
 *
 * 默认 downscaleEnabled = true（治理默认生效；设置页可关）。
 * 图片上下文生命周期治理批：新增 historyImageMaxTurns（历史图轮次衰减）
 * 与 restoreImageCount（冷恢复重锚张数），0 = 禁用对应治理；老 JSON 缺
 * 字段按默认值补齐（v1 前向兼容）。
 */

/** KV 键名（全仓单源）。 */
export const IMAGE_CONFIG_KEY = "image_config";

/** 两数值字段的合法区间（含端点）：0 = 禁用；上限防病态配置撑爆上下文。 */
export const IMAGE_HISTORY_MAX_TURNS_LIMIT = 100;
export const IMAGE_RESTORE_COUNT_LIMIT = 20;

/** 配置域值形态。 */
export interface ImageConfigState {
  /** 工具下行图片压缩开关（read 读图 / browser 截图管线总闸）。 */
  readonly downscaleEnabled: boolean;
  /** 历史工具结果图片保留轮数：超过 N 个 user-turn 的 image 块降级为文本注记；0 = 不衰减。 */
  readonly historyImageMaxTurns: number;
  /** 冷恢复重锚张数：最近 K 张生成类工具结果图回填 transcript（模型声明图片输入时）；0 = 不重锚。 */
  readonly restoreImageCount: number;
}

/** 默认值：治理默认开；衰减 6 轮、重锚 3 张。 */
export const DEFAULT_IMAGE_CONFIG: ImageConfigState = {
  downscaleEnabled: true,
  historyImageMaxTurns: 6,
  restoreImageCount: 3,
};

/** 数值字段校验：0..limit 的非负整数，其余（含 NaN/Infinity/字符串）→ undefined 触发回落。 */
function boundedCount(value: unknown, limit: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= limit
    ? value
    : undefined;
}

/**
 * KV 原值 → 域值：未配置/坏 JSON/形状不符（含类型错/数组/原始值）→ undefined
 * （Store 保持最近已知值——makeKvConfigStore 契约）。
 * 两新增数值字段为可选：缺席/非法 → 回落默认值（不整条丢弃，v1 存档兼容）。
 */
export function parseImageConfig(raw: string | undefined): ImageConfigState | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  if (typeof o.downscaleEnabled !== "boolean") return undefined;
  return {
    downscaleEnabled: o.downscaleEnabled,
    historyImageMaxTurns: boundedCount(o.historyImageMaxTurns, IMAGE_HISTORY_MAX_TURNS_LIMIT)
      ?? DEFAULT_IMAGE_CONFIG.historyImageMaxTurns,
    restoreImageCount: boundedCount(o.restoreImageCount, IMAGE_RESTORE_COUNT_LIMIT)
      ?? DEFAULT_IMAGE_CONFIG.restoreImageCount,
  };
}
