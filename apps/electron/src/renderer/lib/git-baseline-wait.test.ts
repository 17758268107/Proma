import { describe, expect, test } from 'bun:test'
import {
  GIT_BASELINE_HARD_LIMIT_MS,
  GIT_BASELINE_MAX_WAIT_MS,
  GIT_BASELINE_MIN_WAIT_MS,
  resolveGitBaselineWaitMs,
  waitForGitBaseline,
} from './git-baseline-wait'

/** 延迟指定毫秒后 resolve 的任务，模拟慢速 git 基线扫描。 */
function delayedTask<TValue>(value: TValue, delayMs: number): Promise<TValue> {
  return new Promise<TValue>((resolve) => {
    setTimeout(() => resolve(value), delayMs)
  })
}

describe('resolveGitBaselineWaitMs', () => {
  test('Given 未提供等待上限 When 解析 Then 回落到约 3 秒的默认值', () => {
    expect(resolveGitBaselineWaitMs(undefined)).toBe(GIT_BASELINE_MAX_WAIT_MS)
    expect(resolveGitBaselineWaitMs(null)).toBe(GIT_BASELINE_MAX_WAIT_MS)
    expect(resolveGitBaselineWaitMs(Number.NaN)).toBe(GIT_BASELINE_MAX_WAIT_MS)
    expect(resolveGitBaselineWaitMs(Number.POSITIVE_INFINITY)).toBe(GIT_BASELINE_MAX_WAIT_MS)
    expect(resolveGitBaselineWaitMs('3000')).toBe(GIT_BASELINE_MAX_WAIT_MS)
  })

  test('Given 上限过小或过大 When 解析 Then 夹到合法区间', () => {
    expect(resolveGitBaselineWaitMs(0)).toBe(GIT_BASELINE_MIN_WAIT_MS)
    expect(resolveGitBaselineWaitMs(-5_000)).toBe(GIT_BASELINE_MIN_WAIT_MS)
    expect(resolveGitBaselineWaitMs(60_000)).toBe(GIT_BASELINE_HARD_LIMIT_MS)
    expect(resolveGitBaselineWaitMs(1_500)).toBe(1_500)
  })

  test('Given 带小数的上限 When 解析 Then 向下取整', () => {
    expect(resolveGitBaselineWaitMs(1_234.9)).toBe(1_234)
  })
})

describe('waitForGitBaseline', () => {
  test('Given 基线在预算内就绪 When 等待 Then 直接返回结果且不降级', async () => {
    const outcome = await waitForGitBaseline(delayedTask(['a.ts'], 20), [], 1_000)

    expect(outcome.value).toEqual(['a.ts'])
    expect(outcome.degraded).toBe(false)
    expect(await outcome.settled).toEqual(['a.ts'])
  })

  test('Given 基线超过预算仍未就绪 When 等待 Then 先用降级空值返回', async () => {
    const outcome = await waitForGitBaseline(delayedTask(['late.ts'], 900), [], 250)

    expect(outcome.value).toEqual([])
    expect(outcome.degraded).toBe(true)
  })

  test('Given 已降级 When 原始任务随后完成 Then settled 提供增量更新的数据', async () => {
    const outcome = await waitForGitBaseline(delayedTask(['late.ts'], 400), [], 250)

    expect(outcome.degraded).toBe(true)
    expect(await outcome.settled).toEqual(['late.ts'])
  })

  test('Given 等待上限被解析为下限 When 任务略慢于下限 Then 仍按预算降级而非无限等待', async () => {
    // 0 会被夹到 GIT_BASELINE_MIN_WAIT_MS（200ms），任务 600ms 必然降级。
    const outcome = await waitForGitBaseline(delayedTask(['slow.ts'], 600), [], 0)

    expect(outcome.degraded).toBe(true)
    expect(outcome.value).toEqual([])
  })

  test('Given 基线计算失败 When 等待 Then 错误抛给调用方处理', async () => {
    const failing = delayedTask(['never'], 10).then(() => {
      throw new Error('git 不可用')
    })

    await expect(waitForGitBaseline(failing, [], 1_000)).rejects.toThrow('git 不可用')
  })
})
