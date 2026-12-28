import { app, BrowserWindow, dialog, Menu, nativeTheme, protocol, screen, shell } from 'electron'
import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { existsSync } from 'fs'

// 直接以 `electron .` / `bunx electron .`（start / dev:electron 脚本的启动方式）运行时，
// 本版本 Electron 会把 app.isPackaged 误判为 true（已用探测脚本验证），
// 导致 userData、启动页与全部资源路径错误落到打包分支：启动页文件找不到被销毁，
// window-all-closed 随即触发 app.quit()，主窗口永远不会创建。
// 经由 electron 可执行文件启动必然不是打包产物，据此修正全局判定（所有读取 app.isPackaged 的模块都受影响）。
if (/(?:^|[/\\])electron(?:|\.exe)$/.test(process.execPath)) {
  Object.defineProperty(app, 'isPackaged', { get: () => false, configurable: true })
}

// Dev 与正式版使用独立的 userData 目录，避免共享 Chromium SingletonLock 导致 dev 启动被静默退出
// 必须在任何会读取 userData 路径的模块加载之前执行
if (!app.isPackaged) {
  // 多个 worktree 可显式隔离开发实例，避免其中一个分支抢走另一分支的 Chromium SingletonLock。
  const instance = process.env.PROMA_DEV_INSTANCE?.replace(/[^a-zA-Z0-9_-]/g, '')
  if (instance) app.setName(`Proma-${instance}`)
  app.setPath('userData', join(app.getPath('appData'), instance ? `@proma/electron-dev-${instance}` : '@proma/electron-dev'))
} else if (process.platform === 'win32') {
  // 正式版 Windows：PROMA_CONFIG_DIR 指向数据根目录时，默认把 userData 锁定为 <数据目录>-electron（与启动脚本的 --user-data-dir 一致），
  // 防止裸双击 Proma.exe（未带 --user-data-dir）时把 Electron 运行时数据（Cache / SingletonLock / Local Storage 等）写回 C 盘 %APPDATA%。
  // 命令行显式传入 --user-data-dir 时 Electron 已应用该值，这里不覆盖。
  const configOverride = process.env.PROMA_CONFIG_DIR?.trim()
  if (configOverride && !process.argv.some((arg) => arg.startsWith('--user-data-dir'))) {
    app.setPath('userData', `${resolve(configOverride)}-electron`)
  }
}

// 单实例锁：防止重复启动同一个版本（dev/prod 因 userData 已隔离，互不影响）
//
// 失败的常见原因：用户升级新版本时旧版进程仍在后台运行（macOS 关闭窗口 = hide
// 不退出）。原先此处直接 process.exit(0)，没有任何用户可见反馈——如果旧进程
// 卡在启动期，second-instance 也唤不起窗口，用户表现就是"双击应用没反应"。
// 改为：留下 stderr 排查线索后正常退出，让 Electron 触发已存在实例的
// second-instance 事件，由主实例负责显示窗口。
if (!app.requestSingleInstanceLock()) {
  console.warn(
    '[启动] 已有 Proma 进程持有单实例锁，本次启动将退出。\n' +
      '  如果窗口未出现，可能旧进程已卡死。请运行 `killall Proma` 后重试。',
  )
  app.quit()
} else {
  // 主流程：正常启动（单实例锁已获取）
  registerProtocolsAndHandlers()
}

function registerProtocolsAndHandlers(): void {
  // 崩溃诊断必须尽早启用：在 app ready 之前注册兜底监听与本地 crashReporter。
  initCrashDiagnostics()

  // 注册自定义协议方案为"特权"（必须在 app ready 之前）
  // 用于内联预览本地文件（renderer 用 iframe 加载 proma-file:// 资源）
  protocol.registerSchemesAsPrivileged([
    { scheme: 'proma-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  ])

  // Windows: 禁用 LCD 次像素抗锯齿（ClearType），改用灰度 AA。
  // ClearType 是为浅色背景+深色文字设计的，在深色代码块背景下会产生彩色边缘，导致文字模糊。
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('disable-lcd-text')
  }

  // Windows 等平台通过 second-instance 唤起已有主窗口。
  app.on('second-instance', () => {
    showAndFocusMainWindow()
  })
}



import { getSettings, updateSettings } from './lib/settings-service'
import { initCrashDiagnostics } from './lib/crash-diagnostics'
import { handlePromaFileRequest } from './lib/local-file-protocol'

// 处理 EPIPE 错误：当 stdout/stderr 管道被关闭时（如 electronmon 重启），忽略写入错误
// 这在开发环境热重载时经常发生，不影响应用功能
process.stdout?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})
process.stderr?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})

// 清理本地环境中的 ANTHROPIC_* 变量，防止干扰应用的认证流程
// Electron 桌面应用通过渠道系统管理 API Key，不应受终端环境变量影响
// 注意：此操作必须在 initializeRuntime()（loadShellEnv）之前执行
for (const key of Object.keys(process.env)) {
  if (key.startsWith('ANTHROPIC_')) {
    delete process.env[key]
  }
}

import { createApplicationMenu } from './menu'
import { registerIpcHandlers } from './ipc'
import { initPlanQuotaStore, disposePlanQuotaStore } from './lib/plan-quota-store'
import { getBotRuntime, stopBotRuntime } from './lib/bot/bot-runtime-assembly'
import { registerBotIpc } from './lib/bot/bot-ipc'
import { getBotWindow } from './lib/bot/bot-chat-window'
import { createTray, destroyTray, getTray } from './tray'
import { initializeRuntime } from './lib/runtime-init'
import { seedDefaultSkills } from './lib/config-paths'
import { upgradeDefaultSkillsInWorkspaces } from './lib/agent-workspace-manager'
import { migrateLegacyWorkspaceProfilesToGlobal } from './lib/memory-service'
import { hasActiveAgentSessions, stopAllAgents } from './lib/agent-service'
import { stopAllTerminals } from './lib/terminal-service'
import { disposePiMcpConnections } from './lib/adapters/pi-mcp-tools'
import { browserController } from './lib/browser-controller'
import { disposeDetachedSessionWindows } from './lib/detached-session-window'
import { markInterruptedAgentRunsOnStartup } from './lib/agent-session-manager'
import { migrateStalePiSessionFilePaths } from './lib/agent-session-manager'
import { healPiEntryBindingsOnStartup } from './lib/agent-session-manager'
import { stopAllGenerations } from './lib/chat-service'
import { configureUpdater, initAutoUpdater, cleanupUpdater } from './lib/updater/auto-updater'
import { startWorkspaceWatcher, stopWorkspaceWatcher } from './lib/workspace-watcher'
import { startChatToolsWatcher, stopChatToolsWatcher } from './lib/chat-tools-watcher'
import { getIsQuitting, setQuitting } from './lib/app-lifecycle'
import { getMainWindow as getStoredMainWindow, setMainWindow as setStoredMainWindow } from './lib/main-window-store'
import {
  registerBridge,
  startAllBridges,
  startBridgeSelfHealing,
  stopAllBridges,
  stopBridgeSelfHealing,
} from './lib/bridge-registry'
import { startScheduler, stopScheduler } from './lib/automation-scheduler'
import { startPlanningReminderScheduler, stopPlanningReminderScheduler } from './lib/planning-reminder-scheduler'
import { startPlanningNativeSyncCoordinator, stopPlanningNativeSyncCoordinator } from './lib/planning-native-sync-coordinator'
import { feishuBridgeManager } from './lib/feishu-bridge-manager'
import { getFeishuMultiBotConfig } from './lib/feishu-config'
import { stopFeishuSyncSleepBlocker, syncFeishuSyncSleepBlocker } from './lib/feishu-sleep-blocker'
import {
  ensureWindowBoundsVisible,
  getPersistableMainWindowState,
  hideMacMainWindowAfterClose,
  normalizeWindowBoundsToVisibleArea,
  type WindowBounds,
} from './lib/main-window-lifecycle'
import { dingtalkBridgeManager } from './lib/dingtalk-bridge-manager'
import { getDingTalkMultiBotConfig } from './lib/dingtalk-config'
import { redactSensitiveLogValue } from './lib/bridge-log-redaction'
import { slackBridgeManager } from './lib/slack-bridge-manager'
import { getSlackConfig } from './lib/slack-config'
import { wechatBridge } from './lib/wechat-bridge'
import { getWeChatConfig } from './lib/wechat-config'
import { weComBridgeManager } from './lib/wecom/bridge-manager'
import { getWeComMultiBotConfig } from './lib/wecom/config'
import { createQuickTaskWindow, toggleQuickTaskWindow, destroyQuickTaskWindow } from './lib/quick-task-window'
import {
  createVoiceDictationWindow,
  toggleVoiceDictationWindow,
  destroyVoiceDictationWindow,
  shouldSuppressVoiceDictationActivate,
} from './lib/voice-dictation-window'
import { registerGlobalShortcut, unregisterAllGlobalShortcuts } from './lib/global-shortcut-service'
import { setPromaVersion } from '@proma/core'
import { canRecoverRenderer, RENDERER_RECOVERY_WINDOW_MS } from './lib/renderer-process-recovery'
import { TRAY_IPC_CHANNELS } from '../types'

// ===== Bridge 注册（新增 Bridge 只需在此添加一个 registerBridge 调用） =====

registerBridge({
  name: '飞书 BridgeManager',
  shouldAutoStart: () => {
    const config = getFeishuMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.appId && b.appSecret)
  },
  needsRecovery: () => {
    const config = getFeishuMultiBotConfig()
    const states = feishuBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.appId &&
      !!bot.appSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => feishuBridgeManager.startAll(),
  stop: () => feishuBridgeManager.stopAll(),
  recover: () => recoverEnabledFeishuBots(),
})

registerBridge({
  name: '钉钉 BridgeManager',
  shouldAutoStart: () => {
    const config = getDingTalkMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.clientId && b.clientSecret)
  },
  needsRecovery: () => {
    const config = getDingTalkMultiBotConfig()
    const states = dingtalkBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.clientId &&
      !!bot.clientSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => dingtalkBridgeManager.startAll(),
  stop: () => dingtalkBridgeManager.stopAll(),
  recover: () => recoverEnabledDingTalkBots(),
})

registerBridge({
  name: 'Slack BridgeManager',
  shouldAutoStart: () => {
    const config = getSlackConfig()
    return config.bots.some((bot) => bot.enabled && bot.botToken && bot.appToken)
  },
  needsRecovery: () => {
    const config = getSlackConfig()
    const states = slackBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled && !!bot.botToken && !!bot.appToken && states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => slackBridgeManager.startAll(),
  stop: () => slackBridgeManager.stopAll(),
  recover: () => recoverEnabledSlackBots(),
})

registerBridge({
  name: '微信 Bridge',
  shouldAutoStart: () => {
    const config = getWeChatConfig()
    return !!(config.enabled && config.credentials)
  },
  needsRecovery: () => wechatBridge.getStatus().status === 'error',
  start: () => wechatBridge.start(),
  stop: () => wechatBridge.stop(),
})

registerBridge({
  name: '企业微信 BridgeManager',
  shouldAutoStart: () => {
    const config = getWeComMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.botId && b.secret)
  },
  needsRecovery: () => {
    const config = getWeComMultiBotConfig()
    const states = weComBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.botId &&
      !!bot.secret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => weComBridgeManager.startAll(),
  stop: () => weComBridgeManager.stopAll(),
  recover: () => recoverEnabledWeComBots(),
})

async function recoverEnabledWeComBots(): Promise<void> {
  const config = getWeComMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.botId || !bot.secret) continue
    try {
      await weComBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[企微 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, redactSensitiveLogValue(error))
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个企业微信 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledFeishuBots(): Promise<void> {
  const config = getFeishuMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.appId || !bot.appSecret) continue
    try {
      await feishuBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[飞书 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个飞书 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledDingTalkBots(): Promise<void> {
  const config = getDingTalkMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.clientId || !bot.clientSecret) continue
    try {
      await dingtalkBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[钉钉 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个钉钉 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledSlackBots(): Promise<void> {
  const config = getSlackConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.botToken || !bot.appToken) continue
    try {
      await slackBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[Slack BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, redactSensitiveLogValue(error))
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个 Slack Bot 自愈恢复失败`)
  }
}

let mainWindow: BrowserWindow | null = null
let startupSplashWindow: BrowserWindow | null = null

const DEFAULT_MAIN_WINDOW_WIDTH = 1400
const DEFAULT_MAIN_WINDOW_HEIGHT = 900
const MIN_MAIN_WINDOW_WIDTH = 800
const MIN_MAIN_WINDOW_HEIGHT = 600

function getVisibleMainWindowBounds(bounds: WindowBounds): WindowBounds {
  return normalizeWindowBoundsToVisibleArea(
    bounds,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    {
      minWidth: MIN_MAIN_WINDOW_WIDTH,
      minHeight: MIN_MAIN_WINDOW_HEIGHT,
      fallbackWidth: DEFAULT_MAIN_WINDOW_WIDTH,
      fallbackHeight: DEFAULT_MAIN_WINDOW_HEIGHT,
    },
  )
}

function getInitialMainWindowBounds(
  savedState: ReturnType<typeof getSettings>['mainWindowState'],
): Partial<WindowBounds> {
  if (!savedState) {
    return { width: DEFAULT_MAIN_WINDOW_WIDTH, height: DEFAULT_MAIN_WINDOW_HEIGHT }
  }

  return getVisibleMainWindowBounds(savedState)
}

/**
 * 原生启动页不依赖 Renderer bundle 或运行时检测，避免冷启动期间出现空白窗口。
 * dev 由 build:resources 复制到 dist/resources；打包版由 electron-builder extraResources 提供。
 */
function getStartupSplashPath(): string {
  const resourcesDir = app.isPackaged ? process.resourcesPath : join(__dirname, 'resources')
  return join(resourcesDir, 'startup-splash', 'index.html')
}

/** 启动页淡出时长；必须与 startup-splash/index.html 的 opacity transition 保持一致。 */
const STARTUP_SPLASH_FADE_MS = 280

function dismissStartupSplash(): void {
  const splash = startupSplashWindow
  if (!splash || splash.isDestroyed()) {
    startupSplashWindow = null
    return
  }
  // 统一启动画面：先淡出再销毁，避免主窗口接管时硬切闪屏（v0.23.62 对齐）。
  splash.webContents
    .executeJavaScript("document.body.classList.add('is-fading')")
    .catch(() => undefined)
  const fadeTimer = setTimeout(() => {
    if (!splash.isDestroyed()) splash.destroy()
  }, STARTUP_SPLASH_FADE_MS)
  // 淡出计时器不应在退出阶段拖住进程。
  if (typeof fadeTimer === 'object' && typeof fadeTimer.unref === 'function') fadeTimer.unref()
}

function createStartupSplashWindow(): void {
  if (startupSplashWindow && !startupSplashWindow.isDestroyed()) return

  const savedState = getSettings().mainWindowState
  const initialBounds = getInitialMainWindowBounds(savedState)

  startupSplashWindow = new BrowserWindow({
    ...initialBounds,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#1b3f2d',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  const splash = startupSplashWindow
  splash.setMenuBarVisibility(false)
  splash.once('ready-to-show', () => {
    if (splash.isDestroyed()) return
    // 与主窗口使用相同的默认策略，首次启动时也不会出现窗口尺寸跳变。
    if (savedState?.isMaximized ?? true) splash.maximize()
    splash.show()
  })
  splash.once('closed', () => {
    if (startupSplashWindow === splash) startupSplashWindow = null
  })
  splash.loadFile(getStartupSplashPath()).catch((error) => {
    console.warn('[启动] 原生启动页加载失败，将继续启动主窗口:', error)
    dismissStartupSplash()
  })
}

/** 获取主窗口实例（供其他模块使用） */
export function getMainWindow(): BrowserWindow | null {
  return getStoredMainWindow()
}

function installWindowsZoomInFallback(win: BrowserWindow): void {
  if (process.platform !== 'win32') return

  win.webContents.on('before-input-event', (event, input) => {
    // 仅接管带 Shift 的 Ctrl+Shift+=（整窗放大）：纯 Ctrl+= 属于 v0.22.0 的分轴字号快捷键，
    // 必须放行到渲染进程，否则这里的 preventDefault 会吞掉按键、字号调节完全失效。
    if (input.type !== 'keyDown' || !input.control || !input.shift || input.alt || input.meta) return

    // Windows 下主键盘的 Ctrl++ 常会以 Ctrl+= 上报；小键盘加号也需要兜底。
    const key = input.key.toLowerCase()
    if (!['=', '+', 'numadd', 'add'].includes(key)) return

    event.preventDefault()
    const currentZoomLevel = win.webContents.getZoomLevel()
    win.webContents.setZoomLevel(Math.min(currentZoomLevel + 0.5, 9))
  })
}

/**
 * 检查窗口是否在可用显示器范围内
 * 处理外接显示器断开后窗口位于不可见区域的情况
 */
function ensureWindowOnScreen(win: BrowserWindow): void {
  const repositioned = ensureWindowBoundsVisible(
    win,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    {
      minWidth: MIN_MAIN_WINDOW_WIDTH,
      minHeight: MIN_MAIN_WINDOW_HEIGHT,
      fallbackWidth: DEFAULT_MAIN_WINDOW_WIDTH,
      fallbackHeight: DEFAULT_MAIN_WINDOW_HEIGHT,
    },
  )
  if (repositioned) console.log('[窗口] 窗口已重新定位到主显示器可见区域')
}

/** 显示并聚焦主窗口，确保窗口在可见区域；若窗口已销毁则重新创建 */
function showAndFocusMainWindow(): void {
  if (process.platform === 'darwin') {
    if (app.dock) app.dock.show()
    app.show()
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  ensureWindowOnScreen(mainWindow)
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
}

/**
 * Get the appropriate app icon path for the current platform
 */
function getIconPath(): string {
  // resources 在 build:resources 阶段被复制到 dist/ 下，与 main.cjs 同级
  const resourcesDir = join(__dirname, 'resources')

  if (process.platform === 'darwin') {
    return join(resourcesDir, 'icon.icns')
  } else if (process.platform === 'win32') {
    return join(resourcesDir, 'icon.ico')
  } else {
    return join(resourcesDir, 'icon.png')
  }
}

function saveMainWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const mainWindowState = getPersistableMainWindowState(mainWindow)
  if (!mainWindowState) return
  updateSettings({
    mainWindowState,
  })
}

function isDevServerNavigation(url: string): boolean {
  try {
    return new URL(url).origin === 'http://127.0.0.1:5173'
  } catch {
    return false
  }
}

function createWindow(): void {
  const iconPath = getIconPath()
  const iconExists = existsSync(iconPath)

  if (!iconExists) {
    console.warn('App icon not found at:', iconPath)
  }

  const isMac = process.platform === 'darwin'
  const isWindows = process.platform === 'win32'

  const titleBarOptions = isMac
    ? {
        titleBarStyle: 'hiddenInset' as const,
        trafficLightPosition: { x: 18, y: 18 },
        vibrancy: 'under-window' as const,
        visualEffectState: 'followWindow' as const,
      }
    : isWindows
      ? { titleBarStyle: 'hidden' as const }
      : {}

  const savedState = getSettings().mainWindowState
  const initialBounds = getInitialMainWindowBounds(savedState)

  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: MIN_MAIN_WINDOW_WIDTH,
    minHeight: MIN_MAIN_WINDOW_HEIGHT,
    icon: iconExists ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 实验：恢复 Chromium 的后台调度节流，避免隐藏窗口的 renderer 持续占用主线程。
      // 当前排队消息自动投递仍由 renderer 消费 STREAM_COMPLETE；隐藏窗口下可能延后，
      // 这是本分支需要与卡顿改善一起验证的行为代价。
      backgroundThrottling: true,
    },
    ...titleBarOptions,
  })
  setStoredMainWindow(mainWindow)
  installWindowsZoomInFallback(mainWindow)
  browserController.setOwnerWindow(mainWindow)

  // Load the renderer
  const isDev = !app.isPackaged
  const rendererPath = join(__dirname, 'renderer', 'index.html')
  const rendererEntryUrl = isDev ? 'http://127.0.0.1:5173' : pathToFileURL(rendererPath).toString()
  const loadMainRenderer = (): Promise<void> => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return Promise.reject(new Error('主窗口已销毁'))
    }
    if (!isDev) return mainWindow.loadFile(rendererPath)
    // 已回退过（renderer 崩溃恢复等场景）：dev server 已确认不可用，直接加载文件。
    if (rendererFileFallbackTried) return mainWindow.loadFile(rendererPath)
    // dev 模式优先 vite dev server（HMR）；`bun run start`（build 后直接 electron .）
    // 未起 vite 时回退到已构建 renderer。
    return mainWindow.loadURL(rendererEntryUrl).catch((error) => {
      if (!existsSync(rendererPath)) throw error
      rendererFileFallbackTried = true
      console.warn('[启动] Dev server 不可用，回退到已构建 renderer:', error)
      // 必须等失败导航 teardown 结束再加载文件，否则新导航会被中断（ERR_ABORTED）。
      return new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          if (!mainWindow || mainWindow.isDestroyed()) {
            reject(new Error('主窗口已销毁'))
            return
          }
          mainWindow.loadFile(rendererPath).then(resolve, reject)
        }, 150)
      })
    })
  }

  // 主 Renderer 无法加载或崩溃时，不能让启动页无限停留；优先有限次数自动恢复。
  let hasShownRendererFailure = false
  let rendererRecoveryAttempts: number[] = []
  // dev 模式下 vite dev server 不可达时，是否已尝试回退到已构建 renderer 文件。
  let rendererFileFallbackTried = false
  const showRendererFailure = (reason: string): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return

    dismissStartupSplash()
    if (hasShownRendererFailure) {
      mainWindow.show()
      return
    }

    hasShownRendererFailure = true
    const escapeHtml = (value: string): string => value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
    const page = `<!doctype html><html><head><meta charset="utf-8"><title>Proma 无法加载</title><style>body{font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:48px;color:#222;background:#fff}main{max-width:680px;margin:auto}h1{font-size:20px;font-weight:600}pre{white-space:pre-wrap;background:#f3f3f3;padding:16px;border-radius:8px}a{display:inline-block;margin-top:12px;padding:9px 14px;border-radius:6px;background:#222;color:#fff;text-decoration:none}</style></head><body><main><h1>Proma 无法加载主界面</h1><pre>${escapeHtml(reason)}</pre><a href="${escapeHtml(rendererEntryUrl)}">重新加载主界面</a></main></body></html>`
    mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch((error) => {
      console.error('[启动] 降级错误页加载失败:', error)
      mainWindow?.show()
    })
  }
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    // dev 模式下 dev server 失败由 loadMainRenderer 的 promise 链负责文件回退；
    // 这里只标记，避免事件路径与 promise 路径同时处理造成导航竞态。
    if (isDev && !rendererFileFallbackTried && existsSync(rendererPath)) {
      rendererFileFallbackTried = true
      return
    }
    console.error(`[启动] 主 Renderer 加载失败 (${errorCode}): ${errorDescription} (${validatedURL})`)
    showRendererFailure(errorDescription)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    // 主 Renderer 成功恢复后重新开始计数；只有连续失败才应进入错误页。
    if (!hasShownRendererFailure) rendererRecoveryAttempts = []
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    // clean-exit 和应用退出不属于 Renderer 故障；避免退出过程中重新加载主窗口。
    if (getIsQuitting() || details.reason === 'clean-exit') return

    const now = Date.now()
    rendererRecoveryAttempts = rendererRecoveryAttempts.filter(
      (attemptAt) => now - attemptAt < RENDERER_RECOVERY_WINDOW_MS,
    )
    const processId = (() => {
      try {
        return mainWindow?.webContents.getProcessId()
      } catch {
        return undefined
      }
    })()
    const rendererUrl = (() => {
      try {
        return mainWindow?.webContents.getURL()
      } catch {
        return undefined
      }
    })()
    const crashContext = {
      reason: details.reason,
      exitCode: details.exitCode,
      url: rendererUrl,
      processId,
    }
    console.error('[启动] 主 Renderer 进程异常退出:', crashContext)

    if (!hasShownRendererFailure && canRecoverRenderer(rendererRecoveryAttempts, now)) {
      rendererRecoveryAttempts.push(now)
      console.warn(`[启动] 尝试恢复主 Renderer（${rendererRecoveryAttempts.length}/2）`)
      void loadMainRenderer().catch((error) => {
        console.error('[启动] 主 Renderer 自动恢复失败:', error)
        showRendererFailure(`Renderer 进程异常退出：${details.reason}`)
      })
      return
    }

    showRendererFailure(`Renderer 进程异常退出：${details.reason}\n退出码：${details.exitCode}`)
  })

  // 窗口就绪后，按保存的状态决定是否最大化
  mainWindow.once('ready-to-show', () => {
    if (savedState?.isMaximized ?? true) {
      mainWindow?.maximize()
    }
    if (process.platform === 'darwin' && app.dock) {
      app.dock.show()
    }
    // 仅在主窗口首帧已完成合成后移除原生启动页，避免冷启动时的空白与闪屏。
    dismissStartupSplash()
    mainWindow?.show()
  })

  // 持久化窗口大小和位置（防抖 500ms，避免频繁写入）
  let windowStateSaveTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleWindowStateSave = (): void => {
    if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
    windowStateSaveTimer = setTimeout(() => {
      windowStateSaveTimer = null
      saveMainWindowState()
    }, 500)
  }
  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)

  // 拦截页面内导航，外部链接用系统浏览器打开，防止 Electron 窗口被覆盖
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // 错误页上的“重新加载主界面”需要放行回到原始入口。
    if (url === rendererEntryUrl) {
      hasShownRendererFailure = false
      rendererRecoveryAttempts = []
      return
    }
    // 允许开发模式下的 Vite HMR 热重载
    if (isDev && isDevServerNavigation(url)) return
    event.preventDefault()
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
  })

  // 拦截 window.open / target="_blank" 链接
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  if (isDev) mainWindow.webContents.openDevTools()
  void loadMainRenderer().catch((error) => {
    console.error('[启动] 主 Renderer 初始加载失败:', error)
    showRendererFailure(error instanceof Error ? error.message : String(error))
  })

  // macOS: 点击关闭按钮时隐藏窗口+应用，而不是退出
  // 同时隐藏应用（类似 Cmd+H），确保点击 Dock 图标时 macOS 能正确触发 activate 事件
  if (process.platform === 'darwin') {
    mainWindow.on('close', (event) => {
      if (!getIsQuitting()) {
        // 隐藏前先刷新挂起的窗口状态保存
        if (windowStateSaveTimer) {
          clearTimeout(windowStateSaveTimer)
          windowStateSaveTimer = null
        }
        saveMainWindowState()
        event.preventDefault()
        if (mainWindow && !mainWindow.isDestroyed()) {
          hideMacMainWindowAfterClose(mainWindow, app)
        }
      }
    })
  }

  // Windows: 点击关闭按钮时隐藏窗口到托盘，而不是退出
  if (process.platform === 'win32') {
    mainWindow.on('close', (event) => {
      if (!getIsQuitting() && getTray()) {
        // 隐藏前先刷新挂起的窗口状态保存
        if (windowStateSaveTimer) {
          clearTimeout(windowStateSaveTimer)
          windowStateSaveTimer = null
        }
        saveMainWindowState()
        event.preventDefault()
        mainWindow?.hide()
      }
    })
  }

  mainWindow.on('closed', () => {
    setStoredMainWindow(null)
    browserController.dispose()
    mainWindow = null
  })
}

function sendToMainWindow(channel: string, data?: unknown): void {
  showAndFocusMainWindow()

  const win = mainWindow
  if (!win || win.isDestroyed()) return

  const send = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data)
    }
  }

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', send)
  } else {
    send()
  }
}

app.whenReady().then(bootstrap).catch(handleBootstrapFailure)

/**
 * 启动主流程。所有非关键步骤用 safeRun / safeAwait 隔离，
 * 单点失败不应阻止窗口和托盘的创建（用户至少要能看到界面）。
 */
async function bootstrap(): Promise<void> {
  // 初始化 Proma 版本号（供 User-Agent 等全局标识使用）
  setPromaVersion(app.getVersion())

  // 先显示不依赖 Renderer 的静态启动页；运行时检测耗时不会再变成用户可见的空白。
  createStartupSplashWindow()

  // 注册自定义协议 proma-file:// 用于内联预览本地文件。
  // 协议只接受主进程签发的 opaque token，不解析 renderer 提供的绝对路径。
  protocol.handle('proma-file', handlePromaFileRequest)

  // 初始化运行时环境。Node.js 仅由 npx / npm 型 MCP 在实际连接时使用，
  // 或由用户从设置手动检测；启动时不应将其作为 Agent 的前置要求。
  await safeAwait('initializeRuntime', () => initializeRuntime({ skipNodeDetection: true }))

  // 同步默认 Skills 模板到 ~/.proma/default-skills/
  safeRun('seedDefaultSkills', seedDefaultSkills)

  // 升级所有工作区中版本过旧的默认 Skills
  safeRun('upgradeDefaultSkillsInWorkspaces', upgradeDefaultSkillsInWorkspaces)

  // v0.21.37：把各工作区旧 user-profile.md 一次性合并进跨项目全局画像（保留原文件）
  safeRun('migrateLegacyWorkspaceProfilesToGlobal', migrateLegacyWorkspaceProfilesToGlobal)

  // 数据目录搬家后一次性回填会话索引里失效的 Pi artifact 路径；必须在首次读取索引前完成，
  // 否则回退/分叉仍会按旧绝对路径判定 artifact 丢失。
  safeRun('migrateStalePiSessionFilePaths', migrateStalePiSessionFilePaths)

  // Pi entry 映射批量自愈：延迟到界面起来之后再扫，避免启动阶段读大量 artifact 卡顿。
  // 用户真正点回退/分叉时还有单会话自愈兜底，所以这里被跳过也不会造成永久不可回退。
  setTimeout(() => {
    void safeAwait('healPiEntryBindingsOnStartup', () => healPiEntryBindingsOnStartup())
  }, 20_000)

  // Create application menu
  const menu = createApplicationMenu()
  Menu.setApplicationMenu(menu)

  // Register IPC handlers
  registerIpcHandlers()

  // 订阅额度快照 store（对齐官方）：载入本地缓存 → 立即 publish → 后台初始刷新。
  // 只读渠道额度接口，失败仅降级额度展示，不影响主窗口与其它 IPC。
  safeRun('initPlanQuotaStore', () => initPlanQuotaStore())

  // Bot 引擎（Stage D 强行移植 D8a）：装配 main 进程单例 + 注册 proma-bot:* IPC。
  // 装配失败只降级 Bot 功能，不影响主窗口与既有 IPC。
  safeRun('registerBotIpc', () => {
    getBotRuntime()
    registerBotIpc()
  })

  // 收敛上次退出时遗留的运行中会话（主会话 + 委派子会话；内存态丢失，无法续跑）
  safeRun('markInterruptedAgentRunsOnStartup', markInterruptedAgentRunsOnStartup)

  // Set dock icon on macOS
  // 确保 Dock 图标可见（dev 模式下通过 spawn 启动时可能不会自动显示）
  // 如果用户有保存的图标偏好则使用，否则用默认图标
  if (process.platform === 'darwin' && app.dock) {
    await app.dock.show()
    const { resolveAppIconPath } = require('./ipc')
    const settings = getSettings()
    const variantId = settings.appIconVariant
    const dockIconPath = resolveAppIconPath(variantId ?? 'default')
    if (dockIconPath && existsSync(dockIconPath)) {
      app.dock.setIcon(dockIconPath)
    }
  }

  // Create main window (will be shown when ready)
  createWindow()

  // Create system tray icon
  createTray({
    showMainWindow: showAndFocusMainWindow,
    openAgentSession: (sessionId, title) => {
      sendToMainWindow(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, { sessionId, title })
    },
    createAgentSession: () => {
      sendToMainWindow(TRAY_IPC_CHANNELS.CREATE_SESSION, { mode: 'agent' })
    },
  })

  // 启动工作区文件监听（Agent MCP/Skills + 文件浏览器自动刷新）
  if (mainWindow) {
    safeRun('startWorkspaceWatcher', () => startWorkspaceWatcher(mainWindow!))
  }

  // 启动 Chat 工具配置文件监听（Agent 创建工具后自动通知渲染进程）
  safeRun('startChatToolsWatcher', startChatToolsWatcher)

  // 自动更新仅在生产环境启用，并由主进程统一检测 Agent 是否空闲。
  if (app.isPackaged && mainWindow) {
    configureUpdater(mainWindow, { hasActiveAgents: hasActiveAgentSessions })
    safeRun('initAutoUpdater', () => initAutoUpdater(mainWindow!))
  }

  // 预创建快速任务窗口（隐藏状态，首次唤起秒开）
  safeRun('createQuickTaskWindow', createQuickTaskWindow)
  if (getSettings().voiceDictation?.enabled === true) {
    safeRun('createVoiceDictationWindow', createVoiceDictationWindow)
  }

  // 飞书实时同步开启时，默认阻止系统自动休眠，保证远程群内继续可用。
  safeRun('syncFeishuSyncSleepBlocker', () => syncFeishuSyncSleepBlocker(getSettings()))

  // 注册全局快捷键
  safeRun('registerGlobalShortcut:quick-task', () =>
    registerGlobalShortcut('quick-task', toggleQuickTaskWindow),
  )
  safeRun('registerGlobalShortcut:show-main-window', () =>
    registerGlobalShortcut('show-main-window', showAndFocusMainWindow),
  )
  safeRun('registerGlobalShortcut:voice-dictation', () =>
    registerGlobalShortcut('voice-dictation', () => {
      toggleVoiceDictationWindow({ targetIsProma: mainWindow?.isFocused() === true })
    }),
  )

  // 启动所有已注册的 Bridge（飞书/钉钉/微信等）
  await safeAwait('startAllBridges', () => startAllBridges())
  safeRun('startBridgeSelfHealing', startBridgeSelfHealing)

  // 启动定时任务调度器（恢复持久化的 active 任务）
  safeRun('startScheduler', startScheduler)
  safeRun('startPlanningReminderScheduler', startPlanningReminderScheduler)
  safeRun('startPlanningNativeSyncCoordinator', startPlanningNativeSyncCoordinator)

  app.on('activate', () => {
    if (shouldSuppressVoiceDictationActivate()) {
      return
    }

    // 0.25.52：点击 Dock 图标优先恢复最后活跃的 Agent 或 Bot 窗口。
    // Bot 窗口存在（可能因关闭被隐藏而非销毁）时优先唤回它，否则回落到主窗口。
    const botWin = getBotWindow()
    if (botWin) {
      if (botWin.isMinimized()) botWin.restore()
      botWin.show()
      botWin.focus()
      return
    }

    // 直接检查 mainWindow 引用，避免 getAllWindows() 包含 DevTools 等其他窗口导致误判
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
    } else {
      // 窗口已存在但可能被隐藏（macOS 关闭按钮 = hide），重新显示
      showAndFocusMainWindow()
    }
  })
}

/** 同步启动钩子隔离：单点失败仅记录日志，不阻断启动链。 */
function safeRun(name: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/** 异步启动钩子隔离：同 safeRun，但适用于返回 Promise 的钩子。 */
async function safeAwait(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/**
 * whenReady 顶层兜底：理论上 bootstrap 内的 safeRun/safeAwait 已经把所有可预期
 * 异常隔离掉了，能走到这里说明出了 bootstrap 本身控制流的意外（极端情况），
 * 此时仍尝试创建一个降级窗口，让用户至少能看到界面、复制日志、提交反馈。
 */
function handleBootstrapFailure(err: unknown): void {
  console.error('[启动] bootstrap 致命错误，进入降级模式:', err)

  try {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
    dialog.showErrorBox(
      'Proma 启动遇到错误',
      `部分功能可能不可用：\n\n${message}\n\n` +
        `日志位置：${app.getPath('logs')}\n\n` +
        `常见原因与排查：\n` +
        `1. 旧版 Proma 进程未退出（终端运行 killall Proma 后重试）\n` +
        `2. ~/.proma/ 配置损坏（重命名 ~/.proma 后重启）\n` +
        `3. 系统 Keychain 无法解密保存的凭证（删除 ~/.proma/feishu.json 等后重新登录）\n\n` +
        `如需协助请到 GitHub Issues 反馈。`,
    )
  } catch {
    /* dialog 也失败，无能为力 */
  }

  try {
    registerIpcHandlers()
    createWindow()
  } catch (fallbackErr) {
    console.error('[启动] 降级窗口创建也失败:', fallbackErr)
  }
}

app.on('window-all-closed', () => {
  // 非 macOS：关闭所有窗口时退出应用
  // macOS：保持应用运行（可通过 tray 或 Dock 重新打开）
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  // 标记正在退出，让 close 事件不再阻止关闭
  setQuitting()

  // 中止所有活跃的 Agent 和 Chat 子进程
  stopAllAgents()
  void stopAllTerminals()
  browserController.dispose()
  // 释放独立会话窗口（v0.23.0 多窗口拆分），避免 close 拦截挡住退出
  disposeDetachedSessionWindows()
  stopAllGenerations()
  // 清理更新器定时器
  cleanupUpdater()
  // 停止工作区文件监听
  stopWorkspaceWatcher()
  // 停止 Chat 工具配置文件监听
  stopChatToolsWatcher()
  // 释放订阅额度快照 store（清除用量去抖定时器）
  disposePlanQuotaStore()
  // 停止所有 Bridge
  stopBridgeSelfHealing()
  stopAllBridges()
  // 停止定时任务调度器
  stopScheduler()
  stopPlanningReminderScheduler()
  stopPlanningNativeSyncCoordinator()
  // 释放飞书同步防休眠
  stopFeishuSyncSleepBlocker()
  // 注销全局快捷键
  unregisterAllGlobalShortcuts()
  // 销毁辅助窗口
  destroyQuickTaskWindow()
  destroyVoiceDictationWindow()
  // 关闭 Pi MCP 桥接连接（释放 stdio 子进程）
  disposePiMcpConnections().catch(() => {})
  // Clean up system tray before quitting
  destroyTray()
})

// ===== 开放 API（本地兼容网关）=====
// 单独追加，不改动上面的既有生命周期：默认关闭时 syncOpenApiServerFromSettings() 什么都不做，
// 只有用户在「设置 → 开放 API」显式打开后才会 listen 127.0.0.1。
app.whenReady()
  .then(() => syncOpenApiServerFromSettings())
  .catch((error) => {
    console.error('[开放API] 启动同步失败:', error)
  })

app.on('before-quit', () => {
  void stopOpenApiServer().catch((error) => {
    console.error('[开放API] 关闭失败:', error)
  })
})

// Proma Bot 引擎：停例行 ticker 并释放目录锁。
app.on('before-quit', () => {
  try {
    stopBotRuntime()
  } catch (error) {
    console.error('[Proma Bot] 引擎停止失败:', error)
  }
})

// 开放 API：单独追加导入，避免改动文件头部既有 import 行（ESM 顶层 import 会自动提升）。
import { stopOpenApiServer, syncOpenApiServerFromSettings } from './lib/openai-compat-server'
