import { IMAGEGEN_BASELINE_MODELS } from "@helix/protocol";
import type {
  ImageGenAvailability,
  ImageGenChannel,
  ImageGenModelListing,
  ImageGenRequest,
  ImageGenResult,
} from "../../../application/ports/outbound/ImageGenPort";

/**
 * OpenAiImageChannel —— openai 渠道（gpt-image 系列；凭证派生双模，批 v2）。
 *
 * 双模（凭证形态派生，优先序订阅 > key）：
 * - codex-backend：openai-codex OAuth 订阅登录态 → ChatGPT 后端
 *   `https://chatgpt.com/backend-api/codex/images/{generations,edits}`
 *   （Bearer access + chatgpt-account-id 头）。实测锚点（2026-11 探针）：
 *   generations = JSON {model,prompt,size}；edits = JSON {model,prompt,
 *   images:[{image_url:"data:<mime>;base64,…"}]}（非 multipart！）；计费走
 *   ChatGPT 计划额度 token 池；后端不校验 model 参数、响应无 model 回显
 *   ——不可枚举，服务端决定实际模型（listModels 返回不可枚举注记）。
 * - public-api：openai API key → 公开 API `/v1/images/generations`（json）
 *   + `/v1/images/edits`（multipart image[]——gpt-image 多参考图官方形态）。
 *   可枚举（GET /v1/models 过滤 gpt-image- 前缀——verify 动态发现数据源）。
 *
 * 认证单源 auth.json（AD-2）：双 getter 读现值（换 key/token 下次生效）。
 * 默认模型 = 基线首位（gpt-image-2；IMAGEGEN_BASELINE_MODELS 协议单源）。
 * 宽高比映射：gpt-image 正档仅 1024²/1536x1024/1024x1536——16:9/9:16 取
 * 最接近 3:2/2:3（近似，note 注记教 LLM/用户真相）；未知值不带 size。
 */

export interface OpenAiImageChannelOptions {
  /** 公开 API 模式凭据（auth.json openai provider；OAuth/缺失 → undefined）。 */
  readonly getApiKey: () => string | undefined;
  /** openai provider 凭据形态读面（api_key 判据）。 */
  readonly getCredentialType: () => "api_key" | "oauth" | undefined;
  /** 订阅模式凭据（auth.json openai-codex provider OAuth 现值读面）。 */
  readonly getOauthToken?: () => { readonly accessToken: string; readonly accountId?: string } | undefined;
  /**
   * 订阅模式刷新感知读面（过期 token 修复批）：pi-ai 锁内刷新后返回现值
   * （Models.getAuth 语义——刷新成功经 store.modify 落盘，返回后重读即新值；
   * 未配置 → undefined；刷新失败 → throw）。缺席时退回 getOauthToken 原始
   * 现值（测试形态；生产装配必注入——过期 access 直接发必 401）。
   */
  readonly getFreshOauthToken?: () =>
    | Promise<{ readonly accessToken: string; readonly accountId?: string } | undefined>
    | { readonly accessToken: string; readonly accountId?: string }
    | undefined;
  /** 配置面模型 getter（imagegen_config.openaiModel；"" = 渠道内置默认）。 */
  readonly getModel?: () => string;
  /** 公开 API base（缺省官方；测试用）。 */
  readonly baseUrl?: string;
  /** ChatGPT 后端 base（缺省官方；测试用）。 */
  readonly backendBaseUrl?: string;
  /** fetch 注入（测试面；缺省全局 fetch——daemon 内经 proxy-fetch 包装自动感知代理）。 */
  readonly fetchImpl?: typeof fetch;
}

/** gpt-image 系列宽高比 → size 档位（16:9/9:16 无精确档——最接近近似）。 */
export const OPENAI_SIZE_BY_RATIO: Readonly<Record<string, string>> = {
  "1:1": "1024x1024",
  "4:3": "1536x1024",
  "3:4": "1024x1536",
  "16:9": "1536x1024",
  "9:16": "1024x1536",
};

export const OPENAI_IMAGE_DEFAULT_MODEL = IMAGEGEN_BASELINE_MODELS.openai[0] ?? "gpt-image-2";

const GENERATE_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 20_000;

/** gpt-image 不支持精确 16:9/9:16 的注记（教真相——比例是近似档）。 */
const APPROXIMATE_RATIOS = new Set(["16:9", "9:16"]);

/** 订阅模式不可枚举注记（UI 直显真相——模型选择只是建议）。 */
export const CODEX_BACKEND_NON_ENUMERABLE_NOTE =
  "订阅通道无模型枚举端点（token scope 不覆盖 /v1/models），服务端决定实际模型——清单仅为建议值，可用自由输入覆写";

type WireMode = "codex-backend" | "public-api";

export function createOpenAiImageChannel(options: OpenAiImageChannelOptions): ImageGenChannel {
  const publicBaseUrl = (options.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
  const backendBaseUrl = (options.backendBaseUrl ?? "https://chatgpt.com/backend-api/codex").replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  /** 凭证派生（优先序：openai-codex OAuth 订阅 > openai API key）。同步原始读面（available/现状判定）。 */
  function resolveMode(): { mode: WireMode; token: string; accountId: string } | undefined {
    const oauth = options.getOauthToken?.();
    if (oauth !== undefined && oauth.accessToken.trim() !== "" && (oauth.accountId ?? "").trim() !== "") {
      return { mode: "codex-backend", token: oauth.accessToken, accountId: oauth.accountId as string };
    }
    if (options.getCredentialType() === "api_key" && (options.getApiKey() ?? "").trim() !== "") {
      return { mode: "public-api", token: options.getApiKey() as string, accountId: "" };
    }
    return undefined;
  }

  /** 订阅登录态失效报错（刷新失败/凭据残缺同形——不静默回落 API key，防悄悄消耗按量付费额度）。 */
  function subscriptionExpiredError(reason: string): Error {
    return new Error(
      `openai-codex 订阅登录态已失效（${reason}）——请重新订阅登录（设置 → 模型 → openai-codex → 订阅登录）`,
    );
  }

  /**
   * 请求路径凭证派生（generate/listModels）：订阅态在场时先经刷新感知读面取现值
   * （过期 token 修复批——pi-ai 锁内刷新只活在 Models.getAuth，此前生图从不走它，
   * access 过期后持续发旧 token 401）。刷新失败显式报错教重新登录，不回落 key。
   */
  async function resolveWire(): Promise<{ mode: WireMode; token: string; accountId: string } | undefined> {
    const oauth = options.getOauthToken?.();
    if (oauth !== undefined && oauth.accessToken.trim() !== "" && (oauth.accountId ?? "").trim() !== "") {
      if (options.getFreshOauthToken === undefined) {
        return { mode: "codex-backend", token: oauth.accessToken, accountId: oauth.accountId as string };
      }
      let fresh: Awaited<ReturnType<NonNullable<typeof options.getFreshOauthToken>>>;
      try {
        fresh = await options.getFreshOauthToken();
      } catch (err) {
        throw subscriptionExpiredError(`刷新失败：${(err as Error).message}`);
      }
      if (fresh === undefined) {
        // 刷新感知读面报未配置（并发登出——权威读面）→ 订阅分支不成立，
        // 不回头信原始读的残影，按派生优先序直接走 key 判据。
        if (options.getCredentialType() === "api_key" && (options.getApiKey() ?? "").trim() !== "") {
          return { mode: "public-api", token: options.getApiKey() as string, accountId: "" };
        }
        return undefined;
      }
      if (fresh.accessToken.trim() === "" || (fresh.accountId ?? "").trim() === "") {
        throw subscriptionExpiredError("凭据残缺");
      }
      return { mode: "codex-backend", token: fresh.accessToken, accountId: fresh.accountId as string };
    }
    return resolveMode();
  }

  function headersOf(wire: { mode: WireMode; token: string; accountId: string }): Record<string, string> {
    return wire.mode === "codex-backend"
      ? { Authorization: `Bearer ${wire.token}`, "chatgpt-account-id": wire.accountId }
      : { Authorization: `Bearer ${wire.token}` };
  }

  return {
    id: "openai",
    label: "OpenAI（gpt-image 系列；订阅登录态或 API key）",
    available(): ImageGenAvailability {
      const wire = resolveMode();
      if (wire !== undefined) return { ok: true };
      return {
        ok: false,
        reason: "未配置可用凭据：openai-codex 订阅登录态（OAuth）或 openai API key 任一即可（设置 → 模型录入）",
      };
    },
    async listModels(): Promise<ImageGenModelListing> {
      const wire = await resolveWire();
      if (wire === undefined) throw new Error("openai 渠道不可用：未配置凭据");
      if (wire.mode === "codex-backend") {
        return { enumerable: false, models: [], note: CODEX_BACKEND_NON_ENUMERABLE_NOTE };
      }
      const response = await doFetch(`${publicBaseUrl}/v1/models`, {
        headers: headersOf(wire),
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => ({}))) as { data?: Array<{ id?: string }>; error?: { message?: string } };
      if (!response.ok) {
        throw new Error(`openai 模型列举 HTTP ${response.status}：${body.error?.message ?? "无错误详情"}`);
      }
      const models = (body.data ?? [])
        .map((m) => m.id ?? "")
        .filter((id) => id.startsWith("gpt-image-"))
        .sort();
      return { enumerable: true, models };
    },
    async generate(request: ImageGenRequest): Promise<ImageGenResult> {
      const wire = await resolveWire();
      if (wire === undefined) {
        throw new Error("openai 渠道不可用：未配置凭据（openai-codex 订阅登录态或 openai API key）");
      }
      const configuredModel = options.getModel?.() ?? "";
      const model = request.model?.trim() || configuredModel.trim() || OPENAI_IMAGE_DEFAULT_MODEL;
      const headers = headersOf(wire);
      const size = request.aspectRatio !== undefined ? OPENAI_SIZE_BY_RATIO[request.aspectRatio] : undefined;

      let response: Response;
      if (request.images === undefined || request.images.length === 0) {
        // 文生图：json 端点（双模同形——后端实测接受同形 JSON；n 固定 1 成本护栏）
        const base = wire.mode === "codex-backend" ? backendBaseUrl : publicBaseUrl;
        response = await doFetch(`${base}${wire.mode === "codex-backend" ? "" : "/v1"}/images/generations`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ model, prompt: request.prompt, ...(size !== undefined ? { size } : {}), n: 1 }),
          signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
        });
      } else if (wire.mode === "codex-backend") {
        // 图生图/编辑：后端 JSON 形态（实测锚点：images[{image_url: data URL}]，multipart 被拒）
        response = await doFetch(`${backendBaseUrl}/images/edits`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            prompt: request.prompt,
            ...(size !== undefined ? { size } : {}),
            images: request.images.map((img) => ({ image_url: `data:${img.mimeType};base64,${img.data}` })),
          }),
          signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
        });
      } else {
        // 图生图/编辑：公开 API multipart 端点（image[] 数组——gpt-image 多参考图官方形态）
        const form = new FormData();
        form.append("model", model);
        form.append("prompt", request.prompt);
        if (size !== undefined) form.append("size", size);
        for (const [i, image] of request.images.entries()) {
          form.append("image[]", new Blob([Buffer.from(image.data, "base64")], { type: image.mimeType }), `ref-${i}.png`);
        }
        response = await doFetch(`${publicBaseUrl}/v1/images/edits`, {
          method: "POST",
          headers,
          body: form,
          signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
        });
      }
      const body = (await response.json().catch(() => ({}))) as OpenAiImagesResponse;
      if (!response.ok) {
        throw new Error(`openai 渠道 HTTP ${response.status}：${body.error?.message ?? "无错误详情"}`);
      }
      const outputs = body.data?.filter((d) => d.b64_json !== undefined) ?? [];
      if (outputs.length === 0) {
        throw new Error(
          "openai 渠道响应无 b64_json（url-only 返回是 dall-e 系行为——请用 gpt-image 系列模型）",
        );
      }
      return {
        provider: "openai",
        model,
        images: outputs.map((d) => ({ data: d.b64_json as string, mimeType: d.mime_type ?? "image/png" })),
      };
    },
  };
}

/** openai images 端点响应（宽松形状——b64_json 为 gpt-image 系列回传面）。 */
interface OpenAiImagesResponse {
  data?: Array<{ b64_json?: string; mime_type?: string }>;
  error?: { message?: string };
}

export { APPROXIMATE_RATIOS as OPENAI_APPROXIMATE_RATIOS };
