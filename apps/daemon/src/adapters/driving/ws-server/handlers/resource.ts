/**
 * agent.config 族命令处理（v0.6 智能体配置页）：handlers/ 落位
 * （接线落 handlers/ 非 events/；model.catalog 全局命令先例）。
 *
 * - agent.config.list → ResourceConfigPort.list 组装 DTO 块 →
 *   agent.config.list.result 点对点结果帧（sendNow 直发发起连接，
 *   TR-AD-21 模式：不经 EventStream 广播）；缺省 payload = 全部 kind
 *   （main-session + subagent-worker 双块，序固定）。
 * - agent.config.set_enabled → 前置校验（kind/resourceType/name/enabled
 *   形状）→ tool/skill 走 setEnabled（ResourceService 自带 unknown-name
 *   skipped 语义）；model 型先经合并目录校验函数 hasModel（ModelService
 *   .setModel 先例，目录外 → skipped/unknown-model 回执）→ setModelSlot /
 *   clearModelSlot（enabled=true 设槽 / false 清槽）→ agent.config.
 *   set_enabled.result 点对点回执；applied 时 agent.config.changed 广播
 *   （EventStream 章印路由，daemon 级全局全连接）。tool/skill 的 applied
 *   落库即发布 resources.changed 触发刷新链（活跃 runtime 直改，单点在
 *   装配侧订阅）。
 *
 * DTO 映射（ResourceConfigBlock → AgentConfigProfileBlock）落本模块
 * （既有拆分后结构裁量：量小内聚族处理，不入 DtoMapper 的领域事件面）。
 * 仍在 driving adapter 内（TR-AD-1 分层不变，零新 port 之外的决策）：
 * 依赖面经 ResourceCommandContext 由 WsServerAdapter 供出。
 *
 * agent-roster 批 additive：读面缺省全量附带只读系统派生三块
 * （system[]：orchestrator 声明全集 / subagent-kg-writer = worker 当前
 * 生效集 + kg-update 恒在 / subagent-code-reviewer = worker 当前生效集
 * − write/edit 恒摘除（D5 第五 kind），后两者随 worker toggle 动态
 * 跟随）；写面对系统派生 kind 非全拒——tool/skill/mcp-server 槽位只读
 * 恒拒（agent.config.read_only，连接保持——前端只读只是表现，后端拒绝
 * 才是事实），model/thinking 槽位可配（normalizeSetEnabled 放行面）。kg-writer 恒在工具名经
 * ctx.kgWriterPinnedTools 注入（SUBAGENT_KG_WRITER_EXTRA_TOOLS 增量
 * 常量单源——driving 不得 import driven，组合根经窄函数面传递，
 * hasModel 先例）；reviewer 摘除面已落独立装配声明（SUBAGENT_CODE_
 * REVIEWER_REMOVED_TOOLS 由 profile 声明直接消费，driving 读面不再
 * 需要——M4⑤ 死注入面已清）。
 */
import type {
  AgentBasePromptGetResultEvent,
  AgentConfigListResultEvent,
  AgentConfigProfileBlock,
  AgentConfigSetEnabledResultEvent,
  AgentConfigSystemBlock,
  AgentSkillContentGetResultEvent,
  AgentSkillCreateResultEvent,
  AgentSkillRemoveResultEvent,
} from "@helix/protocol";
import { PROTOCOL_VERSION, SYSTEM_SESSION_ID } from "@helix/protocol";
import type { McpServerRuntimeState } from "@helix/protocol";
import type { ResourceConfigBlock } from "../../../../application/ports/inbound/ResourceConfigPort";
import type { ProfileKind, ResourceType } from "../../../../application/ports/outbound/ResourceStatePort";
import type { SkillDescriptor } from "../../../../application/ports/outbound/SkillSourcePort";
import type { ResourceCommandContext } from "./context";
import { reportInternalFailure } from "./payload-guards";

/** 命令 payload 校验通过的归一形态。 */
interface SetEnabledInput {
  profileKind: ProfileKind;
  resourceType: ResourceType;
  name: string;
  enabled: boolean;
}

/** set_enabled payload 形状校验（失败 → command.invalid_payload，连接保持）。 */
function normalizeSetEnabled(ctx: ResourceCommandContext, payload: Record<string, unknown>): SetEnabledInput | undefined {
  const { profileKind, resourceType, name, enabled } = payload;
  if (profileKind === "orchestrator" || profileKind === "subagent-kg-writer" || profileKind === "subagent-code-reviewer") {
    if (resourceType !== "model" && resourceType !== "thinking") {
      // 终态：系统派生三 kind 的 skills/tools/mcp 只读（不可选择开关——唯一
      // 与 chat agent 的差异）；行为逻辑同轨（装配/读面同构，差异行独立生效）。
      ctx.commandError(ctx.type, "agent.config.read_only", `payload.profileKind ${profileKind} 为系统派生 kind：仅 model/thinking 槽位可配，tool/skill/mcp-server 只读（写面拒绝）`);
      return undefined;
    }
    // 槽位型放行（校验后续通用段：resourceType/name/enabled 形状）
  } else if (profileKind !== "main-session" && profileKind !== "main-game" && profileKind !== "subagent-worker") {
    // mainAgent 绑定批：main-game 第二可编辑主 kind（与 main-session 同构的
    // 独立配置面）；漏于此处白名单 → agent 页改模型槽位即报 invalid_payload
    ctx.commandError(ctx.type, "command.invalid_payload", "payload.profileKind 应为 \"main-session\" | \"main-game\" | \"subagent-worker\" | \"orchestrator\" | \"subagent-kg-writer\" | \"subagent-code-reviewer\"");
    return undefined;
  }
  if (resourceType !== "tool" && resourceType !== "skill" && resourceType !== "model" && resourceType !== "thinking" && resourceType !== "mcp-server") {
    ctx.commandError(ctx.type, "command.invalid_payload", "payload.resourceType 应为 \"tool\" | \"skill\" | \"model\" | \"thinking\" | \"mcp-server\"");
    return undefined;
  }
  if (typeof name !== "string" || name.trim() === "") {
    ctx.commandError(ctx.type, "command.invalid_payload", "payload.name 应为非空 string（model 型 = \"provider/model-id\"；thinking 型 = 档位字符串；mcp-server 型 = server 名）");
    return undefined;
  }
  if (typeof enabled !== "boolean") {
    ctx.commandError(ctx.type, "command.invalid_payload", "payload.enabled 应为 boolean（model/thinking 型 = set/clear 槽位判别位）");
    return undefined;
  }
  return { profileKind, resourceType, name, enabled };
}

/** ResourceConfigBlock（domain 面）→ AgentConfigProfileBlock（协议 DTO）：model/thinkingLevel undefined → null。 */
function toProfileBlockDto(block: ResourceConfigBlock): AgentConfigProfileBlock {
  return {
    // R7：ProfileKind 扩四值后此处仅可编辑 kind 经过（kg-writer 走 system 块），
    // 调用面恒 [main, sub]——收窄断言安全
    profileKind: block.profileKind as AgentConfigProfileBlock["profileKind"],
    tools: block.tools.map((t) => ({ ...t })),
    // server 级配置面批：server 行透传（state 宽 string → 协议联合，
    // statusDtoOf 同构桥接；缺省不携带保持旧客户端零感知）
    ...(block.mcpServers !== undefined && block.mcpServers.length > 0
      ? { mcpServers: block.mcpServers.map((s) => ({ ...s, state: s.state as McpServerRuntimeState })) }
      : {}),
    skills: block.skills.map((s) => ({ ...s })),
    diagnostics: block.diagnostics.map((d) => ({ ...d })),
    model: block.model ?? null,
    thinkingLevel: block.thinkingLevel ?? null,
  };
}

/**
 * 系统三块读面（与可配块同构——行带 enabled 位，写面只读）：
 * - 行透传自身 kind 清单（tools/skills/mcpServers 全带 enabled 位——生效集
 *   与 chat agent 同一装配逻辑，差异行独立生效；用户不可开关，仅展示状态）；
 * - kg-writer 附 pinnedTools 徽标面、reviewer 声明面已减 write/edit（声明
 *   单源；derivedFrom 派生展示已撤——独立装配）。
 * M4⑤：独立装配终态后 main/worker/removedTools 三参零引用（死参）已删——
 * 各系统块只读自身 kind 块 + pinnedTools 徽标面。
 */
function toSystemBlocksDto(
  orch: ResourceConfigBlock,
  kgw: ResourceConfigBlock,
  reviewer: ResourceConfigBlock,
  pinnedTools: readonly string[],
): readonly AgentConfigSystemBlock[] {
  // tools 行透传：带 enabled 位（与可配块 toProfileBlockDto 同构；独立装配
  // 终态——不再从 worker 生效集派生，各块读自身 catalog + 差异行）
  const toolRows = (block: ResourceConfigBlock) => block.tools.map((t) => ({ name: t.name, snippet: t.snippet, enabled: t.enabled }));
  const skillRows = (block: ResourceConfigBlock) =>
    block.skills.map((s) => ({ name: s.name, description: s.description, filePath: s.filePath, source: s.source, audience: s.audience, enabled: s.enabled }));
  const mcpRows = (block: ResourceConfigBlock) =>
    block.mcpServers !== undefined && block.mcpServers.length > 0
      ? { mcpServers: block.mcpServers.map((s) => ({ ...s, state: s.state as McpServerRuntimeState })) }
      : {};
  return [
    {
      profileKind: "orchestrator",
      tools: toolRows(orch),
      skills: skillRows(orch),
      ...mcpRows(orch),
      // R7 系统槽位：独立配置，未配跟随全局（不联动 worker）
      model: orch.model ?? null,
      thinkingLevel: orch.thinkingLevel ?? null,
    },
    {
      profileKind: "subagent-kg-writer",
      tools: toolRows(kgw),
      skills: skillRows(kgw),
      ...mcpRows(kgw),
      pinnedTools: [...pinnedTools],
      // R7：kg-writer 独立槽位（工具集声明面单源；模型/推理不联动）
      model: kgw.model ?? null,
      thinkingLevel: kgw.thinkingLevel ?? null,
    },
    {
      profileKind: "subagent-code-reviewer",
      tools: toolRows(reviewer),
      skills: skillRows(reviewer),
      ...mcpRows(reviewer),
      // D5：reviewer 独立槽位（声明面已减 write/edit——职责语义；
      // 模型/推理不联动）
      model: reviewer.model ?? null,
      thinkingLevel: reviewer.thinkingLevel ?? null,
    },
  ];
}

/** agent.config.list（全局读面）：agent.config.list.result 点对点回执。 */
export function handleAgentConfigList(ctx: ResourceCommandContext): void {
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const kind = ctx.payload.profileKind;
  if (
    kind !== undefined &&
    kind !== "main-session" &&
    kind !== "main-game" && // mainAgent 绑定批：第二可编辑主 kind
    kind !== "subagent-worker"
  ) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.profileKind 应为 \"main-session\" | \"main-game\" | \"subagent-worker\"（只读系统 kind 随缺省全量下发）");
  }
  // 单 kind：单块回执（过滤请求面向可编辑 kind——system 只读块不携带）
  if (kind !== undefined) {
    void ctx.resource.list(kind)
      .then((block) => {
        const frame: AgentConfigListResultEvent = {
          v: PROTOCOL_VERSION,
          sessionId: SYSTEM_SESSION_ID,
          channel: "agent",
          type: "agent.config.list.result",
          payload: { profiles: [toProfileBlockDto(block)] },
        };
        ctx.sendNow(sender, frame);
      })
      .catch((err) => reportInternalFailure(ctx, err, "配置读面组装失败"));
    return;
  }
  // 缺省 = 全部可编辑 kind（序固定 main/sub）+ 只读系统三块（编排归位批：
  // orchestrator 归位系统区；任务派生 worker 回归 subagent-worker 同 kind
  // 同配置面——task-worker 已撤）
  void (async () => {
    const kinds: readonly ProfileKind[] = ["main-session", "main-game", "subagent-worker", "orchestrator", "subagent-kg-writer", "subagent-code-reviewer"];
    const blocks = await Promise.all(kinds.map((k) => ctx.resource.list(k)));
    const [main, game, sub, orch, kgw, reviewer] = [blocks[0]!, blocks[1]!, blocks[2]!, blocks[3]!, blocks[4]!, blocks[5]!];
    // 同轨批：系统块读面同构——kg-writer/reviewer 自身 kind 清单（技能只读
    // 启停面 + mcpServers 行），不再从 worker 生效集派生
    const frame: AgentConfigListResultEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID, // 全局命令：会话无关（model.catalog.result 同构）
      channel: "agent",
      type: "agent.config.list.result",
      payload: {
        profiles: [main, game, sub].map(toProfileBlockDto),
        system: toSystemBlocksDto(orch, kgw, reviewer, ctx.kgWriterPinnedTools),
      },
    };
    ctx.sendNow(sender, frame);
  })().catch((err) => reportInternalFailure(ctx, err, "配置读面组装失败"));
}

/** agent.base_prompt.get 合法 kind（五值全可读——含系统派生三 kind；写面只读≠读面拒绝）。 */
const BASE_PROMPT_KINDS = ["main-session", "main-game", "subagent-worker", "orchestrator", "subagent-kg-writer", "subagent-code-reviewer"] as const;

/**
 * agent.base_prompt.get（base prompt 批）：base 段系统提示词懒查询读面。
 * base 段 = profile 静态声明 prompt（三段组装第①段），经 ctx.basePrompts
 * 窄数据面取回（组合根从四 profile systemPrompt 单源注入）；未知 kind →
 * command.invalid_payload（连接保持）。点对点回执（TR-AD-21 模式，同
 * agent.config.list.result）。
 */
export function handleAgentBasePromptGet(ctx: ResourceCommandContext): void {
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const kind = ctx.payload.profileKind;
  if (typeof kind !== "string" || !(BASE_PROMPT_KINDS as readonly string[]).includes(kind)) {
    return ctx.commandError(ctx.type, "command.invalid_payload", `payload.profileKind 应为 "main-session" | "main-game" | "subagent-worker" | "orchestrator" | "subagent-kg-writer" | "subagent-code-reviewer"`);
  }
  const basePrompt = ctx.basePrompts[kind];
  if (basePrompt === undefined) {
    // 组合根未注入该 kind（防御位——正常路径五 kind 全注入）
    return ctx.commandError(ctx.type, "command.invalid_payload", `base 段提示词读面未装配：${kind}`);
  }
  const frame: AgentBasePromptGetResultEvent = {
    v: PROTOCOL_VERSION,
    sessionId: SYSTEM_SESSION_ID, // 全局命令：会话无关（agent.config.list.result 同构）
    channel: "agent",
    type: "agent.base_prompt.get.result",
    payload: { profileKind: kind as (typeof BASE_PROMPT_KINDS)[number], basePrompt },
  };
  ctx.sendNow(sender, frame);
}

/**
 * agent.skill_content.get（skill-content 批）：skill 正文（SKILL.md 全文）
 * 懒查询读面——静态大体量数据走独立懒查询（base_prompt.get 同款判据，
 * TR-68），不塞进 agent.config.list.result。按技能名取（三源全集唯一名；
 * agent.config.list skills 行同源）。未知名/读取失败 →
 * command.invalid_payload（连接保持）。点对点回执。
 */
export function handleAgentSkillContentGet(ctx: ResourceCommandContext): void {
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const name = ctx.payload.name;
  if (typeof name !== "string" || name.length === 0) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.name 应为非空技能名字符串");
  }
  ctx
    .skillContentOf(name)
    .then((hit) => {
      if (hit === undefined) {
        return ctx.commandError(ctx.type, "command.invalid_payload", `未知技能名或正文不可读：${name}`);
      }
      const frame: AgentSkillContentGetResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID, // 全局命令：会话无关（agent.config.list.result 同构）
        channel: "agent",
        type: "agent.skill_content.get.result",
        payload: { name, filePath: hit.filePath, content: hit.content },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err, "skill 正文读面失败"));
}

/**
 * agent.skill.create（skills 添加批）：用户级技能创建写面——入参 = SKILL.md
 * 全文（两渠道统一：页面表单拼装 / 文件导入原文），daemon 权威解析校验
 *（name 安全 / description 非空 / 同名不存在）→ 落盘 ~/.helix/skills/<name>/。
 * skipped 不落盘（invalid-name / missing-description / already-exists /
 * bad-frontmatter 四因码回执）。applied 无广播——扫描现拍，前端重拉
 * agent.config.list 即见。未装配（stub rig）→ skipped 防御。点对点回执。
 */
export function handleAgentSkillCreate(ctx: ResourceCommandContext): void {
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const content = ctx.payload.content;
  if (typeof content !== "string" || content.length === 0) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.content 应为非空 SKILL.md 全文字符串（含 frontmatter）");
  }
  const create = ctx.skillCreateOf;
  if (create === undefined) {
    const frame: AgentSkillCreateResultEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "agent",
      type: "agent.skill.create.result",
      payload: { status: "skipped", reason: "bad-frontmatter" },
    };
    ctx.sendNow(sender, frame);
    return;
  }
  create(content)
    .then((outcome) => {
      const frame: AgentSkillCreateResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID, // 全局命令：会话无关（agent.config.list.result 同构）
        channel: "agent",
        type: "agent.skill.create.result",
        payload:
          outcome.status === "applied"
            ? { status: "applied", name: outcome.name }
            : { status: "skipped", reason: outcome.reason },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err, "skill 创建写面失败"));
}

/**
 * agent.skill.remove（skills 删除批）：用户级技能删除写面——按名删
 *（daemon 权威校验：仅 user 层可删 / 扫描全集内存在 / 名字安全），applied
 * 后同步清六 kind 启停差异行（脏行不残留）。skipped 四因码：not-found /
 * builtin-immutable / invalid-name / dir-not-empty。applied 无广播——扫描
 * 现拍，前端重拉 agent.config.list 即见。未装配（stub rig）→ skipped 防御。
 * 点对点回执。
 */
export function handleAgentSkillRemove(ctx: ResourceCommandContext): void {
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const name = ctx.payload.name;
  if (typeof name !== "string" || name.length === 0) {
    return ctx.commandError(ctx.type, "command.invalid_payload", "payload.name 应为非空技能名字符串");
  }
  const remove = ctx.skillRemoveOf;
  if (remove === undefined) {
    const frame: AgentSkillRemoveResultEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "agent",
      type: "agent.skill.remove.result",
      payload: { status: "skipped", reason: "not-found" },
    };
    ctx.sendNow(sender, frame);
    return;
  }
  remove(name)
    .then(async (outcome) => {
      // applied 后同步清启停差异行（未注入清理面 = 跳过；清理失败不回滚
      // 删除——目录已删是事实源，脏行待下次 toggle 自然收敛）
      if (outcome.status === "applied" && ctx.skillStateCleanupOf !== undefined) {
        try {
          await ctx.skillStateCleanupOf(name);
        } catch {
          /* 差异行清理失败不阻塞回执 */
        }
      }
      const frame: AgentSkillRemoveResultEvent = {
        v: PROTOCOL_VERSION,
        sessionId: SYSTEM_SESSION_ID, // 全局命令：会话无关（agent.skill.create 同构）
        channel: "agent",
        type: "agent.skill.remove.result",
        payload:
          outcome.status === "applied"
            ? { status: "applied", name: outcome.name }
            : { status: "skipped", reason: outcome.reason },
      };
      ctx.sendNow(sender, frame);
    })
    .catch((err) => reportInternalFailure(ctx, err, "skill 删除写面失败"));
}

/** agent.config.set_enabled（全局写面）：四路径回执 + applied 广播。 */
export function handleAgentConfigSetEnabled(ctx: ResourceCommandContext): void {
  const sender = ctx.ws.data.sender ?? ctx.rawSender();
  const input = normalizeSetEnabled(ctx, ctx.payload);
  if (input === undefined) return;
  const { profileKind, resourceType, name, enabled } = input;

  const run = async (): Promise<void> => {
    let outcome: { status: "applied" } | { status: "skipped"; reason: string };
    /** 广播载荷 name：tools/skills = 资源名；model/thinking = 槽位值或 null（clear）。 */
    let changedName: string | null = null;
    if (resourceType === "model") {
      if (enabled) {
        // set 槽位：先经合并目录校验（ModelService.setModel 先例；hasModel
        // 同步读面零网络）。目录外 → skipped/unknown-model，不落库不广播。
        if (!ctx.hasModel(name)) {
          outcome = { status: "skipped", reason: "unknown-model" };
        } else {
          await ctx.resource.setModelSlot(profileKind, name);
          outcome = { status: "applied" };
          changedName = name;
        }
      } else {
        await ctx.resource.clearModelSlot(profileKind);
        outcome = { status: "applied" };
        changedName = null; // clear：广播 name = null
      }
    } else if (resourceType === "thinking") {
      // thinking 槽位（v0.11 补登，AD-6）：同 model 槽位语义（set/clear），
      // 但零前置校验——helix 不做档位校验（字符串透传，SoT 在 pi-ai，AD-2）
      if (enabled) {
        await ctx.resource.setThinkingSlot(profileKind, name);
        outcome = { status: "applied" };
        changedName = name;
      } else {
        await ctx.resource.clearThinkingSlot(profileKind);
        outcome = { status: "applied" };
        changedName = null;
      }
    } else {
      // tool/skill：ResourceService.setEnabled 自带全集校验（unknown-name skipped）
      outcome = await ctx.resource.setEnabled(profileKind, resourceType, name, enabled);
      if (outcome.status === "applied") changedName = name;
    }
    const frame: AgentConfigSetEnabledResultEvent = {
      v: PROTOCOL_VERSION,
      sessionId: SYSTEM_SESSION_ID,
      channel: "agent",
      type: "agent.config.set_enabled.result",
      payload: outcome.status === "applied" ? { status: "applied" } : { status: "skipped", reason: outcome.reason },
    };
    ctx.sendNow(sender, frame);
    if (outcome.status === "applied") {
      // daemon 级全局广播（EventStream 章印路由：SYSTEM_SESSION_ID → 全连接）。
      // tool/skill 的活跃 runtime 刷新已由 resources.changed 链在落库点自动触发。
      ctx.events.broadcastAgentConfigChanged({ profileKind, resourceType, name: changedName, enabled });
    }
  };
  void run().catch((err) => reportInternalFailure(ctx, err, "配置写面失败"));
}
