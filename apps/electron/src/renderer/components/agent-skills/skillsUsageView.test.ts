/**
 * 技能使用统计展示逻辑测试（v0.22.28 能力中心；v0.22.28 文档对齐：用量文案与悬停）
 */

import { describe, expect, test } from 'bun:test'
import {
  buildUsageTooltip,
  formatAbsoluteTime,
  formatLastUsedAt,
  isUnusedForThirtyDays,
  resolveSessionCount,
  sortByUsage,
  UNUSED_SKILL_THRESHOLD_MS,
} from './skillsUsageView'
import type { SkillUsageRecord } from '@proma/shared'

const now = 1_700_000_000_000

function record(daysAgo: number, useCount = 1): SkillUsageRecord {
  return { lastUsedAt: now - daysAgo * 24 * 60 * 60 * 1000, useCount }
}

describe('闲置判定', () => {
  test('Given 从未记录 When 判定 Then 视为闲置', () => {
    expect(isUnusedForThirtyDays(undefined, now)).toBe(true)
  })

  test('Given 29 天前用过 When 判定 Then 不闲置', () => {
    expect(isUnusedForThirtyDays(record(29), now)).toBe(false)
  })

  test('Given 30 天前用过 When 判定 Then 闲置', () => {
    expect(isUnusedForThirtyDays(record(30), now)).toBe(true)
  })

  test('Given 阈值常量 When 检查 Then 等于 30 天毫秒数', () => {
    expect(UNUSED_SKILL_THRESHOLD_MS).toBe(30 * 24 * 60 * 60 * 1000)
  })
})

describe('相对时间展示（文档口径：刚刚用过 / N 天前用过 / 未使用）', () => {
  test('Given 无记录 When 格式化 Then 显示未使用', () => {
    expect(formatLastUsedAt(undefined, now)).toBe('未使用')
  })

  test('Given 30 秒前 When 格式化 Then 显示刚刚用过', () => {
    expect(formatLastUsedAt({ lastUsedAt: now - 30_000, useCount: 1 }, now)).toBe('刚刚用过')
  })

  test('Given 10 分钟前 When 格式化 Then 按分钟显示', () => {
    expect(formatLastUsedAt({ lastUsedAt: now - 10 * 60_000, useCount: 1 }, now)).toBe('10 分钟前用过')
  })

  test('Given 5 小时前 When 格式化 Then 按小时显示', () => {
    expect(formatLastUsedAt({ lastUsedAt: now - 5 * 60 * 60_000, useCount: 1 }, now)).toBe('5 小时前用过')
  })

  test('Given 12 天前 When 格式化 Then 按天显示', () => {
    expect(formatLastUsedAt(record(12), now)).toBe('12 天前用过')
  })
})

describe('会话数解析与悬停文案', () => {
  test('Given 新记录带 sessionCount When 解析 Then 直接取 sessionCount', () => {
    expect(resolveSessionCount({ lastUsedAt: now, useCount: 3, sessionCount: 2 })).toBe(2)
  })

  test('Given 旧记录无 sessionCount When 解析 Then 回退 useCount', () => {
    expect(resolveSessionCount({ lastUsedAt: now, useCount: 5 })).toBe(5)
  })

  test('Given 无记录 When 解析 Then 返回 0', () => {
    expect(resolveSessionCount(undefined)).toBe(0)
  })

  test('Given 有记录 When 组装悬停 Then 显示会话数与最近一次绝对时间', () => {
    const tooltip = buildUsageTooltip({ lastUsedAt: now, useCount: 1, sessionCount: 4 })
    expect(tooltip).toContain('加载过 4 个会话')
    expect(tooltip).toContain(formatAbsoluteTime(now))
  })

  test('Given 无记录 When 组装悬停 Then 返回 null（卡片按未使用渲染）', () => {
    expect(buildUsageTooltip(undefined)).toBeNull()
  })
})

describe('按使用排序', () => {
  interface Skill { slug: string; name: string }
  const skills: Skill[] = [
    { slug: 'a', name: 'A' },
    { slug: 'b', name: 'B' },
    { slug: 'c', name: 'C' },
    { slug: 'd', name: 'D' },
  ]

  test('Given 部分有使用记录 When 排序 Then 用过的按最近时间在前，未用的保持顺序在后', () => {
    const usage: Record<string, SkillUsageRecord> = {
      c: record(3),
      a: record(1),
    }
    expect(sortByUsage(skills, usage).map((s) => s.slug)).toEqual(['a', 'c', 'b', 'd'])
  })

  test('Given 「30 天未用」视角 When 排序 Then 最久没用的排最前', () => {
    const usage: Record<string, SkillUsageRecord> = {
      c: record(3),
      a: record(1),
    }
    expect(sortByUsage(skills, usage, 'oldest-first').map((s) => s.slug)).toEqual(['c', 'a', 'b', 'd'])
  })

  test('Given 全部无记录 When 排序 Then 顺序不变', () => {
    expect(sortByUsage(skills, {}).map((s) => s.slug)).toEqual(['a', 'b', 'c', 'd'])
  })

  test('Given 空列表 When 排序 Then 返回空', () => {
    expect(sortByUsage([], { a: record(1) })).toEqual([])
  })
})
