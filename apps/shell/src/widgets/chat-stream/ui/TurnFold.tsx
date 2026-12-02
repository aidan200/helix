/**
 * TurnFold —— 轮次折叠卸载（图片下行三级管线批·第四面：时间轴常驻内存）。
 *
 * 为什么存在：MessageFlow 此前 `state.entries.map` 全量挂载——事故会话 3140 条
 * 全部常驻 DOM（每条 MarkdownMessage 都是 remark 解析树 + DOM 子树），WKWebView
 * 内存随会话长度单调增长。折叠卸载后：远离视口的旧轮次只留一行占位条（DOM
 * 不存在），进入视口缓冲区才重挂载。**纯渲染层**——state.entries 零改动、
 * 协议零改动、LLM 上下文零改动（上下文归 daemon 面，与前端 DOM 存废无关）。
 *
 * 卸载语义（与 `display:none` 的本质区别）：
 * - 折叠态返回单行占位 `<button>`，children 不进 React 树 → 子组件卸载
 *   （ImageStrip lightbox / ToolCard 展开态 / Markdown 解析缓存随之释放）。
 * - 展开态记忆高度写入占位 `style.height`——折叠/展开切换时滚动位置不跳
 *   （MessageFlow 的 isPrepend 高度差补偿与贴底吸附依赖 scrollHeight 稳定）。
 *
 * 视口判定：IntersectionObserver rootMargin 上下各一屏缓冲——离屏超过一屏才
 * 折叠，滚回前已预先挂载，用户感知不到重挂载。root = 最近滚动容器（root:null
 * 走浏览器视口，msg-flow 是 overflow 滚动容器——观察自身与滚动容器相交即可，
 * rootMargin 相对视口仍等效，因 msg-flow 占满视口高度）。
 *
 * 恒展开规则：调用方传 `pinned` 的轮次（最近 N 轮）无视观察结果恒挂载——
 * 会话切换首帧 / 刚发完消息时底部不能是一片占位条。folded 仅由 pinned=false
 * 且 observed=false 共同决定。
 *
 * jsdom 无 IntersectionObserver：降级恒展开（测试环境不折叠；折叠行为测试
 * 注入 mock observer）。
 */
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/shared/i18n";

interface TurnFoldProps {
  /** 轮次稳定键（会话内唯一；折叠态 height 记忆的 Map 键） */
  turnKey: string;
  /** 该轮条目数（占位条文案） */
  count: number;
  /** 恒展开（最近 N 轮 / 流式中轮次） */
  pinned: boolean;
  /** 会话 id：切换时清高度记忆（跨会话高度不可比） */
  sessionId: string | null;
  children: ReactNode;
}

/** 视口外缓冲（上下各一屏）：离屏超此距离才折叠。 */
const ROOT_MARGIN = "100% 0px 100% 0px";

/** 占位条最小高度（无记忆高度时的缺省——单行）。 */
const PLACEHOLDER_MIN_HEIGHT = 34;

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
}

export const TurnFold = memo(function TurnFold({ turnKey, count, pinned, sessionId, children }: TurnFoldProps) {
  const { t } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);
  const placeholderRef = useRef<HTMLButtonElement>(null);
  // 观察态：undefined = 尚无观察结果。初值策略：有记忆高度 = 之前展开过（用
  // 户滚上去过）→ 首帧按 pinned 展开；无记忆 = 从未展开的旧轮 → 首帧直接折叠
  //（否则大会话首帧全量挂载，与折叠前无差；首次滚入展开时高度跳变可接受——
  // 用户主动滚向旧历史）。jsdom 无 IntersectionObserver 时恒展开（测试环境）。
  const hasMemory = memoryOf(sessionId).has(turnKey);
  const [inView, setInView] = useState<boolean | undefined>(() =>
    pinned || hasMemory || typeof IntersectionObserver === "undefined" ? undefined : false,
  );
  const folded = !pinned && inView === false;
  // 记忆高度：挂载时读取；卸载（折叠）前写回
  const remembered = memoryOf(sessionId).get(turnKey);

  // 观察：折叠态观察占位条，展开态观察容器——两者都在 DOM 中代表该轮的位置；
  // 态切换时重绑（依赖 folded）。pinned 恒展开无需观察。
  useEffect(() => {
    if (pinned) return;
    const el = folded ? placeholderRef.current : bodyRef.current;
    if (el === null || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) setInView(e.isIntersecting);
      },
      { rootMargin: ROOT_MARGIN },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [pinned, folded]);

  // 展开态：布局后记录高度（供折叠时占位等高——折叠/展开切换不跳）
  useEffect(() => {
    if (folded) return;
    const el = bodyRef.current;
    if (el === null) return;
    const h = el.getBoundingClientRect().height;
    if (h > 0) memoryOf(sessionId).set(turnKey, h);
  });

  if (folded) {
    const h = remembered ?? PLACEHOLDER_MIN_HEIGHT;
    return (
      <button
        ref={placeholderRef}
        type="button"
        className="turn-fold-placeholder"
        data-turn-key={turnKey}
        style={{ height: h }}
        aria-label={t("chat.fold.expandTurn", { n: count })}
        onClick={() => setInView(true)}
      >
        <span className="glyph">⌄</span>
        <span className="tf-text">{t("chat.fold.collapsedTurn", { n: count })}</span>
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
