/**
 * ImageStrip —— 图片缩略图行（T9 图片上下行共用渲染件）：
 * - 缩略图行：每张图一个缩略按钮（data URL 直载，无跨域问题）；
 * - 点击放大：lightbox 覆盖层（role=dialog aria-modal）承载大图；关闭面 =
 *   Esc / 点遮罩 / 右下角 ✕ 钮（2026-11-24：大图本体点击不关且不承担关闭
 *   语义——缩放与关闭分离，防误触）；焦点契约：开层移焦到 dialog 容器，
 *   关层还原到开层前元素（无全量焦点圈，键盘 Tab 可走底页——低危保守取舍）。
 * - lightbox 经 createPortal 渲染到 document.body（2026-11-24 回归修复）：
 *   内联渲染时 fixed inset:0 被消息流祖先囚禁（.tool-card/.msg 的 log-rise
 *   transform 动画层 = containing block + stacking context + overflow 裁剪，
 *   WKWebView 合成层缓存使其长期存在）——遮罩被裁成卡片盒大小且被展开
 *   侧栏盖住；portal 到 body 后 fixed/z-index 回根级生效。
 * - 多级缩放（2026-11-24）：点大图本体档位循环 fit → 1× → 2× → 4× → fit
 *   （fit=90vw/90vh 适应窗口，数值档=transform scale 原大倍率；4× 长边
 *   6144px 供细节检视，溢出可拖动滚动平移）；缩放是查看态，重开复位 fit。
 * - 禁选中（2026-11-24）：lightbox 容器挂 no-select（user-select:none）——
 *   双击大图不产生原生文本选择的蓝色覆盖层，不影响观察。
 * - user 气泡（MessageEntryDto.images）与工具卡（ToolCallEntryDto.images）
 *   复用同一组件。
 * - 原图按需（图片下行三级管线批）：images 恒为缩略副本（wire 常驻）；点开放大
 *   时若有 loadOriginal 则拉原图——拉到前先显缩略图（立即可见）、拉到后换 src；
 *   返回 null（库中无原图）维持缩略图。关闭时 onClose 通知调用方释放原图
 *   （原图生命周期 = 放大查看期，不常驻 store）。无 loadOriginal = 旧行为。
 * 纯展示纪律：数据只来自 props（data URL 数组 + 回调），零 entities/session 依赖。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/shared/i18n";

interface ImageStripProps {
  /** base64 data URL 数组（协议 v0.10 images；空数组不渲染）；非 data:image 项按省略注记降级渲染 */
  images: readonly string[];
  /** 按需拉原图（可选）：返回 dataURL；null = 库中无原图（维持缩略图）。
   *  缺省 = images 项即原图（旧行为）。 */
  loadOriginal?: (index: number) => Promise<string | null>;
  /** lightbox 关闭回调（可选）：调用方在此释放原图槽。 */
  onClose?: () => void;
}

/** 图片项合法源判据（协议 v0.10 images 契约 = dataURL）。 */
const DATA_IMAGE_RE = /^data:image\//i;

/** 缩放档位序列：fit（适应窗口）→ 1×/2×/4×（原大倍率）→ 循环复位 fit。 */
const ZOOM_LEVELS = ["fit", "1", "2", "4"] as const;
type ZoomLevel = (typeof ZOOM_LEVELS)[number];

/** 档位循环前进一步：fit→1×→2×→4×→fit（未知值防御回落 fit）。 */
function nextZoom(z: ZoomLevel): ZoomLevel {
  const order: readonly ZoomLevel[] = ["fit", "1", "2", "4"];
  const idx = order.indexOf(z);
  return idx < 0 ? "fit" : order[(idx + 1) % order.length]!;
}

const ImageStrip = function ImageStrip({ images, loadOriginal, onClose }: ImageStripProps) {
  const { t } = useI18n();
  const [enlarged, setEnlarged] = useState<number | null>(null);
  /** 放大中的原图（按需拉取态）：undefined = 拉取中/无原图（显缩略图）。 */
  const [original, setOriginal] = useState<string | null | undefined>(undefined);
  const enlargedRef = useRef<number | null>(null);
  /** 缩放查看态：档位循环（见 ZOOM_LEVELS）；开层复位 fit。 */
  const [zoom, setZoom] = useState<ZoomLevel>("fit");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  /** 开层前焦点元素（关层还原；null = 无还原面）。 */
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // lightbox 开层：Esc 关闭 + 焦点移入 dialog（关层回还焦点）+ 缩放复位 fit。
  // 点遮罩 / ✕ 钮关闭；点大图本体只切换缩放档位（关闭语义已分离）。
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

  // 原图按需（图片下行三级管线批）：开层拉原图——期间 original=undefined 显
  // 缩略图（立即可见）；拉到换 src；null 维持缩略图（库中无原图）。关层清态 +
  // onClose 通知调用方释放原图槽（原图生命周期 = 放大查看期）。enlarged 切换
  // 时作废过期结果（快速连点不同图）；无 loadOriginal = images 即原图（旧行为）。
  useEffect(() => {
    if (enlarged === null) {
      if (enlargedRef.current !== null) {
        enlargedRef.current = null;
        setOriginal(undefined);
        onClose?.();
      }
      return;
    }
    enlargedRef.current = enlarged;
    if (loadOriginal === undefined) return;
    const idx = enlarged;
    setOriginal(undefined);
    let cancelled = false;
    void loadOriginal(idx).then(
      (url) => {
        if (!cancelled) setOriginal(url);
      },
      () => {
        if (!cancelled) setOriginal(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enlarged, loadOriginal]);

  if (images.length === 0) return null;
  const thumb = enlarged !== null ? images[enlarged] : undefined;
  const current = original !== undefined && original !== null ? original : thumb;
  /** 放大层是否仍是缩略图（按需拉原图中 / 库中无原图）——title 提示区分。 */
  const showingThumb = enlarged !== null && (original === undefined || original === null);

  /** 点大图本体：档位循环前进一步（fit→1×→2×→4×→fit）。 */
  const stepZoom = () => setZoom(nextZoom);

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
            className="img-lightbox no-select"
            data-zoom={zoom}
            role="dialog"
            aria-modal="true"
            aria-label={t("chat.attach.enlarge")}
            tabIndex={-1}
          >
            {/* 滚动 viewport 层：独立于 ✕ 钮（2026-11-24）——缩放档下平移/
                滚动只作用于本层，钮物理上滚不走；点本层空白（非 img）= 遮罩
                关闭语义。父层 backdrop-filter 使 fixed 退化，钮不用 fixed。 */}
            <div className="img-lightbox-viewport" onClick={(e) => {
              if (e.target === e.currentTarget) setEnlarged(null);
            }}>
              <img
                src={current}
                alt={t("chat.attach.imageAlt", { n: (enlarged ?? 0) + 1 })}
                title={
                  t("chat.attach.zoomHint", { level: zoom === "fit" ? "fit" : `${zoom}×` }) +
                  (showingThumb && loadOriginal !== undefined ? ` · ${t("chat.attach.thumbnailOnly")}` : "")
                }
                draggable={false}
                onClick={stepZoom}
              />
            </div>
            <button
              type="button"
              className="img-lightbox-close"
              aria-label={t("chat.attach.close")}
              onClick={(e) => {
                e.stopPropagation();
                setEnlarged(null);
              }}
            >
              ✕
            </button>
          </div>,
          document.body,
        )}
    </>
  );
};

export default ImageStrip;
