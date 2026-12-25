import { describe, expect, test } from 'bun:test'
import { bracketUnknownPosition } from './agent-file-snapshot'

describe('位置未知记录的 committedAt 区间夹逼', () => {
  test('Given 轴上有上下界 When 记录时间落在中间 Then 夹到该区间而不是最早侧', () => {
    const axis = [1000, 2000, 3000, 4000]
    expect(bracketUnknownPosition(axis, 2500)).toEqual({ lo: 2, hi: 2 })
  })

  test('Given 只有下界（记录比轴上最后一条还晚）When 夹逼 Then 落到轴尾', () => {
    const axis = [1000, 2000, 3000]
    expect(bracketUnknownPosition(axis, 9000)).toEqual({ lo: 3, hi: 3 })
  })

  test('Given 只有上界（记录比轴上第一条还早）When 夹逼 Then 落到轴首', () => {
    const axis = [5000, 6000, 7000]
    expect(bracketUnknownPosition(axis, 100)).toEqual({ lo: 0, hi: 0 })
  })

  test('Given 轴上完全没有可解析时间 When 夹逼 Then 返回 null 落回最早侧', () => {
    const axis = [NaN, NaN, NaN]
    expect(bracketUnknownPosition(axis, 1000)).toBeNull()
    expect(bracketUnknownPosition([], 1000)).toBeNull()
  })

  test('Given 记录没有 committedAt When 夹逼 Then 返回 null', () => {
    expect(bracketUnknownPosition([1000, 2000], undefined)).toBeNull()
  })

  test('Given 轴上有缺失时间点 When 夹逼 Then 跳过 NaN 位置仍能夹出区间', () => {
    const axis = [1000, NaN, 3000, NaN]
    // 只能确定「在 1000 那条之后、3000 那条之前」，中间那个没有时间点的槽位无法排除。
    expect(bracketUnknownPosition(axis, 2000)).toEqual({ lo: 1, hi: 2 })
  })
})
