/**
 * Bot 活动摘要（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-activity-summary.ts` 不在 stageD，官方 0.25.52
 * main.cjs 无 `src/main/lib/bot/bot-activity-summary.ts` 模块头（活动快照的
 * 组装本身已在 D3 `main-bot-service.activityOf` 内；`packages/bot-core/src/activity.ts`
 * 只有类型）。本模块补齐官方在 notification/desktop 侧使用的**摘要文案**：
 * - NOTICES_BODY：来信通知的正文文案（notification-state slice BODY 实证）；
 * - activitySummary：把 BotActivitySnapshot 概括成一行播报（pushActivity 消费）。
 * D8 把两者接到 pushActivity / 通知中心 / BotWindow 状态栏。
 */

import type { BotActivitySnapshot, TaskActivity } from '../../../types/bot/task'

/** 来信通知的正文文案（notification-state slice init 块 BODY，逐字对齐）。 */
export const NOTICES_BODY = {
  progress: '有一条新进展',
  reply: '有一条新回复',
  completed: '任务已完成',
  failed: '任务未完成，点开查看原因',
  question: '有一个问题等你回答',
  approval: '有一项请求等你确认',
} as const

export type NoticeKind = keyof typeof NOTICES_BODY

/** 会触发提示音的通知类型（notification-state slice L91 判定集）。 */
export const SOUND_NOTICE_KINDS: readonly NoticeKind[] = ['reply', 'completed', 'failed']

const PHASE_LABELS: Record<string, string> = {
  working: '执行中',
  planning: '规划中',
  intake: '接收中',
  finishing: '收尾中',
  waiting: '等待中',
  paused: '已暂停',
  slow: '执行较慢',
}

export function phaseLabel(phase: TaskActivity['phase']): string {
  return PHASE_LABELS[phase] ?? String(phase)
}

/**
 * 活动快照 → 一行中文摘要（空快照返回空串）。
 * 优先级：授权 > 决策 > 失败汇报 > 进行中任务（官方 runningView 同样把
 * 等待用户的事件排在进度之前，见 main-bot-service runningView）。
 */
export function activitySummary(snapshot: BotActivitySnapshot, botName?: string): string {
  const who = botName ? `${botName}：` : ''
  if (snapshot.approvals.length) {
    return `${who}有 ${snapshot.approvals.length} 项请求等你确认（${snapshot.approvals[0]?.title ?? ''}）`
  }
  if (snapshot.decisions.length) {
    return `${who}有 ${snapshot.decisions.length} 个问题等你回答（${snapshot.decisions[0]?.title ?? ''}）`
  }
  if (snapshot.failedReports.length) {
    return `${who}${snapshot.failedReports.length} 个任务汇报未投递（${snapshot.failedReports[0]?.title ?? ''}）`
  }
  const running = snapshot.tasks.filter((task) => task.phase === 'working' || task.phase === 'planning' || task.phase === 'finishing' || task.phase === 'slow')
  if (running.length) {
    const first = running[0]!
    const percent = typeof first.percent === 'number' ? ` ${Math.round(first.percent * 100)}%` : ''
    const more = running.length > 1 ? `（另有 ${running.length - 1} 个在跑）` : ''
    return `${who}${phaseLabel(first.phase)}${percent}：${first.line}${more}`
  }
  const waiting = snapshot.tasks[0]
  if (waiting) return `${who}${phaseLabel(waiting.phase)}：${waiting.line}`
  return ''
}
