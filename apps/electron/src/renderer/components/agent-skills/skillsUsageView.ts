/**
 * 技能使用统计的展示辅助（v0.22.28 能力中心）
 */

import type { SkillUsageRecord } from '@proma/shared'

/** 闲置判定阈值：30 天未使用 */
export const UNUSED_SKILL_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000

/** 技能是否属于「30 天未使用」：从未记录或最近一次早于阈值。 */
export function isUnusedForThirtyDays(
  record: SkillUsageRecord | undefined,
  now = Date.now(),
): boolean {
  if (!record) return true
  return now - record.lastUsedAt >= UNUSED_SKILL_THRESHOLD_MS
}

/** 最近使用的相对时间：刚刚用过 / N 分钟前用过 / N 小时前用过 / N 天前；无记录返回「未使用」。 */
export function formatLastUsedAt(record: SkillUsageRecord | undefined, now = Date.now()): string {
  if (!record) return '未使用'
  const diff = Math.max(0, now - record.lastUsedAt)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return '刚刚用过'
  if (minutes < 60) return `${minutes} 分钟前用过`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前用过`
  const days = Math.floor(hours / 24)
  return `${days} 天前用过`
}

/**
 * 加载过该 Skill 的会话数；旧记录没有 sessionCount 时回退到 useCount，
 * 保证升级前后展示口径连续。
 */
export function resolveSessionCount(record: SkillUsageRecord | undefined): number {
  if (!record) return 0
  return record.sessionCount ?? record.useCount
}

/** 毫秒时间戳 → 绝对时间（如「12-21 14:30」），用于悬停里的最近一次时间。 */
export function formatAbsoluteTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** 用量悬停文案：「加载过 N 个会话 · 最近一次：{绝对时间}」；无记录返回 null。 */
export function buildUsageTooltip(record: SkillUsageRecord | undefined): string | null {
  if (!record) return null
  return `加载过 ${resolveSessionCount(record)} 个会话 · 最近一次：${formatAbsoluteTime(record.lastUsedAt)}`
}

export interface RankedSkill {
  slug: string
}

/** 排序方向：最近用过的在前（默认），或最久没用过的在前（「30 天未用」视角）。 */
export type UsageSortDirection = 'recent-first' | 'oldest-first'

/**
 * 按真实使用排序：有使用记录的按 lastUsedAt 排序（方向由 direction 决定），
 * 未使用过的保持原有相对顺序排在后（稳定排序）。
 */
export function sortByUsage<T extends { slug: string }>(
  skills: readonly T[],
  usage: Readonly<Record<string, SkillUsageRecord>>,
  direction: UsageSortDirection = 'recent-first',
): T[] {
  const withUsage = skills.filter((skill) => usage[skill.slug] !== undefined)
  const withoutUsage = skills.filter((skill) => usage[skill.slug] === undefined)
  const factor = direction === 'oldest-first' ? -1 : 1
  withUsage.sort((a, b) => factor * ((usage[b.slug]?.lastUsedAt ?? 0) - (usage[a.slug]?.lastUsedAt ?? 0)))
  return [...withUsage, ...withoutUsage]
}
