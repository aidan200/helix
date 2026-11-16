// @vitest-environment jsdom
/**
 * MarkdownMessage 换行渲染契约（多行输入回车可见 bug）：
 * CommonMark 语义下段内单换行（soft break）合并为空格——聊天场景
 * user/assistant 气泡的单换行必须可见（remark-breaks：soft break → <br>）。
 * 段落分隔（双换行）仍是分段语义不受影响；fenced 代码块换行原样保留。
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import MarkdownMessage from "./MarkdownMessage";
import { I18nProvider } from "@/shared/i18n";

afterEach(cleanup);

/** 渲染包裹（图片降级卡消费 useI18n——零 provider 会抛错） */
function renderMd(text: string) {
  return render(
    <I18nProvider>
      <MarkdownMessage text={text} />
    </I18nProvider>,
  );
}

describe("MarkdownMessage 换行渲染", () => {
  it("段内单换行渲染为 <br>（多行输入回车可见；remark-breaks）", () => {
    const { container } = render(<MarkdownMessage text={"第一行\n第二行"} />);
    const brs = container.querySelectorAll(".md-body p br");
    expect(brs.length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain("第一行");
    expect(container.textContent).toContain("第二行");
  });

  it("三行两换行 → 两个 <br>（每处单换行都可见）", () => {
    const { container } = render(<MarkdownMessage text={"a\nb\nc"} />);
    expect(container.querySelectorAll(".md-body p br").length).toBe(2);
  });

  it("段落分隔（双换行）仍是分段，不落 <br>", () => {
    const { container } = render(<MarkdownMessage text={"段落一\n\n段落二"} />);
    expect(container.querySelectorAll(".md-body p").length).toBe(2);
    expect(container.querySelectorAll(".md-body br").length).toBe(0);
  });

  it("回归钉：行内 code chip 与 fenced 代码块（含块内换行）渲染不变", () => {
    const { container } = render(<MarkdownMessage text={"a `x` b\n\n```ts\ncode\nline2\n```"} />);
    expect(container.querySelector("code.inline")).not.toBeNull();
    const pre = container.querySelector(".md-code pre");
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toContain("code\nline2");
  });

  it("GFM 表格渲染为 table/thead/th/td（remark-gfm 表格能力回归钉）", () => {
    const { container } = render(
      <MarkdownMessage text={"| 列A | 列B |\n| --- | --- |\n| 1 | 2 |"} />,
    );
    const table = container.querySelector(".md-body table");
    expect(table).not.toBeNull();
    expect(container.querySelectorAll(".md-body thead th").length).toBe(2);
    expect(container.querySelectorAll(".md-body tbody td").length).toBe(2);
    expect(table!.textContent).toContain("列A");
  });
});

describe("MarkdownMessage 图片渲染（图片显示工具批）", () => {
  it("本地绝对路径图片 → 降级卡（不产生 404 破图 img）", () => {
    const { container } = renderMd("![阶段图](/Users/siyong/docs/temp/stage-01.png)");
    const img = container.querySelector(".md-body img");
    expect(img).toBeNull(); // 不渲染 <img>（本地路径在 Web 渲染面必然 404）
    const fb = container.querySelector(".md-body .md-img-fallback");
    expect(fb).not.toBeNull();
    expect(fb!.textContent).toContain("阶段图");
    expect(fb!.textContent).toContain("/Users/siyong/docs/temp/stage-01.png");
    expect(fb!.textContent).toContain("display_image");
  });

  it("file:// 协议图片 → 同降级卡", () => {
    const { container } = renderMd("![x](file:///tmp/a.png)");
    expect(container.querySelector(".md-body img")).toBeNull();
    expect(container.querySelector(".md-body .md-img-fallback")).not.toBeNull();
  });

  it("http(s) 图片 → <img> 直通（正常网络图不受影响）", () => {
    const { container } = renderMd("![remote](https://example.com/a.png)");
    const img = container.querySelector(".md-body img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("https://example.com/a.png");
    expect(container.querySelector(".md-body .md-img-fallback")).toBeNull();
  });
});
