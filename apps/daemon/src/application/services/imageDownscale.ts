/**
 * 图片治理管线（图片治理批，docs/temp/image-governance-design.md）：
 * 工具下行图片（read 读图 / browser 截图）进模型上下文前的统一降采样。
 *
 * 设计裁决（2026-11-13 用户拍板）：
 * - 长边 > 1536 → lanczos3 缩到 1536 长边；无 alpha 转 JPEG q85 / 带 alpha
 *   转 WebP q85（JPEG 丢透明；主流 vision 端点均收 webp）
 * - GIF（动图语义）与小图（<200KB 且长边 ≤1536）直通（返回 null）
 * - best-effort：sharp 加载失败 / 解码异常 → null（调用方原图直通 + 上层
 *   WARN 一次），治理绝不挡工具执行（与 kg 韧性批同哲学）
 * - sharp 动态 import（硬依赖已装，动态面只为失败降级路径留口）
 *
 * 实测基准（事故会话真实截图 1918×1079 PNG 1704KB）：1536 JPEG85 =
 * 101KB（17×），28ms。vision 模型按分辨率 tile 计价，1918→1536 宽 tile
 * 数 12→6（token 减半）；base64 缩 17× 直接改善缓存前缀稳定性。
 */

/** 降采样产物：新字节 + 目标 mime + 模型可读事实注记。 */
export interface DownscaleOutcome {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/jpeg" | "image/webp";
  /** 中文注记（注入 text 块）：模型可感知降采样事实，需要原图细节可转 bash。 */
  readonly note: string;
}

/** 触发降采样的长边阈值（主流 vision tile 上限 1024–2048 的安全中值）。 */
export const DOWNSCALE_MAX_EDGE = 1536;

/** 小图直通阈值：字节 < 200KB 且长边 ≤ 阈值 → 不动（治理收益趋零）。 */
const SMALL_BYTES = 200 * 1024;

const kb = (n: number): string => `${Math.round(n / 1024)}KB`;

type SharpInstance = {
  metadata(): Promise<{ width?: number; height?: number; hasAlpha?: boolean }>;
  resize(o: { width?: number; height?: number }): SharpInstance;
  jpeg(o: { quality: number }): { toBuffer(): Promise<Buffer> };
  webp(o: { quality: number }): { toBuffer(): Promise<Buffer> };
};

/**
 * 降采样图片为模型上下文友好形态。
 *
 * @returns null = 无需处理（GIF/小图）或处理失败（调用方原图直通）；
 *          非 null = 用产物替换原 image 块字节与 mimeType。
 */
export async function downscaleForContext(
  bytes: Uint8Array,
  mimeType: string,
): Promise<DownscaleOutcome | null> {
  if (mimeType === "image/gif") return null; // 动图语义不动
  let sharpFactory: (b: Uint8Array) => SharpInstance;
  try {
    const mod = (await import("sharp")) as unknown as { default: (b: Uint8Array) => SharpInstance };
    sharpFactory = mod.default;
  } catch {
    return null; // sharp 不可用（平台异常）→ 原图直通
  }
  try {
    const inst = sharpFactory(bytes);
    const meta = await inst.metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width <= 0 || height <= 0) return null;
    const longEdge = Math.max(width, height);
    if (longEdge <= DOWNSCALE_MAX_EDGE && bytes.byteLength < SMALL_BYTES) return null; // 小图直通
    const target = longEdge <= DOWNSCALE_MAX_EDGE ? null : DOWNSCALE_MAX_EDGE;
    const hasAlpha = meta.hasAlpha === true;
    const pipeline = target === null ? inst : longEdge === width ? inst.resize({ width: target }) : inst.resize({ height: target });
    const encoded = hasAlpha
      ? await pipeline.webp({ quality: 85 }).toBuffer()
      : await pipeline.jpeg({ quality: 85 }).toBuffer();
    const outMime = hasAlpha ? ("image/webp" as const) : ("image/jpeg" as const);
    // 元信息回读（真实产出尺寸——缩放比由实读保证而非推算）
    const outMeta = await sharpFactory(new Uint8Array(encoded)).metadata();
    const note = `已降采样 ${width}x${height} → ${outMeta.width}x${outMeta.height}（${mimeType} ${kb(
      bytes.byteLength,
    )} → ${outMime.replace("image/", "").toUpperCase()} ${kb(encoded.byteLength)}）`;
    return {
      bytes: new Uint8Array(encoded),
      mimeType: outMime,
      note,
    };
  } catch {
    return null; // 解码/编码异常 → 原图直通
  }
}

// ── wire 面编码阶梯（方向 A 批，2026-11-17）──────────────────────────
// 冷恢复「反了」修正：用户面 wire 帧超预算原图从省略注记升级为压缩副本。
// 与 downscaleForContext（LLM 面管线）解耦：目标不同（≤ 预算字节 vs 1536/q85
// 观感中值）、失败语义不同（null → 省略注记 vs null → 原图直通）。

/** wire 副本目标字节（编码产物上限）：base64 膨胀 4/3 后仍 ≤ 96KB 预算。 */
const WIRE_ENCODE_TARGET_BYTES = 70 * 1024;

/** 阶梯（长边 × 质量）：逐级尝试直至达标；走尽仍超 → null（回落省略注记）。 */
const WIRE_LADDER: ReadonlyArray<readonly [number, number]> = [
  [1536, 85],
  [1280, 80],
  [1024, 75],
  [896, 70],
  [704, 60],
];

/**
 * 把超预算图 dataURL 编码为 wire 可承载的压缩副本（JPEG/WebP）。
 *
 * @returns null = 非法 dataURL / GIF（动图不可缩）/ 阶梯走尽仍超目标；
 *          非 null = 新 dataURL（字节 ≤ WIRE_ENCODE_TARGET_BYTES）。
 */
export async function encodeForWireDataUrl(dataUrl: string): Promise<string | null> {
  const m = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=]+)$/s.exec(dataUrl);
  if (m === null || m[1] === undefined || m[2] === undefined) return null;
  const [, mime, b64] = m as unknown as [string, string, string];
  if (mime === "image/gif") return null; // 动图直通语义（帧序列不可单帧缩）
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(b64, "base64"));
  } catch {
    return null;
  }
  let sharpFactory: (b: Uint8Array) => SharpInstance;
  try {
    const mod = (await import("sharp")) as unknown as { default: (b: Uint8Array) => SharpInstance };
    sharpFactory = mod.default;
  } catch {
    return null; // sharp 不可用 → 省略注记回落
  }
  for (const [edge, quality] of WIRE_LADDER) {
    try {
      const inst = sharpFactory(bytes);
      const meta = await inst.metadata();
      const width = meta.width ?? 0;
      const height = meta.height ?? 0;
      if (width <= 0 || height <= 0) return null;
      const longEdge = Math.max(width, height);
      const pipeline =
        longEdge > edge ? (longEdge === width ? inst.resize({ width: edge }) : inst.resize({ height: edge })) : inst;
      const hasAlpha = meta.hasAlpha === true;
      const encoded = await (hasAlpha ? pipeline.webp({ quality }) : pipeline.jpeg({ quality })).toBuffer();
      if (encoded.byteLength <= WIRE_ENCODE_TARGET_BYTES) {
        const outMime = hasAlpha ? "image/webp" : "image/jpeg";
        return `data:${outMime};base64,${encoded.toString("base64")}`;
      }
      // 仍超 → 下一级阶梯（更小长边 + 更低质量）
    } catch {
      return null; // 解码失败（垃圾字节）——非「太大」类失败，阶梯无意义
    }
  }
  return null;
}
