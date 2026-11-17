import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { restoreImageMessages } from "../../src/adapters/driven/pi-engine/mappers/restoreImageMessages";
import type { ToolCallRecordData } from "../../src/domain/tools/ToolCallRecord";

/**
 * 冷恢复重锚（图片上下文生命周期治理批）：从 DB 恢复的 tool_calls 里取最近
 * K 张生成类工具结果图，合成 user 消息回填 transcript——重启后模型不"失忆"。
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
  test("① K=2：只取最近 2 张生成类工具图，合成一条 user 消息", () => {
    const calls: ToolCallRecordData[] = [
      record("01", "generate_image", [PNG]),
      record("02", "browser", [PNG]), // 非生成类 → 排除
      record("03", "display_image", [PNG]),
      record("04", "generate_image", [PNG]),
    ];
    const out = restoreImageMessages(calls, 2, "main-agent");
    expect(out).toHaveLength(1);
    expect(imageCount(out)).toBe(2);
    expect((out[0] as { role: string }).role).toBe("user");
    expect(textOf(out[0]!)).toContain("冷恢复");
  });

  test("② 0 = 禁用 / 无合格记录 → 空数组", () => {
    const calls = [record("01", "generate_image", [PNG])];
    expect(restoreImageMessages(calls, 0, "main-agent")).toEqual([]);
    expect(restoreImageMessages([record("01", "read", [PNG])], 3, "main-agent")).toEqual([]);
    expect(restoreImageMessages([record("01", "generate_image")], 3, "main-agent")).toEqual([]);
  });

  test("③ 实例归属过滤：SubAgent 的工具图不重锚进 main 上下文", () => {
    const calls: ToolCallRecordData[] = [
      { ...record("01", "generate_image", [PNG]), instanceId: "agent-sub-1" },
      { ...record("02", "generate_image", [PNG]), instanceId: "main-agent" },
    ];
    const out = restoreImageMessages(calls, 3, "main-agent");
    expect(imageCount(out)).toBe(1);
    expect(textOf(out[0]!)).toContain("02");
  });

  test("④ 失败/错误工具结果不重锚；未完成记录不重锚", () => {
    const calls: ToolCallRecordData[] = [
      { ...record("01", "generate_image", [PNG]), status: "failed" },
      { ...record("02", "generate_image", [PNG]), status: "pending" },
      record("03", "display_image", [PNG]),
    ];
    const out = restoreImageMessages(calls, 3, "main-agent");
    expect(imageCount(out)).toBe(1);
  });

  test("⑤ 单记录多图按张计：K 截断到最近 K 张（张序内保持原序）", () => {
    const calls = [record("01", "generate_image", [PNG, PNG, PNG])];
    expect(imageCount(restoreImageMessages(calls, 2, "main-agent"))).toBe(2);
  });

  test("⑥ 坏 data URL 跳过（不崩恢复）；仍保留合法图", () => {
    const calls = [record("01", "generate_image", ["not-a-data-url", PNG])];
    const out = restoreImageMessages(calls, 3, "main-agent");
    expect(imageCount(out)).toBe(1);
  });

  test("⑦ 注记带工具名与结果文本（模型可据此定位原图/落盘路径）", () => {
    const r = { ...record("01", "generate_image", [PNG]), result: "原图已落盘 /path/a.png" };
    const text = textOf(restoreImageMessages([r], 3, "main-agent")[0]!);
    expect(text).toContain("generate_image");
    expect(text).toContain("/path/a.png");
  });

  test("⑧ 时序：按 endedAt 倒序取，无 endedAt 的记录排在有时间戳之后", () => {
    const calls: ToolCallRecordData[] = [
      record("01", "generate_image", [PNG]),
      { ...record("09", "generate_image", [PNG]), endedAt: undefined },
    ];
    const out = restoreImageMessages(calls, 1, "main-agent");
    expect(textOf(out[0]!)).toContain("01");
  });
});
