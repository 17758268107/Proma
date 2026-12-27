/**
 * Bot 时间提醒（官方 `packages/bot-core/src/schedule.ts` 移植，bundle L22193-L22244）
 *
 * 只管「该不该就截止时间/预计完成时间提醒负责人」，不发消息：
 *   - 用户给的 `deadline`：临近提醒一次（提前窗口 = 任务跨度的 20%，夹在 10~60 分钟），过期再提醒一次
 *   - 负责人自估的 `expectedDoneAt`：超时且执行者已安静 10 分钟才提醒
 * 每条提醒有稳定 `key`，由 `markTimeAlert` 记进任务卡去重（只留最近 20 条）。
 */

import { allStepsSettled } from './task-core'
import { formatClock, formatDuration, MINUTE_MS } from './bot-clock'
import type { BotTask } from '../../../types/bot/task'

/** 预计完成时间超时后，还要安静多久才提醒。 */
const ESTIMATE_QUIET_MS = 10 * MINUTE_MS
/** 截止时间提前提醒窗口的上下界。 */
const SOON_MIN_MS = 10 * MINUTE_MS
const SOON_MAX_MS = 60 * MINUTE_MS
/** `timeAlerts` 只保留最近这么多条。 */
const ALERT_HISTORY = 20

export type TimeAlertKind = 'deadline' | 'soon' | 'estimate'

export interface TimeAlert {
  key: string
  kind: TimeAlertKind
  text: string
}

export interface TimeAlertInput {
  now: Date
  timeZone: string
  /** 执行者最近一次写入；缺省视为「没有执行者活动记录」。 */
  lastActivityAt?: string
}

/** 已结束或计划已全部收口的任务不再盯时间。 */
function shouldWatch(task: BotTask): boolean {
  if (task.status !== 'running') return false
  if (task.steps.length > 0 && allStepsSettled(task.steps)) return false
  return true
}

/** 本轮到期、且此前没发过的时间提醒；没有则返回 undefined。 */
export function dueTimeAlert(task: BotTask, input: TimeAlertInput): TimeAlert | undefined {
  if (!shouldWatch(task)) return undefined
  const sent = new Set(task.timeAlerts ?? [])
  const now = input.now.getTime()
  const clock = (iso: string): string => formatClock(new Date(iso), input.now, input.timeZone)

  if (task.deadline) {
    const deadline = Date.parse(task.deadline)
    const passedKey = `deadline@${task.deadline}`
    if (now >= deadline) {
      if (sent.has(passedKey)) return undefined
      return {
        key: passedKey,
        kind: 'deadline',
        text: `已经过了用户给的截止时间 ${clock(task.deadline)}（超出 ${formatDuration(now - deadline)}），任务还没完成。`,
      }
    }
    const span = deadline - Date.parse(task.createdAt)
    const window = Math.min(SOON_MAX_MS, Math.max(SOON_MIN_MS, span * 0.2))
    const soonKey = `soon@${task.deadline}`
    if (deadline - now <= window && !sent.has(soonKey)) {
      return { key: soonKey, kind: 'soon', text: `离用户给的截止时间 ${clock(task.deadline)} 只剩 ${formatDuration(deadline - now)}，任务还没完成。` }
    }
  }

  if (task.expectedDoneAt) {
    const expected = Date.parse(task.expectedDoneAt)
    const key = `estimate@${task.expectedDoneAt}`
    if (now <= expected || sent.has(key)) return undefined
    const last = input.lastActivityAt ? Date.parse(input.lastActivityAt) : Number.NaN
    if (!Number.isNaN(last) && now - last < ESTIMATE_QUIET_MS) return undefined
    const quiet = Number.isNaN(last) ? '没有执行者活动记录' : `最近 ${formatDuration(now - last)}没有新动静`
    return {
      key,
      kind: 'estimate',
      text: `已超出预计完成时间 ${clock(task.expectedDoneAt)}（超出 ${formatDuration(now - expected)}），且${quiet}。`,
    }
  }

  return undefined
}

/** 记下已发的提醒键（重复键移到末尾，只保留最近 ALERT_HISTORY 条）。 */
export function markTimeAlert(task: BotTask, key: string): BotTask {
  const alerts = [...(task.timeAlerts ?? []).filter((item) => item !== key), key].slice(-ALERT_HISTORY)
  return { ...task, timeAlerts: alerts }
}
