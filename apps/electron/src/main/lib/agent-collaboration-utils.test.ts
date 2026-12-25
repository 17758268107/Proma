import { describe, expect, test } from 'bun:test'
import {
  DELEGATION_RESULT_CHAR_LIMIT,
  DELEGATION_RESULT_MIN_CHAR_SLICE,
  DELEGATION_RESULT_TOTAL_CHAR_BUDGET,
  applyDelegationResultBudget,
} from './agent-collaboration-utils'

function makeSummary(length: number): string {
  return '结'.repeat(length)
}

describe('协作子会话结果按预算收敛（v0.20.14）', () => {
  test('Given 空结果列表 When 应用预算 Then 返回空列表', () => {
    expect(applyDelegationResultBudget([])).toEqual([])
  })

  test('Given 只有一条超长结果 When 应用预算 Then 按单条上限保留并追加收敛说明', () => {
    const summary = makeSummary(DELEGATION_RESULT_CHAR_LIMIT + 500)
    const [result] = applyDelegationResultBudget([{ delegationId: 'd1', resultSummary: summary }])
    expect(result?.resultSummary?.startsWith(summary.slice(0, DELEGATION_RESULT_CHAR_LIMIT))).toBe(true)
    expect(result?.resultSummary?.startsWith(summary.slice(0, DELEGATION_RESULT_CHAR_LIMIT + 1))).toBe(false)
    expect(result?.resultSummary).toContain('协作结果已按汇总预算收敛')
  })

  test('Given 多条超长结果 When 应用预算 Then 总预算均摊到每条并说明如何看完整记录', () => {
    const items = Array.from({ length: 10 }, (_, index) => ({
      delegationId: `d${index}`,
      resultSummary: makeSummary(DELEGATION_RESULT_CHAR_LIMIT),
    }))

    const budgeted = applyDelegationResultBudget(items)
    const share = Math.floor(DELEGATION_RESULT_TOTAL_CHAR_BUDGET / items.length)
    for (const item of budgeted) {
      expect(item.resultSummary?.startsWith(makeSummary(share))).toBe(true)
      expect(item.resultSummary).toContain('协作结果已按汇总预算收敛')
      expect(item.resultSummary).toContain('完整记录请打开该子会话查看')
    }
  })

  test('Given 子会话数量极多 When 应用预算 Then 每条仍保留最小可读长度', () => {
    const items = Array.from({ length: 200 }, (_, index) => ({
      delegationId: `d${index}`,
      resultSummary: makeSummary(DELEGATION_RESULT_CHAR_LIMIT),
    }))

    const budgeted = applyDelegationResultBudget(items)
    expect(budgeted[0]?.resultSummary?.startsWith(makeSummary(DELEGATION_RESULT_MIN_CHAR_SLICE))).toBe(true)
  })

  test('Given 结果本来就不长 When 应用预算 Then 原样返回同一对象', () => {
    const short = { delegationId: 'd1', resultSummary: '简短结论' }
    const running = { delegationId: 'd2' }
    const unknown = { delegationId: 'd3', resultSummary: 42 }

    const budgeted = applyDelegationResultBudget([short, running, unknown])
    expect(budgeted[0]).toBe(short)
    expect(budgeted[1]).toBe(running)
    expect(budgeted[2]).toBe(unknown)
  })

  test('Given 自定义总预算 When 应用预算 Then 均摊低于最小保留长度时按最小保留', () => {
    const items = [
      { delegationId: 'd1', resultSummary: makeSummary(5_000) },
      { delegationId: 'd2', resultSummary: makeSummary(5_000) },
    ]

    const budgeted = applyDelegationResultBudget(items, 2_000)
    // 2000 / 2 = 1000 低于最小保留，实际按 1200 截断
    for (const item of budgeted) {
      expect(item.resultSummary?.startsWith(makeSummary(DELEGATION_RESULT_MIN_CHAR_SLICE))).toBe(true)
      expect(item.resultSummary?.startsWith(makeSummary(DELEGATION_RESULT_MIN_CHAR_SLICE + 1))).toBe(false)
    }
  })
})
