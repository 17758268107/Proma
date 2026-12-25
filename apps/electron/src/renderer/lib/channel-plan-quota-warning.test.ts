/**
 * 渠道订阅额度分档预警测试（v0.25.29 对齐）
 */

import { describe, expect, test } from 'bun:test'
import type { ChannelPlanQuotaResult, ChannelPlanQuotaWindow } from '@proma/shared'
import {
  formatQuotaWarningLabel,
  resolveQuotaWarningLevel,
} from './channel-plan-quota-warning'

const now = 1_700_000_000_000

function windowWith(overrides: Partial<ChannelPlanQuotaWindow> = {}): ChannelPlanQuotaWindow {
  return {
    type: 'custom',
    label: '账户余额',
    remainingPercent: 100,
    usedPercent: 0,
    ...overrides,
  }
}

function quota(overrides: Partial<ChannelPlanQuotaResult> = {}): ChannelPlanQuotaResult {
  return {
    supported: true,
    provider: 'deepseek',
    windows: [windowWith()],
    updatedAt: now,
    ...overrides,
  }
}

describe('额度分档预警 - 余额型额度', () => {
  test('Given 余额充足 When 判定 Then 无预警', () => {
    const result = quota({
      windows: [windowWith({ remainingLabel: '¥80.00' })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('none')
  })

  test('Given 余额适中（低于信息阈值）When 判定 Then 信息级预警', () => {
    const result = quota({
      windows: [windowWith({ remainingLabel: '¥30.00' })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('info')
  })

  test('Given 余额偏低（低于警告阈值）When 判定 Then 警告级预警', () => {
    const result = quota({
      windows: [windowWith({ remainingLabel: '¥5.00' })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('warning')
  })

  test('Given 余额耗尽 When 判定 Then 严重级预警', () => {
    const result = quota({
      windows: [windowWith({ remainingLabel: '¥0.00' })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('critical')
  })

  test('Given 美元余额 When 判定 Then 按金额正确分档', () => {
    const result = quota({
      windows: [windowWith({ remainingLabel: '$3.00' })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('warning')
  })
})

describe('额度分档预警 - 百分比型额度', () => {
  test('Given 剩余充足 When 判定 Then 无预警', () => {
    const result = quota({
      provider: 'kimi-coding',
      windows: [windowWith({ remainingPercent: 80 })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('none')
  })

  test('Given 剩余适中 When 判定 Then 信息级预警', () => {
    const result = quota({
      provider: 'kimi-coding',
      windows: [windowWith({ remainingPercent: 35 })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('info')
  })

  test('Given 剩余偏低 When 判定 Then 警告级预警', () => {
    const result = quota({
      provider: 'kimi-coding',
      windows: [windowWith({ remainingPercent: 10 })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('warning')
  })

  test('Given 剩余耗尽 When 判定 Then 严重级预警', () => {
    const result = quota({
      provider: 'kimi-coding',
      windows: [windowWith({ remainingPercent: 0 })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('critical')
  })
})

describe('额度分档预警 - 多窗口与异常态', () => {
  test('Given 多窗口且部分预警 When 判定 Then 取最严重级别', () => {
    const result = quota({
      windows: [
        windowWith({ label: '5H', remainingPercent: 60 }),
        windowWith({ label: '周', remainingPercent: 5 }),
      ],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('warning')
  })

  test('Given 额度不可用 When 判定 Then 严重级预警', () => {
    const result = quota({
      supported: true,
      message: 'DeepSeek 账户余额不可用',
    })
    expect(resolveQuotaWarningLevel(result)).toBe('critical')
  })

  test('Given 额度不支持 When 判定 Then 无预警', () => {
    const result = quota({
      supported: false,
      message: '当前渠道不支持订阅 Plan 额度查询',
      windows: [],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('none')
  })

  test('Given 额度为空 When 判定 Then 无预警', () => {
    expect(resolveQuotaWarningLevel(null)).toBe('none')
  })

  test('Given 无法解析余额标签 When 判定 Then 回退百分比分档', () => {
    const result = quota({
      windows: [windowWith({ remainingLabel: '未知', remainingPercent: 15 })],
    })
    expect(resolveQuotaWarningLevel(result)).toBe('warning')
  })
})

describe('额度分档预警 - 文案', () => {
  test('Given 严重级 When 格式化 Then 返回严重不足文案', () => {
    expect(formatQuotaWarningLabel('critical')).toBe('余额严重不足')
  })

  test('Given 警告级 When 格式化 Then 返回偏低文案', () => {
    expect(formatQuotaWarningLabel('warning')).toBe('余额偏低')
  })

  test('Given 信息级 When 格式化 Then 返回适中文案', () => {
    expect(formatQuotaWarningLabel('info')).toBe('余额适中')
  })

  test('Given 无预警 When 格式化 Then 返回 null', () => {
    expect(formatQuotaWarningLabel('none')).toBeNull()
  })
})
