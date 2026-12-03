/**
 * 图片附件编解码（图片上下行，设计裁决：全链 base64 data URL）。
 *
 * 纯函数无 IO、无状态（非 Service——application 核心共享工具，供多域消费）：
 * - parseDataUrlImages：上行入口校验 + 解码（数量/格式/尺寸三防护，超限抛
 *   中文 Error——ChatService 消息发送前调用，错误直达用户）。
 * 消费面：ChatService（本层）/ AgentRuntime 与 FakeAgentEngine（引擎面双
 * 实现同源解码——pi-engine runtime 受 arch 约束不 import domain，故落
 * application 核心）/ BrowserTools 与 CoreToolExecutor（下行截图提取）。
 * 单一编解码源，防双实现漂移。
 */
import type { ErrorCode } from "@helix/protocol";

/** 单条消息图片上限（协议 v0.10 ChatSendPayload.images 约束）。 */
export const MAX_IMAGES_PER_MESSAGE = 4;

/** 单张图片解码后字节上限（2MB）。 */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** 合法图片 mimeType（pi ImageContent 支持集，read 工具同源口径）。 */
const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"] as const;

/** data URL 形状：`data:<mime>;base64,<payload>`（payload 为合法 base64 字符）。 */
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|gif|webp|bmp));base64,([A-Za-z0-9+/=]+)$/;

/** 解码后的图片（base64 数据 + mimeType；≡ pi ImageContent 去掉 type 标签）。 */
export interface DecodedImage {
  readonly mimeType: string;
  /** base64 编码字节（不解码为二进制——pi ImageContent 即此形状） */
  readonly data: string;
}

/**
 * 图片附件校验错误：超限/坏格式/超大/生成中带图。中文文案直达用户
 * ——WS handler 据 code 判别转 connection.error 点对点回执（同
 * SteerTargetNotRunningError 先例，TR-AD-21 形态；additive code 判别
 * 契约，err.name 字符串判别退役）。
 */
export class ImageValidationError extends Error {
  /** 错误码：值 = 既有回码映射，判别契约从 name 字符串改码匹配。 */
  readonly code: ErrorCode = "command.invalid_payload";
  constructor(message: string) {
    super(message);
    this.name = "ImageValidationError";
  }
}

/** base64 结构校验（评审 low #63：DATA_URL_RE 只把字符集，错位/多余 padding
 *  能过闸）。规则：padding 只允许尾部且 ≤2；带 padding 时总长须被 4 整除；
 *  body（去 padding）长度 mod 4 ∈ {0,2,3}——mod 4 === 1 不可能由任何字节序列
 *  编码出（裸 base64 无 padding 形态照收：长度 mod 4 = 2/3 且字节数公式仍准）。 */
export function isStructurallyValidBase64(base64: string): boolean {
  if (base64.length === 0) return false;
  const padAt = base64.indexOf("=");
  const body = padAt === -1 ? base64 : base64.slice(0, padAt);
  const pad = padAt === -1 ? "" : base64.slice(padAt);
  if (pad.length > 2 || /[^=]/.test(pad)) return false; // 尾部段必须全 "="（且 ≤2）
  if (body.length % 4 === 1) return false;
  if (pad.length > 0 && base64.length % 4 !== 0) return false;
  return true;
}

/** base64 字符串的解码后字节数（padding 折算；无需真实解码，长度推导——
 *  对裸 base64（无 padding，长度 mod 4 = 2/3）同样成立）。 */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * 单张 data URL 形态解码（无数量/尺寸上限）：合法 image/* + base64 结构 →
 * {mimeType,data}；不合法抛 ImageValidationError。上限归调用面——「原图→压缩」
 * 入口（冷恢复预热）正因图大才需要压缩，复用上行 2MB 门会把最该压的图
 * 挡在外面；上行附件路径（parseDataUrlImages）在此之上叠加上限。
 */
export function parseDataUrlUnbounded(url: string, label = ""): DecodedImage {
  const match = url.match(DATA_URL_RE);
  if (!match || match[1] === undefined || match[2] === undefined) {
    throw new ImageValidationError(`${label}图片不是合法的 base64 data URL（应为 data:image/…;base64,… 形式）`);
  }
  const { 1: mimeType, 2: data } = match;
  // 结构闸（评审 low #63）：字符集之外还要形态合法——畸形串进 provider 会
  // 在上行链末端才炸，且 base64ByteLength 的尺寸护栏对畸形串失真。
  if (!isStructurallyValidBase64(data)) {
    throw new ImageValidationError(`${label}图片 base64 结构非法（padding 位置/长度不符 base64 规则）`);
  }
  return { mimeType, data };
}

/**
 * 上行校验 + 解码：数量 ≤4、逐张 data URL 合法（image/* + base64）、
 * 单张解码后 ≤2MB——任一不满足抛中文 Error（消息不落盘、引擎不驱动）。
 */
export function parseDataUrlImages(images: readonly string[]): DecodedImage[] {
  if (images.length > MAX_IMAGES_PER_MESSAGE) {
    throw new ImageValidationError(
      `图片附件最多 ${MAX_IMAGES_PER_MESSAGE} 张（收到 ${images.length} 张）`,
    );
  }
  const out: DecodedImage[] = [];
  for (const [index, url] of images.entries()) {
    const { mimeType, data } = parseDataUrlUnbounded(url, `第 ${index + 1} 张`);
    const bytes = base64ByteLength(data);
    if (bytes > MAX_IMAGE_BYTES) {
      throw new ImageValidationError(
        `第 ${index + 1} 张图片超过 ${(MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0)}MB 上限（解码后约 ${bytes} 字节）`,
      );
    }
    out.push({ mimeType, data });
  }
  return out;
}

/**
 * 下行提取：工具结果 content 块中的 image 块 → data URL 数组
 * （pi AgentToolResult.content = (TextContent | ImageContent)[]；CoreToolExecutor
 * 执行面与 PiAgentEngineAdapter 事件面同源提取——文本拼接 textOfResult
 * 不动，图片另走 images 通道）。
 */
export function imagesOfContent(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    const b = block as { type?: unknown; data?: unknown; mimeType?: unknown };
    if (b?.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      out.push(`data:${b.mimeType};base64,${b.data}`);
    }
  }
  return out;
}

/**
 * UI 展示通道提取（图片双面分离批，2026-11-17）：工具结果的「给用户看的图」
 * 与「给模型看的图」（content image 块 → pi messages）分离。
 *
 * 规则：uiImages 显式存在（含空数组）→ 完全替代 content 提取（压缩场景
 * 压缩版+原图不重复显示；空数组 = 工具诚实声明 UI 无图）；undefined →
 * 回落 imagesOfContent（现状语义，read/browser 等工具零漂移）。
 * 两个调用点（CoreToolExecutor / PiAgentEngineAdapter tool_execution_end）
 * 同源用本函数——UI 面永不经 pi messages（LLM 零感知）。
 */
export function displayImagesOfResult(result: {
  content?: unknown;
  uiImages?: readonly string[];
}): string[] {
  if (result.uiImages !== undefined) return [...result.uiImages];
  return imagesOfContent(result.content);
}


export { IMAGE_MIME_TYPES };

// ── 图片魔数探测（jpg/png/gif/webp/bmp；多渠道生图批 v1 自 ReadTool 上移
//    单源——read 工具与 generate_image 参考图解码共用；png 排除 aPNG——
//    pi image.js 语义的简化面）────────────────────────────

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 图片魔数探测（jpg/png/gif/webp/bmp；未知/动画格式 undefined）。 */
export function detectImageMimeType(buffer: Uint8Array): string | undefined {
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return buffer[3] === 0xf7 ? undefined : "image/jpeg";
  if (startsWith(buffer, PNG_SIGNATURE) && readAscii(buffer, 12, 4) === "IHDR") {
    return isAnimatedPng(buffer) ? undefined : "image/png";
  }
  const head = readAscii(buffer, 0, 6);
  if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  if (readAscii(buffer, 0, 4) === "RIFF" && readAscii(buffer, 8, 4) === "WEBP") return "image/webp";
  if (readAscii(buffer, 0, 2) === "BM" && buffer.length >= 26) return "image/bmp";
  return undefined;
}

function startsWith(buffer: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, i) => buffer[i] === byte);
}

function readAscii(buffer: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = offset; i < offset + length && i < buffer.length; i++) {
    out += String.fromCharCode(buffer[i]!);
  }
  return out;
}

/** aPNG 探测（acTL 块先于 IDAT 出现即动画）。 */
function isAnimatedPng(buffer: Uint8Array): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= buffer.length) {
    const chunkLength = readUint32BE(buffer, offset);
    const chunkType = readAscii(buffer, offset + 4, 4);
    if (chunkType === "acTL") return true;
    if (chunkType === "IDAT") return false;
    const next = offset + 8 + chunkLength + 4;
    if (next <= offset || next > buffer.length) return false;
    offset = next;
  }
  return false;
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
  return (
    (buffer[offset] ?? 0) * 0x1000000 +
    ((buffer[offset + 1] ?? 0) << 16) +
    ((buffer[offset + 2] ?? 0) << 8) +
    (buffer[offset + 3] ?? 0)
  );
}
