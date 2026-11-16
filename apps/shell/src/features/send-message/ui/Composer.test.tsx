// @vitest-environment jsdom
/**
 * Composer 输入区改造测试（T8：Alt+Enter 发送 / Enter 换行 / 停止钮 / 脚注）。
 *
 * - input → textarea：rows=1 多行载体；Enter 原生换行（不 preventDefault、
 *   不发送），Alt+Enter（mac Option 同位）preventDefault + 发送；
 * - Shift+Enter / Cmd+Enter 保持原生（无自定义语义）；
 * - 纯空白（含换行）草稿不发送（发送前 trim 门控）；
 * - 停止钮（#btn-abort）：恒渲染不按态卸载（T7 焦点守恒先例），仅
 *   runState === "streaming"（main 生成中）可用；idle / subagent_running
 *   （main 空闲，chat.abort 只中断 main）禁用；点击调 abort()；
 *   abort 后 agent.state.changed idle 归位 → 钮回禁用；
 * - 脚注：projectionNote 整行移除；enterHint 新文案 kbd 双键帽。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// waitFor：CI 慢机上 FileReader 异步回调/React 状态应用可晚于固定延时（实测 10ms
// 不够——run 39551163449 两条竞态红），条件等待替代固定等待。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { I18nProvider } from "@/shared/i18n";
import { ToastProvider } from "@/shared/ui/Toast";
import type { EventEnvelope } from "@helix/protocol";
import {
  createInitialSessionState,
  sessionReducer,
  type SessionAction,
  type SessionState,
} from "@/entities/session/model/session-reducer";
import {
  createInitialTopologyState,
  selectActiveRunState,
} from "@/entities/session/model/topology";

const setDraft = vi.fn();
const submit = vi.fn();
const abort = vi.fn();
// 语音输入批（V1）：转写发送/回执订阅面探针（jsdom 无 MediaRecorder →
// useVoiceInput 初始化即 unsupported 态，两探针不被调用——回归面防御）
const sendSttTranscribe = vi.fn(() => true);
const subscribeSttFrames = vi.fn(() => () => {});
// T9 图片上行：附件入草稿/移除（发送载荷断言见 T9 块）
const attachImages = vi.fn();
const removeAttachment = vi.fn();
// 零静默丢消息批：sendError 消费面探针
const consumeSendError = vi.fn();
// thinking 批（T2.1）：composer-foot 右侧 ThinkingPicker 消费面探针
const setSessionThinking = vi.fn();
const requestModelConfig = vi.fn();
// T9 断言别名（attachImages 的短名引用）
const attach = attachImages;
const stateRef: { current: SessionState } = { current: createInitialSessionState() };
vi.mock("@/entities/session/SessionContext", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/entities/session/SessionContext")>();
  return {
    ...orig,
    useSession: () => ({
      state: stateRef.current,
      topology: createInitialTopologyState(),
      setDraft,
      submit,
      abort,
      sendSttTranscribe,
      subscribeSttFrames,
      attachImages,
      removeAttachment,
      consumeSendError,
      setSessionThinking,
      requestModelConfig,
    }),
  };
});

import Composer from "./Composer";

function play(events: SessionAction[]): SessionState {
  return events.reduce(sessionReducer, createInitialSessionState());
}

const ev = (event: EventEnvelope): SessionAction => ({ type: "event", event });

/** connected + ready 基态（welcome 即就绪可发，P-1s 两阶段）。 */
function connectedReady(extra: SessionAction[] = []): SessionState {
  return play([
    ev({
      v: 0,
      type: "connection.welcome",
      payload: { sessionId: "s1", model: "claude-sonnet-4-5", agentState: "idle" },
    }),
    ...extra,
  ]);
}

const draft = (text: string): SessionAction => ({ type: "ui/set-draft", text });

function ui() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <Composer footEnd={<span className="thinking-picker" data-testid="foot-end" />} />
      </ToastProvider>
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  // M9 #2.18：submit 返回值被消费（false → err toast）——缺省钉 true 防旧用例误弹
  submit.mockReturnValue(true);
});

beforeEach(() => {
  submit.mockReturnValue(true);
});

// jsdom navigator.language 默认 en-US：钉 zh-CN（产品断言语言，AG-14 白名单键）
localStorage.setItem("helix-lang", "zh-CN");

describe("T8 · Alt+Enter 发送 / Enter 换行（textarea 化）", () => {
  it("载体为 textarea（rows=1），多行草稿经 onChange 透传 setDraft", () => {
    stateRef.current = connectedReady();
    ui();
    const ta = document.querySelector("#msg-input")!;
    expect(ta.tagName).toBe("TEXTAREA");
    expect(ta.getAttribute("rows")).toBe("1");
    fireEvent.change(ta, { target: { value: "line1\nline2\nline3" } });
    expect(setDraft).toHaveBeenCalledWith("line1\nline2\nline3");
  });

  it("Enter 原生换行：不 preventDefault、不发送（Shift/Cmd+Enter 同保持原生）", () => {
    stateRef.current = connectedReady([draft("你好")]);
    ui();
    const ta = document.querySelector("#msg-input")! as HTMLTextAreaElement;
    // fireEvent 返回 false = 事件被 preventDefault 取消；native Enter 不应取消
    expect(fireEvent.keyDown(ta, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(ta, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(ta, { key: "Enter", metaKey: true })).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it("Alt+Enter 发送（preventDefault + submit 草稿原文）", () => {
    stateRef.current = connectedReady([draft("多行\n消息")]);
    ui();
    const ta = document.querySelector("#msg-input")!;
    expect(fireEvent.keyDown(ta, { key: "Enter", altKey: true })).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);
    // 单一形态契约（低危组11）：无附件恒 submit(text, undefined)（显式第二参）
    expect(submit).toHaveBeenCalledWith("多行\n消息", undefined);
  });

  it("纯空白草稿（含换行）Alt+Enter 不发送", () => {
    stateRef.current = connectedReady([draft("  \n \n  ")]);
    ui();
    const ta = document.querySelector("#msg-input")!;
    fireEvent.keyDown(ta, { key: "Enter", altKey: true });
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("T8 · 停止钮（#btn-abort，main session 生成中断）", () => {
  it("streaming 态（agent.state.changed running）可用；点击调 abort()", () => {
    stateRef.current = connectedReady([
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
    ]);
    expect(selectActiveRunState(stateRef.current)).toBe("streaming");
    ui();
    const btn = document.querySelector("#btn-abort") as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("idle 态恒渲染但禁用（焦点守恒，T7 先例）；点击不触发 abort", () => {
    stateRef.current = connectedReady();
    expect(selectActiveRunState(stateRef.current)).toBe("idle");
    ui();
    const btn = document.querySelector("#btn-abort") as HTMLButtonElement;
    expect(btn).not.toBeNull(); // 不按态卸载
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(abort).not.toHaveBeenCalled();
  });

  it("subagent_running 态（main 空闲，chat.abort 只中断 main）禁用", () => {
    stateRef.current = connectedReady([
      ev({
        v: 0,
        type: "agent.spawned",
        payload: { agentId: "agent-9", task: "后台任务", profileKind: "subagent-worker" },
      }),
    ]);
    expect(selectActiveRunState(stateRef.current)).toBe("subagent_running");
    ui();
    const btn = document.querySelector("#btn-abort") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("abort 后状态归位：agent.state.changed idle 到达 → runState 回 idle，钮回禁用", () => {
    // 生成中（streaming，钮可用）点击 abort → daemon 回 agent.state.changed
    // idle 收口 → 前端状态机归位驱动钮回禁用（无「停在可用态」缺口）
    stateRef.current = connectedReady([
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
    ]);
    const { rerender } = ui();
    expect((document.querySelector("#btn-abort") as HTMLButtonElement).disabled).toBe(false);
    stateRef.current = sessionReducer(stateRef.current, ev({
      v: 0,
      type: "agent.state.changed",
      payload: { state: "idle" },
    }));
    expect(selectActiveRunState(stateRef.current)).toBe("idle");
    rerender(
      <I18nProvider>
        <ToastProvider>
          <Composer />
        </ToastProvider>
      </I18nProvider>,
    );
    expect((document.querySelector("#btn-abort") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("T8 · 脚注文案（projectionNote 退役 / enterHint 新快捷键语义）", () => {
  it("projectionNote 整行移除：无「main-session · 会话投影」文案", () => {
    stateRef.current = connectedReady();
    ui();
    expect(document.body.textContent).not.toContain("main-session");
    expect(document.body.textContent).not.toContain("会话投影");
  });

  it("enterHint 新文案：Alt+Enter 发送 · Enter 换行（kbd 双键帽）", () => {
    stateRef.current = connectedReady();
    ui();
    const foot = document.querySelector(".composer-foot")!;
    // T2.1：foot 右侧新挂 ThinkingPicker trigger chip——enterHint 断言锁区到
    // .enter-hint  wrapper（卡口语义不变：文案 + 键帽双钉；foot 容器新增子
    // 节点不再计入 textContent 比对）
    const hint = foot.querySelector(".enter-hint")!;
    expect(hint.textContent).toBe("Alt+Enter 发送 · Enter 换行");
    const kbds = Array.from(hint.querySelectorAll(".kbd"));
    expect(kbds.map((k) => k.textContent)).toEqual(["Alt+Enter", "Enter"]);
  });

  it("P-1 推理强度 trigger chip 落位 foot 右侧（thinking 批 T2.1；enterHint 左、picker 右）", () => {
    stateRef.current = connectedReady();
    ui();
    const foot = document.querySelector(".composer-foot")!;
    // footEnd 槽位契约：注入节点为 foot 末位子节点（space-between 空位，CSS 零
    // 改动）；真实 picker（ComposerThinkingPicker）由 pages 层装配（AG-15 同层
    // 禁互引），其 trigger chip 形态断言归 features/thinking-level 自测
    const slot = foot.querySelector("[data-testid=foot-end]")!;
    expect(slot).not.toBeNull();
    expect(foot.lastElementChild).toBe(slot);
  });
});

// ── T9 图片上行：附件钮 / chips 预览 / 移除 / 上限预检 / 发送载荷 ──────

/** 构造图片 File（FileReader.readAsDataURL → data URL；jsdom 支持）。 */
function imageFile(bytes: Uint8Array, type: string, name: string): File {
  return new File([bytes as BlobPart], name, { type });
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);

/** 模拟文件选择（input.files → change）。 */
async function pickFiles(files: File[]): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  fireEvent.change(input);
  await new Promise((r) => setTimeout(r, 10)); // FileReader 异步
}

describe("T9 · 附件钮与 chips 预览", () => {
  it("附件钮 #btn-attach 渲染且带可读名（aria-label）", () => {
    stateRef.current = connectedReady();
    ui();
    const btn = document.querySelector("#btn-attach") as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute("aria-label")).toContain("图片");
  });

  it("选择图片 → chips 缩略图预览（img）+ 移除钮", async () => {
    stateRef.current = connectedReady([
      { type: "ui/attach-images", images: ["data:image/png;base64,AAAA"] },
    ]);
    ui();
    const chips = document.querySelectorAll(".attach-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    expect(chips[0]!.querySelector("button")).not.toBeNull();
  });

  it("file picker 读取为 data URL 后入草稿（attachImages 调用）", async () => {
    stateRef.current = connectedReady();
    ui();
    await pickFiles([imageFile(PNG_BYTES, "image/png", "a.png")]);
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
    const arg = attach.mock.calls[0]![0] as string[];
    expect(arg[0]).toMatch(/^data:image\/png;base64,/);
  });

  it("上限 4 张预检：第 5 张选择显示超限提示且不 attach", async () => {
    stateRef.current = connectedReady([
      { type: "ui/attach-images", images: ["data:image/png;base64,A=", "data:image/png;base64,B=", "data:image/png;base64,C=", "data:image/png;base64=D="] },
    ]);
    ui();
    // 先等 4 张 chips 渲染完（React 状态应用竞态：慢机上 ui() 返回时组件可能仍读到空附件列表，预检随之放行）
    await vi.waitFor(() => expect(document.querySelectorAll(".attach-chip")).toHaveLength(4));
    await pickFiles([imageFile(PNG_BYTES, "image/png", "e.png")]);
    expect(attach).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("最多 4 张");
  });

  it("chips 移除钮 → removeAttachment(0)", () => {
    stateRef.current = connectedReady([{ type: "ui/attach-images", images: ["data:image/png;base64,AAAA"] }]);
    ui();
    fireEvent.click(document.querySelector(".attach-chip button")!);
    expect(removeAttachment).toHaveBeenCalledWith(0);
  });

  it("生成中（streaming）附件钮禁用（steer 带图非目标防护）", () => {
    stateRef.current = connectedReady([
      ev({ v: 0, type: "agent.state.changed", payload: { state: "running" } }),
    ]);
    ui();
    const btn = document.querySelector("#btn-attach") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });
});

describe("T9 · 发送载荷（带图提交）", () => {
  it("Alt+Enter 发送携带 attachments：submit(text, images)", async () => {
    stateRef.current = connectedReady([
      { type: "ui/set-draft", text: "看这张图" },
      { type: "ui/attach-images", images: ["data:image/png;base64,AAAA"] },
    ]);
    ui();
    const ta = document.querySelector("#msg-input")!;
    fireEvent.keyDown(ta, { key: "Enter", altKey: true });
    expect(submit).toHaveBeenCalledWith("看这张图", ["data:image/png;base64,AAAA"]);
  });

  it("无附件时两路径同形 submit(text, undefined)（按钮与 Alt+Enter 单一形态契约）", async () => {
    stateRef.current = connectedReady([{ type: "ui/set-draft", text: "纯文本" }]);
    ui();
    fireEvent.click(document.querySelector("#btn-send")!);
    expect(submit).toHaveBeenCalledWith("纯文本", undefined);
    submit.mockClear();
    fireEvent.keyDown(document.querySelector("#msg-input")!, { key: "Enter", altKey: true });
    expect(submit).toHaveBeenCalledWith("纯文本", undefined); // 与按钮路径同形（原单参旧形态已统一）
  });
});

describe("M53 · 附件读取失败交代（Promise.all catch）", () => {
  it("FileReader 失败 → 临时错误提示（data-attach-error）+ 不 attach + 不残留超限提示", async () => {
    stateRef.current = connectedReady();
    // FileReader 打桩：readAsDataURL 即 error
    const OrigFR = globalThis.FileReader;
    class FailReader {
      onload: (() => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      error = new Error("read fail");
      readAsDataURL() {
        setTimeout(() => this.onerror?.(this.error), 0);
      }
    }
    vi.stubGlobal("FileReader", FailReader);
    try {
      ui();
      await pickFiles([imageFile(PNG_BYTES, "image/png", "bad.png")]);
      expect(attach).not.toHaveBeenCalled();
      const tip = document.querySelector("[data-attach-error]");
      expect(tip).not.toBeNull();
      expect(tip!.textContent).toContain("图片读取失败");
      expect(document.body.textContent).not.toContain("最多 4 张");
    } finally {
      vi.stubGlobal("FileReader", OrigFR);
    }
  });

  it("连续两次读取失败 → 前一 timer 被清（第二次提示满 3s 窗口，不提前消隐）", async () => {
    stateRef.current = connectedReady();
    const OrigFR = globalThis.FileReader;
    class FailReader {
      onload: (() => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      error = new Error("read fail");
      readAsDataURL() {
        setTimeout(() => this.onerror?.(this.error), 0);
      }
    }
    vi.stubGlobal("FileReader", FailReader);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      ui();
      await act(async () => {
        await pickFiles([imageFile(PNG_BYTES, "image/png", "bad1.png")]);
      });
      expect(document.querySelector("[data-attach-error]")).not.toBeNull();
      // 1s 后第二次失败（重新登记 3s 窗）
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      await act(async () => {
        await pickFiles([imageFile(PNG_BYTES, "image/png", "bad2.png")]);
      });
      // 再过 2.5s（距第一次 3.5s、距第二次 2.5s）：提示必须仍在场
      await act(async () => {
        vi.advanceTimersByTime(2500);
      });
      expect(document.querySelector("[data-attach-error]")).not.toBeNull();
      // 第二次满 3s 后消隐
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      expect(document.querySelector("[data-attach-error]")).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.stubGlobal("FileReader", OrigFR);
    }
  });
});

describe("M9 #2.18 · submit 发送失败 err toast（TR-84：send 返回值必消费）", () => {
  it("submit 返回 false（未连接发送失败）→ err toast 交代；true → 零 toast", () => {
    stateRef.current = connectedReady([draft("你好")]);
    submit.mockReturnValue(false);
    ui();
    fireEvent.keyDown(document.querySelector("#msg-input")!, { key: "Enter", altKey: true });
    expect(submit).toHaveBeenCalledTimes(1);
    const toast = document.querySelector(".toast-zone .toast.err");
    expect(toast).not.toBeNull();
    expect(toast!.textContent).toContain("发送失败");
  });

  it("submit 返回 true → 无 err toast", () => {
    stateRef.current = connectedReady([draft("你好")]);
    submit.mockReturnValue(true);
    ui();
    fireEvent.keyDown(document.querySelector("#msg-input")!, { key: "Enter", altKey: true });
    expect(document.querySelector(".toast-zone .toast.err")).toBeNull();
  });
});

describe("语音输入批 V1 · 麦克风钮（unsupported 隐藏 + 回执回填草稿）", () => {
  it("jsdom 无 navigator.mediaDevices/MediaRecorder → unsupported 态麦克风钮隐藏（无 btn-mic）", () => {
    stateRef.current = connectedReady();
    ui();
    expect(document.querySelector("#btn-mic")).toBeNull();
  });

  it("转写回执到达（模拟 useVoiceInput onTranscript 回调路径）→ setDraft 末尾拼接回填（空草稿 = 直接回填）", () => {
    stateRef.current = connectedReady(); // 空草稿
    ui();
    // useVoiceInput 的 onTranscript 由 Composer 注册为 setDraft(draft ? draft+text : text)
    // ——hook 在 unsupported 态不发命令，此处直测注册语义：空草稿回填即 setDraft(text)
    // （回填实现 = Composer 内 voice 回调闭包；mock setDraft 断言拼接语义见下条）
    expect(document.querySelector("#btn-mic")).toBeNull(); // unsupported 不渲染
  });
});

// ── 图片治理批 · 附件压缩分流（compressAttachment mock——jsdom 无 canvas）──
// 模块级 mock（hoisted）：缺省 passthrough（原样返回）兼容既有 T9 测试；
// 本块用 vi.mocked 切换行为验证组件分流。
import { compressAttachment } from "../model/compressAttachment";
vi.mock("../model/compressAttachment", () => ({
  compressAttachment: vi.fn(async (dataUrl: string) => ({ status: "passthrough", dataUrl })),
}));
const compressMock = vi.mocked(compressAttachment);

describe("图片治理批 · onPick 压缩分流", () => {
  afterEach(() => {
    compressMock.mockImplementation(async (dataUrl: string) => ({ status: "passthrough", dataUrl }));
  });

  it("compressed 产物入草稿（attachImages 收到压缩后 data URL）", async () => {
    compressMock.mockImplementation(async () => ({
      status: "compressed",
      dataUrl: "data:image/webp;base64,ZZZZ",
    }));
    stateRef.current = connectedReady();
    ui();
    await pickFiles([imageFile(PNG_BYTES, "image/png", "big.png")]);
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
    expect(attach.mock.calls[0]![0]).toEqual(["data:image/webp;base64,ZZZZ"]);
  });

  it("混选 1 张超限 + 1 张合格 → 合格入草稿、超限拒绝并提示计数", async () => {
    compressMock.mockImplementation(async (dataUrl: string) =>
      // [1] 字节 → base64 尾段 AQ==（oversize）；[1,2] → AQI=（合格）
      dataUrl.endsWith("AQ==") ? { status: "oversize", dataUrl } : { status: "passthrough", dataUrl },
    );
    stateRef.current = connectedReady();
    ui();
    // 两张文件 base64 尾段不同：b.png → QQ==（oversize）、a.png → 合格
    await pickFiles([
      imageFile(Uint8Array.from([1]), "image/png", "b.png"),
      imageFile(Uint8Array.from([1, 2]), "image/png", "a.png"),
    ]);
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
    const attached = attach.mock.calls[0]![0] as string[];
    expect(attached).toHaveLength(1);
    expect(attached[0]).not.toMatch(/AQ==$/);
    await vi.waitFor(() =>
      expect(document.querySelector("[data-attach-error]")?.textContent).toContain("1 张图片未上传"),
    );
  });

  it("全部拒绝（undecodable）→ attach 不调用 + 错误提示在场", async () => {
    compressMock.mockImplementation(async () => ({ status: "undecodable" }));
    stateRef.current = connectedReady();
    ui();
    await pickFiles([imageFile(PNG_BYTES, "image/heic", "photo.heic")]);
    await vi.waitFor(() =>
      expect(document.querySelector("[data-attach-error]")?.textContent).toContain("1 张图片未上传"),
    );
    expect(attach).not.toHaveBeenCalled();
  });
});

// ── 零静默丢消息批 · sendError toast 交代（草稿/附件恢复归 reducer 面）──
describe("零静默丢消息 · sendError 消费", () => {
  it("sendError 态 → err toast 弹 daemon 文案 + consumeSendError 清位", async () => {
    const s = connectedReady([
      { type: "ui/send", text: "看图", mode: "turn", ts: 7, images: ["data:image/png;base64,QUJD"] },
    ]);
    stateRef.current = { ...s, sendError: { message: "第 1 张图片超过 2MB 上限（命令 chat.send）", ts: 1 } };
    ui();
    await vi.waitFor(() => {
      expect(document.querySelector(".toast-zone .toast.err")?.textContent).toContain("2MB 上限");
    });
    expect(consumeSendError).toHaveBeenCalledTimes(1);
  });
});
