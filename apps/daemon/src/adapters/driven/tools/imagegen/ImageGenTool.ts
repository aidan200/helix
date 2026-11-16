import type {
  AgentHarnessTool,
  AgentToolResult,
  ExecutionToolContext,
} from "../../../../adapters/driven/tools/vendor/pi-harness";
import type {
  ImageGenInputImage,
  ImageGenRequest,
  ImageGenResult,
} from "../../../../application/ports/outbound/ImageGenPort";
import { MAX_IMAGE_BYTES, detectImageMimeType } from "../../../../application/services/images";
import { downscaleForContext } from "../../../../application/services/imageDownscale";

/**
 * ImageGenTool —— generate_image 多渠道生图工具（多渠道生图批 v1）。
 *
 * 渠道路由经 ImageGenPort（ImageGenService）：channel 缺省 = 配置面
 * defaultChannel（"" = 自动：注册序取首个可用）；可用性与模型解析在渠道
 * 实现内。产物 image 块走工具结果现成下行链路（entry.images → 气泡卡片
 * 渲染——browser 截图同款；会话历史持久化，不落盘——需要保存时模型按
 * 用户指定路径写文件）。
 *
 * 参考图（images 参数）是**文件路径**形态——LLM 看过的图（上行/工具结果
 * image 块）拿不到 base64 文本，路径才是模型可操作输入（codex image_gen
 * 同款）；工具读文件 + 魔数探测（jpg/png/gif/webp/bmp），单张 ≤2MB、
 * 至多 4 张（MAX_IMAGES_PER_MESSAGE 同值护栏——成本与上下文体积）。
 *
 * 产物体积守卫（生图产物豁免批）：>2MB（MAX_IMAGE_BYTES）且压缩总闸开 →
 * 原图先落盘（persistOriginal 注入——缺席回退纯压缩）+ downscaleForContext
 * 降采样替换对话内副本 + note 双注记（落盘路径 + 降采样事实）；压不动直通
 * 原样。原图质量不再因体积守卫受损（对话内是预览，终态在磁盘）。
 */

/** 工具注入面（薄壳：port 路由 + 压缩总闸；CoreToolExecutor 条件注册）。 */
export interface ImageGenToolDeps {
  /** 生图端口（渠道注册表 + 路由；组合根装配 ImageGenService）。 */
  readonly generate: (request: ImageGenRequest & { channel?: string }) => Promise<ImageGenResult>;
  /** 可用渠道 id 清单读面（工具描述动态提示——缺席不提示）。 */
  readonly availableChannelIds?: () => readonly string[];
  /** 图片压缩总闸（image_config.downscaleEnabled，运行期即热；缺省 = 启用）。 */
  readonly isDownscaleEnabled?: () => boolean;
  /**
   * 产物原图落盘（生图产物豁免批）：>2MB 且触发压缩时原图写文件，返回
   * 落盘路径（text 注记给模型/用户——需要原图可直取，对话内展示压缩预览
   * 不再是有损终态）。失败/缺席 → 回退纯降采样注记（行为不炸）。
   */
  readonly persistOriginal?: (image: { data: string; mimeType: string }) => Promise<string>;
}

const ASPECT_RATIOS = ["1:1", "4:3", "3:4", "16:9", "9:16"] as const;
/** 参考图上限（Google Nano Banana 官方上限 14——两渠道取交集约束；openai
 *  edits multipart 官方支持 ≥14，以官方最严约束为准）。 */
const MAX_REFERENCE_IMAGES = 14;

const generateParameters = {
  type: "object",
  properties: {
    prompt: { type: "string", description: "生成指令（编辑场景 = 对参考图的修改说明）" },
    aspect_ratio: {
      type: "string",
      description: `宽高比（${ASPECT_RATIOS.join("/")}；缺省 1:1。openai 渠道 16:9/9:16 为最接近档近似）`,
    },
    channel: { type: "string", description: "生图渠道 id（openai/google；缺省 = 设置面默认渠道或自动取可用渠道）" },
    model: { type: "string", description: "渠道内模型覆盖（缺省 = 设置面渠道默认模型）" },
    images: {
      type: "array",
      items: { type: "string" },
      description: `参考图文件路径（图生图/编辑；相对 cwd；jpg/png/gif/webp/bmp；至多 ${MAX_REFERENCE_IMAGES} 张、单张 ≤2MB）`,
    },
  },
  required: ["prompt"],
  additionalProperties: false,
} as const;

/** 参考图路径 → base64（沙箱感知：env.absolutePath + readBinaryFile——与
 *  read 工具同款读面，沙箱开启时同一拦截面）；魔数探测 + 体积护栏。 */
async function loadReferenceImages(
  paths: readonly string[],
  env: ExecutionToolContext["env"],
  context: Parameters<AgentHarnessTool<ExecutionToolContext, any, any>["execute"]>[5],
): Promise<ImageGenInputImage[]> {
  if (paths.length > MAX_REFERENCE_IMAGES) {
    throw new Error(`参考图至多 ${MAX_REFERENCE_IMAGES} 张（收到 ${paths.length}）`);
  }
  const out: ImageGenInputImage[] = [];
  for (const rel of paths) {
    const absoluteResult = await env.absolutePath(rel, context);
    if (!absoluteResult.ok) throw absoluteResult.error;
    const bytesResult = await env.readBinaryFile(absoluteResult.value, context);
    if (!bytesResult.ok) {
      throw new Error(`参考图读取失败 [${rel}]：错误码 ${bytesResult.error.code}`);
    }
    const bytes = bytesResult.value;
    const mimeType = detectImageMimeType(bytes);
    if (mimeType === undefined) {
      throw new Error(`参考图 [${rel}] 不是支持的图片格式（jpg/png/gif/webp/bmp 的静态图）`);
    }
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      const mb = (MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0);
      throw new Error(`参考图 [${rel}] 超过 ${mb}MB 上限（先压缩或降采样后再传入）`);
    }
    out.push({ data: Buffer.from(bytes).toString("base64"), mimeType });
  }
  return out;
}

export function createImageGenTool(deps: ImageGenToolDeps): AgentHarnessTool<ExecutionToolContext, any, undefined> {
  return {
    name: "generate_image",
    label: "generate_image",
    description:
      "生成或编辑图片（多渠道：openai gpt-image 系列 / google Nano Banana 系列；缺省按设置面默认渠道，未配置时自动取首个可用渠道）。" +
      "文生图传 prompt；图生图/编辑另传 images 参考图文件路径。生成结果直接以图片展示在对话中，不落盘——需要保存时按用户指定路径写文件。",
    parameters: generateParameters as any,
    async execute(toolCallId, params, _onUpdate, { env }, _invocation, context): Promise<AgentToolResult<undefined>> {
      void toolCallId;
      const {
        prompt,
        aspect_ratio: aspectRatio,
        channel,
        model,
        images,
      } = params as {
        prompt?: string;
        aspect_ratio?: string;
        channel?: string;
        model?: string;
        images?: string[];
      };
      if (prompt === undefined || prompt.trim() === "") {
        throw new Error("prompt 必填（生成指令不能为空）");
      }
      if (aspectRatio !== undefined && !(ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
        throw new Error(`aspect_ratio 应为 ${ASPECT_RATIOS.join("/")} 之一（收到 ${JSON.stringify(aspectRatio)}）`);
      }
      const referenceImages =
        images === undefined || images.length === 0 ? undefined : await loadReferenceImages(images, env, context);
      const result = await deps.generate({
        prompt: prompt.trim(),
        images: referenceImages,
        ...(aspectRatio !== undefined ? { aspectRatio } : {}),
        ...(model !== undefined && model.trim() !== "" ? { model: model.trim() } : {}),
        ...(channel !== undefined && channel.trim() !== "" ? { channel: channel.trim() } : {}),
      });
      // 体积守卫：超限降采样（生图产物豁免批：先原图落盘再换压缩副本——
      // 对话内是预览不是终态，text 注记落盘路径供直取原图）
      const notes: string[] = [];
      const downscaled = await Promise.all(
        result.images.map(async (image) => {
          const bytes = Buffer.from(image.data, "base64");
          if (bytes.byteLength <= MAX_IMAGE_BYTES) return image;
          if (deps.isDownscaleEnabled?.() ?? true) {
            const outcome = await downscaleForContext(new Uint8Array(bytes), image.mimeType);
            if (outcome !== null) {
              const saved =
                deps.persistOriginal === undefined
                  ? null
                  : await deps.persistOriginal(image).catch(() => null);
              notes.push(
                saved !== null
                  ? `产物超 ${(MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0)}MB：原图已存 ${saved}，对话内为压缩预览（${outcome.note}）`
                  : `产物超 ${(MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0)}MB 已降采样（${outcome.note}）`,
              );
              return { data: Buffer.from(outcome.bytes).toString("base64"), mimeType: outcome.mimeType };
            }
          }
          return image;
        }),
      );
      const ratioNote = aspectRatio === "16:9" || aspectRatio === "9:16"
        ? "（openai 渠道该比例为最接近档近似）"
        : "";
      const text =
        `已生成 ${downscaled.length} 张图（渠道 ${result.provider} / 模型 ${result.model}` +
        `${aspectRatio !== undefined ? ` / 比例 ${aspectRatio}${ratioNote}` : ""}）。` +
        "图片随本工具结果直接展示；需要保存到文件时按用户指定路径写入。" +
        (notes.length > 0 ? ` ${notes.join("；")}。` : "");
      return {
        content: [
          { type: "text", text },
          ...downscaled.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
        ],
        details: undefined,
      };
    },
  };
}
