/**
 * shell className ↔ CSS 定义对账契约（UI 设计语言治理批）。
 *
 * 钉纪律：className 里出现的每个非 Tailwind 类，必须在某个 CSS 文件里
 * 有定义、或显式登记在动态拼接族/语义锚白名单——幽灵类（用而无定义，
 * 渲染成裸控件）当场红测，不再依赖肉眼验收。
 *
 * 提取面（AST 级，TypeScript compiler API——正则会被 JSX 噪声污染）：
 * - `className="..."` / `className={`...`}`（模板串文字段逐段提取，表达式段跳过）
 * - `cn(...)` 参数树内全部字符串字面量（含三元两臂）
 * - 对象属性 `className: "..."`（未用，仅防形态）
 *
 * 豁免三通道（各按单源登记，不散落）：
 * - Tailwind 工具类：按 tailwind.config.js 的 theme key 派生判定（content
 *   清单内的工具类是 Tailwind 生成面，不属自研 HUD 类词汇表）；
 * - DYNAMIC_PREFIXES：模板串拼接类（`st-${status}` / `stv-phase-${orbPhase}` …），
 *   前缀登记 = 该族全部尾缀合法（尾缀枚举在 CSS 定义侧自证）；
 * - SEMANTIC_ANCHORS：测试查询锚/数据语义类（.test 文件 selector 目标 +
 *   无样式纯语义标记，如 e2e 定位键）——登记项必须带用途注记。
 *
 * 已知存量缺口随批清理（本测试即清理后的回归钉）：新增幽灵类 → 红；
 * 新增死类（定义而无使用）不在本测试面（死类治理见 ui-audit 审计脚本）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import ts from "typescript";

const SRC = fileURLToPath(new URL("..", import.meta.url));

// ── 使用面提取（AST） ─────────────────────────────────────────
const used = new Map<string, Set<string>>();
const addUse = (cls: string, file: string) => {
  for (const tok of cls.split(/\s+/)) {
    if (!tok) continue;
    if (!used.has(tok)) used.set(tok, new Set());
    used.get(tok)!.add(file);
  }
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !name.includes(".test.")) out.push(p);
  }
  return out;
}

for (const file of walk(SRC)) {
  const rel = relative(SRC, file);
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    const isClsAttr = ts.isJsxAttribute(node) && !ts.isJsxNamespacedName(node.name) && node.name.text === "className";
    const isClsProp = ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "className";
    if (isClsAttr || isClsProp) {
      const init = (node as ts.JsxAttribute | ts.PropertyAssignment).initializer;
      if (init !== undefined && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))) addUse(init.text, rel);
      else if (init !== undefined && ts.isTemplateExpression(init)) {
        // 头段/尾段含残段风险：`is-${state}` 的头段 "is-" 不是完整类名——
        // 表达式段相邻的段只有同时是完整 token（无尾随连字符）才计入
        const spans = [init.head.text, ...init.templateSpans.map((s) => s.literal.text)];
        for (let i = 0; i < spans.length; i++) {
          const seg = spans[i];
          if (seg === undefined) continue;
          const isHead = i === 0;
          const isTail = i === spans.length - 1;
          // 头段：段尾不能是连接符（残段）；尾段：段首不能是连接符；中段：两侧都不能
          const ok = isHead ? !seg.endsWith("-") : isTail ? !seg.startsWith("-") : !seg.startsWith("-") && !seg.endsWith("-");
          if (ok) addUse(seg, rel);
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "cn") {
      // 只收样式语义位（三元/逻辑两臂、独立字面量），不收比较表达式里的字符串
      //（state.tab === "result" 的 "result" 是值语义不是类名）
      const collect = (n: ts.Node) => {
        if (ts.isConditionalExpression(n)) {
          collect(n.whenTrue);
          collect(n.whenFalse);
          return;
        }
        if (ts.isBinaryExpression(n)) {
          const op = n.operatorToken.kind;
          if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
            collect(n.left);
            collect(n.right);
            return;
          }
          return; // 比较表达式（===/!==…）：两侧均为值语义，非类名——整臂跳过
        }
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) { addUse(n.text, rel); return; }
        if (ts.isTemplateExpression(n)) {
          // 残段防护同 className 模板串：`is-${state}` 头段 "is-" 非完整类名
          const spans = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)];
          for (let i = 0; i < spans.length; i++) {
            const seg = spans[i];
            if (seg === undefined) continue;
            const isHead = i === 0;
            const isTail = i === spans.length - 1;
            const ok = isHead ? !seg.endsWith("-") : isTail ? !seg.startsWith("-") : !seg.startsWith("-") && !seg.endsWith("-");
            if (ok) addUse(seg, rel);
          }
          return;
        }
        ts.forEachChild(n, collect);
      };
      for (const arg of node.arguments) collect(arg);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// ── 定义面提取（全 app CSS 文件 + index.html 内嵌 CSS，去注释） ──
const defined = new Set<string>();
function collectCssText(text: string) {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of stripped.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)/g)) {
    if (m[1] !== undefined) defined.add(m[1]);
  }
}
function collectCss(dir: string) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) collectCss(p);
    else if (name.endsWith(".css")) collectCssText(readFileSync(p, "utf8"));
  }
}
collectCss(SRC);
// index.html 内嵌 CSS（启动屏类族定义面——head 持久存在，workspace.css 零定义）
for (const m of readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8").matchAll(/<style[\s\S]*?<\/style>/g)) {
  collectCssText(m[0]);
}

// ── Tailwind 工具类判定（theme key 派生） ─────────────────────
const twConfig = readFileSync(fileURLToPath(new URL("../../tailwind.config.js", import.meta.url)), "utf8");
const twHeads = new Set<string>();
for (const m of twConfig.matchAll(/\b(\w+):\s*\{|\b(\w+):\s*\[/g)) twHeads.add(m[1] || m[2]!);
// Tailwind core 插件头（config 不含 core 段——固定集）
for (const h of [
  "flex", "hidden", "block", "inline", "contents", "italic", "uppercase", "lowercase", "truncate",
  "relative", "absolute", "fixed", "sticky", "static", "overflow", "underline", "antialiased",
  "border", "rounded", "shadow", "opacity", "z", "top", "bottom", "left", "right", "inset",
  "w", "h", "min-w", "min-h", "max-w", "max-h", "size", "m", "mx", "my", "mt", "mb", "ml", "mr",
  "p", "px", "py", "pt", "pb", "pl", "pr", "space", "gap", "grid", "col", "row", "auto-cols",
  "auto-rows", "cols", "rows", "order", "self", "justify", "justify-items", "justify-self",
  "content", "items", "place", "place-items", "place-self", "font", "text", "tracking", "leading",
  "list", "whitespace", "break", "object", "aspect", "container", "columns", "duration", "ease",
  "transition", "scale", "rotate", "translate", "skew", "origin", "cursor", "select", "resize",
  "appearance", "pointer-events", "visible", "invisible", "sr-only", "not-sr-only", "isolate",
  "mix-blend", "bg-blend", "filter", "backdrop", "drop-shadow", "blur", "brightness", "border-x",
  "border-y", "border-s", "border-e", "border-t", "border-r", "border-b", "border-l", "divide",
  "outline", "ring", "ring-offset", "accent", "caret", "will-change", "scroll", "snap", "touch",
  "align", "basis", "grow", "shrink", "table", "inline-block", "flow-root", "inline-flex",
  "inline-grid", "list-item", "list-inside", "list-outside", "overline", "line-through",
  "no-underline", "capitalize", "normal-case", "ordinal", "slashed-zero", "lining-nums",
  "oldstyle-nums", "proportional-nums", "tabular-nums", "diagonal-fractions", "stacked-fractions",
  "subpixel-antialiased", "box-decoration-clone", "box-decoration-slice", "break-after",
  "break-before", "break-inside", "text-wrap", "wrap", "wrap-reverse", "nowrap", "col-span",
  "row-span", "col-start", "col-end", "row-start", "row-end", "col-auto", "row-auto",
]) twHeads.add(h);

const isTw = (t: string): boolean => {
  const variants = t.split(":");
  const core = variants[variants.length - 1] ?? "";
  const segs = core.split("-");
  if (segs.length === 1) return twHeads.has(segs[0] ?? "");
  return twHeads.has(segs[0] ?? "") || twHeads.has(`${segs[0] ?? ""}-${segs[1] ?? ""}`);
};

// ── 豁免登记（单源，逐项带理由） ──────────────────────────────
/** 模板串拼接族前缀：`st-${status}` 等运行时拼尾缀，静态提取只见前缀字面量
 * （复合前缀含空格段——拼接时空格前是完整类、空格后是动态族开头）。 */
const DYNAMIC_PREFIXES = new Set(["st", "stv-phase", "sev", "kind"]);

/** 测试查询锚/纯语义标记类（无样式意图，selector/定位用途——逐项注记）。
 *  注：比较表达式里的字符串（cn("x", tab === "chat" && "y") 的 "chat"）不是类名，
 *  提取器已排除——勿因红测把它们登记到此处。 */
const SEMANTIC_ANCHORS = new Map<string, string>([
  ["live", "ChannelTimeline 直播态语义（样式走 .live 父选择器——见定义面）"],
  ["tl-note", "ThinkingField ag-note 语义修饰位（ag-note 主类带全部样式）"],
  ["turn-fold", "TurnFold 轮次容器（纯结构 + 测试查询锚 data-turn-key；占位样式走 .turn-fold-placeholder）"],
]);

const allowed = (t: string): boolean =>
  defined.has(t) || isTw(t) || SEMANTIC_ANCHORS.has(t) || [...DYNAMIC_PREFIXES].some((p) => t.startsWith(p));

describe("className ↔ CSS 定义对账（幽灵类零容忍）", () => {
  it("每个使用的非 Tailwind 类都有 CSS 定义或登记豁免", () => {
    const ghosts = [...used.keys()].filter((t) => !allowed(t)).sort();
    if (ghosts.length > 0) {
      const detail = ghosts.map((g) => `    ${g}  ←  ${[...(used.get(g) ?? [])].slice(0, 3).join(", ")}`);
      throw new Error(
        `幽灵类（用而无 CSS 定义）：\n${detail.join("\n")}\n` +
          `  修复通道三选一：①补 CSS 定义（有视觉语义时）②改用既有类（HUD 词汇表）③若为语义标记/测试锚 → 登记 SEMANTIC_ANCHORS`,
      );
    }
    expect(ghosts).toEqual([]);
  });

  it("豁免登记不腐化：SEMANTIC_ANCHORS 每项仍被使用、DYNAMIC_PREFIXES 前缀有真实拼接点", () => {
    const staleAnchors = [...SEMANTIC_ANCHORS.keys()].filter((k) => !used.has(k));
    expect(staleAnchors, "语义锚登记项已无使用点，应删").toEqual([]);
    // 动态前缀族：源码里应存在该前缀的模板串拼接（抽查拼接面在即可）
    for (const p of DYNAMIC_PREFIXES) {
      const core = p.split(" ")[0];
      if (core === undefined) continue;
      if (!used.has(core)) {
        // st / stv-phase / sev / kind 只以拼接形态出现，静态提取可能无独立使用点——
        // 用定义面兜底：族前缀对应的 CSS 定义存在即可（st-draft 等证明族活着）
        const alive = [...defined].some((d) => d.startsWith(`${core}-`));
        expect(alive, `动态族前缀 ${core} 既无使用点也无 CSS 定义族——登记腐化`).toBe(true);
      }
    }
  });
});
