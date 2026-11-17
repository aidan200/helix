import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { decayHistoryImages } from "../../src/adapters/driven/pi-engine/runtime/hooks/ImageHistoryDecayHook";

/**
 * 历史图轮次衰减（图片上下文生命周期治理批）：transformContext 纯函数——
 * 超过 N 个 user-turn 的 toolResult image 块替换成文本注记，控制长会话视觉 token。
 */

const user = (text: string): AgentMessage =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as unknown as AgentMessage;

const toolImage = (name: string): AgentMessage =>
  ({
    role: "toolResult",
    toolCallId: `call-${name}`,
    toolName: name,
    content: [
      { type: "text", text: `生成图 ${name}` },
      { type: "image", mimeType: "image/png", data: `BASE64-${name}` },
    ],
    isError: false,
    timestamp: 2,
  }) as unknown as AgentMessage;

const imageCount = (messages: readonly AgentMessage[]): number =>
  messages.reduce((n, m) => {
    const content = (m as { content?: unknown }).content;
    return n + (Array.isArray(content) ? content.filter((b: { type?: string }) => b?.type === "image").length : 0);
  }, 0);

const textOf = (m: AgentMessage): string => {
  const content = (m as { content?: unknown }).content;
  return Array.isArray(content) ? content.filter((b: { type?: string }) => b?.type === "text").map((b: { text?: string }) => b.text ?? "").join("") : "";
};

describe("decayHistoryImages（轮次按 user 消息计）", () => {
  const script = (): AgentMessage[] => [
    toolImage("img-1"), user("第 1 轮"), user("第 2 轮"), toolImage("img-2"), user("第 3 轮"),
  ];

  test("① N=2：第 1 轮之前的图衰减，第 2/3 轮的图保留", () => {
    const out = decayHistoryImages(script(), 2);
    expect(imageCount(out)).toBe(1);
    expect(textOf(out[0]!)).toContain("图片已移出上下文");
    expect(textOf(out[0]!)).toContain("生成图 img-1"); // 原文本不丢
    expect(textOf(out[3]!)).toContain("生成图 img-2"); // 未动
  });

  test("② 0 = 禁用：原数组同引用返回（零改写）", () => {
    const input = script();
    expect(decayHistoryImages(input, 0)).toBe(input);
  });

  test("③ 幂等：二次变换结果不变（注记不重复叠加）", () => {
    const once = decayHistoryImages(script(), 2);
    const twice = decayHistoryImages(once, 2);
    expect(twice).toEqual(once);
  });

  test("④ 只动 toolResult 的 image 块：user 消息里的附件图永不衰减", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: [
        { type: "text", text: "我上传的图" },
        { type: "image", mimeType: "image/png", data: "UPLOAD" },
      ], timestamp: 1 } as unknown as AgentMessage,
      user("第 1 轮"), user("第 2 轮"), user("第 3 轮"),
    ];
    const out = decayHistoryImages(messages, 2);
    expect(imageCount(out)).toBe(1);
    expect(textOf(out[0]!)).toBe("我上传的图");
  });

  test("⑤ 无图消息的轮次不变；无 user 消息时全保留", () => {
    const noUser = [toolImage("a"), toolImage("b")];
    expect(decayHistoryImages(noUser, 2)).toBe(noUser);
  });

  test("⑥ 恰好 N 轮边界：第 N 轮及之后的图保留，之前的衰减", () => {
    // 边界 = 倒数第 2 个 user（u2，索引 2）：u2 及之后保留，之前的图衰减
    const boundary: AgentMessage[] = [
      toolImage("old"), user("第 1 轮"), user("第 2 轮"), toolImage("edge"), user("第 3 轮"),
    ];
    const out = decayHistoryImages(boundary, 2);
    expect(imageCount(out)).toBe(1);
    expect(textOf(out[0]!)).toContain("图片已移出上下文");
    expect(textOf(out[3]!)).toContain("生成图 edge");
  });

  test("⑦ 多图 toolResult：一次注记带张数，全部 image 块移除", () => {
    const multi = {
      role: "toolResult", toolCallId: "call-multi", toolName: "generate_image",
      content: [
        { type: "text", text: "两张图" },
        { type: "image", mimeType: "image/png", data: "A" },
        { type: "image", mimeType: "image/png", data: "B" },
      ],
      isError: false, timestamp: 2,
    } as unknown as AgentMessage;
    const out = decayHistoryImages([multi, user("r1"), user("r2"), user("r3")], 2);
    expect(imageCount(out)).toBe(0);
    expect(textOf(out[0]!)).toContain("2 张");
    expect(textOf(out[0]!)).toContain("两张图");
  });

  test("⑧ 不抛错：畸形消息（content 非数组）原样保留", () => {
    const malformed = { role: "toolResult", content: "plain text", timestamp: 1 } as unknown as AgentMessage;
    expect(() => decayHistoryImages([malformed, user("r1"), user("r2"), user("r3")], 2)).not.toThrow();
  });
});
