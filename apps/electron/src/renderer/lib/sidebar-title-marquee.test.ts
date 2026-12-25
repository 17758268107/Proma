import { describe, expect, test } from 'bun:test'
import {
  MARQUEE_MAX_DURATION_MS,
  MARQUEE_MIN_DURATION_MS,
  MARQUEE_SPEED_PX_PER_SEC,
  getMarqueeDurationMs,
  getMarqueeOverflowPx,
} from './sidebar-title-marquee'

describe('侧栏标题跑马灯（v0.22.80 对齐）', () => {
  test('Given 标题完整可见 When 计算溢出 Then 不产生滚动距离', () => {
    expect(getMarqueeOverflowPx(180, 180)).toBe(0)
    expect(getMarqueeOverflowPx(170, 180)).toBe(0)
  })

  test('Given 只溢出 1 像素 When 计算溢出 Then 视为未截断避免亚像素抖动', () => {
    expect(getMarqueeOverflowPx(181, 180)).toBe(0)
  })

  test('Given 标题被明显截断 When 计算溢出 Then 返回需要滚动的距离', () => {
    expect(getMarqueeOverflowPx(420, 180)).toBe(240)
  })

  test('Given 溢出 220 像素 When 计算时长 Then 按固定速度得到一秒', () => {
    expect(MARQUEE_SPEED_PX_PER_SEC).toBe(220)
    expect(getMarqueeDurationMs(220)).toBe(1000)
  })

  test('Given 极短溢出 When 计算时长 Then 不短于最短动画时长', () => {
    expect(getMarqueeDurationMs(10)).toBe(MARQUEE_MIN_DURATION_MS)
  })

  test('Given 超长标题 When 计算时长 Then 封顶避免无限拖长', () => {
    expect(getMarqueeDurationMs(30_000)).toBe(MARQUEE_MAX_DURATION_MS)
  })

  test('Given 没有溢出 When 计算时长 Then 不产生动画', () => {
    expect(getMarqueeDurationMs(0)).toBe(0)
    expect(getMarqueeDurationMs(-5)).toBe(0)
  })
})
