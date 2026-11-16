import { describe, expect, test } from "bun:test";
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
