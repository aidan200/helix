/**
 * Markdown 渲染（desk MarkdownRenderer 按 P-1 原型重织，F(7).1）：
 * 段落 / 加粗 / 行内 code chip（.bubble code.inline）/ 无序列表（violet
 * marker，CSS ::marker）/ 代码块（hud-code：语言标签行 + 5px 圆角 + pre 换行）。
 *
 * 归属 shared/ui（V2.5 体验批自 widgets/chat-stream/ui 下移——通用 md 原语
 * 多层复用（chat MessageBubble + steward 面板）；FSD 守护 AG-15 禁 features
 * →widgets 向上引，下移为唯一既复用又合规路径）。
 */
import { memo, isValidElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { useI18n } from "@/shared/i18n";

/** 递归提取 React 子树的纯文本（代码块语言行与 pre 内容用）。 */
function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

/** fenced 代码块 → hud-code 卡（语言标签行 + pre）。 */
function CodeBlock({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  let lang = "";
  let text = "";
  if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
    lang = /language-([\w-]+)/.exec(child.props.className ?? "")?.[1] ?? "";
    text = extractText(child.props.children);
  } else {
    text = extractText(children);
  }
  return (
    <div className="md-code">
      <div className="c-lang">
        <span>{lang || "text"}</span>
        <span />
      </div>
      <pre>{text}</pre>
    </div>
  );
}

/**
 * 本地路径图片降级卡（图片显示工具批，2026-11-16）：assistant 输出 md 图片
 * 语法 `![alt](/本地绝对路径)` 时聊天窗是 Web 渲染面，<img> 只会向应用
 * origin 发 404（破图，Chrome DOM 实测 naturalWidth=0）——非 http(s)/data:
 * 的 src 渲染为降级卡（alt + 路径可见可复制），提示用 display_image 展示。
 */
function LocalImageFallback({ src, alt }: { src: string; alt?: string }) {
  const { t } = useI18n();
  return (
    <span className="md-img-fallback" title={src}>
      🖼 {alt || t("chat.mdImage.fallbackAlt")} <code className="inline">{src}</code>
      <span className="hint">{t("chat.mdImage.hint")}</span>
    </span>
  );
}

/** 组件映射：inline code 加 .inline；块级 pre 整体替换为 hud-code。 */
const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // 走到这里的 code 都不在 pre 内（块级已被 CodeBlock 接管）→ inline chip
  code: ({ children }) => <code className="inline">{children}</code>,
  img: ({ src, alt }) => {
    const s = typeof src === "string" ? src : "";
    // Web 可加载的源直通（http(s)/data:；相对路径 logo 等同）；
    // 本地绝对路径 / file:// / 其他协议 → 降级卡（不产生 404 破图）
    if (s !== "" && (/^(https?:|data:)/i.test(s) || !/^(\/|file:|[a-z]+:)/i.test(s))) {
      return <img src={s} alt={alt ?? ""} loading="lazy" />;
    }
    return <LocalImageFallback src={s} alt={typeof alt === "string" ? alt : undefined} />;
  },
};

interface MarkdownMessageProps {
  text: string;
}

const MarkdownMessage = memo(function MarkdownMessage({ text }: MarkdownMessageProps) {
  if (!text.trim()) return null;
  return (
    <div className="md-body">
      {/* remark-breaks：段内单换行渲染为 <br>（聊天语义——user 多行输入与
          assistant 输出的回车可见；双换行仍分段、代码块内换行原样保留） */}
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownMessage;
