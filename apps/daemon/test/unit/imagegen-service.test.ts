import { describe, expect, test } from "bun:test";
import { createImageGenService } from "../../src/application/services/imagegen/ImageGenService";
import type { ImageGenChannel, ImageGenRequest, ImageGenResult } from "../../src/application/ports/outbound/ImageGenPort";

/** 渠道替身（记录请求 + 可配置可用性）。 */
function fakeChannel(id: string, available: boolean, reason = `${id} 缺 key`): ImageGenChannel & { requests: ImageGenRequest[] } {
  const requests: ImageGenRequest[] = [];
  return {
    id,
    label: id,
    available: () => (available ? { ok: true } : { ok: false, reason }),
    async generate(request) {
      requests.push(request);
      return { provider: id, model: `m-${id}`, images: [{ data: "aGk=", mimeType: "image/png" }] };
    },
    requests,
  };
}

const ok = (r: ImageGenResult) => r;

/** ImageGenService 三层路由（多渠道生图批 v1：工具参数 > 配置面 > 注册序兜底）。 */
describe("ImageGenService 路由", () => {
  test("① 显式 channel 定向；未知 id 报错列已知渠道", async () => {
    const openai = fakeChannel("openai", true);
    const google = fakeChannel("google", true);
    const service = createImageGenService([openai, google]);
    await ok(await service.generate({ prompt: "p", channel: "google" }));
    expect(google.requests).toHaveLength(1);
    expect(openai.requests).toHaveLength(0);
    await expect(service.generate({ prompt: "p", channel: "azure" })).rejects.toThrow(
      '未知生图渠道 "azure"（已知：openai、google）',
    );
  });

  test("② 显式不可用渠道：报错含原因（不静默降级——点名的渠道）", async () => {
    const service = createImageGenService([fakeChannel("openai", false, "未配置 openai API key")]);
    await expect(service.generate({ prompt: "p", channel: "openai" })).rejects.toThrow(
      "生图渠道 openai 不可用：未配置 openai API key",
    );
  });

  test("③ 缺省路由：配置面 defaultChannel 优先（可用时定向；不可用报错含原因）", async () => {
    const openai = fakeChannel("openai", true);
    const google = fakeChannel("google", true);
    const service = createImageGenService([openai, google], { defaultChannelOf: () => "google" });
    await ok(await service.generate({ prompt: "p" }));
    expect(google.requests).toHaveLength(1);
    expect(openai.requests).toHaveLength(0);
    // 配置面点名但不可用 → 报错（不静默跳到 openai）
    const broken = createImageGenService([openai, fakeChannel("google", false, "google 缺 key")], {
      defaultChannelOf: () => "google",
    });
    await expect(broken.generate({ prompt: "p" })).rejects.toThrow("生图渠道 google 不可用：google 缺 key");
  });

  test("④ 全缺省：注册序首个可用；显式 channel 覆盖配置面", async () => {
    const openai = fakeChannel("openai", false, "openai 缺 key");
    const google = fakeChannel("google", true);
    const service = createImageGenService([openai, google], { defaultChannelOf: () => "" });
    const result = await ok(await service.generate({ prompt: "p" }));
    expect(result.provider).toBe("google");
    expect(service.availableChannelIds()).toEqual(["google"]);
  });

  test("⑤ 全不可用：报错附各渠道原因清单（可行动文案）", async () => {
    const service = createImageGenService([fakeChannel("openai", false, "缺 A"), fakeChannel("google", false, "缺 B")]);
    await expect(service.generate({ prompt: "p" })).rejects.toThrow(
      /无可用生图渠道：openai（缺 A）；google（缺 B）。请在设置中为任一渠道配置 API key 后重试/,
    );
  });

  test("⑥ 空注册表报错", async () => {
    const service = createImageGenService([]);
    await expect(service.generate({ prompt: "p" })).rejects.toThrow("未装配任何生图渠道");
  });
});
