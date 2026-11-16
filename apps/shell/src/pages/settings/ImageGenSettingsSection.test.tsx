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

const requestImageGenConfig = vi.fn();
const setImageGenConfig = vi.fn((_patch: { defaultChannel?: string; openaiModel?: string; googleModel?: string }) => true);
let mockImageGen: ImageGenConfigState | null = null;

vi.mock("@/entities/session/SessionContext", () => ({
  useSession: () => ({
    topology: { modelConfig: { imageGen: mockImageGen }, active: { conn: "connected" } },
    requestImageGenConfig,
    setImageGenConfig,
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
  requestImageGenConfig.mockClear();
  setImageGenConfig.mockClear();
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
    mockImageGen = { defaultChannel: "google", openaiModel: "gpt-image-2", googleModel: "gemini-3-pro-image" };
    renderSection();
    await flush();
    expect((screen.getByTestId("imagegen-channel") as HTMLSelectElement).value).toBe("google");
    expect((screen.getByDisplayValue("gpt-image-2") as HTMLInputElement).value).toBe("gpt-image-2");
    expect((screen.getByDisplayValue("gemini-3-pro-image") as HTMLInputElement).value).toBe("gemini-3-pro-image");
  });

  it("③ 保存只发改动项（部分更新语义）；无改动不发", async () => {
    mockImageGen = { defaultChannel: "", openaiModel: "", googleModel: "" };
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
    mockImageGen = { defaultChannel: "openai", openaiModel: "gpt-image-2", googleModel: "" };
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
});
