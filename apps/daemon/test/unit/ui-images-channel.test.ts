import { describe, expect, test } from "bun:test";
import { displayImagesOfResult } from "../../src/application/services/images";

/**
 * UI 展示专用通道（图片双面分离批，2026-11-17）：工具结果的「给用户看的图」
 * 与「给模型看的图」分离——
 * - content image 块 = LLM 上下文源（pi messages）
 * - uiImages 扩展字段 = UI 卡片源（原样展示，永不进 pi messages）
 * 提取规则：uiImages 显式存在 → 完全替代 content 提取（避免压缩场景
 * 压缩版+原图重复显示）；undefined → 回落 imagesOfContent（现状语义）。
 */

const ORIGIN = "data:image/png;base64,ORIGIN";
const COMPRESSED = "data:image/jpeg;base64,COMPRESSED";
const CONTENT_WITH_IMAGE = [{ type: "text", text: "t" }, { type: "image", data: "COMPRESSED", mimeType: "image/jpeg" }];

describe("displayImagesOfResult（UI 展示通道提取规则）", () => {
  test("① uiImages 缺省（undefined）→ 回落 content 提取（现状语义零漂移）", () => {
    expect(displayImagesOfResult({ content: CONTENT_WITH_IMAGE })).toEqual([COMPRESSED]);
    expect(displayImagesOfResult({ content: [{ type: "text", text: "纯文本" }] })).toEqual([]);
    expect(displayImagesOfResult({})).toEqual([]);
  });

  test("② uiImages 存在 → 完全替代（原图展示，压缩版不重复出现）", () => {
    expect(displayImagesOfResult({ content: CONTENT_WITH_IMAGE, uiImages: [ORIGIN] })).toEqual([ORIGIN]);
    expect(displayImagesOfResult({ content: [{ type: "text", text: "仅标识" }], uiImages: [ORIGIN, ORIGIN] })).toEqual([
      ORIGIN,
      ORIGIN,
    ]);
  });

  test("③ uiImages 显式空数组 → 诚实空（不回落提取；工具声明 UI 无图）", () => {
    expect(displayImagesOfResult({ content: CONTENT_WITH_IMAGE, uiImages: [] })).toEqual([]);
  });
});
