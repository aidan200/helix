// @vitest-environment jsdom
/**
 * 附件图片压缩（chat 上行图片治理）单元测试：
 * 依赖注入 env（jsdom 无 canvas 实现）——纯逻辑分支覆盖：
 * - GIF 直通（动图语义，对齐 daemon downscaleForContext）
 * - 小图直通（<200KB 且长边 ≤1536）
 * - 触发压缩：字节超限 / 长边超限（jpeg 源 → image/jpeg、png/webp 源 → image/webp 保透明）
 * - 压缩后仍 >2MB → oversize（拒绝入草稿）
 * - WKWebView（macOS Tauri）webp 编码缺失：png 前缀回退产物 → jpeg 二次降级
 * - 解码失败：白名单内且 <2MB → passthrough（daemon 校验兜底）；白名单外（HEIC 等）→ undecodable
 */
import { describe, expect, it, vi } from "vitest";
import {
  ATTACH_MAX_BYTES,
  compressAttachment,
  encodedAsRequested,
  type CompressEnv,
  type DecodedAttachment,
} from "./compressAttachment";

/** data URL 构造（base64 尾段字节数 = len*3/4 - padding）。 */
const url = (mime: string, b64: string): string => `data:${mime};base64,${b64}`;

/** fake env 工厂：decode 固定尺寸，reencode 固定产物 / 按请求 mime 分发（模拟 WKWebView 回退）。 */
function fakeEnv(opts: {
  width?: number;
  height?: number;
  reencoded?: string;
  decodeNull?: boolean;
  reencodeNull?: boolean;
  reencodeByMime?: Partial<Record<"image/webp" | "image/jpeg", string>>;
} = {}): CompressEnv & { reencodeSpy: ReturnType<typeof vi.fn>; decodeSpy: ReturnType<typeof vi.fn> } {
  const decoded: DecodedAttachment | null =
    opts.decodeNull === true
      ? null
      : { width: opts.width ?? 800, height: opts.height ?? 600, dataUrl: "SRC" };
  const reencode = vi.fn(
    async (_image: DecodedAttachment, mime: "image/webp" | "image/jpeg"): Promise<string | null> => {
      if (opts.reencodeNull === true) return null;
      if (opts.reencodeByMime) return opts.reencodeByMime[mime] ?? null;
      return opts.reencoded ?? url("image/jpeg", "QUJD"); // 默认 3 字节产物
    },
  );
  const decode = vi.fn(async (): Promise<DecodedAttachment | null> => decoded);
  return { decode, reencode, reencodeSpy: reencode, decodeSpy: decode };
}

// base64 串长度 → 解码字节数（3/4 折算）：200KB 直通阈值 ≈ 266,666 字符
const B64_250KB = "A".repeat(Math.ceil((250 * 1024 * 4) / 3)); // ≈256KB 解码字节
const B64_1MB = "A".repeat(Math.ceil((1024 * 1024 * 4) / 3));
const B64_SMALL = "QUJD"; // 3 字节

describe("compressAttachment（附件压缩）", () => {
  it("GIF 直通（动图语义不重编码，env 零调用）", async () => {
    const env = fakeEnv();
    const out = await compressAttachment(url("image/gif", B64_SMALL), env);
    expect(out).toEqual({ status: "passthrough", dataUrl: url("image/gif", B64_SMALL) });
    expect(env.decodeSpy).not.toHaveBeenCalled();
  });

  it("小图直通（<200KB 且长边 ≤1536）", async () => {
    const env = fakeEnv({ width: 800, height: 600 });
    const src = url("image/png", B64_SMALL);
    const out = await compressAttachment(src, env);
    expect(out).toEqual({ status: "passthrough", dataUrl: src });
    expect(env.reencodeSpy).not.toHaveBeenCalled();
  });

  it("超 2MB 的 jpeg → 触发压缩（image/jpeg）→ compressed", async () => {
    const env = fakeEnv({ width: 1200, height: 900, reencoded: url("image/jpeg", B64_SMALL) });
    const out = await compressAttachment(url("image/jpeg", B64_1MB.repeat(3)), env);
    expect(out).toEqual({ status: "compressed", dataUrl: url("image/jpeg", B64_SMALL) });
    expect(env.reencodeSpy).toHaveBeenCalledWith(expect.anything(), "image/jpeg");
  });

  it("png（透明语义）→ 重编码为 image/webp（保透明）", async () => {
    const env = fakeEnv({ width: 2000, height: 100, reencoded: url("image/webp", B64_SMALL) });
    const out = await compressAttachment(url("image/png", B64_SMALL), env);
    expect(out.status).toBe("compressed");
    expect(env.reencodeSpy).toHaveBeenCalledWith(expect.anything(), "image/webp");
  });

  it("长边 >1536 但字节小 → 仍触发压缩（tile 成本治理）", async () => {
    const env = fakeEnv({ width: 4000, height: 3000, reencoded: url("image/jpeg", B64_SMALL) });
    const out = await compressAttachment(url("image/jpeg", B64_SMALL), env);
    expect(out.status).toBe("compressed");
  });

  it("压缩产物仍 >2MB → oversize（拒绝入草稿）", async () => {
    const env = fakeEnv({ width: 1200, height: 900, reencoded: url("image/jpeg", B64_1MB.repeat(3)) });
    const out = await compressAttachment(url("image/jpeg", B64_1MB.repeat(3)), env);
    expect(out.status).toBe("oversize");
    expect(ATTACH_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it("解码失败 + 白名单内 + <2MB → passthrough（daemon 校验兜底）", async () => {
    const env = fakeEnv({ decodeNull: true });
    const src = url("image/bmp", B64_SMALL);
    const out = await compressAttachment(src, env);
    expect(out).toEqual({ status: "passthrough", dataUrl: src });
  });

  it("解码失败 + 白名单外（HEIC）→ undecodable（拒绝）", async () => {
    const env = fakeEnv({ decodeNull: true });
    const out = await compressAttachment(url("image/heic", B64_SMALL), env);
    expect(out).toEqual({ status: "undecodable" });
  });

  it("编码失败（canvas 异常）+ 原 <2MB → passthrough 兜底", async () => {
    const env = fakeEnv({ width: 4000, height: 4000, reencodeNull: true });
    const src = url("image/png", B64_SMALL);
    const out = await compressAttachment(src, env);
    expect(out).toEqual({ status: "passthrough", dataUrl: src });
  });

  it("编码失败 + 原 ≥2MB → oversize（无法拯救）", async () => {
    const env = fakeEnv({ width: 4000, height: 4000, reencodeNull: true });
    const out = await compressAttachment(url("image/png", B64_1MB.repeat(3)), env);
    expect(out.status).toBe("oversize");
  });

  // ── WKWebView webp 编码缺失降级批（实测：2613KB 游戏截图 png 回退产物 2254KB❌ jpeg 212KB✅）──

  it("webp 请求被静默回退成 png 前缀 → 二次降级 image/jpeg → compressed", async () => {
    const env = fakeEnv({
      width: 1672,
      height: 941,
      reencodeByMime: {
        "image/webp": url("image/png", B64_1MB.repeat(3)), // WKWebView 回退：png 前缀 + 仍超限
        "image/jpeg": url("image/jpeg", B64_SMALL),
      },
    });
    const out = await compressAttachment(url("image/png", B64_1MB.repeat(3)), env);
    expect(out).toEqual({ status: "compressed", dataUrl: url("image/jpeg", B64_SMALL) });
    expect(env.reencodeSpy).toHaveBeenCalledTimes(2);
    expect(env.reencodeSpy).toHaveBeenNthCalledWith(1, expect.anything(), "image/webp");
    expect(env.reencodeSpy).toHaveBeenNthCalledWith(2, expect.anything(), "image/jpeg");
  });

  it("降级 jpeg 产物仍 >2MB → oversize（拒绝入草稿）", async () => {
    const env = fakeEnv({
      width: 1672,
      height: 941,
      reencodeByMime: {
        "image/webp": url("image/png", B64_1MB.repeat(3)),
        "image/jpeg": url("image/jpeg", B64_1MB.repeat(3)),
      },
    });
    const out = await compressAttachment(url("image/png", B64_1MB.repeat(3)), env);
    expect(out.status).toBe("oversize");
  });

  it("webp 产物前缀正常（Chromium）→ 不触发降级，单次编码", async () => {
    const env = fakeEnv({
      width: 2000,
      height: 1000,
      reencodeByMime: { "image/webp": url("image/webp", B64_SMALL) },
    });
    const out = await compressAttachment(url("image/png", B64_1MB.repeat(3)), env);
    expect(out).toEqual({ status: "compressed", dataUrl: url("image/webp", B64_SMALL) });
    expect(env.reencodeSpy).toHaveBeenCalledTimes(1);
  });

  it("encodedAsRequested：前缀严格判定（webp 请求回退 png 前缀 → false）", () => {
    expect(encodedAsRequested("data:image/webp;base64,QUJD", "image/webp")).toBe(true);
    expect(encodedAsRequested("data:image/png;base64,QUJD", "image/webp")).toBe(false);
    expect(encodedAsRequested("data:image/jpeg;base64,QUJD", "image/jpeg")).toBe(true);
  });
});
