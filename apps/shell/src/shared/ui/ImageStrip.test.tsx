// @vitest-environment jsdom
/**
 * ImageStrip 测试（T9 图片下行/上行共用渲染件）：缩略图行 + 点击放大
 * lightbox（Esc/点外关闭）。user 气泡与工具卡复用同一组件。
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import ImageStrip from "./ImageStrip";

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const TINY_JPEG =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

function ui(images: string[]) {
  return render(
    <I18nProvider>
      <ImageStrip images={images} />
    </I18nProvider>,
  );
}

afterEach(cleanup);
localStorage.setItem("helix-lang", "zh-CN");

describe("ImageStrip（T9 图片渲染共用件）", () => {
  it("渲染缩略图行：每张图一个 img（data URL 直载，alt 带序号）", () => {
    ui([TINY_PNG, TINY_JPEG]);
    const imgs = screen.getAllByRole("img");
    expect(imgs).toHaveLength(2);
    expect(imgs[0]!.getAttribute("src")).toBe(TINY_PNG);
    expect(imgs[1]!.getAttribute("src")).toBe(TINY_JPEG);
    expect(imgs[0]!.getAttribute("alt")).toContain("1");
  });

  it("点击缩略图放大（lightbox 大图）；Esc 关闭", () => {
    ui([TINY_PNG]);
    fireEvent.click(screen.getByRole("img"));
    // lightbox：大图 img（与缩略图区分——dialog 角色）
    const dialog = screen.getByRole("dialog");
    const big = dialog.querySelector("img");
    expect(big).not.toBeNull();
    expect(big!.getAttribute("src")).toBe(TINY_PNG);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("点遮罩关闭；点大图本体不关（关闭面 = Esc/遮罩，非任意点击）", () => {
    ui([TINY_PNG]);
    fireEvent.click(screen.getByRole("img"));
    const dialog = screen.getByRole("dialog");
    // 逐级验证：点大图/图片本体不关闭（旧实现冒泡到遮罩即关）
    fireEvent.click(dialog.querySelector("img")!);
    expect(screen.queryByRole("dialog")).not.toBeNull();
    // 点遮罩（target===currentTarget）关闭
    fireEvent.click(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a11y：开层焦点移入 dialog，关层还原到开层前元素", () => {
    ui([TINY_PNG]);
    const thumb = screen.getByRole("button");
    thumb.focus();
    fireEvent.click(thumb);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb);
  });

  it("空数组不渲染任何 img", () => {
    const { container } = ui([]);
    expect(container.querySelector("img")).toBeNull();
  });

  it("非 data:image 项（快照省略注记）渲染降级说明卡而非破图 img", () => {
    const note = "[image omitted: 2304KB 超 wire 单图预算——原图在会话库，可让助手用 read 工具重新展示]";
    const { container } = ui([note]);
    // 不产生 img（src 非法只会破图问号）；降级卡可见可读（title 携原文）
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTitle(note).textContent).toContain("image omitted");
  });

  it("混合数组：dataURL 正常缩略可放大，省略注记降级卡不可点开 lightbox", () => {
    const note = "[image omitted: 512KB 超 wire 单图预算]";
    ui([TINY_PNG, note]);
    // dataURL 缩略正常
    const img = screen.getByRole("img");
    expect(img.getAttribute("src")).toBe(TINY_PNG);
    // 降级卡是静态文本（非 button，无放大语义）
    expect(screen.getByTitle(note).tagName).toBe("SPAN");
    fireEvent.click(screen.getByTitle(note));
    expect(screen.queryByRole("dialog")).toBeNull();
    // 点 dataURL 缩略仍可放大（索引语义不受混合影响）
    fireEvent.click(img.closest("button")!);
    expect(screen.getByRole("dialog").querySelector("img")!.getAttribute("src")).toBe(TINY_PNG);
  });

  it("lightbox 经 portal 渲染到 document.body（逃逸消息流祖先 stacking context 囚禁）", () => {
    // 回归（2026-11-24）：内联渲染时 fixed inset:0 被带 transform 的 log-rise
    // 动画祖先（.tool-card/.msg）囚禁成卡片盒大小，且被卡内 stacking context
    // 压层（展开侧栏盖住遮罩）——portal 到 body 后 fixed/z-index 回到根级生效。
    const { container } = ui([TINY_PNG]);
    fireEvent.click(screen.getByRole("img"));
    const dialog = screen.getByRole("dialog");
    expect(dialog.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
  });

  it("点击大图切换缩放（fit ↔ 100% 原大），切换不关闭 lightbox", () => {
    ui([TINY_PNG]);
    fireEvent.click(screen.getByRole("img"));
    const dialog = screen.getByRole("dialog");
    const big = dialog.querySelector("img")!;
    expect(dialog.getAttribute("data-zoom")).toBe("fit");
    fireEvent.click(big);
    expect(dialog.getAttribute("data-zoom")).toBe("natural");
    expect(screen.queryByRole("dialog")).not.toBeNull();
    fireEvent.click(big);
    expect(dialog.getAttribute("data-zoom")).toBe("fit");
    expect(screen.queryByRole("dialog")).not.toBeNull();
  });

  it("重新打开 lightbox 缩放复位为 fit（缩放是查看态非持久态）", () => {
    ui([TINY_PNG]);
    const thumb = screen.getByRole("button");
    fireEvent.click(thumb);
    fireEvent.click(screen.getByRole("dialog").querySelector("img")!);
    expect(screen.getByRole("dialog").getAttribute("data-zoom")).toBe("natural");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(thumb);
    expect(screen.getByRole("dialog").getAttribute("data-zoom")).toBe("fit");
  });
});
