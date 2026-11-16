import { describe, expect, test } from "bun:test";
import {
  DEFAULT_IMAGE_GEN_CONFIG,
  applyImageGenPatch,
  isValidImageGenChannel,
  parseImageGenConfig,
} from "../../src/application/services/imagegen/imagegenConfig";

/** 生图配置域纯函数（多渠道生图批 v1）：默认值/合并/解析/值域。 */
describe("imagegenConfig 纯函数", () => {
  test("① 默认值全空串（自动渠道 + 渠道内置默认模型——零配置开箱即用）", () => {
    expect(DEFAULT_IMAGE_GEN_CONFIG).toEqual({ defaultChannel: "", openaiModel: "", googleModel: "" });
  });

  test("② 部分更新合并：携带项写入（trim），未携带项保留；空串回落自动/默认", () => {
    const current = { defaultChannel: "google", openaiModel: "gpt-image-1", googleModel: "" };
    expect(applyImageGenPatch(current, { openaiModel: "  gpt-image-2  " })).toEqual({
      defaultChannel: "google",
      openaiModel: "gpt-image-2",
      googleModel: "",
    });
    expect(applyImageGenPatch(current, { defaultChannel: " " })).toEqual({
      defaultChannel: "",
      openaiModel: "gpt-image-1",
      googleModel: "",
    });
    expect(applyImageGenPatch(current, {})).toEqual(current);
  });

  test("③ parse：非法 JSON/非对象 → undefined（KV 契约：保持最近已知值）；脏字段回落空串", () => {
    expect(parseImageGenConfig(undefined)).toBeUndefined();
    expect(parseImageGenConfig("{bad json")).toBeUndefined();
    expect(parseImageGenConfig("[1,2]")).toBeUndefined();
    expect(parseImageGenConfig('{"defaultChannel":"openai","openaiModel":42}')).toEqual({
      defaultChannel: "openai",
      openaiModel: "",
      googleModel: "",
    });
    expect(parseImageGenConfig('{"googleModel":"gemini-3-pro-image"}')).toEqual({
      defaultChannel: "",
      openaiModel: "",
      googleModel: "gemini-3-pro-image",
    });
  });

  test("④ 渠道值域：枚举 ∪ 空串（自动）", () => {
    expect(isValidImageGenChannel("")).toBe(true);
    expect(isValidImageGenChannel("openai")).toBe(true);
    expect(isValidImageGenChannel("google")).toBe(true);
    expect(isValidImageGenChannel("azure")).toBe(false);
  });
});
