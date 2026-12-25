/**
 * 「开放 API」跨进程共享类型
 *
 * 主进程实现（`main/lib/api-key-store.ts`、`main/lib/openai-compat-server.ts`）与
 * preload / 渲染进程都从这里取类型，避免 preload 反向依赖主进程实现文件。
 * 这里只放类型，不含任何运行时代码。
 */

/** 密钥记录里去掉哈希后的视图；IPC 与 UI 只能用这个形状，绝不带 keyHash。 */
export interface LocalApiKeyView {
  id: string
  name: string
  /** 掩码后的密钥（`proma_local_ab12…yz90`），仅用于人工核对。 */
  masked: string
  createdAt: number
  enabled: boolean
  revokedAt?: number
  requestLimit?: number
  tokenLimit?: number
  usedRequests: number
  usedTokens: number
  /** 上游是否真的回了用量；false 时 UI 要标注「上游未返回用量」。 */
  usageReported: boolean
  lastUsedAt?: number
  lastUsedModel?: string
  allowedChannelId?: string
  allowedModelId?: string
}

/** UI 侧新建密钥的入参。 */
export interface CreateLocalApiKeyInput {
  name: string
  requestLimit?: number
  tokenLimit?: number
  allowedChannelId?: string
  allowedModelId?: string
}

/** 新建结果：明文只在这一次返回，之后任何 IPC 都只给掩码。 */
export interface CreatedLocalApiKey {
  view: LocalApiKeyView
  plaintext: string
}

/** 本地兼容网关状态（不含任何密钥信息）。 */
export interface OpenApiServerStatus {
  /** 设置里的开关 */
  enabled: boolean
  /** 当前是否真的在监听 */
  listening: boolean
  port: number
  baseUrl: string
  rateLimitPerMinute: number
  defaultChannelId?: string
  /** 最近一次启动失败原因（例如端口被占用） */
  error?: string
  startedAt?: number
}

/** 开放 API 的 IPC 通道名，preload 与主进程共用。 */
export const OPEN_API_IPC_CHANNELS = {
  GET_STATUS: 'openApi:getStatus',
  SET_ENABLED: 'openApi:setEnabled',
  RESTART_ON_PORT: 'openApi:restartOnPort',
  LIST_KEYS: 'openApi:listKeys',
  CREATE_KEY: 'openApi:createKey',
  SET_KEY_ENABLED: 'openApi:setKeyEnabled',
  REVOKE_KEY: 'openApi:revokeKey',
  DELETE_KEY: 'openApi:deleteKey',
} as const
