import { describe, expect, test } from 'bun:test'
import { clampVirtualScrollOffset, shouldResetVirtualScrollState } from './virtual-scroll-state'

describe('虚拟列表状态重置决策', () => {
  test('Given 同一列表身份 When 行内容增量变化 Then 不重置，保留测量与滚动位置', () => {
    expect(shouldResetVirtualScrollState('agent-favorites', 'agent-favorites')).toBe(false)
  })

  test('Given 从活跃视图切到收藏视图 When 列表身份改变 Then 需要重置虚拟滚动状态', () => {
    expect(shouldResetVirtualScrollState('chat-active', 'agent-favorites')).toBe(true)
    expect(shouldResetVirtualScrollState('agent-archived', 'agent-favorites')).toBe(true)
  })

  test('Given 首次挂载（无历史身份）When 提供列表身份 Then 不视为切换，避免打断初始渲染', () => {
    expect(shouldResetVirtualScrollState(undefined, 'agent-favorites')).toBe(false)
    expect(shouldResetVirtualScrollState(null, 'agent-favorites')).toBe(false)
  })

  test('Given 列表未提供身份 When 比较 Then 保持旧行为不重置', () => {
    expect(shouldResetVirtualScrollState('agent-favorites', undefined)).toBe(false)
    expect(shouldResetVirtualScrollState('agent-favorites', null)).toBe(false)
  })
})

describe('虚拟列表滚动偏移收敛', () => {
  test('Given 旧列表停在底部 When 新列表内容更短 Then 偏移收敛到内容范围内', () => {
    expect(clampVirtualScrollOffset(1_200, 400, 300)).toBe(100)
  })

  test('Given 内容仍足以容纳视口 When 收敛偏移 Then 保留用户原有位置', () => {
    expect(clampVirtualScrollOffset(500, 2_000, 300)).toBe(500)
  })

  test('Given 偏移为负数、0 或非法值 When 收敛偏移 Then 回到顶部', () => {
    expect(clampVirtualScrollOffset(-30, 1_000, 300)).toBe(0)
    expect(clampVirtualScrollOffset(0, 1_000, 300)).toBe(0)
    expect(clampVirtualScrollOffset(Number.NaN, 1_000, 300)).toBe(0)
  })

  test('Given 内容高度小于视口 When 收敛偏移 Then 不产生负的最大偏移', () => {
    expect(clampVirtualScrollOffset(200, 100, 300)).toBe(0)
  })
})
