// @vitest-environment jsdom
/**
 * ImageStrip 图片查看器测试（2026-11-24 交互修复批）。
 *
 * - 多级缩放：点大图本体档位循环 fit → 1× → 2× → 4× → fit（上一版双态
 *   fit↔natural 只能一步，用户反馈"放大需要多级别"）；
 * - 显式关闭按钮：lightbox 常驻 ✕ 钮（aria-label 可达；点图本体不再承担
 *   关闭语义——用户反馈"误触"，遮罩/Esc/✕ 三个关闭面）；
 * - 禁选中：双击大图不应触发原生文本选择（蓝色覆盖层影响观察）——
 *   user-select:none 由 CSS 承载（jsdom 不算布局，探针查类名挂载）；
 * - 降级注记卡（非 dataURL 项）不参与放大。
 * 纯展示纪律：数据只来自 props，零 entities/session 依赖（组件头注契约）。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "@/shared/i18n";
import ImageStrip from "../ImageStrip";

const IMG1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

afterEach(cleanup);

// jsdom navigator.language=en-US，显式钉 zh-CN（断言用中文词条）
beforeEach(() => {
  localStorage.setItem("helix-lang", "zh-CN");
});

describe("ImageStrip 多级缩放与关闭（2026-11-24 交互修复批）", () => {
  it("点大图本体档位循环：fit → 1× → 2× → 4× → 复位 fit", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox");
    expect(lightbox).not.toBeNull();
    const img = lightbox!.querySelector("img")!;
    // 初始 fit
    expect(lightbox!.dataset.zoom).toBe("fit");
    // fit → 1×
    fireEvent.click(img);
    expect(lightbox!.dataset.zoom).toBe("1");
    // 1× → 2×
    fireEvent.click(img);
    expect(lightbox!.dataset.zoom).toBe("2");
    // 2× → 4×
    fireEvent.click(img);
    expect(lightbox!.dataset.zoom).toBe("4");
    // 4× → 复位 fit
    fireEvent.click(img);
    expect(lightbox!.dataset.zoom).toBe("fit");
  });

  it("data-zoom 档位变化驱动 CSS 缩放（档位-规则映射在 CSS 源文件，此处守组件侧档位语义）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    const img = lightbox.querySelector("img")!;
    // 档位语义链：fit → 1 → 2 → 4（CSS 规则按 data-zoom 属性选择器生效，
    // 映射存在性由 CSS 源文件断言——jsdom 不算 transform 数值，不加载样式表）
    for (const level of ["1", "2", "4"]) {
      fireEvent.click(img);
      expect(lightbox.dataset.zoom).toBe(level);
    }
  });

  it("显式关闭按钮：lightbox 常驻 ✕ 钮，点击关闭", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const closeBtn = screen.getByRole("button", { name: "关闭" });
    expect(closeBtn).toBeTruthy();
    fireEvent.click(closeBtn);
    expect(document.querySelector(".img-lightbox")).toBeNull();
  });

  it("点图本体不关闭（缩放语义与关闭语义分离——误触防护）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    fireEvent.click(lightbox.querySelector("img")!);
    expect(document.querySelector(".img-lightbox")).not.toBeNull();
  });

  it("img 与关闭钮挂 user-select 禁选类（双击不产生蓝色选中层）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    // 禁选在 lightbox 容器级（图+钮+遮罩全覆盖），CSS user-select:none 承载
    expect(lightbox.className).toContain("no-select");
  });
});

describe("ImageStrip 滚动层隔离（2026-11-24 ✕ 钮定位修复批）", () => {
  it("✕ 钮是 lightbox 直子（不在滚动 viewport 层内——平移/滚动不带走按钮）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    const viewport = lightbox.querySelector<HTMLElement>(".img-lightbox-viewport")!;
    const closeBtn = lightbox.querySelector<HTMLElement>(".img-lightbox-close")!;
    // 结构断言：viewport 与 ✕ 钮是 lightbox 平级直子；钮不在 viewport 内
    expect(viewport.parentElement).toBe(lightbox);
    expect(closeBtn.parentElement).toBe(lightbox);
    expect(viewport.contains(closeBtn)).toBe(false);
    // 钮在 viewport 之后（右侧同层叠序，遮罩层之上）
    expect(lightbox.lastElementChild).toBe(closeBtn);
  });

  it("点 viewport 空白处（图片外）关闭——关闭面随滚动层拆分保持", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    const viewport = lightbox.querySelector<HTMLElement>(".img-lightbox-viewport")!;
    // 点 viewport 空白（非 img）即遮罩语义
    fireEvent.click(viewport);
    expect(document.querySelector(".img-lightbox")).toBeNull();
  });
});

describe("ImageStrip 基线回归（前批已绿面，防退化）", () => {
  it("缩略图点击打开 lightbox；Esc 关闭", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    expect(document.querySelector(".img-lightbox")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".img-lightbox")).toBeNull();
  });

  it("点遮罩关闭（viewport 空白处；点大图本体/✕ 钮不关）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    const viewport = lightbox.querySelector<HTMLElement>(".img-lightbox-viewport")!;
    // 点大图本体不关
    fireEvent.click(viewport.querySelector("img")!);
    expect(document.querySelector(".img-lightbox")).not.toBeNull();
    // 点 viewport 空白关闭
    fireEvent.click(viewport);
    expect(document.querySelector(".img-lightbox")).toBeNull();
  });

  it("非 dataURL 项降级为说明卡（不参与放大）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={["（快照省略注记）原图在会话库"]} />
      </I18nProvider>,
    );
    expect(document.querySelector(".img-thumb")).toBeNull();
    expect(document.querySelector(".img-note")).not.toBeNull();
  });
});
