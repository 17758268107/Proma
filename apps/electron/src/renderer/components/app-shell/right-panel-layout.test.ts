import { describe, expect, test } from 'bun:test'
import {
  COMPACT_CONTENT_MIN_WIDTH_PX,
  COMPACT_LAYOUT_MAX_WIDTH_PX,
  resolveCompactLayout,
} from './right-panel-layout'

describe('紧凑单栏布局判定（v0.22.0）', () => {
  test('窄到手机尺寸时进入紧凑模式', () => {
    // Given 视口宽度低于阈值
    // When 判定布局模式
    // Then 进入紧凑单栏
    expect(resolveCompactLayout(390)).toBe(true)
    expect(resolveCompactLayout(COMPACT_LAYOUT_MAX_WIDTH_PX - 1)).toBe(true)
  })

  test('桌面宽度保持常规布局', () => {
    // Given 视口宽度等于或高于阈值
    // When 判定布局模式
    // Then 保持三栏桌面布局
    expect(resolveCompactLayout(COMPACT_LAYOUT_MAX_WIDTH_PX)).toBe(false)
    expect(resolveCompactLayout(1440)).toBe(false)
  })

  test('尚未测得宽度时不闪入紧凑态', () => {
    // Given 宽度为 0 / 负数 / 非数值
    // When 判定布局模式
    // Then 回落为常规布局，等真实尺寸到达再决定
    expect(resolveCompactLayout(0)).toBe(false)
    expect(resolveCompactLayout(-1)).toBe(false)
    expect(resolveCompactLayout(Number.NaN)).toBe(false)
    expect(resolveCompactLayout(Number.POSITIVE_INFINITY)).toBe(false)
  })

  test('阈值可覆盖且留出内容最小宽度', () => {
    // Given 自定义阈值（例如更保守的 760px）
    expect(resolveCompactLayout(700, 760)).toBe(true)
    expect(resolveCompactLayout(700, 680)).toBe(false)
    // Given 默认阈值仍足以容纳收起侧栏后的单栏内容
    expect(COMPACT_LAYOUT_MAX_WIDTH_PX - COMPACT_CONTENT_MIN_WIDTH_PX).toBeGreaterThan(0)
  })
})
