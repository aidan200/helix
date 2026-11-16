// @vitest-environment jsdom
/**
 * 模型设置分区显示逻辑改造测试：
 * - 全局默认模型只读展示（不下拉、不可改）；
 * - 展开的模型表内，非默认模型行带「设为默认」按钮（点击发 setDefaultModel）；
 * - 折叠的 provider 行若托管默认模型则显示默认模型标签；
 * - 工具卡两行收紧（行 1：默认模型 + 推理强度；行 2：刷新 + 更新时间）。
 *
 * vi.mock SessionContext 先例（SettingsPage.test.tsx）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import { ToastProvider } from "@/shared/ui/Toast";
import type { ModelConfigState } from "@/entities/session/model/state";
import type { CatalogModel } from "@helix/protocol";

const setDefaultModel = vi.fn(() => true);
const setThinkingDefault = vi.fn();
const refreshModelCatalog = vi.fn(() => true);
const verifyProvider = vi.fn(() => true);
const setProviderKey = vi.fn(() => true);
const deleteProviderKey = vi.fn(() => true);
const consumeModelConfigError = vi.fn();
const consumeLoginSuccess = vi.fn();
// 订阅登录批：登录流/登出面板 mock
const loginProvider = vi.fn(() => true);
const respondLogin = vi.fn(() => true);
const cancelLogin = vi.fn(() => true);
const logoutProvider = vi.fn(() => true);
/** 订阅登录批：登录卡可变位（auth.prompt/notify 帧驱动形态测试）。 */
let mockLogin: import("@/entities/session/model/state").AuthLoginFlowState | null = null;
/** 反馈可见性批：登录成功终态可变位（login.result → toast 测试）。 */
let mockLoginSucceeded: { providerId: string } | null = null;
let mockLogoutInflight: string | null = null;
/** M47：目录刷新在途可变位（结果帧驱动 toast 测试）。 */
let mockRefreshing = false;
/** F5 批 #3：写面失败交代可变位（connection.error 清在途 → err toast 测试）。 */
let mockWriteError: { message: string; ts: number } | null = null;
/** code-review 族A：setDefault 在途可变位（结果帧驱动 toast 测试，M47 同构）。 */
let mockDefaultInflight: string | null = null;

function model(id: string, providerId: string): CatalogModel {
  return {
    id,
    providerId,
    contextWindow: 200_000,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    source: "builtin",
    reasoning: false,
    thinkingLevels: [],
  };
}

const mc: ModelConfigState = {
  catalog: {
    models: [
      model("anthropic/claude-a", "anthropic"),
      model("anthropic/claude-b", "anthropic"),
      model("openai/gpt-x", "openai"),
    ],
    refreshedAt: Date.now(),
    source: "cache",
    degraded: [],
  },
  defaultModel: "anthropic/claude-a",
  defaultThinking: null,
  auth: {
    anthropic: { providerId: "anthropic", configured: true, keyMasked: "····7f3a", verifyStatus: "unverified" },
    openai: { providerId: "openai", configured: false, verifyStatus: "unverified" },
  },
  authLoaded: true,
  verifyInflight: null,
  setKeyInflight: null,
  deleteKeyInflight: null,
  login: null,
  loginSucceeded: null,
  logoutInflight: null,
  setDefaultInflight: null,
  catalogRefreshing: false,
  writeError: null,
  compaction: null,
          image: null,
    scheduling: null,
    port: null,
    sandbox: null,
    summary: null,
    voiceModels: null,
    imageGen: null,
    imageGenVerify: {}, // 凭证派生批 v2：verify 回执态初始空
    kg: null,
    proxy: null,
    proxyInflight: false,
    proxySaved: false,
};

vi.mock("@/entities/session/SessionContext", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/entities/session/SessionContext")>();
  return {
    ...orig,
    useSession: () => ({
      topology: { modelConfig: { ...mc, catalogRefreshing: mockRefreshing, writeError: mockWriteError, setDefaultInflight: mockDefaultInflight, login: mockLogin, loginSucceeded: mockLoginSucceeded, logoutInflight: mockLogoutInflight } },
      requestModelConfig: vi.fn(),
      requestAuthList: vi.fn(),
      refreshModelCatalog,
      setDefaultModel,
      setThinkingDefault,
      verifyProvider,
      setProviderKey,
      deleteProviderKey,
      consumeModelConfigError,
      consumeLoginSuccess,
      loginProvider,
      respondLogin,
      cancelLogin,
      logoutProvider,
      sendEmbeddingList: vi.fn(() => true),
      sendEmbeddingSet: vi.fn(() => true),
      sendEmbeddingDelete: vi.fn(() => true),
      sendEmbeddingVerify: vi.fn(() => true),
      subscribeEmbeddingFrames: () => () => {},
    }),
  };
});

import ModelsSettingsSection from "./ui/ModelsSettingsSection";

afterEach(() => {
  cleanup();
  mockRefreshing = false;
  mockWriteError = null;
  mockDefaultInflight = null;
  mockLogin = null;
  mockLoginSucceeded = null;
  mockLogoutInflight = null;
  vi.clearAllMocks();
});

localStorage.setItem("helix-lang", "zh-CN");

function ui(initialTab?: "chat" | "embedding") {
  return render(
    <I18nProvider>
      <ToastProvider>
        <ModelsSettingsSection {...(initialTab !== undefined ? { initialTab } : {})} />
      </ToastProvider>
    </I18nProvider>,
  );
}

function element() {
  return (
    <I18nProvider>
      <ToastProvider>
        <ModelsSettingsSection />
      </ToastProvider>
    </I18nProvider>
  );
}

describe("模型设置分区：全局默认显示逻辑", () => {
  it("默认模型只读展示：无下拉选择器，直接显示当前默认模型", () => {
    ui();
    expect(document.querySelector("select#sel-default")).toBeNull();
    const el = document.querySelector("[data-default-model]")!;
    expect(el).not.toBeNull();
    expect(el.textContent).toBe("anthropic/claude-a");
  });

  it("折叠的 provider 行：托管默认模型的行显示默认模型标签，其余行无标签", () => {
    ui();
    const anthropic = document.querySelector('[data-prov="anthropic"]')!;
    const tag = anthropic.querySelector("[data-prov-default-tag]")!;
    expect(tag).not.toBeNull();
    expect(tag.textContent).toContain("anthropic/claude-a");
    expect(document.querySelector('[data-prov="openai"] [data-prov-default-tag]')).toBeNull();
  });

  it("展开的模型表：非默认行带「设为默认」按钮，默认行无按钮；点击发 setDefaultModel", () => {
    ui();
    fireEvent.click(document.querySelector('[data-prov="anthropic"] [data-prov-toggle]')!);
    const defaultRow = document.querySelector('[data-model-row="anthropic/claude-a"]')!;
    expect(defaultRow.querySelector("[data-set-default]")).toBeNull();
    const otherRow = document.querySelector('[data-model-row="anthropic/claude-b"]')!;
    const btn = otherRow.querySelector<HTMLButtonElement>('[data-set-default="anthropic/claude-b"]')!;
    expect(btn).not.toBeNull();
    expect(btn.textContent).toBe("设为默认");
    fireEvent.click(btn);
    expect(setDefaultModel).toHaveBeenCalledWith("anthropic/claude-b");
  });

  it("工具卡两行收紧：行 1 = 默认模型 + 推理强度，行 2 = 刷新按钮 + 更新时间", () => {
    ui();
    const rows = document.querySelectorAll(".toolbar > .toolbar-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector("[data-default-model]")).not.toBeNull();
    expect(rows[0]!.querySelector("[data-global-thinking-unsupported]")).not.toBeNull();
    expect(rows[1]!.querySelector("#btn-refresh-catalog")).not.toBeNull();
    expect(rows[1]!.querySelector("[data-catalog-meta]")).not.toBeNull();
  });
});

describe("M47：目录刷新 toast 结果帧驱动", () => {
  it("点击不即弹；catalogRefreshing true→false 转换（结果帧到达）才弹「模型目录已刷新」", () => {
    const view = ui();
    fireEvent.click(document.querySelector("#btn-refresh-catalog")!);
    expect(refreshModelCatalog).toHaveBeenCalledTimes(1);
    // 点击即时：不弹（不假反馈）
    expect(document.querySelector(".toast-zone")!.textContent).not.toContain("模型目录已刷新");
    // 在途中：不弹
    mockRefreshing = true;
    view.rerender(element());
    expect(document.querySelector(".toast-zone")!.textContent).not.toContain("模型目录已刷新");
    // 结果帧到达（refreshing 复位）→ 弹
    mockRefreshing = false;
    view.rerender(element());
    expect(document.querySelector(".toast-zone")!.textContent).toContain("模型目录已刷新");
  });
});

describe("F5 批 #1/#3：send 失败 err 交代 + connection.error 失败交代", () => {
  it("刷新 send 失败（返回 false）→ err toast + M47 锚灭（后续 true→false 不误弹 ok）", () => {
    refreshModelCatalog.mockReturnValueOnce(false);
    const view = ui();
    fireEvent.click(document.querySelector("#btn-refresh-catalog")!);
    expect(document.querySelector(".toast-zone")!.textContent).toContain("未连接 daemon，操作未发出");
    // in-flight 已回滚：后续 catalogRefreshing true→false 转换不得弹 ok 假反馈
    mockRefreshing = true;
    view.rerender(element());
    mockRefreshing = false;
    view.rerender(element());
    expect(document.querySelector(".toast-zone")!.textContent).not.toContain("模型目录已刷新");
  });

  it("设为默认 send 失败 → err toast 且不弹「已更新」假反馈", () => {
    setDefaultModel.mockReturnValueOnce(false);
    ui();
    fireEvent.click(document.querySelector('[data-prov="anthropic"] [data-prov-toggle]')!);
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-set-default="anthropic/claude-b"]')!);
    expect(document.querySelector(".toast-zone")!.textContent).toContain("未连接 daemon，操作未发出");
    expect(document.querySelector(".toast-zone")!.textContent).not.toContain("已更新");
  });

  it("测试连通 send 失败 → err toast", () => {
    verifyProvider.mockReturnValueOnce(false);
    ui();
    fireEvent.click(document.querySelector('[data-prov="anthropic"] [data-prov-toggle]')!);
    fireEvent.click(document.querySelector('[data-prov="anthropic"] [data-prov-test]')!);
    expect(document.querySelector(".toast-zone")!.textContent).toContain("未连接 daemon，操作未发出");
  });

  it("writeError 置位（connection.error 清在途后）→ err toast 带 daemon 信息 + 一次性消费", () => {
    mockWriteError = { message: "key 无效", ts: 1 };
    ui();
    expect(document.querySelector(".toast-zone")!.textContent).toContain("操作失败 · key 无效");
    expect(consumeModelConfigError).toHaveBeenCalledTimes(1);
  });

  it("writeError 与刷新在途同帧清位 → 失败交代优先，ok 假反馈被抑制", () => {
    const view = ui();
    fireEvent.click(document.querySelector("#btn-refresh-catalog")!);
    // connection.error 到达：catalogRefreshing 清位 + writeError 置位（同帧）
    mockRefreshing = false;
    mockWriteError = { message: "refresh failed", ts: 2 };
    view.rerender(element());
    const zone = document.querySelector(".toast-zone")!.textContent!;
    expect(zone).toContain("操作失败 · refresh failed");
    expect(zone).not.toContain("模型目录已刷新");
  });
});

describe("code-review 族A：设为默认 ok toast 结果帧驱动（M47 同构）", () => {
  it("点击不即弹——setDefaultInflight 非空→null 转换才弹「已更新」", () => {
    const view = ui();
    fireEvent.click(document.querySelector('[data-prov="anthropic"] [data-prov-toggle]')!);
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-set-default="anthropic/claude-b"]')!);
    // 点击（send 成功）不即弹——现行行为红：onClick 立即弹「已更新」（daemon 拒绝
    // 时后续 writeError err toast 形成 ok→err 矛盾序列）
    expect(document.querySelector(".toast-zone")!.textContent ?? "").not.toContain("已更新");
    // started 帧：在途置位（不弹）
    mockDefaultInflight = "anthropic/claude-b";
    view.rerender(element());
    expect(document.querySelector(".toast-zone")!.textContent ?? "").not.toContain("已更新");
    // 结果帧：在途清位 → 弹 ok（M47 转换效应）
    mockDefaultInflight = null;
    view.rerender(element());
    expect(document.querySelector(".toast-zone")!.textContent).toContain("全局兜底模型已更新为 anthropic/claude-b");
  });

  it("拒绝路不弹 ok（writeError 清在途的转换被守卫）", () => {
    const view = ui();
    fireEvent.click(document.querySelector('[data-prov="anthropic"] [data-prov-toggle]')!);
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-set-default="anthropic/claude-b"]')!);
    mockDefaultInflight = "anthropic/claude-b";
    view.rerender(element());
    // daemon 拒绝：writeError 到达 + 在途清位同帧——err 由 writeError effect 交代，ok 不弹
    mockWriteError = { message: "daemon 拒绝", ts: 1 };
    mockDefaultInflight = null;
    view.rerender(element());
    expect(document.querySelector(".toast-zone")!.textContent).toContain("操作失败 · daemon 拒绝");
    expect(document.querySelector(".toast-zone")!.textContent).not.toContain("已更新");
  });
});


// ── Bug 修复批：默认模型直接修改口（顶部更改菜单）+ 删默认 provider key 警示 ──

describe("Bug 修复批：顶部默认模型更改菜单", () => {
  it("点击「更改」展开面板：configured 过滤 + 当前默认兑底保留；选中即发 setDefaultModel + 面板收起", () => {
    const { container } = ui();
    expect(container.querySelector("[data-dms-panel]")).toBeNull(); // 初始收起
    fireEvent.click(container.querySelector<HTMLButtonElement>("[data-default-edit-toggle]")!);
    const panel = container.querySelector("[data-dms-panel]")!;
    expect(panel).not.toBeNull();
    // anthropic（configured）两模型在场；openai（未配置且非默认）隐藏；
    // 当前默认 anthropic/claude-a 在场（configured 本就显示——兑底口径不另断）
    expect(panel.querySelector("[data-dms-item='anthropic/claude-a']")).not.toBeNull();
    expect(panel.querySelector("[data-dms-item='anthropic/claude-b']")).not.toBeNull();
    expect(panel.querySelector("[data-dms-item='openai/gpt-x']")).toBeNull();
    // 选中即发命令 + 面板收起
    fireEvent.click(panel.querySelector<HTMLButtonElement>("[data-dms-item='anthropic/claude-b']")!);
    expect(setDefaultModel).toHaveBeenCalledWith("anthropic/claude-b");
    expect(container.querySelector("[data-dms-panel]")).toBeNull();
  });

  it("零 configured 时当前默认仍保留（兑底）：删默认 provider key 后可达的修改口", () => {
    // 场景重置：anthropic key 也删了（零 configured），默认 anthropic/claude-a
    const savedAuth = mc.auth;
    mc.auth = {
      anthropic: { providerId: "anthropic", configured: false, verifyStatus: "unverified" },
      openai: { providerId: "openai", configured: false, verifyStatus: "unverified" },
    };
    try {
      const { container } = ui();
      fireEvent.click(container.querySelector<HTMLButtonElement>("[data-default-edit-toggle]")!);
      const panel = container.querySelector("[data-dms-panel]")!;
      // 仅当前默认兑底在场（其余全隐）
      expect(panel.querySelector("[data-dms-item='anthropic/claude-a']")).not.toBeNull();
      expect(panel.querySelector("[data-dms-item='anthropic/claude-b']")).toBeNull();
    } finally {
      mc.auth = savedAuth; // 还原共享 fixture
    }
  });

  it("搜索过滤：关键词命中模型子集", () => {
    const { container } = ui();
    fireEvent.click(container.querySelector<HTMLButtonElement>("[data-default-edit-toggle]")!);
    fireEvent.change(container.querySelector("[data-dms-search]")!, { target: { value: "gpt" } });
    const panel = container.querySelector("[data-dms-panel]")!;
    expect(panel.querySelector("[data-dms-item='anthropic/claude-a']")).toBeNull();
    // openai/gpt-x 未配置且非当前默认——搜索也不出现（可用性过滤先于搜索）
    expect(panel.querySelector("[data-dms-item='openai/gpt-x']")).toBeNull();
    expect(panel.querySelector("[data-dms-empty]")!).not.toBeNull();
  });
});

describe("Bug 修复批：删除托管默认模型的 provider key 警示文案", () => {
  it("anthropic（托管默认 claude-a）一击武装 → 警示变体文案", () => {
    const { container } = ui();
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-prov="anthropic"] [data-prov-toggle]')!);
    const delBtn = container.querySelector<HTMLButtonElement>('[data-prov="anthropic"] [data-prov-delkey]')!;
    expect(delBtn.textContent).toContain("删除"); // 初始普通文案
    fireEvent.click(delBtn); // 一击武装
    expect(delBtn.textContent).toContain("默认模型将失效"); // 警示变体
  });
});

// ── B2-③ 模型页 tab 化：「对话模型」（既有内容零改动包裹）|「向量模型」──

describe("模型页 tab 化（B2-③）", () => {
  it("默认对话模型 tab：既有 provider 列表可见 + tab 切换排渲染", () => {
    const { container } = ui();
    expect(container.querySelector("[data-models-tab]")!).not.toBeNull();
    expect(container.querySelector("[data-models-tab-chat]")!.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-prov=anthropic]")!).not.toBeNull(); // 既有内容在场
    expect(container.querySelector("[data-embedding-tab]")).toBeNull(); // 向量 tab 未渲染
  });

  it("切到向量模型 tab：既有对话模型面退场 + EmbeddingModelsTab 挂载（进入拉取）", () => {
    const { container } = ui();
    fireEvent.click(container.querySelector<HTMLButtonElement>("[data-models-tab-embedding]")!);
    expect(container.querySelector("[data-embedding-tab]")!).not.toBeNull();
    expect(container.querySelector("[data-prov=anthropic]")).toBeNull();
    expect(container.querySelector("[data-models-tab-embedding]")!.getAttribute("aria-pressed")).toBe("true");
  });

  it("切到分类模型 tab：ClassifierModelsTab 挂载（进入拉取）+ 钮互斥高亮", () => {
    const { container } = ui();
    fireEvent.click(container.querySelector<HTMLButtonElement>("[data-models-tab-classifier]")!);
    expect(container.querySelector("[data-classifier-tab]")!).not.toBeNull();
    expect(container.querySelector("[data-clf-add]")!).not.toBeNull();
    expect(container.querySelector("[data-models-tab-classifier]")!.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-models-tab-embedding]")!.getAttribute("aria-pressed")).toBe("false");
  });

  it("initialTab=embedding（引导链接跳入形态）：挂载即向量 tab", () => {
    const { container } = ui("embedding");
    expect(container.querySelector("[data-embedding-tab]")!).not.toBeNull();
  });
});

describe("订阅登录批：oauth 凭据行与登录过程卡", () => {
  it("oauth 行：订阅徽标 + 登录按钮（点击发 loginProvider）+ 两段式登出（首击确认二击发 logoutProvider）", () => {
    mc.auth["openai-codex"] = {
      providerId: "openai-codex",
      configured: true,
      verifyStatus: "unverified",
      credentialType: "oauth",
      oauth: { loginLabel: "Sign in with ChatGPT", isSubscription: true },
    };
    try {
      const r = ui();
      void r;
      const prov = document.querySelector('[data-prov="openai-codex"]');
      expect(prov).not.toBeNull();
      expect(prov!.querySelector("[data-prov-oauth]")?.textContent).toBe("订阅");
      const loginBtn = prov!.querySelector<HTMLButtonElement>("[data-prov-login]")!;
      expect(loginBtn.textContent).toBe("Sign in with ChatGPT");
      fireEvent.click(loginBtn);
      expect(loginProvider).toHaveBeenCalledWith("openai-codex");
      // 两段式登出：首击仅 arm（文案换确认），二击才发命令
      const logoutBtn = prov!.querySelector<HTMLButtonElement>("[data-prov-logout]")!;
      fireEvent.click(logoutBtn);
      expect(logoutProvider).not.toHaveBeenCalled();
      expect(logoutBtn.textContent).toBe("确认登出？");
      fireEvent.click(logoutBtn);
      expect(logoutProvider).toHaveBeenCalledWith("openai-codex");
    } finally {
      delete mc.auth["openai-codex"];
    }
  });

  it("登录卡：device_code 过程显示 + prompt 回填发 respondLogin + 取消发 cancelLogin", () => {
    mockLogin = {
      providerId: "openai-codex",
      loginType: "oauth",
      notify: { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://chatgpt.com/device" },
      prompt: { requestId: "req-9", prompt: { type: "manual_code", message: "paste the code" } },
    };
    const r = ui();
    const card = document.querySelector('[data-login-flow="openai-codex"]')!;
    expect(card).not.toBeNull();
    expect(card.querySelector("[data-login-device]")?.textContent).toContain("chatgpt.com/device");
    expect(card.querySelector("[data-login-code]")?.textContent).toBe("ABCD-1234");
    const input = card.querySelector<HTMLInputElement>("[data-login-input]")!;
    fireEvent.change(input, { target: { value: "the-code" } });
    fireEvent.submit(input.closest("form")!);
    expect(respondLogin).toHaveBeenCalledWith("req-9", "the-code");
    fireEvent.click(card.querySelector<HTMLButtonElement>("[data-login-cancel]")!);
    expect(cancelLogin).toHaveBeenCalledWith("openai-codex");
    void r;
  });
});

describe("反馈可见性批：登录流弹层与行级反馈", () => {
  it("登录流 = hud-modal 弹层（role=dialog；不再渲染在列表顶部 hud-card）", () => {
    mockLogin = { providerId: "openai-codex", loginType: "oauth" };
    const r = ui();
    const dlg = document.querySelector('[data-login-flow="openai-codex"] [role="dialog"]');
    expect(dlg).not.toBeNull();
    // 弹层挂 backdrop（与滚动位置无关的可见性保证）
    expect(document.querySelector('.modal-backdrop[data-login-flow="openai-codex"]')).not.toBeNull();
    void r;
  });

  it("方式选择：选项带说明文案 + 首项主视觉；选择发 respondLogin", () => {
    mockLogin = {
      providerId: "openai-codex",
      loginType: "oauth",
      prompt: {
        requestId: "req-sel",
        prompt: {
          type: "select",
          message: "Select login method:",
          options: [
            { id: "browser", label: "Browser login (default)" },
            { id: "device_code", label: "Device code login (headless)" },
          ],
        },
      },
    };
    const r = ui();
    const opts = document.querySelector("[data-login-select]")!;
    // 两个选项均渲染，带说明文案（browser/device_code id 映射 i18n）
    const btns = Array.from(opts.querySelectorAll<HTMLButtonElement>("button[data-login-option]"));
    expect(btns.length).toBe(2);
    expect(btns[0]?.className).toContain("hud-btn-cyan");
    expect(opts.textContent).toContain("推荐");
    expect(opts.textContent).toContain("无浏览器环境");
    fireEvent.click(btns[1]!);
    expect(respondLogin).toHaveBeenCalledWith("req-sel", "device_code");
    void r;
  });

  it("设备码卡：验证页可点击链接 + 复制按钮写剪贴板", () => {
    mockLogin = {
      providerId: "openai-codex",
      loginType: "oauth",
      notify: { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://auth.openai.com/codex/device" },
    };
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const r = ui();
    const link = document.querySelector<HTMLAnchorElement>("[data-login-verify]")!;
    expect(link.getAttribute("href")).toBe("https://auth.openai.com/codex/device");
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-login-copy]")!);
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    void r;
  });

  it("Escape 关闭 = 取消（孤儿流程防护——关闭必发 cancelLogin）", () => {
    mockLogin = { providerId: "openai-codex", loginType: "oauth" };
    const r = ui();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(cancelLogin).toHaveBeenCalledWith("openai-codex");
    void r;
  });

  it("登录成功终态（loginSucceeded）→ ok toast + 一次性消费", () => {
    mockLoginSucceeded = { providerId: "openai-codex" };
    ui();
    expect(document.querySelector(".toast-zone")!.textContent).toContain("已连接 openai-codex");
    expect(consumeLoginSuccess).toHaveBeenCalledTimes(1);
  });

  it("oauth 行在途文案：本 provider 登录中按钮变「登录中…」，其余行置灰不变文案", () => {
    mc.auth["openai-codex"] = {
      providerId: "openai-codex",
      configured: false,
      verifyStatus: "unverified",
      oauth: { loginLabel: "Sign in with ChatGPT", isSubscription: true },
    };
    mockLogin = { providerId: "openai-codex", loginType: "oauth" };
    try {
      const r = ui();
      const btn = document.querySelector<HTMLButtonElement>('[data-prov="openai-codex"] [data-prov-login]')!;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe("登录中…");
      void r;
    } finally {
      delete mc.auth["openai-codex"];
    }
  });

  it("oauth 过期 chip：expires ≥ 1 天显示剩余天数；行头订阅 chip 后缀", () => {
    mc.auth["openai-codex"] = {
      providerId: "openai-codex",
      configured: true,
      verifyStatus: "unverified",
      credentialType: "oauth",
      oauth: { loginLabel: "Sign in with ChatGPT", isSubscription: true, expires: Date.now() + 5 * 86_400_000 },
    };
    try {
      const r = ui();
      const chip = document.querySelector('[data-prov="openai-codex"] [data-prov-expires]');
      expect(chip?.textContent).toContain("天");
      void r;
    } finally {
      delete mc.auth["openai-codex"];
    }
  });

  it("订阅型 provider 层级：登录钮主视觉在前，key 录入降 ghost", () => {
    mc.auth["openai-codex"] = {
      providerId: "openai-codex",
      configured: false,
      verifyStatus: "unverified",
      oauth: { loginLabel: "Sign in with ChatGPT", isSubscription: true },
    };
    try {
      const r = ui();
      const prov = document.querySelector('[data-prov="openai-codex"]')!;
      const loginBtn = prov.querySelector<HTMLButtonElement>("[data-prov-login]")!;
      const keyBtn = prov.querySelector<HTMLButtonElement>("[data-prov-addkey]")!;
      expect(loginBtn.className).toContain("hud-btn-cyan");
      expect(keyBtn.className).toContain("hud-btn-ghost");
      // 登录钮在前（订阅主路径）
      expect(loginBtn.compareDocumentPosition(keyBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      void r;
    } finally {
      delete mc.auth["openai-codex"];
    }
  });
});
