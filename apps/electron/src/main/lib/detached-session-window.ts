/**
 * 独立会话窗口（v0.23.0 多窗口拆分 / v0.23.32 探索分支独立成窗）
 *
 * 把某个 Agent 会话从主窗口拆出为独立窗口继续跑。要点：
 * - 每个会话最多一个独立窗口；重复请求聚焦已有窗口。
 * - 会话的运行仍在主进程，拆窗不影响流式输出；窗口只是另一份视图。
 * - 关闭独立窗口时通知主窗口交接：普通会话收回标签栏，探索分支清理临时标签。
 */

import { app, BrowserWindow, screen, shell } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import { getMainWindow } from './main-window-store'
import { browserController } from './browser-controller'

const DEFAULT_WIDTH = 1120
const DEFAULT_HEIGHT = 800
const MIN_WIDTH = 720
const MIN_HEIGHT = 520

/** 独立窗口类型：普通会话拆分 或 探索分支拆分。 */
export type DetachedWindowKind = 'agent-session' | 'exploration-session'

interface DetachedWindowSpec {
  kind: DetachedWindowKind
  /** 窗口承载的会话 ID（普通会话或探索分支） */
  sessionId: string
  /** 探索分支所属主会话 ID */
  parentSessionId?: string
  /** 窗口标题 */
  title: string
}

const windowsBySession = new Map<string, BrowserWindow>()
const approvedCloseWindows = new WeakSet<BrowserWindow>()
const specsByWindow = new WeakMap<BrowserWindow, DetachedWindowSpec>()

function getIconPath(): string | undefined {
  const resourcesDir = join(__dirname, 'resources')
  const filename = process.platform === 'darwin'
    ? 'icon.icns'
    : process.platform === 'win32'
      ? 'icon.ico'
      : 'icon.png'
  const iconPath = join(resourcesDir, filename)
  return existsSync(iconPath) ? iconPath : undefined
}

function getInitialBounds(): Electron.Rectangle {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const { x, y, width, height } = display.workArea
  const windowWidth = Math.min(DEFAULT_WIDTH, Math.max(MIN_WIDTH, width - 120))
  const windowHeight = Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, height - 120))
  return {
    x: x + Math.round((width - windowWidth) / 2),
    y: y + Math.round((height - windowHeight) / 2),
    width: windowWidth,
    height: windowHeight,
  }
}

function isDevServerNavigation(url: string): boolean {
  try {
    return new URL(url).origin === 'http://127.0.0.1:5173'
  } catch {
    return false
  }
}

/** 会话是否已被拆出为独立窗口。 */
export function isSessionDetached(sessionId: string): boolean {
  const win = windowsBySession.get(sessionId)
  return !!win && !win.isDestroyed()
}

function createDetachedWindow(spec: DetachedWindowSpec): BrowserWindow | null {
  const existing = windowsBySession.get(spec.sessionId)
  if (existing && !existing.isDestroyed()) {
    existing.focus()
    return existing
  }

  const isMac = process.platform === 'darwin'
  const isWindows = process.platform === 'win32'
  const titleBarOptions = isMac
    ? {
        titleBarStyle: 'hiddenInset' as const,
        trafficLightPosition: { x: 18, y: 18 },
      }
    : isWindows
      ? { titleBarStyle: 'hidden' as const }
      : {}

  const win = new BrowserWindow({
    ...getInitialBounds(),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: spec.title,
    icon: getIconPath(),
    backgroundColor: process.platform === 'darwin' ? '#00000000' : '#f8f8f8',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    ...titleBarOptions,
  })

  windowsBySession.set(spec.sessionId, win)
  specsByWindow.set(win, spec)
  // 会话的内置浏览器随窗口迁移：原生视图与状态广播改由独立窗口承载（v0.23.32 拆窗网页恢复）。
  browserController.setSessionOwnerWindow(spec.sessionId, win)

  win.once('ready-to-show', () => {
    win.show()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (!isDevServerNavigation(url)) {
      event.preventDefault()
      if (url.startsWith('http://') || url.startsWith('https://')) {
        void shell.openExternal(url)
      }
    }
  })

  // 关闭独立窗口：通知主窗口做对应交接（普通会话收回标签栏 / 探索分支清理临时标签）。
  win.on('close', (event) => {
    if (approvedCloseWindows.has(win)) return
    event.preventDefault()
    const main = getMainWindow()
    if (main && !main.isDestroyed()) {
      if (spec.kind === 'exploration-session') {
        main.webContents.send(AGENT_IPC_CHANNELS.DETACHED_EXPLORATION_CLOSED, {
          branchSessionId: spec.sessionId,
          parentSessionId: spec.parentSessionId ?? null,
        })
      } else {
        main.webContents.send(AGENT_IPC_CHANNELS.DETACHED_SESSION_CLOSED, spec.sessionId)
      }
      main.focus()
    }
    // 释放承载权：把视图从即将销毁的窗口摘下，会话回到默认（主）窗口。
    browserController.setSessionOwnerWindow(spec.sessionId, null)
    approvedCloseWindows.add(win)
    win.close()
  })

  win.on('closed', () => {
    if (windowsBySession.get(spec.sessionId) === win) {
      windowsBySession.delete(spec.sessionId)
    }
    // 兜底释放（destroy 路径不会走 close 拦截）：登记已存在时是幂等的。
    browserController.setSessionOwnerWindow(spec.sessionId, null)
  })

  const query: Record<string, string> = { window: spec.kind, session: spec.sessionId }
  if (spec.parentSessionId) query.parent = spec.parentSessionId
  if (!app.isPackaged) {
    const search = new URLSearchParams(query).toString()
    // dev 模式优先 vite dev server（HMR）；未起 vite（`bun run start`）时回退到已构建 renderer。
    void win.loadURL(`http://127.0.0.1:5173?${search}`).catch(() => {
      // 等待失败导航 teardown 结束再加载文件，避免 ERR_ABORTED 竞态。
      setTimeout(() => {
        if (existsSync(join(__dirname, 'renderer', 'index.html'))) {
          void win.loadFile(join(__dirname, 'renderer', 'index.html'), { query }).catch(() => undefined)
        }
      }, 150)
    })
  } else {
    void win.loadFile(join(__dirname, 'renderer', 'index.html'), { query })
  }

  return win
}

/** 打开（或聚焦）某个会话的独立窗口。 */
export function openDetachedSessionWindow(sessionId: string, sessionTitle?: string): BrowserWindow | null {
  if (!sessionId.trim()) return null
  return createDetachedWindow({
    kind: 'agent-session',
    sessionId,
    title: sessionTitle?.trim() ? `Proma · ${sessionTitle.trim()}` : 'Proma · 独立会话窗口',
  })
}

/** 打开（或聚焦）探索分支的独立窗口（v0.23.32）。 */
export function openDetachedExplorationWindow(branchSessionId: string, parentSessionId: string, branchTitle?: string): BrowserWindow | null {
  if (!branchSessionId.trim()) return null
  const suffix = branchTitle?.trim() ? ` · ${branchTitle.trim()}` : ''
  return createDetachedWindow({
    kind: 'exploration-session',
    sessionId: branchSessionId,
    parentSessionId,
    title: `Proma · 独立探索窗口${suffix}`,
  })
}

/** 独立窗口请求把会话合并回主窗口并关闭自己（标题栏「收回」按钮）。 */
export function mergeDetachedSessionWindow(sessionId: string): void {
  const win = windowsBySession.get(sessionId)
  if (!win || win.isDestroyed()) return
  const spec = specsByWindow.get(win)
  const main = getMainWindow()
  if (main && !main.isDestroyed() && spec) {
    if (spec.kind === 'exploration-session') {
      main.webContents.send(AGENT_IPC_CHANNELS.DETACHED_EXPLORATION_CLOSED, {
        branchSessionId: spec.sessionId,
        parentSessionId: spec.parentSessionId ?? null,
      })
    } else {
      main.webContents.send(AGENT_IPC_CHANNELS.DETACHED_SESSION_CLOSED, spec.sessionId)
    }
    main.focus()
  }
  approvedCloseWindows.add(win)
  win.close()
}

/** 应用退出前释放所有独立会话窗口的拦截逻辑。 */
export function disposeDetachedSessionWindows(): void {
  for (const [sessionId, win] of windowsBySession.entries()) {
    browserController.setSessionOwnerWindow(sessionId, null)
    if (!win.isDestroyed()) {
      approvedCloseWindows.add(win)
      win.destroy()
    }
  }
  windowsBySession.clear()
}
