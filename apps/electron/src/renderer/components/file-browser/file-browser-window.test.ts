import { describe, expect, test } from 'bun:test'
import {
  FILE_BROWSER_RENDER_CHUNK,
  hasMoreFileBrowserRows,
  resolveInitialRenderCount,
  resolveNextRenderCount,
  shouldResetFileBrowserRenderCount,
} from './file-browser-window'

describe('附件目录分批渲染（v0.22.80 对齐）', () => {
  test('Given 目录超过一屏 When 计算首屏 Then 只渲染首批行数', () => {
    expect(resolveInitialRenderCount(5_000)).toBe(FILE_BROWSER_RENDER_CHUNK)
    expect(FILE_BROWSER_RENDER_CHUNK).toBe(200)
  })

  test('Given 目录不足一屏 When 计算首屏 Then 全部渲染', () => {
    expect(resolveInitialRenderCount(37)).toBe(37)
    expect(resolveInitialRenderCount(200)).toBe(200)
  })

  test('Given 空目录 When 计算首屏 Then 渲染 0 行', () => {
    expect(resolveInitialRenderCount(0)).toBe(0)
    expect(resolveInitialRenderCount(-5)).toBe(0)
  })

  test('Given 已渲染首批 When 触底追加 Then 再多加一批且不越界', () => {
    expect(resolveNextRenderCount(200, 5_000)).toBe(400)
    expect(resolveNextRenderCount(400, 500)).toBe(500)
  })

  test('Given 尚未渲染任何行 When 触底追加 Then 从首批开始而不是跳批', () => {
    expect(resolveNextRenderCount(0, 5_000)).toBe(200)
  })

  test('Given 已渲染全部 When 再次触底 Then 行数保持不变', () => {
    expect(resolveNextRenderCount(5_000, 5_000)).toBe(5_000)
    expect(resolveNextRenderCount(6_000, 5_000)).toBe(5_000)
    expect(resolveNextRenderCount(100, 0)).toBe(0)
  })

  test('Given 渲染进度 When 判断是否还有更多 Then 只在未达总数时为真', () => {
    expect(hasMoreFileBrowserRows(200, 500)).toBe(true)
    expect(hasMoreFileBrowserRows(500, 500)).toBe(false)
    expect(hasMoreFileBrowserRows(0, 0)).toBe(false)
  })

  test('Given 切换目录 When 判断是否重置首屏 Then 根不同即重置、相同不重置', () => {
    expect(shouldResetFileBrowserRenderCount(null, 'session\u0000/a')).toBe(true)
    expect(shouldResetFileBrowserRenderCount('session\u0000/a', 'session\u0000/b')).toBe(true)
    expect(shouldResetFileBrowserRenderCount('session\u0000/a', 'session\u0000/a')).toBe(false)
  })
})
