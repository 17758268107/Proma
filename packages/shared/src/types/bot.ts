/**
 * Proma Bot（本地 Bot 模式）共享类型与 IPC 通道
 *
 * 渲染端（侧栏 / AgentHeader 等）通过 `window.electronAPI` 的 legacy Bot API
 * 读写 Bot 档案；主进程 bot-manager 以引擎 catalog 为唯一事实源，
 * 本文件只定义通道常量与档案类型。
 */

/** 旧 Bot 索引记录（渲染端可见的档案快照）。 */
export interface BotRecord {
  id: string
  name: string
  avatar: string
  memory: string
  /** 旧 Agent 主会话 ID（引擎 Bot 不再创建会话，恒为空串）。 */
  sessionId: string
  /** 旧专属工作区 ID（引擎 Bot 不再创建工作区，恒为空串）。 */
  workspaceId: string
  createdAt: number
  updatedAt: number
  /** 最近一次查看时间（未查看过则缺省）。 */
  lastViewedAt?: number
  /** 旧桌面操作开关（按旧会话解析；引擎 Bot 走全局设置）。 */
  desktopOperationEnabled: boolean
}

/** 新建 Bot 输入。 */
export interface CreateBotInput {
  name?: string
  avatar?: string
  memory?: string
}

/** 更新 Bot 档案输入（id 必填，其余可选）。 */
export interface UpdateBotInput {
  id: string
  name?: string
  avatar?: string
  memory?: string
  desktopOperationEnabled?: boolean
}

/** legacy Bot IPC 通道（渲染端 → 主进程 invoke / 主进程广播）。 */
export const BOT_IPC_CHANNELS = {
  LIST: 'proma-bot-legacy:list',
  CREATE: 'proma-bot-legacy:create',
  UPDATE: 'proma-bot-legacy:update',
  DELETE: 'proma-bot-legacy:delete',
  MARK_VIEWED: 'proma-bot-legacy:mark-viewed',
  /** 主进程 → 渲染端：Bot 列表变更广播。 */
  CHANGED: 'proma-bot-legacy:changed',
} as const

// ===== Bot 输入规范化常量 =====

/**
 * Bot 名称最大长度。
 * 与引擎目录 store（bot-store.ts）中名称统一 `slice(0, 80)` 的截断保持一致。
 */
export const BOT_NAME_MAX_LENGTH = 80

/** Bot 档案（记忆）最大长度：与任务工具文本上限一致。 */
export const BOT_MEMORY_MAX_LENGTH = 4000

/** 默认 Bot 头像 emoji（与 bot-manager.ts、渲染层回落值一致）。 */
export const DEFAULT_BOT_AVATAR = '🤖'

/** 默认 Bot 名称（与 bot-store.ts 中 DEFAULT_BOT_NAME 一致）。 */
export const DEFAULT_BOT_NAME = 'Proma Bot'
