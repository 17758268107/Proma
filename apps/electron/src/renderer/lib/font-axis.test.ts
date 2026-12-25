import { describe, expect, test } from 'bun:test'
import { resolveFontAxis, resolveFontSizeShortcutAction } from './font-axis'
import type { FontAxisElement, FontSizeKeyInput } from './font-axis'

/** 用祖先选择器集合模拟 DOM：closest 命中列表中的选择器时返回一个假元素 */
function createElementWithAncestors(ancestors: readonly string[]): FontAxisElement {
  return {
    closest: (selector: string) => (ancestors.includes(selector) ? {} : null),
  }
}

const KEY_BASE: FontSizeKeyInput = {
  key: '=',
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  isComposing: false,
}

describe('字号轴解析（Cmd/Ctrl+= 分轴调节）', () => {
  test('焦点在终端容器内时解析为终端轴', () => {
    // Given 焦点元素向上能匹配到 data-font-axis="terminal"
    const focused = createElementWithAncestors(['[data-font-axis="terminal"]'])
    // When 解析当前字号轴
    // Then 命中终端轴
    expect(resolveFontAxis(focused)).toBe('terminal')
  })

  test('焦点在代码块内时解析为代码轴', () => {
    // Given 显式标记
    const marked = createElementWithAncestors(['[data-font-axis="code"]'])
    // Given 仅有 CodeBlock 包装层的结构回退
    const structural = createElementWithAncestors(['.code-block-wrapper'])
    // When / Then 两者都解析为代码轴
    expect(resolveFontAxis(marked)).toBe('code')
    expect(resolveFontAxis(structural)).toBe('code')
  })

  test('代码块嵌套在正文容器内时仍优先解析为代码轴', () => {
    // Given 祖先链上同时存在正文与代码标记
    const focused = createElementWithAncestors(['[data-font-axis="content"]', '.code-block-wrapper'])
    // When 解析字号轴
    // Then 更内层的代码轴胜出，避免永远调不到代码字号
    expect(resolveFontAxis(focused)).toBe('code')
  })

  test('无法判定焦点区域时回落到正文轴', () => {
    // Given 没有任何轴标记的普通输入框
    const focused = createElementWithAncestors([])
    // When 解析字号轴（含焦点缺失的情况）
    // Then 默认正文轴
    expect(resolveFontAxis(focused)).toBe('content')
    expect(resolveFontAxis(null)).toBe('content')
    expect(resolveFontAxis(undefined)).toBe('content')
  })
})

describe('分轴字号快捷键动作解析', () => {
  test('macOS 上纯 Cmd+= 与 Cmd+- 分别放大与缩小', () => {
    // Given macOS 平台
    // When 按下 Cmd+=（含 shift 上报的 +）
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true, key: '=' }, true)).toBe('increase')
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true, key: '+' }, true)).toBe('increase')
    // When 按下 Cmd+-
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true, key: '-' }, true)).toBe('decrease')
  })

  test('Windows 上纯 Ctrl+= 与 Ctrl+- 分别放大与缩小', () => {
    // Given Windows 平台
    // When 按下 Ctrl+=
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, ctrlKey: true }, false)).toBe('increase')
    // When 按下 Ctrl+-
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, ctrlKey: true, key: '-' }, false)).toBe('decrease')
  })

  test('带 Shift 的组合不属于字号轴，留给整窗缩放', () => {
    // Given 用户按的是 Cmd/Ctrl+Shift+= 或 Shift+-
    const macZoom = { ...KEY_BASE, metaKey: true, shiftKey: true, key: '+' }
    const winZoom = { ...KEY_BASE, ctrlKey: true, shiftKey: true, key: '-' }
    // When 解析动作
    // Then 返回 null，由主进程原生菜单角色处理
    expect(resolveFontSizeShortcutAction(macZoom, true)).toBeNull()
    expect(resolveFontSizeShortcutAction(winZoom, false)).toBeNull()
  })

  test('修饰键不匹配或平台错配时不触发', () => {
    // Given Windows 上误按 Cmd+=、macOS 上误按 Ctrl+=，以及 Alt 组合
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true }, false)).toBeNull()
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, ctrlKey: true }, true)).toBeNull()
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, ctrlKey: true, altKey: true }, false)).toBeNull()
    // Given 没有任何主修饰键
    expect(resolveFontSizeShortcutAction(KEY_BASE, false)).toBeNull()
  })

  test('输入法组合中与其他按键不触发', () => {
    // Given 输入法正在组合
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true, isComposing: true }, true)).toBeNull()
    // Given 按的是其他键
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true, key: '0' }, true)).toBeNull()
    expect(resolveFontSizeShortcutAction({ ...KEY_BASE, metaKey: true, key: 'a' }, true)).toBeNull()
  })
})
