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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { I18nProvider } from "@/shared/i18n";
import ImageStrip from "../ImageStrip";

const IMG1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** 翻页用多图（jsdom 不解码，src 只需互异且满足 dataURL 契约）。 */
const IMGS = ["data:image/png;base64,PAGE_A", "data:image/png;base64,PAGE_B", "data:image/png;base64,PAGE_C"];

/** 当前开层大图的 src（断言「正在看哪一张」的唯一读面）。 */
const lightboxSrc = (): string | null => document.querySelector(".img-lightbox img")?.getAttribute("src") ?? null;
/** 点第 i 张缩略图开层。 */
const openThumb = (i: number): void => {
  fireEvent.click(document.querySelectorAll<HTMLButtonElement>(".img-thumb")[i]!);
};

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

describe("ImageStrip 溢出滚动可达性（2026-11-24 2× 档左溢出修复批）", () => {
  /**
   * 根因：viewport 层 flex 居中（justify-content:center）+ transform scale 缩放，
   * 图片超容器时溢出被 flex 居中均匀分到两侧；CSS 滚动模型起点固定在左上角，
   * 左侧溢出落在滚动可达区之外——2×/4× 档图超视口时左半边拖不回来
   * （用户实测："放大到第二次的时候图不能向右侧拖动，最左侧的图看不完整"）。
   * 修法：数值档下 viewport 改 safe center（装得下居中，装不下贴滚动区起点，
   * 左上角溢出始终可达）。CSS 几何由样式文件承载（jsdom 不算布局），
   * 此处守 CSS 源的规则存在性 + 组件档位联动语义。
   */
  const readAppCss = () => readFileSync(resolve(__dirname, "../styles/app.css"), "utf8");

  it("数值档 viewport 溢出锚定滚动区起点（safe center——左侧溢出可拖回）", () => {
    const css = readAppCss();
    // 数值档的 viewport 规则必须含 safe 居中（溢出时不丢左侧可达性）。
    // 选择器形态：.img-lightbox[data-zoom="N"] .img-lightbox-viewport（档位在 lightbox 层）
    // 锚定数值档分组规则（选择器组末行 [data-zoom="4"]）后切 400 字符检查声明
    const idx = css.indexOf('.img-lightbox[data-zoom="4"] .img-lightbox-viewport');
    expect(idx).toBeGreaterThanOrEqual(0);
    const block = css.slice(idx, idx + 400);
    expect(block).toMatch(/justify-content:\s*safe center/);
    expect(block).toMatch(/align-items:\s*safe center/);
    // 兑底：safe 不被支持时锚 flex-start（不回到不可达的左溢出）
    expect(css).toMatch(/@supports not \(justify-content: safe center\)/);
    // fit 档不受影响（适应窗口，无溢出场景——不带 safe）
    const fitRule = css.match(/\.img-lightbox-viewport\s*\{[^}]*?\}/);
    expect(fitRule?.[0]).not.toMatch(/safe center/);
  });

  it("档位切换驱动 data-zoom 属性（CSS 几何钩子在线）", () => {
    render(
      <I18nProvider>
        <ImageStrip images={[IMG1]} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    expect(lightbox.dataset.zoom).toBe("fit");
    const img = lightbox.querySelector("img")!;
    fireEvent.click(img);
    expect(lightbox.dataset.zoom).toBe("1");
    fireEvent.click(img);
    expect(lightbox.dataset.zoom).toBe("2");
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

describe("ImageStrip 翻页（上一张/下一张）", () => {
  /**
   * 需求：同一行多图时不必关层再点下一张——lightbox 内左右翻页。
   * 契约：
   * - ≥2 张可放大图才出现翻页钮与计数（单图不加 chrome）；
   * - 输入面 = 左右翻页钮 + ←/→ 方向键；Esc 仍关闭；
   * - 边界不回绕：首张禁用「上一张」、末张禁用「下一张」，边界按键无操作；
   * - 翻页跳过不可放大的说明卡（非 dataURL 项），计数只数可放大图；
   * - 缩放是针对某一张图的查看态：翻页复位 fit（边界无操作时不动）；
   * - 焦点契约只挂在开层/关层：翻页不移焦（关层仍还原到开层前元素）。
   */
  const renderStrip = (images: readonly string[]) =>
    render(
      <I18nProvider>
        <ImageStrip images={images} />
      </I18nProvider>,
    );
  const prevBtn = (): HTMLButtonElement => screen.getByRole("button", { name: "上一张" });
  const nextBtn = (): HTMLButtonElement => screen.getByRole("button", { name: "下一张" });
  const counter = (): string | null => document.querySelector(".img-lightbox-counter")?.textContent ?? null;
  const readAppCss = () => readFileSync(resolve(__dirname, "../styles/app.css"), "utf8");

  it("多图：翻页钮 + 计数出现；下一张/上一张切换 src，计数随之", () => {
    renderStrip(IMGS);
    expect(document.querySelector(".img-lightbox")).toBeNull();
    openThumb(1);
    expect(lightboxSrc()).toBe(IMGS[1]);
    expect(counter()).toBe("2 / 3");
    fireEvent.click(nextBtn());
    expect(lightboxSrc()).toBe(IMGS[2]);
    expect(counter()).toBe("3 / 3");
    fireEvent.click(prevBtn());
    fireEvent.click(prevBtn());
    expect(lightboxSrc()).toBe(IMGS[0]);
    expect(counter()).toBe("1 / 3");
  });

  it("键盘：→ 下一张、← 上一张，Esc 仍关闭", () => {
    renderStrip(IMGS);
    openThumb(0);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(lightboxSrc()).toBe(IMGS[1]);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(lightboxSrc()).toBe(IMGS[0]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".img-lightbox")).toBeNull();
  });

  it("边界不回绕：首张「上一张」禁用、末张「下一张」禁用；边界方向键无操作（缩放也不复位）", () => {
    renderStrip(IMGS);
    openThumb(0);
    expect(prevBtn().disabled).toBe(true);
    expect(nextBtn().disabled).toBe(false);
    // 先放大到 1×：首张按 ← 应当什么都不发生（不是「回绕到末张」也不是「复位 fit」）
    fireEvent.click(document.querySelector(".img-lightbox img")!);
    expect(document.querySelector<HTMLElement>(".img-lightbox")!.dataset.zoom).toBe("1");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(lightboxSrc()).toBe(IMGS[0]);
    expect(document.querySelector<HTMLElement>(".img-lightbox")!.dataset.zoom).toBe("1");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(lightboxSrc()).toBe(IMGS[2]);
    expect(nextBtn().disabled).toBe(true);
    expect(prevBtn().disabled).toBe(false);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(lightboxSrc()).toBe(IMGS[2]);
    expect(counter()).toBe("3 / 3");
  });

  it("单图：不渲染翻页钮与计数（单图加 chrome 是噪声）", () => {
    renderStrip([IMG1]);
    openThumb(0);
    expect(screen.queryByRole("button", { name: "上一张" })).toBeNull();
    expect(screen.queryByRole("button", { name: "下一张" })).toBeNull();
    expect(document.querySelector(".img-lightbox-counter")).toBeNull();
    // 单图时方向键无操作（不抛、不关层）
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(lightboxSrc()).toBe(IMG1);
  });

  it("翻页跳过不可放大的说明卡：计数只数可放大图", () => {
    renderStrip(["（快照省略注记）原图在会话库", IMGS[0]!, IMGS[1]!, "（快照省略注记）"]);
    expect(document.querySelectorAll(".img-thumb")).toHaveLength(2);
    expect(document.querySelectorAll(".img-note")).toHaveLength(2);
    openThumb(0);
    expect(counter()).toBe("1 / 2");
    fireEvent.click(nextBtn());
    expect(lightboxSrc()).toBe(IMGS[1]);
    expect(counter()).toBe("2 / 2");
    expect(nextBtn().disabled).toBe(true);
  });

  it("翻页复位缩放：放大档下翻页 → 新图从 fit 起", () => {
    renderStrip(IMGS);
    openThumb(0);
    fireEvent.click(document.querySelector(".img-lightbox img")!);
    fireEvent.click(document.querySelector(".img-lightbox img")!);
    expect(document.querySelector<HTMLElement>(".img-lightbox")!.dataset.zoom).toBe("2");
    fireEvent.click(nextBtn());
    expect(lightboxSrc()).toBe(IMGS[1]);
    expect(document.querySelector<HTMLElement>(".img-lightbox")!.dataset.zoom).toBe("fit");
  });

  it("焦点契约只挂开层/关层：翻页不移焦（仍停在 dialog），关层还原到开层前元素", () => {
    renderStrip(IMGS);
    const thumb = document.querySelectorAll<HTMLButtonElement>(".img-thumb")[1]!;
    thumb.focus();
    openThumb(1);
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    expect(document.activeElement).toBe(lightbox);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(document.activeElement).toBe(lightbox);
    fireEvent.click(prevBtn());
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".img-lightbox")).toBeNull();
    expect(document.activeElement).toBe(thumb);
  });

  it("结构：翻页钮与计数是 lightbox 直子（不在滚动 viewport 层内——平移/滚动带不走）", () => {
    renderStrip(IMGS);
    openThumb(0);
    const lightbox = document.querySelector<HTMLElement>(".img-lightbox")!;
    const viewport = lightbox.querySelector<HTMLElement>(".img-lightbox-viewport")!;
    for (const el of [prevBtn(), nextBtn(), document.querySelector(".img-lightbox-counter")!]) {
      expect(el.parentElement).toBe(lightbox);
      expect(viewport.contains(el)).toBe(false);
    }
    // 可达性：翻页钮声明对应方向键（aria-keyshortcuts）
    expect(prevBtn().getAttribute("aria-keyshortcuts")).toBe("ArrowLeft");
    expect(nextBtn().getAttribute("aria-keyshortcuts")).toBe("ArrowRight");
  });

  it("样式源：翻页钮是长条胶囊（竖向长、随视口高、更宽的点击面），禁用态降不透明度", () => {
    const css = readAppCss();
    const nav = css.match(/\.img-lightbox-nav\s*\{([^}]*)\}/)![1]!;
    expect(nav).toMatch(/height:\s*min\([^)]*vh/); // 长条：高度随视口，不是小方块
    expect(nav).toMatch(/min-height:/);
    expect(nav).toMatch(/width:\s*(4\d|5\d)px/);
    expect(css).toMatch(/\.img-lightbox-nav:disabled\s*\{[^}]*opacity/);
    expect(css).toMatch(/\.img-lightbox-counter\s*\{[^}]*tabular-nums/);
  });

  it("样式源：关闭钮是大号圆形", () => {
    const css = readAppCss();
    const close = css.match(/\.img-lightbox-close\s*\{([^}]*)\}/)![1]!;
    expect(close).toMatch(/border-radius:\s*50%/);
    expect(close).toMatch(/width:\s*(4\d|5\d)px/);
    expect(close).toMatch(/height:\s*(4\d|5\d)px/);
  });

  it("样式源：三个常驻控件共用半透明玻璃底（与遮罩反向的 edge 通道）+ 外圈 void 描边——暗底上看得见一块底，压在亮/暗图上保得住形状", () => {
    const css = readAppCss();
    const shared = css.match(/\.img-lightbox-close,\s*\.img-lightbox-nav,\s*\.img-lightbox-counter\s*\{([^}]*)\}/);
    expect(shared).not.toBeNull();
    const decl = shared![1]!;
    // 半透明：不再是不透明度 .8+ 的深底（暗色遮罩上深底本身不可见——用户反馈「按钮不明显」）
    expect(decl).toMatch(/background:\s*rgb\(var\(--edge-rgb\)\s*\/\s*0\.\d+\)/);
    expect(decl).toMatch(/box-shadow:\s*0 0 0 1px rgb\(var\(--void-rgb\)/);
    // 字形光晕：底色与底图同极性消失时，图标靠反向光晕保住可读
    expect(css).toMatch(/\.img-lightbox-nav svg,\s*\.img-lightbox-close svg\s*\{[^}]*drop-shadow/);
  });

  it("翻页钮与关闭钮都是图标件（项目图标族 lucide，非文字字形）", () => {
    renderStrip(IMGS);
    openThumb(0);
    expect(prevBtn().querySelector("svg")).not.toBeNull();
    expect(nextBtn().querySelector("svg")).not.toBeNull();
    const closeBtn = screen.getByRole("button", { name: "关闭" });
    expect(closeBtn.querySelector("svg")).not.toBeNull();
    expect(closeBtn.textContent).toBe("");
  });
});
