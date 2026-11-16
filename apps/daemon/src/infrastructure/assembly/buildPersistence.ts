import type { Logger } from "../logging";
import type { HelixPaths } from "../paths";
import type { SessionRepositoryPort } from "../../application/ports/outbound/SessionRepositoryPort";
import type { TraceQueryPort } from "../../domain/trace/TraceQueryPort";
import { WriteQueue } from "../../adapters/driven/sqlite-session/WriteQueue";
import { SqliteSessionRepository } from "../../adapters/driven/sqlite-session/SqliteSessionRepository";
import { SqliteTraceQueryAdapter } from "../../adapters/driven/sqlite-session/SqliteTraceQueryAdapter";
import { DefaultModelStore } from "../../adapters/driven/sqlite-session/DefaultModelStore";
import { DefaultThinkingStore } from "../../adapters/driven/sqlite-session/DefaultThinkingStore";
import { CompactionConfigStore } from "../../adapters/driven/sqlite-session/CompactionConfigStore";
import { ImageConfigStore } from "../../adapters/driven/sqlite-session/ImageConfigStore";
import { SchedulingConfigStore } from "../../adapters/driven/sqlite-session/SchedulingConfigStore";
import { SandboxConfigStore } from "../../adapters/driven/sqlite-session/SandboxConfigStore";
import { ProxyConfigStore } from "../../adapters/driven/sqlite-session/ProxyConfigStore";
import { VoiceModelConfigStore } from "../../adapters/driven/sqlite-session/VoiceModelConfigStore";
import { ImageGenConfigStore } from "../../adapters/driven/sqlite-session/ImageGenConfigStore";
import { McpConfigStore } from "../../adapters/driven/sqlite-session/McpConfigStore";
import { RuntimeConfigStore } from "../../adapters/driven/sqlite-session/RuntimeConfigStore";
import { ResourceStateStore } from "../../adapters/driven/sqlite-session/ResourceStateStore";
import { DEFAULT_MODEL_ID } from "../../adapters/driven/llm";
import { DEFAULT_COMPACTION } from "../../adapters/driven/pi-engine/runtime/AgentProfile";
import { DEFAULT_SCHEDULING } from "../../domain/agent/SchedulingPolicy";
import type { SessionRunStateLike } from "../../domain/agent/ObservabilityState";

/**
 * 装配函数 ① 持久化族（architecture §4.2.1）：组合根的一部分
 * （AG-02④ 豁免面 infrastructure/assembly/**——允许 import 全部层、
 * new 具体实现的装配点）。成员：SQLite 单写队列 + 会话仓库 + trace
 * 只读面 + 运行时配置 KV + 默认模型包装 + resource_state 差异行存储。
 */
export interface PersistenceStack {
  readonly writeQueue: WriteQueue;
  readonly repository: SessionRepositoryPort;
  readonly traceQuery: TraceQueryPort;
  readonly runtimeConfig: RuntimeConfigStore;
  readonly defaultModel: DefaultModelStore;
  readonly defaultThinking: DefaultThinkingStore;
  readonly compactionConfig: CompactionConfigStore;
  readonly imageConfig: ImageConfigStore;
  readonly schedulingConfig: SchedulingConfigStore;
  readonly sandboxConfig: SandboxConfigStore;
  readonly proxyConfig: ProxyConfigStore;
  readonly voiceModelConfig: VoiceModelConfigStore;
  readonly imageGenConfig: ImageGenConfigStore;
  readonly mcpConfig: McpConfigStore;
  readonly resourceState: ResourceStateStore;
}

export function buildPersistence(deps: {
  readonly paths: HelixPaths;
  readonly logger: Logger;
  /** trace 面板 main displayState 会话运行态晚绑容器（U2：组合根建
   * registry 后回填 of；缺省冷会话 idle）。 */
  readonly traceSessionRunOf?: { of?: (sessionId: string) => SessionRunStateLike };
}): PersistenceStack {
  // ── 持久化：SQLite WAL + 单写队列（AG-06 唯一写通道； 分仓） ──
  const writeQueue = new WriteQueue(deps.paths.dbPath(), {
    onError: (error, job) => deps.logger.error(`落盘失败（${job.kind}）：${(error as Error).message}`),
  });
  const repository: SessionRepositoryPort = new SqliteSessionRepository(writeQueue);
  // trace 读面 port 手工装配（architecture.md §3.5b）：同库同表只读面，
  // 不经单写队列（AG-06 唯一写通道只约写面；读面直连 SQLite）。
  const traceQuery: TraceQueryPort = new SqliteTraceQueryAdapter(writeQueue, deps.traceSessionRunOf);
  // 运行时配置 KV（P1 T1：通用键值底座）+ 默认模型语义包装（KV 上第一个键
  // + builtin 兑底——消费面 DefaultModelPort 签名不变，只换存储底座）
  const runtimeConfig = new RuntimeConfigStore(writeQueue);
  const defaultModel = new DefaultModelStore(runtimeConfig, DEFAULT_MODEL_ID);
  // R7 全局兜底批：全局默认推理强度（KV 第二键；无 builtin 兜底——null = 未配置）
  const defaultThinking = new DefaultThinkingStore(runtimeConfig);
  // 压缩参数配置（KV 第三键；JSON 序列化；缺省回落 DEFAULT_COMPACTION）
  const compactionConfig = new CompactionConfigStore(runtimeConfig, DEFAULT_COMPACTION);
  const imageConfig = new ImageConfigStore(runtimeConfig);
  // SubAgent 调度预算（KV 第四键；config.json 瘦身迁入——运行期可调，
  // 缺省回落 domain DEFAULT_SCHEDULING）
  const schedulingConfig = new SchedulingConfigStore(runtimeConfig, DEFAULT_SCHEDULING);
  // 沙箱开关（KV 第五键；沙箱开关批——装配期定格读取，缺省回落关）
  const sandboxConfig = new SandboxConfigStore(runtimeConfig);
  // 网络代理（KV 单键 JSON proxy_config；网络代理批——进程级 proxyFetch wrapper
  // 每次请求读现值，运行期即热，缺省回落关=直连）
  const proxyConfig = new ProxyConfigStore(runtimeConfig);
  // ASR/TTS 模型配置（KV 单键 JSON voice_model_config；模型配置接入 P0——
  // 缺省回落 DEFAULT_VOICE_MODEL_CONFIG（= 原硬编码常量），运行期即热）
  const voiceModelConfig = new VoiceModelConfigStore(runtimeConfig);
  // 生图渠道配置（KV 单键 JSON imagegen_config；多渠道生图批 v1——缺省
  // 回落 DEFAULT_IMAGE_GEN_CONFIG（自动渠道+渠道内置默认模型），运行期即热）
  const imageGenConfig = new ImageGenConfigStore(runtimeConfig);
  // MCP server 声明面（config 瘦身批：mcp_server 表——config.json 段退役）
  const mcpConfig = new McpConfigStore(writeQueue);
  const resourceState = new ResourceStateStore(writeQueue);
  return { writeQueue, repository, traceQuery, runtimeConfig, defaultModel, defaultThinking, compactionConfig, imageConfig, schedulingConfig, sandboxConfig, proxyConfig, voiceModelConfig, imageGenConfig, mcpConfig, resourceState };
}
