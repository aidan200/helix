import { describe, it, expect, beforeAll } from "bun:test";
import { createReadTool } from "../../src/adapters/driven/tools/read/ReadTool";

/**
 * ReadTool 图片下行治理集成用例（图片治理批）：
 * 大图 read → 降采样 image 块（JPEG + note）；开关关闭 → 原图原样；
 * 降采样后超 2MB 的极端图不再走 oversize 拒绝（守卫顺序 = 降采样后判定）。
 */

let bigPng: Uint8Array; // 1900×1070 PNG（>1536 长边触发管线）

beforeAll(async () => {
  const sharp = (await import("sharp")).default;
  bigPng = new Uint8Array(
    await sharp({ create: { width: 1900, height: 1070, channels: 3, background: "#2c5f8a" } })
      .png()
      .toBuffer(),
  );
});

function makeEnv(bytes: Uint8Array) {
  return {
    absolutePath: async (p: string) => ({ ok: true as const, value: `/abs/${p}` }),
    readBinaryFile: async () => ({ ok: true as const, value: bytes }),
  } as never; // 仅 absolutePath/readBinaryFile 被图片分支消费
}

async function runRead(tool: ReturnType<typeof createReadTool>, enabled?: () => boolean) {
  const t = enabled === undefined ? tool : createReadTool({ isDownscaleEnabled: enabled });
  return t.execute("tc-1", { path: "shot.png" }, () => {}, { env: makeEnv(bigPng) }, undefined as never, undefined as never);
}

async function runReadParams(params: Record<string, unknown>, bytes = bigPng) {
  const t = createReadTool();
  return t.execute("tc-1", params as never, () => {}, { env: makeEnv(bytes) }, undefined as never, undefined as never);
}

describe("ReadTool 图片治理接线", () => {
  it("默认（无注入）= 管线启用：大图 read 返回降采样 JPEG 块 + note", async () => {
    const tool = createReadTool();
    const result = await runRead(tool);
    const blocks = result.content as Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
    const image = blocks.find((b) => b.type === "image");
    expect(image).toBeDefined();
    expect(image?.mimeType).toBe("image/jpeg");
    const text = blocks.find((b) => b.type === "text")?.text ?? "";
    expect(text).toContain("降采样");
    expect(text).toContain("1900");
  });

  it("开关关闭（isDownscaleEnabled → false）→ 原图原样（PNG 原尺寸）", async () => {
    const tool = createReadTool();
    const result = await runRead(tool, () => false);
    const blocks = result.content as Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
    const image = blocks.find((b) => b.type === "image");
    expect(image?.mimeType).toBe("image/png");
    expect(image?.data).toBe(Buffer.from(bigPng).toString("base64"));
  });
});

// ── original 参数（图片双面分离批）：原图直读模式 ──────────────────

describe("ReadTool original 参数（原图直读）", () => {
  it("original: true → 跳过降采样，原图字节直进上下文 + 注记原图模式", async () => {
    const result = await runReadParams({ path: "shot.png", original: true });
    const blocks = result.content as Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
    const image = blocks.find((b) => b.type === "image");
    expect(image?.mimeType).toBe("image/png"); // 未转码
    expect(image?.data).toBe(Buffer.from(bigPng).toString("base64")); // 原字节
    const text = blocks.find((b) => b.type === "text")?.text ?? "";
    expect(text).toContain("原图模式直读");
    expect(text).not.toMatch(/降采样 \d+x\d+/); // 未产生管线 note（1900x1070 → …）
  });

  it("original: true + >2MB → 拒绝并说明 LLM 接口限制（无 image 块）", async () => {
    const sharp = (await import("sharp")).default;
    const { randomBytes } = await import("node:crypto");
    // 2000×2000 真随机噪声 PNG（不可压，>2MB）
    const huge = new Uint8Array(
      await sharp(randomBytes(2000 * 2000 * 3), { raw: { width: 2000, height: 2000, channels: 3 } })
        .png()
        .toBuffer(),
    );
    const result = await runReadParams({ path: "huge.png", original: true }, huge);
    const blocks = result.content as Array<{ type: string; text?: string }>;
    expect(blocks.some((b) => b.type === "image")).toBe(false);
    expect(blocks[0]?.text ?? "").toContain("接口限制");
    expect(blocks[0]?.text ?? "").toContain("2MB");
  });

  it("默认（无 original）大图仍走管线压缩（现状零漂移）", async () => {
    const result = await runReadParams({ path: "shot.png" });
    const image = (result.content as Array<{ type: string; mimeType?: string }>).find((b) => b.type === "image");
    expect(image?.mimeType).toBe("image/jpeg");
  });
});
