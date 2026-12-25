import { Tray, Menu, app, nativeImage, BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { listAgentSessions } from './lib/agent-session-manager'
import { listAgentWorkspaces } from './lib/agent-workspace-manager'
import { agentEventBus, isAgentSessionActive } from './lib/agent-service'
import { permissionService } from './lib/agent-permission-service'
import { askUserService } from './lib/agent-ask-user-service'
import { exitPlanService } from './lib/agent-exit-plan-service'
import { createTrayMenuModel, type TrayRecentSessionItem } from './lib/tray-menu-model'
import { getSettings } from './lib/settings-service'
import { isComputerUseInUse, stopComputerUse } from './lib/computer-use/service'

let tray: Tray | null = null

export interface TrayActions {
  showMainWindow: () => void
  openAgentSession: (sessionId: string, title: string) => void
  createAgentSession: () => void
}

/**
 * 获取托盘图标路径
 * 所有平台统一使用 Template 图标（PNG）
 */
function getTrayIconPath(): string {
  // dev: __dirname/resources（build:resources 拷贝产物）
  // prod: process.resourcesPath（electron-builder extraResources 产物）
  const resourcesDir = app.isPackaged
    ? join(process.resourcesPath, 'proma-logos')
    : join(__dirname, 'resources/proma-logos')
  return join(resourcesDir, 'iconTemplate.png')
}

/** 显示主窗口 */
function showMainWindow(): void {
  const windows = BrowserWindow.getAllWindows()
  if (windows.length === 0) return
  const mainWindow = windows[0]!
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
}

function getDefaultTrayActions(): TrayActions {
  return {
    showMainWindow,
    openAgentSession: () => showMainWindow(),
    createAgentSession: () => showMainWindow(),
  }
}

function createRecentSessionMenuItem(
  item: TrayRecentSessionItem,
  actions: TrayActions,
): Electron.MenuItemConstructorOptions {
  return {
    label: item.title,
    sublabel: item.subtitle,
    click: () => actions.openAgentSession(item.id, item.title),
  }
}

function buildTrayMenu(actions: TrayActions): Menu {
  const sessions = listAgentSessions()
  const runningSessionIds = new Set(
    sessions
      .filter((session) => isAgentSessionActive(session.id))
      .map((session) => session.id)
  )
  const model = createTrayMenuModel(sessions, listAgentWorkspaces(), runningSessionIds)
  const runningItems = model.runningSessions.map((item) => createRecentSessionMenuItem(item, actions))
  const recentItems = model.recentSessions.map((item) => createRecentSessionMenuItem(item, actions))
  const moreItems = model.moreSessions.map((item) => createRecentSessionMenuItem(item, actions))

  // Computer Use 急停项：仅在功能已启用且正在使用时出现，不影响其他菜单项
  const computerUseStopVisible = getSettings().computerUse?.enabled === true && isComputerUseInUse()

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(runningItems.length > 0
      ? [
          { label: '运行中', enabled: false },
          ...runningItems,
          { type: 'separator' as const },
        ]
      : []),
    { label: '最近', enabled: false },
    ...(recentItems.length > 0
      ? recentItems
      : [{ label: '暂无最近会话', enabled: false }]),
    ...(moreItems.length > 0
      ? [{
          label: '更多',
          submenu: moreItems,
        }]
      : []),
    { type: 'separator' },
    {
      // Chat 模式已退役：托盘只保留 Agent 新建入口
      label: '新建 Agent 会话',
      click: () => actions.createAgentSession(),
    },
    { type: 'separator' },
    {
      label: '打开 Proma',
      click: () => actions.showMainWindow(),
    },
    ...(computerUseStopVisible
      ? [
          { type: 'separator' as const },
          {
            label: '停止 Computer Use',
            click: () => {
              stopComputerUse('tray')
            },
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: '退出 Proma',
      click: () => {
        app.quit()
      },
    },
  ]

  return Menu.buildFromTemplate(template)
}

/** 托盘 Agent 状态提示的最小刷新间隔（毫秒）：状态来自 agentEventBus，这里只把刷新频率限制在 1 次/秒 */
const TRAY_AGENT_STATUS_THROTTLE_MS = 1000
/** 系统托盘 tooltip 有长度上限，超长会被系统截断，这里主动留出余量 */
const TRAY_TOOLTIP_MAX_LENGTH = 120

let agentStatusUnsubscribe: (() => void) | null = null
let agentStatusTimer: ReturnType<typeof setTimeout> | null = null
/** 已应用到托盘的状态文案；null 表示当前显示的是默认文案 */
let appliedAgentStatusTooltip: string | null = null

/** 未开启「Agent 状态通知」时使用的默认 tooltip（Windows 历史上留空，避免系统气泡提示） */
function defaultTrayTooltip(): string {
  return process.platform === 'win32' ? '' : 'Proma'
}

/** 等待用户接手的会话 ID：权限审批、AskUser、退出计划确认三类阻塞请求 */
function collectWaitingSessionIds(): Set<string> {
  return new Set<string>([
    ...permissionService.getPendingRequests().map((item) => item.sessionId),
    ...askUserService.getPendingRequests().map((item) => item.sessionId),
    ...exitPlanService.getPendingRequests().map((item) => item.sessionId),
  ])
}

/** 组装「Proma · N 个会话运行中 · M 个等待你的操作：会话标题」形式的 tooltip 文案 */
function buildTrayAgentStatusTooltip(): string {
  const sessions = listAgentSessions()
  const waitingIds = collectWaitingSessionIds()
  const runningCount = sessions.filter((session) => isAgentSessionActive(session.id)).length
  const waitingSessions = sessions.filter((session) => waitingIds.has(session.id))
  const waitingCount = waitingSessions.length

  let text = 'Proma'
  if (runningCount === 0 && waitingCount === 0) {
    text += ' · Agent 空闲'
  } else {
    if (runningCount > 0) text += ` · ${runningCount} 个会话运行中`
    if (waitingCount > 0) text += ` · ${waitingCount} 个等待你的操作`
  }
  if (waitingCount > 0) {
    const titles = waitingSessions
      .slice(0, 3)
      .map((session) => session.title)
      .join('、')
    text += `：${titles}${waitingCount > 3 ? ' 等' : ''}`
  }
  return text.length > TRAY_TOOLTIP_MAX_LENGTH
    ? `${text.slice(0, TRAY_TOOLTIP_MAX_LENGTH - 1)}…`
    : text
}

/**
 * 按「Agent 状态通知」设置刷新托盘 tooltip。
 * 仅 Windows 生效；开启时反映 Agent 总体运行状态并附上等待接手的会话标题，关闭时恢复默认文案。
 */
export function refreshTrayAgentStatus(): void {
  if (!tray) return
  if (process.platform !== 'win32' || getSettings().trayAgentStatusEnabled !== true) {
    if (appliedAgentStatusTooltip !== null) {
      tray.setToolTip(defaultTrayTooltip())
      appliedAgentStatusTooltip = null
    }
    return
  }
  const next = buildTrayAgentStatusTooltip()
  if (next === appliedAgentStatusTooltip) return
  tray.setToolTip(next)
  appliedAgentStatusTooltip = next
}

/** 状态事件到达时限流刷新，避免逐 token 事件反复调用原生 API */
function scheduleTrayAgentStatusRefresh(): void {
  if (agentStatusTimer) return
  agentStatusTimer = setTimeout(() => {
    agentStatusTimer = null
    refreshTrayAgentStatus()
  }, TRAY_AGENT_STATUS_THROTTLE_MS)
}

function updateTrayMenu(actions: TrayActions): Menu | null {
  if (!tray) return null
  const contextMenu = buildTrayMenu(actions)
  tray.setContextMenu(contextMenu)
  return contextMenu
}

/**
 * 创建系统托盘图标和菜单
 */
export function createTray(actionsInput?: Partial<TrayActions>): Tray | null {
  const iconPath = getTrayIconPath()
  const actions = { ...getDefaultTrayActions(), ...actionsInput }
  const hasIcon = existsSync(iconPath)

  if (!hasIcon && process.platform !== 'win32') {
    console.warn('Tray icon not found at:', iconPath)
    return null
  }

  try {
    const image = hasIcon ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty()

    if (process.platform === 'darwin') {
      image.setTemplateImage(true)
    }

    tray = new Tray(image)

    tray.setToolTip(defaultTrayTooltip())

    // 「Agent 状态通知」开关：状态来自 agentEventBus 真实事件，关闭时保持上面的默认 tooltip
    agentStatusUnsubscribe = agentEventBus.on(() => scheduleTrayAgentStatusRefresh())
    refreshTrayAgentStatus()

    updateTrayMenu(actions)

    tray.on('click', () => {
      if (process.platform === 'win32') {
        actions.showMainWindow()
        return
      }
      const contextMenu = updateTrayMenu(actions)
      if (contextMenu) {
        tray?.popUpContextMenu(contextMenu)
      }
    })

    tray.on('right-click', () => {
      updateTrayMenu(actions)
    })

    console.log('System tray created')
    return tray
  } catch (error) {
    console.error('Failed to create system tray:', error)
    return null
  }
}

/**
 * 销毁系统托盘
 */
export function destroyTray(): void {
  if (agentStatusTimer) {
    clearTimeout(agentStatusTimer)
    agentStatusTimer = null
  }
  agentStatusUnsubscribe?.()
  agentStatusUnsubscribe = null
  appliedAgentStatusTooltip = null
  if (tray) {
    tray.destroy()
    tray = null
  }
}

/**
 * 获取当前托盘实例
 */
export function getTray(): Tray | null {
  return tray
}
