import { describe, expect, test } from 'bun:test'
import {
  getCompactOverlayTopInsetPx,
  WINDOW_TITLEBAR_HEIGHT_PX,
} from './window-titlebar-layout'

describe('紧凑模式标题栏让位（v0.22.97 紧凑标题栏修复）', () => {
  test('Windows 覆盖层从原生标题栏下沿起排，保留拖拽区', () => {
    // Given Windows 平台有自绘标题栏与窗口控制按钮
    // When 计算紧凑覆盖层的顶部内缩
    // Then 让出整条标题栏高度，窗口仍可拖动
    expect(getCompactOverlayTopInsetPx(true)).toBe(WINDOW_TITLEBAR_HEIGHT_PX)
    expect(WINDOW_TITLEBAR_HEIGHT_PX).toBeGreaterThan(0)
  })

  test('其他平台覆盖层贴到视口顶部', () => {
    // Given macOS / Linux 由面板自带的 titlebar-drag-region 承担拖拽
    // When 计算紧凑覆盖层的顶部内缩
    // Then 不需要额外让位
    expect(getCompactOverlayTopInsetPx(false)).toBe(0)
  })
})
