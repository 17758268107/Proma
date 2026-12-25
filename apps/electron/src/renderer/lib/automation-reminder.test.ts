/**
 * 定时任务「结果提醒」展示逻辑测试（官方文档 /docs/automation 对齐）
 */

import { describe, expect, test } from 'bun:test'
import type { Automation, AutomationRun } from '@proma/shared'
import {
  countUnviewedRuns,
  formatReminderPolicyLabel,
  getNextUnviewedRun,
  resolveReminderPolicy,
  shouldCountRunAsUnviewed,
} from './automation-reminder'

const now = 1_700_000_000_000

function run(ageMinutes: number, status: AutomationRun['status'] = 'success'): AutomationRun {
  return { runAt: now - ageMinutes * 60_000, sessionId: `s-${ageMinutes}-${status}`, status }
}

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'a1',
    name: '任务',
    prompt: '描述',
    active: true,
    scheduleType: 'interval',
    intervalMinutes: 10,
    channelId: 'c1',
    createdAt: now,
    updatedAt: now,
    nextRunAt: now + 60_000,
    runHistory: [],
    ...overrides,
  }
}

describe('提醒策略解析', () => {
  test('Given 合法策略 When 解析 Then 原样返回', () => {
    expect(resolveReminderPolicy('unread')).toBe('unread')
    expect(resolveReminderPolicy('unreadOnFailure')).toBe('unreadOnFailure')
    expect(resolveReminderPolicy('silent')).toBe('silent')
  })

  test('Given undefined 或脏数据 When 解析 Then 回退默认档 unread', () => {
    expect(resolveReminderPolicy(undefined)).toBe('unread')
    expect(resolveReminderPolicy('bogus' as AutomationReminderPolicyUnused)).toBe('unread')
  })
})

// 占位类型仅在测试里模拟脏数据，不会进入生产代码
type AutomationReminderPolicyUnused = never

describe('运行是否计入待查看', () => {
  test('Given skipped 运行 When 判定 Then 不计入（不算执行结果）', () => {
    expect(shouldCountRunAsUnviewed(run(1, 'skipped'), 'unread')).toBe(false)
  })

  test('Given unread 策略 When 成功或失败 Then 都计入', () => {
    expect(shouldCountRunAsUnviewed(run(1, 'success'), 'unread')).toBe(true)
    expect(shouldCountRunAsUnviewed(run(1, 'error'), 'unread')).toBe(true)
  })

  test('Given unreadOnFailure 策略 When 仅失败计入', () => {
    expect(shouldCountRunAsUnviewed(run(1, 'success'), 'unreadOnFailure')).toBe(false)
    expect(shouldCountRunAsUnviewed(run(1, 'error'), 'unreadOnFailure')).toBe(true)
  })

  test('Given silent 策略 When 任意运行 Then 不计入', () => {
    expect(shouldCountRunAsUnviewed(run(1, 'success'), 'silent')).toBe(false)
    expect(shouldCountRunAsUnviewed(run(1, 'error'), 'silent')).toBe(false)
  })

  test('Given undefined 策略 When 判定 Then 按默认档 unread', () => {
    expect(shouldCountRunAsUnviewed(run(1, 'success'), undefined)).toBe(true)
  })
})

describe('待查看计数与直达', () => {
  test('Given 无 lastViewedRunAt When 计数 Then 全部未查看运行计入', () => {
    const a = automation({ runHistory: [run(1), run(2, 'error'), run(3, 'skipped')] })
    expect(countUnviewedRuns(a)).toBe(2)
  })

  test('Given lastViewedRunAt 之后有新运行 When 计数 Then 只计晚于查看时间的', () => {
    const viewed = now - 30 * 60_000
    const a = automation({
      lastViewedRunAt: viewed,
      runHistory: [run(1), run(20), run(40, 'error')],
    })
    // run(1) 早于查看时间不计；run(20) 计入；run(40) 为失败且晚于查看时间计入
    expect(countUnviewedRuns(a)).toBe(2)
  })

  test('Given unreadOnFailure 策略 When 计数 Then 只计失败运行', () => {
    const a = automation({
      reminderPolicy: 'unreadOnFailure',
      runHistory: [run(1, 'success'), run(2, 'error'), run(3, 'error')],
    })
    expect(countUnviewedRuns(a)).toBe(2)
  })

  test('Given silent 策略 When 计数 Then 恒为 0', () => {
    const a = automation({ reminderPolicy: 'silent', runHistory: [run(1, 'error')] })
    expect(countUnviewedRuns(a)).toBe(0)
  })

  test('Given 有未查看运行 When 取最近一条 Then 返回最新（runHistory 最新在前）', () => {
    const a = automation({ runHistory: [run(1), run(2)] })
    expect(getNextUnviewedRun(a)?.runAt).toBe(a.runHistory[0]?.runAt)
  })

  test('Given 无未查看运行 When 取最近一条 Then 返回 null', () => {
    const a = automation({ runHistory: [run(1)], lastViewedRunAt: now })
    expect(getNextUnviewedRun(a)).toBeNull()
  })
})

describe('策略标签文案', () => {
  test('Given silent When 格式化 Then 显示静默运行', () => {
    expect(formatReminderPolicyLabel('silent')).toBe('静默运行')
  })

  test('Given unreadOnFailure When 格式化 Then 显示仅失败提醒', () => {
    expect(formatReminderPolicyLabel('unreadOnFailure')).toBe('仅失败提醒')
  })

  test('Given unread 或 undefined When 格式化 Then 不显示标签', () => {
    expect(formatReminderPolicyLabel('unread')).toBeNull()
    expect(formatReminderPolicyLabel(undefined)).toBeNull()
  })
})
