/**
 * config.verify_imagegen 协议面单测（凭证派生批 v2）。
 *
 * 断言面：
 * 1. 载荷闸：channel 缺失/非法 → invalid_payload；未知渠道 → invalid_payload；
 * 2. 不可用渠道回执 ok:false + reason（verify 是报真相不是报错）；
 * 3. 可枚举渠道：listModels 成功 → ok:true + models + enumerable:true +
 *    发现清单落库（recordDiscovered）；失败 → ok:false + reason；
 * 4. 不可枚举渠道（订阅后端）：ok:true + enumerable:false + 注记，不落库；
 * 5. 未装配（imageGen/imageGenConfig 缺席）→ command.unimplemented。
 * config-voice-models-handler.test.ts 同构模板（fakeConfig 收窄面 + 收集面 ctx）。
 */
import { describe, expect, test } from "bun:test";
import type { EventEnvelope } from "@helix/protocol";
import type { RuntimeConfigPort } from "../../src/application/ports/outbound/RuntimeConfigPort";
import type { WsCommandContext } from "../../src/adapters/driving/ws-server/handlers/context";
import { handleConfigVerifyImageGen } from "../../src/adapters/driving/ws-server/handlers/config";
import { ImageGenConfigStore } from "../../src/adapters/driven/sqlite-session/ImageGenConfigStore";
import type { ImageGenPort } from "../../src/application/ports/outbound/ImageGenPort";

function fakeConfig(initial: Record<string, string> = {}): RuntimeConfigPort {
  const kv = new Map(Object.entries(initial));
  return {
    get: (key: string) => kv.get(key),
    set: async (key: string, value: string) => {
      kv.set(key, value);
    },
  };
}

type VerifyOutcome = { type: string; payload: Record<string, unknown> } | { errors: { code: string; message: string }[] };

async function verifyOf(
  imageGen: ImageGenPort | undefined,
  config: RuntimeConfigPort | undefined,
  payload: Record<string, unknown>,
): Promise<VerifyOutcome> {
  const frames: EventEnvelope[] = [];
  const errors: { code: string; message: string }[] = [];
  const sender = { id: "conn-1" };
  const ctx = {
    ws: { data: { sender } },
    type: "config.verify_imagegen",
    payload,
    ...(config !== undefined ? { imageGenConfig: new ImageGenConfigStore(config) } : {}),
    ...(imageGen !== undefined ? { imageGen } : {}),
    commandError: (_type: string, code: string, message: string) => {
      errors.push({ code, message });
    },
    rawSender: () => sender,
    sendNow: (_s: unknown, frame: EventEnvelope) => {
      frames.push(frame);
    },
  } as unknown as WsCommandContext;
  handleConfigVerifyImageGen(ctx);
  await settle();
  if (errors.length > 0) return { errors };
  return { type: (frames[0] as { type: string }).type, payload: (frames[0] as { payload: Record<string, unknown> }).payload };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

/** 端口替身：channel 语义可编程（available/listModels/recorded 断言）。 */
function fakePort(channels: ImageGenPort["channels"]): ImageGenPort & { availableChannelIds: () => readonly string[] } {
  return {
    channels,
    availableChannelIds: () => channels.filter((c) => c.available().ok).map((c) => c.id),
    generate: (() => {
      throw new Error("verify 单测不发真实生成");
    }) as ImageGenPort["generate"],
  };
}

describe("config.verify_imagegen（渠道连通验证 + 模型清单拉取）", () => {
  test("① 载荷闸：channel 缺失/非法/未知 → invalid_payload 零回执", async () => {
    const port = fakePort([]);
    for (const [payload, needle] of [
      [{}, "payload.channel"],
      [{ channel: 42 }, "payload.channel"],
      [{ channel: "azure" }, "payload.channel"],
    ] as const) {
      const outcome = await verifyOf(port, fakeConfig(), payload as Record<string, unknown>);
      expect("errors" in outcome && outcome.errors[0]!.code).toBe("command.invalid_payload");
      expect("errors" in outcome && outcome.errors[0]!.message).toContain(needle);
    }
    // channel 是合法枚举值但端口里没这个渠道（注册表与枚举不同步的防呆）
    const unknown = await verifyOf(port, fakeConfig(), { channel: "openai" });
    expect("errors" in unknown && unknown.errors[0]!.code).toBe("command.invalid_payload");
  });

  test("② 不可用渠道回执 ok:false + reason（报真相不报错）；可枚举成功回执 models + 落库 discovered", async () => {
    const unavailable = {
      id: "openai",
      label: "OpenAI",
      available: () => ({ ok: false as const, reason: "未配置凭据" }),
      generate: (() => {
        throw new Error("verify 单测不发真实生成");
      }) as ImageGenPort["channels"][number]["generate"],
    };
    const outcome1 = await verifyOf(fakePort([unavailable]), fakeConfig(), { channel: "openai" });
    await settle();
    expect("payload" in outcome1 && outcome1.payload).toMatchObject({ channel: "openai", ok: false, reason: "未配置凭据", enumerable: false });

    const config = fakeConfig();
    const enumerable = {
      id: "google",
      label: "Google",
      available: () => ({ ok: true as const }),
      generate: (() => {
        throw new Error("verify 单测不发真实生成");
      }) as ImageGenPort["channels"][number]["generate"],
      listModels: async () => ({ enumerable: true, models: ["gemini-nano-banana-2.1", "gemini-3-pro-image"] }),
    };
    const outcome2 = await verifyOf(fakePort([enumerable]), config, { channel: "google" });
    await settle();
    expect("payload" in outcome2 && outcome2.payload).toMatchObject({
      channel: "google",
      ok: true,
      enumerable: true,
      models: ["gemini-nano-banana-2.1", "gemini-3-pro-image"],
    });
    expect("type" in outcome2 && outcome2.type).toBe("config.verify_imagegen.result");
    // 落库断言：store 读面同源回读
    const state = new ImageGenConfigStore(config).current();
    expect(state.discovered["google"]?.models).toEqual(["gemini-nano-banana-2.1", "gemini-3-pro-image"]);
    expect(state.discovered["google"]?.fetchedAt).toBeGreaterThan(0);
  });

  test("③ 不可枚举渠道（订阅后端）：ok:true + enumerable:false + 注记，不落库；listModels 失败 → ok:false + reason", async () => {
    const config = fakeConfig();
    const nonEnumerable = {
      id: "openai",
      label: "OpenAI",
      available: () => ({ ok: true as const }),
      generate: (() => {
        throw new Error("verify 单测不发真实生成");
      }) as ImageGenPort["channels"][number]["generate"],
      listModels: async () => ({ enumerable: false, models: [], note: "服务端决定实际模型" }),
    };
    const outcome = await verifyOf(fakePort([nonEnumerable]), config, { channel: "openai" });
    await settle();
    expect("payload" in outcome && outcome.payload).toMatchObject({ channel: "openai", ok: true, enumerable: false, note: "服务端决定实际模型" });
    expect(new ImageGenConfigStore(config).current().discovered).toEqual({}); // 不可枚举不落库

    const failing = {
      id: "openai",
      label: "OpenAI",
      available: () => ({ ok: true as const }),
      generate: (() => {
        throw new Error("verify 单测不发真实生成");
      }) as ImageGenPort["channels"][number]["generate"],
      listModels: async () => {
        throw new Error("HTTP 403：scope");
      },
    };
    const outcome2 = await verifyOf(fakePort([failing]), fakeConfig(), { channel: "openai" });
    await settle();
    expect("payload" in outcome2 && outcome2.payload).toMatchObject({ channel: "openai", ok: false, reason: "HTTP 403：scope", enumerable: false });
  });

  test("④ 未装配（imageGen 或 imageGenConfig 缺席）→ command.unimplemented", async () => {
    const noPort = await verifyOf(undefined, fakeConfig(), { channel: "openai" });
    expect("errors" in noPort && noPort.errors[0]!.code).toBe("command.unimplemented");
    const port = fakePort([]);
    const noConfig = await verifyOf(port, undefined, { channel: "openai" });
    expect("errors" in noConfig && noConfig.errors[0]!.code).toBe("command.unimplemented");
  });
});
