// @vitest-environment jsdom
/**
 * useOriginalImage 测试 —— 原图按需 hook 的等待者生命周期（查看期 = 某一张图的在显期）。
 *
 * - 点开：登记等待者 + 发 session.entryImage 请求；回执到 → Promise resolve 槽值；
 * - release：发清槽命令 + **取消在途等待者**——查看期已结束的迟到回执无人接，
 *   entry-image 消费者据此不落槽（否则翻页快翻会留下一串无人释放的原图）；
 * - 重复点开同一张（槽已有值）：直接返回缓存，不重复发请求。
 *
 * useSession 以模块替身注入（hook 只消费 state / requestOriginalImage /
 * releaseOriginalImage 三面）；回执经真实消费者 + 真实 reducer 走完整条落槽链路。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { EventEnvelope, PROTOCOL_VERSION } from "@helix/protocol";

const session = vi.hoisted(() => ({
  state: { originalImages: {} } as Record<string, unknown>,
  requestOriginalImage: vi.fn<(entryId: string, index: number) => void>(),
  releaseOriginalImage: vi.fn<(entryId: string, index: number) => void>(),
}));

vi.mock("./SessionContext", () => ({ useSession: () => session }));

import { useOriginalImage } from "./useOriginalImage";
import { __resetOriginalImageWaiters, applyEntryImageEvent, originalImageKey } from "./model/consumers/entry-image";
import { sessionReducer } from "./model/session-reducer";
import type { SessionState } from "./model/state";

const FULL = "data:image/png;base64,FULL";
const V = "0.14" as typeof PROTOCOL_VERSION;

function resultEvent(entryId: string, index: number, dataUrl: string | null): EventEnvelope {
  return { v: V, type: "session.entryImage.result", channel: "session", sessionId: "s1", payload: { entryId, index, dataUrl } };
}

type Api = ReturnType<typeof useOriginalImage>;

/** 探针：把 hook 面交到测试手里（hook 无 DOM 产物）。 */
let api: Api | null = null;
function Probe({ entryId }: { entryId: string }) {
  api = useOriginalImage(entryId);
  return null;
}

const mount = (entryId = "e1"): Api => {
  api = null;
  render(<Probe entryId={entryId} />);
  return api!;
};

/** 回执经真实消费者落槽（返回落槽后的新 state，测试回写替身供 hook 的缓存路径读取）。 */
const deliver = (state: SessionState, index: number, dataUrl: string | null): SessionState =>
  applyEntryImageEvent(state, resultEvent("e1", index, dataUrl));

beforeEach(() => {
  __resetOriginalImageWaiters();
  session.state = { originalImages: {} };
  session.requestOriginalImage.mockReset();
  session.releaseOriginalImage.mockReset();
  vi.useFakeTimers(); // 吞掉 5s 超时兜底的定时器（用例不等待超时）
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useOriginalImage（原图按需：等待者生命周期）", () => {
  it("点开 → 登记等待者 + 发请求；回执落槽刻 resolve 槽值", async () => {
    const { loadOriginal } = mount();
    const got: Array<string | null> = [];
    let pending!: Promise<string | null>;
    act(() => {
      pending = loadOriginal(0);
      void pending.then((v) => got.push(v));
    });
    expect(session.requestOriginalImage).toHaveBeenCalledTimes(1);
    expect(session.requestOriginalImage).toHaveBeenCalledWith("e1", 0);
    expect(got).toEqual([]); // 回执未到：挂起
    const next = deliver(session.state as unknown as SessionState, 0, FULL);
    expect(next.originalImages[originalImageKey("e1", 0)]).toBe(FULL);
    await expect(pending).resolves.toBe(FULL);
  });

  it("release：发清槽命令 + 取消在途等待者——迟到回执无人接、不落槽", async () => {
    const { loadOriginal, release } = mount();
    let pending!: Promise<string | null>;
    act(() => {
      pending = loadOriginal(0);
    });
    act(() => release());
    expect(session.releaseOriginalImage).toHaveBeenCalledTimes(1);
    expect(session.releaseOriginalImage).toHaveBeenCalledWith("e1", 0);
    // 等待者已被取消：Promise 立即 settle（不等 5s 超时）
    await expect(pending).resolves.toBeNull();
    // 回执此刻才到（翻页快于回执）：无人等待 → 消费者原样返回，原图不进常驻 store
    const s = session.state as unknown as SessionState;
    expect(deliver(s, 0, FULL)).toBe(s);
    // 未加载过就 release：不发空命令
    act(() => release());
    expect(session.releaseOriginalImage).toHaveBeenCalledTimes(1);
  });

  it("回执已落槽后 release：等待者已清、槽由 reducer 清除（翻页离开 = 该张查看期结束）", async () => {
    const { loadOriginal, release } = mount();
    let pending!: Promise<string | null>;
    act(() => {
      pending = loadOriginal(0);
    });
    const s1 = deliver(session.state as unknown as SessionState, 0, FULL);
    await expect(pending).resolves.toBe(FULL);
    act(() => release());
    expect(session.releaseOriginalImage).toHaveBeenCalledWith("e1", 0);
    const s2 = sessionReducer(s1, { type: "ui/release-original-image", entryId: "e1", index: 0 });
    expect(originalImageKey("e1", 0) in s2.originalImages).toBe(false);
    // 迟到的重复回执：等待者已在落槽刻被取走 → 不重新落槽
    expect(deliver(s2, 0, FULL)).toBe(s2);
  });

  it("重复点开同一张（槽已有值）：直接返回缓存值，不重复发请求", async () => {
    session.state = { originalImages: { [originalImageKey("e1", 0)]: FULL } };
    const { loadOriginal } = mount();
    let value: string | null | undefined;
    await act(async () => {
      value = await loadOriginal(0);
    });
    expect(value).toBe(FULL);
    expect(session.requestOriginalImage).not.toHaveBeenCalled();
  });
});
