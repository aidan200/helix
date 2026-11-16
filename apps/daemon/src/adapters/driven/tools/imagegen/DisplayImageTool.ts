/**
 * DisplayImageTool —— display_image 图片显示工具（图片显示工具批，
 * 2026-11-16 用户提议采纳）。
 *
 * 事故现场（用户会话 4c4d3ebf「游戏UI分阶段设计与模型看图测试」）：
 * assistant 输出 markdown 图片语法 `![alt](/Users/本地绝对路径)` 与
 * `[点击打开](file://…)` 链接——聊天窗是 Web 渲染面，`<img src="/Users/…">`
 * 只会向应用 origin 发 404 请求（Chrome DOM 实测 naturalWidth=0 破图）、
 * `file://` 链接 WebView 安全面禁点。read 工具虽已支持图片下行（image
 * 内容块 → 聊天窗工具卡缩略图），但语义是「读」——模型需要「给用户看」时
 * 不可靠走这条路（更常直接输出 md 图片语法）。
 *
 * 本工具 = 语义明确的展示通道：paths（1-4 张）→ 读文件 →
 * detectImageMimeType 校验 → downscaleForContext（图片治理批 TR-315 同
 * 管线：1536 长边 JPEG/WebP q85，GIF/小图直通，失败直通）→ image 内容块
 * 返回（聊天窗工具卡缩略图已支持渲染 image 块）。文本面注记每张图的展示
 * 事实（尺寸/格式/压缩 note），模型与用户同屏可见。
 */
import type {
  AgentHarnessTool,
  AgentToolResult,
  ExecutionToolContext,
} from "../../../../adapters/driven/tools/vendor/pi-harness";
import { MAX_IMAGE_BYTES, detectImageMimeType } from "../../../../application/services/images";
import { downscaleForContext } from "../../../../application/services/imageDownscale";

/** 单次展示上限（与 chat 上行附件 ≤4 同口径）。 */
const MAX_IMAGES = 4;

export interface DisplayImageToolDeps {
  /** 图片压缩总闸（image_config.downscaleEnabled，运行期即热）；缺省 = 启用。 */
  readonly isDownscaleEnabled?: () => boolean;
}

const displayParameters = {
  type: "object",
  properties: {
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Local image file paths to display (relative or absolute; jpg/png/gif/webp/bmp)",
    },
  },
  required: ["paths"],
  additionalProperties: false,
} as const;

export function createDisplayImageTool(
  deps?: DisplayImageToolDeps,
): AgentHarnessTool<ExecutionToolContext, any, undefined> {
  return {
    name: "display_image",
    label: "display_image",
    description:
      "Display local image files directly in the chat window (reads → compresses → shows as image attachments visible to both you and the user). " +
      "Use this whenever the user should SEE an image (design drafts, screenshots, generated exports, saved artifacts) — " +
      "markdown image syntax like ![alt](/local/path) does NOT render in the chat window, and file:// links are not clickable.",
    parameters: displayParameters as any,
    async execute(_toolCallId, params, _onUpdate, { env }, _invocation, context): Promise<AgentToolResult<undefined>> {
      const { paths } = params as { paths?: string[] };
      if (!Array.isArray(paths) || paths.length === 0) {
        throw new Error("paths 必填（至少一张图片路径）");
      }
      if (paths.length > MAX_IMAGES) {
        throw new Error(`单次最多展示 ${MAX_IMAGES} 张（收到 ${paths.length} 张）——分多次调用`);
      }
      const blocks: { type: "text"; text: string }[] = [];
      const images: { type: "image"; data: string; mimeType: string }[] = [];
      const notes: string[] = [];
      for (const raw of paths) {
        const absoluteResult = await env.absolutePath(raw, context);
        if (!absoluteResult.ok) throw absoluteResult.error;
        const bytesResult = await env.readBinaryFile(absoluteResult.value, context);
        if (!bytesResult.ok) {
          throw new Error(`Could not read file: ${raw}. Error code: ${bytesResult.error.code}.`, {
            cause: bytesResult.error as Error,
          });
        }
        const bytes = bytesResult.value;
        const mimeType = detectImageMimeType(bytes);
        if (mimeType === undefined) {
          throw new Error(`${raw} 不是图片文件（支持 jpg/png/gif/webp/bmp）——文本内容请用 read 读取`);
        }
        // 图片治理管线（TR-315 同款 best-effort）：长边 >1536 降采样转码
        let outBytes = bytes;
        let outMime = mimeType;
        let downscaleNote = "";
        if (deps?.isDownscaleEnabled?.() ?? true) {
          const outcome = await downscaleForContext(bytes, mimeType);
          if (outcome !== null) {
            outBytes = outcome.bytes;
            outMime = outcome.mimeType;
            downscaleNote = `（${outcome.note}）`;
          }
        }
        if (outBytes.byteLength > MAX_IMAGE_BYTES) {
          const mb = (MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0);
          throw new Error(
            `${raw} 压缩后仍超 ${mb}MB 上限（${outBytes.byteLength} 字节）——请先用 bash 压缩/裁剪再展示`,
          );
        }
        images.push({ type: "image", data: Buffer.from(outBytes).toString("base64"), mimeType: outMime });
        notes.push(`${raw} [${outMime}]${downscaleNote}`);
      }
      blocks.push({
        type: "text",
        text: `已向用户展示 ${images.length} 张图片：${notes.join("；")}。（图片随本工具结果直接显示在对话中。）`,
      });
      return { content: [...blocks, ...images], details: undefined };
    },
  };
}
