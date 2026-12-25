import { describe, expect, test } from 'bun:test'
import {
  PREVIEW_ZOOM_MAX,
  PREVIEW_ZOOM_MIN,
  clampPreviewZoom,
  resolvePreviewZoom,
} from './browser-pinch-zoom'

describe('HTML 预览捏合缩放策略', () => {
  test('Given 预览处于默认缩放 When 捏合事件没有纵向增量 Then 缩放保持 1', () => {
    expect(resolvePreviewZoom(1, 0)).toBe(1)
  })

  test('Given 预览处于默认缩放 When 双指放大（deltaY 为负） Then 按一个滚轮格放大', () => {
    expect(resolvePreviewZoom(1, -100)).toBe(1.11)
  })

  test('Given 预览处于默认缩放 When 双指缩小（deltaY 为正） Then 按一个滚轮格缩小', () => {
    expect(resolvePreviewZoom(1, 100)).toBe(0.9)
  })

  test('Given 触控板产生精确小增量 When 换算缩放 Then 增量按比例作用，不会跳档', () => {
    expect(resolvePreviewZoom(1, -10)).toBe(1.01)
    expect(resolvePreviewZoom(1, -1)).toBe(1)
  })

  test('Given 单次事件增量异常大 When 换算缩放 Then 最多折算 3 个滚轮格', () => {
    expect(resolvePreviewZoom(1, -10_000)).toBe(1.35)
  })

  test('Given 预览已缩放到上下限 When 继续同方向捏合 Then 夹在允许区间', () => {
    expect(resolvePreviewZoom(PREVIEW_ZOOM_MAX, -100)).toBe(PREVIEW_ZOOM_MAX)
    expect(resolvePreviewZoom(PREVIEW_ZOOM_MIN, 100)).toBe(PREVIEW_ZOOM_MIN)
  })

  test('Given 缩放值非法 When 夹取 Then 回落到最小倍率', () => {
    expect(clampPreviewZoom(Number.NaN)).toBe(PREVIEW_ZOOM_MIN)
    expect(clampPreviewZoom(0)).toBe(PREVIEW_ZOOM_MIN)
    expect(clampPreviewZoom(99)).toBe(PREVIEW_ZOOM_MAX)
  })
})
