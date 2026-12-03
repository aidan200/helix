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
 * - 字节闭环（压缩后仍 >2MB）：按 OVERSIZE_LADDER 阶梯再压（降质 → 降尺寸），
 *   仍超标 oversize=true 交调用方回纯文本——管线不拒（治理是优化不是门）
 *
 * 实测基准（事故会话真实截图 1918×1079 PNG 1704KB）：1536 JPEG85 =
 * 101KB（17×），28ms。vision 模型按分辨率 tile 计价，1918→1536 宽 tile
 * 数 12→6（token 减半）；base64 缩 17× 直接改善缓存前缀稳定性。
 */

import { MAX_IMAGE_BYTES } from "./images";

/** 降采样产物：新字节 + 目标 mime + 模型可读事实注记。 */
export interface DownscaleOutcome {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/jpeg" | "image/webp";
  /** 中文注记（注入 text 块）：模型可感知降采样事实，需要原图细节可转 bash。 */
  readonly note: string;
  /**
   * 字节闭环标记：产物经阶梯再压仍 > MAX_IMAGE_BYTES 时为 true（极端不可压
   * 形态——如 alpha 噪点图，降质/降尺寸均压不进 2MB）。管线不拒（治理是优化
   * 不是门），调用方按此标记决定回纯文本（read/imagegen/screenshot 同款）。
   */
  readonly oversize: boolean;
}

/** 触发降采样的长边阈值（主流 vision tile 上限 1024–2048 的安全中值）。 */
export const DOWNSCALE_MAX_EDGE = 1536;

/** 小图直通阈值：字节 < 200KB 且长边 ≤ 阈值 → 不动（治理收益趋零）。 */
const SMALL_BYTES = 200 * 1024;

/**
 * 字节闭环阶梯（压缩后仍 > MAX_IMAGE_BYTES 时按序再压，首个 ≤ 限即停）：
 * 实测 alpha 噪点 1536² webp：q85 3.7MB → q70 3.4MB（降质 −11%，便宜先试）
 * → 1024 长边 1.3MB（降尺寸 −65%，像素数减半即字节减半）。JPEG 噪点
 * 1536² q85 已 ≤1.6MB 基本不触发；alpha 无损编码主导的图只能靠降尺寸。
 */
const OVERSIZE_LADDER: readonly { quality: number; edge: number | null }[] = [
  { quality: 70, edge: null }, // ① 降质一档（同尺寸）
  { quality: 60, edge: 1024 }, // ② 降尺寸（像素减半）+ 再降一档质
];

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
    const encode = (p: SharpInstance, quality: number): Promise<Buffer> =>
      hasAlpha ? p.webp({ quality }).toBuffer() : p.jpeg({ quality }).toBuffer();
    let encoded = await encode(pipeline, 85);
    // 字节闭环：产物 > MAX_IMAGE_BYTES → 阶梯再压，首个 ≤ 限即停。
    // 降尺寸档从原图 inst 重新 resize（不从 1536 产物二次重采样），方向按原图长边。
    let oversize = false;
    let ladderApplied = false;
    if (encoded.byteLength > MAX_IMAGE_BYTES) {
      for (const step of OVERSIZE_LADDER) {
        ladderApplied = true;
        const input = step.edge === null ? pipeline : longEdge === width ? inst.resize({ width: step.edge }) : inst.resize({ height: step.edge });
        encoded = await encode(input, step.quality);
        if (encoded.byteLength <= MAX_IMAGE_BYTES) break;
      }
      oversize = encoded.byteLength > MAX_IMAGE_BYTES;
    }
    const outMime = hasAlpha ? ("image/webp" as const) : ("image/jpeg" as const);
    // 元信息回读（真实产出尺寸——缩放比由实读保证而非推算）
    const outMeta = await sharpFactory(new Uint8Array(encoded)).metadata();
    const loopNote = ladderApplied
      ? `；首轮超 2MB 已按阶梯再压（现 ${kb(encoded.byteLength)}${oversize ? "，仍超限" : ""}）`
      : "";
    const note = `已降采样 ${width}x${height} → ${outMeta.width}x${outMeta.height}（${mimeType} ${kb(
      bytes.byteLength,
    )} → ${outMime.replace("image/", "").toUpperCase()} ${kb(encoded.byteLength)}）${loopNote}`;
    return {
      bytes: new Uint8Array(encoded),
      mimeType: outMime,
      note,
      oversize,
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
 * 通用阶梯编码：按「长边 × 质量」逐级尝试直至产物 ≤ 目标字节；走尽 → null。
 * GIF 直返 null（动图直通语义）；非法 dataURL / sharp 不可用 / 解码失败 → null。
 */
async function encodeLadder(
  dataUrl: string,
  ladder: ReadonlyArray<readonly [number, number]>,
  targetBytes: number,
): Promise<string | null> {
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
    return null; // sharp 不可用 → 调用方回落
  }
  for (const [edge, quality] of ladder) {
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
      if (encoded.byteLength <= targetBytes) {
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

/**
 * 把超预算图 dataURL 编码为 wire 可承载的压缩副本（JPEG/WebP）——快照路
 * 语义（SnapshotMapper.capImagesBytes）：1536 长边起步、目标 ≤ 70KB。
 *
 * @returns null = 非法 dataURL / GIF（动图不可缩）/ 阶梯走尽仍超目标；
 *          非 null = 新 dataURL（字节 ≤ WIRE_ENCODE_TARGET_BYTES）。
 */
export async function encodeForWireDataUrl(dataUrl: string): Promise<string | null> {
  return encodeLadder(dataUrl, WIRE_LADDER, WIRE_ENCODE_TARGET_BYTES);
}

// ── 缩略图阶梯（图片下行三级管线批）──────────────────────────────────
// 实时路（tool.call.result / message.completed 帧）images 常驻前端状态——
// 此前原图 base64 直发无上限（事故会话单帧 11.7MB，115 累计 388MB 进
// React 状态 → WKWebView 卡死白屏）。缩略图只服务「页面扫一眼 + 点开判定」，
// 长边 512 起步（位图内存 ≤ 1MB，与字节无关的解码面护栏）；原图经
// session.entryImage 点开按需拉、关闭即释放。

/** 缩略图长边起点：卡片缩略位视觉上限；位图内存 ≈ 512²×4 = 1MB/张。 */
export const THUMBNAIL_MAX_EDGE = 512;
const THUMBNAIL_TARGET_BYTES = 48 * 1024;

/** 缩略图阶梯：512 起步（小图不放大——长边 ≤ 档位直通原尺寸只压质量）。 */
const THUMBNAIL_LADDER: ReadonlyArray<readonly [number, number]> = [
  [THUMBNAIL_MAX_EDGE, 80],
  [384, 72],
  [256, 65],
];

/**
 * 把 dataURL 编码为缩略图副本（实时路下行用）。与 wire 阶梯同机制、不同
 * 目标：尺寸 + 字节双上限（wire 阶梯只管字节——1500×900 PNG 若 ≤70KB 直通
 * 仍解码为 5.4MB 位图）。编码不可行（GIF / 垃圾字节）→ null（调用方原图直通）。
 */
export async function encodeThumbnailDataUrl(dataUrl: string): Promise<string | null> {
  return encodeLadder(dataUrl, THUMBNAIL_LADDER, THUMBNAIL_TARGET_BYTES);
}

/**
 * 实时路下行缩略图化（图片下行三级管线批）：images 数组 → 逐图缩略副本。
 * EventStream.publish 对带图帧（tool.call.result / chat.message.completed）在
 * push 前调用——wire 常驻只承载缩略副本；编码不可行（GIF/垃圾字节/sharp 缺席）
 * → 原图直通（与快照路 capImagesBytes 降级序同）。原图仍随领域事件落库
 *（session.entryImage 按需拉取面）。空数组零异步开销。
 */
export async function thumbnailImagesOf(images: readonly string[]): Promise<string[]> {
  if (images.length === 0) return [];
  return Promise.all(images.map(async (url) => (await encodeThumbnailDataUrl(url)) ?? url));
}
