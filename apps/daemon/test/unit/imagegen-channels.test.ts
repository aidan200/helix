import { describe, expect, test } from "bun:test";
import { createOpenAiImageChannel, OPENAI_SIZE_BY_RATIO } from "../../src/adapters/driven/imagegen/OpenAiImageChannel";
import { createGoogleImageChannel } from "../../src/adapters/driven/imagegen/GoogleImageChannel";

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

// ── openai 渠道 ─────────────────────────────────

describe("OpenAiImageChannel", () => {
  test("① available 三态：无凭据 / oauth（订阅登录态不支持）/ api_key", () => {
    const make = (type: "api_key" | "oauth" | undefined, key?: string) =>
      createOpenAiImageChannel({
        getApiKey: () => (type === "api_key" ? key : undefined),
        getCredentialType: () => type,
      });
    expect(make(undefined).available()).toEqual({ ok: false, reason: expect.stringContaining("未配置 openai API key") });
    expect(make("oauth").available()).toEqual({
      ok: false,
      reason: expect.stringContaining("oauth 订阅登录态不支持图像生成端点"),
    });
    expect(make("api_key", "sk-x").available()).toEqual({ ok: true });
    expect(make("api_key", "  ").available().ok).toBe(false);
  });

  test("② 文生图请求形状：generations 端点 + Bearer + body（model/prompt/size/n:1）；b64_json 解析", async () => {
    const rec = fetchRecorder({
      "https://api.openai.com/v1/images/generations": () =>
        json(200, { data: [{ b64_json: PNG_B64, mime_type: "image/png" }] }),
    });
    const channel = createOpenAiImageChannel({
      getApiKey: () => "sk-test",
      getCredentialType: () => "api_key",
      fetchImpl: rec.impl,
    });
    const result = await channel.generate({ prompt: "一只猫", aspectRatio: "16:9" });
    expect(result).toEqual({ provider: "openai", model: "gpt-image-1.5", images: [{ data: PNG_B64, mimeType: "image/png" }] });
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]!.url).toBe("https://api.openai.com/v1/images/generations");
    expect((rec.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
    expect(JSON.parse(rec.calls[0]!.init!.body as string)).toEqual({
      model: "gpt-image-1.5",
      prompt: "一只猫",
      size: "1536x1024", // 16:9 → 最接近档（3:2 近似）
      n: 1,
    });
  });

  test("③ 模型三层：请求 model 参数 > 配置面 getModel > 内置默认；宽高比映射表", async () => {
    const rec = fetchRecorder({ "https://api.openai.com/v1/images/generations": () => json(200, { data: [{ b64_json: PNG_B64 }] }) });
    const channel = createOpenAiImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      getModel: () => "gpt-image-2",
      fetchImpl: rec.impl,
    });
    await channel.generate({ prompt: "p" });
    expect(JSON.parse(rec.calls[0]!.init!.body as string).model).toBe("gpt-image-2");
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

  test("④ 参考图 → edits 端点 multipart（image[] 数组字段）", async () => {
    const rec = fetchRecorder({ "https://api.openai.com/v1/images/edits": () => json(200, { data: [{ b64_json: PNG_B64 }] }) });
    const channel = createOpenAiImageChannel({
      getApiKey: () => "k",
      getCredentialType: () => "api_key",
      fetchImpl: rec.impl,
    });
    const result = await channel.generate({ prompt: "改成蓝色", images: [{ data: PNG_B64, mimeType: "image/png" }] });
    expect(result.images[0]!.mimeType).toBe("image/png");
    expect(rec.calls[0]!.url).toContain("/v1/images/edits");
    const form = rec.calls[0]!.form!;
    expect(form.get("model")).toBe("gpt-image-1.5");
    expect(form.get("prompt")).toBe("改成蓝色");
    expect(form.getAll("image[]")).toHaveLength(1);
  });

  test("⑤ 错误面：HTTP 4xx 报渠道+状态+error.message；url-only 响应报「请用 gpt-image 系列」", async () => {
    // 两个场景分两次构造（各自内联 fetchImpl）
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
});
