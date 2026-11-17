/**
 * wire 面图片降采样副本（方向 A 批，2026-11-17）：
 * 冷恢复「反了」修正——用户面 wire 帧超 96KB 原图从「省略注记」升级为
 * 「现场降采样压缩副本」（用户裁决 A），编码失败/动图仍回落注记。
 * 事故链：双面分离批把 DB/uiImages 切到原图 → capImagesBytes 96KB 预算
 * 把用户面砍成文字卡，而模型面（重锚预热）不受限——模型有图用户没图。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearWireImageCache,
  historyPage,
  toSnapshotDto,
} from "../../src/adapters/driving/ws-server/SnapshotMapper";
import type { SessionStateView } from "../../src/application/ports/inbound/SessionPort";

const KB = 1024;
const WIRE_BUDGET = 96 * KB;

/** 真实感测试图：平滑渐变基座 + 低幅噪声（>96KB 且 JPEG 可压缩——真实截图/照片的代理）。 */
async function photoLikePngDataUrl(w: number, h: number): Promise<string> {
  const sharp = (await import("sharp")).default;
  const raw = Buffer.alloc(w * h * 3);
  let s = 0x2a7f3c91;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      s = (s * 1103515245 + 12345) & 0xffffffff;
      const n = ((s >>> 16) & 0xff) - 128; // ±128 内低幅噪声
      raw[i] = Math.max(0, Math.min(255, Math.round((x * 255) / w) + (n >> 3)));
      raw[i + 1] = Math.max(0, Math.min(255, Math.round((y * 255) / h) + (n >> 4)));
      raw[i + 2] = Math.max(0, Math.min(255, Math.round(((x + y) * 128) / (w + h)) + (n >> 3)));
    }
  }
  const buf = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  return `data:image/png;base64,${buf.toString("base64")}`;
}

/** 纯随机噪声（JPEG 最坏情况——不可压缩，验证阶梯走尽回落）。 */
async function noisePngDataUrl(w: number, h: number): Promise<string> {
  const sharp = (await import("sharp")).default;
  const raw = Buffer.alloc(w * h * 3);
  let s = 0x2a7f3c91;
  for (let i = 0; i < raw.length; i++) {
    s = (s * 1103515245 + 12345) & 0xffffffff;
    raw[i] = (s >>> 16) & 0xff;
  }
  const buf = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function viewOf(images: string[]): SessionStateView {
  return {
    session: {
      sessionId: "s-wire",
      createdAt: new Date(0).toISOString(),
      entries: [
        {
          id: "e-img",
          role: "user" as const,
          text: "看图",
          turnId: "t1",
          isSteer: false,
          instanceId: "main",
          createdAt: new Date(1000).toISOString(),
          images,
        },
      ],
      turns: [],
      pendingSteer: [],
      mainInstanceId: "main",
    },
    toolCalls: [],
  } as unknown as SessionStateView;
}

function imagesOf(dto: { entries: ReadonlyArray<{ id: string }> }, id: string): string[] {
  const hit = dto.entries.find((e) => e.id === id) as unknown as { images?: string[] };
  return hit?.images ?? [];
}

describe("wire 面图片降采样副本（capImagesBytes 预热缓存批）", () => {
  beforeEach(() => {
    if (typeof clearWireImageCache === "function") clearWireImageCache();
  });

  test("超预算原图 → 降采样副本下发（有效 dataURL 且 ≤96KB），小图直通", async () => {
    const big = await photoLikePngDataUrl(1024, 1024);
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(WIRE_BUDGET); // 前置：确属超预算
    const small = `data:image/jpeg;base64,${"B".repeat(30 * KB)}`;
    const dto = await toSnapshotDto(viewOf([big, small]), "anthropic/fake", "idle");
    const imgs = imagesOf(dto, "e-img");
    expect(imgs).toHaveLength(2);
    expect(imgs[0]!.startsWith("data:image/")).toBe(true); // 不再是省略注记
    expect(Buffer.byteLength(imgs[0]!, "utf8")).toBeLessThanOrEqual(WIRE_BUDGET);
    expect(imgs[1]).toBe(small); // 小图原样
  });

  test("缓存幂等：同 entry 两次组装产出同一副本（不重复编码）", async () => {
    const big = await photoLikePngDataUrl(900, 900);
    const view = viewOf([big]);
    const a = await toSnapshotDto(view, "anthropic/fake", "idle");
    const b = await toSnapshotDto(view, "anthropic/fake", "idle");
    expect(imagesOf(b, "e-img")[0]).toBe(imagesOf(a, "e-img")[0]);
    expect(imagesOf(a, "e-img")[0]!.startsWith("data:image/")).toBe(true);
  });

  test("动图（GIF）不可缩 → 回落省略注记", async () => {
    const gif = `data:image/gif;base64,${"G".repeat(200 * KB)}`;
    const dto = await toSnapshotDto(viewOf([gif]), "anthropic/fake", "idle");
    expect(imagesOf(dto, "e-img")[0]).toContain("image omitted");
  });

  test("编码失败（非法图数据）→ 省略注记回落（旧行为保底）", async () => {
    const junk = `data:image/png;base64,${"A".repeat(400 * KB)}`; // base64 合法但非图
    const dto = await toSnapshotDto(viewOf([junk]), "anthropic/fake", "idle");
    expect(imagesOf(dto, "e-img")[0]).toContain("image omitted");
  });

  test("极端不可压缩内容（纯噪声）阶梯走尽 → 省略注记回落", async () => {
    const noise = await noisePngDataUrl(1024, 1024);
    const dto = await toSnapshotDto(viewOf([noise]), "anthropic/fake", "idle");
    expect(imagesOf(dto, "e-img")[0]).toContain("image omitted");
  });

  test("loadHistory 分页路径同口径（历史页超预算图同样得副本）", async () => {
    const big = await photoLikePngDataUrl(1024, 768);
    const base = viewOf([big]);
    const later = {
      id: "e-after",
      role: "assistant" as const,
      text: "回图",
      turnId: "t1",
      isSteer: false,
      instanceId: "main",
      createdAt: new Date(2000).toISOString(),
    };
    const view2 = {
      ...base,
      session: { ...base.session, entries: [...base.session.entries, later] },
    } as unknown as SessionStateView;
    const page = await historyPage(view2, "e-after", 50);
    const imgs = imagesOf(page, "e-img");
    expect(imgs[0]!.startsWith("data:image/")).toBe(true);
    expect(Buffer.byteLength(imgs[0]!, "utf8")).toBeLessThanOrEqual(WIRE_BUDGET);
  });
});
