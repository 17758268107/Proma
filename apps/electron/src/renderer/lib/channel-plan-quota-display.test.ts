import { describe, expect, it } from 'bun:test'
import type { ChannelPlanQuotaResult } from '@proma/shared'
import { getPlanQuotaDisplay } from './channel-plan-quota-display'

const base = { supported: true, planName: 'Kimi For Coding 套餐', provider: 'kimi-coding' } as const

describe('getPlanQuotaDisplay 月度额度胶囊（0.25.62）', () => {
  it('新 usages 形状（5h + 共享月度）：summary 同时给出 5H 与月度', () => {
    const quota = {
      ...base,
      windows: [
        { type: '5h', label: '5 小时窗口', remainingPercent: 83 },
        { type: 'monthly', label: '月度共享额度', remainingPercent: 41 },
      ],
    } as ChannelPlanQuotaResult
    const display = getPlanQuotaDisplay(quota, 'kimi-coding')
    expect(display?.summary).toBe('5H 83% · 月度共享额度 41%')
    expect(display?.title).toContain('月度共享额度: 剩余 41%')
  })

  it('旧形状（5h + weekly + 月度）：胶囊保持 5H 与周，月度在详情行', () => {
    const quota = {
      ...base,
      windows: [
        { type: '5h', label: '5 小时窗口', remainingPercent: 90 },
        { type: 'weekly', label: '每周窗口', remainingPercent: 70 },
        { type: 'monthly', label: '月度共享额度', remainingPercent: 55 },
      ],
    } as ChannelPlanQuotaResult
    const display = getPlanQuotaDisplay(quota, 'kimi-coding')
    expect(display?.summary).toBe('5H 90% · 周 70%')
    expect(display?.title).toContain('月度共享额度: 剩余 55%')
  })

  it('仅月度窗口：胶囊直接展示月度', () => {
    const quota = {
      ...base,
      windows: [{ type: 'monthly', label: '月度共享额度', remainingPercent: 41 }],
    } as ChannelPlanQuotaResult
    const display = getPlanQuotaDisplay(quota, 'kimi-coding')
    expect(display?.summary).toBe('月度共享额度 41%')
  })

  it('remainingLabel 优先于百分比', () => {
    const quota = {
      ...base,
      windows: [
        { type: '5h', label: '5 小时窗口', remainingPercent: 0, remainingLabel: '剩余 12 次' },
        { type: 'monthly', label: '月度共享额度', remainingPercent: 50, remainingLabel: '剩余 500 次' },
      ],
    } as ChannelPlanQuotaResult
    const display = getPlanQuotaDisplay(quota, 'kimi-coding')
    expect(display?.summary).toBe('5H 剩余 12 次 · 月度共享额度 剩余 500 次')
  })
})
