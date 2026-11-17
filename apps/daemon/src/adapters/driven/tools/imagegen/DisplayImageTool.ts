/**
 * DisplayImageTool —— display_image 图片展示工具（图片双面分离批重写，
 * 2026-11-17）。
 *
 * 语义：展示不进对话上下文，只给用户看——
 * - uiImages（UI 专用通道）：原图 dataURL，聊天窗工具卡渲染；**永不进
 *   pi messages/LLM 上下文**（displayImagesOfResult 提取面替代 content
 *   提取——CoreToolExecutor/PiAgentEngineAdapter 两点接线）。
 * - content（LLM 面）：仅 text 标识（路径 + mime + 字节数）——模型知道
 *   展示了什么、在哪，但看不到图片内容（省 vision token；文件本就在
 *   用户机器上，模型需要内容时用 read 读）。
 *
 * 原图不降采样、无体积上限（展示面无 LLM 接口约束——与 read 的 2MB
 * 硬顶是两个面）；冷恢复后 wire 单图预算（96KB）可能把原图换成省略
 * 说明卡（WKWebView 大帧保护），原图始终在磁盘路径上。
 *
 * 迭代史：初版（图片显示工具批 2026-11-16）image 块走 content（LLM+UI
 * 同源，read 同链路 + downscale）——双面分离批改为 UI 专用通道。
 */
import type {
  AgentHarnessTool,
  AgentToolResult,
  ExecutionToolContext,
} from "../../../../adapters/driven/tools/vendor/pi-harness";
import { detectImageMimeType } from "../../../../application/services/images";

/** 单次展示上限（与 chat 上行附件 ≤4 同口径）。 */
const MAX_IMAGES = 4;

/** UI 专用通道扩展（vendor AgentToolResult 无此字段——工具面本地声明）。 */
type DisplayImageResult = AgentToolResult<undefined> & { uiImages?: string[] };

const kb = (n: number): string => `${Math.round(n / 1024)}KB`;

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

export function createDisplayImageTool(): AgentHarnessTool<ExecutionToolContext, any, undefined> {
  return {
    name: "display_image",
    label: "display_image",
    description:
      "Display local image files directly in the chat window for the USER (images render in the tool card at original quality). " +
      "The images are NOT sent to your context — you only receive path/format/size identifiers; use read if you need to see the image content yourself. " +
      "Use this whenever the user should SEE an image (design drafts, screenshots, generated exports, saved artifacts) — " +
      "markdown image syntax like ![alt](/local/path) does NOT render in the chat window, and file:// links are not clickable.",
    parameters: displayParameters as any,
    async execute(_toolCallId, params, _onUpdate, { env }, _invocation, context): Promise<DisplayImageResult> {
      const { paths } = params as { paths?: string[] };
      if (!Array.isArray(paths) || paths.length === 0) {
        throw new Error("paths 必填（至少一张图片路径）");
      }
      if (paths.length > MAX_IMAGES) {
        throw new Error(`单次最多展示 ${MAX_IMAGES} 张（收到 ${paths.length} 张）——分多次调用`);
      }
      const uiImages: string[] = [];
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
        // 原图直进 UI 通道（不降采样——展示质量优先；体积无上限）
        uiImages.push(`data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`);
        notes.push(`${raw}（${mimeType}，${kb(bytes.byteLength)}）`);
      }
      return {
        content: [
          {
            type: "text",
            text:
              `已向用户展示 ${uiImages.length} 张图片（不经模型上下文，模型仅见本标识；需要图片内容请用 read 读取）：` +
              notes.join("；") +
              "。",
          },
        ],
        details: undefined,
        uiImages,
      };
    },
  };
}
