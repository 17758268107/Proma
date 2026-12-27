/**
 * Proma Bot 实体类型（Stage D 强行移植 · D1 基础层）
 *
 * 从官方 main.cjs `packages/bot-core/src/model.ts` + `catalog.ts` 的
 * `parseBot` / `copy` / `createBotCatalog` 字段与校验逻辑重建（约 L20400-20530）：
 * Bot 档案只有身份与职责字段，模型选择**不在档案里**，而是每 Bot 存在
 * `<agentDir>/model/selection.json`（bot-model-route.ts 的 readSelection/save）。
 * `description`+`instructions` 即官方注入 Bot 主会话的系统提示词来源
 * （proma-bot-store slice L159 注释「Main Bot 构建提示词时也通过这里读取职责和指令」）。
 */

/** Bot ID 形态：`bot_` + 8 位十六进制（proma-bot-store slice：BOT_ID2 = /^bot_[0-9a-f]{8}$/）。 */
export const BOT_ID_PATTERN = /^bot_[0-9a-f]{8}$/

/** 档案字段长度上限（official-main.cjs L20422 BOT_LIMITS 中 Bot 相关项）。 */
export const BOT_LIMITS = Object.freeze({
  name: 80,
  question: 500,
  minOptions: 2,
  maxOptions: 4,
  option: 100,
  answer: 2000,
  description: 500,
  instructions: 4000,
} as const)

/** Bot 头像配色（official-main.cjs L20368 BOT_COLORS）。 */
export const BOT_COLORS = ['amber', 'coral', 'rose', 'violet', 'blue', 'teal', 'pine', 'navy', 'umber', 'graphite'] as const
export type BotColor = (typeof BOT_COLORS)[number]

/** Bot 头像形状（official-main.cjs L20369-20370 BOT_SHAPES / DEFAULT_BOT_SHAPE）。 */
export const BOT_SHAPES = ['cloud', 'wedge', 'flower', 'star', 'popcorn', 'jellyfish', 'mushroom', 'shield', 'sailboat', 'soot'] as const
export type BotShape = (typeof BOT_SHAPES)[number]

export const DEFAULT_BOT_SHAPE: BotShape = 'cloud'

/**
 * Bot 档案实体（catalog.parseBot 通过 copy() 落盘的全部字段）。
 * 注意：官方字段集没有独立 model 字段；本地移植若要把 Bot 绑定到本地渠道，
 * 用可选 `modelRoute`（TODO D3：与 agentDir/model/selection.json 二选一收敛）。
 */
export interface PromaBot {
  /** `bot_xxxxxxxx` */
  id: string
  /** 显示名（≤ BOT_LIMITS.name） */
  name: string
  /** 头像配色 */
  color: BotColor
  /** 头像形状 */
  shape: BotShape
  /** ISO 时间串（catalog 只写 createdAt，无 updatedAt —— parseBot 证据） */
  createdAt: string
  /** 打开 BotWindow 时先发一次自我介绍 */
  greetOnOpen?: true
  /** 删除进行中的软删除标记（catalog.markForRemoval 写入） */
  pendingRemoval?: true
  /** 职责描述（系统提示词组成部分，≤ BOT_LIMITS.description） */
  description?: string
  /** 自定义指令（系统提示词组成部分，≤ BOT_LIMITS.instructions） */
  instructions?: string
  /** 本地扩展：Bot 绑定的本地渠道/模型（TODO D3：官方无此字段，确认落点后移除或改为 selection.json） */
  modelRoute?: { channelId: string; modelId: string }
}

/** 可编辑档案切片（catalog updateProfile 只接受这两个字段，parseProfilePatch 证据 L20405）。 */
export interface BotProfile {
  description: string
  instructions: string
}

/** updateIdentity 允许改的字段（proma-bot-store slice L220-223 注释：只更新名称与头像）。 */
export interface BotIdentity {
  name?: string
  color?: BotColor
  shape?: BotShape
}

/** catalog.json 的完整磁盘结构（createBotCatalog.save 证据 L20481-20487）。 */
export interface BotCatalogFile {
  schemaVersion: number
  ownerId: string
  defaultBotInitialized: boolean
  bots: PromaBot[]
  /** 侧栏排序（可选，元素须为合法 Bot ID） */
  order?: string[]
}
