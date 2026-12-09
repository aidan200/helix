/**
 * useOriginalImage —— 原图按需加载 hook（图片下行三级管线批·widgets 层接线）。
 *
 * 职责：把 store 的 `originalImages[entryId#index]` 槽变成 ImageStrip 需要的
 * `(index) => Promise<string | null>`：
 * - 调用（lightbox 打开）→ 命令面 requestOriginalImage 发 session.entryImage；
 * - 回执到达 → entry-image 消费者落槽 → 本 hook 的订阅者 resolve（null 哨兵 =
 *   库中无原图，立即 resolve null）；
 * - 超时（daemon 无该命令/断连）→ resolve null（维持缩略图，不永久挂起）；
 * - 离开当前张（lightbox 关闭 / 翻页走）→ 命令面 releaseOriginalImage 清槽 + 取消
 *   在途等待者（原图生命周期 = 该张的放大查看期；等待者被取消后，这张的迟到回执
 *   无人接，entry-image 消费者据此不落槽——否则快翻会留下一串无人释放的原图）。
 *
 * 为什么不用 effect 订阅 state：Promise 要在事件回调（点击）里 resolve，不能等
 * 下一次 render——等待表（consumers/entry-image 模块级 Map）在回执帧落槽刻由
 * consumer 唤醒等待者。
 *
 * 纯展示纪律保持：ImageStrip/ToolCard 不碰 entities；本 hook 是唯一接线点。
 */
import { useCallback, useRef } from "react";
import { useSession } from "@/entities/session/SessionContext";
import { originalImageKey, waitForOriginalImage, cancelOriginalImageWaiters } from "@/entities/session/model/consumers/entry-image";

/** 等待超时（ms）：daemon 无该命令（旧版）/ 断连——维持缩略图不永久挂起。 */
const WAIT_TIMEOUT_MS = 5000;

export function useOriginalImage(entryId: string): {
  loadOriginal: (index: number) => Promise<string | null>;
  release: () => void;
} {
  const { state, requestOriginalImage, releaseOriginalImage } = useSession();
  // state 用 ref 供回调读取最新值（回调身份稳定，ImageStrip effect 不因 rerender 重拉）
  const stateRef = useRef(state);
  stateRef.current = state;
  // 当前打开的下标（release 时知道清哪个槽）
  const openIndexRef = useRef<number | null>(null);

  const loadOriginal = useCallback(
    (index: number): Promise<string | null> => {
      const key = originalImageKey(entryId, index);
      // 槽已有值（重复点开同一张）：直接返回
      const cached = stateRef.current.originalImages[key];
      if (cached !== undefined) return Promise.resolve(cached);
      openIndexRef.current = index;
      return new Promise<string | null>((resolve) => {
        waitForOriginalImage(key, resolve);
        requestOriginalImage(entryId, index);
        // 超时兜底：无人唤醒（旧 daemon 无命令 / 断连）→ null（维持缩略图）
        setTimeout(() => cancelOriginalImageWaiters(key, null), WAIT_TIMEOUT_MS);
      });
    },
    [entryId, requestOriginalImage],
  );

  const release = useCallback(() => {
    const idx = openIndexRef.current;
    if (idx === null) return;
    openIndexRef.current = null;
    releaseOriginalImage(entryId, idx);
    // 在途等待者一并取消：不取消的话等待者会挂到超时兜底（5s），期间这张的迟到回执
    // 照样被当成「有人在等」而落槽——slot 刚被上面的命令清空又被回执填回来。
    cancelOriginalImageWaiters(originalImageKey(entryId, idx), null);
  }, [entryId, releaseOriginalImage]);

  return { loadOriginal, release };
}
