/**
 * 消息气泡（F(7).1；tokens.md 14 节形态契约）：
 * user = violet 气泡（右上角 2px 小角）+ U 头像，整行右对齐（头像居右，
 * 小角朝向头像侧）；assistant = cyan 气泡（左上角 2px 小角）+ HX 头像
 * + glow，左对齐；steer 消息带队列徽标（两态，SM-3）；气泡附带徽标
 * （steer 两态/管家来源）横排一行（.bubble-badges），不随 .col 竖向堆叠。
 * 时间轴语义分层：source=closure/progress 的系统注入条目不进气泡面
 * （MessageFlow EntryView 分发为 SystemInjectBar 细条），气泡徽标只剩
 * 用户 steer 两态。
 */
import { memo, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import type { MessageEntryDto, UsageDto } from "@helix/protocol";
import { useI18n } from "@/shared/i18n";
import { useToast } from "@/shared/ui/Toast";
import { formatTs, fmtTokens } from "@/shared/lib/format";
import { cn } from "@/shared/lib/cn";
import { LOCAL_PREFIX } from "@/entities/session/model/state";
import MarkdownMessage from "@/shared/ui/MarkdownMessage";
import ImageStrip from "@/shared/ui/ImageStrip";

/** 发送等待图标（turn-echo 批）：本地 echo（id 前缀 LOCAL_PREFIX）尚未被 daemon
 *  受理帧对账——气泡正文尾随 12px 旋转图标，回执到达换权威条目后消失。气泡
 *  形态/位置/样式与权威条目完全一致，仅多此一个标记（用户裁决 C1）。 */
function SendingIcon() {
  const { t } = useI18n();
  const label = t("chat.msg.sending");
  return <Loader2 size={12} strokeWidth={1.75} className="send-pending-icon" aria-label={label} role="img" data-testid="sending-icon" />;
}

/** steer 徽标：queued = violet 脉冲点；drained = success「已注入」（SM-3 两态）。 */
function SteerBadge({ state }: { state: "queued" | "drained" }) {
  const { t } = useI18n();
  if (state === "drained") {
    return <span className="steer-badge drained">{t("chat.steer.drained")}</span>;
  }
  return (
    <span className="steer-badge">
      <span className="q-dot" />
      {t("chat.steer.queued")}
    </span>
  );
}

/** 管家投递来源徽标（B1：source="steward" 的 user 条目——SteerBadge 旁并
 *  排，与手动输入可辨（G7）。 */
function StewardSourceBadge() {
  const { t } = useI18n();
  return <span className="steer-badge steward-src">{t("chat.steer.stewardBadge")}</span>;
}

/** 轮末复制按钮（turn-usage 后 meta 行内）：复制本回合最终回复原文
 *  （entry.content markdown 原文）；图标就地切 ✓ 1.5s 复位（与登录代码
 *  复制同反馈模式）；失败 toast err 不静默（trace 复制降级同口径）。 */
function TurnCopyButton({ content }: { content: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const onCopy = () => {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard === undefined) {
      toast.push("err", t("chat.msg.copyFailed"));
      return;
    }
    clipboard.writeText(content).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => toast.push("err", t("chat.msg.copyFailed")),
    );
  };
  const label = copied ? t("chat.msg.copied") : t("chat.msg.copyTurn");
  return (
    <button
      type="button"
      className={copied ? "turn-copy copied" : "turn-copy"}
      title={label}
      aria-label={label}
      onClick={onCopy}
    >
      {copied ? <Check size={12} strokeWidth={1.75} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.75} aria-hidden="true" />}
    </button>
  );
}

interface MessageBubbleProps {
  entry: MessageEntryDto;
  /** 流式中的 assistant 气泡（尾部光标 + 边框提亮） */
  streaming?: boolean;
  /** 流式文本（streaming=true 时替代 markdown 正文，末尾接光标） */
  streamingText?: string;
  /**
   * 本轮 token 用量（轮末显示面，assistant meta 行 who·ts 同行右侧）：
   * 调用方按 entry.turnId 查 SessionState.turnUsage 解析后传入；未到账/
   * 无 turnId/无账目 = undefined → 不显示（骨架免闪烁，不错位占位）。
   */
  turnUsage?: UsageDto;
}

/** 轮用量成本格式化：≥0.01 两位小数（与顶栏同观感）；小成本四位（不把分以下抹成 $0.00）。 */
function fmtTurnCost(cost: number): string {
  return cost >= 0.01 ? cost.toFixed(2) : cost.toFixed(4);
}

const MessageBubble = memo(function MessageBubble({
  entry,
  streaming = false,
  streamingText,
  turnUsage,
}: MessageBubbleProps) {
  const { t } = useI18n();
  const isUser = entry.role === "user";
  // turn-echo：本地 echo 未对账 = 发送中（判别用 id 前缀而非 clientId 存在性——
  // 权威条目也带 clientId 但不是 echo）
  const isSending = isUser && entry.id.startsWith(LOCAL_PREFIX);
  // F-jitter：流式高度单调锁——流式 markdown 逐 token 流入时语法结构切换
  // （**粗体**/`code`/围栏闭合瞬间字符宽度消失→折行减少）会让渲染高度
  // 非单调回落；贴底逻辑（MessageFlow scrollTop=scrollHeight）把收缩传导
  // 为内容下弹、下个 delta 又上移 = 流式输出上下抖动（实测 -18px V 型
  // 轨迹，与用户输入无关）。锁 = streaming 态 bubble min-height 跟踪
  // 历史最大高度，流式中只增不减；转正（streaming 由 true 转 false）由本
  // effect 显式清锁回真实高度——同实例转正不依赖卸载换实例（换 entry 实例
  // 重建路径本无锁）。
  const bubbleRef = useRef<HTMLDivElement>(null);
  const streamMaxHRef = useRef(0);
  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el) return;
    if (!streaming) {
      // 转正解除：清锁（min-height 归零）与峰值基线复位，按真实高度渲染
      streamMaxHRef.current = 0;
      el.style.minHeight = "";
      return;
    }
    // jsdom 无布局（offsetHeight=0）：不落锁，交还真实高度（测试需 mock）
    const h = el.offsetHeight;
    if (h > streamMaxHRef.current) {
      streamMaxHRef.current = h;
      el.style.minHeight = `${h}px`;
    }
  }, [streaming, streamingText]);
  return (
    <div className={cn("msg", isUser ? "user" : "assistant", streaming && "streaming")}>
      <div className="avatar">{isUser ? "U" : "HX"}</div>
      <div className="col">
        <div className="meta">
          <span className="who">{isUser ? t("chat.msg.you") : t("chat.msg.agent")}</span>
          <span className="ts">{formatTs(entry.ts, t("chat.tsFormat"))}</span>
          {/* 轮末 token 用量（assistant 专用；未到账/无 turnId/无账目不显示）+ 复制按钮 */}
          {!isUser && turnUsage !== undefined && (
            <>
              <span className="turn-usage">
                ↑ {fmtTokens(turnUsage.input)} ↓ {fmtTokens(turnUsage.output)} · ${fmtTurnCost(turnUsage.cost)}
              </span>
              <TurnCopyButton content={entry.content} />
            </>
          )}
        </div>
        {(entry.steerState || entry.source === "steward") && (
          <div className="bubble-badges">
            {entry.steerState && <SteerBadge state={entry.steerState} />}
            {entry.source === "steward" && <StewardSourceBadge />}
          </div>
        )}
        <div className="bubble" ref={bubbleRef}>
          {streaming ? (
            <>
              <MarkdownMessage text={streamingText ?? ""} />
              <span className="stream-cursor" />
            </>
          ) : (
            <MarkdownMessage text={entry.content} />
          )}
          {/* turn-echo：发送等待图标（本地 echo 未受理）——正文尾随内联，与文字同行 */}
          {isSending && <SendingIcon />}
          {/* T9 图片附件缩略图（v0.10 MessageEntryDto.images；仅 user 消息携带） */}
          {entry.images && entry.images.length > 0 && <ImageStrip images={entry.images} />}
        </div>
      </div>
    </div>
  );
});

export default MessageBubble;
