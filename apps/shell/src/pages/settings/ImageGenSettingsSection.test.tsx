// @vitest-environment jsdom
/**
 * 生图渠道设置分区测试（多渠道生图批 v1）：
 * - 挂载 → requestImageGenConfig 发出（未请求态门控）；
 * - 现态回显（config.get_imagegen.result 帧驱动 state → select/inputs 值）；
 * - 保存只发改动项（部分更新语义——空串 = 回落自动/内置默认）；
 * - 恢复默认 → 全空串 patch；send false → toast err。
 *
 * vi.mock SessionContext 先例（VoiceSettingsSection.test.tsx 同款）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, fireEvent, act } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import { ToastProvider } from "@/shared/ui/Toast";
import type { ImageGenConfigState } from "@/entities/session/model/state";

const requestImageGenConfig = vi.fn(); // 凭证派生批 v2：verify 命令面 + 回执态消费
const setImageGenConfig = vi.fn((_patch: { defaultChannel?: string; openaiModel?: string; googleModel?: string }) => true);
const verifyImageGen = vi.fn((_channel: string) => true);
let mockImageGen: ImageGenConfigState | null = null;
let mockVerify: Record<string, { ok: boolean; reason?: string; models?: string[]; enumerable: boolean; note?: string; at: number }> = {};

vi.mock("@/entities/session/SessionContext", () => ({
  useSession: () => ({
    topology: { modelConfig: { imageGen: mockImageGen, imageGenVerify: mockVerify }, active: { conn: "connected" } },
    requestImageGenConfig,
    setImageGenConfig,
    verifyImageGen,
  }),
}));

import ImageGenSettingsSection from "./ui/ImageGenSettingsSection";

function renderSection() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <ImageGenSettingsSection />
      </ToastProvider>
    </I18nProvider>,
  );
}

const flush = () => act(async () => {});

beforeEach(() => {
  localStorage.setItem("helix-lang", "zh-CN");
  mockImageGen = null;
  mockVerify = {};
  requestImageGenConfig.mockClear();
  setImageGenConfig.mockClear();
  verifyImageGen.mockClear();
});
afterEach(() => cleanup());

describe("ImageGenSettingsSection", () => {
  it("① 挂载即请求配置；未回执前控件为默认态", async () => {
    renderSection();
    await flush();
    expect(requestImageGenConfig).toHaveBeenCalledTimes(1);
    expect(screen.getByText("生图渠道"), "分区渲染").toBeTruthy();
    expect((screen.getByTestId("imagegen-channel") as HTMLSelectElement).value).toBe("");
  });

  it("② 现态回显：defaultChannel/model 落 select 与 inputs", async () => {
    mockImageGen = { defaultChannel: "google", openaiModel: "gpt-image-2", googleModel: "gemini-3-pro-image", discovered: {} };
    renderSection();
    await flush();
    expect((screen.getByTestId("imagegen-channel") as HTMLSelectElement).value).toBe("google");
    expect((screen.getByDisplayValue("gpt-image-2") as HTMLInputElement).value).toBe("gpt-image-2");
    expect((screen.getByDisplayValue("gemini-3-pro-image") as HTMLInputElement).value).toBe("gemini-3-pro-image");
  });

  it("③ 保存只发改动项（部分更新语义）；无改动不发", async () => {
    mockImageGen = { defaultChannel: "", openaiModel: "", googleModel: "", discovered: {} };
    renderSection();
    await flush();
    // 无改动：不发
    fireEvent.click(screen.getByTestId("imagegen-save"));
    await flush();
    expect(setImageGenConfig).not.toHaveBeenCalled();
    // 改渠道 + openai 模型 → 只发两项
    fireEvent.change(screen.getByTestId("imagegen-channel"), { target: { value: "openai" } });
    fireEvent.change(screen.getByTestId("imagegen-model-openaiModel"), { target: { value: "gpt-image-2" } });
    fireEvent.click(screen.getByTestId("imagegen-save"));
    await flush();
    expect(setImageGenConfig).toHaveBeenCalledWith({ defaultChannel: "openai", openaiModel: "gpt-image-2" });
    // 模型清空回空串 = 与现值（内置默认空串）等值不发；defaultChannel 相对回执未到的现态仍算改动项
    fireEvent.change(screen.getByTestId("imagegen-model-openaiModel"), { target: { value: "  " } });
    fireEvent.click(screen.getByTestId("imagegen-save"));
    await flush();
    expect(setImageGenConfig).toHaveBeenLastCalledWith({ defaultChannel: "openai" });
  });

  it("④ 恢复默认 → 全空串 patch；send false → err toast", async () => {
    mockImageGen = { defaultChannel: "openai", openaiModel: "gpt-image-2", googleModel: "", discovered: {} };
    renderSection();
    await flush();
    fireEvent.click(screen.getByTestId("imagegen-reset"));
    await flush();
    expect(setImageGenConfig).toHaveBeenCalledWith({ defaultChannel: "", openaiModel: "", googleModel: "" });
    // send 失败面
    setImageGenConfig.mockReturnValueOnce(false);
    fireEvent.click(screen.getByTestId("imagegen-reset"));
    await flush();
    expect(await screen.findByText("恢复默认未发出：与 daemon 的连接不可用")).toBeTruthy();
  });

  it("⑤ verify：点击发命令；回执 ok+可枚举 → 状态行显示发现数；ok+不可枚举 → 服务端决定注记；不可用 → 原因", async () => {
    mockImageGen = { defaultChannel: "", openaiModel: "", googleModel: "", discovered: {} };
    renderSection();
    await flush();
    // 可枚举成功：发现 3 模型（回执态在重渲染后呈现）
    mockVerify = { google: { ok: true, models: ["a", "b", "c"], enumerable: true, at: 1 } };
    fireEvent.click(screen.getByTestId("imagegen-verify-google"));
    await flush();
    expect(verifyImageGen).toHaveBeenCalledWith("google");
    expect(await screen.findByText("连通正常（发现 3 个模型）")).toBeTruthy();
    expect((await screen.findByTestId("imagegen-verify-badge-google")).textContent).toContain("已连接");
    // 不可枚举（订阅后端）：服务端决定注记
    mockVerify = { openai: { ok: true, enumerable: false, note: "订阅通道无模型枚举，服务端决定实际模型", at: 2 } };
    fireEvent.click(screen.getByTestId("imagegen-verify-openai")); // 触发重渲染呈现回执态
    await flush();
    const openaiStatus = await screen.findByTestId("imagegen-verify-status-openai");
    expect(openaiStatus.textContent).toContain("服务端决定实际模型");
    // 不可用：原因直显
    mockVerify = { openai: { ok: false, reason: "未配置凭据", enumerable: false, at: 3 } };
    fireEvent.click(screen.getByTestId("imagegen-verify-openai"));
    await flush();
    expect((await screen.findByTestId("imagegen-verify-badge-openai")).textContent).toContain("验证失败");
    expect(await screen.findByText(/未配置凭据/)).toBeTruthy();
  });

  it("⑤b verify 在途态：cyan pulse 徽标 + 验证按钮禁用（embedding conn 徽标同族）", async () => {
    mockImageGen = { defaultChannel: "", openaiModel: "", googleModel: "", discovered: {} };
    renderSection();
    await flush();
    fireEvent.click(screen.getByTestId("imagegen-verify-google"));
    await flush();
    const badge = await screen.findByTestId("imagegen-verify-status-google");
    expect(badge.textContent).toContain("验证中");
    expect((screen.getByTestId("imagegen-verify-google") as HTMLButtonElement).disabled).toBe(true);
  });

  it("⑥ 建议清单 = 基线 ∪ discovered（datalist 选项去重）；模型输入自由输入不受限", async () => {
    mockImageGen = {
      defaultChannel: "",
      openaiModel: "",
      googleModel: "",
      discovered: { openai: { models: ["gpt-image-9-experimental", "gpt-image-2"], fetchedAt: 9 } },
    };
    renderSection();
    await flush();
    // datalist 选项 = 基线（gpt-image-2/1.5/1-mini）∪ 发现（含去重 gpt-image-2）
    const datalist = document.getElementById("imagegen-suggest-openai") as HTMLDataListElement;
    const values = [...datalist.options].map((o) => o.value);
    expect(values).toEqual(["gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini", "gpt-image-9-experimental"]);
    // 自由输入：非建议清单值也可输入（datalist 非强制）
    const input = screen.getByTestId("imagegen-model-openaiModel") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "my-custom-model" } });
    expect(input.value).toBe("my-custom-model");
  });
});
