import { beforeAll, describe, expect, test } from "bun:test";
import { createImageGenTool } from "../../src/adapters/driven/tools/imagegen/ImageGenTool";
import type { ImageGenRequest, ImageGenResult } from "../../src/application/ports/outbound/ImageGenPort";
import type { ExecutionToolContext } from "../../src/adapters/driven/tools/vendor/pi-harness";

/** generate_image 工具（多渠道生图批 v1）：参数校验/参考图读面/结果形状。 */

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  0, 0, 0, 0,
  0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54,
]);

/** env 替身：absolutePath 解析 + readBinaryFile 按路径返回（NotFound 可配）。 */
function fakeEnv(files: Record<string, Uint8Array> = {}) {
  return {
    absolutePath: async (p: string) => ({ ok: true as const, value: `/ws/${p}` }),
    readBinaryFile: async (abs: string) => {
      const name = abs.replace("/ws/", "");
      const hit = files[name];
      if (hit === undefined) return { ok: false as const, error: { code: "not_found" as const } };
      return { ok: true as const, value: hit };
    },
  };
}

const CTX = { env: fakeEnv() } as unknown as ExecutionToolContext;

/** 执行面：吞 onUpdate/invocation/context，返回 content 或抛错。 */
async function runTool(
  deps: Parameters<typeof createImageGenTool>[0],
  params: Record<string, unknown>,
  env?: ReturnType<typeof fakeEnv>,
) {
  const tool = createImageGenTool(deps);
  const ctx = env === undefined ? CTX : ({ env } as unknown as ExecutionToolContext);
  const result = await tool.execute("tc-1", params as never, () => {}, ctx as never, {} as never, {} as never);
  return result;
}

const okDeps = (
  override?: (request: ImageGenRequest & { channel?: string }) => Promise<ImageGenResult>,
): Parameters<typeof createImageGenTool>[0] => ({
  generate:
    override ??
    (async () => ({
      provider: "openai",
      model: "gpt-image-1.5",
      images: [{ data: Buffer.from(PNG_BYTES).toString("base64"), mimeType: "image/png" }],
    })),
});

describe("generate_image 工具", () => {
  test("① 参数校验：prompt 必填；aspect_ratio 白名单", async () => {
    await expect(runTool(okDeps(), {})).rejects.toThrow("prompt 必填");
    await expect(runTool(okDeps(), { prompt: "  " })).rejects.toThrow("prompt 必填");
    await expect(runTool(okDeps(), { prompt: "p", aspect_ratio: "21:9" })).rejects.toThrow(
      'aspect_ratio 应为 1:1/4:3/3:4/16:9/9:16 之一（收到 "21:9"）',
    );
  });

  test("② 成功路径：text 说明 + image 块；请求参数透传（aspectRatio/model/channel trim）", async () => {
    const seen: Array<ImageGenRequest & { channel?: string }> = [];
    const deps = okDeps(async (request) => {
      seen.push(request);
      return { provider: "google", model: "m", images: [{ data: Buffer.from(PNG_BYTES).toString("base64"), mimeType: "image/png" }] };
    });
    const result = await runTool(deps, { prompt: " 画图 ", aspect_ratio: "16:9", channel: " google ", model: " m2 " });
    expect(seen[0]).toEqual({ prompt: "画图", aspectRatio: "16:9", channel: "google", model: "m2" });
    expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("渠道 google / 模型 m") });
    expect(result.content[1]).toEqual({ type: "image", data: expect.any(String), mimeType: "image/png" });
    expect(result.details).toBeUndefined();
  });

  test("③ 参考图：路径读面 + 魔数探测 → ImageGenInputImage；超量/非图/读取失败报参数错", async () => {
    const seen: Array<ImageGenRequest & { channel?: string }> = [];
    const deps = okDeps(async (request) => {
      seen.push(request);
      return { provider: "openai", model: "m", images: [] };
    });
    const env = fakeEnv({ "cat.png": PNG_BYTES, "note.txt": Uint8Array.from([104, 105]) });
    await runTool(deps, { prompt: "编辑", images: ["cat.png"] }, env);
    expect(seen[0]!.images).toEqual([{ data: expect.any(String), mimeType: "image/png" }]);

    // 上限 14（Google Nano Banana 官方上限——v2 从 4 放宽）；15 张拒
    await expect(runTool(deps, { prompt: "p", images: Array.from({ length: 15 }, (_, i) => `i${i}.png`) }, env)).rejects.toThrow(
      "参考图至多 14 张",
    );
    await expect(runTool(deps, { prompt: "p", images: ["note.txt"] }, env)).rejects.toThrow("不是支持的图片格式");
    await expect(runTool(deps, { prompt: "p", images: ["missing.png"] }, env)).rejects.toThrow("参考图读取失败 [missing.png]");
  });

  test("④ 渠道报错透传（isError 由 executor 转换——工具内 throw 形态）", async () => {
    const deps = okDeps(async () => {
      throw new Error("无可用生图渠道：openai（缺 key）。请在设置中为任一渠道配置 API key 后重试");
    });
    await expect(runTool(deps, { prompt: "p" })).rejects.toThrow("无可用生图渠道");
  });

  test("⑤ stub deps（executor 未注入 imageGen）：响亮报错「未装配」——声明即注册不炸", async () => {
    const tool = createImageGenTool({
      generate: () => {
        throw new Error("生图渠道未装配（executor 未注入 imageGen deps——测试/子进程形态）");
      },
    });
    await expect(
      tool.execute("tc", { prompt: "p" } as never, () => {}, CTX as never, {} as never, {} as never),
    ).rejects.toThrow("生图渠道未装配");
  });
});

// ── 图片双面分离批：全部落盘 + 全部过管线 + 双面分离 ──────────
//（旧「豁免批」>2MB 阈值作废——用户裁决 2026-11-17：原图必落盘、
// 产物必过管线（管线内小图直通）、UI 见原图 uiImages / LLM 见压缩版）
// fixture 同 image-downscale.test.ts 策略：sharp 现场生成（不可压噪声）。

let noisePngBig: Uint8Array; // >2MB（2000×2000）
let noisePngMid: Uint8Array; // 1600×1600（>200KB 且长边 >1536——旧缝隙场景：≤2MB 但可压）
beforeAll(async () => {
  const sharp = (await import("sharp")).default;
  const { randomBytes } = await import("node:crypto");
  const make = async (w: number, h: number) =>
    new Uint8Array(
      await sharp(randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).png().toBuffer(),
    );
  noisePngBig = await make(2000, 2000);
  noisePngMid = await make(1600, 1600);
});

/** 产物 override：返回 >2MB 噪声 PNG。 */
const bigResult = async (): Promise<ImageGenResult> => ({
  provider: "openai",
  model: "gpt-image-2",
  images: [{ data: Buffer.from(noisePngBig).toString("base64"), mimeType: "image/png" }],
});

const midResult = async (): Promise<ImageGenResult> => ({
  provider: "openai",
  model: "gpt-image-2",
  images: [{ data: Buffer.from(noisePngMid).toString("base64"), mimeType: "image/png" }],
});

const uiImagesOf = (r: unknown): string[] => (r as { uiImages?: string[] } | undefined)?.uiImages ?? [];

test("⑥ 大图：全部落盘 + 全部过管线——content 压缩版 / uiImages 原图 / 注记说明压缩", async () => {
  const persisted: { data: string; mimeType: string }[] = [];
  const result = await runTool({
    generate: bigResult,
    persistOriginal: async (image) => {
      persisted.push(image);
      return "/ws/.helix/generated-images/helix-gen-20261116-153000-abc123.png";
    },
  }, { prompt: "大图" });
  expect(persisted).toHaveLength(1); // 原图（PNG mime）被落盘
  expect(persisted[0]!.mimeType).toBe("image/png");
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("原图已存 /ws/.helix/generated-images/helix-gen-20261116-153000-abc123.png");
  expect(text).toContain("压缩"); // 上下文要说明图片被压缩
  const imgBlock = result.content[1] as { type: string; mimeType: string };
  expect(imgBlock.type).toBe("image");
  expect(imgBlock.mimeType).not.toBe("image/png"); // LLM 面已是压缩副本（jpeg）
  const bytes = Buffer.from((result.content[1] as { data: string }).data, "base64");
  expect(bytes.byteLength).toBeLessThan(2 * 1024 * 1024);
  // UI 面：uiImages = 原图（PNG 未转码）
  expect(uiImagesOf(result)).toHaveLength(1);
  expect(uiImagesOf(result)[0]).toBe(`data:image/png;base64,${Buffer.from(noisePngBig).toString("base64")}`);
});

test("⑦ 落盘缺席/失败 → 回退纯压缩注记（行为不炸；UI 仍原图）", async () => {
  const result = await runTool({
    generate: bigResult,
    persistOriginal: async () => {
      throw new Error("disk full");
    },
  }, { prompt: "大图" });
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("压缩");
  expect(text).not.toContain("原图已存");
  expect(uiImagesOf(result)).toHaveLength(1); // 落盘失败不影响 UI 原图
});

test("⑧ 小图（管线直通）：仍落盘原图，content 原样，不设 uiImages（避免重复）", async () => {
  let called = 0;
  const result = await runTool({
    generate: async () => ({
      provider: "openai",
      model: "gpt-image-2",
      images: [{ data: Buffer.from(PNG_BYTES).toString("base64"), mimeType: "image/png" }],
    }),
    persistOriginal: async () => {
      called += 1;
      return "/ws/.helix/generated-images/helix-gen-small.png";
    },
  }, { prompt: "小图" });
  expect(called).toBe(1); // 全部落盘：直通场景也归档
  const imgBlock = result.content[1] as { mimeType: string };
  expect(imgBlock.mimeType).toBe("image/png");
  expect(uiImagesOf(result)).toHaveLength(0); // 直通：UI 提取 content 原图，不重复
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("原图已存 /ws/.helix/generated-images/helix-gen-small.png");
  expect(text).not.toContain("压缩");
});

test("⑩ 旧缝隙场景（≤2MB 但可压）：过管线压缩 + 双面分离（≤2MB 直通缝隙已封闭）", async () => {
  let called = 0;
  const result = await runTool({
    generate: midResult,
    persistOriginal: async () => {
      called += 1;
      return "/ws/.helix/generated-images/helix-gen-mid.png";
    },
  }, { prompt: "中图" });
  expect(called).toBe(1); // 落盘
  const imgBlock = result.content[1] as { mimeType: string };
  expect(imgBlock.mimeType).not.toBe("image/png"); // LLM 面压缩副本
  expect(uiImagesOf(result)).toHaveLength(1); // UI 面原图
  expect(uiImagesOf(result)[0]).toContain("image/png;base64");
  const text = (result.content[0] as { text: string }).text;
  expect(text).toContain("压缩");
});

test("⑪ 总闸关 → 不压缩但原图仍落盘（归档与压缩两动作独立）；>2MB 原图仍守接口硬限不进 content", async () => {
  let called = 0;
  const result = await runTool({
    generate: bigResult,
    isDownscaleEnabled: () => false,
    persistOriginal: async () => {
      called += 1;
      return "/ws/x.png";
    },
  }, { prompt: "大图" });
  expect(called).toBe(1); // 落盘不受总闸影响
  // 总闸关 = 不压缩 ≠ 可超接口硬限：>2MB 的 image 块会被 LLM 端点整条拒，
  // 与 ReadTool 原图直读模式同款守卫——content 只留文字，UI 仍显原图
  expect(result.content.some((b) => b.type === "image")).toBe(false);
  expect((result.content[0] as { text: string }).text).toContain("超 2MB");
  expect(uiImagesOf(result)).toHaveLength(0); // 未压缩：无 uiImages（UI 面走别处）
});

test("⑫ 总闸关 + ≤2MB 小图 → 原图直通 content（硬限内不受影响）", async () => {
  const result = await runTool({
    generate: async (): Promise<ImageGenResult> => ({
      ...(await bigResult()),
      images: [{ mimeType: "image/png", data: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ).toString("base64") }],
    }),
    isDownscaleEnabled: () => false,
  }, { prompt: "小图" });
  const imgBlock = result.content.find((b) => b.type === "image") as { mimeType: string } | undefined;
  expect(imgBlock?.mimeType).toBe("image/png");
});
