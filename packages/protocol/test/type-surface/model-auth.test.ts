/**
 * model/auth 族类型面（源 TP-v0.2-②；类型级断言 + 负向编译守护承载文件）。
 *
 * 旧文件按版本批次组织，model/auth 无独立运行时用例——其运行时契约事实由
 * catalog（全事件遍历）/ envelope（model.changed 章印）承载；本文件守护
 * model 通道分族类型面（_ModelFamily）与 auth.set_key 必填字段负向样例。
 */
import type { AuthSetKeyCommand, EventEnvelope } from "../../src/index";
import type { Equal, Expect, TypeOfChannel } from "./samples/helpers";

// ── 类型级断言（编译期；任一不满足 → tsc --noEmit 失败） ──
type _ModelFamily = Expect<
  Equal<
    TypeOfChannel<"model">,
    | "model.changed"
    | "model.get.result"
    | "model.catalog.result"
    | "model.catalog_refresh.result"
    | "model.set_default.result"
    | "model.set_thinking_default.result"
    | "model.get_default.result"
    | "config.get_compaction.result"
    | "config.set_compaction.result"
    | "config.get_image.result"
    | "config.set_image.result"
    | "config.get_scheduling.result"
    | "config.set_scheduling.result"
    | "config.get_port.result"
    | "config.set_port.result"
    | "config.get_proxy.result"
    | "config.set_proxy.result"
    | "config.get_sandbox.result"
    | "config.set_sandbox.result"
    | "config.get_kg.result"
    | "config.set_kg.result"
    | "config.get_summary.result"
    | "config.set_summary.result"
    | "config.get_voice_models.result"
    | "config.set_voice_models.result"
    | "config.get_imagegen.result"
    | "config.set_imagegen.result"
    | "config.verify_imagegen.result"
    | "auth.list.result"
    | "auth.set_key.result"
    | "auth.delete_key.result"
    | "auth.verify.result"
    | "auth.login.result"
    | "auth.logout.result"
    | "auth.prompt"
    | "auth.notify"
    | "auth.changed"
  >
>;

// ── 负向断言（编译期守护指令；运行时字面量回读见对应 test） ──
// 负向断言（v0.2）：auth.set_key 缺 apiKey
// @ts-expect-error apiKey 必填
const badSetKey: AuthSetKeyCommand = { v: "0.14", type: "auth.set_key", payload: { providerId: "moonshot" } };
