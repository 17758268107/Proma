/**
 * 字号轴解析（v0.22.0 字号分轴调节）
 *
 * Cmd/Ctrl+= 需要按「当前焦点区域」决定调整哪一轴：
 * 1. 优先读取容器上的 `data-font-axis="content|code|terminal"` 标记；
 * 2. 其次按既有 DOM 结构回退（xterm、CodeBlock 包装层）；
 * 3. 无法判定时落到正文轴，保证快捷键始终有可预期的效果。
 *
 * 这里的函数都是纯逻辑，便于用桩对象做单元测试。
 */

import type { FontAxis } from '../atoms/markdown-font-size'

/** 只依赖 closest 的最小元素接口，便于用桩对象单测 */
export interface FontAxisElement {
  closest(selector: string): unknown
}

/**
 * 按优先级排列的匹配规则。
 *
 * 终端与代码必须先于正文判断：正文容器可能整体包裹住内嵌的代码块，
 * 若先命中正文标记就会永远调不到代码轴。
 */
const FONT_AXIS_MATCHERS: ReadonlyArray<{ selector: string; axis: FontAxis }> = [
  { selector: '[data-font-axis="terminal"]', axis: 'terminal' },
  { selector: '.xterm', axis: 'terminal' },
  { selector: '[data-font-axis="code"]', axis: 'code' },
  { selector: '.code-block-wrapper', axis: 'code' },
  { selector: '[data-font-axis="content"]', axis: 'content' },
]

/** 无法判定焦点区域时的默认字号轴 */
export const DEFAULT_FONT_AXIS: FontAxis = 'content'

/** 从焦点元素向上解析当前应调整的字号轴 */
export function resolveFontAxis(element: FontAxisElement | null | undefined): FontAxis {
  if (!element) return DEFAULT_FONT_AXIS
  for (const matcher of FONT_AXIS_MATCHERS) {
    if (element.closest(matcher.selector)) return matcher.axis
  }
  return DEFAULT_FONT_AXIS
}

/** 键盘事件中与字号步进相关的最小字段集合 */
export interface FontSizeKeyInput {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing: boolean
}

export type FontSizeShortcutAction = 'increase' | 'decrease' | null

/** 放大字号的按键（主键盘 = / +，含小键盘加号上报的 +） */
const INCREASE_KEYS: ReadonlySet<string> = new Set(['=', '+'])
/** 缩小字号的按键（主键盘 -，含小键盘减号上报的 -） */
const DECREASE_KEYS: ReadonlySet<string> = new Set(['-'])

/**
 * 解析「纯 Cmd/Ctrl + 加减号」应执行的字号动作。
 *
 * 只接受不带 Shift / Alt 的组合：Cmd/Ctrl+Shift+= 属于整窗缩放，
 * 由主进程原生菜单角色处理，不能在这里抢跑。
 */
export function resolveFontSizeShortcutAction(
  input: FontSizeKeyInput,
  platformIsMac: boolean,
): FontSizeShortcutAction {
  if (input.isComposing) return null

  const primaryDown = platformIsMac ? input.metaKey : input.ctrlKey
  const secondaryDown = platformIsMac ? input.ctrlKey : input.metaKey
  if (!primaryDown || secondaryDown || input.shiftKey || input.altKey) return null

  const key = input.key.toLowerCase()
  if (INCREASE_KEYS.has(key)) return 'increase'
  if (DECREASE_KEYS.has(key)) return 'decrease'
  return null
}
