/**
 * ImageGenConfigPort —— 生图渠道配置出站端口（多渠道生图批 v1；凭证派生批 v2 扩 discovered）。
 *
 * KV 单键 `imagegen_config` 全量态 JSON（makeKvConfigStore 骨架，
 * VoiceModelConfigStore 同构）。字段：defaultChannel（"" = 自动：按渠道
 * 注册序取首个可用）+ openaiModel/googleModel（"" = 渠道内置默认 = 基线
 * 首位）+ discovered（verify 动态发现清单——daemon 内部写，set 命令面不
 * 接受此字段）。
 *
 * 生效语义：运行期即热——渠道实现经 getter 每次生成读现值，改配置即热
 * 不用重启（voice adapter getModel 同构先例）。
 */

/** verify 动态发现清单条目（与 @helix/protocol ImageGenDiscoveredModelsPayload 同形）。 */
export interface ImageGenDiscoveredModels {
  readonly models: readonly string[];
  readonly fetchedAt: number;
}

/** 生图配置全量态（字段名与 @helix/protocol ImageGenConfigStatePayload 同形）。 */
export interface ImageGenConfigState {
  /** 缺省生图渠道 id（"" = 自动；枚举 IMAGEGEN_CHANNEL_IDS）。 */
  readonly defaultChannel: string;
  /** openai 渠道默认模型 id（"" = 渠道内置默认 = 基线首位）。 */
  readonly openaiModel: string;
  /** google 渠道默认模型 id（"" = 渠道内置默认 = 基线首位）。 */
  readonly googleModel: string;
  /** verify 动态发现模型清单（渠道 id → 条目；daemon 内部写）。 */
  readonly discovered: Readonly<Record<string, ImageGenDiscoveredModels>>;
}

/** 部分更新载荷（携带项写入，未携带项保留；空串 = 回落默认/自动）。 */
export interface ImageGenConfigPatch {
  readonly defaultChannel?: string;
  readonly openaiModel?: string;
  readonly googleModel?: string;
}

export interface ImageGenConfigPort {
  /** 当前生效配置（KV 不可用 → 最近已知值；初值 = 全默认）。 */
  current(): ImageGenConfigState;
  /** 部分更新写入（单写通道，落盘完成即返回；回读新现态）。 */
  set(patch: ImageGenConfigPatch): Promise<ImageGenConfigState>;
  /** verify 发现清单落库（config.verify_imagegen 成功路径内部写面）。 */
  recordDiscovered(channelId: string, models: readonly string[]): Promise<void>;
}
