import { describe, expect, test } from "bun:test";
import type { EventEnvelope } from "@helix/protocol";
import { handleConfigGetImage, handleConfigSetImage } from "../../src/adapters/driving/ws-server/handlers/config";
import type { WsCommandContext } from "../../src/adapters/driving/ws-server/handlers/context";
import type { ImageConfigState } from "../../src/application/services/imageConfig";

/** config.get/set_image handler（图片上下文生命周期治理批）：三字段单快照读面、
 *  部分更新合并写、非法数值显式拒绝。 */

function imageCtx(initial: ImageConfigState, type: "config.get_image" | "config.set_image", payload: Record<string, unknown> = {}) {
  const frames: EventEnvelope[] = [];
  const errors: { code: string; message: string }[] = [];
  const sender = { id: "conn-1" };
  let state = initial;
  let reads = 0;
  const ctx = {
    ws: { data: { sender } },
    type,
    payload,
    imageConfig: {
      current: () => {
        reads += 1;
        return state;
      },
      set: (next: ImageConfigState) => {
        state = next;
        return Promise.resolve();
      },
    },
    commandError: (_t: string, code: string, message: string) => {
      errors.push({ code, message });
    },
    rawSender: () => sender,
    sendNow: (_s: unknown, frame: EventEnvelope) => {
      frames.push(frame);
    },
  } as unknown as WsCommandContext;
  return { ctx, frames, errors, getState: () => state, getReads: () => reads };
}

const BASE: ImageConfigState = { downscaleEnabled: true, historyImageMaxTurns: 6, restoreImageCount: 3 };

describe("config.get_image（三字段单快照）", () => {
  test("① 回执携带三字段且只读一次 current()", () => {
    const { ctx, frames, errors, getReads } = imageCtx(BASE, "config.get_image");
    handleConfigGetImage(ctx);
    expect(errors).toEqual([]);
    expect(getReads()).toBe(1);
    expect((frames[0] as { payload: Record<string, unknown> }).payload).toEqual({ ...BASE });
  });

  test("② 未装配 imageConfig → command.unimplemented（零帧）", () => {
    const { ctx, frames, errors } = imageCtx(BASE, "config.get_image");
    (ctx as unknown as { imageConfig: undefined }).imageConfig = undefined;
    handleConfigGetImage(ctx);
    expect(frames).toEqual([]);
    expect(errors[0]?.code).toBe("command.unimplemented");
  });
});

describe("config.set_image（部分更新合并写）", () => {
  test("① 只提交一个数值字段 → 其余两字段保持现值", async () => {
    const { ctx, frames, errors, getState } = imageCtx(BASE, "config.set_image", { historyImageMaxTurns: 0 });
    handleConfigSetImage(ctx);
    await Promise.resolve();
    expect(errors).toEqual([]);
    expect(getState()).toEqual({ downscaleEnabled: true, historyImageMaxTurns: 0, restoreImageCount: 3 });
    expect((frames[0] as { payload: Record<string, unknown> }).payload).toEqual({ ...getState() });
  });

  test("② 三字段全提交 → 整体覆盖", async () => {
    const { ctx, getState } = imageCtx(BASE, "config.set_image", {
      downscaleEnabled: false, historyImageMaxTurns: 12, restoreImageCount: 0,
    });
    handleConfigSetImage(ctx);
    await Promise.resolve();
    expect(getState()).toEqual({ downscaleEnabled: false, historyImageMaxTurns: 12, restoreImageCount: 0 });
  });

  test("③ 非法数值（负数/小数/越界/字符串）→ invalid_payload 且零写入零帧", () => {
    for (const bad of [-1, 1.5, 101, "3"]) {
      const { ctx, frames, errors, getState } = imageCtx(BASE, "config.set_image", { historyImageMaxTurns: bad });
      handleConfigSetImage(ctx);
      expect(errors[0]?.code).toBe("command.invalid_payload");
      expect(frames).toEqual([]);
      expect(getState()).toEqual(BASE);
    }
    for (const bad of [-1, 21, null]) {
      const { ctx, frames, errors, getState } = imageCtx(BASE, "config.set_image", { restoreImageCount: bad });
      handleConfigSetImage(ctx);
      expect(errors[0]?.code).toBe("command.invalid_payload");
      expect(frames).toEqual([]);
      expect(getState()).toEqual(BASE);
    }
  });

  test("④ downscaleEnabled 类型错 → invalid_payload（v1 校验保留）", () => {
    const { ctx, errors } = imageCtx(BASE, "config.set_image", { downscaleEnabled: "yes" });
    handleConfigSetImage(ctx);
    expect(errors[0]?.code).toBe("command.invalid_payload");
  });
});
