import { describe, expect, test } from "bun:test";
import {
  DEFAULT_IMAGE_GEN_CONFIG,
  applyImageGenPatch,
  isValidImageGenChannel,
  parseImageGenConfig,
} from "../../src/application/services/imagegen/imagegenConfig";

/** 生图配置域纯函数（批 v1 + 凭证派生批 v2 discovered）：默认值/合并/解析/值域。 */
describe("imagegenConfig 纯函数", () => {
  test("① 默认值全空串 + discovered 空（自动渠道 + 内置默认模型——零配置开箱即用）", () => {
    expect(DEFAULT_IMAGE_GEN_CONFIG).toEqual({
      defaultChannel: "",
      openaiModel: "",
      googleModel: "",
      discovered: {},
    });
  });

  test("② 部分更新合并：携带项写入（trim），未携带项保留；空串回落自动/默认；discovered 不受 patch 影响", () => {
    const current = {
      defaultChannel: "google",
      openaiModel: "gpt-image-1",
      googleModel: "",
      discovered: { openai: { models: ["gpt-image-2"], fetchedAt: 123 } },
    };
    expect(applyImageGenPatch(current, { openaiModel: "  gpt-image-2  " })).toEqual({
      defaultChannel: "google",
      openaiModel: "gpt-image-2",
      googleModel: "",
      discovered: { openai: { models: ["gpt-image-2"], fetchedAt: 123 } }, // patch 不携带不动
    });
    expect(applyImageGenPatch(current, { defaultChannel: " " })).toEqual({
      defaultChannel: "",
      openaiModel: "gpt-image-1",
      googleModel: "",
      discovered: current.discovered,
    });
    expect(applyImageGenPatch(current, {})).toEqual(current);
  });

  test("③ parse：非法 JSON/非对象 → undefined（KV 契约：保持最近已知值）；脏字段回落空串；discovered 宽松解析（脏条目剔除）", () => {
    expect(parseImageGenConfig(undefined)).toBeUndefined();
    expect(parseImageGenConfig("{bad json")).toBeUndefined();
    expect(parseImageGenConfig("[1,2]")).toBeUndefined();
    expect(parseImageGenConfig('{"defaultChannel":"openai","openaiModel":42}')).toEqual({
      defaultChannel: "openai",
      openaiModel: "",
      googleModel: "",
      discovered: {},
    });
    expect(parseImageGenConfig('{"googleModel":"gemini-3-pro-image"}')).toEqual({
      defaultChannel: "",
      openaiModel: "",
      googleModel: "gemini-3-pro-image",
      discovered: {},
    });
    // discovered 合法条目保留，脏条目（非对象/缺字段/非 string 元素）剔除
    expect(
      parseImageGenConfig(
        '{"discovered":{"openai":{"models":["gpt-image-2","x",42],"fetchedAt":9},"bad1":"str","bad2":{"models":"no"}}}',
      ),
    ).toEqual({
      defaultChannel: "",
      openaiModel: "",
      googleModel: "",
      discovered: { openai: { models: ["gpt-image-2", "x"], fetchedAt: 9 } },
    });
  });

  test("④ 渠道值域：枚举 ∪ 空串（自动）", () => {
    expect(isValidImageGenChannel("")).toBe(true);
    expect(isValidImageGenChannel("openai")).toBe(true);
    expect(isValidImageGenChannel("google")).toBe(true);
    expect(isValidImageGenChannel("azure")).toBe(false);
  });
});
