/**
 * entry-image 消费者测试 —— session.entryImage.result 原图按需槽（图片下行
 * 三级管线批）：回执落 originalImages[entryId#index]；null 哨兵同样落槽（等待者
 * 立即 resolve null）；等待表在落槽刻唤醒；release action 清槽；快照切换清槽。
 */
import { beforeEach, describe, expect, test } from "vitest";
import type { EventEnvelope, PROTOCOL_VERSION } from "@helix/protocol";
import { applyEntryImageEvent, originalImageKey, waitForOriginalImage, __resetOriginalImageWaiters } from "./entry-image";
import { createInitialSessionState, sessionReducer } from "../session-reducer";
import type { SessionState } from "../state";

const v = "0.14" as typeof PROTOCOL_VERSION;

function resultEvent(entryId: string, index: number, dataUrl: string | null): EventEnvelope {
  return { v, type: "session.entryImage.result", channel: "session", sessionId: "s1", payload: { entryId, index, dataUrl } };
}

beforeEach(() => __resetOriginalImageWaiters());

describe("entry-image 消费者（session.entryImage.result → originalImages 槽）", () => {
  test("回执落槽：key = entryId#index，值为原图 dataURL；其余 state 不变", () => {
    const s0 = createInitialSessionState();
    const s1 = applyEntryImageEvent(s0, resultEvent("e7", 2, "data:image/png;base64,AAAA"));
    expect(s1.originalImages[originalImageKey("e7", 2)]).toBe("data:image/png;base64,AAAA");
    expect(s1.entries).toBe(s0.entries);
    expect(s1.originalImages).not.toBe(s0.originalImages); // 新对象（不可变）
  });

  test("null 哨兵（库中无原图）同样落槽——值 null（等待者据此立即 resolve）", () => {
    const s0 = createInitialSessionState();
    const s1 = applyEntryImageEvent(s0, resultEvent("e7", 0, null));
    expect(originalImageKey("e7", 0) in s1.originalImages).toBe(true);
    expect(s1.originalImages[originalImageKey("e7", 0)]).toBeNull();
  });

  test("非本块事件原样返回（同引用）", () => {
    const s0 = createInitialSessionState();
    const other = { v, type: "session.list.result", payload: { sessions: [] } } as unknown as EventEnvelope;
    expect(applyEntryImageEvent(s0, other)).toBe(s0);
  });

  test("等待表：waitForOriginalImage 登记后，回执落槽刻 resolve（不等 render）", async () => {
    const p = new Promise<string | null>((resolve) => waitForOriginalImage(originalImageKey("e1", 0), resolve));
    applyEntryImageEvent(createInitialSessionState(), resultEvent("e1", 0, "data:image/jpeg;base64,BBBB"));
    expect(await p).toBe("data:image/jpeg;base64,BBBB");
  });

  test("等待表：null 回执唤醒等待者为 null；无等待者时零副作用", async () => {
    const p = new Promise<string | null>((resolve) => waitForOriginalImage(originalImageKey("e1", 1), resolve));
    applyEntryImageEvent(createInitialSessionState(), resultEvent("e1", 1, null));
    expect(await p).toBeNull();
    // 无等待者的回执：不抛
    expect(() => applyEntryImageEvent(createInitialSessionState(), resultEvent("zz", 9, null))).not.toThrow();
  });

  test("dispatcher 路由：session.entryImage.result 经 route() 命中本消费者（全类型已消费守护）", async () => {
    const { route } = await import("../dispatcher");
    expect(route("session.entryImage.result")).toBe(applyEntryImageEvent);
  });

  test("reducer：ui/release-original-image 清槽（仅该 key）；不存在时原样返回", () => {
    const s0 = createInitialSessionState();
    const s1 = applyEntryImageEvent(applyEntryImageEvent(s0, resultEvent("e1", 0, "A")), resultEvent("e1", 1, "B"));
    const s2 = sessionReducer(s1, { type: "ui/release-original-image", entryId: "e1", index: 0 });
    expect(originalImageKey("e1", 0) in s2.originalImages).toBe(false);
    expect(s2.originalImages[originalImageKey("e1", 1)]).toBe("B");
    expect(sessionReducer(s2, { type: "ui/release-original-image", entryId: "e1", index: 0 })).toBe(s2);
  });
});
