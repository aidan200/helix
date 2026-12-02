// @vitest-environment jsdom
/**
 * ImageStrip 原图按需加载测试（图片下行三级管线批）。
 *
 * 契约：images 恒为缩略副本（wire 常驻）；点开放大 → loadOriginal(index) 拉原图：
 * 拉到前 lightbox 先显缩略图（立即可见）、拉到后换 src、null（库中无原图）维持
 * 缩略图；关闭 → onClose 通知释放（原图生命周期 = 放大查看期）。无 loadOriginal
 * = 旧行为（images 即原图，直放大）。纯 props 驱动，零 provider。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import ImageStrip, { __decodeGate } from "./ImageStrip";

localStorage.setItem("helix-lang", "zh-CN");
afterEach(cleanup);

const THUMB_A = "data:image/jpeg;base64,THUMB_A";
const THUMB_B = "data:image/png;base64,THUMB_B";
const FULL_A = "data:image/png;base64,FULL_A";

function lightboxImg(): HTMLImageElement {
  return document.querySelector(".img-lightbox img") as HTMLImageElement;
}

describe("ImageStrip 原图按需加载", () => {
  it("无 loadOriginal：旧行为——点开 lightbox src = images[i]（缩略即原图）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[THUMB_A]} />
      </I18nProvider>,
    );
    fireEvent.click(document.querySelector(".img-thumb")!);
    expect(lightboxImg().getAttribute("src")).toBe(THUMB_A);
    expect(document.querySelector(".img-lightbox img")!.getAttribute("title")).not.toContain("原图不可用");
  });

  it("有 loadOriginal：点开立即显缩略图 → resolve 原图后换 src", async () => {
    let resolveFull!: (v: string | null) => void;
    const loadOriginal = vi.fn(() => new Promise<string | null>((r) => (resolveFull = r)));
    render(
      <I18nProvider>
        <ImageStrip images={[THUMB_A]} loadOriginal={loadOriginal} />
      </I18nProvider>,
    );
    fireEvent.click(document.querySelector(".img-thumb")!);
    // 拉取中：lightbox 已开、显缩略图
    expect(lightboxImg().getAttribute("src")).toBe(THUMB_A);
    expect(loadOriginal).toHaveBeenCalledWith(0);
    await act(async () => resolveFull(FULL_A));
    expect(lightboxImg().getAttribute("src")).toBe(FULL_A);
  });

  it("loadOriginal 返回 null（库中无原图）：维持缩略图 + title 标「原图不可用」", async () => {
    render(
      <I18nProvider>
        <ImageStrip images={[THUMB_A, THUMB_B]} loadOriginal={async (i) => (i === 0 ? null : "x")} />
      </I18nProvider>,
    );
    const thumbs = document.querySelectorAll(".img-thumb");
    fireEvent.click(thumbs[1]!); // 第二张 → "x"（模拟拉到）
    await waitFor(() => expect(lightboxImg().getAttribute("src")).toBe("x"));
    fireEvent.click(document.querySelector(".img-lightbox-close")!);
    fireEvent.click(thumbs[0]!); // 第一张 → null
    await waitFor(() => expect(lightboxImg().getAttribute("title")).toContain("原图不可用"));
    expect(lightboxImg().getAttribute("src")).toBe(THUMB_A);
  });

  it("关闭（Esc / ✕ / 遮罩）→ onClose 调用一次（释放原图槽）；再开再次调用", () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ImageStrip images={[THUMB_A]} loadOriginal={async () => null} onClose={onClose} />
      </I18nProvider>,
    );
    fireEvent.click(document.querySelector(".img-thumb")!);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".img-lightbox")).toBeNull();
    fireEvent.click(document.querySelector(".img-thumb")!);
    fireEvent.click(document.querySelector(".img-lightbox-close")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("快速连点两张：过期结果作废——lightbox src 是第二张的原图", async () => {
    const resolvers: Array<(v: string | null) => void> = [];
    const loadOriginal = vi.fn(
      (_i: number) => new Promise<string | null>((r) => resolvers.push(r)),
    );
    render(
      <I18nProvider>
        <ImageStrip images={[THUMB_A, THUMB_B]} loadOriginal={loadOriginal} />
      </I18nProvider>,
    );
    const thumbs = document.querySelectorAll(".img-thumb");
    fireEvent.click(thumbs[0]!);
    fireEvent.click(thumbs[1]!); // 未等第一张 resolve 即切第二张
    await act(async () => resolvers[1]!(FULL_A));
    expect(lightboxImg().getAttribute("src")).toBe(FULL_A);
    await act(async () => resolvers[0]!("STALE")); // 第一张迟到：作废
    expect(lightboxImg().getAttribute("src")).toBe(FULL_A);
  });

  it("onClose 语义 = 关闭即通知（与 loadOriginal 无关）：无 loadOriginal 时同样调用", () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ImageStrip images={[THUMB_A]} onClose={onClose} />
      </I18nProvider>,
    );
    fireEvent.click(document.querySelector(".img-thumb")!);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ImageStrip 缩略图逐个加载（尺寸占位 + 并发闸）", () => {
  beforeEach(() => __decodeGate.reset());
  /** DOM 态读面：已挂 src 的 <img> 数 / 骨架占位数（闸位计数经 __decodeGate.snapshot 直读）。 */
  const mountedSrcs = () => document.querySelectorAll(".img-thumb img").length;
  const skeletons = () => document.querySelectorAll(".img-thumb-skeleton").length;

  it("超过并发上限的缩略图先渲染骨架（不挂 src），前序释放后依次挂载", async () => {
    const imgs = Array.from({ length: 10 }, (_, i) => `data:image/png;base64,AAAA${i}`);
    render(
      <I18nProvider>
        <ImageStrip images={imgs} />
      </I18nProvider>,
    );
    // 首帧：全局并发 4——前 4 张同步挂 src，其余骨架占位（布局期尺寸已定，零解码）
    expect(mountedSrcs()).toBe(4);
    expect(skeletons()).toBe(6);
    // 模拟前 4 张 onLoad → 释放闸位 → 排队的依次取得闸位挂 src（jsdom 不自动派发 load）
    for (let round = 0; round < 6; round++) {
      const pending = document.querySelectorAll(".img-thumb img:not([data-done]") ;
      for (const img of pending) {
        img.setAttribute("data-done", "1");
        fireEvent.load(img);
      }
      await act(async () => { await Promise.resolve(); });
    }
    await waitFor(() => expect(mountedSrcs()).toBe(10));
    expect(skeletons()).toBe(0);
  });

  it("onLoad 后 data-loaded 置位（fade-in 过渡触发钩子）且尺寸属性固定 64×64", () => {
    render(
      <I18nProvider>
        <ImageStrip images={["data:image/png;base64,BBBB"]} />
      </I18nProvider>,
    );
    const img = screen.getByRole("img");
    expect(img.getAttribute("width")).toBe("64");
    expect(img.getAttribute("height")).toBe("64");
    expect(document.querySelector(".img-thumb")!.getAttribute("data-loaded")).toBeNull();
    fireEvent.load(img);
    expect(document.querySelector(".img-thumb")!.getAttribute("data-loaded")).toBe("true");
  });

  it("卸载释放闸位：在途/排队中的 Thumb 卸载不泄漏并发额（后续 strip 仍能同步挂载）", async () => {
    const r = render(
      <I18nProvider>
        <ImageStrip images={Array.from({ length: 8 }, (_, i) => `data:image/png;base64,CCCC${i}`)} />
      </I18nProvider>,
    );
    expect(mountedSrcs()).toBe(4);
    expect(skeletons()).toBe(4);
    r.unmount();
    // 归还在卸载后的微任务里完成（排队者被取消时归还其尚未取得的额度）
    await act(async () => {
      await Promise.resolve();
    });
    expect(__decodeGate.snapshot()).toEqual({ running: 0, waiting: 0 });
    // 闸位归零：新 strip 的前 4 张再次同步挂载
    render(
      <I18nProvider>
        <ImageStrip images={Array.from({ length: 4 }, (_, i) => `data:image/png;base64,DDDD${i}`)} />
      </I18nProvider>,
    );
    expect(mountedSrcs()).toBe(4);
    expect(skeletons()).toBe(0);
  });
});
