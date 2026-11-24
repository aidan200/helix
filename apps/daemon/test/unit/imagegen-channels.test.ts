import { describe, expect, test } from "bun:test";
import {
  createOpenAiImageChannel,
  OPENAI_IMAGE_DEFAULT_MODEL,
  OPENAI_SIZE_BY_RATIO,
} from "../../src/adapters/driven/imagegen/OpenAiImageChannel";
import { createGoogleImageChannel, GOOGLE_IMAGE_DEFAULT_MODEL } from "../../src/adapters/driven/imagegen/GoogleImageChannel";

/** 最小合法 PNG（魔数 + IHDR chunk + 空 IDAT——detectImageMimeType 判 image/png）。 */
const PNG_B64 = Buffer.from(
  Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // 签名
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, // IHDR length+type
    0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, // 1x1 8bit RGBA
    0, 0, 0, 0, // IHDR CRC（探测不校验）
    0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54, // 空 IDAT（isAnimatedPng 判 false）
  ]),
).toString("base64");

/** fetch 替身：记录调用 + 按 URL 路由响应。 */
function fetchRecorder(routes: Record<string, () => Response>) {
  const calls: Array<{ url: string; init?: RequestInit; form?: FormData | null }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init, form: init?.body instanceof FormData ? (init.body as FormData) : null });
    for (const [prefix, handler] of Object.entries(routes)) {
      if (u.startsWith(prefix)) return handler();
    }
    throw new Error(`mock 未路由：${u}`);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** 基线单源：默认模型 = 协议基线首位（v2 凭证派生批）。 */
test("基线单源：默认模型 = IMAGEGEN_BASELINE_MODELS 首位", () => {
  expect(OPENAI_IMAGE_DEFAULT_MODEL).toBe("gpt-image-2");
  expect(GOOGLE_IMAGE_DEFAULT_MODEL).toBe("gemini-nano-banana-2.1");
});

// ── openai 渠道（凭证派生双模）─────────────────────

describe("OpenAiImageChannel · 凭证派生与可用性", () => {
  test("① 三态：oauth 订阅（可用·后端模式）/ api_key（可用·公开模式）/ 双缺（不可用·教两条配置路径）", () => {
    const oauth = createOpenAiImageChannel({
      getApiKey: () => undefined,
      getCredentialType: () => "openai 缺失" as never,
      getOauthToken: () => ({ accessToken: "tok", accountId: "acct" }),
    });
    expect(oauth.available()).toEqual({ ok: true }); // v2 关键翻转：订阅登录态可用（后端通道）

    const key = createOpenAiImageChannel({ getApiKey: () => "sk-x", getCredentialType: () => "api_key" });
    expect(key.available()).toEqual({ ok: true });

    const none = createOpenAiImageChannel({ getApiKey: () => undefined, getCredentialType: () => undefined });
    expect(none.available()).toEqual({
      ok: false,
      reason: expect.stringContaining("openai-codex 订阅登录态"),
    });

    // oauth 残缺（有 token 无 accountId）→ 后端模式不成立，回落公开模式判据
    const partial = createOpenAiImageChannel({
      getApiKey: () => undefined,
      getCredentialType: () => undefined,
      getOauthToken: () => ({ accessToken: "tok" }),
    });
    expect(partial.available().ok).toBe(false);
  });

  test("② 派生优先序：订阅登录态在场时优先于 API key（openai-codex > openai）", async () => {
    const rec = fetchRecorder({
      "https://chatgpt.com/backend-api/codex/images/generations": () =>
        json(200, { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] }),
    });
    const channel = createOpenAiImageChannel({
      getApiKey: () => "sk-also-present",
      getCredentialType: () => "api_key",
      getOauthToken: () => ({ accessToken: "tok", accountId: "acct" }),
      fetchImpl: rec.impl,
    });
    await channel.generate({ prompt: "p" });
    expect(rec.calls[0]!.url).toBe("https://chatgpt.com/backend-api/codex/images/generations"); // 走后端不走公开 API
  });
});

describe("OpenAiImageChannel · codex-backend 模式（订阅登录态）", () => {
  const make = (rec: ReturnType<typeof fetchRecorder>) =>
    createOpenAiImageChannel({
      getApiKey: () => undefined,
      getCredentialType: () => undefined,
      getOauthToken: () => ({ accessToken: "tok-x", accountId: "acct-y" }),
      fetchImpl: rec.impl,
    });

  test("③ generations：后端 URL + Bearer + chatgpt-account-id 头 + JSON body", async () => {
    const rec = fetchRecorder({
      "https://chatgpt.com/backend-api/codex/images/generations": () =>
        json(200, { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] }),
    });
    const channel = make(rec);
    const result = await channel.generate({ prompt: "一只猫", aspectRatio: "16:9" });
    expect(result.model).toBe("gpt-image-2"); // 默认 = 基线首位（v1 是 1.5，已过时）
    const headers = rec.calls[0]!.init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-x");
    expect(headers["chatgpt-account-id"]).toBe("acct-y");
    expect(JSON.parse(rec.calls[0]!.init!.body as string)).toEqual({
      model: "gpt-image-2",
      prompt: "一只猫",
      size: "1536x1024",
      n: 1,
    });
  });

  test("④ edits：JSON 形态（images[{image_url: data URL}]——非 multipart，实测锚点）", async () => {
    const rec = fetchRecorder({
      "https://chatgpt.com/backend-api/codex/images/edits": () => json(200, { data: [{ b64_json: PNG_B64 }] }),
    });
    const channel = make(rec);
    const result = await channel.generate({ prompt: "改成蓝色", images: [{ data: PNG_B64, mimeType: "image/png" }] });
    expect(result.images[0]!.mimeType).toBe("image/png");
    expect(rec.calls[0]!.form).toBeNull(); // 关键：后端不吃 multipart
    const body = JSON.parse(rec.calls[0]!.init!.body as string);
    expect(body.model).toBe("gpt-image-2");
    expect(body.images).toEqual([{ image_url: `data:image/png;base64,${PNG_B64}` }]);
  });

  test("⑤ listModels：不可枚举 + 服务端决定注记", async () => {
    const channel = make(fetchRecorder({}));
    const listing = await channel.listModels!();
    expect(listing.enumerable).toBe(false);
    expect(listing.models).toEqual([]);
    expect(listing.note).toContain("服务端决定实际模型");
  });
});

describe("OpenAiImageChannel · 订阅态刷新感知（过期 token 修复批）", () => {
  // 事故形态（2026-11-24 ex-sad 会话）：access 过期后生图持续发旧 token（401
  // token expired），pi-ai 锁内刷新只活在 Models.getAuth——生图通道此前从不走它。
  // 修复：请求路径（generate/listModels）经 getFreshOauthToken 刷新感知取值；
  // available() 保持同步原始读（UI 态判定，不触发网络）。
  test("⑪ generate 经 getFreshOauthToken 取新 token 发请求（不拿过期现值直接发）", async () => {
    const rec = fetchRecorder({
      "https://chatgpt.com/backend-api/codex/images/generations": () =>
        json(200, { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] }),
    });
    const channel = createOpenAiImageChannel({
      getApiKey: () => undefined,
      getCredentialType: () => undefined,
      getOauthToken: () => ({ accessToken: "expired-token", accountId: "acct" }),
      getFreshOauthToken: async () => ({ accessToken: "fresh-token", accountId: "acct" }),
      fetchImpl: rec.impl,
    });
    await channel.generate({ prompt: "p" });
    const headers = rec.calls[0]!.init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer fresh-token"); // 关键：新 token，非 expired-token
    expect(headers["chatgpt-account-id"]).toBe("acct");
  });

  test("⑫ 刷新失败 → 显式报「订阅登录态已失效」教重新登录；不静默回落 API key、不发请求", async () => {
    const rec = fetchRecorder({});
    const channel = createOpenAiImageChannel({
      getApiKey: () => "sk-payg",
      getCredentialType: () => "api_key",
      getOauthToken: () => ({ accessToken: "expired-token", accountId: "acct" }),
      getFreshOauthToken: async () => {
        throw new Error("invalid_grant");
      },
      fetchImpl: rec.impl,
    });
    expect(channel.generate({ prompt: "p" })).rejects.toThrow("订阅登录态已失效");
    expect(rec.calls.length).toBe(0); // 不回落公开 API（防悄悄消耗按量付费额度）
  });

  test("⑬ getFreshOauthToken 返回 undefined（登录态已被删）→ 回落公开 API 模式", async () => {
    const rec = fetchRecorder({
      "https://api.openai.com/v1/images/generations": () =>
        json(200, { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] }),
    });
    const channel = createOpenAiImageChannel({
      getApiKey: () => "sk-test",
      getCredentialType: () => "api_key",
      getOauthToken: () => ({ accessToken: "stale", accountId: "acct" }),
      getFreshOauthToken: async () => undefined,
      fetchImpl: rec.impl,
    });
    await channel.generate({ prompt: "p" });
    expect(rec.calls[0]!.url).toContain("api.openai.com/v1/images/generations");
  });

  test("⑭ available/listModels 同规则：available 不触发刷新（同步面）；listModels 刷新失败同报失效", async () => {
    let refreshCalls = 0;
    const channel = createOpenAiImageChannel({
      getApiKey: () => undefined,
      getCredentialType: () => undefined,
      getOauthToken: () => ({ accessToken: "expired-token", accountId: "acct" }),
      getFreshOauthToken: async () => {
        refreshCalls += 1;
        throw new Error("invalid_grant");
      },
    });
    expect(channel.available()).toEqual({ ok: true }); // 同步原始读：不 await、不触发刷新
    expect(refreshCalls).toBe(0);
    await expect(channel.listModels!()).rejects.toThrow("订阅登录态已失效");
  });
});

describe("OpenAiImageChannel · public-api 模式（API key）", () => {
  const make = (rec: ReturnType<typeof fetchRecorder>, getModel?: () => string) =>
    createOpenAiImageChannel({ getApiKey: () => "sk-test", getCredentialType: () => "api_key", getModel, fetchImpl: rec.impl });

  test("⑥ generations：公开 API URL + Bearer + body（model/prompt/size/n:1）", async () => {
    const rec = fetchRecorder({
      "https://api.openai.com/v1/images/generations": () =>
        json(200, { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] }),
    });
    const result = await make(rec).generate({ prompt: "一只猫", aspectRatio: "16:9" });
    expect(result).toEqual({ provider: "openai", model: "gpt-image-2", images: [{ data: PNG_B64, mimeType: "image/png" }] });
    expect(rec.calls[0]!.url).toBe("https://api.openai.com/v1/images/generations");
    expect((rec.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
    expect(JSON.parse(rec.calls[0]!.init!.body as string)).toEqual({
      model: "gpt-image-2",
      prompt: "一只猫",
      size: "1536x1024", // 16:9 → 最接近档（3:2 近似）
      n: 1,
    });
  });

  test("⑦ 模型三层：请求 model 参数 > 配置面 getModel > 基线默认；宽高比映射表", async () => {
    const rec = fetchRecorder({ "https://api.openai.com/v1/images/generations": () => json(200, { data: [{ b64_json: PNG_B64 }] }) });
    const channel = make(rec, () => "gpt-image-1.5");
    await channel.generate({ prompt: "p" });
    expect(JSON.parse(rec.calls[0]!.init!.body as string).model).toBe("gpt-image-1.5");
    await channel.generate({ prompt: "p", model: "gpt-image-1-mini" });
    expect(JSON.parse(rec.calls[1]!.init!.body as string).model).toBe("gpt-image-1-mini");
    expect(OPENAI_SIZE_BY_RATIO).toEqual({
      "1:1": "1024x1024",
      "4:3": "1536x1024",
      "3:4": "1024x1536",
      "16:9": "1536x1024",
      "9:16": "1024x1536",
    });
  });

  test("⑧ 参考图 → edits multipart（image[] 数组字段——公开 API 官方形态）", async () => {
    const rec = fetchRecorder({ "https://api.openai.com/v1/images/edits": () => json(200, { data: [{ b64_json: PNG_B64 }] }) });
    const channel = make(rec);
    const result = await channel.generate({ prompt: "改成蓝色", images: [{ data: PNG_B64, mimeType: "image/png" }] });
    expect(result.images[0]!.mimeType).toBe("image/png");
    expect(rec.calls[0]!.url).toContain("/v1/images/edits");
    const form = rec.calls[0]!.form!;
    expect(form.get("model")).toBe("gpt-image-2");
    expect(form.get("prompt")).toBe("改成蓝色");
    expect(form.getAll("image[]")).toHaveLength(1);
  });

  test("⑨ listModels：GET /v1/models 过滤 gpt-image- 前缀排序；非 gpt-image 剔除", async () => {
    const rec = fetchRecorder({
      "https://api.openai.com/v1/models": () =>
        json(200, {
          data: [{ id: "gpt-5.5" }, { id: "gpt-image-1-mini" }, { id: "text-embedding-3" }, { id: "gpt-image-2" }, { id: "dall-e-3" }],
        }),
    });
    const listing = await make(rec).listModels!();
    expect(listing).toEqual({ enumerable: true, models: ["gpt-image-1-mini", "gpt-image-2"] });
  });

  test("⑩ 错误面：HTTP 4xx 报渠道+状态+error.message；url-only 响应报「请用 gpt-image 系列」", async () => {
    const err = createOpenAiImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      fetchImpl: (async () => json(429, { error: { message: "rate limited" } })) as unknown as typeof fetch,
    });
    await expect(err.generate({ prompt: "p" })).rejects.toThrow("openai 渠道 HTTP 429：rate limited");
    const urlOnly = createOpenAiImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      fetchImpl: (async () => json(200, { data: [{ url: "https://x/y.png" }] })) as unknown as typeof fetch,
    });
    await expect(urlOnly.generate({ prompt: "p" })).rejects.toThrow("请用 gpt-image 系列模型");
  });
});

// ── google 渠道 ─────────────────────────────────

describe("GoogleImageChannel", () => {
  test("① available 三态 + 请求形状（interactions 端点 + x-goog-api-key + Api-Revision + input 混排）", async () => {
    const noKey = createGoogleImageChannel({ getApiKey: () => undefined, getCredentialType: () => undefined });
    expect(noKey.available().ok).toBe(false);
    const oauth = createGoogleImageChannel({ getApiKey: () => undefined, getCredentialType: () => "oauth" });
    expect(oauth.available().ok).toBe(false);

    const rec = fetchRecorder({
      "https://generativelanguage.googleapis.com/v1beta/interactions": () =>
        json(200, { output_image: { data: PNG_B64, mime_type: "image/png" } }),
    });
    const channel = createGoogleImageChannel({
      getApiKey: () => "g-key",
      getCredentialType: () => "api_key",
      fetchImpl: rec.impl,
    });
    expect(channel.available()).toEqual({ ok: true });
    const result = await channel.generate({ prompt: "画一只狗", aspectRatio: "16:9", images: [{ data: PNG_B64, mimeType: "image/png" }] });
    expect(result.provider).toBe("google");
    expect(result.model).toBe("gemini-nano-banana-2.1");
    const headers = rec.calls[0]!.init!.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("g-key");
    expect(headers["Api-Revision"]).toBe("2026-05-20");
    const body = JSON.parse(rec.calls[0]!.init!.body as string);
    expect(body.model).toBe("gemini-nano-banana-2.1");
    expect(body.input).toEqual([
      { type: "text", text: "画一只狗" },
      { type: "image", mime_type: "image/png", data: PNG_B64 },
    ]);
    expect(body.response_format).toEqual({ type: "image", aspect_ratio: "16:9", image_size: "1K" });
  });

  test("② 响应两形态：output_image 直挂与 interaction 内嵌；无图报错教换措辞", async () => {
    const nested = createGoogleImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      fetchImpl: (async () =>
        json(200, { interaction: { output_image: { data: PNG_B64 } } })) as unknown as typeof fetch,
    });
    const result = await nested.generate({ prompt: "p" });
    expect(result.images[0]!.data).toBe(PNG_B64);
    expect(result.images[0]!.mimeType).toBe("image/png"); // 缺省 png
    const empty = createGoogleImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      fetchImpl: (async () => json(200, {})) as unknown as typeof fetch,
    });
    await expect(empty.generate({ prompt: "p" })).rejects.toThrow("google 渠道响应无 output_image");
  });

  test("③ 模型三层 + HTTP 错误面", async () => {
    const rec = fetchRecorder({
      "https://fake.local": () => json(400, { error: { message: "bad aspect" } }),
    });
    const channel = createGoogleImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      getModel: () => "gemini-3-pro-image",
      baseUrl: "https://fake.local/interactions-root",
      fetchImpl: rec.impl,
    });
    await expect(channel.generate({ prompt: "p", aspectRatio: "1:1" })).rejects.toThrow("google 渠道 HTTP 400：bad aspect");
    expect(JSON.parse(rec.calls[0]!.init!.body as string).model).toBe("gemini-3-pro-image");
  });

  test("④ listModels：v1beta/models 列举——gemini 生图系命中（image/nano-banana），imagen 与对话系剔除", async () => {
    const rec = fetchRecorder({
      "https://generativelanguage.googleapis.com/v1beta/models": () =>
        json(200, {
          models: [
            { name: "models/gemini-nano-banana-2.1" },
            { name: "models/gemini-3-pro-image" },
            { name: "models/gemini-3.1-flash-image" },
            { name: "models/gemini-2.5-flash" }, // 对话系——剔除
            { name: "models/imagen-4.0-generate-001" }, // predict API 面——剔除
            { name: "models/text-embedding-004" }, // 剔除
          ],
        }),
    });
    const channel = createGoogleImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      fetchImpl: rec.impl,
    });
    const listing = await channel.listModels!();
    expect(listing.enumerable).toBe(true);
    expect(listing.models).toEqual(["gemini-3-pro-image", "gemini-3.1-flash-image", "gemini-nano-banana-2.1"]);
  });
});
