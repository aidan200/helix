import { beforeAll, describe, expect, test } from "bun:test";
import { createDisplayImageTool } from "../../src/adapters/driven/tools/imagegen/DisplayImageTool";
import type { ExecutionToolContext } from "../../src/adapters/driven/tools/vendor/pi-harness";

/**
 * display_image 工具：向用户展示本地图片（图片双面分离批重写，2026-11-17）。
 *
 * 新语义：展示不进对话上下文，只给用户看——
 * - uiImages：原图 dataURL（UI 卡片渲染源，永不进 pi messages/LLM）
 * - content：仅 text 标识（路径 + mime + 字节数）——模型知道展示了什么，
 *   但看不到图片内容（省 token；模型无需复看自己没生成的文件）
 *
 * 迭代史：初版（图片显示工具批 2026-11-16）content 里放 image 块走 read
 * 同链路（LLM+UI 同源）——双面分离批改为 UI 专用通道。
 */

// 最小 PNG（1x1）魔数
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  0, 0, 0, 0,
]);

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

async function runTool(params: Record<string, unknown>, env?: ReturnType<typeof fakeEnv>) {
  const tool = createDisplayImageTool();
  const ctx = env === undefined ? CTX : ({ env } as unknown as ExecutionToolContext);
  return await tool.execute("tc-1", params as never, () => {}, ctx as never, {} as never, {} as never);
}

function uiImagesOf(result: Awaited<ReturnType<typeof runTool>>) {
  return (result as unknown as { uiImages?: string[] } | undefined)?.uiImages ?? [];
}

function textBlocksOf(result: Awaited<ReturnType<typeof runTool>>) {
  return (result?.content ?? []).filter((b: { type?: string }) => b.type === "text") as { text: string }[];
}

describe("display_image 工具（双面分离：展示不进上下文）", () => {
  test("单图：uiImages 原图 + content 仅 text 标识（无 image 块）", async () => {
    const env = fakeEnv({ "shot.png": PNG_BYTES });
    const result = await runTool({ paths: ["shot.png"] }, env);
    // UI 面：原图 dataURL 进 uiImages
    const ui = uiImagesOf(result);
    expect(ui).toHaveLength(1);
    expect(ui[0]).toBe(`data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`);
    // LLM 面：content 无 image 块，仅 text 标识
    expect((result?.content ?? []).some((b: { type?: string }) => b.type === "image")).toBe(false);
    const text = textBlocksOf(result)[0]!.text;
    expect(text).toContain("shot.png");
    expect(text).toContain("image/png");
    expect(text).toContain("不经模型上下文");
  });

  test("多图：uiImages 按序全量 + 标识逐张列出", async () => {
    const env = fakeEnv({ "a.png": PNG_BYTES, "b.png": PNG_BYTES });
    const result = await runTool({ paths: ["a.png", "b.png"] }, env);
    expect(uiImagesOf(result)).toHaveLength(2);
    const text = textBlocksOf(result)[0]!.text;
    expect(text).toContain("a.png");
    expect(text).toContain("b.png");
    expect(text).toContain("2 张");
  });

  test("原图不降采样：大尺寸字节原样进 uiImages（展示质量优先）", async () => {
    const big = new Uint8Array(300 * 1024).fill(0); // 300KB 填充——若走 downscale 会被转码改写
    big.set(PNG_BYTES, 0); // 头部 PNG 魔数
    const env = fakeEnv({ "big.png": big });
    const result = await runTool({ paths: ["big.png"] }, env);
    expect(uiImagesOf(result)[0]).toBe(`data:image/png;base64,${Buffer.from(big).toString("base64")}`);
  });

  test("非图片文件：明确报错不静默（教模型改用 read 看文本）", async () => {
    const env = fakeEnv({ "note.txt": new TextEncoder().encode("hello") });
    await expect(runTool({ paths: ["note.txt"] }, env)).rejects.toThrow(/不是图片/);
  });

  test("文件不存在：报错带路径", async () => {
    await expect(runTool({ paths: ["missing.png"] }, fakeEnv())).rejects.toThrow(/missing.png/);
  });

  test("空 paths / 缺参：参数校验拒绝", async () => {
    await expect(runTool({ paths: [] }, fakeEnv())).rejects.toThrow(/至少一张/);
    await expect(runTool({}, fakeEnv())).rejects.toThrow();
  });
});
