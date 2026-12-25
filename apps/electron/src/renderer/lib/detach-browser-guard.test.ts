import { describe, expect, test } from 'bun:test'
import {
  buildDetachBrowserConfirmText,
  countOpenBrowserTabs,
  shouldAskBeforeDetachWithBrowser,
} from './detach-browser-guard'

describe('拆窗前的网页确认', () => {
  test('Given 会话没有打开着的网页 When 统计 Then 数量为 0 且不询问', () => {
    expect(countOpenBrowserTabs({ tabs: [] })).toBe(0)
    expect(shouldAskBeforeDetachWithBrowser({ tabs: [] })).toBe(false)
  })

  test('Given 主进程还没返回状态 When 统计 Then 视为没有网页且不询问', () => {
    expect(countOpenBrowserTabs(null)).toBe(0)
    expect(countOpenBrowserTabs(undefined)).toBe(0)
    expect(shouldAskBeforeDetachWithBrowser(null)).toBe(false)
  })

  test('Given 会话打开了 3 个网页 When 判断 Then 拆窗前需要询问', () => {
    const state = { tabs: [{ tabId: 'a' }, { tabId: 'b' }, { tabId: 'c' }] }
    expect(countOpenBrowserTabs(state)).toBe(3)
    expect(shouldAskBeforeDetachWithBrowser(state)).toBe(true)
  })

  test('Given 需要询问 When 生成文案 Then 标题说明网页存在、描述给出数量与去向', () => {
    const text = buildDetachBrowserConfirmText(2)
    expect(text.title).toContain('网页')
    expect(text.description).toContain('2')
    expect(text.description).toContain('新窗口')
  })
})
