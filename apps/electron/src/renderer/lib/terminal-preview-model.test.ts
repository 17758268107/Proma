import { describe, expect, test } from 'bun:test'
import {
  TERMINAL_PREVIEW_FLOAT_MARGIN,
  TERMINAL_PREVIEW_FLOAT_SIZE,
  clampPreviewPosition,
  createTerminalPreviewFromInput,
  isPreviewTerminalDisplayed,
  shouldRenderTerminalPreview,
  withPreviewPosition,
  type TerminalPreviewBounds,
} from './terminal-preview-model'
import type { AgentTerminalPreview } from '@/atoms/agent-atoms'
import type { AgentTerminalTab } from '@/atoms/agent-atoms'

const VIEWPORT: TerminalPreviewBounds = { width: 1440, height: 900 }

function buildPreview(overrides: Partial<AgentTerminalPreview> = {}): AgentTerminalPreview {
  return {
    sessionId: 'session-1',
    terminalId: 'terminal-1',
    title: 'Agent · bun test',
    position: null,
    hidden: false,
    ...overrides,
  }
}

function buildTerminalTabs(terminalIds: string[]): AgentTerminalTab[] {
  return terminalIds.map((terminalId) => ({ terminalId, title: `终端 · ${terminalId}` }))
}

describe('终端预览位置钳制', () => {
  test('默认停靠位置落在右下角安全区', () => {
    // Given 视口大于浮窗
    // When 以右下角期望坐标请求钳制
    // Then 返回与 16px 边距一致的坐标
    const position = clampPreviewPosition(
      VIEWPORT.width - TERMINAL_PREVIEW_FLOAT_SIZE.width - TERMINAL_PREVIEW_FLOAT_MARGIN,
      VIEWPORT.height - TERMINAL_PREVIEW_FLOAT_SIZE.height - TERMINAL_PREVIEW_FLOAT_MARGIN,
      VIEWPORT,
    )
    expect(position).toEqual({ x: 1104, y: 684 })
  })

  test('拖出视口四边时被拉回安全区', () => {
    // Given 负坐标与超出视口的坐标
    // When 钳制
    // Then x/y 均不低于边距且不越过右下边界
    expect(clampPreviewPosition(-100, -100, VIEWPORT)).toEqual({ x: 16, y: 16 })
    expect(clampPreviewPosition(5000, 5000, VIEWPORT)).toEqual({ x: 1104, y: 684 })
    expect(clampPreviewPosition(2000, 16, VIEWPORT)).toEqual({ x: 1104, y: 16 })
  })

  test('NaN 与非数值坐标回落到边距', () => {
    // Given 非法坐标
    // When 钳制
    // Then 使用边距而非穿透到 NaN
    expect(clampPreviewPosition(Number.NaN, Number.NaN, VIEWPORT)).toEqual({ x: 16, y: 16 })
    const infinite = clampPreviewPosition(Infinity, -Infinity, VIEWPORT)
    expect(infinite).toEqual({ x: 16, y: 16 })
  })

  test('视口小于浮窗时仍保留边距且不产生越界坐标', () => {
    // Given 手机尺寸视口
    // When 钳制
    // Then 坐标回落为边距，浮窗允许与边缘重叠但不越界
    expect(clampPreviewPosition(0, 0, { width: 320, height: 200 })).toEqual({ x: 16, y: 16 })
    expect(clampPreviewPosition(0, 0, { width: 100, height: 80 })).toEqual({ x: 16, y: 16 })
  })

  test('视口信息缺失时回落为 null，调用方使用默认停靠', () => {
    // Given 尚未测得或非法视口
    // When 钳制
    // Then 返回 null 让 CSS bottom-4 right-4 接管
    expect(clampPreviewPosition(100, 100, { width: 0, height: 0 })).toBeNull()
    expect(clampPreviewPosition(100, 100, { width: Number.NaN, height: 900 })).toBeNull()
  })
})

describe('终端预览显隐判定', () => {
  test('新打开的 Agent 终端显示浮窗', () => {
    // Given Agent 后台打开一个终端，标签尚未进入工作区
    // When 判定显隐
    // Then 浮窗应渲染
    expect(shouldRenderTerminalPreview(buildPreview(), {
      currentSessionId: 'session-1',
      terminalTabs: [],
      activeTab: 'files',
    })).toBe(true)
  })

  test('记录缺失、用户关闭或会话不符时不渲染', () => {
    // Given 三种不应渲染的状态
    // When 判定显隐
    // Then 一律返回 false
    expect(shouldRenderTerminalPreview(null, {
      currentSessionId: 'session-1',
      terminalTabs: [],
      activeTab: 'files',
    })).toBe(false)
    expect(shouldRenderTerminalPreview(buildPreview({ hidden: true }), {
      currentSessionId: 'session-1',
      terminalTabs: [],
      activeTab: 'files',
    })).toBe(false)
    expect(shouldRenderTerminalPreview(buildPreview({ sessionId: 'session-2' }), {
      currentSessionId: 'session-1',
      terminalTabs: [],
      activeTab: 'files',
    })).toBe(false)
  })

  test('对应标签已显示在工作区时浮窗自动消失', () => {
    // Given 终端标签已注册进工作区（或已被切到活动标签）
    // When 判定显隐
    // Then 浮窗不再重复展示
    expect(shouldRenderTerminalPreview(buildPreview(), {
      currentSessionId: 'session-1',
      terminalTabs: buildTerminalTabs(['terminal-1']),
      activeTab: 'files',
    })).toBe(false)
    expect(shouldRenderTerminalPreview(buildPreview(), {
      currentSessionId: 'session-1',
      terminalTabs: [],
      activeTab: 'terminal:terminal-1',
    })).toBe(false)
  })

  test('其它终端标签存在不影响本终端的浮窗', () => {
    // Given 工作区里是另一个终端标签
    // When 判定显隐
    // Then 本终端的浮窗照常显示
    expect(shouldRenderTerminalPreview(buildPreview(), {
      currentSessionId: 'session-1',
      terminalTabs: buildTerminalTabs(['terminal-other']),
      activeTab: 'terminal:terminal-other',
    })).toBe(true)
  })
})

describe('浮窗记录构造', () => {
  test('从打开事件构造时默认停靠且未隐藏', () => {
    // Given Agent 终端打开事件
    // When 构造记录
    // Then position 为 null、hidden 为 false
    const preview = createTerminalPreviewFromInput({
      sessionId: 'session-1',
      terminalId: 'terminal-1',
      title: 'Agent · bun test',
    })
    expect(preview).toEqual({
      sessionId: 'session-1',
      terminalId: 'terminal-1',
      title: 'Agent · bun test',
      position: null,
      hidden: false,
    })
  })

  test('拖动后写入钳制坐标，其余字段保留', () => {
    // Given 已存在的浮窗记录
    // When 拖到视口外
    // Then 位置被钳制，标题与会话不变
    const preview = buildPreview()
    const dragged = withPreviewPosition(preview, 4000, 3000, VIEWPORT)
    expect(dragged.position).toEqual({ x: 1104, y: 684 })
    expect(dragged.title).toBe('Agent · bun test')
    expect(dragged.hidden).toBe(false)
  })

  test('视口缺失时拖动保留原记录', () => {
    // Given 视口尚未测得
    // When 尝试写入位置
    // Then 原样返回，不产生半更新记录
    const preview = buildPreview({ position: { x: 100, y: 100 } })
    expect(withPreviewPosition(preview, 500, 500, { width: 0, height: 0 })).toBe(preview)
  })
})
