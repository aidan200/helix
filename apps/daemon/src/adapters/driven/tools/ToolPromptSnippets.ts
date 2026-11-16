/**
 * ToolPromptSnippets —— 工具提示 snippet 注册表（设计定稿 §三）。
 *
 * 落位 adapters/driven/tools/（与工具实现同目录，pi 工具符号封装边界不扩）：
 * SystemPromptAssembler 的工具段（- name: snippet 扁平清单）数据源。
 * 单一注册表服务三类消费 profile（main / subagent-worker / subagent-kg-writer，
 * 编排面 task_* 七工具与 todo 双工具同在表内——具体某 kind 进哪些 snippet
 * 由 ResourceService.getEffectiveTools(kind) 生效集决定，本表只管
 * 「名 → 中文一句话」映射）；全集形状（profile 工具计数与 snippet 总条数）
 * 以契约测试锚定（tool-prompt-snippets.test.ts ①②）——计数以测试为准，
 * 本头注不抄录数字，防双源漂移。
 *
 * snippet 约束：中文一句话、单行（进 system prompt 的清单行——多行破坏
 * 扁平清单格式）；组装器不做任何状态联动（读 关不删技能引导句，裁决见
 * SystemPromptAssembler）。
 */
export const TOOL_PROMPT_SNIPPETS: Readonly<Record<string, string>> = {
  // 通用工具优先级（裁决：专用工具优先，bash 兑底——修改首选 edit、新建
  // 用 write、搜索首选 grep、查看首选 read；bash 在专用工具覆盖不到或
  // 综合性能/边界考量后更适合时才用）
  bash:
    "兑底执行面——专用工具（read/write/edit/grep 等）覆盖不到、或综合性能/边界考量后 shell 更适合时才用；" +
    "跨文件检索勿用 shell 内 grep/rg（系统二进制：正则语义、无截断无超时保护），一律走专用 grep 工具，仅管道/计数等组合场景例外",
  read: "读取文件内容（文本或图片）——查看文件的首选",
  write: "新建文件或整体覆写——创建文件用它；局部修改优先 edit",
  edit: "修改已有文件的首选——按精确文本匹配做字符串替换编辑",
  "edit-lines": "按行号区间锚定替换——expectedText 与现场行段全等校验（行号取自 read 输出/grep 命中/edit 失败现场），锚漂移即拒并附现场",
  grep:
    "搜索文件内容的首选——跨文件子串检索并列出匹配行（底层 ripgrep；缺省字面子串，regex=true 按正则解释）；" +
    "path 相对会话目录（多项目 workspace 即其根，跨项目带项目目录前缀，无需先 cd）", // H11：原文案误导为正则；现有 regex 开关，两面对齐（缺省子串）
  web_search: "联网搜索（DuckDuckGo 主/Bing 兜底），返回标题/链接/摘要列表",
  web_fetch: "抓取网页并转为 Markdown 返回（直连主通道，Jina 备选）",
  agent_spawn: "指派 SubAgent 实例独立执行任务（并行委派，立即返回不等完成）；任务派发携带 batchId 即机械接线批次行",
  agent_send: "向运行中的 SubAgent 实例追加补充指示",
  agent_status: "查询 SubAgent 实例状态（含挂起中）；用户询问进度或要恢复挂起实例时先用",
  agent_inspect: "核实 SubAgent 实例真实执行轨迹（进展零增量时判断是否死循环）",
  agent_park: "挂起运行中的 SubAgent 实例（完成当前工具调用后暂停，上下文保留零消耗；用户要求暂停某工作时用）",
  agent_resume: "恢复挂起的 SubAgent 实例（同会话从断点继续）",
  browser: "操控浏览器（action 分发：开 tab/eval/点击/滚动/截图等，携带登录态）",
  generate_image:
    "生成或编辑图片（多渠道：openai gpt-image / google Nano Banana；图生图传 images 参考图路径；结果直接展示不落盘）",
  display_image:
    "向用户展示本地图片文件（读文件→压缩→聊天窗直接显示，模型与用户同屏可见）；markdown 图片语法（![](本地路径)）在聊天窗渲染不了、file:// 链接点不开——需要用户看到图片时必须用本工具",
  kg: "查询项目知识图谱（只读：search 关键词检索 → get 节点全量 / affected 锚反查——改代码前用文件或符号反查管辖节点，id 取自返回行）",
  "kg-update":
    "知识图谱即时落账（supersede 推翻节点 / createNode 沉淀新知识——scene 适用场景必填 / updateNode 补全节点元数据（仅限 scene 等，内容改动走候选人审）/ addEdge 建知识边（srcId+verb+dstId，verb 封闭词表）；iterationId 缺省服务端机械解析，显式传参仅作覆盖；proposeCandidate/decideCandidate 候选台账操作）",
  codegraph: "查询代码索引（只读：status/search 定位符号/node 读源码/callers/callees/impact 查影响面——改代码前先 impact）",
  memory_search:
    "语义检索用户长期记忆（只读：用户偏好与工作状态类认知，范围 = global + 当前会话项目，排除进展条目）——开工或决策前按任务意图作 query 主动检索，命中即遵守（与当前任务指令冲突时以任务指令为准；代码与项目现实以知识图谱约束为准）",
  task_create: "创建任务并启动执行（与用户确认干什么之后再调用——对话即确认，调用即创建；返回任务回执）",
  task_report: "查询任务结果与报告（只读：list 最近任务清单 / get 指定任务阶段产物、批次收口摘要与报告路径——全文用 read 按路径读）",
  task_insert_batch: "在指定阶段插入批次行（划批次落库，返回批次号；暂停/终态会被拒）",
  task_assembly_done:
    "申报阶段装配完成（execute 阶段批次划完后申报：机械校验批次非零/前序阶段全 done，通过后机械驱动派发轮——不要在本轮自行派发）",
  task_dispatch_batch: "批次补接线（spawn 自动接线的补救口，同实例重复落章幂等；仅 pending/failed 可派发）",
  task_advance_stage: "推进阶段行到 running（上一阶段产物落库后推进下一阶段）",
  task_stage_artifact: "聚合阶段产物并收口阶段（你给人类可读摘要，产出节点 id 集由系统按批次反查）",
  task_complete_job: "申报任务完成（系统机械复核全部阶段行 done 后收口）",
  task_fail_job: "申报任务失败（附失败理由；job → failed 终态）",
  todo_write:
    "维护本实例待办清单（全量替换式——每次传完整清单）——≥3 步/跨文件/跨阶段任务开工先建、状态或计划变化即更新、收口前全清（done 或带理由 abandoned）；轻量任务不建；清单对用户可见",
  todo_read: "读本实例待办清单（收口/交代前自查全清；上下文压缩后恢复现场）",
  permission_request: "权限申请：申请一次性提升权限执行命令（写沙箱可写根外、全局安装、宿主机系统命令等被沙箱拦截的场景）。用户批准后仅本次执行放行（不记 always-allow）；拒绝或 60s 超时后收到引导，应改道沙箱内方案或放弃。",
  coord_claim: "登记本会话对某范围的写占用（跨会话共享工作树防踩踏；冲突时返回对方意图与处置建议）",
  coord_release: "释放本会话占用租约（工作完成或让渡时）",
  coord_query: "查询占用协调面（动手改共享项目前查冲突；含 stale/undeclared 标记）",
  codemode:
    "在 QuickJS 沙箱写 JavaScript 编排其他工具（链式/并行扇出/循环批处理/大结果过滤）——嵌套中间结果不进上下文，仅脚本输出与返回值返回；审批与编排面（permission_request/agent_*）不进沙箱",
};
