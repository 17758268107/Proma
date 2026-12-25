/**
 * 三轴字号状态原子（正文 / 代码 / 终端）
 *
 * 每个轴各自维护一个连续像素值，分别写入 :root 上的 CSS 变量：
 * - 正文轴 → --md-preview-font-size（AI 回复 react-markdown、TipTap 编辑器）
 * - 代码轴 → --code-font-size（代码块与内联代码）
 * - 终端轴 → --terminal-font-size（Agent 终端 xterm.js，同时驱动 term.options.fontSize）
 *
 * 持久化到 ~/.proma/settings.json 的 contentFontSizePx / codeFontSizePx / terminalFontSizePx。
 * 旧的三档字段（markdownFontSize / codeFontSize / terminalFontSize）只作为历史配置的只读来源，写盘不再下发。
 */

import { atom, getDefaultStore } from 'jotai'
import { FONT_SIZE_PX_RANGES, LEGACY_FONT_SIZE_PX_BY_AXIS, clampFontSizePx } from '../../types'
import type { AppSettings, FontSizePxRange } from '../../types'

// ===== 轴定义 =====

/** 字号轴：正文、代码、终端 */
export const FONT_SIZE_AXES = ['content', 'code', 'terminal'] as const
export type FontAxis = (typeof FONT_SIZE_AXES)[number]

/** 各轴写入的 CSS 变量名 */
const FONT_SIZE_CSS_VAR_BY_AXIS: Record<FontAxis, string> = {
  content: '--md-preview-font-size',
  code: '--code-font-size',
  terminal: '--terminal-font-size',
}

/** 各轴落盘的数值字段名 */
const FONT_SIZE_PX_FIELD_BY_AXIS = {
  content: 'contentFontSizePx',
  code: 'codeFontSizePx',
  terminal: 'terminalFontSizePx',
} as const satisfies Record<FontAxis, keyof FontSizeSettingsSource>

/** 各轴只读兼容的旧三档字段名 */
const LEGACY_FONT_SIZE_FIELD_BY_AXIS = {
  content: 'markdownFontSize',
  code: 'codeFontSize',
  terminal: 'terminalFontSize',
} as const satisfies Record<FontAxis, keyof FontSizeSettingsSource>

/** 本模块读取设置时关心的字段：数值字段优先，旧档位字段兜底 */
type FontSizeSettingsSource = Pick<
  AppSettings,
  | 'contentFontSizePx'
  | 'codeFontSizePx'
  | 'terminalFontSizePx'
  | 'markdownFontSize'
  | 'codeFontSize'
  | 'terminalFontSize'
>

// ===== Atoms =====

/** 正文轴字号（px，沿用原 markdownFontSizeAtom 语义） */
export const markdownFontSizeAtom = atom<number>(FONT_SIZE_PX_RANGES.content.default)

/** 代码轴字号（px） */
export const codeFontSizeAtom = atom<number>(FONT_SIZE_PX_RANGES.code.default)

/** 终端轴字号（px） */
export const terminalFontSizeAtom = atom<number>(FONT_SIZE_PX_RANGES.terminal.default)

const FONT_SIZE_ATOM_BY_AXIS: Record<FontAxis, typeof markdownFontSizeAtom> = {
  content: markdownFontSizeAtom,
  code: codeFontSizeAtom,
  terminal: terminalFontSizeAtom,
}

// ===== 纯函数（便于单测） =====

/** 该轴的字号范围与默认值，供步进器判断按钮是否置灰 */
export function getFontSizeRange(axis: FontAxis): FontSizePxRange {
  return FONT_SIZE_PX_RANGES[axis]
}

/**
 * 读取某轴的字号（px）
 *
 * 优先级：数值字段 → 旧三档字段映射成当年的 px → 该轴默认值；数值统一按该轴范围钳制。
 */
export function normalizeFontSizePx(axis: FontAxis, settings: FontSizeSettingsSource): number {
  const range = FONT_SIZE_PX_RANGES[axis]
  const persisted = clampFontSizePx(settings[FONT_SIZE_PX_FIELD_BY_AXIS[axis]], range)
  if (persisted !== undefined) return persisted
  const legacyLevel = settings[LEGACY_FONT_SIZE_FIELD_BY_AXIS[axis]]
  if (legacyLevel) return clampFontSizePx(LEGACY_FONT_SIZE_PX_BY_AXIS[axis][legacyLevel], range) ?? range.default
  return range.default
}

/** 单轴设置补丁，供持久化调用（写盘只写数值字段） */
function buildFontSizeSettingsPatch(axis: FontAxis, px: number): Partial<AppSettings> {
  return { [FONT_SIZE_PX_FIELD_BY_AXIS[axis]]: px }
}

// ===== DOM 读写 =====

/** 把某轴字号（px）写入对应的 CSS 变量 */
export function applyFontSizeToDOM(axis: FontAxis, px: number): void {
  document.documentElement.style.setProperty(FONT_SIZE_CSS_VAR_BY_AXIS[axis], `${px}px`)
}

/** 读取某轴当前字号（px） */
export function getFontSizeValue(axis: FontAxis): number {
  return getDefaultStore().get(FONT_SIZE_ATOM_BY_AXIS[axis])
}

/** 设置某轴字号（px）：按该轴范围钳制、写入 atom 与 CSS 变量并持久化 */
export async function setFontSizeValue(axis: FontAxis, px: number): Promise<void> {
  const clamped = clampFontSizePx(px, FONT_SIZE_PX_RANGES[axis]) ?? FONT_SIZE_PX_RANGES[axis].default
  getDefaultStore().set(FONT_SIZE_ATOM_BY_AXIS[axis], clamped)
  applyFontSizeToDOM(axis, clamped)
  try {
    await window.electronAPI.updateSettings(buildFontSizeSettingsPatch(axis, clamped))
  } catch (error) {
    console.error(`[字号] ${axis} 轴持久化失败:`, error)
  }
}

/**
 * 步进某轴字号
 *
 * delta 为 +1 / -1（步长 1px），已在端点时保持不动，返回步进后的 px。
 */
export function bumpFontSize(axis: FontAxis, delta: number): number {
  const range = FONT_SIZE_PX_RANGES[axis]
  const step = delta > 0 ? 1 : delta < 0 ? -1 : 0
  const next = Math.min(range.max, Math.max(range.min, getFontSizeValue(axis) + step))
  void setFontSizeValue(axis, next)
  return next
}

/**
 * 初始化三轴字号
 *
 * 从主进程加载持久化设置并写入 atom + DOM。保持原有单 setter 签名，
 * 代码轴与终端轴由本函数直接写入默认 store，调用方（main.tsx）无需改动。
 */
export async function initializeMarkdownFontSize(
  setSize: (px: number) => void,
): Promise<void> {
  const store = getDefaultStore()
  try {
    const settings = await window.electronAPI.getSettings()
    const content = normalizeFontSizePx('content', settings)
    const code = normalizeFontSizePx('code', settings)
    const terminal = normalizeFontSizePx('terminal', settings)

    setSize(content)
    applyFontSizeToDOM('content', content)
    store.set(codeFontSizeAtom, code)
    applyFontSizeToDOM('code', code)
    store.set(terminalFontSizeAtom, terminal)
    applyFontSizeToDOM('terminal', terminal)
  } catch (error) {
    console.error('[字号] 初始化失败:', error)
    for (const axis of FONT_SIZE_AXES) {
      const fallback = FONT_SIZE_PX_RANGES[axis].default
      store.set(FONT_SIZE_ATOM_BY_AXIS[axis], fallback)
      applyFontSizeToDOM(axis, fallback)
    }
  }
}
