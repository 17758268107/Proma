import { describe, expect, test } from 'bun:test'
import {
  BROWSER_PAGE_ZOOM_MAX,
  BROWSER_PAGE_ZOOM_MIN,
  clampBrowserPageZoom,
  resolveBrowserPageZoom,
} from './browser-zoom-policy'

describe('受管浏览器捏合缩放策略', () => {
  test('Given 页面处于默认缩放 When 捏合事件没有纵向增量 Then 缩放保持 1', () => {
    expect(resolveBrowserPageZoom(1, 0)).toBe(1)
  })

  test('Given 页面处于默认缩放 When 双指放大（deltaY 为负） Then 按一个滚轮格温和放大', () => {
    expect(resolveBrowserPageZoom(1, -100)).toBe(1.11)
  })

  test('Given 页面处于默认缩放 When 双指缩小（deltaY 为正） Then 按一个滚轮格缩小', () => {
    expect(resolveBrowserPageZoom(1, 100)).toBe(0.9)
  })

  test('Given 触控板产生精确小增量 When 换算缩放 Then 增量按比例作用，不会跳档', () => {
    expect(resolveBrowserPageZoom(1, -10)).toBe(1.01)
    expect(resolveBrowserPageZoom(1, -1)).toBe(1)
  })

  test('Given 单次事件增量异常大 When 换算缩放 Then 最多折算 3 个滚轮格', () => {
    expect(resolveBrowserPageZoom(1, -10_000)).toBe(1.35)
  })

  test('Given 页面已缩放到上限 When 继续放大 Then 夹在最大倍率', () => {
    expect(resolveBrowserPageZoom(BROWSER_PAGE_ZOOM_MAX, -100)).toBe(BROWSER_PAGE_ZOOM_MAX)
  })

  test('Given 页面已缩放到下限 When 继续缩小 Then 夹在最小倍率', () => {
    expect(resolveBrowserPageZoom(BROWSER_PAGE_ZOOM_MIN, 100)).toBe(BROWSER_PAGE_ZOOM_MIN)
  })

  test('Given 当前缩放是非法值 When 夹取 Then 回落到最小倍率', () => {
    expect(clampBrowserPageZoom(Number.NaN)).toBe(BROWSER_PAGE_ZOOM_MIN)
    expect(clampBrowserPageZoom(0)).toBe(BROWSER_PAGE_ZOOM_MIN)
    expect(clampBrowserPageZoom(99)).toBe(BROWSER_PAGE_ZOOM_MAX)
  })

  test('Given 反复放大 When 连续换算 Then 结果始终落在允许区间内', () => {
    let factor = 1
    for (let index = 0; index < 60; index += 1) factor = resolveBrowserPageZoom(factor, -120)
    expect(factor).toBeLessThanOrEqual(BROWSER_PAGE_ZOOM_MAX)
    expect(factor).toBeGreaterThanOrEqual(BROWSER_PAGE_ZOOM_MIN)
    factor = 1
    for (let index = 0; index < 60; index += 1) factor = resolveBrowserPageZoom(factor, 120)
    expect(factor).toBe(BROWSER_PAGE_ZOOM_MIN)
  })
})
