/**
 * entry-image 消费者测试 —— session.entryImage.result 原图按需槽（图片下行
 * 三级管线批）：回执落 originalImages[entryId#index]；null 哨兵同样落槽（等待者
 * 立即 resolve null）；等待表在落槽刻唤醒；**无人等待的回执不落槽**（查看期已
 * 结束的迟到回执不得变常驻）；release action 清槽；快照切换清槽。
 */
import { beforeEach, describe, expect, test } from "vitest";
import type { EventEnvelope, PROTOCOL_VERSION } from "@helix/protocol";
import { applyEntryImageEvent, cancelOriginalImageWaiters, originalImageKey, waitForOriginalImage, __resetOriginalImageWaiters } from "./entry-image";
import { createInitialSessionState, sessionReducer } from "../session-reducer";
import type { SessionState } from "../state";

const v = "0.14" as typeof PROTOCOL_VERSION;

function resultEvent(entryId: string, index: number, dataUrl: string | null): EventEnvelope {
  return { v, type: "session.entryImage.result", channel: "session", sessionId: "s1", payload: { entryId, index, dataUrl } };
}

/** 登记一个等待者（模拟 useOriginalImage 在点开时登记）；返回收值数组供断言。 */
function awaitSlot(entryId: string, index: number): Array<string | null> {
  const got: Array<string | null> = [];
  waitForOriginalImage(originalImageKey(entryId, index), (value) => {
    got.push(value);
  });
  return got;
}

beforeEach(() => __resetOriginalImageWaiters());

describe("entry-image 消费者（session.entryImage.result → originalImages 槽）", () => {
  test("回执落槽（有人在等时）：key = entryId#index，值为原图 dataURL；其余 state 不变", () => {
    const s0 = createInitialSessionState();
    const got = awaitSlot("e7", 2);
    const s1 = applyEntryImageEvent(s0, resultEvent("e7", 2, "data:image/png;base64,AAAA"));
    expect(s1.originalImages[originalImageKey("e7", 2)]).toBe("data:image/png;base64,AAAA");
    expect(got).toEqual(["data:image/png;base64,AAAA"]);
    expect(s1.entries).toBe(s0.entries);
    expect(s1.originalImages).not.toBe(s0.originalImages); // 新对象（不可变）
  });

  test("无人等待的回执不落槽：原样返回同引用（迟到回执不得变常驻）", () => {
    const s0 = createInitialSessionState();
    const s1 = applyEntryImageEvent(s0, resultEvent("e7", 2, "data:image/png;base64,LATE"));
    expect(s1).toBe(s0);
    expect(originalImageKey("e7", 2) in s1.originalImages).toBe(false);
  });

  test("查看期已结束的迟到回执不落槽：等待者被取消（release/超时）后回执才到 → 原样返回", () => {
    const s0 = createInitialSessionState();
    const got = awaitSlot("e7", 2);
    // 等待者已被取消（useOriginalImage.release 取消在途等待；超时兜底同径）
    cancelOriginalImageWaiters(originalImageKey("e7", 2), null);
    expect(got).toEqual([null]);
    const s1 = applyEntryImageEvent(s0, resultEvent("e7", 2, "data:image/png;base64,LATE"));
    expect(s1).toBe(s0);
    // 再开同一张 → 新等待者 → 回执正常落槽（取消不影响后续合法请求）
    const again = awaitSlot("e7", 2);
    const s2 = applyEntryImageEvent(s1, resultEvent("e7", 2, "data:image/png;base64,OK"));
    expect(s2.originalImages[originalImageKey("e7", 2)]).toBe("data:image/png;base64,OK");
    expect(again).toEqual(["data:image/png;base64,OK"]);
  });

  test("null 哨兵（库中无原图）同样落槽——值 null（等待者据此立即 resolve）", () => {
    const s0 = createInitialSessionState();
    const got = awaitSlot("e7", 0);
    const s1 = applyEntryImageEvent(s0, resultEvent("e7", 0, null));
    expect(originalImageKey("e7", 0) in s1.originalImages).toBe(true);
    expect(s1.originalImages[originalImageKey("e7", 0)]).toBeNull();
    expect(got).toEqual([null]);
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

  test("等待表：null 回执唤醒等待者为 null；无等待者时不抛、不落槽", async () => {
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
    awaitSlot("e1", 0);
    awaitSlot("e1", 1);
    const s1 = applyEntryImageEvent(applyEntryImageEvent(s0, resultEvent("e1", 0, "A")), resultEvent("e1", 1, "B"));
    const s2 = sessionReducer(s1, { type: "ui/release-original-image", entryId: "e1", index: 0 });
    expect(originalImageKey("e1", 0) in s2.originalImages).toBe(false);
    expect(s2.originalImages[originalImageKey("e1", 1)]).toBe("B");
    expect(sessionReducer(s2, { type: "ui/release-original-image", entryId: "e1", index: 0 })).toBe(s2);
  });
});
