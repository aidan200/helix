import { beforeAll, describe, expect, test } from "bun:test";
import { createDisplayImageTool } from "../../src/adapters/driven/tools/imagegen/DisplayImageTool";
import type { ExecutionToolContext } from "../../src/adapters/driven/tools/vendor/pi-harness";

/**
 * display_image 工具（图片显示工具批，2026-11-16）：向用户展示本地图片。
 *
 * 事故现场（用户会话 4c4d3ebf）：assistant 输出 markdown 图片语法
 * `![alt](/本地绝对路径)`——聊天窗是 Web 渲染面，<img> 加载不了本地文件
 * 系统（404 破图）+ `file://` 链接点不开；用户「再写个图片显示工具」提议
 * 采纳：语义明确的展示通道（读文件 → downscaleForContext → image 内容块
 * → 聊天窗工具卡缩略图，read 图片分支同链路）。
 */

// 最小 PNG（1x1）魔数
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  0, 0, 0, 0,
]);

function fakeEnv(files: Record<string, Uint8Array> = {}) {
  return {
    absolutePath: async (p: string) => ({ ok: true as const, value: `/ws/${p}` }),
    readBinaryFile: async (abs: string) => {
      const name = abs.replace("/ws/", "");
      const hit = files[name];
      if (hit === undefined) return { ok: false as const, error: { code: "not_found" as const } };
      return { ok: true as const, value: hit };
    },
  };
}

const CTX = { env: fakeEnv() } as unknown as ExecutionToolContext;

async function runTool(params: Record<string, unknown>, env?: ReturnType<typeof fakeEnv>) {
  const tool = createDisplayImageTool();
  const ctx = env === undefined ? CTX : ({ env } as unknown as ExecutionToolContext);
  return await tool.execute("tc-1", params as never, () => {}, ctx as never, {} as never, {} as never);
}

function imgBlocksOf(result: Awaited<ReturnType<typeof runTool>>) {
  return (result?.content ?? []).filter((b: { type?: string }) => b.type === "image") as {
    type: "image";
    data: string;
    mimeType: string;
  }[];
}

describe("display_image 工具（图片显示工具批）", () => {
  test("单图：返回 image 内容块（base64 + mime）+ text 注记", async () => {
    const env = fakeEnv({ "shot.png": PNG_BYTES });
    const result = await runTool({ paths: ["shot.png"] }, env);
    const imgs = imgBlocksOf(result);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.mimeType).toBe("image/png");
    expect(imgs[0]!.data.length).toBeGreaterThan(0);
    const text = (result?.content ?? []).find((b: { type?: string }) => b.type === "text") as { text: string };
    expect(text.text).toContain("已向用户展示");
    expect(text.text).toContain("shot.png");
  });

  test("多图：一次展示多张（image 块按序）", async () => {
    const env = fakeEnv({ "a.png": PNG_BYTES, "b.png": PNG_BYTES });
    const result = await runTool({ paths: ["a.png", "b.png"] }, env);
    expect(imgBlocksOf(result)).toHaveLength(2);
  });

  test("非图片文件：明确报错不静默（教模型改用 read 看文本）", async () => {
    const env = fakeEnv({ "note.txt": new TextEncoder().encode("hello") });
    await expect(runTool({ paths: ["note.txt"] }, env)).rejects.toThrow(/不是图片/);
  });

  test("文件不存在：报错带路径", async () => {
    await expect(runTool({ paths: ["missing.png"] }, fakeEnv())).rejects.toThrow(/missing.png/);
  });

  test("空 paths / 缺参：参数校验拒绝", async () => {
    await expect(runTool({ paths: [] }, fakeEnv())).rejects.toThrow(/至少一张/);
    await expect(runTool({}, fakeEnv())).rejects.toThrow();
  });
});
