// @vitest-environment jsdom
/**
 * MessageBubble steer 徽标测试。
 *
 * 时间轴语义分层后（系统注入细条化）：source=closure/progress 条目不再进入
 * 气泡渲染面（MessageFlow EntryView 分发为 SystemInjectBar 细条），气泡徽标
 * 只剩用户 steer 两态（queued/drained）。本文件钉用户 steer 回归与
 * 「无 steerState 无徽标」边界。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import { ToastProvider } from "@/shared/ui/Toast";
import type { MessageEntryDto } from "@helix/protocol";
import MessageBubble from "./MessageBubble";

afterEach(cleanup);

// jsdom navigator.language 默认 en-US：钉 zh-CN（产品断言语言）
localStorage.setItem("helix-lang", "zh-CN");

function entry(over: Partial<MessageEntryDto> = {}): MessageEntryDto {
  return {
    kind: "message",
    id: "m1",
    role: "user",
    content: "注入内容",
    ts: 1_700_000_000_000,
    ...over,
  };
}

function ui(node: React.ReactElement) {
  return render(<ToastProvider><I18nProvider>{node}</I18nProvider></ToastProvider>);
}

describe("MessageBubble 用户 steer 徽标（两态）", () => {
  it("回归钉：source=user + steerState=queued → STEER 徽标（无 CLOSURE/PROGRESS）", () => {
    const { container } = ui(
      <MessageBubble entry={entry({ source: "user", steerState: "queued" })} />,
    );
    const badge = container.querySelector(".steer-badge");
    expect(badge).not.toBeNull();
    expect(badge!.className).not.toContain("closure");
    expect(badge!.className).not.toContain("progress");
    expect(badge!.textContent).toContain("STEER");
    expect(badge!.textContent).toContain("已入队");
  });

  it("回归钉：缺省 source（老数据）+ steerState=queued/drained → 与现状一致", () => {
    const { container } = ui(<MessageBubble entry={entry({ steerState: "queued" })} />);
    const badge = container.querySelector(".steer-badge");
    expect(badge!.textContent).toContain("STEER");
    expect(badge!.textContent).not.toContain("CLOSURE");
    cleanup();
    const drained = ui(<MessageBubble entry={entry({ steerState: "drained" })} />);
    const dbadge = drained.container.querySelector(".steer-badge");
    expect(dbadge!.textContent).toContain("已注入");
    expect(dbadge!.textContent).not.toContain("CLOSURE");
  });

  it("普通用户消息（无 source 无 steerState）→ 无徽标（现状不变）", () => {
    const { container } = ui(<MessageBubble entry={entry()} />);
    expect(container.querySelector(".steer-badge")).toBeNull();
  });
});

// ═══ 气泡徽标横排（对齐一致性批）：steer 两态徽标与管家来源徽标同现时
// 共享同一横排行容器 .bubble-badges（flex-direction:row），不随 .col
// 竖向堆叠；任一在场才渲染容器，都不在则零渲染。═══
describe("MessageBubble 气泡徽标横排（.bubble-badges）", () => {
  it("双徽标同现（管家投递 steer）→ 同一横排容器内两个 .steer-badge", () => {
    const { container } = ui(
      <MessageBubble entry={entry({ source: "steward", steerState: "drained" })} />,
    );
    const row = container.querySelector(".bubble-badges");
    expect(row).not.toBeNull();
    const badges = row!.querySelectorAll(":scope > .steer-badge");
    expect(badges.length).toBe(2); // STEER 已注入 + 管家来源，横排不堆叠
    expect(badges[0]!.className).toContain("drained");
    expect(badges[1]!.className).toContain("steward-src");
  });

  it("单徽标（仅 steerState）→ 容器在场只含一枚；无徽标 → 零容器", () => {
    const one = ui(<MessageBubble entry={entry({ steerState: "queued" })} />);
    const row1 = one.container.querySelector(".bubble-badges");
    expect(row1).not.toBeNull();
    expect(row1!.querySelectorAll(":scope > .steer-badge").length).toBe(1);
    cleanup();
    const none = ui(<MessageBubble entry={entry()} />);
    expect(none.container.querySelector(".bubble-badges")).toBeNull();
  });
});

describe("MessageBubble 轮末 token 用量（assistant meta 行 · who·ts 同行右侧）", () => {
  const turnUsage = {
    input: 1234,
    output: 340,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 1574,
    cost: 0.0042,
  };

  it("assistant + turnUsage → meta 行显示 ↑ in ↓ out · $cost（fmtTokens 档位 + 小成本四位）", () => {
    const { container } = ui(
      <MessageBubble entry={entry({ role: "assistant", turnId: "t1" })} turnUsage={turnUsage} />,
    );
    const el = container.querySelector(".meta .turn-usage");
    expect(el).not.toBeNull();
    expect(el!.textContent).toBe("↑ 1k ↓ 340 · $0.0042");
  });

  it("成本 ≥0.01 → 两位小数", () => {
    const { container } = ui(
      <MessageBubble
        entry={entry({ role: "assistant", turnId: "t1" })}
        turnUsage={{ ...turnUsage, cost: 0.25 }}
      />,
    );
    expect(container.querySelector(".meta .turn-usage")!.textContent).toContain("$0.25");
  });

  it("未到账/无 turnUsage → 不显示（骨架免闪烁）；user 气泡永不显示", () => {
    const noUsage = ui(<MessageBubble entry={entry({ role: "assistant", turnId: "t1" })} />);
    expect(noUsage.container.querySelector(".turn-usage")).toBeNull();
    cleanup();
    const userBubble = ui(<MessageBubble entry={entry({ role: "user" })} turnUsage={turnUsage} />);
    expect(userBubble.container.querySelector(".turn-usage")).toBeNull();
  });
});

// ═══ 轮末复制按钮（turn-usage 后 meta 行内）：复制本回合最终回复原文 ═══
// 场景：带费用统计（turnUsage 到账）的 assistant 气泡 = 回合最终回复卡片——
// meta 行 who·ts·usage 后跟 Copy 图标按钮（双方框叠加，lucide 1.75 stroke 族），
// 点击写 entry.content（markdown 原文）入剪贴板，图标就地切 ✓ 1.5s 复位。
describe("MessageBubble 轮末复制按钮（费用统计后）", () => {
  const turnUsage = {
    input: 1234,
    output: 340,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 1574,
    cost: 0.0042,
  };

  function stubClipboard(writeText: (t: string) => Promise<void>) {
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  }

  it("assistant + turnUsage → turn-usage 后渲染复制按钮（title=复制本回合回复）；无 turnUsage/user 气泡零渲染", () => {
    stubClipboard(() => Promise.resolve());
    const { container } = ui(
      <MessageBubble
        entry={entry({ role: "assistant", turnId: "t1", content: "最终回复" })}
        turnUsage={turnUsage}
      />,
    );
    const btn = container.querySelector<HTMLButtonElement>(".meta .turn-copy");
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute("title")).toContain("复制");
    // 位置钉：复制按钮紧跟 turn-usage 之后（meta 行内最后一个节点）
    const meta = container.querySelector(".meta")!;
    const last = meta.lastElementChild!;
    expect(last.className).toContain("turn-copy");
    cleanup();
    const noUsage = ui(<MessageBubble entry={entry({ role: "assistant", turnId: "t1" })} />);
    expect(noUsage.container.querySelector(".turn-copy")).toBeNull();
    cleanup();
    const userBubble = ui(
      <MessageBubble entry={entry({ role: "user" })} turnUsage={turnUsage} />,
    );
    expect(userBubble.container.querySelector(".turn-copy")).toBeNull();
  });

  it("点击 → clipboard 收到 entry.content 原文；图标切已复制态 1.5s 复位", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);
    try {
      const { container } = ui(
        <MessageBubble
          entry={entry({ role: "assistant", turnId: "t1", content: "## 结\n\n- 完成" })}
          turnUsage={turnUsage}
        />,
      );
      const btn = container.querySelector<HTMLButtonElement>(".meta .turn-copy")!;
      btn.click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("## 结\n\n- 完成"));
      await vi.waitFor(() =>
        expect(btn.getAttribute("title")).toContain("已复制"),
      );
      expect(btn.className).toContain("copied");
      act(() => {
        vi.advanceTimersByTime(1600);
      });
      expect(btn.getAttribute("title")).toContain("复制");
      expect(btn.className).not.toContain("copied");
    } finally {
      vi.useRealTimers();
    }
  });

  it("写入失败 → 不切已复制态（不抛错，降级路径交 toast）", async () => {
    stubClipboard(() => Promise.reject(new Error("denied")));
    const { container } = ui(
      <MessageBubble
        entry={entry({ role: "assistant", turnId: "t1", content: "x" })}
        turnUsage={turnUsage}
      />,
    );
    const btn = container.querySelector<HTMLButtonElement>(".meta .turn-copy")!;
    btn.click();
    await vi.waitFor(() => expect(btn.className).not.toContain("copied"));
  });
});

// ═══ 流式气泡高度单调锁（F-jitter：流式 markdown 语法闭合抖动修复）═══
// 场景：流式 markdown 逐 token 流入，语法结构切换（**粗体**/`code`/围栏
// 闭合瞬间字符宽度消失→折行减少）导致渲染高度非单调回落；贴底逻辑把
// 收缩传导为内容下弹+下个 delta 又上移 = 流式输出上下抖动（实测 -18px
// V 型轨迹；与用户输入无关——不打字对照同位置回落）。修复 = streaming
// 态气泡 min-height 锁定历史最大高度，流式中只增不减。
describe("MessageBubble 流式气泡高度单调锁", () => {
  it("核心：流式中内容变矮（语法闭合回落）→ bubble min-height 锁历史最大值不回落", async () => {
    const { rerender, container } = ui(
      <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="行一" />,
    );
    // 阶段①：高度 100（布局 mock）
    let mockH = 100;
    const hSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => mockH);
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="行一**加粗" />
      </I18nProvider></ToastProvider>,
    );
    const bubble = container.querySelector(".bubble") as HTMLElement;
    expect(bubble.style.minHeight).toBe("100px");
    // 阶段②：语法闭合 → 折行减少 → 高度回落 80：锁不回退
    mockH = 80;
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="行一**加粗**" />
      </I18nProvider></ToastProvider>,
    );
    expect(bubble.style.minHeight).toBe("100px");
    // 阶段③：内容继续增长 120：锁跟随增长
    mockH = 120;
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble
          entry={entry({ role: "assistant" })}
          streaming
          streamingText="行一**加粗**更多内容继续流入"
        />
      </I18nProvider></ToastProvider>,
    );
    expect(bubble.style.minHeight).toBe("120px");
    hSpy.mockRestore();
  });

  it("边界：非流式气泡不设 min-height（转正后按真实高度渲染）", () => {
    const { container } = ui(<MessageBubble entry={entry({ role: "assistant" })} />);
    const bubble = container.querySelector(".bubble") as HTMLElement;
    expect(bubble.style.minHeight).toBe("");
  });

  it("同实例转正（streaming true→false）→ effect 显式清锁（min-height 归空，不留尾部空白）", () => {
    const { rerender, container } = ui(
      <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="行一" />,
    );
    const hSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => 140);
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="行一很长" />
      </I18nProvider></ToastProvider>,
    );
    const bubble = container.querySelector(".bubble") as HTMLElement;
    expect(bubble.style.minHeight).toBe("140px");
    // 转正：同一 bubble 实例（无卸载重建）——流中所锁高度必须显式解除
    hSpy.mockRestore();
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming={false} />
      </I18nProvider></ToastProvider>,
    );
    expect(bubble.style.minHeight).toBe("");
  });

  it("转正后再流式（复锁）× 峰值基线复位：新轮从零起算，不继承上轮峰值", () => {
    const { rerender, container } = ui(
      <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="甲" />,
    );
    const bubble = container.querySelector(".bubble") as HTMLElement;
    const hSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => 200);
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="甲长" />
      </I18nProvider></ToastProvider>,
    );
    expect(bubble.style.minHeight).toBe("200px");
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming={false} />
      </I18nProvider></ToastProvider>,
    );
    // 新一轮流式：真实高度只有 90，锁基线已复位 → 锁 90（不残留 200）
    hSpy.mockImplementation(() => 90);
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ role: "assistant" })} streaming streamingText="乙" />
      </I18nProvider></ToastProvider>,
    );
    expect(bubble.style.minHeight).toBe("90px");
    hSpy.mockRestore();
  });
});

// ── turn-echo 批：发送等待图标（本地 echo 气泡正文尾随，回执对账后消失）──

describe("MessageBubble 发送等待图标（turn-echo）", () => {
  it("本地 echo（id 前缀 local:，带 clientId）→ 气泡内渲染发送图标；气泡结构/类名与权威条目一致", () => {
    const { container } = ui(
      <MessageBubble entry={entry({ id: "local:1", clientId: "local:1", content: "帮我看下这个报错" })} />,
    );
    const icon = container.querySelector('[data-testid="sending-icon"]');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute("aria-label")).toBe("发送中");
    // 图标在气泡内（与正文同行），不另起徽标行
    expect(icon!.closest(".bubble")).not.toBeNull();
    expect(container.querySelector(".bubble-badges")).toBeNull();
    // 气泡本体类名与权威 user 气泡完全一致（形态不变，仅多一个标记）
    const msg = container.querySelector(".msg")!;
    expect(msg.className).toBe("msg user");
    expect(container.querySelector(".bubble")!.textContent).toContain("帮我看下这个报错");
  });

  it("权威条目（id=e<N>，即使带 clientId）→ 无发送图标（判别用 id 前缀非 clientId 存在性）", () => {
    const { container } = ui(
      <MessageBubble entry={entry({ id: "e1", clientId: "local:1", content: "帮我看下这个报错" })} />,
    );
    expect(container.querySelector('[data-testid="sending-icon"]')).toBeNull();
  });

  it("assistant 条目 id 偶然 local: 前缀也不渲染（仅 user 判别）", () => {
    const { container } = ui(
      <MessageBubble entry={entry({ id: "local:x", role: "assistant" })} />,
    );
    expect(container.querySelector('[data-testid="sending-icon"]')).toBeNull();
  });

  it("echo→权威同位置换 id：等待图标消失（对账后视觉收口）", () => {
    const { container, rerender } = ui(
      <MessageBubble entry={entry({ id: "local:1", clientId: "local:1" })} />,
    );
    expect(container.querySelector('[data-testid="sending-icon"]')).not.toBeNull();
    rerender(
      <ToastProvider><I18nProvider>
        <MessageBubble entry={entry({ id: "e1", clientId: "local:1", ts: 1_700_000_000_500 })} />
      </I18nProvider></ToastProvider>,
    );
    expect(container.querySelector('[data-testid="sending-icon"]')).toBeNull();
  });
});
