import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { prewarmRestoreImages, restoreImageMessages } from "../../src/adapters/driven/pi-engine/mappers/restoreImageMessages";
import type { ToolCallRecordData } from "../../src/domain/tools/ToolCallRecord";

/**
 * 冷恢复重锚（图片上下文生命周期治理批）：从 DB 恢复的 tool_calls 里取最近
 * K 张生成类工具结果图，合成 user 消息回填 transcript——重启后模型不"失忆"。
 *
 * 图片双面分离批（2026-11-17）连带修订：① display_image 剔出白名单
 * （展示图模型从未见过——重锚不是它的记忆）；② DB images 现存 UI 面
 * 原图——重锚现场过降采样管线再灌模型（保 LLM 压缩意图）。
 */

const record = (id: string, toolName: string, images?: readonly string[]): ToolCallRecordData => ({
  id, toolName, args: {}, status: "completed", result: `结果 ${id}`,
  ...(images !== undefined ? { images } : {}),
  endedAt: `2026-01-01T00:00:${id.padStart(2, "0")}Z`,
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const textOf = (m: AgentMessage): string => {
  const c = (m as { content?: unknown }).content;
  return Array.isArray(c) ? c.filter((b: { type?: string }) => b?.type === "text").map((b: { text?: string }) => b.text ?? "").join("") : "";
};
const imageCount = (ms: readonly AgentMessage[]): number =>
  ms.reduce((n, m) => {
    const c = (m as { content?: unknown }).content;
    return n + (Array.isArray(c) ? c.filter((b: { type?: string }) => b?.type === "image").length : 0);
  }, 0);

describe("restoreImageMessages（冷恢复重锚）", () => {
  test("① K=2：只取最近 2 张生成类工具图，合成一条 user 消息", async () => {
    const calls: ToolCallRecordData[] = [
      record("01", "generate_image", [PNG]),
      record("02", "browser", [PNG]), // 非生成类 → 排除
      record("03", "display_image", [PNG]),
      record("04", "generate_image", [PNG]),
    ];
    const out = await restoreImageMessages(calls, 2, "main-agent");
    expect(out).toHaveLength(1);
    expect(imageCount(out)).toBe(2);
    expect((out[0] as { role: string }).role).toBe("user");
    expect(textOf(out[0]!)).toContain("冷恢复");
  });

  test("② 0 = 禁用 / 无合格记录 → 空数组", async () => {
    const calls = [record("01", "generate_image", [PNG])];
    expect(await restoreImageMessages(calls, 0, "main-agent")).toEqual([]);
    expect(await restoreImageMessages([record("01", "read", [PNG])], 3, "main-agent")).toEqual([]);
    expect(await restoreImageMessages([record("01", "generate_image")], 3, "main-agent")).toEqual([]);
  });

  test("③ 实例归属过滤：SubAgent 的工具图不重锚进 main 上下文", async () => {
    const calls: ToolCallRecordData[] = [
      { ...record("01", "generate_image", [PNG]), instanceId: "agent-sub-1" },
      { ...record("02", "generate_image", [PNG]), instanceId: "main-agent" },
    ];
    const out = await restoreImageMessages(calls, 3, "main-agent");
    expect(imageCount(out)).toBe(1);
    expect(textOf(out[0]!)).toContain("02");
  });

  test("④ 失败/错误工具结果不重锚；未完成记录不重锚", async () => {
    const calls: ToolCallRecordData[] = [
      { ...record("01", "generate_image", [PNG]), status: "failed" },
      { ...record("02", "generate_image", [PNG]), status: "pending" },
      record("03", "generate_image", [PNG]),
    ];
    const out = await restoreImageMessages(calls, 3, "main-agent");
    expect(imageCount(out)).toBe(1);
  });

  test("⑤ 单记录多图按张计：K 截断到最近 K 张（张序内保持原序）", async () => {
    const calls = [record("01", "generate_image", [PNG, PNG, PNG])];
    expect(imageCount(await restoreImageMessages(calls, 2, "main-agent"))).toBe(2);
  });

  test("⑥ 坏 data URL 跳过（不崩恢复）；仍保留合法图", async () => {
    const calls = [record("01", "generate_image", ["not-a-data-url", PNG])];
    const out = await restoreImageMessages(calls, 3, "main-agent");
    expect(imageCount(out)).toBe(1);
  });

  test("⑦ 注记带工具名与结果文本（模型可据此定位原图/落盘路径）", async () => {
    const r = { ...record("01", "generate_image", [PNG]), result: "原图已落盘 /path/a.png" };
    const text = textOf((await restoreImageMessages([r], 3, "main-agent"))[0]!);
    expect(text).toContain("generate_image");
    expect(text).toContain("/path/a.png");
  });

  test("⑧ 时序：按 endedAt 倒序取，无 endedAt 的记录排在有时间戳之后", async () => {
    const calls: ToolCallRecordData[] = [
      record("01", "generate_image", [PNG]),
      { ...record("09", "generate_image", [PNG]), endedAt: undefined },
    ];
    const out = await restoreImageMessages(calls, 1, "main-agent");
    expect(textOf(out[0]!)).toContain("01");
  });

  test("⑨ 双面分离批：display_image 不再重锚（展示图非模型记忆——UI 专用通道）", async () => {
    const calls: ToolCallRecordData[] = [
      record("01", "display_image", [PNG, PNG]),
      record("02", "display_image", [PNG]),
    ];
    expect(await restoreImageMessages(calls, 3, "main-agent")).toEqual([]);
  });

  test("⑩ 双面分离批：重锚用预热缓存降采样副本（DB 存 UI 原图——doLoad 预热）", async () => {
    const sharp = (await import("sharp")).default;
    const png = Buffer.from(
      await sharp({ create: { width: 1900, height: 1070, channels: 3, background: "#1a4a6a" } }).png().toBuffer(),
    );
    const bigUrl = `data:image/png;base64,${png.toString("base64")}`;
    const calls = [record("01", "generate_image", [bigUrl])];
    const cache = await prewarmRestoreImages(calls);
    expect(cache.size).toBe(1);
    const out = await restoreImageMessages(calls, 3, "main-agent", 0, cache);
    const img = (out[0] as { content?: unknown }).content as Array<{ type: string; mimeType?: string; data?: string }>;
    const image = img.find((b) => b.type === "image");
    expect(image?.mimeType).toBe("image/jpeg"); // 已过管线转码
    expect(image?.data).not.toBe(png.toString("base64")); // 非原字节
  });

  test("⑪ 双面分离批：缓存缺席 >2MB 原图保底跳过（不灌未压缩大图；小图原样）", async () => {
    const sharp = (await import("sharp")).default;
    const { randomBytes } = await import("node:crypto");
    const huge = Buffer.from(
      await sharp(randomBytes(2000 * 2000 * 3), { raw: { width: 2000, height: 2000, channels: 3 } }).png().toBuffer(),
    );
    const hugeUrl = `data:image/png;base64,${huge.toString("base64")}`;
    // >2MB 无缓存 → 跳过
    expect(await restoreImageMessages([record("01", "generate_image", [hugeUrl])], 3, "main-agent")).toEqual([]);
    // ≤2MB 无缓存 → 原样重锚（保底不误伤小图）
    const small = Buffer.from(
      await sharp({ create: { width: 200, height: 200, channels: 3, background: "#333" } }).png().toBuffer(),
    );
    const smallUrl = `data:image/png;base64,${small.toString("base64")}`;
    const out = await restoreImageMessages([record("02", "generate_image", [smallUrl])], 3, "main-agent");
    expect(imageCount(out)).toBe(1);
  });
});
