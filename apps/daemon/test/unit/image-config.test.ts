import { describe, it, expect } from "bun:test";
import {
  IMAGE_CONFIG_KEY,
  DEFAULT_IMAGE_CONFIG,
  parseImageConfig,
} from "../../src/application/services/imageConfig";

/** 图片压缩配置域单键语义单源测试（image_config，E-274 同构）。 */

describe("imageConfig 纯函数", () => {
  it("键名与默认值：downscaleEnabled 默认 true（治理默认生效）", () => {
    expect(IMAGE_CONFIG_KEY).toBe("image_config");
    expect(DEFAULT_IMAGE_CONFIG.downscaleEnabled).toBe(true);
  });

  it("默认值：historyImageMaxTurns=6 / restoreImageCount=3（图片上下文生命周期治理）", () => {
    expect(DEFAULT_IMAGE_CONFIG.historyImageMaxTurns).toBe(6);
    expect(DEFAULT_IMAGE_CONFIG.restoreImageCount).toBe(3);
  });

  it("parse：合法 JSON → 域值（两数值字段缺省回落默认值）", () => {
    expect(parseImageConfig(JSON.stringify({ downscaleEnabled: false }))).toEqual({
      downscaleEnabled: false, historyImageMaxTurns: 6, restoreImageCount: 3,
    });
    expect(parseImageConfig(JSON.stringify({ downscaleEnabled: true }))).toEqual({
      downscaleEnabled: true, historyImageMaxTurns: 6, restoreImageCount: 3,
    });
  });

  it("parse：未配置/坏 JSON/形状不符 → undefined（Store 保持最近已知值）", () => {
    expect(parseImageConfig(undefined)).toBeUndefined();
    expect(parseImageConfig("not json")).toBeUndefined();
    expect(parseImageConfig(JSON.stringify({ unrelated: 1 }))).toBeUndefined();
    expect(parseImageConfig(JSON.stringify({ downscaleEnabled: "yes" }))).toBeUndefined();
  });

  it("parse：负向形状（数组/字符串/null）→ undefined", () => {
    expect(parseImageConfig("[]")).toBeUndefined();
    expect(parseImageConfig("null")).toBeUndefined();
    expect(parseImageConfig('"text"')).toBeUndefined();
  });

  it("parse：老 JSON 缺两字段 → 默认值补齐（v1 前向兼容）", () => {
    expect(parseImageConfig(JSON.stringify({ downscaleEnabled: true }))).toEqual({
      downscaleEnabled: true,
      historyImageMaxTurns: 6,
      restoreImageCount: 3,
    });
    expect(parseImageConfig(JSON.stringify({ downscaleEnabled: false }))).toEqual({
      downscaleEnabled: false,
      historyImageMaxTurns: 6,
      restoreImageCount: 3,
    });
  });

  it("parse：两字段合法值原样保留（0 = 禁用对应治理）", () => {
    expect(parseImageConfig(JSON.stringify({
      downscaleEnabled: true, historyImageMaxTurns: 0, restoreImageCount: 0,
    }))).toEqual({ downscaleEnabled: true, historyImageMaxTurns: 0, restoreImageCount: 0 });
    expect(parseImageConfig(JSON.stringify({
      downscaleEnabled: true, historyImageMaxTurns: 12, restoreImageCount: 8,
    }))).toEqual({ downscaleEnabled: true, historyImageMaxTurns: 12, restoreImageCount: 8 });
  });

  it("parse：非法数值（负数/小数/NaN/字符串/越界）→ 回落默认值，不整条丢弃", () => {
    const base = { downscaleEnabled: true };
    for (const bad of [-1, 1.5, "3", null, 101, Infinity]) {
      expect(parseImageConfig(JSON.stringify({ ...base, historyImageMaxTurns: bad }))).toEqual({
        downscaleEnabled: true, historyImageMaxTurns: 6, restoreImageCount: 3,
      });
      expect(parseImageConfig(JSON.stringify({ ...base, restoreImageCount: bad }))).toEqual({
        downscaleEnabled: true, historyImageMaxTurns: 6, restoreImageCount: 3,
      });
    }
  });

  it("parse：downscaleEnabled 类型错仍整条 undefined（v1 契约不动）", () => {
    expect(parseImageConfig(JSON.stringify({ downscaleEnabled: "yes", historyImageMaxTurns: 2 }))).toBeUndefined();
  });
});
