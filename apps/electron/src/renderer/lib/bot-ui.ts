/**
 * Proma Bot 展示层纯函数
 *
 * 未读判定、任务列表、例行任务文案等与 React 无关的逻辑集中在这里，便于测试。
 */

import type { AgentSessionMeta, Automation, BotRecord } from '@proma/shared'

/** 找出主会话对应的 Bot 记录。 */
export function getBotForSession(bots: readonly BotRecord[], sessionId: string | null | undefined): BotRecord | undefined {
  if (!sessionId) return undefined
  return bots.find((bot) => bot.sessionId === sessionId)
}

/** 判断会话是否属于某个 Bot 的主会话。 */
export function isBotSession(bots: readonly BotRecord[], sessionId: string | null | undefined): boolean {
  return getBotForSession(bots, sessionId) !== undefined
}

/** Bot 在侧栏是否显示未读圆点（仅看主会话，不看例行运行）。 */
export function isBotSessionUnread(bot: BotRecord, session: AgentSessionMeta | undefined): boolean {
  if (!session) return false
  if (session.completedButUnconfirmed === true) return true
  const viewedAt = bot.lastViewedAt ?? 0
  return session.updatedAt > viewedAt && !session.isDraft
}

/** Bot 绑定但尚未查看的例行运行次数（跳过不计入）。 */
export function countUnreadRoutineRuns(
  bot: BotRecord,
  automations: readonly Automation[],
): number {
  const viewedAt = bot.lastViewedAt ?? 0
  let count = 0
  for (const automation of automations) {
    if (automation.botId !== bot.id) continue
    for (const run of automation.runHistory) {
      if (run.status === 'skipped') continue
      if (run.runAt > viewedAt) count += 1
    }
  }
  return count
}

/** Bot 未读总数：主会话未读记 1，加上未查看的例行运行次数。 */
export function countBotUnread(
  bot: BotRecord,
  session: AgentSessionMeta | undefined,
  automations: readonly Automation[],
): number {
  return (isBotSessionUnread(bot, session) ? 1 : 0) + countUnreadRoutineRuns(bot, automations)
}

/** 归属于某个 Bot 的例行任务。 */
export function listBotRoutines(botId: string, automations: readonly Automation[]): Automation[] {
  return automations.filter((automation) => automation.botId === botId)
}

/**
 * Bot 委派出去的子任务会话（按最近更新倒序）。
 *
 * 协作子会话通过 parentSessionId 指向 Bot 主会话；已取消/中断的保留用于回看。
 */
export function listBotTasks(
  sessions: readonly AgentSessionMeta[],
  botSessionId: string,
): AgentSessionMeta[] {
  return sessions
    .filter((session) => session.parentSessionId === botSessionId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 委派任务状态的中文标签。 */
export function formatDelegationStatus(status: AgentSessionMeta['delegationStatus']): string {
  switch (status) {
    case 'running': return '运行中'
    case 'completed': return '已完成'
    case 'failed': return '失败'
    case 'cancelled': return '已取消'
    case 'interrupted': return '已中断'
    default: return '已结束'
  }
}

/** 把定时任务调度配置格式化成例行任务列表的文案。 */
export function formatRoutineSchedule(automation: Pick<Automation,
  'scheduleType' | 'intervalMinutes' | 'timeOfDay' | 'dayOfWeek' | 'dayOfMonth' | 'activeWindowStart' | 'activeWindowEnd'>): string {
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  let base: string
  switch (automation.scheduleType) {
    case 'interval': {
      base = automation.intervalMinutes >= 60 && automation.intervalMinutes % 60 === 0
        ? `每 ${automation.intervalMinutes / 60} 小时`
        : `每 ${automation.intervalMinutes} 分钟`
      if (automation.activeWindowStart && automation.activeWindowEnd) {
        base += `（${automation.activeWindowStart}–${automation.activeWindowEnd}）`
      }
      break
    }
    case 'daily':
      base = `每天 ${automation.timeOfDay ?? '09:00'}`
      break
    case 'weekly':
      base = `每${weekdays[automation.dayOfWeek ?? 1] ?? '周一'} ${automation.timeOfDay ?? '09:00'}`
      break
    case 'monthly':
      base = `每月 ${automation.dayOfMonth ?? 1} 号 ${automation.timeOfDay ?? '09:00'}`
      break
    case 'once':
      base = '仅运行一次'
      break
    default:
      base = '按计划运行'
  }
  return base
}

/** Bot 运行时长的可读文案（用于例行任务上次运行）。 */
export function formatRelativeTime(timestamp: number | undefined, now = Date.now()): string {
  if (!timestamp) return '尚未运行'
  const diff = Math.max(0, now - timestamp)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return `${days} 天前`
}

/** Bot 档案为空时的占位文案。 */
export const BOT_MEMORY_PLACEHOLDER = '写下你希望 Bot 长期记住的偏好、项目背景、常用流程与交付标准。每轮对话都会带上这份档案。'
