/**
 * Bot 计费/配额闸门 —— 本地放行桩（Stage D 强行移植 · D1 基础层）
 *
 * 官方 createBotQuota（slice bot-quota.ts）按套餐/积分封禁聊天并持久化
 * notice 计数；本地开源版无云账号、无积分体系，这里提供**恒放行**的同名桩，
 * 让 D2+ 移植的调用点（quota.blocked / quota.access / quota.notice /
 * quota.listener / quota.forget / quota.reset）原样编译运行。
 *
 * 官方契约参照：
 * - main-bot-service L20：createBotQuota({ access: readBotChatAccess,
 *   remaining: readBotRemainingCredits }, { loadSettings, saveSettings, getOwner, notify, isMain })
 * - L264/L296：`(await quota.blocked(ownerId, botId))?.blocked`、`quota.notice(ownerId, botId)`
 * - bot-billing-access.ts L16-25：access 返回值形状 `{ blocked: {...} } | { personalCredits } | {}`
 * 本地语义差异：官方 access() 返回账单对象（含 personalCredits），本地按 D1
 * 约定直接返回 'allow'（无账单可对）——D3 接线时若需要 personalCredits 语义，
 * 改用下方 readBotRemainingCredits()（恒 Infinity）。
 */

/** 本地单用户 Bot 的固定 owner（对应官方 getOwner() 的云账号 owner 字符串）。 */
export const LOCAL_BOT_OWNER = 'local'

/** 本地渠道标记（notice 展示用，官方按来源分 'tool' | 'model'）。 */
export type BotQuotaNoticeSource = 'tool' | 'model'

/**
 * 配额提示（官方 quota.notice 的返回结构，slice bot-quota.ts）：
 * episode = 连续提示次数（1 次性提示 + 升级引导），credits = 触发时剩余积分。
 * 本地恒放行，notice() 永远返回 undefined（= 无需提示）。
 */
export interface BotQuotaNotice {
  ownerId: string
  botId: string
  kind: 'quota'
  /** 触发提示时的剩余积分；本地无积分体系 */
  credits: number | undefined
  source: BotQuotaNoticeSource
  episode: number
}

/** 本地放行配额闸门的方法集（官方 createBotQuota 返回值的同形子集）。 */
export interface LocalBotQuota {
  /** 是否被套餐/积分封禁 —— 本地恒 false（调用方按 `?.blocked` 消费的字段不存在即未封禁） */
  blocked: (ownerId: string, botId: string) => Promise<false>
  /** 聊天前的账单核对 —— 本地恒放行 */
  access: (ownerId: string, botId: string) => Promise<'allow'>
  /** 剩余积分 —— 本地恒 Infinity（无积分体系） */
  remaining: (ownerId: string, botId: string) => number
  /** 配额提示 —— 本地恒 undefined（无限制、不提示） */
  notice: (ownerId: string, botId: string) => BotQuotaNotice | undefined
  /** 聊天结束回调（官方在这里累计 notice 计数）—— 本地无副作用 */
  listener: () => (ownerId: string, botId: string) => Promise<void>
  /** 渠道轮换后清计数 —— 本地空实现 */
  forget: (ownerId: string) => void
  /** 退出登录清空 —— 本地空实现 */
  reset: () => void
}

/**
 * 创建恒放行的本地 Bot 配额闸门。
 *
 * 保留 `options` 参数位（官方签名收 billing/owner/notify/isMain 等），
 * 下游接线时不至于改调用形状，但全部忽略。
 */
export function createBotQuota(_options?: Record<string, unknown>): LocalBotQuota {
  return {
    blocked: async () => false,
    access: async () => 'allow',
    remaining: () => Number.POSITIVE_INFINITY,
    notice: () => undefined,
    listener: () => async () => {},
    forget: () => {},
    reset: () => {},
  }
}

/**
 * 聊天前的访问核对（官方 bot-billing-access.readBotChatAccess 的云账单闸门）——
 * 本地恒放行。返回 `{ personalCredits: Infinity }`，与官方
 * `{ personalCredits }` 分支同形（不含 `blocked` 键即放行），积分无上限。
 */
export async function readBotChatAccess(): Promise<{ personalCredits: number }> {
  return { personalCredits: Number.POSITIVE_INFINITY }
}

/** 剩余积分读取（官方 readBotRemainingCredits）—— 本地恒 Infinity。 */
export async function readBotRemainingCredits(): Promise<number> {
  return Number.POSITIVE_INFINITY
}
