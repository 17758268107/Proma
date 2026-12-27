import type { ChannelPlanQuotaWindow } from '@proma/shared'

/**
 * Kimi For Coding 订阅额度：把 /coding/v1/usages 响应解析成分窗口列表。
 *
 * 0.25.62 起 Kimi 返回 `usages`（limit_5h / limit_month_total / limit_7d，带 used_ratio），
 * 旧版仅返回 `usage` + `limits[].detail`（used / remaining / resetTime）。这里两种形状都兼容：
 * 优先用 usages 的比值窗口，回退到 limits 的计数窗口。
 *
 * 本地 @proma/shared 的 window.type 联合已含 'monthly'（与官方 0.25.62 一致），
 * 直接产出 type:'monthly' + 明确标签，不再归一为 'custom'。
 */

interface Reading {
  usedPercent: number
  remainingPercent: number
  resetAt?: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function reading(usedRatio: number, reset: unknown): Reading {
  const usedPercent = Math.round(Math.max(0, Math.min(1, usedRatio)) * 100)
  const resetAt = typeof reset === 'string' ? Date.parse(reset) : NaN
  return { usedPercent, remainingPercent: 100 - usedPercent, ...(resetAt > 0 ? { resetAt } : {}) }
}

/** limits[].detail：limit/used/remaining 计数式额度。缺 limit 时按 100 归一。 */
function countedReading(value: unknown): Reading | undefined {
  const detail = asRecord(value)
  if (!detail) return undefined
  const limit = detail.limit == null ? 100 : asNumber(detail.limit)
  if (!limit || limit < 0) return undefined
  const used = asNumber(detail.used)
  const remaining = asNumber(detail.remaining)
  if (used === undefined && remaining === undefined) return undefined
  return reading((used ?? limit - (remaining ?? 0)) / limit, detail.resetTime)
}

/** usages.limit_*：used_ratio 比值式额度。ratio=0 且回退值更可信时保留回退值。 */
function ratioReading(value: unknown, fallback?: Reading): Reading | undefined {
  const entry = asRecord(value)
  const ratio = asNumber(entry?.used_ratio)
  if (ratio === undefined) return fallback
  const result = reading(ratio, entry?.reset_time)
  if (
    ratio === 0
    && fallback?.usedPercent
    && fallback.resetAt
    && fallback.resetAt > Date.now()
    && (!result.resetAt || Math.abs(fallback.resetAt - result.resetAt) < 1000)
  ) {
    return fallback
  }
  return result
}

/**
 * 解析 Kimi 额度响应为分窗口列表。响应不含任何可识别窗口时返回空数组，
 * 由调用方决定降级文案。
 */
export function parseKimiPlanQuotaWindows(payload: unknown): ChannelPlanQuotaWindow[] {
  const data = asRecord(payload)
  if (!data) return []
  const usages = asRecord(data.usages)

  let counted5h: Reading | undefined
  const customWindows: ChannelPlanQuotaWindow[] = []

  for (const rawItem of Array.isArray(data.limits) ? data.limits : []) {
    const item = asRecord(rawItem)
    const window = asRecord(item?.window)
    const duration = asNumber(window?.duration)
    const unit = window?.timeUnit
    const detail = countedReading(item?.detail)
    if (!duration || duration < 0 || typeof unit !== 'string' || !detail) continue
    if ((duration === 300 && unit === 'TIME_UNIT_MINUTE') || (duration === 5 && unit === 'TIME_UNIT_HOUR')) {
      counted5h = detail
    } else if (!usages) {
      const units: Record<string, string> = {
        TIME_UNIT_MINUTE: '分钟',
        TIME_UNIT_HOUR: '小时',
        TIME_UNIT_DAY: '天',
        TIME_UNIT_MONTH: '月',
      }
      customWindows.push({ type: 'custom', label: `${duration} ${units[unit] ?? unit}`, ...detail })
    }
  }

  const windows: ChannelPlanQuotaWindow[] = []

  const fiveHour = ratioReading(usages?.limit_5h, counted5h)
  if (fiveHour) windows.push({ type: '5h', label: '每 5 小时', ...fiveHour })

  const monthly = ratioReading(usages?.limit_month_total)
  if (monthly) windows.push({ type: 'monthly', label: '月度共享额度', ...monthly })

  // 无 usages 时以旧版 usage 作为周额度回退；有 usages 时仅在带 limit_7d 且未识别到月度窗口时补周额度。
  if (!usages || (usages.limit_7d && !monthly)) {
    const weekly = ratioReading(usages?.limit_7d, countedReading(data.usage))
    if (weekly) windows.push({ type: 'weekly', label: '每周额度', ...weekly })
  }

  return [...windows, ...customWindows]
}
