/**
 * 企业微信（WeCom）智能机器人通道类型与 IPC 通道
 *
 * 通道协议：wss://openws.work.weixin.qq.com 长连接，机器人凭 bot_id + secret 订阅，
 * 不需要企业自建应用的 CorpID/Secret，因此配置项只有机器人凭据。
 */

// ===== Bot 配置 =====

/** 单个企业微信 Bot 的持久化配置 */
export interface WeComBotConfig {
  /** Bot ID（由机器人 ID 派生的稳定值，用于绑定文件路径） */
  id: string
  /** Bot 显示名称 */
  name: string
  /** 是否启用 */
  enabled: boolean
  /** 企业微信机器人 ID（aibot_subscribe 的 bot_id） */
  botId: string
  /** safeStorage 加密后的机器人 Secret（base64） */
  secret: string
  /** 默认工作区 ID */
  defaultWorkspaceId?: string
  /** 默认渠道 ID */
  defaultChannelId?: string
  /** 默认模型 ID */
  defaultModelId?: string
}

/** 保存 Bot 配置的入参 */
export interface WeComBotConfigInput {
  /** Bot ID（新建时不传，更新时必传） */
  id?: string
  /** Bot 显示名称 */
  name: string
  /** 是否启用 */
  enabled: boolean
  /** 企业微信机器人 ID */
  botId: string
  /** 明文 Secret；空字符串表示沿用已保存值 */
  secret?: string
  /** 默认工作区 ID */
  defaultWorkspaceId?: string
  /** 默认渠道 ID */
  defaultChannelId?: string
  /** 默认模型 ID */
  defaultModelId?: string
}

/** 多 Bot 配置（~/.proma/wecom.json） */
export interface WeComMultiBotConfig {
  version: 2
  bots: WeComBotConfig[]
}

// ===== Bridge 连接状态 =====

/** 企业微信 Bridge 连接状态（与钉钉保持同一组取值，便于设置界面复用） */
export type WeComBridgeStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

/** 企业微信 Bridge 状态详情 */
export interface WeComBridgeState {
  status: WeComBridgeStatus
  /** 上次连接成功时间 */
  connectedAt?: number
  /** 错误信息 */
  errorMessage?: string
}

/** 单个 Bot 的 Bridge 状态（包含身份信息） */
export interface WeComBotBridgeState extends WeComBridgeState {
  /** Bot ID */
  botId: string
  /** Bot 显示名称 */
  botName: string
}

/** 多 Bot Bridge 状态聚合 */
export interface WeComMultiBridgeState {
  /** botId → 状态 */
  bots: Record<string, WeComBotBridgeState>
}

/** 连接测试结果 */
export interface WeComTestResult {
  success: boolean
  message: string
}

// ===== IPC 通道常量 =====

export const WECOM_IPC_CHANNELS = {
  /** 获取多 Bot 配置 */
  GET_MULTI_CONFIG: 'wecom:get-multi-config',
  /** 保存单个 Bot 配置 */
  SAVE_BOT_CONFIG: 'wecom:save-bot-config',
  /** 删除 Bot */
  REMOVE_BOT: 'wecom:remove-bot',
  /** 获取解密后的机器人 Secret */
  GET_BOT_DECRYPTED_SECRET: 'wecom:get-bot-decrypted-secret',
  /** 测试机器人凭据 */
  TEST_CONNECTION: 'wecom:test-connection',
  /** 启动单个 Bot */
  START_BOT: 'wecom:start-bot',
  /** 停止单个 Bot */
  STOP_BOT: 'wecom:stop-bot',
  /** 获取全部 Bot 状态 */
  GET_MULTI_STATUS: 'wecom:get-multi-status',
  /** Bridge 状态变化（主进程 → 渲染进程推送） */
  STATUS_CHANGED: 'wecom:status-changed',
} as const
