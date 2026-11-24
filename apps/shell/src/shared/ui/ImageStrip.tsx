/**
 * ImageStrip —— 图片缩略图行（T9 图片上下行共用渲染件）：
 * - 缩略图行：每张图一个缩略按钮（data URL 直载，无跨域问题）；
 * - 点击放大：lightbox 覆盖层（role=dialog aria-modal）承载大图；关闭面 =
 *   Esc / 点遮罩（大图本体点击不关——避免误触关掉正在看的图）；
 *   焦点契约：开层移焦到 dialog 容器，关层还原到开层前元素（无全量焦点圈，
 *   键盘 Tab 可走底页——低危保守取舍）。
 * - lightbox 经 createPortal 渲染到 document.body（2026-11-24 回归修复）：
 *   内联渲染时 fixed inset:0 被消息流祖先囚禁（.tool-card/.msg 的 log-rise
 *   transform 动画层 = containing block + stacking context + overflow 裁剪，
 *   WKWebView 合成层缓存使其长期存在）——遮罩被裁成卡片盒大小且被展开
 *   侧栏盖住；portal 到 body 后 fixed/z-index 回根级生效。
 * - 点击大图切换缩放：fit（适应窗口 90vw/90vh）↔ natural（100% 原大，
 *   溢出可滚动平移）；缩放是查看态，重新打开复位 fit。
 * - user 气泡（MessageEntryDto.images）与工具卡（ToolCallEntryDto.images）
 *   复用同一组件。
 * 纯展示纪律：数据只来自 props（data URL 数组），零 entities/session 依赖。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/shared/i18n";

interface ImageStripProps {
  /** base64 data URL 数组（协议 v0.10 images；空数组不渲染）；非 data:image 项按省略注记降级渲染 */
  images: readonly string[];
}

/** 图片项合法源判据（协议 v0.10 images 契约 = dataURL）。 */
const DATA_IMAGE_RE = /^data:image\//i;

const ImageStrip = function ImageStrip({ images }: ImageStripProps) {
  const { t } = useI18n();
  const [enlarged, setEnlarged] = useState<number | null>(null);
  /** 缩放查看态：fit（适应窗口）↔ natural（100% 原大可平移）；开层复位 fit。 */
  const [zoom, setZoom] = useState<"fit" | "natural">("fit");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  /** 开层前焦点元素（关层还原；null = 无还原面）。 */
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // lightbox 开层：Esc 关闭 + 焦点移入 dialog（关层回还焦点）+ 缩放复位 fit。
  // 点遮罩关闭 = onClick 判 target===currentTarget（大图/内容点击不关）。
  useEffect(() => {
    if (enlarged === null) return;
    setZoom("fit");
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEnlarged(null);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      restoreFocusRef.current?.focus();
      restoreFocusRef.current = null;
    };
  }, [enlarged]);

  if (images.length === 0) return null;
  const current = enlarged !== null ? images[enlarged] : undefined;

  return (
    <>
      <div className="img-strip">
        {images.map((src, i) =>
          // 协议契约 images 是 dataURL 数组；非 data:image 项 = 快照面 capImagesBytes
          // 替换的省略注记（原图在会话库）——当 src 渲染只会破图问号，降级为
          // 可读说明卡（title 携原文，可见可复制；无放大语义）。
          DATA_IMAGE_RE.test(src) ? (
            <button
              key={i}
              type="button"
              className="img-thumb"
              aria-label={t("chat.attach.enlarge")}
              onClick={() => setEnlarged(i)}
            >
              <img src={src} alt={t("chat.attach.imageAlt", { n: i + 1 })} loading="lazy" />
            </button>
          ) : (
            <span key={i} className="img-note" title={src}>
              🖼 {src}
            </span>
          ),
        )}
      </div>
      {current !== undefined &&
        createPortal(
          <div
            ref={dialogRef}
            className="img-lightbox"
            data-zoom={zoom}
            role="dialog"
            aria-modal="true"
            aria-label={t("chat.attach.enlarge")}
            tabIndex={-1}
            onClick={(e) => {
              // 点遮罩才关：大图本体（或未来内嵌内容）点击不关
              if (e.target === e.currentTarget) setEnlarged(null);
            }}
          >
            <img
              src={current}
              alt={t("chat.attach.imageAlt", { n: (enlarged ?? 0) + 1 })}
              title={zoom === "fit" ? t("chat.attach.zoomNatural") : t("chat.attach.zoomFit")}
              onClick={() => setZoom((z) => (z === "fit" ? "natural" : "fit"))}
            />
          </div>,
          document.body,
        )}
    </>
  );
};

export default ImageStrip;
