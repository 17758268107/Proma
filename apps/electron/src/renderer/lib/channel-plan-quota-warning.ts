/**
 * channel-plan-quota-warning — 渠道订阅额度分档预警
 *
 * 按额度数据分档判定预警级别，供额度展示区域提示用户余额状态。
 *
 * 分档规则：
 * - 余额型额度（remainingLabel 为金额，如 DeepSeek）：按金额分档
 * - 百分比型额度（Kimi / 智谱 / Copilot 等）：按剩余百分比分档
 * - 多窗口时取最严重级别（最高预警档）
 */

import type { ChannelPlanQuotaResult, ChannelPlanQuotaWindow } from '@proma/shared'

/** 分档预警级别，严重程度递增。 */
export type QuotaWarningLevel = 'none' | 'info' | 'warning' | 'critical'

/** 余额型额度分档阈值（金额单位，适用于 ¥ / $ 等）。 */
const BALANCE_WARNING_THRESHOLD = 10
const BALANCE_INFO_THRESHOLD = 50

/** 百分比型额度分档阈值。 */
const PERCENT_WARNING_THRESHOLD = 20
const PERCENT_INFO_THRESHOLD = 50

const LEVEL_ORDER: Record<QuotaWarningLevel, number> = {
  none: 0,
  info: 1,
  warning: 2,
  critical: 3,
}

/** 从余额标签中解析金额数字（如 "¥50.00"、"$5.00"、"CNY 50.00"）。 */
function parseBalanceAmount(label: string | undefined): number | null {
  if (!label) return null
  const match = label.match(/([\d.]+)/)
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

/** 百分比型额度分档。 */
function resolvePercentWarningLevel(percent: number): QuotaWarningLevel {
  if (percent <= 0) return 'critical'
  if (percent < PERCENT_WARNING_THRESHOLD) return 'warning'
  if (percent < PERCENT_INFO_THRESHOLD) return 'info'
  return 'none'
}

/** 单个额度窗口的分档预警级别。 */
function resolveWindowWarningLevel(window: ChannelPlanQuotaWindow): QuotaWarningLevel {
  // 余额型额度：remainingLabel 携带金额时按金额分档
  if (window.remainingLabel !== undefined) {
    const amount = parseBalanceAmount(window.remainingLabel)
    if (amount !== null) {
      if (amount <= 0) return 'critical'
      if (amount < BALANCE_WARNING_THRESHOLD) return 'warning'
      if (amount < BALANCE_INFO_THRESHOLD) return 'info'
      return 'none'
    }
    // 无法解析金额时回退到百分比
  }
  return resolvePercentWarningLevel(window.remainingPercent)
}

/**
 * 按额度结果计算分档预警级别。
 *
 * 取所有窗口中最严重的级别；额度不可用或查询失败时返回 critical。
 */
export function resolveQuotaWarningLevel(quota: ChannelPlanQuotaResult | null): QuotaWarningLevel {
  if (!quota || !quota.supported || quota.windows.length === 0) return 'none'
  // 查询到的额度不可用（如 DeepSeek 账户余额不可用）按 critical 处理
  if (quota.message && quota.message.includes('不可用')) return 'critical'

  let level: QuotaWarningLevel = 'none'
  for (const window of quota.windows) {
    const w = resolveWindowWarningLevel(window)
    if (LEVEL_ORDER[w] > LEVEL_ORDER[level]) level = w
  }
  return level
}

/** 预警级别的用户可读文案。none 返回 null（不展示）。 */
export function formatQuotaWarningLabel(level: QuotaWarningLevel): string | null {
  switch (level) {
    case 'critical':
      return '余额严重不足'
    case 'warning':
      return '余额偏低'
    case 'info':
      return '余额适中'
    case 'none':
      return null
  }
}

/** 预警级别的样式类名（颜色），用于 UI 标识。 */
export function quotaWarningColorClass(level: QuotaWarningLevel): string {
  switch (level) {
    case 'critical':
      return 'text-destructive'
    case 'warning':
      return 'text-amber-600 dark:text-amber-400'
    case 'info':
      return 'text-blue-600 dark:text-blue-400'
    case 'none':
      return ''
  }
}
