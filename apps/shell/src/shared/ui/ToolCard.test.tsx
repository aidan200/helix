// @vitest-environment jsdom
/**
 * ToolCard 工具结果附图默认显示（图片双面分离批）：
 * 附图不再随折叠——done 态带图时卡片默认渲染 ImageStrip（用户第一眼即见，
 * display_image 展示通道/generate_image 原图预览的第一现场）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import ToolCard from "./ToolCard";
import { I18nProvider } from "@/shared/i18n";

const entry = (over?: Record<string, unknown>) =>
  ({
    id: "tc-1",
    kind: "tool" as const,
    state: "done" as const,
    name: "display_image",
    args: "{}",
    result: "已向用户展示 1 张图片",
    durationMs: 12,
    ...over,
  }) as unknown as Parameters<typeof ToolCard>[0]["entry"];

function ui(e: Parameters<typeof ToolCard>[0]["entry"]) {
  return render(
    <I18nProvider>
      <ToolCard entry={e} />
    </I18nProvider>,
  );
}

afterEach(() => cleanup());

describe("ToolCard 附图默认显示（双面分离批）", () => {
  it("done 态带 images：折叠态（未点击）即渲染图片", () => {
    const { container } = ui(entry({ images: ["data:image/png;base64,iVBORw0KGgo="] }));
    // 未点击（无 .open——CSS 折叠态）但图片已渲染（不随折叠）
    expect(container.querySelector(".tool-card.open")).toBeNull();
    expect(container.querySelectorAll("img").length).toBeGreaterThan(0);
  });

  it("running 态不渲染图片（无 body 无图——首帧无结果）", () => {
    const { container } = ui(entry({ state: "running" }));
    expect(container.querySelectorAll("img").length).toBe(0);
  });

  it("无 images 的 done 态零图（现状零漂移）", () => {
    const { container } = ui(entry({}));
    expect(container.querySelectorAll("img").length).toBe(0);
  });
});
