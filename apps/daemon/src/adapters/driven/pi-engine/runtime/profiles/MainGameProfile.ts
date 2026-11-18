import { DEFAULT_COMPACTION, type AgentProfile } from "../AgentProfile";
import { SteerHooks } from "../hooks/SteerHooks";
import { MinimalHooks } from "../hooks/MinimalHooks";
import { BRIEF_ASSEMBLY_GUIDE, loadPrompt } from "../../../engine-shared";

/**
 * 游戏主会话 profile（mainAgent 绑定批）：与 MainSessionProfile 同构的第二
 * 主会话 kind——游戏开发向（Godot 及其他引擎），web 开发向配置面与技能集
 * 由本 kind 独立启停行承载（agent 页面互不串扰）。
 *
 * 结构与 MainSessionProfile 完全同构（工程纪律一致）：
 * - base prompt 同源 disciplines（knowledge-core/engineering 全局纪律不裁），
 *   仅角色文件换 roles/main-game.md（游戏向定位 + 技能路由段）；
 * - tools 静态清单同源（内置工具无 web 专属项——web 专属工具面是 MCP
 *   server 动态接入，准入由 per-kind MCP toggle 承载，main-game 默认不启
 *   shadcn 等 web server 即达成剥离，profile 层不重复表达）；
 * - hooks/lifecycle/compaction 同款（常驻多轮 + steer/abort + 最小钩子）。
 *
 * 工具集同步：与 MainSessionProfile 的 tools 演进由 profile 契约测试
 * 机械断言同构（防两清单漂移——工程纪律一致的结构保障）。
 */
const MAIN_GAME_BASE_PROMPT = loadPrompt(
  "roles/main-game.md",
  "disciplines/knowledge-core.md",
  "disciplines/engineering.md",
);

/**
 * 与 MainSessionProfile 同款（T4.2/AD-18）：base + brief 装配指引段。
 */
export const MAIN_GAME_SYSTEM_PROMPT = MAIN_GAME_BASE_PROMPT + "\n\n" + BRIEF_ASSEMBLY_GUIDE;

export const MainGameProfile: AgentProfile = {
  mcpServers: "*",
  kind: "main-game",
  systemPrompt: MAIN_GAME_SYSTEM_PROMPT,
  tools: [
    "bash",
    "read",
    "write",
    "edit",
    "edit-lines",
    "grep",
    "web_search",
    "web_fetch",
    "agent_spawn",
    "agent_send",
    "agent_status",
    "agent_inspect",
    "agent_park",
    "agent_resume",
    "browser",
    "generate_image",
    "display_image",
    "kg",
    "kg-update",
    "codegraph",
    "task_create",
    "task_report",
    "todo_write",
    "todo_read",
    "coord_claim",
    "coord_release",
    "coord_query",
    "permission_request",
    "codemode",
    "memory_search",
  ],
  lifecycle: { mode: "persistent" },
  hooks: [SteerHooks, MinimalHooks],
  compaction: DEFAULT_COMPACTION,
};
