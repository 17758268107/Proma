import { describe, expect, test } from 'bun:test'
import { rememberSidebarScrollTop, resolveSidebarScrollRestore } from './sidebar-scroll-memory'

describe('侧栏会话树滚动记忆', () => {
  test('Given 向下滚动 512 像素 When 记录 Then 按原值保存', () => {
    expect(rememberSidebarScrollTop(512)).toBe(512)
  })

  test('Given 小数滚动位置 When 记录 Then 四舍五入为整数', () => {
    expect(rememberSidebarScrollTop(233.6)).toBe(234)
  })

  test('Given 非数值或负数 When 记录 Then 归零处理', () => {
    expect(rememberSidebarScrollTop(Number.NaN)).toBe(0)
    expect(rememberSidebarScrollTop(-40)).toBe(0)
    expect(rememberSidebarScrollTop(0)).toBe(0)
  })

  test('Given 存在非零记忆 When 决定恢复 Then 返回该位置', () => {
    expect(resolveSidebarScrollRestore(rememberSidebarScrollTop(480))).toBe(480)
  })

  test('Given 没有记忆或位置为 0 When 决定恢复 Then 返回 null 不干预滚动', () => {
    expect(resolveSidebarScrollRestore(null)).toBeNull()
    expect(resolveSidebarScrollRestore(0)).toBeNull()
  })
})
