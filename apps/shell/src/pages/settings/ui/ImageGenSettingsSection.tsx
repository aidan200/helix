/**
 * 生图渠道设置分区（多渠道生图批 v1）。
 *
 * 结构（GeneralSettingsSection 同构）：pg-title + hud-card 卡（fld/hud-label/
 * hud-btn）；数据零权威（TR-AD-8）——现态 config.get/set_imagegen.result 帧驱动
 * 落 draft，保存只发改动项（部分更新协议语义；空串 = 回落自动/内置默认），
 * 回执对账落值不乐观。脏态门控（voiceModels 组同款）：用户编辑中不被回执覆写。
 */
import { useEffect, useRef, useState } from "react";
import { useSession } from "@/entities/session/SessionContext";
import { useI18n } from "@/shared/i18n";
import { useToast } from "@/shared/ui/Toast";

type Draft = { defaultChannel: string; openaiModel: string; googleModel: string };

const EMPTY: Draft = { defaultChannel: "", openaiModel: "", googleModel: "" };

const ImageGenSettingsSection = function ImageGenSettingsSection() {
  const { t } = useI18n();
  const toast = useToast();
  const { topology, requestImageGenConfig, setImageGenConfig } = useSession();
  const imageGen = topology.modelConfig.imageGen;
  const [draft, setDraft] = useState<Draft>(EMPTY);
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

  const field = (key: "openaiModel" | "googleModel", labelKey: string, placeholder: string) => (
    <div className="fld">
      <span className="hud-label">{t(labelKey)}</span>
      <input
        className="hud-input"
        data-testid={`imagegen-model-${key}`}
        value={draft[key]}
        placeholder={placeholder}
        onChange={(e) => {
          dirtyRef.current = true;
          setDraft((d) => ({ ...d, [key]: e.target.value }));
        }}
      />
    </div>
  );

  return (
    <div className="set-page" data-imagegen-section>
      <h2 className="pg-title">{t("chat.settings.imageGen.title")}</h2>
      <div className="hud-card">
        <p className="pg-note">{t("chat.settings.imageGen.note")}</p>
        <div className="fld">
          <span className="hud-label">{t("chat.settings.imageGen.defaultChannel")}</span>
          <select
            className="hud-select"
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
        </div>
        {field("openaiModel", "chat.settings.imageGen.openaiModel", "gpt-image-1.5")}
        {field("googleModel", "chat.settings.imageGen.googleModel", "gemini-nano-banana-2.1")}
        <div className="fld">
          <span className="hud-label" />
          <span className="fld-actions">
            <button type="button" className="hud-btn" data-testid="imagegen-save" onClick={onSave}>
              {t("chat.settings.imageGen.save")}
            </button>
            <button type="button" className="hud-btn ghost" data-testid="imagegen-reset" onClick={onReset}>
              {t("chat.settings.imageGen.reset")}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
};

export default ImageGenSettingsSection;
