/**
 * 附件图片压缩（chat 上行图片治理批；codex 客户端压缩先例——codex-rs
 * utils/image MAX_DIMENSION=2048 上传前 resize）。
 *
 * 策略对齐 daemon downscaleForContext（application/services/imageDownscale.ts
 * ——sharp/node 实现，前端不可复用，此处 canvas 同口径自实现）：
 * - 长边 > 1536 或字节 > 200KB → 重编码（长边缩到 1536；q0.85）
 * - 源 mime 带 alpha 语义（png/webp）→ image/webp；jpeg/bmp → image/jpeg
 * - GIF（动图语义）与小图（<200KB 且长边 ≤1536）直通
 * - 产物解码后仍 >2MB（ATTACH_MAX_BYTES = daemon MAX_IMAGE_BYTES 同源）
 *   → oversize：拒绝入草稿（daemon 校验是最后防线，别再撞静默拒绝）
 * - 解码失败（HEIC on Chromium / 损坏图）：白名单内且 <2MB → passthrough
 *   （daemon 兜底）；白名单外 → undecodable 拒绝
 * - WKWebView（macOS Tauri / Safari 内核）不支持 canvas 编码 webp：
 *   toDataURL("image/webp") 静默回退 png 无损（密集 UI 图缩放后仍 >2MB）。
 *   产物 mime 前缀校验（encodedAsRequested）不匹配 → 降级二次编码
 *   image/jpeg（白底 destination-over 铺底——jpeg 无 alpha 通道）。
 *   实测 2613KB 游戏截图：webp q85=127KB / jpeg q85=212KB / png 回退=2254KB❌
 *
 * 依赖注入（CompressEnv）：jsdom 无 canvas 实现——组件测试 mock 本模块，
 * 本模块测试注入 fake env；browserEnv 为生产缺省。
 */

/** 触发压缩的长边阈值（daemon DOWNSCALE_MAX_EDGE 同源口径）。 */
export const COMPRESS_MAX_EDGE = 1536;

/** 单张解码后字节上限（daemon images.ts MAX_IMAGE_BYTES 同源）。 */
export const ATTACH_MAX_BYTES = 2 * 1024 * 1024;

/** 小图直通阈值：字节 < 200KB 且长边 ≤1536 → 不动（治理收益趋零）。 */
export const SMALL_BYTES = 200 * 1024;

/** 解码后的附件（尺寸 + 原始 data URL 作重绘源）。 */
export interface DecodedAttachment {
  readonly width: number;
  readonly height: number;
  readonly dataUrl: string;
}

/** 压缩产物：入草稿分流依据。 */
export type CompressOutcome =
  | { readonly status: "passthrough"; readonly dataUrl: string }
  | { readonly status: "compressed"; readonly dataUrl: string }
  /** 压缩后仍超限（dataUrl 为压缩产物，仅供参考不入草稿） */
  | { readonly status: "oversize"; readonly dataUrl: string }
  /** 无法解码（HEIC on Chromium 等）——拒绝 */
  | { readonly status: "undecodable" };

/** 编解码依赖面（jsdom 无 canvas——测试注入 fake；生产 browserEnv）。 */
export interface CompressEnv {
  decode(dataUrl: string): Promise<DecodedAttachment | null>;
  reencode(image: DecodedAttachment, mime: "image/webp" | "image/jpeg"): Promise<string | null>;
}

/** toDataURL 产物是否真的是请求的 mime（WKWebView webp 请求会静默回退 png）。 */
export function encodedAsRequested(dataUrl: string, mime: string): boolean {
  return dataUrl.startsWith(`data:${mime}`);
}

/** 压缩缺省 env：Image 解码 + canvas 重编码（生产；jsdom 下 decode 恒 null）。 */
export const browserEnv: CompressEnv = {
  async decode(dataUrl: string): Promise<DecodedAttachment | null> {
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("image decode failed"));
        img.src = dataUrl;
      });
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
      return { width: img.naturalWidth, height: img.naturalHeight, dataUrl };
    } catch {
      return null;
    }
  },
  async reencode(image: DecodedAttachment, mime: "image/webp" | "image/jpeg"): Promise<string | null> {
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("image decode failed"));
        img.src = image.dataUrl;
      });
      // 长边缩到 COMPRESS_MAX_EDGE 内（小图不放大：scale 封顶 1）
      const scale = Math.min(1, COMPRESS_MAX_EDGE / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const ctx = canvas.getContext("2d");
      if (ctx === null) return null;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      // jpeg 无 alpha 通道：透明区不铺底会变黑——destination-over 白底铺在内容之下
      if (mime === "image/jpeg") {
        ctx.globalCompositeOperation = "destination-over";
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      return canvas.toDataURL(mime, 0.85);
    } catch {
      return null;
    }
  },
};

/** data URL mime 提取（无扩展名信任问题——FileReader 产物由浏览器标注）。 */
function mimeOf(dataUrl: string): string {
  const m = /^data:([^;,]+)/.exec(dataUrl);
  return m?.[1] ?? "";
}

/**
 * base64 尾段 → 解码后字节数（padding 折算；与 daemon images.ts
 * base64ByteLength 同式——前端无跨 app 共享包，公式复制单源注释互指）。
 */
function decodedBytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

/** 压缩单张附件（见模块头策略矩阵）。 */
export async function compressAttachment(
  dataUrl: string,
  env: CompressEnv = browserEnv,
): Promise<CompressOutcome> {
  const mime = mimeOf(dataUrl);
  if (mime === "image/gif") return { status: "passthrough", dataUrl }; // 动图语义不重编码
  const bytes = decodedBytes(dataUrl);
  // 白名单口径与 daemon DATA_URL_RE 同源：png/jpeg/gif/webp/bmp
  const whitelisted =
    mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/bmp";
  const decoded = await env.decode(dataUrl);
  if (decoded === null) {
    if (whitelisted && bytes < ATTACH_MAX_BYTES) return { status: "passthrough", dataUrl };
    return { status: "undecodable" };
  }
  const longEdge = Math.max(decoded.width, decoded.height);
  if (bytes < SMALL_BYTES && longEdge <= COMPRESS_MAX_EDGE) {
    return { status: "passthrough", dataUrl };
  }
  // 触发压缩：png/webp 源（透明语义）→ webp；jpeg/bmp → jpeg
  const targetMime =
    mime === "image/png" || mime === "image/webp" ? ("image/webp" as const) : ("image/jpeg" as const);
  let reencoded = await env.reencode(decoded, targetMime);
  // WKWebView webp 编码缺失：产物被静默回退成 png（无损，密集图压不动）→ jpeg 降级
  if (
    reencoded !== null &&
    targetMime === "image/webp" &&
    !encodedAsRequested(reencoded, "image/webp")
  ) {
    reencoded = await env.reencode(decoded, "image/jpeg");
  }
  if (reencoded !== null) {
    if (decodedBytes(reencoded) < ATTACH_MAX_BYTES) return { status: "compressed", dataUrl: reencoded };
    return { status: "oversize", dataUrl: reencoded };
  }
  // 编码失败兜底：原尺寸字节已合规则直通（daemon 兜底），否则无路可走
  if (bytes < ATTACH_MAX_BYTES) return { status: "passthrough", dataUrl };
  return { status: "oversize", dataUrl };
}
