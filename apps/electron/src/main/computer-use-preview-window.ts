/**
 * Computer Use 悬浮预览小窗
 *
 * 让「每一步操作实时可见」：展示最新截图、当前动作中文标签、目标窗口标题，
 * 以及一个「停止」急停按钮。
 *
 * 关键约束：
 * - `focusable: false` + `showInactive()`：**绝不抢走用户当前应用的焦点**；
 * - 无框、置顶、不占任务栏；默认停在主显示器右下角；
 * - 首次副作用动作时才创建（懒创建），功能关闭或急停后销毁；
 * - 拖拽移动与关闭都走 IPC（见 main/ipc.ts 的 computer-use 通道）。
 */

import { app, BrowserWindow, screen } from 'electron'
import type { BrowserWindowConstructorOptions } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { COMPUTER_USE_IPC_CHANNELS } from '@proma/shared'
import type { ComputerUsePreviewState } from '@proma/shared'

/** 悬浮窗尺寸（约 320×200）。 */
const PREVIEW_WIDTH = 320
const PREVIEW_HEIGHT = 200
/** 距离屏幕边缘的默认间距。 */
const PREVIEW_MARGIN = 24
/** 允许拖出屏幕外时保留的最小可见宽度。 */
const PREVIEW_KEEP_VISIBLE = 60

let previewWindow: BrowserWindow | null = null
/** 窗口尚未加载完成时缓存的最新状态。 */
let pendingState: ComputerUsePreviewState | null = null

/** 计算默认位置：主显示器工作区右下角。 */
function getDefaultBounds(): { x: number; y: number; width: number; height: number } {
  const display = screen.getPrimaryDisplay()
  const { x, y, width, height } = display.workArea
  return {
    x: Math.round(x + width - PREVIEW_WIDTH - PREVIEW_MARGIN),
    y: Math.round(y + height - PREVIEW_HEIGHT - PREVIEW_MARGIN),
    width: PREVIEW_WIDTH,
    height: PREVIEW_HEIGHT,
  }
}

/** 把窗口位置限制在主显示器工作区内（至少保留一部分可见）。 */
function clampToWorkArea(x: number, y: number, width: number, height: number): { x: number; y: number } {
  const display = screen.getPrimaryDisplay()
  const { x: areaX, y: areaY, width: areaWidth, height: areaHeight } = display.workArea
  const minX = areaX - width + PREVIEW_KEEP_VISIBLE
  const maxX = areaX + areaWidth - PREVIEW_KEEP_VISIBLE
  const minY = areaY - height + PREVIEW_KEEP_VISIBLE
  const maxY = areaY + areaHeight - PREVIEW_KEEP_VISIBLE
  return {
    x: Math.min(maxX, Math.max(minX, Math.round(x))),
    y: Math.min(maxY, Math.max(minY, Math.round(y))),
  }
}

function getOrCreatePreviewWindow(): BrowserWindow | null {
  if (previewWindow && !previewWindow.isDestroyed()) return previewWindow

  const bounds = getDefaultBounds()
  const options: BrowserWindowConstructorOptions = {
    ...bounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    // 绝不抢焦点：用户正在用的应用必须保持前台
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    hasShadow: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      partition: 'computer-use-preview',
    },
  }

  try {
    const win = new BrowserWindow(options)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

    win.on('closed', () => {
      if (previewWindow === win) {
        previewWindow = null
        pendingState = null
      }
    })
    win.webContents.on('did-finish-load', () => {
      if (pendingState && !win.isDestroyed()) {
        const state = pendingState
        pendingState = null
        win.webContents.send(COMPUTER_USE_IPC_CHANNELS.STATE, state)
      }
    })

    if (app.isPackaged) {
      win.loadFile(join(__dirname, 'renderer', 'index.html'), {
        query: { window: 'computer-use-preview' },
      })
    } else {
      // dev 模式优先 vite dev server（HMR）；未起 vite（`bun run start`）时回退到已构建 renderer。
      void win.loadURL('http://127.0.0.1:5173?window=computer-use-preview').catch(() => {
        // 等待失败导航 teardown 结束再加载文件，避免 ERR_ABORTED 竞态。
        setTimeout(() => {
          if (existsSync(join(__dirname, 'renderer', 'index.html'))) {
            void win.loadFile(join(__dirname, 'renderer', 'index.html'), { query: { window: 'computer-use-preview' } }).catch(() => undefined)
          }
        }, 150)
      })
    }

    previewWindow = win
    return win
  } catch (error) {
    console.warn('[Computer Use] 创建悬浮预览窗失败，已跳过实时预览:', error)
    previewWindow = null
    return null
  }
}

/** 推送状态到悬浮窗（必要时懒创建并显示）。 */
export function showComputerUsePreview(state: ComputerUsePreviewState): void {
  const win = getOrCreatePreviewWindow()
  if (!win) return

  if (win.webContents.isLoading()) {
    pendingState = state
  } else {
    try {
      win.webContents.send(COMPUTER_USE_IPC_CHANNELS.STATE, state)
    } catch (error) {
      console.warn('[Computer Use] 推送悬浮窗状态失败:', error)
    }
  }

  if (!win.isVisible()) {
    win.showInactive()
  }
}

/** 相对位移拖拽悬浮窗（由渲染层在按住标题栏拖动时调用）。 */
export function moveComputerUsePreview(deltaX: number, deltaY: number): void {
  if (!previewWindow || previewWindow.isDestroyed()) return
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return
  const bounds = previewWindow.getBounds()
  const position = clampToWorkArea(bounds.x + deltaX, bounds.y + deltaY, bounds.width, bounds.height)
  try {
    previewWindow.setPosition(position.x, position.y)
  } catch (error) {
    console.warn('[Computer Use] 移动悬浮预览窗失败:', error)
  }
}

/** 关闭并销毁悬浮窗。 */
export function closeComputerUsePreview(): void {
  pendingState = null
  if (previewWindow && !previewWindow.isDestroyed()) {
    try {
      previewWindow.destroy()
    } catch (error) {
      console.warn('[Computer Use] 销毁悬浮预览窗失败:', error)
    }
  }
  previewWindow = null
}

/** 悬浮窗当前是否存在。 */
export function isComputerUsePreviewOpen(): boolean {
  return previewWindow !== null && !previewWindow.isDestroyed()
}
