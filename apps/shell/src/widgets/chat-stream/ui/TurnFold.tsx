/**
 * TurnFold —— 轮次折叠卸载（图片下行三级管线批·第四面：时间轴常驻内存）。
 *
 * 为什么存在：MessageFlow 此前 `state.entries.map` 全量挂载——事故会话 3140 条
 * 全部常驻 DOM（每条 MarkdownMessage 都是 remark 解析树 + DOM 子树），WKWebView
 * 内存随会话长度单调增长。折叠卸载后：远离视口的旧轮次只留占位（DOM 不存在），
 * 进入视口缓冲区才重挂载。**纯渲染层**——state.entries 零改动、协议零改动、
 * LLM 上下文零改动（上下文归 daemon 面，与前端 DOM 存废无关）。
 *
 * 卸载语义（与 `display:none` 的本质区别）：
 * - 折叠态返回占位 `<button>`，children 不进 React 树 → 子组件卸载
 *   （ImageStrip lightbox / ToolCard 展开态 / Markdown 解析缓存随之释放）。
 *
 * 视口不位移不变式（2026-12-01 四轮闪烁修复的终态）：折叠占位复用首屏/分页
 * 加载骨架（.hist-loading，固定 ~56px，不算高度），折叠/展开的高度差 Δ 由本组件
 * layoutEffect 的 scrollTop 补偿吸收——该轮在视口上方则 scrollTop += Δ，视口内容
 * 零位移。「内容尚未就位」与加载态同一视觉语言。
 * 此前两版错误：①占位取 34px 但无补偿 → 中段折叠总高骤减 → 视口跳 → 环路震荡；
 * ②占位等高于展开实测（count × 72 → 1944px 空框）→ 折叠后是一大段虚线空白，
 * 用户感知「内容消失成空洞、等滚到顶才看到文字」。两个配套约束：
 *   ① 滞回：展开带（进一屏缓冲即展开）与折叠带（离半屏缓冲才折叠）不同——
 *      临界点单帧抖动不翻转态。
 *   ② 翻态时序滞回（模块级）：任何轮翻态后 600ms 内所有 IO 回调一律忽略——
 *      触控板惯性尾段 wheel 持续派发让「滚动背书」失效，环路靠位移自驱动；
 *      硬限翻态频率 ≤1.67/s 后不可能表现为连续闪。
 *   ③ observer 不依赖 pinned：pinned 翻转（流式开始/结束）只改裁决不重绑，
 *      且 pinned 时 inView 同步为 true（回落 !pinned 后不凭陈旧 false 折叠）。
 *
 * jsdom 无 IntersectionObserver：降级恒展开（测试环境不折叠；折叠行为测试
 * 注入 mock observer）。
 */
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/shared/i18n";

interface TurnFoldProps {
  /** 轮次稳定键（会话内唯一；折叠态 height 记忆的 Map 键） */
  turnKey: string;
  /** 该轮条目数（占位条文案 + 无实测高度时的占位估算） */
  count: number;
  /** 恒展开（最近 N 轮 / 流式中轮次） */
  pinned: boolean;
  /** 首帧折叠（调用方判定为远端旧轮：无实测高度时首帧不挂载，占位用估算高度） */
  initialFold: boolean;
  /** 会话 id：切换时清高度记忆（跨会话高度不可比） */
  sessionId: string | null;
  children: ReactNode;
}

/** 展开带（上下各一屏）：滚入此范围即展开（预挂载）。 */
const EXPAND_MARGIN = "100% 0px 100% 0px";

/** 折叠带（上下各半屏）：离开此范围才折叠——与 EXPAND_MARGIN 构成滞回带。 */
const FOLD_MARGIN = "50% 0px 50% 0px";

/** 无实测高度时的占位估算：每条目按此行高估（宁大勿小——占位略高不致命，首帧全挂载才是）。 */


/** 占位条最小高度（估算下限——单行）。 */

/** 展开高度记忆：turnKey → px（模块级——组件卸载后重挂载仍能取回）。按会话分仓。 */
const heightMemory = new Map<string, Map<string, number>>();

function memoryOf(sessionId: string | null): Map<string, number> {
  let m = heightMemory.get(sessionId ?? "__draft__");
  if (m === undefined) {
    m = new Map();
    heightMemory.set(sessionId ?? "__draft__", m);
  }
  return m;
}

/** 测试钩子：清高度记忆（跨用例隔离）。 */
export function __resetTurnFoldMemory(): void {
  heightMemory.clear();
  lastUserScrollAt = 0;
}

/**
 * 最近一次用户滚动时刻（模块级，performance.now 时基）。MessageFlow 的 scroll
 * 处理器写入；TurnFold 的 IO 回调读取。
 *
 * 滚动背书不变式（2026-12-02 闪烁修复·第三版）：**态翻转必须有用户滚动背书**——
 * IO 回调到达时距最近用户滚动超过 SCROLL_BACKING_WINDOW 的，忽略（不翻态）。
 * 消灭一切几何驱动源：态切换 → 高度变 → 元素位移 → IO 触发 → 但没有用户滚动 →
 * 忽略 → 态稳定 → 环路断。前两版（占位等高 / scrollTop 补偿）都在修「高度变化
 * 如何不扰动视口」，但驱动源不止折叠一种（流式追加 / 图片加载 / 贴底吸附都会位移
 * 元素），逐个修是打地鼠。滚动背书从因果上切断：没有滚动就没有理由翻态。
 * 真实用户滚动时 IO 回调照常生效，滞回与补偿仍让翻态平滑。
 */
let lastUserScrollAt = 0;

/** 滚动背书窗口：IO 回调距最近用户滚动超过此值即忽略（ms）。覆盖滚轮惯性尾段。 */
const SCROLL_BACKING_WINDOW = 400;
/** 翻态时序滞回：态切换后此窗口内的 IO 回调视为副产物忽略 */
const FLIP_SETTLE_MS = 600;
/** 全局最近一次翻态时刻（跨轮：邻轮副产物回调发生在未翻态的轮上） */
let lastAnyFlipAt = 0;

/** MessageFlow scroll 处理器调用：标记用户滚动时刻。 */
export function markUserScroll(): void {
  lastUserScrollAt = performance.now();
}

/**
 * 态切换高度补偿量（纯函数——可测）。该轮切换前底边在视口顶之上时，Δ 全部
 * 体现为视口内容位移 → 返回 Δ（调用方 scrollTop += Δ）；视口下方/跨越视口顶的
 * 轮返回 0（不补：下方变化不影响视口内容；跨顶的轮 Δ 部分在视口内，补了反跳）。
 */
export function computeFoldCompensation(
  prevHeight: number,
  newHeight: number,
  offsetTop: number,
  scrollTop: number,
): number {
  const delta = newHeight - prevHeight;
  if (Math.abs(delta) < 1 || prevHeight <= 0 || newHeight <= 0) return 0;
  const prevBottom = offsetTop + prevHeight;
  return prevBottom <= scrollTop ? delta : 0;
}

export const TurnFold = memo(function TurnFold({ turnKey, count, pinned, initialFold, sessionId, children }: TurnFoldProps) {
  const { t } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);
  const placeholderRef = useRef<HTMLButtonElement>(null);
  const hasIO = typeof IntersectionObserver !== "undefined";
  // 观察态：undefined = 尚无观察结果（视为展开）。仅 initialFold 的远端旧轮首帧折叠。
  const [inView, setInView] = useState<boolean | undefined>(() => (initialFold && hasIO ? false : undefined));
  const folded = !pinned && inView === false;
  const lastFoldedRef = useRef(folded);
  // pinned 同步进观察态（pinned 边界环路）：pinned 轮不观察 → inView 停留初值 false →
  // 新轮进入、边界移走、回落 !pinned 时在视口内折叠。pinned 恒展开必须同时写进观察态。
  useEffect(() => {
    if (pinned) setInView(true);
  }, [pinned]);
  // 翻态时序滞回：全局最近一次翻态时刻（模块级）。态切换后的高度变化会让邻近轮
  // 位移，触发它们的 IO 回调——这些回调是翻态的副产物而非用户新意图（触控板惯性期间
  // wheel 持续派发，滚动背书窗口被惯性刷新而失效）。**任何轮**翻态后 FLIP_SETTLE_MS
  // 内到达的 IO 回调一律忽略（滞回必须跨轮：邻轮的副产物回调发生在未翻态的轮上，
  // 每轮自记时刻拦不到）：一次用户滚动至多引发一波翻态，环路周期被切断。
  useEffect(() => {
    if (folded !== lastFoldedRef.current) {
      lastFoldedRef.current = folded;
      lastAnyFlipAt = performance.now();
    }
  }, [folded]);  // 记忆高度：挂载时读取；展开态每次布局后写回。占位高度严格取实测值。
  const remembered = memoryOf(sessionId).get(turnKey);

  // 观察：折叠态观察占位条（展开带），展开态观察容器（折叠带）——两带不同构成滞回。
  // 依赖仅 folded：态切换重绑；pinned 翻转不重绑（只改裁决）。
  useEffect(() => {
    if (!hasIO || pinned) return;
    const el = folded ? placeholderRef.current : bodyRef.current;
    if (el === null) return;
    const io = new IntersectionObserver(
      (entries) => {
        // 滚动背书：无用户滚动的 IO 回调是位移副产物（自身态切换 / 追加 / 吸附），忽略。
        const now = performance.now();
        const sinceScroll = now - lastUserScrollAt;
        const sinceFlip = now - lastAnyFlipAt;
        for (const e of entries) {
          if (sinceScroll > SCROLL_BACKING_WINDOW || sinceFlip < FLIP_SETTLE_MS) continue;
          setInView(e.isIntersecting);
        }
      },
      { rootMargin: folded ? EXPAND_MARGIN : FOLD_MARGIN },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [folded, hasIO, pinned]);

  // 态切换高度补偿（零扰动不变式的执行面——占位等高是数据面，这里是动作面）：
  // 折叠↔展开时容器高度变 Δ；若该轮在视口上方（底部 ≤ scrollTop），Δ 全部体现
  // 为视口内容位移 → scrollTop += Δ 抵消。视口下方变化不影响视口内容，不补。
  // 吸附态下无此补偿时：MessageFlow 的 layoutEffect 会 scrollTop=scrollHeight 把
  // 视口拽到底——上方一轮展开 3000px 就跳 3000px，跳走后该轮离开缓冲区折叠，
  // 折叠又跳回……这是「中段闪烁」的真实环路（上一版只做占位等高对首帧估算轮
  // 无效：估算 144 → 实测 3000 的跳变仍在）。补偿后视口纹丝不动，IO 判定不翻。
  const prevFoldedRef = useRef(folded);
  const prevHeightForFoldRef = useRef(0);
  useLayoutEffect(() => {
    const el = bodyRef.current ?? placeholderRef.current;
    if (el === null) return;
    const h = el.getBoundingClientRect().height;
    const wasFolded = prevFoldedRef.current;
    prevFoldedRef.current = folded;
    if (wasFolded !== folded && prevHeightForFoldRef.current > 0 && h > 0) {
      // 最近滚动祖先（.msg-flow）：overflowY 非 visible。jsdom 无样式表计算，
      // 测试经内联 style 对齐。
      let sc: HTMLElement | null = el.parentElement;
      while (sc !== null) {
        const oy = getComputedStyle(sc).overflowY;
        if (oy !== "visible" && oy !== "" && oy !== "clip") break;
        sc = sc.parentElement;
      }
      if (sc !== null) {
        const comp = computeFoldCompensation(prevHeightForFoldRef.current, h, el.offsetTop, sc.scrollTop);
        if (comp !== 0) sc.scrollTop += comp;
      }
    }
    prevHeightForFoldRef.current = h;
  }, [folded]);

  // 展开态：布局后记录实测高度（供折叠时占位等高——零扰动不变式的数据面）
  useEffect(() => {
    if (folded) return;
    const el = bodyRef.current;
    if (el === null) return;
    const h = el.getBoundingClientRect().height;
    if (h > 0) memoryOf(sessionId).set(turnKey, h);
  });

  if (folded) {
    // 占位复用首屏/分页加载骨架（.hist-loading 三行 .skel）——「内容尚未就位」
    // 与加载态同一视觉语言；天然固定高度（~56px），不算。保留可点击展开 +
    // 角标条数（用户需要知道折叠了多少）。
    return (
      <button
        ref={placeholderRef}
        type="button"
        className="turn-fold-placeholder"
        data-turn-key={turnKey}
        data-measured={remembered !== undefined ? "true" : undefined}
        aria-label={t("chat.fold.expandTurn", { n: count })}
        onClick={() => setInView(true)}
      >
        <div className="hist-loading" aria-hidden="true">
          <div className="skel" style={{ width: "40%" }} />
          <div className="skel" style={{ width: "68%" }} />
          <div className="skel" style={{ width: "52%" }} />
        </div>
        <span className="tf-count">{t("chat.fold.collapsedTurn", { n: count })}</span>
      </button>
    );
  }

  return (
    <div ref={bodyRef} className="turn-fold" data-turn-key={turnKey}>
      {children}
    </div>
  );
});

export default TurnFold;
