/**
 * 终端预览浮窗的纯逻辑：位置钳制与显隐判定。
 *
 * 浮窗固定约 320×200，默认停靠在视口右下角（bottom-4 right-4，即 16px 边距）；
 * 拖动后记录左上角坐标，本模块保证它始终留在视口的安全区内。
 * 显隐判定集中在这里，组件只负责把 atom 与当前会话状态喂进来。
 */

import type { AgentSidePanelTab } from '@/atoms/agent-atoms'
import {
  type AgentTerminalPreview,
  type AgentTerminalTab,
  getTerminalSidePanelTab,
} from '@/atoms/agent-atoms'

/** 浮窗内容区尺寸（约 320×200）。 */
export const TERMINAL_PREVIEW_FLOAT_SIZE = { width: 320, height: 200 } as const

/** 浮窗与视口边缘的最小间距，对应 bottom-4 / right-4。 */
export const TERMINAL_PREVIEW_FLOAT_MARGIN = 16

/** 判定为「按下而非拖动」的最大位移（像素）。 */
export const TERMINAL_PREVIEW_DRAG_THRESHOLD = 4

export interface TerminalPreviewBounds {
  width: number
  height: number
}

/** 视口不可用（尺寸缺失或过小）时返回 null，调用方回落到默认停靠位置。 */
export function clampPreviewPosition(
  x: number,
  y: number,
  bounds: TerminalPreviewBounds,
): { x: number; y: number } | null {
  const { width, height } = TERMINAL_PREVIEW_FLOAT_SIZE
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return null
  if (bounds.width <= 0 || bounds.height <= 0) return null

  const maxX = Math.max(TERMINAL_PREVIEW_FLOAT_MARGIN, bounds.width - width - TERMINAL_PREVIEW_FLOAT_MARGIN)
  const maxY = Math.max(TERMINAL_PREVIEW_FLOAT_MARGIN, bounds.height - height - TERMINAL_PREVIEW_FLOAT_MARGIN)
  return {
    x: Math.min(Math.max(Number.isFinite(x) ? x : TERMINAL_PREVIEW_FLOAT_MARGIN, TERMINAL_PREVIEW_FLOAT_MARGIN), maxX),
    y: Math.min(Math.max(Number.isFinite(y) ? y : TERMINAL_PREVIEW_FLOAT_MARGIN, TERMINAL_PREVIEW_FLOAT_MARGIN), maxY),
  }
}

/** 从 Agent 终端打开事件构造浮窗记录；初始使用默认停靠位置。 */
export function createTerminalPreviewFromInput(input: {
  sessionId: string
  terminalId: string
  title: string
}): AgentTerminalPreview {
  return { sessionId: input.sessionId, terminalId: input.terminalId, title: input.title, position: null, hidden: false }
}

/** 该终端标签是否已显示在当前会话的工作区里（标签栏注册即为显示）。 */
export function isPreviewTerminalDisplayed(
  preview: AgentTerminalPreview,
  terminalTabs: AgentTerminalTab[],
): boolean {
  return terminalTabs.some((terminal) => terminal.terminalId === preview.terminalId)
}

export interface TerminalPreviewVisibilityInput {
  /** 当前 Agent 会话 ID；浮窗只属于当前会话。 */
  currentSessionId: string | null | undefined
  /** 当前会话工作区已显示的终端标签。 */
  terminalTabs: AgentTerminalTab[]
  /**
   * 当前会话右侧工作区的活动标签；等于浮窗终端时说明完整终端已被打开。
   * 类型放宽到扁平化前的旧内存值（'browser' / 'preview'），它们永远不等于终端标签。
   */
  activeTab: AgentSidePanelTab | 'browser' | 'preview' | undefined
}

/**
 * 浮窗是否应渲染：记录存在、未被用户本轮关闭、属于当前会话，
 * 且对应终端标签尚未显示在工作区里（已显示时不重复展示）。
 */
export function shouldRenderTerminalPreview(
  preview: AgentTerminalPreview | null,
  input: TerminalPreviewVisibilityInput,
): boolean {
  if (!preview || preview.hidden) return false
  if (preview.sessionId !== input.currentSessionId) return false
  if (isPreviewTerminalDisplayed(preview, input.terminalTabs)) return false
  return input.activeTab !== getTerminalSidePanelTab(preview.terminalId)
}

/** 拖动结束后的新记录；位置不可钳制时保留原记录。 */
export function withPreviewPosition(
  preview: AgentTerminalPreview,
  x: number,
  y: number,
  bounds: TerminalPreviewBounds,
): AgentTerminalPreview {
  const position = clampPreviewPosition(x, y, bounds)
  if (!position) return preview
  return { ...preview, position }
}
