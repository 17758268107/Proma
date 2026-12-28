/**
 * 渠道（Channel）相关类型定义
 *
 * 渠道是用户配置的 AI 供应商连接，包含 API Key、模型列表等信息。
 * API Key 使用 Electron safeStorage 加密后存储在本地配置文件中。
 */

import type { AgentThinkingLevel } from './agent'

/**
 * 支持的 AI 供应商类型
 */
export type ProviderType =
  | 'anthropic'
  | 'anthropic-compatible'
  | 'openai'
  | 'openai-responses'
  | 'deepseek'
  | 'google'
  | 'kimi-api'
  | 'kimi-coding'
  /** 仅用于识别并清理存量渠道；不再支持创建或请求。 */
  | 'opencode-go-openai'
  | 'zhipu'
  | 'zhipu-coding'
  | 'zhipu-coding-team'
  | 'minimax'
  | 'doubao-api'
  | 'qwen'
  | 'qwen-anthropic'
  | 'qwen-token-plan'
  | 'xiaomi'
  | 'xiaomi-token-plan'
  | 'openai-codex'
  | 'github-copilot'
  | 'xai'
  | 'google-ai-ultra'
  /**
   * OpenAI Chat Completions 的自定义请求地址。
   *
   * Chat 会原样请求 `baseUrl`；`openai` 则将其视为协议根地址并自动补
   * `/chat/completions`。这保留了接入自定义网关的能力。
   */
  | 'custom'

/**
 * 各供应商的默认 Base URL
 */
export const PROVIDER_DEFAULT_URLS: Record<ProviderType, string> = {
  anthropic: 'https://api.anthropic.com',
  'anthropic-compatible': '',
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/anthropic',
  google: 'https://generativelanguage.googleapis.com',
  'kimi-api': 'https://api.moonshot.cn/anthropic',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  'opencode-go-openai': '', // 迁移占位；不再提供默认请求地址。
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  'zhipu-coding': 'https://open.bigmodel.cn/api/anthropic',
  'zhipu-coding-team': 'https://open.bigmodel.cn/api/anthropic',
  minimax: 'https://api.minimaxi.com/anthropic',
  // 火山引擎 API 使用官方 OpenAI 兼容协议根地址。
  'doubao-api': 'https://ark.cn-beijing.volces.com/api/v3',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  'qwen-anthropic': 'https://dashscope.aliyuncs.com/apps/anthropic',
  // Token Plan Anthropic endpoint is provided as a complete messages URL.
  'qwen-token-plan': 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages',
  xiaomi: 'https://api.xiaomimimo.com/anthropic',
  'xiaomi-token-plan': 'https://token-plan-cn.xiaomimimo.com/anthropic',
  // 订阅登录渠道的 baseUrl 由 Pi SDK 内部管理，无需用户填写。
  'openai-codex': '',
  'github-copilot': '',
  xai: '',
  'google-ai-ultra': '',
  custom: '',
}

/**
 * 供应商显示名称
 */
export const PROVIDER_LABELS: Record<ProviderType, string> = {
  anthropic: 'Anthropic',
  'anthropic-compatible': 'Anthropic 兼容格式',
  openai: 'OpenAI',
  'openai-responses': 'OpenAI Responses 格式',
  deepseek: 'DeepSeek',
  // 按实际服务如实命名：BYOK 走的是 AI Studio 的 generativelanguage 端点，
  // 不是 Vertex AI（v0.22.60 对齐）。
  google: 'Google AI Studio',
  'kimi-api': 'Kimi API',
  'kimi-coding': 'Kimi Coding Plan',
  'opencode-go-openai': 'OpenCode Go',
  zhipu: '智谱 AI',
  'zhipu-coding': '智谱 Coding Plan',
  'zhipu-coding-team': '智谱 Coding Plan 团队版',
  minimax: 'MiniMax (API&编程包)',
  'doubao-api': '火山引擎 API',
  qwen: '通义千问',
  'qwen-anthropic': '通义千问 (Anthropic 协议·旧版)',
  'qwen-token-plan': '通义千问 Token Plan',
  xiaomi: '小米 MiMo (API)',
  'xiaomi-token-plan': '小米 MiMo Token Plan',
  'openai-codex': 'ChatGPT 订阅 (Codex)',
  'github-copilot': 'GitHub Copilot 订阅',
  xai: 'xAI 订阅 (Grok)',
  'google-ai-ultra': 'Google AI Ultra 订阅',
  custom: 'OpenAI Chat Completions（自定义地址）',
}

/**
 * 支持 Claude Agent Core 的供应商类型
 *
 * Claude Agent SDK 通过 Anthropic 兼容协议调用 `/v1/messages` 端点，
 * 因此所有 Anthropic 协议兼容的供应商都可以用于 Agent。
 */


export interface ZhipuTeamCredentials {
  apiKey: string
  organization?: string
  project?: string
}

function normalizeZhipuCredentialKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]/g, '')
}

export function parseZhipuTeamCredentials(secret: string): ZhipuTeamCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null

  const pick = (record: Record<string, unknown>): ZhipuTeamCredentials | null => {
    const normalized = new Map<string, string>()
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && value.trim()) {
        normalized.set(normalizeZhipuCredentialKey(key), value.trim())
      }
    }
    const apiKey = normalized.get('apikey')
      ?? normalized.get('apitoken')
      ?? normalized.get('token')
      ?? normalized.get('authorization')
      ?? normalized.get('auth')
      ?? normalized.get('bearer')
    const organization = normalized.get('bigmodelorganization') ?? normalized.get('organization') ?? normalized.get('org')
    const project = normalized.get('bigmodelproject') ?? normalized.get('project')
    if (!apiKey) return null
    return { apiKey, organization, project }
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return pick(parsed as Record<string, unknown>)
      }
    } catch {
      return null
    }
  }

  const entries: Record<string, string> = {}
  for (const part of trimmed.split(/[;\n]+/)) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    entries[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return pick(entries)
}

export function extractZhipuCodingTeamApiToken(secret: string): string {
  const credentials = parseZhipuTeamCredentials(secret)
  if (credentials) return credentials.apiKey
  const trimmed = secret.trim()
  return trimmed || secret
}

/**
 * ChatGPT (OpenAI Codex) OAuth 凭据。
 *
 * 复用 Channel.apiKey 字段承载：序列化为 JSON 后经 safeStorage 加密存储，
 * 与 zhipu-coding-team 的结构化 secret 同一套「凭据塞进 apiKey 字段」模式，
 * 避免为 OAuth 单独扩展存储 schema。字段命名对齐 Pi SDK 的 OAuthCredentials
 * （access/refresh/expires），expires 为 Unix 毫秒时间戳。
 */
export interface CodexOAuthCredentials {
  /** access token（作为 bearer token 传给 Pi SDK provider） */
  access: string
  /** refresh token（过期时用于换取新 token） */
  refresh: string
  /** access token 过期时间戳（Unix 毫秒） */
  expires: number
  /** 可选：从 id_token 解析出的账号标识，用于展示登录身份 */
  accountId?: string
}

/** 将 OAuth 凭据序列化为存入 apiKey 字段的 JSON 字符串。 */
export function serializeCodexCredentials(credentials: CodexOAuthCredentials): string {
  return JSON.stringify(credentials)
}

/** 从 apiKey 字段解析 OAuth 凭据；非合法 JSON 或缺少必需字段时返回 null。 */
export function parseCodexCredentials(secret: string): CodexOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<CodexOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return {
        access: parsed.access,
        refresh: parsed.refresh,
        expires: parsed.expires,
        ...(typeof parsed.accountId === 'string' && parsed.accountId ? { accountId: parsed.accountId } : {}),
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * 判断 OAuth 凭据是否已过期或即将过期。
 *
 * 默认预留 60s 时钟偏移余量，确保 access token 在真正过期前就触发刷新，
 * 避免边界请求打出去才发现过期。
 */
export function isCodexCredentialExpired(credentials: CodexOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/** GitHub Copilot 订阅 OAuth 凭据。 */
export interface GithubCopilotOAuthCredentials {
  /** Copilot API access token。 */
  access: string
  /** GitHub device-code OAuth token，用于续签 Copilot token。 */
  refresh: string
  /** Copilot access token 过期时间（Unix 毫秒）。 */
  expires: number
  /** GitHub Enterprise Server 域名；未填写时使用 github.com。 */
  enterpriseUrl?: string
  /** 当前订阅和组织策略实际允许使用的模型 ID。 */
  availableModelIds: string[]
}

/** 仅持久化 GitHub Copilot OAuth 的业务字段，隔离 Pi runtime 的临时字段（如 type）。 */
export function serializeGithubCopilotCredentials(credentials: GithubCopilotOAuthCredentials): string {
  return JSON.stringify({
    access: credentials.access,
    refresh: credentials.refresh,
    expires: credentials.expires,
    ...(credentials.enterpriseUrl ? { enterpriseUrl: credentials.enterpriseUrl } : {}),
    availableModelIds: [...new Set(credentials.availableModelIds)],
  })
}

export function parseGithubCopilotCredentials(secret: string): GithubCopilotOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<GithubCopilotOAuthCredentials>
    if (typeof parsed.access !== 'string' || !parsed.access
      || typeof parsed.refresh !== 'string' || !parsed.refresh
      || typeof parsed.expires !== 'number'
      || !Array.isArray(parsed.availableModelIds)
      || !parsed.availableModelIds.every((id) => typeof id === 'string')) {
      return null
    }
    return {
      access: parsed.access,
      refresh: parsed.refresh,
      expires: parsed.expires,
      availableModelIds: [...new Set(parsed.availableModelIds)],
      ...(typeof parsed.enterpriseUrl === 'string' && parsed.enterpriseUrl ? { enterpriseUrl: parsed.enterpriseUrl } : {}),
    }
  } catch {
    return null
  }
}

export function isGithubCopilotCredentialExpired(credentials: GithubCopilotOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * xAI（Grok/X 订阅）OAuth 凭据。
 *
 * 与 Codex 一样序列化后放入 Channel.apiKey，并由 Electron safeStorage 加密。
 * Pi 的内置 xAI provider 使用 access / refresh / expires 来自动续期。
 */
export interface XaiOAuthCredentials {
  access: string
  refresh: string
  expires: number
}

export function serializeXaiCredentials(credentials: XaiOAuthCredentials): string {
  return JSON.stringify(credentials)
}

export function parseXaiCredentials(secret: string): XaiOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<XaiOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return { access: parsed.access, refresh: parsed.refresh, expires: parsed.expires }
    }
  } catch {
    return null
  }
  return null
}

export function isXaiCredentialExpired(credentials: XaiOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * Google AI Ultra 订阅 OAuth 凭据。
 *
 * pi-ai SDK 的 google-ai-ultra provider 使用 DPoP（RFC 9449）认证：
 * access token 通过 DPoP header 发送，dpopKey 是 JWK 格式的密钥对，
 * dpopNonce 是服务端下发的 nonce 值。
 */
export interface GoogleAiUltraOAuthCredentials {
  access: string
  refresh: string
  expires: number
  /** DPoP 私钥（JWK 格式），pi-ai SDK 生成。 */
  dpopKey?: Record<string, string>
  /** DPoP nonce，服务端下发。 */
  dpopNonce?: string
}

export function serializeGoogleAiUltraCredentials(credentials: GoogleAiUltraOAuthCredentials): string {
  return JSON.stringify(credentials)
}

export function parseGoogleAiUltraCredentials(secret: string): GoogleAiUltraOAuthCredentials | null {
  if (typeof secret !== 'string' || !secret.trim()) return null
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<GoogleAiUltraOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return {
        access: parsed.access,
        refresh: parsed.refresh,
        expires: parsed.expires,
        dpopKey: parsed.dpopKey,
        dpopNonce: parsed.dpopNonce,
      }
    }
  } catch {
    return null
  }
  return null
}

export function isGoogleAiUltraCredentialExpired(credentials: GoogleAiUltraOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * 渠道中的模型配置
 *
 * 能力字段（上下文窗口 / 图像输入 / 推理档位）均为可选：
 * 存量渠道与第三方网关拉取的模型不带这些字段时，行为与扩展前完全一致，
 * 由 `model-catalog` 的目录解析回退补齐。
 */
export interface ChannelModel {
  /** 模型唯一标识（如 claude-sonnet-4-5-20250929） */
  id: string
  /** 模型显示名称 */
  name: string
  /** 是否启用 */
  enabled: boolean
  /** 来源标记：手动添加的模型在拉取供应商列表时保留，不会被覆盖清除 */
  source?: 'manual' | 'fetched'
  /** 上下文窗口（token 数）。缺省时按模型家族推断。 */
  contextWindow?: number
  /** 是否支持图像输入。缺省时按渠道能力推断。 */
  supportsImageInput?: boolean
  /** 该模型支持的推理档位集合（按官方 SKU 定义）。缺省时按 reasoning profile 解析。 */
  reasoningLevels?: readonly AgentThinkingLevel[]
  /** 默认推理档位；必须是 `reasoningLevels` 中的一项。 */
  defaultReasoningLevel?: AgentThinkingLevel
}

/**
 * 渠道配置
 *
 * 存储在 ~/.proma/channels.json 中，apiKey 字段为加密后的 base64 字符串
 */
export interface Channel {
  /** 渠道唯一标识 */
  id: string
  /** 渠道名称（用户自定义） */
  name: string
  /** AI 供应商类型 */
  provider: ProviderType
  /** API Base URL */
  baseUrl: string
  /** 加密后的 API Key（base64 编码） */
  apiKey: string
  /** 可用模型列表 */
  models: ChannelModel[]
  /** 是否启用 */
  enabled: boolean
  /** 创建时间戳 */
  createdAt: number
  /** 更新时间戳 */
  updatedAt: number
}

/**
 * 创建渠道时的输入数据（apiKey 为明文）
 */
export interface ChannelCreateInput {
  name: string
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key，主进程会加密后存储 */
  apiKey: string
  models: ChannelModel[]
  enabled: boolean
}

/**
 * 更新渠道时的输入数据（所有字段可选）
 */
export interface ChannelUpdateInput {
  name?: string
  provider?: ProviderType
  baseUrl?: string
  /** 明文 API Key，为空字符串表示不更新 */
  apiKey?: string
  models?: ChannelModel[]
  enabled?: boolean
}

/**
 * 渠道配置文件格式
 */
export interface ChannelsConfig {
  /** 配置版本号 */
  version: number
  /** 已应用的一次性预设模型更新 ID，避免重复补回用户已删除的候选模型 */
  appliedPresetModelUpdates?: string[]
  /** 渠道列表 */
  channels: Channel[]
}

/**
 * 连接测试失败的归一化分类
 *
 * 以 HTTP 状态码为主轴判定；UI 可据此渲染不同提示 / 图标，
 * 而无需解析 message 字符串。
 */
export type ChannelTestErrorType =
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limit'
  | 'quota'
  | 'bad_request'
  | 'server'
  | 'network'
  | 'timeout'
  | 'unknown'

/**
 * 连接测试结果
 */
export interface ChannelTestResult {
  /** 是否成功 */
  success: boolean
  /** 结果消息（含分类提示与脱敏后的供应商摘要） */
  message: string
  /** 归一化错误分类，成功时为空 */
  errorType?: ChannelTestErrorType
  /** HTTP 状态码，网络 / 超时等无响应异常时为空 */
  statusCode?: number
  /** 供应商原始错误摘要，已脱敏并截断 */
  detail?: string
}

/**
 * 拉取模型的输入参数（无需已保存的渠道，直接传入凭证）
 */
export interface FetchModelsInput {
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key */
  apiKey: string
}

/**
 * 直接测试渠道连接的输入参数（无需已保存的渠道，直接传入凭证）
 */
export interface ChannelDirectTestInput {
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key */
  apiKey: string
  /** 用于 messages 端点测试的模型 ID；不需要模型的供应商可忽略 */
  modelId?: string
}

/**
 * 拉取模型的结果
 */
export interface FetchModelsResult {
  /** 是否成功 */
  success: boolean
  /** 结果消息 */
  message: string
  /** 获取到的模型列表 */
  models: ChannelModel[]
}

/**
 * 订阅 Plan 的窗口型额度。
 *
 * 用于展示类似「每 5 小时」和「每周」这类限频窗口的剩余比例。
 */
export interface ChannelPlanQuotaWindow {
  /** 窗口类型标识 */
  type: '5h' | 'weekly' | 'monthly' | 'custom'
  /** 展示标签 */
  label: string
  /** 剩余额度百分比，0-100 */
  remainingPercent: number
  /** 已使用百分比，0-100 */
  usedPercent: number
  /** 覆盖展示值。用于余额等无法自然转成百分比的额度。 */
  remainingLabel?: string
  /** 是否展示进度条。默认展示。 */
  showProgress?: boolean
  /** 重置时间戳（毫秒） */
  resetAt?: number
}

/**
 * 渠道订阅 Plan 额度查询结果。
 */
export interface ChannelPlanQuotaResult {
  /** 当前渠道是否支持订阅额度查询 */
  supported: boolean
  /** 渠道供应商类型 */
  provider: ProviderType
  /** Plan 展示名称 */
  planName?: string
  /** 查询到的窗口额度列表 */
  windows: ChannelPlanQuotaWindow[]
  /** 查询时间戳（毫秒） */
  updatedAt: number
  /** 不支持或查询失败时的用户可读原因 */
  message?: string
}

/**
 * 订阅额度快照 IPC 通道常量（对齐官方 0.25.62 `packages/shared/src/types/plan-quota.ts`）。
 *
 * 官方把额度读取重构为独立的主进程快照模块（plan-quota-store）：渲染端 `GET_SNAPSHOT`
 * 取当前全量快照、`REFRESH` 触发一次全量刷新并返回新快照、`CHANGED` 由主进程在快照
 * 变化时主动推送全量 `PlanQuotaSnapshot`。`CHANNEL_IPC_CHANNELS.GET_PLAN_QUOTA`
 * 是官方保留的单渠道直查通道（hover 详情等按需查询用）。
 */
export const PLAN_QUOTA_IPC_CHANNELS = {
  GET_SNAPSHOT: 'plan-quota:get-snapshot',
  REFRESH: 'plan-quota:refresh',
  CHANGED: 'plan-quota:changed',
} as const

/** 快照窗口的重置语义：`reset` 为周期滚动重置，`expiry` 为额度包/余额到期。 */
export type PlanQuotaResetKind = 'reset' | 'expiry'

/**
 * plan-quota-store 快照里的单个额度窗口。
 *
 * 相比按渠道直查的 `ChannelPlanQuotaWindow`，快照窗口只带展示所需的 `remainingPercent`
 * （不重复携带 `usedPercent`），并标注 `resetKind` 让渲染端区分周期重置与到期。
 */
export interface PlanQuotaSourceWindow {
  type: '5h' | 'weekly' | 'monthly' | 'custom'
  label: string
  /** 剩余额度百分比，0-100 */
  remainingPercent: number
  /** 覆盖展示值。用于余额等无法自然转成百分比的额度。 */
  remainingLabel?: string
  /** 是否展示进度条。默认展示。 */
  showProgress?: boolean
  /** 重置/到期时间戳（毫秒） */
  resetAt?: number
  /** 重置语义，仅当有 resetAt 时给出 */
  resetKind?: PlanQuotaResetKind
}

/**
 * plan-quota-store 快照里的单个额度来源（官方渠道或本地供应商渠道）。
 *
 * `unavailable` 表示本轮查询失败但渠道仍受支持；`stale` 表示本轮失败但保留了上一轮
 * 成功的数据（额度展示变灰）。二者互斥，失败且无历史数据时该来源被剔除。
 */
export interface PlanQuotaSource {
  channelId: string
  channelName: string
  provider: ProviderType
  planName?: string
  planTier?: string
  windows: PlanQuotaSourceWindow[]
  updatedAt: number
  stale?: boolean
  unavailable?: boolean
  message?: string
}

/**
 * 主进程维护的订阅额度全量快照。
 *
 * `refreshing` 为 true 时渲染端展示加载态。本地去登录构建用本地渠道 API 逐渠道填充
 * `sources`；官方计费来源（`proma-official`）无云鉴权时自然缺省。
 */
export interface PlanQuotaSnapshot {
  sources: PlanQuotaSource[]
  updatedAt: number
  refreshing: boolean
}

/**
 * 渠道相关 IPC 通道常量
 */
export const CHANNEL_IPC_CHANNELS = {
  /** 获取所有渠道列表 */
  LIST: 'channel:list',
  /** 创建渠道 */
  CREATE: 'channel:create',
  /** 更新渠道 */
  UPDATE: 'channel:update',
  /** 删除渠道 */
  DELETE: 'channel:delete',
  /** 解密获取明文 API Key */
  DECRYPT_KEY: 'channel:decrypt-key',
  /** 测试渠道连接 */
  TEST: 'channel:test',
  /** 直查单个渠道的订阅 Plan 额度（官方 hover 详情用；全量展示走 PLAN_QUOTA_IPC_CHANNELS.GET_SNAPSHOT） */
  GET_PLAN_QUOTA: 'channel:get-plan-quota',
  /** 从供应商拉取可用模型列表 */
  FETCH_MODELS: 'channel:fetch-models',
  /** 直接测试连接（无需已保存渠道，传入明文凭证） */
  TEST_DIRECT: 'channel:test-direct',
  /** 发起 ChatGPT (Codex) OAuth 登录，返回加密凭据与账号信息 */
  CODEX_OAUTH_LOGIN: 'channel:codex-oauth-login',
  /** 取消进行中的 ChatGPT OAuth 登录流程 */
  CODEX_OAUTH_CANCEL: 'channel:codex-oauth-cancel',
  /** Codex device-code 已就绪（主进程推送给发起登录的渲染窗口） */
  CODEX_OAUTH_DEVICE_CODE: 'channel:codex-oauth-device-code',
  /** 发起 GitHub Copilot OAuth device-code 登录 */
  GITHUB_COPILOT_OAUTH_LOGIN: 'channel:github-copilot-oauth-login',
  /** 取消进行中的 GitHub Copilot OAuth 登录 */
  GITHUB_COPILOT_OAUTH_CANCEL: 'channel:github-copilot-oauth-cancel',
  /** GitHub Copilot device-code 已就绪 */
  GITHUB_COPILOT_OAUTH_DEVICE_CODE: 'channel:github-copilot-oauth-device-code',
  /** 发起 xAI（Grok/X 订阅）OAuth 登录 */
  XAI_OAUTH_LOGIN: 'channel:xai-oauth-login',
  /** 取消进行中的 xAI OAuth 登录流程 */
  XAI_OAUTH_CANCEL: 'channel:xai-oauth-cancel',
  /** xAI device-code 已就绪（主进程推送给发起登录的渲染窗口） */
  XAI_OAUTH_DEVICE_CODE: 'channel:xai-oauth-device-code',
  /** 发起 Google AI Ultra OAuth 登录 */
  GOOGLE_AI_ULTRA_OAUTH_LOGIN: 'channel:google-ai-ultra-oauth-login',
  /** 取消进行中的 Google AI Ultra OAuth 登录流程 */
  GOOGLE_AI_ULTRA_OAUTH_CANCEL: 'channel:google-ai-ultra-oauth-cancel',
} as const

/**
 * ChatGPT (Codex) OAuth 登录结果。
 *
 * 登录在主进程执行（Pi SDK 的 codex 流程用 Node crypto + 本地回调服务），
 * 成功后返回已加密的凭据 JSON（可直接作为 Channel.apiKey 存储）与展示信息。
 */
export type CodexOAuthLoginMethod = 'browser' | 'device_code'

/** Pi Codex device-code 登录流程的用户可见信息。 */
export interface CodexOAuthDeviceCode {
  userCode: string
  verificationUri: string
  /** 可扫码交给另一台可联网设备完成授权。 */
  qrCodeData?: string
}

export interface CodexOAuthLoginResult {
  /** 是否登录成功 */
  success: boolean
  /**
   * 序列化后的凭据 JSON（明文）。与现有 apiKey 明文回传模式一致：
   * 渲染层拿到后作为 Channel.apiKey 传给 create/update，由 channel-manager 加密存储。
   */
  credentials?: string
  /** 登录账号标识，用于 UI 展示 */
  accountId?: string
  /** 失败或取消时的用户可读原因 */
  message?: string
}

/** GitHub Copilot OAuth 登录结果。 */
export interface GithubCopilotOAuthLoginResult {
  success: boolean
  /** 序列化后的 OAuth 凭据；由 channel-manager 加密写入 Channel.apiKey。 */
  credentials?: string
  message?: string
}

/** Pi GitHub Copilot device-code 登录流程的用户可见信息。 */
export interface GithubCopilotOAuthDeviceCode {
  userCode: string
  verificationUri: string
  qrCodeData?: string
}

/** xAI（Grok/X 订阅）OAuth 登录结果。 */
export interface XaiOAuthLoginResult {
  success: boolean
  /** 序列化后的 OAuth 凭据 JSON；由 channel-manager 加密写入 Channel.apiKey。 */
  credentials?: string
  /** 失败或取消时的用户可读原因 */
  message?: string
}

/** Pi xAI device-code 登录流程的用户可见信息。 */
export interface XaiOAuthDeviceCode {
  userCode: string
  verificationUri: string
  /** 可扫码交给另一台可联网设备完成授权。 */
  qrCodeData?: string
}

/** Google AI Ultra OAuth 登录结果。 */
export interface GoogleAiUltraOAuthLoginResult {
  success: boolean
  /** 序列化后的 OAuth 凭据 JSON；由 channel-manager 加密写入 Channel.apiKey。 */
  credentials?: string
  /** 失败或取消时的用户可读原因 */
  message?: string
}
