/**
 * 生图渠道设置分区（多渠道生图批 v1 + 凭证派生批 v2 + 风格对齐批 v3）。
 *
 * 结构（voice-models 卡同构——设置页表单卡既定形态）：pg 包裹 + pg-title +
 * hud-card 卡（fld/hud-label/set-inline）；数据零权威（TR-AD-8）——现态
 * config.get/set_imagegen.result 帧驱动落 draft，保存只发改动项（部分更新
 * 协议语义；空串 = 回落自动/内置默认），回执对账落值不乐观。脏态门控
 * （voiceModels 组同款）：用户编辑中不被回执覆写。
 *
 * v3（风格对齐批）：修复 v1 自造类名导致的风格漂移——set-page→pg（.pg 卡
 * 节奏/网格挂载）、pg-note→ag-note、fld-actions→set-inline、hud-select→
 * sel-wrap+sel-chev 下拉（voice TTS 音色选择同构）、裸 hud-btn/hud-btn ghost
 * →hud-btn-cyan（保存）/hud-btn-ghost（恢复默认）/hud-btn-ghost sm（验证——
 * embedding 测试钮同款）；verify 状态从纯文本升级 conn 徽标四态（embedding
 * EmbConnBadge 同族：verifying=cyan+pulse / ok=ok / fail=error+title 详因），
 * 详细文案走徽标旁 ag-note。
 *
 * v2（凭证派生批）：每渠道 verify 按钮（config.verify_imagegen 免费探活 +
 * 模型清单拉取——结果帧驱动 imageGenVerify）；模型输入 = datalist（建议清单
 * = 协议基线 IMAGEGEN_BASELINE_MODELS ∪ discovered 动态发现，自由输入永远
 * 兜底——新模型上线当天可填）；订阅后端通道不可枚举 → 状态行显示「服务端
 * 决定实际模型」真相注记。
 */
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { IMAGEGEN_BASELINE_MODELS, IMAGEGEN_CHANNEL_IDS } from "@helix/protocol";
import { useSession } from "@/entities/session/SessionContext";
import { useI18n } from "@/shared/i18n";
import { useToast } from "@/shared/ui/Toast";

type Draft = { defaultChannel: string; openaiModel: string; googleModel: string };

const EMPTY: Draft = { defaultChannel: "", openaiModel: "", googleModel: "" };

const CHANNEL_LABEL_KEY: Record<string, string> = {
  openai: "chat.settings.imageGen.openaiModel",
  google: "chat.settings.imageGen.googleModel",
};

const ImageGenSettingsSection = function ImageGenSettingsSection() {
  const { t } = useI18n();
  const toast = useToast();
  const { topology, requestImageGenConfig, setImageGenConfig, verifyImageGen } = useSession();
  const imageGen = topology.modelConfig.imageGen;
  const verify = topology.modelConfig.imageGenVerify;
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [verifying, setVerifying] = useState<Record<string, boolean>>({});
  const dirtyRef = useRef(false);
  const pendingRef = useRef(false);

  useEffect(() => {
    requestImageGenConfig();
  }, [requestImageGenConfig]);

  useEffect(() => {
    if (imageGen === null) return;
    const sync: Draft = {
      defaultChannel: imageGen.defaultChannel,
      openaiModel: imageGen.openaiModel,
      googleModel: imageGen.googleModel,
    };
    if (pendingRef.current) {
      pendingRef.current = false;
      dirtyRef.current = false;
      setDraft(sync);
      return;
    }
    if (dirtyRef.current) return; // 脏态门控：不覆写用户编辑中的草稿
    setDraft(sync);
  }, [imageGen]);

  // verify 在途位：回执到达即清（结果帧驱动 topology.imageGenVerify）
  useEffect(() => {
    setVerifying((v) => {
      const next: Record<string, boolean> = {};
      for (const id of Object.keys(v)) {
        if (v[id] === true && verify[id] === undefined) next[id] = true;
      }
      return next;
    });
  }, [verify]);

  const patchOf = (): Partial<Draft> => {
    const patch: Partial<Draft> = {};
    for (const key of ["defaultChannel", "openaiModel", "googleModel"] as const) {
      const value = draft[key].trim();
      if (value !== (imageGen?.[key] ?? "")) patch[key] = value; // 空串 = 回落自动/默认
    }
    return patch;
  };

  const onSave = () => {
    const patch = patchOf();
    if (Object.keys(patch).length === 0) return; // 无改动不发
    if (setImageGenConfig(patch) === false) {
      toast.push("err", t("chat.settings.imageGen.saveFail"));
      return;
    }
    pendingRef.current = true; // 等回执对账（不乐观落值）
  };

  const onReset = () => {
    if (setImageGenConfig({ defaultChannel: "", openaiModel: "", googleModel: "" }) === false) {
      toast.push("err", t("chat.settings.imageGen.resetFail"));
      return;
    }
    pendingRef.current = true;
  };

  const onVerify = (channel: string) => {
    if (verifyImageGen(channel) === false) {
      toast.push("err", t("chat.settings.imageGen.verifyFail"));
      return;
    }
    setVerifying((v) => ({ ...v, [channel]: true }));
  };

  /** 建议清单 = 协议基线 ∪ verify 动态发现（去重保序——基线在前）。 */
  const suggestionsOf = (channel: string): string[] => {
    const baseline = [...(IMAGEGEN_BASELINE_MODELS[channel as keyof typeof IMAGEGEN_BASELINE_MODELS] ?? [])];
    const discovered = imageGen?.discovered[channel]?.models ?? [];
    return [...new Set([...baseline, ...discovered])];
  };

  /** verify 状态行（embedding EmbConnBadge 同族四态：verifying/ok/fail；
   *  徽标 = 短状态词 + 圆点，详细文案（发现数/服务端注记/失败原因）走旁侧 ag-note）。 */
  const statusRow = (channel: string) => {
    if (verifying[channel] === true) {
      return (
        <span className="conn hud-badge hud-badge-cyan">
          <span className="hud-dot hud-dot-cyan hud-dot-pulse" aria-hidden="true" />
          {t("chat.modelsConfig.connVerifying")}
        </span>
      );
    }
    const state = verify[channel];
    if (state === undefined) return null;
    if (state.ok) {
      return (
        <>
          <span className="conn hud-badge hud-badge-ok" data-testid={`imagegen-verify-badge-${channel}`}>
            <span className="hud-dot hud-dot-ok" aria-hidden="true" />
            {t("chat.settings.imageGen.connOk")}
          </span>
          <span className="ag-note">
            {state.enumerable
              ? t("chat.settings.imageGen.verifyOk", { n: String(state.models?.length ?? 0) })
              : (state.note ?? t("chat.settings.imageGen.verifyNonEnum"))}
          </span>
        </>
      );
    }
    return (
      <>
        <span className="conn hud-badge hud-badge-error" title={state.reason ?? ""} data-testid={`imagegen-verify-badge-${channel}`}>
          <span className="hud-dot hud-dot-error" aria-hidden="true" />
          {t("chat.modelsConfig.connFailPlain")}
        </span>
        <span className="ag-note">
          {t("chat.settings.imageGen.verifyBad")}：{state.reason ?? ""}
        </span>
      </>
    );
  };

  const channelCard = (channel: string) => {
    const modelKey = channel === "openai" ? "openaiModel" : "googleModel";
    const inputId = `imagegen-model-${modelKey}`;
    const listId = `imagegen-suggest-${channel}`;
    return (
      <div className="fld" key={channel}>
        <label className="hud-label" htmlFor={inputId}>
          {t(CHANNEL_LABEL_KEY[channel] ?? "")}
        </label>
        <div className="set-inline">
          <input
            id={inputId}
            className="hud-input"
            data-testid={`imagegen-model-${modelKey}`}
            list={listId}
            value={draft[modelKey]}
            placeholder={suggestionsOf(channel)[0] ?? ""}
            onChange={(e) => {
              dirtyRef.current = true;
              setDraft((d) => ({ ...d, [modelKey]: e.target.value }));
            }}
          />
          <datalist id={listId}>
            {suggestionsOf(channel).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button
            type="button"
            className="hud-btn hud-btn-ghost sm"
            data-testid={`imagegen-verify-${channel}`}
            disabled={verifying[channel] === true}
            onClick={() => onVerify(channel)}
          >
            {t("chat.settings.imageGen.verify")}
          </button>
        </div>
        {statusRow(channel) !== null && (
          <div className="set-inline" data-testid={`imagegen-verify-status-${channel}`}>
            {statusRow(channel)}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="pg" data-imagegen-section>
      <h2 className="pg-title">{t("chat.settings.imageGen.title")}</h2>
      <div className="hud-card">
        <p className="ag-note">{t("chat.settings.imageGen.note")}</p>
        <div className="fld">
          <label className="hud-label" htmlFor="imagegen-channel">
            {t("chat.settings.imageGen.defaultChannel")}
          </label>
          <div className="set-inline">
            <div className="sel-wrap">
              <select
                id="imagegen-channel"
                className="hud-input"
                data-testid="imagegen-channel"
                value={draft.defaultChannel}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setDraft((d) => ({ ...d, defaultChannel: e.target.value }));
                }}
              >
                <option value="">{t("chat.settings.imageGen.auto")}</option>
                <option value="openai">{t("chat.settings.imageGen.channelOpenai")}</option>
                <option value="google">{t("chat.settings.imageGen.channelGoogle")}</option>
              </select>
              <span className="sel-chev">
                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
              </span>
            </div>
          </div>
        </div>
        {IMAGEGEN_CHANNEL_IDS.map((channel) => channelCard(channel))}
        <div className="fld">
          <div className="set-inline">
            <button type="button" className="hud-btn hud-btn-cyan" data-testid="imagegen-save" onClick={onSave}>
              {t("chat.settings.imageGen.save")}
            </button>
            <button type="button" className="hud-btn hud-btn-ghost" data-testid="imagegen-reset" onClick={onReset}>
              {t("chat.settings.imageGen.reset")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ImageGenSettingsSection;
