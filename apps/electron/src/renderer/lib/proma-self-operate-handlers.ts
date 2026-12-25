/**
 * Proma 自操作 — 渲染进程处理器
 *
 * 把主进程下发的 action 映射为真实 UI 操作：
 * - observe 类：读取 Jotai 状态与设置快照；
 * - operate 类：走既有的 atom 写入与设置持久化路径（切换视图、改展示类设置）。
 *
 * 这里不直接操作 DOM，也不绕过组件自行改状态：所有写入都复用界面上已有的交互入口
 * （useTheme 的主题 effect、setFontSizeValue、openWorkspaceComponentAtom 等）。
 * 白名单在本层再校验一次，形成纵深防御。
 */

import { getDefaultStore } from 'jotai'
import {
  PROMA_SELF_OPERATE_NOT_ENABLED_ERROR,
  buildPromaSelfOperateActionCatalog,
  validatePromaSelfOperateAction,
} from '@proma/shared'
import type {
  PromaSelfOperateAction,
  PromaSelfOperateAppState,
  PromaSelfOperateMutationResult,
  PromaSelfOperatePanel,
  PromaSelfOperateRequest,
  PromaSelfOperateResponse,
  PromaSelfOperateResponseData,
  PromaSelfOperateSetSettingAction,
  PromaSelfOperateSettingsSnapshot,
  PromaSelfOperateSwitchViewAction,
} from '@proma/shared'
import { appModeAtom } from '@/atoms/app-mode'
import { activeViewAtom, agentSkillsTabAtom } from '@/atoms/active-view'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { sidebarCollapsedAtom } from '@/atoms/tab-atoms'
import { planningTabAtom } from '@/atoms/planning-atoms'
import {
  agentDiffPanelTabAtom,
  currentAgentSessionIdAtom,
  currentSessionSidePanelOpenAtom,
  openWorkspaceComponentAtom,
  type WorkspaceComponentTab,
} from '@/atoms/agent-atoms'
import { themeModeAtom, themeStyleAtom, updateThemeMode, updateThemeStyle } from '@/atoms/theme'
import {
  codeFontSizeAtom,
  markdownFontSizeAtom,
  setFontSizeValue,
  terminalFontSizeAtom,
} from '@/atoms/markdown-font-size'
import { promaSelfOperateEnabledAtom } from '@/atoms/ui-preferences'

type SelfOperateStore = ReturnType<typeof getDefaultStore>

/** 技能中心的子页（与 AgentSkillsCapabilityTab 对齐） */
const CAPABILITY_TABS: readonly PromaSelfOperatePanel[] = ['skills', 'mcp', 'memory']
/** 右侧工作区的基础 Tab（不依赖项目级能力开关） */
const SIDE_PANEL_BASE_TABS: readonly PromaSelfOperatePanel[] = ['files', 'changes']
/** 规划视图的三个子页 */
const PLANNING_TABS: readonly PromaSelfOperatePanel[] = ['todos', 'calendar', 'automations']

/** 读取当前界面状态快照（视图模式 / 活动面板 / 侧栏状态 / 视口尺寸）。 */
export function readPromaSelfOperateAppState(store: SelfOperateStore): PromaSelfOperateAppState {
  const sessionId = store.get(currentAgentSessionIdAtom)
  const settingsOpen = store.get(settingsOpenAtom)
  const rightPanelOpen = store.get(currentSessionSidePanelOpenAtom)
  const activePanel = sessionId
    ? store.get(agentDiffPanelTabAtom).get(sessionId) ?? null
    : null

  return {
    appMode: store.get(appModeAtom),
    // 设置面板以覆盖层形式呈现：打开时它就是用户当前实际看到的视图。
    activeView: settingsOpen ? 'settings' : store.get(activeViewAtom),
    settingsOpen,
    settingsTab: settingsOpen ? store.get(settingsTabAtom) : null,
    agentSkillsTab: store.get(agentSkillsTabAtom),
    leftSidebarCollapsed: store.get(sidebarCollapsedAtom),
    rightPanelOpen,
    activePanel,
    hasActiveAgentSession: sessionId !== null,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
    },
  }
}

/** 读取白名单内的展示类设置快照。 */
export function readPromaSelfOperateSettings(store: SelfOperateStore): PromaSelfOperateSettingsSnapshot {
  return {
    themeMode: store.get(themeModeAtom),
    themeStyle: store.get(themeStyleAtom),
    markdownFontSize: store.get(markdownFontSizeAtom),
    codeFontSize: store.get(codeFontSizeAtom),
    terminalFontSize: store.get(terminalFontSizeAtom),
    selfOperateEnabled: store.get(promaSelfOperateEnabledAtom),
  }
}

/**
 * 执行 switch_view：切换到指定主视图，并可在右侧工作区打开指定组件 Tab。
 *
 * 与左侧栏点击行为保持一致：项目级能力优先落在右侧工作区，
 * 只有全屏视图（技能中心 / Vault / 规划）才改写主内容区或子页状态。
 */
function applySwitchView(store: SelfOperateStore, action: PromaSelfOperateSwitchViewAction): string {
  if (action.view === 'settings') {
    const tab = action.settingsTab ?? store.get(settingsTabAtom)
    store.set(settingsTabAtom, tab)
    store.set(settingsOpenAtom, true)
    return `已打开设置面板（标签页 ${tab}）。`
  }

  // 非设置视图：先收起设置覆盖层，再切换主内容区，保证用户能立刻看到结果。
  store.set(settingsOpenAtom, false)
  store.set(activeViewAtom, action.view)

  const summary = [`已切换到${describeViewLabel(action.view)}`]
  if (action.panel) {
    summary.push(applyPanelSelection(store, action.panel, action.view))
  }
  return `${summary.join('；')}。`
}

/** 在右侧工作区或全屏视图子页中选中目标 Tab。 */
function applyPanelSelection(store: SelfOperateStore, panel: PromaSelfOperatePanel, view: PromaSelfOperateAppState['activeView']): string {
  // 技能中心全屏视图：panel 表示它的子页。
  if (view === 'agent-skills' && isCapabilityTab(panel)) {
    store.set(agentSkillsTabAtom, panel)
    return `技能中心子页已切到 ${panel}`
  }

  // 规划全屏视图：panel 表示它的子页。
  if (view === 'planning' && isPlanningTab(panel)) {
    store.set(planningTabAtom, panel)
    return `规划视图子页已切到 ${panel}`
  }

  // Vault 本身就是全屏视图，不再叠加右侧 Tab。
  if (view === 'vault' && panel === 'vault') {
    return 'Vault 已在主内容区展示'
  }

  // 其余项目级能力走既有的「打开并聚焦右侧组件」路径。
  if (isWorkspaceComponentTab(panel)) {
    store.set(openWorkspaceComponentAtom, panel)
    return `右侧工作区已打开 ${panel}`
  }

  // files / changes 直接切换当前会话的右侧 Tab。
  if (isSidePanelBaseTab(panel)) {
    const sessionId = store.get(currentAgentSessionIdAtom)
    if (!sessionId) {
      return '当前没有活动 Agent 会话，右侧工作区未改变'
    }
    store.set(agentDiffPanelTabAtom, (previous) => {
      if (previous.get(sessionId) === panel) return previous
      const next = new Map(previous)
      next.set(sessionId, panel)
      return next
    })
    return `右侧工作区已切到 ${panel}`
  }

  return `未知的右侧工作区 Tab ${panel}，未做改动`
}

/** 执行 set_setting：只允许白名单内的展示类设置，全部复用既有持久化路径。 */
async function applySetSetting(store: SelfOperateStore, action: PromaSelfOperateSetSettingAction): Promise<string> {
  switch (action.key) {
    case 'themeMode': {
      store.set(themeModeAtom, action.value)
      await updateThemeMode(action.value)
      return `主题模式已切换为 ${action.value}`
    }
    case 'themeStyle': {
      store.set(themeStyleAtom, action.value)
      await updateThemeStyle(action.value)
      return `特殊风格已切换为 ${action.value}`
    }
    case 'markdownFontSize': {
      await setFontSizeValue('content', action.value)
      return `正文字号已调整为 ${action.value}px`
    }
    case 'codeFontSize': {
      await setFontSizeValue('code', action.value)
      return `代码字号已调整为 ${action.value}px`
    }
    case 'terminalFontSize': {
      await setFontSizeValue('terminal', action.value)
      return `终端字号已调整为 ${action.value}px`
    }
  }
}

/** 处理一次来自主进程的自操作请求；任何异常都会转成 ok:false 回包。 */
export async function handlePromaSelfOperateRequest(
  request: PromaSelfOperateRequest,
  store: SelfOperateStore = getDefaultStore(),
): Promise<PromaSelfOperateResponse> {
  const validated = validatePromaSelfOperateAction(request.action)
  if (!validated.ok) {
    return { id: request.id, ok: false, error: validated.error }
  }

  // 纵深防御：渲染进程同样拒绝未启用的请求（例如用户刚在设置里关掉开关）。
  if (!store.get(promaSelfOperateEnabledAtom)) {
    return { id: request.id, ok: false, error: PROMA_SELF_OPERATE_NOT_ENABLED_ERROR }
  }

  try {
    const data = await executeSelfOperateAction(store, validated.action)
    return { id: request.id, ok: true, data }
  } catch (error) {
    return {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 把已校验的动作映射为具体读写，并返回结构化结果。 */
async function executeSelfOperateAction(
  store: SelfOperateStore,
  action: PromaSelfOperateAction,
): Promise<PromaSelfOperateResponseData> {
  switch (action.type) {
    case 'get_app_state':
      return readPromaSelfOperateAppState(store)

    case 'get_settings':
      return readPromaSelfOperateSettings(store)

    case 'list_available_actions':
      return buildPromaSelfOperateActionCatalog(readPromaSelfOperateSettings(store))

    case 'switch_view':
      return buildMutationResult(store, 'switch_view', applySwitchView(store, action))

    case 'set_setting':
      return buildMutationResult(store, 'set_setting', await applySetSetting(store, action))
  }
}

function buildMutationResult(
  store: SelfOperateStore,
  action: PromaSelfOperateMutationResult['action'],
  message: string,
): PromaSelfOperateMutationResult {
  return {
    action,
    message,
    appState: readPromaSelfOperateAppState(store),
    settings: readPromaSelfOperateSettings(store),
  }
}

function isCapabilityTab(panel: PromaSelfOperatePanel): panel is 'skills' | 'mcp' | 'memory' {
  return CAPABILITY_TABS.includes(panel)
}

function isPlanningTab(panel: PromaSelfOperatePanel): panel is 'todos' | 'calendar' | 'automations' {
  return PLANNING_TABS.includes(panel)
}

function isSidePanelBaseTab(panel: PromaSelfOperatePanel): panel is 'files' | 'changes' {
  return SIDE_PANEL_BASE_TABS.includes(panel)
}

function isWorkspaceComponentTab(panel: PromaSelfOperatePanel): panel is WorkspaceComponentTab {
  return (
    isCapabilityTab(panel)
    || isPlanningTab(panel)
    || panel === 'vault'
  )
}

function describeViewLabel(view: PromaSelfOperateAppState['activeView']): string {
  switch (view) {
    case 'conversations':
      return '对话视图'
    case 'planning':
      return '规划视图'
    case 'agent-skills':
      return '技能中心'
    case 'vault':
      return 'Obsidian Vault 视图'
    case 'settings':
      return '设置面板'
  }
}
