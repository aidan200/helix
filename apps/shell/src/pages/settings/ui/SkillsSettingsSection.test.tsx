// @vitest-environment jsdom
/**
 * settings skills 分区组件测试（单源管理裁决批；AgentPage.test 先例：
 * vi.mock SessionContext，帧注入 = 捕获的订阅回调直接回放）。
 *
 * 机械判据：
 * ① 进分区拉取：mount → agent.config.list 一次；list.result 双块 →
 *    只渲染 user 源技能行（builtin 不进管理面）；双 kind 启停位徽标
 *    （禁用位 = hud-chip-off）；
 * ② 空态：无 user 技能 → 空态引导文案（目录指引）；
 * ③ 正文 md 渲染流：点查看 → agent.skill_content.get({name}) → 回执
 *    （SKILL.md 全文含 frontmatter）→ frontmatter 剥离 + 文档元素渲染
 *    （h2 标题/代码块 .md-code；文档语义无 breaks）+ 再点收起；
 * ④ 纯函数：stripFrontmatter（无 frontmatter 原样/有则剥离）+
 *    mergeUserSkillRows（双块按名合并、sub 独有行兜底）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { AgentConfigListResultPayload, EventEnvelope } from "@helix/protocol";
import { PROTOCOL_VERSION } from "@helix/protocol";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { I18nProvider } from "@/shared/i18n";
import { stripFrontmatter, mergeUserSkillRows } from "./SkillsSettingsSection";

vi.mock("@/entities/session/SessionContext", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/entities/session/SessionContext")>();
  // sendAgentConfigList 模块级稳定引用（effect deps 稳定——mock 每渲染新闭包会致重拉风暴）
  const stableSendList = () => {
    mock.sentList += 1;
    return true;
  };
  return {
    ...orig,
    useSession: () => ({
      sendAgentConfigList: stableSendList,
      sendAgentSkillContentGet: (call: { name: string }) => {
        mock.sentContentGet.push(call.name);
        return mock.contentGetOk;
      },
      sendAgentSkillCreate: (call: { content: string }) => {
        mock.sentCreate.push(call.content);
        return mock.createSendOk;
      },
      sendAgentSkillRemove: (call: { name: string }) => {
        mock.sentRemove.push(call.name);
        return mock.removeSendOk;
      },
      subscribeAgentConfigFrames: (listener: (frame: EventEnvelope) => void) => {
        mock.listener = listener;
        return () => {};
      },
    }),
  };
});

const mock = vi.hoisted(() => ({
  sentList: 0,
  sentContentGet: [] as string[],
  sentCreate: [] as string[],
  /** skills 删除批：删除命令发送面。 */
  sentRemove: [] as string[],
  /** remove 命令 send 开关（send false 在途不置）。 */
  removeSendOk: true,
  /** create 命令 send 开关（code-review H10：send false 在途不置）——缺省 true。 */
  createSendOk: true,
  /** content.get 命令 send 开关（code-review M：onToggleContent 在途不置）。 */
  contentGetOk: true,
  listener: ((_frame: EventEnvelope) => {}) as (frame: EventEnvelope) => void,
}));

import SkillsSettingsSection from "./SkillsSettingsSection";

// jsdom navigator.language 默认 en-US：钉 zh-CN（产品断言语言，SettingsPage.test 同款）
localStorage.setItem("helix-lang", "zh-CN");

afterEach(() => {
  cleanup();
  mock.sentList = 0;
  mock.sentContentGet = [];
  mock.sentCreate = [];
  mock.sentRemove = [];
  mock.createSendOk = true;
  mock.contentGetOk = true;
  mock.removeSendOk = true;
});

const listPayload: AgentConfigListResultPayload = {
  profiles: [
    {
      profileKind: "main-session",
      tools: [],
      skills: [
        { name: "hello-skill", description: "问候技能", filePath: "/home/dev/.helix/skills/hello-skill/SKILL.md", source: "user", audience: "agent", enabled: true },
        { name: "deploy-helper", description: "部署向导", filePath: "/home/dev/.helix/skills/deploy-helper/SKILL.md", source: "user", audience: "agent", enabled: false },
        { name: "web-access", description: "联网操作指引", filePath: "/daemon/resources/skills/agent/web-access/SKILL.md", source: "builtin", audience: "agent", enabled: true },
      ],
      diagnostics: [],
      model: null,
      thinkingLevel: null,
    },
    {
      profileKind: "subagent-worker",
      tools: [],
      skills: [
        { name: "hello-skill", description: "问候技能", filePath: "/home/dev/.helix/skills/hello-skill/SKILL.md", source: "user", audience: "agent", enabled: true },
        { name: "deploy-helper", description: "部署向导", filePath: "/home/dev/.helix/skills/deploy-helper/SKILL.md", source: "user", audience: "agent", enabled: true },
      ],
      diagnostics: [],
      model: null,
      thinkingLevel: null,
    },
  ],
};

function frameOf(type: string, payload: unknown): EventEnvelope {
  return { v: PROTOCOL_VERSION, sessionId: "__system__", channel: "agent", type, ts: 1, payload } as EventEnvelope;
}

function mount() {
  return render(
    <I18nProvider>
      <SkillsSettingsSection />
    </I18nProvider>,
  );
}

describe("SkillsSettingsSection（settings skills 分区）", () => {
  it("① 进分区拉取：list 一次 → 仅 user 源行渲染（builtin 不进管理面）+ 双 kind 启停徽标", async () => {
    mount();
    expect(mock.sentList).toBe(1);

    mock.listener(frameOf("agent.config.list.result", listPayload));

    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-skill-row="deploy-helper"]')).not.toBeNull();
    // builtin 层不可管理不展示
    expect(document.querySelector('[data-skill-row="web-access"]')).toBeNull();
    // 双 kind 启停徽标：main 禁用 deploy-helper → hud-chip-off；sub 启用无弱化
    const deployEntry = document.querySelector('[data-skill-entry="deploy-helper"]')!;
    const chips = deployEntry.querySelectorAll(".hud-chip");
    expect(chips.length).toBe(2);
    expect(chips[0]!.className).toContain("hud-chip-off");
    expect(chips[0]!.textContent).toContain("已禁用");
    expect(chips[1]!.className).not.toContain("hud-chip-off");
  });

  it("② 空态：无 user 技能 → 引导文案", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", { profiles: [{ ...listPayload.profiles[0]!, skills: [] }] }));
    await waitFor(() => {
      expect(document.querySelector("[data-skills-empty]")).not.toBeNull();
    });
    expect(document.querySelector("[data-skills-empty]")!.textContent).toContain("~/.helix/skills");
  });

  it("③ 正文 md 渲染流：查看 → skill_content.get → frontmatter 剥离 + 文档元素渲染 + 收起", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    expect(mock.sentContentGet).toEqual(["hello-skill"]);

    mock.listener(
      frameOf("agent.skill_content.get.result", {
        name: "hello-skill",
        filePath: "/home/dev/.helix/skills/hello-skill/SKILL.md",
        content: "---\nname: hello-skill\ndescription: 问候技能\n---\n\n## 使用指南\n\n正文段落。\n\n```bash\necho hi\n```\n",
      }),
    );

    await waitFor(() => {
      expect(document.querySelector("[data-skill-doc]")).not.toBeNull();
    });
    const doc = document.querySelector("[data-skill-doc]")!;
    // frontmatter 剥离（yaml 头不渲染）
    expect(doc.textContent).not.toContain("name: hello-skill");
    // md 文档元素：h2 标题 + 代码块卡（全局 .md-code）
    expect(doc.querySelector("h2")!.textContent).toBe("使用指南");
    expect(doc.querySelector(".md-code")).not.toBeNull();
    expect(doc.querySelector(".md-code pre")!.textContent).toContain("echo hi");

    // 收起
    fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    expect(document.querySelector("[data-skill-doc]")).toBeNull();
  });
});

describe("stripFrontmatter / mergeUserSkillRows（纯函数）", () => {
  it("④a stripFrontmatter：frontmatter 块剥离；无块原样；CRLF 归一", () => {
    expect(stripFrontmatter("---\nname: a\n---\n\n正文")).toBe("正文");
    expect(stripFrontmatter("## 直接正文")).toBe("## 直接正文");
    expect(stripFrontmatter("---\r\nname: a\r\n---\r\n\r\n正文")).toBe("正文");
    // 无闭合块（残缺）→ 原样不误剥
    expect(stripFrontmatter("---\nname: a\n\n正文")).toBe("---\nname: a\n\n正文");
  });

  it("④b mergeUserSkillRows：双块按名合并 + sub 独有行兜底 + builtin 剔除", () => {
    const rows = mergeUserSkillRows(listPayload);
    expect(rows.map((r) => r.name).sort()).toEqual(["deploy-helper", "hello-skill"]);
    const deploy = rows.find((r) => r.name === "deploy-helper")!;
    expect(deploy.enabledMain).toBe(false);
    expect(deploy.enabledSub).toBe(true);
    // sub 独有行兜底（main 缺行 → 保守报禁（TR-125 user 技能显式启用制，
    // W3 #2.32：缺省回落 true 会误报「启用」）+ 描述取自 sub）
    const subOnly = mergeUserSkillRows({
      profiles: [
        { ...listPayload.profiles[0]!, skills: [] },
        listPayload.profiles[1]!,
      ],
    });
    expect(subOnly.find((r) => r.name === "hello-skill")!.enabledMain).toBe(false);
  });
});

describe("SkillsSettingsSection 添加表单（skills 添加批：两渠道创建流）", () => {
  it("⑤ 表单渠道：三字段 → 拼装 frontmatter 全文发送 → applied 回执 → 表单收起 + 重拉 list", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector("[data-skills-add-toggle]")!);
    const form = document.querySelector("[data-skills-form]")!;
    expect(form).not.toBeNull();

    fireEvent.change(document.querySelector("[data-skills-name]")!, { target: { value: "my-skill" } });
    fireEvent.change(document.querySelector("[data-skills-desc]")!, { target: { value: "测试技能" } });
    fireEvent.change(document.querySelector("[data-skills-body]")!, { target: { value: "## 正文\n\n内容。" } });
    fireEvent.click(document.querySelector("[data-skills-submit]")!);

    // 拼装全文：frontmatter（description 双引号安全）+ 正文
    expect(mock.sentCreate).toEqual(['---\nname: my-skill\ndescription: "测试技能"\n---\n\n## 正文\n\n内容。\n']);
    const listCalls = mock.sentList;
    mock.listener(frameOf("agent.skill.create.result", { status: "applied", name: "my-skill" }));
    await waitFor(() => {
      expect(mock.sentList).toBe(listCalls + 1); // applied → 重拉清单收口
    });
    await waitFor(() => {
      expect(document.querySelector("[data-skills-form]")).toBeNull(); // 表单收起
    });
  });

  it("⑥ 文件渠道：导入 SKILL.md 原文填充 → 原样发送；skipped(already-exists) → 行内错误不收表单", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector("[data-skills-add-toggle]")!);
    fireEvent.click(document.querySelector('[data-skills-mode-tab="file"]')!);
    const raw = "---\nname: imported\ndescription: 导入技能\n---\n\n正文";
    const file = new File([raw], "imported.md", { type: "text/markdown" });
    fireEvent.change(document.querySelector("[data-skills-file]")!, { target: { files: [file] } });
    await waitFor(() => {
      expect((document.querySelector("[data-skills-file-name]") as HTMLElement | null)?.textContent).toContain("imported.md");
    });

    fireEvent.click(document.querySelector("[data-skills-submit]")!);
    expect(mock.sentCreate).toEqual([raw]); // 原文直发（前端零解析）

    mock.listener(frameOf("agent.skill.create.result", { status: "skipped", reason: "already-exists" }));
    await waitFor(() => {
      expect((document.querySelector("[data-skills-form-error]") as HTMLElement | null)?.textContent).toContain("已存在");
    });
    expect(document.querySelector("[data-skills-form]")).not.toBeNull(); // skipped 不收表单（可修正重试）
  });

  it("⑦ 未知 reason 码 → 回落 generic 文案透传 reason（不渲染裸 i18n key，code-review 低危）", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector("[data-skills-add-toggle]")!);
    fireEvent.change(document.querySelector("[data-skills-name]")!, { target: { value: "my-skill" } });
    fireEvent.change(document.querySelector("[data-skills-desc]")!, { target: { value: "测试技能" } });
    fireEvent.change(document.querySelector("[data-skills-body]")!, { target: { value: "## 正文" } });
    fireEvent.click(document.querySelector("[data-skills-submit]")!);

    // daemon 新增/异常 reason 值：不在 createFail 词条集内 → generic 文案带 reason 可诊断
    mock.listener(frameOf("agent.skill.create.result", { status: "skipped", reason: "future-new-code" }));
    await waitFor(() => {
      const err = (document.querySelector("[data-skills-form-error]") as HTMLElement | null)?.textContent ?? "";
      expect(err).toContain("future-new-code");
      expect(err).not.toContain("createFail"); // 不渲染裸 key
    });
    expect(document.querySelector("[data-skills-form]")).not.toBeNull(); // 不收表单（可修正重试）
  });
});

describe("M10 批①：协议层失败回执（connection.error）清在途 + 行内错误交代", () => {
  it("创建在途收 connection.error → addPending 清（提交钮复用）+ 表单错误交代", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector("[data-skills-add-toggle]")!);
    fireEvent.change(document.querySelector("[data-skills-name]")!, { target: { value: "my-skill" } });
    fireEvent.change(document.querySelector("[data-skills-desc]")!, { target: { value: "测试技能" } });
    fireEvent.change(document.querySelector("[data-skills-body]")!, { target: { value: "## 正文" } });
    fireEvent.click(document.querySelector("[data-skills-submit]")!);
    expect(mock.sentCreate.length).toBe(1);
    // 在途：提交钮 disabled（addPending）
    expect((document.querySelector("[data-skills-submit]") as HTMLButtonElement).disabled).toBe(true);

    // daemon commandError 走 connection.error（无 skill.create.result 帧）
    act(() => {
      mock.listener(frameOf("connection.error", { code: "skill.invalid", message: "frontmatter 解析失败" }));
    });
    // 在途清：提交钮不再永久 disabled + 行内错误交代（表单不收，可修正重试）
    expect((document.querySelector("[data-skills-submit]") as HTMLButtonElement).disabled).toBe(false);
    expect((document.querySelector("[data-skills-form-error]") as HTMLElement | null)?.textContent).toContain("frontmatter 解析失败");
    expect(document.querySelector("[data-skills-form]")).not.toBeNull();
  });

  it("正文懒查询在途收 connection.error → pending 清（查看钮复用）+ 错误面交代；重试重发", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    expect(mock.sentContentGet).toEqual(["hello-skill"]);
    // 在途：查看钮 disabled
    expect((document.querySelector('[data-skill-content-toggle="hello-skill"]') as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      mock.listener(frameOf("connection.error", { code: "skill.not_found", message: "技能不存在" }));
    });
    // pending 清：钮复用 + 错误面（非永久 loading）
    const toggle = document.querySelector('[data-skill-content-toggle="hello-skill"]') as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(document.querySelector("[data-skill-content-error]")?.textContent).toContain("技能不存在");
    expect(document.querySelector('[role="status"]')).toBeNull();

    // 重试：收起 → 再查看 = 重发（错误面随重开清）
    fireEvent.click(toggle);
    expect(document.querySelector("[data-skill-content-error]")).toBeNull(); // 面板收起
    fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    expect(mock.sentContentGet).toEqual(["hello-skill", "hello-skill"]);
    expect(document.querySelector("[data-skill-content-error]")).toBeNull();
  });

  it("单飞门控：无在途时 connection.error 不消费（无错误面、无状态扰动）", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });
    act(() => {
      mock.listener(frameOf("connection.error", { code: "task.not_found", message: "job 不存在" }));
    });
    expect(document.querySelector("[data-skill-content-error]")).toBeNull();
    expect(document.querySelector("[data-skills-form-error]")).toBeNull();
    // 查看钮仍可用（未被误清/误锁）
    expect((document.querySelector('[data-skill-content-toggle="hello-skill"]') as HTMLButtonElement).disabled).toBe(false);
  });
});

// ── code-review H10：send 返回值消费——send false（断线窗口）不得永锁
//    addPending（提交钮永久 disabled 且零反馈）。──
describe("code-review H10：send false → addPending 不置 + 行内交代（不永锁）", () => {
  it("submitCreate send false → 提交钮不锁 + 表单错误交代", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector("[data-skills-add-toggle]")!);
    fireEvent.change(document.querySelector("[data-skills-name]")!, { target: { value: "my-skill" } });
    fireEvent.change(document.querySelector("[data-skills-desc]")!, { target: { value: "描述" } });
    fireEvent.change(document.querySelector("[data-skills-body]")!, { target: { value: "## 正文" } });
    mock.createSendOk = false; // 断线窗口：create 命令未发出
    fireEvent.click(document.querySelector("[data-skills-submit]")!);
    expect(mock.sentCreate.length).toBe(1);
    // 未发出 → 不置 addPending（钮不锁，可重提）+ 行内错误交代
    expect((document.querySelector("[data-skills-submit]") as HTMLButtonElement).disabled).toBe(false);
    expect((document.querySelector("[data-skills-form-error]") as HTMLElement | null)?.textContent).toContain("未连接");
  });
});

describe("code-review M（TR-168）：onToggleContent send false → pending 不置 + 错误面交代（查看钮不永锁）", () => {
  it("懒查询未发出 → 查看钮立即可用 + 正文区错误交代", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-row="hello-skill"]')).not.toBeNull();
    });

    mock.contentGetOk = false; // 断线窗口：content.get 未发出
    fireEvent.click(document.querySelector('[data-skill-content-toggle="hello-skill"]')!);
    expect(mock.sentContentGet).toEqual(["hello-skill"]);
    // 未发出 → 不置 pending（钮不锁）+ 错误面交代（非永久 loading）
    expect((document.querySelector('[data-skill-content-toggle="hello-skill"]') as HTMLButtonElement).disabled).toBe(false);
    expect((document.querySelector("[data-skill-content-error]") as HTMLElement | null)?.textContent).toContain("未连接");
  });
});

// ── TR-173 源码定式（评审 :173：pending 集镜像 ref 渲染体裸写）──────────
describe("TR-173：pending 集镜像 ref 翻转走 markPending 包装（禁渲染体裸写）", () => {
  it("pendingRef 不再在渲染体直写 pending 态；markPending 同点写 ref + setState（eager）", () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "SkillsSettingsSection.tsx"),
      "utf8",
    ).replace(/^\s*\/\/.*$/gm, "");
    // 旧形态：渲染体裸写（并发渲染废弃腿可写陈旧 pending 集 → 单飞门控判据失真）
    expect(src).not.toMatch(/^\s*pendingRef\.current\s*=\s*pending\s*;?\s*$/m);
    expect(src).toMatch(/markPending/);
    expect(src).toMatch(/pendingRef\.current\s*=\s*value/);
  });
});

describe("SkillsSettingsSection 删除流（skills 删除批：两击确认 + 回执收口）", () => {
  it("⑧ 两击确认：首击 armed（danger 红 + 确认删除文案）不发命令；二击发 agent.skill.remove → applied → 清在途 + 重拉 list", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-delete="hello-skill"]')).not.toBeNull();
    });
    const delBtn = document.querySelector('[data-skill-delete="hello-skill"]') as HTMLButtonElement;
    // 首击：armed 态（文案翻转，不发命令）
    act(() => fireEvent.click(delBtn));
    expect(delBtn.textContent).toContain("确认删除");
    expect(mock.sentRemove).toEqual([]);
    // 二击：发命令 + 在途 loading
    act(() => fireEvent.click(delBtn));
    expect(mock.sentRemove).toEqual(["hello-skill"]);
    expect((document.querySelector('[data-skill-delete="hello-skill"]') as HTMLButtonElement).disabled).toBe(true);
    // applied 回执 → 重拉 list + 在途清（钮恢复）
    mock.listener(frameOf("agent.skill.remove.result", { status: "applied", name: "hello-skill" }));
    await waitFor(() => {
      expect(mock.sentList).toBe(2); // 进分区 1 + applied 重拉 1
    });
    expect((document.querySelector('[data-skill-delete="hello-skill"]') as HTMLButtonElement | null)?.disabled ?? false).toBe(false);
  });

  it("⑨ skipped(dir-not-empty) → 行内错误文案；在途清不永锁", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-delete="hello-skill"]')).not.toBeNull();
    });
    act(() => fireEvent.click(document.querySelector('[data-skill-delete="hello-skill"]')!));
    act(() => fireEvent.click(document.querySelector('[data-skill-delete="hello-skill"]')!));
    expect(mock.sentRemove).toEqual(["hello-skill"]);
    mock.listener(frameOf("agent.skill.remove.result", { status: "skipped", reason: "dir-not-empty" }));
    await waitFor(() => {
      expect(document.querySelector("[data-skill-remove-error]")?.textContent).toContain("SKILL.md 以外文件");
    });
    // 不重拉（无变化）+ 在途已清
    expect(mock.sentList).toBe(1);
    expect((document.querySelector('[data-skill-delete="hello-skill"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it("⑩ send false（未连接）：不发命令不清在途 + 行内错误（TR-168 返回值必消费）", async () => {
    mount();
    mock.listener(frameOf("agent.config.list.result", listPayload));
    await waitFor(() => {
      expect(document.querySelector('[data-skill-delete="hello-skill"]')).not.toBeNull();
    });
    mock.removeSendOk = false;
    act(() => fireEvent.click(document.querySelector('[data-skill-delete="hello-skill"]')!));
    act(() => fireEvent.click(document.querySelector('[data-skill-delete="hello-skill"]')!));
    expect(mock.sentRemove).toEqual(["hello-skill"]); // 构造器仍被调（mock 记录）但 send 返回 false
    // 在途不置（钮可再点）+ 行内错误交代
    expect((document.querySelector('[data-skill-delete="hello-skill"]') as HTMLButtonElement).disabled).toBe(false);
    expect(document.querySelector("[data-skill-remove-error]")?.textContent).toContain("未连接 daemon");
  });
});
