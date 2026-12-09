/**
 * entry-image 消费者 —— session.entryImage.result（图片下行三级管线批）：
 * 原图按需拉取回执。
 *
 * wire 常驻的 images 一律是缩略副本（≤ 缩略图预算）；用户点开放大时发
 * session.entryImage 拉原图，本消费者把 dataUrl 落 `originalImages[entryId#index]`
 * 槽——**独立于 entries**（原图不得混入时间轴常驻状态）。离开当前张（lightbox
 * 关闭 / 翻页走）时 ImageStrip dispatch `originalImageRelease` 清槽（原图生命周期 =
 * 该张的放大查看期）。
 *
 * **有人等待才落槽**：等待者（useOriginalImage 点开时登记、离开时取消）是「这张图
 * 正在被看」的唯一凭证。无人等待的回执（离开后才到 / 超时兜底已过）落槽即无人
 * 释放的常驻泄漏——按住方向键快翻时每一张的迟到回执都会这样滞留，故原样返回。
 *
 * dataUrl=null（库中无原图：省略注记替换/越界/条目不存在）→ 落 null 哨兵
 *（useOriginalImage 等待者据此立即 resolve null，不超时）；ImageStrip 维持缩略图
 * 放大（降级可见、不破图）。
 * 会话切换：快照消费者整体替换时同批清槽（跨会话 entryId 撞号防御）。
 * 纯函数纪律（AG-14）：无 React / 无 IO / 无 Date.now；等待表是模块级 Map（非 IO），
 * consumer 落槽即唤醒等待者——useOriginalImage 的 Promise 在帧到达刻 resolve。
 */
import type { EventEnvelope } from "@helix/protocol";
import type { SessionState } from "../state";

/** 本块承接的帧事件 type（dispatcher 注册面）。 */
export const ENTRY_IMAGE_EVENT_TYPES = ["session.entryImage.result"] as const;

/** 槽键：entryId#index（与 daemon 回执 payload 二元组同构）。 */
export function originalImageKey(entryId: string, index: number): string {
  return `${entryId}#${index}`;
}

export function applyEntryImageEvent(s: SessionState, event: EventEnvelope): SessionState {
  if (event.type !== "session.entryImage.result") return s;
  const { entryId, index, dataUrl } = event.payload;
  const key = originalImageKey(entryId, index);
  // 先唤醒等待者再返回新态（等待者在点击回调里 Promise 等待，不等下一次 render）
  const awaited = resolveOriginalImageWaiters(key, dataUrl);
  // 无人等待 = 这张图已不被查看（等待者已被 release 取消 / 超时兜底已过）：不落槽
  if (!awaited) return s;
  return { ...s, originalImages: { ...s.originalImages, [key]: dataUrl } };
}

// ── 等待表（hooks ↔ consumer 桥）────────────────────────────────────
// useOriginalImage（widgets 层）在点击回调里 Promise 等待槽值；回执帧到达时
// consumer 是纯函数不能 resolve——由 dispatcher 注册项的 after 钩子调本函数。
// 模块级 Map 非 IO（纯函数纪律允许）；key 分仓，同 key 多等待者全部唤醒。

type Resolver = (url: string | null) => void;
const waiters = new Map<string, Array<Resolver>>();

/** 登记等待者；返回取消函数（超时/组件卸载用）。 */
export function waitForOriginalImage(key: string, resolve: Resolver): void {
  const list = waiters.get(key);
  if (list === undefined) waiters.set(key, [resolve]);
  else list.push(resolve);
}

/** 回执落槽后唤醒等待者（null 哨兵同样唤醒——库中无原图）。
 *  返回是否有人在等：false = 该回执无主，调用方不得落槽。 */
export function resolveOriginalImageWaiters(key: string, dataUrl: string | null): boolean {
  const list = waiters.get(key);
  if (list === undefined) return false;
  waiters.delete(key);
  for (const r of list) r(dataUrl);
  return true;
}

/** 取消等待（查看期结束时的释放 / 超时兜底：无人唤醒——旧 daemon 无命令 / 断连）。 */
export function cancelOriginalImageWaiters(key: string, withValue: string | null): void {
  resolveOriginalImageWaiters(key, withValue);
}

/** 测试钩子：清等待表。 */
export function __resetOriginalImageWaiters(): void {
  waiters.clear();
}
