import { describe, expect, test } from 'bun:test'
import { shouldStopScrollFollow } from './scroll-follow-gesture'

describe('滚动跟随的手势判定', () => {
  test('Given 缓慢向上滚动 When 判定 Then 位置向上变化即停止跟随', () => {
    expect(shouldStopScrollFollow({ wheelDeltaY: null, scrollTopDelta: -2 })).toBe(true)
  })

  test('Given 滚轮向上 When 判定 Then 立即停止跟随', () => {
    expect(shouldStopScrollFollow({ wheelDeltaY: -53, scrollTopDelta: null })).toBe(true)
  })

  test('Given 用户停在底部、内容向下增长 When 判定 Then 不停止跟随', () => {
    expect(shouldStopScrollFollow({ wheelDeltaY: null, scrollTopDelta: 120 })).toBe(false)
    expect(shouldStopScrollFollow({ wheelDeltaY: 120, scrollTopDelta: 120 })).toBe(false)
  })

  test('Given 位置没有变化 When 判定 Then 不干预跟随', () => {
    expect(shouldStopScrollFollow({ wheelDeltaY: null, scrollTopDelta: 0 })).toBe(false)
  })

  test('Given 非数值增量 When 判定 Then 忽略而不抛错', () => {
    expect(shouldStopScrollFollow({ wheelDeltaY: Number.NaN, scrollTopDelta: Number.NaN })).toBe(false)
    expect(shouldStopScrollFollow({ wheelDeltaY: null, scrollTopDelta: null })).toBe(false)
  })
})
