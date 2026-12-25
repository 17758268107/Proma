import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  PROMA_SELF_OPERATE_NOT_ENABLED_ERROR,
  type PromaSelfOperateAction,
  type PromaSelfOperateRequest,
  type PromaSelfOperateSettingsSnapshot,
} from '@proma/shared'
import {
  handlePromaSelfOperateRequest,
  readPromaSelfOperateAppState,
  readPromaSelfOperateSettings,
} from './proma-self-operate-handlers'
import { appModeAtom } from '@/atoms/app-mode'
import { activeViewAtom } from '@/atoms/active-view'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import {
  codeFontSizeAtom,
  markdownFontSizeAtom,
} from '@/atoms/markdown-font-size'
import { promaSelfOperateEnabledAtom } from '@/atoms/ui-preferences'

/** 渲染层所需的 window 最小替身：仅覆盖自操作会触碰的字段。 */
interface FakeElectronAPI {
  updateSettings: (updates: Record<string, unknown>) => Promise<unknown>
}

const updatesSentToMain: Record<string, unknown>[] = []

function installFakeBrowserGlobals(): void {
  const memory = new Map<string, string>()
  const fakeLocalStorage = {
    getItem: (key: string): string | null => memory.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      memory.set(key, value)
    },
    removeItem: (key: string): void => {
      memory.delete(key)
    },
  }
  const fakeElectronAPI: FakeElectronAPI = {
    updateSettings: async (updates) => {
      updatesSentToMain.push(updates)
      return updates
    },
  }
  const fakeWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: fakeLocalStorage,
    electronAPI: fakeElectronAPI,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  }
  const fakeStyle = { setProperty: (_key: string, _value: string) => {} }
  const fakeDocument = { documentElement: { style: fakeStyle } }
  Object.assign(globalThis, {
    window: fakeWindow as unknown as typeof window,
    document: fakeDocument as unknown as typeof document,
    localStorage: fakeLocalStorage,
  })
}

function request(action: PromaSelfOperateRequest['action'], id = 'req-test'): PromaSelfOperateRequest {
  return { id, action }
}

// 记录真实环境中的全局对象，用例结束后必须还原，否则会污染后续测试文件
// （例如依赖 document.head 的第三方样式注入）。
const originalWindow = globalThis.window
const originalDocument = globalThis.document
const originalLocalStorage = globalThis.localStorage

beforeEach(() => {
  updatesSentToMain.length = 0
  installFakeBrowserGlobals()
  const store = getDefaultStore()
  // 默认打开能力开关，让用例聚焦在动作本身；未启用的分支单独覆盖。
  store.set(promaSelfOperateEnabledAtom, true)
})

afterEach(() => {
  const store = getDefaultStore()
  store.set(promaSelfOperateEnabledAtom, false)
  store.set(activeViewAtom, 'conversations')
  store.set(settingsOpenAtom, false)
  store.set(markdownFontSizeAtom, 15)
  store.set(codeFontSizeAtom, 13)
  Object.assign(globalThis, {
    window: originalWindow,
    document: originalDocument,
    localStorage: originalLocalStorage,
  })
})

describe('Proma 自操作渲染层处理器', () => {
  test('observe：get_app_state 返回当前界面状态快照', async () => {
    // Given 用户正在 Agent 模式、技能中心视图
    const store = getDefaultStore()
    store.set(appModeAtom, 'agent')
    store.set(activeViewAtom, 'agent-skills')
    // When Agent 读取界面状态
    const response = await handlePromaSelfOperateRequest(request({ type: 'get_app_state' }))
    // Then 回包携带视图、模式与视口尺寸
    expect(response.id).toBe('req-test')
    expect(response.ok).toBe(true)
    const data = response.data
    if (!data || !('activeView' in data)) {
      throw new Error('get_app_state 应返回界面状态快照')
    }
    expect(data.appMode).toBe('agent')
    expect(data.activeView).toBe('agent-skills')
    expect(data.settingsOpen).toBe(false)
    expect(data.viewport).toEqual({ width: 1440, height: 900 })
  })

  test('observe：get_settings 只返回展示类设置快照', async () => {
    // Given 正文字号被调大到 18px
    const store = getDefaultStore()
    store.set(markdownFontSizeAtom, 18)
    // When Agent 读取设置
    const response = await handlePromaSelfOperateRequest(request({ type: 'get_settings' }))
    // Then 返回正文字号像素值与开关状态，不含任何渠道或凭据字段
    expect(response.ok).toBe(true)
    const snapshot = response.data as PromaSelfOperateSettingsSnapshot
    expect(snapshot.markdownFontSize).toBe(18)
    expect(snapshot.selfOperateEnabled).toBe(true)
    expect(Object.keys(snapshot).sort()).toEqual([
      'codeFontSize',
      'markdownFontSize',
      'selfOperateEnabled',
      'terminalFontSize',
      'themeMode',
      'themeStyle',
    ])
  })

  test('observe：list_available_actions 返回能力清单与当前设置', async () => {
    // When Agent 询问可用动作
    const response = await handlePromaSelfOperateRequest(request({ type: 'list_available_actions' }))
    // Then 清单包含全部五个动作与可写白名单
    expect(response.ok).toBe(true)
    const catalog = response.data
    if (!catalog || !('actions' in catalog)) {
      throw new Error('list_available_actions 应返回能力清单')
    }
    expect(catalog.actions.map((item) => item.type)).toEqual([
      'get_app_state',
      'get_settings',
      'list_available_actions',
      'switch_view',
      'set_setting',
    ])
    expect(catalog.readableSettingKeys.length).toBeGreaterThan(0)
    expect(catalog.currentSettings.selfOperateEnabled).toBe(true)
  })

  test('operate：switch_view 切换到设置面板并定位标签页', async () => {
    // Given 关闭的设置面板
    const store = getDefaultStore()
    store.set(settingsOpenAtom, false)
    // When Agent 切到「关于」标签页
    const response = await handlePromaSelfOperateRequest(request({
      type: 'switch_view',
      view: 'settings',
      settingsTab: 'about',
    }))
    // Then 面板打开、标签页切换，回包附带新状态
    expect(response.ok).toBe(true)
    expect(store.get(settingsOpenAtom)).toBe(true)
    expect(store.get(settingsTabAtom)).toBe('about')
    const data = response.data
    if (!data || !('appState' in data)) {
      throw new Error('switch_view 应返回操作结果')
    }
    expect(data.message).toContain('设置')
    expect(data.appState.settingsOpen).toBe(true)
    expect(data.appState.activeView).toBe('settings')
  })

  test('operate：switch_view 切换主视图并关闭覆盖层', async () => {
    // Given 设置面板处于打开状态
    const store = getDefaultStore()
    store.set(settingsOpenAtom, true)
    store.set(activeViewAtom, 'conversations')
    // When Agent 切到任务与日程全屏视图
    const response = await handlePromaSelfOperateRequest(request({ type: 'switch_view', view: 'planning' }))
    // Then 覆盖层关闭、主视图切换
    expect(response.ok).toBe(true)
    expect(store.get(activeViewAtom)).toBe('planning')
    expect(store.get(settingsOpenAtom)).toBe(false)
  })

  test('operate：set_setting 修改白名单内的字号像素值', async () => {
    // Given 默认正文字号 15px
    const store = getDefaultStore()
    expect(store.get(markdownFontSizeAtom)).toBe(15)
    // When Agent 把正文字号改为 17px
    const response = await handlePromaSelfOperateRequest(request({
      type: 'set_setting',
      key: 'markdownFontSize',
      value: 17,
    }))
    // Then 状态更新且变更经现有设置通道下发（只写数值字段）
    expect(response.ok).toBe(true)
    expect(store.get(markdownFontSizeAtom)).toBe(17)
    expect(updatesSentToMain).toEqual([{ contentFontSizePx: 17 }])
    const data = response.data
    if (!data || !('settings' in data)) {
      throw new Error('set_setting 应返回操作结果')
    }
    expect(data.settings.markdownFontSize).toBe(17)
  })

  test('operate：set_setting 修改代码字号落到 codeFontSizePx', async () => {
    // When Agent 把代码字号改为 12px
    const response = await handlePromaSelfOperateRequest(request({
      type: 'set_setting',
      key: 'codeFontSize',
      value: 12,
    }))
    // Then 代码轴单独落盘，不影响正文轴
    expect(response.ok).toBe(true)
    expect(updatesSentToMain).toEqual([{ codeFontSizePx: 12 }])
    expect(getDefaultStore().get(codeFontSizeAtom)).toBe(12)
  })

  test('operate：set_setting 字号越界会被钳制到该轴上限', async () => {
    // When Agent 请求超出正文轴上限的字号
    const response = await handlePromaSelfOperateRequest(request({
      type: 'set_setting',
      key: 'markdownFontSize',
      value: 26,
    }))
    // Then 仍视为成功，但按正文轴上限 20px 落盘
    expect(response.ok).toBe(true)
    expect(updatesSentToMain).toEqual([{ contentFontSizePx: 20 }])
  })

  test('operate：set_setting 修改主题模式', async () => {
    // When Agent 把主题切换为 dark
    const response = await handlePromaSelfOperateRequest(request({
      type: 'set_setting',
      key: 'themeMode',
      value: 'dark',
    }))
    // Then 主题写入并经设置通道持久化
    expect(response.ok).toBe(true)
    expect(updatesSentToMain).toEqual([{ themeMode: 'dark' }])
    const data = response.data
    if (!data || !('settings' in data)) {
      throw new Error('set_setting 应返回操作结果')
    }
    expect(data.settings.themeMode).toBe('dark')
  })

  test('非法设置键在渲染层被二次拒绝', async () => {
    // Given 一个绕过主进程校验的越权写入（类型上刻意偏离白名单）
    const forbidden: PromaSelfOperateRequest = {
      id: 'req-forbidden',
      action: {
        type: 'set_setting',
        key: 'agentChannelId',
        value: 'some-channel',
      } as unknown as PromaSelfOperateAction,
    }
    // When 渲染层再次校验
    const response = await handlePromaSelfOperateRequest(forbidden)
    // Then 返回白名单错误且不产生任何设置下发
    expect(response.ok).toBe(false)
    expect(response.error).toContain('不在可写白名单内')
    expect(updatesSentToMain).toEqual([])
  })

  test('未知动作与畸形动作在渲染层被拒', async () => {
    // Given 两种非法动作
    const unknown = await handlePromaSelfOperateRequest(request({ type: 'delete_session' } as never))
    const malformed = await handlePromaSelfOperateRequest(request('get_app_state' as never))
    // When 渲染层校验
    // Then 都返回可读错误
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toContain('不支持的动作')
    expect(malformed.ok).toBe(false)
    expect(malformed.error).toContain('缺少 action.type')
  })

  test('能力未启用时渲染层拒绝执行', async () => {
    // Given 开关已关闭
    const store = getDefaultStore()
    store.set(promaSelfOperateEnabledAtom, false)
    // When Agent 仍尝试读取界面状态
    const response = await handlePromaSelfOperateRequest(request({ type: 'get_app_state' }))
    // Then 返回统一的未启用文案
    expect(response.ok).toBe(false)
    expect(response.error).toBe(PROMA_SELF_OPERATE_NOT_ENABLED_ERROR)
  })

  test('界面状态与设置快照可被直接读取（供 observe 复用）', () => {
    // Given 默认 store
    const store = getDefaultStore()
    // When 读取两份快照
    const appState = readPromaSelfOperateAppState(store)
    const settings = readPromaSelfOperateSettings(store)
    // Then 字段齐备且不含敏感项
    expect(appState.activeView).toBe('conversations')
    expect(typeof appState.hasActiveAgentSession).toBe('boolean')
    expect(appState.leftSidebarCollapsed).toBe(false)
    expect(settings.selfOperateEnabled).toBe(true)
  })
})
