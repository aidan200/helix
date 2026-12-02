import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import type { EventEnvelope } from "@helix/protocol";
import { encodeThumbnailDataUrl, THUMBNAIL_MAX_EDGE, thumbnailImagesOf } from "../../src/application/services/imageDownscale";
import { imagesOfEnvelope, withEnvelopeImages } from "../../src/adapters/driving/ws-server/EnvelopeMapper";
import { EventStream } from "../../src/adapters/driving/ws-server/EventStream";
import { originalImageOf } from "../../src/adapters/driving/ws-server/handlers/session";
import type { DomainEvent } from "../../src/domain/events/DomainEvent";

/**
 * 图片下行三级管线批（daemon 面）：实时路 images 缩略化 + session.entryImage 取数。
 *
 * 三级：LLM 上下文面不变（content image 块走 downscale，本批不动）/ wire 面缩略
 * 副本（≤512 长边 + ≤48KB）/ 原图只在 session.entryImage 按需拉取（落库原图）。
 * 事故背景：display_image 原图 base64 经 tool.call.result 帧直发无上限（单帧 11.7MB）。
 */

/** 造一张「大而清晰」的 PNG（噪点填充——不可压缩，确保原图远超预算）。 */
async function bigPng(edge: number): Promise<{ dataUrl: string; bytes: number }> {
  const raw = Buffer.alloc(edge * edge * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24; // 伪随机噪点
  const buf = await sharp(raw, { raw: { width: edge, height: edge, channels: 3 } }).png().toBuffer();
  return { dataUrl: `data:image/png;base64,${buf.toString("base64")}`, bytes: buf.byteLength };
}

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("encodeThumbnailDataUrl（缩略图阶梯：尺寸 + 字节双上限）", () => {
  test("大图（2000² 噪点 PNG）→ 长边 ≤ THUMBNAIL_MAX_EDGE 且 ≤ 48KB", async () => {
    const big = await bigPng(2000);
    expect(big.bytes).toBeGreaterThan(200 * 1024); // 前提：原图远超缩略预算
    const out = await encodeThumbnailDataUrl(big.dataUrl);
    expect(out).not.toBeNull();
    expect(out!.startsWith("data:image/jpeg;base64,")).toBe(true); // 无 alpha → JPEG
    const meta = await sharp(Buffer.from(out!.split(",")[1]!, "base64")).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(THUMBNAIL_MAX_EDGE);
    expect(Buffer.byteLength(out!, "utf8")).toBeLessThanOrEqual(64 * 1024); // 48KB 字节 → base64 ≤64KB
  });

  test("小图（1×1）→ 不放大：尺寸不变，只重编码", async () => {
    const out = await encodeThumbnailDataUrl(TINY_PNG);
    expect(out).not.toBeNull();
    const meta = await sharp(Buffer.from(out!.split(",")[1]!, "base64")).metadata();
    expect(meta.width).toBe(1);
    expect(meta.height).toBe(1);
  });

  test("GIF → null（动图直通语义）；非法 dataURL → null", async () => {
    expect(await encodeThumbnailDataUrl("data:image/gif;base64,R0lGODlhAQABAAAAACw=")).toBeNull();
    expect(await encodeThumbnailDataUrl("not-a-data-url")).toBeNull();
    expect(await encodeThumbnailDataUrl("data:image/png;base64,@@@")).toBeNull();
  });
});

describe("thumbnailImagesOf（实时路缩略化共用函数）", () => {
  test("逐图缩略化；编码不可行（GIF）→ 原图直通（与快照路降级序同）", async () => {
    const gif = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const big = await bigPng(1500);
    const out = await thumbnailImagesOf([big.dataUrl, gif]);
    expect(out).toHaveLength(2);
    expect(out[0]).not.toBe(big.dataUrl);
    expect(out[0]!.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(out[1]).toBe(gif); // GIF 直通
  });

  test("空数组 → 空数组（无异步开销）", async () => {
    expect(await thumbnailImagesOf([])).toEqual([]);
  });
});

describe("EnvelopeMapper 图片帧辅助 + EventStream publish 缩略化", () => {
  function makeStream() {
    const sent: EventEnvelope[] = [];
    const stream = new EventStream({ defaultSessionId: "s1" });
    const sender = (f: EventEnvelope) => sent.push(f);
    stream.attach(sender);
    stream.subscribeSession(sender, "s1", "full");
    return { stream, sent };
  }
  const toolResultEvent = (images: string[]): DomainEvent =>
    ({
      type: "tool.call.result",
      sessionId: "s1",
      occurredAt: "2026-12-02T00:00:00.000Z",
      payload: { toolCallId: "tc1", toolName: "display_image", args: {}, result: "shown", isError: false, images },
    }) as unknown as DomainEvent;

  test("imagesOfEnvelope：仅两个带图帧族命中；无图/其它帧 undefined", () => {
    const withImg = { type: "tool.call.result", payload: { entry: { images: ["a"] } } } as unknown as EventEnvelope;
    const noImg = { type: "tool.call.result", payload: { entry: { images: [] } } } as unknown as EventEnvelope;
    const other = { type: "agent.state.changed", payload: { state: "idle" } } as unknown as EventEnvelope;
    expect(imagesOfEnvelope(withImg)).toEqual(["a"]);
    expect(imagesOfEnvelope(noImg)).toBeUndefined();
    expect(imagesOfEnvelope(other)).toBeUndefined();
  });

  test("withEnvelopeImages：仅替换 images，帧形状/其它字段不变", () => {
    const f = { v: "0.14", type: "tool.call.result", sessionId: "s1", payload: { entry: { id: "tc1", images: ["a"] } } } as unknown as EventEnvelope;
    const g = withEnvelopeImages(f, ["t"]);
    expect(g.type).toBe("tool.call.result");
    expect((g as unknown as { payload: { entry: { id: string; images: string[] } } }).payload.entry.id).toBe("tc1");
    expect((g as unknown as { payload: { entry: { images: string[] } } }).payload.entry.images).toEqual(["t"]);
    expect((f as unknown as { payload: { entry: { images: string[] } } }).payload.entry.images).toEqual(["a"]); // 原帧不变
  });

  test("publish：带图 tool.call.result 帧上 images 是缩略副本（非原图）；无图帧同步直推", async () => {
    const { stream, sent } = makeStream();
    const big = await bigPng(1800);
    stream.publish(toolResultEvent([big.dataUrl]));
    // 异步分支：等缩略化完成
    await new Promise((r) => setTimeout(r, 400));
    const frame = sent.find((f) => f.type === "tool.call.result");
    expect(frame).toBeDefined();
    const images = (frame as unknown as { payload: { entry: { images: string[] } } }).payload.entry.images;
    expect(images).toHaveLength(1);
    expect(images[0]).not.toBe(big.dataUrl);
    expect(Buffer.byteLength(images[0]!, "utf8")).toBeLessThan(Buffer.byteLength(big.dataUrl, "utf8") / 4);
    // 领域事件载荷不被改写（原图落库面）：publish 不动 event 对象
    const ev = toolResultEvent([big.dataUrl]);
    stream.publish(ev);
    await new Promise((r) => setTimeout(r, 400));
    expect((ev.payload as { images: string[] }).images[0]).toBe(big.dataUrl);
  });

  test("publish：无图帧不进异步分支（同步可观测——publish 返回即可断言）", () => {
    const { stream, sent } = makeStream();
    stream.publish(toolResultEvent([]));
    expect(sent.some((f) => f.type === "tool.call.result")).toBe(true);
  });
});

describe("originalImageOf（session.entryImage 取数单源）", () => {
  const view = {
    toolCalls: [{ id: "tc1", images: ["data:image/png;base64,ORIG"] }],
    session: { entries: [{ id: "m1", images: ["data:image/jpeg;base64,U"] }] },
  };
  test("工具卡按 toolCalls id 取；user 消息按 entries id 取；index 缺省 0", () => {
    expect(originalImageOf(view, "tc1", 0)).toBe("data:image/png;base64,ORIG");
    expect(originalImageOf(view, "m1", 0)).toBe("data:image/jpeg;base64,U");
  });
  test("越界 / 条目不存在 / 省略注记（非 dataURL）→ null", () => {
    expect(originalImageOf(view, "tc1", 5)).toBeNull();
    expect(originalImageOf(view, "nope", 0)).toBeNull();
    expect(originalImageOf({ toolCalls: [{ id: "x", images: ["[image omitted: 2MB]"] }], session: { entries: [] } }, "x", 0)).toBeNull();
  });
});
