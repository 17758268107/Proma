/**
 * Bot 聊天准入（Stage D 强行移植 · D2 会话核心链）
 *
 * 官方 slice：`src__main__lib__bot__bot-billing-access.ts.slice.js`
 * （src/main/lib/bot/bot-billing-access.ts）。官方逻辑：先按云账号订阅/套餐与
 * 个人积分（remoteChat 云账单、TeamPlan、额度包）判定能否发消息，再走 quota 扣减与
 * 提示计数，不通过就返回带文案的拒绝结果。
 *
 * 本地版按强行移植铁律**去掉全部云账单分支**：只看 D1 `bot-quota.ts` 的本地闸门
 * （`createBotQuota` 恒 allow、`readBotChatAccess` 恒 Infinity），保留官方返回形状，
 * 让 D3 的 service / IPC 能无差别消费。`allowed=false` 分支结构保留（本地唯一路径是
 * quota.access 返回非 'allow'，而 D1 桩永不返回），便于以后接本地额度策略。
 */

import {
  LOCAL_BOT_OWNER,
  createBotQuota,
  readBotChatAccess,
  readBotRemainingCredits,
  type LocalBotQuota,
} from './bot-quota'

/** 准入结果（对齐官方 bot-billing-access 的判定结果形状）。 */
export interface BotChatAccessResult {
  allowed: boolean
  /** 拒绝时给用户的文案；允许时 undefined */
  reason?: string
  /** 机器可读原因码，渲染层据此差异化提示 */
  code?: 'ok' | 'quota_exhausted'
  /** 剩余积分快照（D1 桩恒 Infinity） */
  remainingCredits: number
  /** 个人积分快照（官方用于区分"套餐内/额度包"，本地恒 Infinity） */
  personalCredits: number
  /** 本地单用户恒 true（官方用它表达"云账号未登录"） */
  signedIn: boolean
}

/**
 * 判定一条消息能否发出（官方 canSendBotMessage / readBotBillingAccess 的本地等价物）。
 *
 * @param ownerId 本地单用户，默认 LOCAL_BOT_OWNER
 * @param botId   目标 Bot；quota 判定需要 (ownerId, botId) 两个维度
 * @param quota   复用同一闸门实例（会话内共享，便于以后接计数）
 */
export async function checkBotChatAccess(
  ownerId: string = LOCAL_BOT_OWNER,
  botId = '',
  quota: LocalBotQuota = createBotQuota(),
): Promise<BotChatAccessResult> {
  const [blocked, access, { personalCredits }, remainingCredits] = await Promise.all([
    quota.blocked(ownerId, botId),
    quota.access(ownerId, botId),
    readBotChatAccess(),
    readBotRemainingCredits(),
  ])
  if (blocked || access !== 'allow' || remainingCredits <= 0) {
    return {
      allowed: false,
      reason: '本地 Bot 额度已用完。',
      code: 'quota_exhausted',
      remainingCredits,
      personalCredits,
      signedIn: true,
    }
  }
  return { allowed: true, code: 'ok', remainingCredits, personalCredits, signedIn: true }
}

/** 断言版本：不允许就抛（官方 assertBotChatAccess 的本地等价物）。 */
export async function assertBotChatAccess(ownerId?: string, botId?: string, quota?: LocalBotQuota): Promise<BotChatAccessResult> {
  const result = await checkBotChatAccess(ownerId, botId, quota)
  if (!result.allowed) throw new Error(result.reason ?? 'Bot 消息未获准发送。')
  return result
}

/**
 * 回合结束回调（官方在这里累计配额提示、上报云端用量）。
 * 本地只做"无副作用调用"，保持调用点形状：`quota.listener()(ownerId, botId)`。
 */
export function botChatUsageListener(quota: LocalBotQuota = createBotQuota()): (ownerId?: string, botId?: string) => Promise<void> {
  const listener = quota.listener()
  return async (ownerId = LOCAL_BOT_OWNER, botId = '') => {
    await listener(ownerId, botId)
  }
}

/** 配额提示（官方 quota.notice）：本地恒 undefined，即永远不需要提示升级。 */
export function botQuotaNotice(quota: LocalBotQuota, ownerId: string = LOCAL_BOT_OWNER, botId = '') {
  return quota.notice(ownerId, botId)
}
