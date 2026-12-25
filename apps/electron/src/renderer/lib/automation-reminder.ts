/**
 * 定时任务「结果提醒」展示逻辑（官方文档 /docs/automation 对齐）
 *
 * - 提醒策略只控制 Proma 内的未读角标与提示，与外部通知（飞书等）无关；
 * - 「N 待查看」= 未查看过的执行结果条数：runAt 晚于 lastViewedRunAt、非 skipped，
 *   且（策略为 unread，或策略为 unreadOnFailure 且该次运行失败）。
 */

import type { Automation, AutomationRun, AutomationReminderPolicy } from '@proma/shared'

/** 默认提醒策略：每次运行结果都标记为未读 */
export const DEFAULT_REMINDER_POLICY: AutomationReminderPolicy = 'unread'

/** 策略生效值：undefined / 旧数据一律按默认档处理 */
export function resolveReminderPolicy(policy: AutomationReminderPolicy | undefined): AutomationReminderPolicy {
  return policy === 'unread' || policy === 'unreadOnFailure' || policy === 'silent'
    ? policy
    : DEFAULT_REMINDER_POLICY
}

/**
 * 该次运行是否应计入「待查看」：
 * - skipped（被跳过，如来源会话忙）不算执行结果，不计入；
 * - silent 策略下任何运行都不产生 Proma 内未读提示；
 * - unreadOnFailure 策略下只有失败（status === 'error'）计入。
 */
export function shouldCountRunAsUnviewed(
  run: AutomationRun,
  policy: AutomationReminderPolicy | undefined,
): boolean {
  if (run.status === 'skipped') return false
  const resolved = resolveReminderPolicy(policy)
  if (resolved === 'silent') return false
  if (resolved === 'unreadOnFailure') return run.status === 'error'
  return true
}

/** 「N 待查看」计数：runHistory 中晚于 lastViewedRunAt 且应计入的运行条数 */
export function countUnviewedRuns(automation: Automation): number {
  const viewedAt = automation.lastViewedRunAt ?? 0
  return automation.runHistory.filter((run) =>
    run.runAt > viewedAt && shouldCountRunAsUnviewed(run, automation.reminderPolicy),
  ).length
}

/** 最近一条未查看的运行（用于「N 待查看」徽标点击直达）；无则返回 null */
export function getNextUnviewedRun(automation: Automation): AutomationRun | null {
  const viewedAt = automation.lastViewedRunAt ?? 0
  const candidates = automation.runHistory.filter((run) =>
    run.runAt > viewedAt && shouldCountRunAsUnviewed(run, automation.reminderPolicy),
  )
  if (candidates.length === 0) return null
  // runHistory 按时间倒序追加（最新在前），取第一条即最近未查看
  return candidates[0] ?? null
}

/** 列表第二行的策略标签文案；默认档不显示标签 */
export function formatReminderPolicyLabel(policy: AutomationReminderPolicy | undefined): string | null {
  const resolved = resolveReminderPolicy(policy)
  if (resolved === 'silent') return '静默运行'
  if (resolved === 'unreadOnFailure') return '仅失败提醒'
  return null
}
