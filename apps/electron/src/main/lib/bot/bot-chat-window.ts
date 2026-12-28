/**
 * Bot 会话窗口管理（Stage D 强行移植 · D2 会话核心链）
 *
 * 官方 slice：`src__main__lib__bot__windows-window-chrome.ts.slice.js` +
 * 官方 main.cjs 的 `proma_bot_window_exports`（L32578-32800：getPromaBotWindow /
 * getPromaBotWindowView / sendToPromaBotWindow / 单例 + 隐藏记忆）。官方那套挂的是
 * 云账号 Bot 首页；本地只需要"每 Bot 一个会话窗"的最小形态。
 *
 * 窗口创建完全照本地既有做法（参考 `src/main/lib/quick-task-window.ts`：
 * 单例 BrowserWindow + preload.cjs + `?window=<kind>` 区分渲染入口），
 * 不新造 UI：D2 只负责单例、显示/聚焦/隐藏/关闭与向渲染层转发消息，
 * renderer 的 Bot 界面在 D8 落地。渲染层入口未就绪时所有发送返回 false，
 * 调用方（D3 service）据此提示"Bot 窗口未就绪"。
 */

import { app, BrowserWindow, nativeImage } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { bindBrowserGuestHost } from '../browser-guest-host'

/** Bot 窗口的渲染入口标识（对应 renderer `?window=bot`，D8 落地该分支）。 */
export const BOT_WINDOW_QUERY = 'bot'

/** 窗口尺寸（官方 BotWindow 约 460×680 的独立会话面板）。 */
const BOT_WINDOW_WIDTH = 480
const BOT_WINDOW_HEIGHT = 720

/** 头像图标边长（slice windows-window-chrome BOT_WINDOW_ICON_SIZE 消费点：PNG IHDR 校验）。 */
const BOT_WINDOW_ICON_SIZE = 256

const PNG_URL_PREFIX = 'data:image/png;base64,'
const PNG_IHDR = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

/** Bot 窗口单例。 */
let botWindow: BrowserWindow | null = null

/** 用户主动关闭过窗口 —— 官方用它决定是否自动重开（slice L32635 hiddenByUser）。 */
let hiddenByUser = false

/**
 * Windows 下把 Bot 图标换成 Bot 头像（slice windows-window-chrome.ts 重写）。
 * 页面 favicon 更新时，只接受恰好 BOT_WINDOW_ICON_SIZE 的 PNG data URL，
 * 避免任意站点图标污染任务栏图标。
 */
export function installWindowsBotWindowChrome(win: BrowserWindow, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') return
  win.setMenuBarVisibility(false)
  const fallback = nativeImage.createFromPath(join(__dirname, 'resources', 'icon.ico'))
  if (!fallback.isEmpty()) win.setIcon(fallback)
  win.webContents.on('page-favicon-updated', (_event, urls) => {
    for (const url of urls) {
      const png = readAvatarPng(url)
      if (!png) continue
      const icon = nativeImage.createFromBuffer(png)
      if (!icon.isEmpty()) {
        win.setIcon(icon)
        return
      }
    }
  })
}

/** 校验并解码头像 data URL（slice L2-7 readAvatarPng）。 */
function readAvatarPng(url: string): Buffer | null {
  if (url.length > 32768 || !url.startsWith(PNG_URL_PREFIX)) return null
  const bytes = Buffer.from(url.slice(PNG_URL_PREFIX.length), 'base64')
  if (bytes.length < 33) return null
  if (!bytes.subarray(0, 16).equals(PNG_IHDR)) return null
  if (bytes.readUInt32BE(16) !== BOT_WINDOW_ICON_SIZE || bytes.readUInt32BE(20) !== BOT_WINDOW_ICON_SIZE) return null
  return bytes
}

/** 打开 Bot 窗口的可选参数。 */
export interface OpenBotWindowOptions {
  /** 要打开的 Bot；渲染层按 id 加载会话（D8 消费） */
  botId?: string
  /** 强制重建窗口（官方"切换 Bot 时复用窗口"行为） */
  forceCreate?: boolean
}

/**
 * 打开（或聚焦）Bot 会话窗口。
 *
 * 复用 quick-task-window 的加载方式：开发态指向 Vite dev server 并带
 * `?window=bot`，打包态加载 `renderer/index.html` 的同名 query。
 */
export function openBotWindow(options: OpenBotWindowOptions = {}): BrowserWindow | null {
  if (botWindow && !botWindow.isDestroyed()) {
    if (options.botId) sendToBotWindow('bot:open', { botId: options.botId })
    botWindow.show()
    botWindow.focus()
    hiddenByUser = false
    return botWindow
  }
  if (!options.forceCreate && botWindow?.isDestroyed()) botWindow = null

  const win = new BrowserWindow({
    width: BOT_WINDOW_WIDTH,
    height: BOT_WINDOW_HEIGHT,
    minWidth: 380,
    minHeight: 480,
    title: 'Proma Bot',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // D8：Bot 窗口用 <webview> 挂载隔离的 HTML 离线包 guest（官方 browser-guest-host）。
      // 仅本窗口加载本地 renderer 入口，guest 各自独立 partition，故此处开 webviewTag。
      webviewTag: true,
    },
  })
  botWindow = win
  hiddenByUser = false

  if (!app.isPackaged) {
    // dev 模式优先 vite dev server（HMR）；未起 vite（`bun run start`）时回退到已构建 renderer。
    void win.loadURL(`http://127.0.0.1:5173?window=${BOT_WINDOW_QUERY}${options.botId ? `&botId=${encodeURIComponent(options.botId)}` : ''}`).catch(() => {
      // 等待失败导航 teardown 结束再加载文件，避免 ERR_ABORTED 竞态。
      setTimeout(() => {
        if (existsSync(join(__dirname, 'renderer', 'index.html'))) {
          void win.loadFile(join(__dirname, 'renderer', 'index.html'), {
            query: options.botId ? { window: BOT_WINDOW_QUERY, botId: options.botId } : { window: BOT_WINDOW_QUERY },
          }).catch(() => undefined)
        }
      }, 150)
    })
  } else {
    void win.loadFile(join(__dirname, 'renderer', 'index.html'), {
      query: options.botId ? { window: BOT_WINDOW_QUERY, botId: options.botId } : { window: BOT_WINDOW_QUERY },
    })
  }

  installWindowsBotWindowChrome(win)
  // D8：把本窗口绑定为浏览器 guest 宿主（HTML 离线包真挂载）。用文档提交后的真实
  // URL 做可信入口（bindBrowserGuestHost 内部去 hash/search 归一），避免 dev（Vite
  // dev server）/packaged（file://）手拼 URL 归一失败；重复 dom-ready 由内部去重。
  win.webContents.on('dom-ready', () => {
    if (!win.isDestroyed()) bindBrowserGuestHost(win, win.webContents.getURL())
  })
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show()
  })
  win.on('close', () => {
    hiddenByUser = true
  })
  win.on('closed', () => {
    if (botWindow === win) botWindow = null
  })
  return win
}

/** 当前 Bot 窗口（未创建/已销毁返回 null）。 */
export function getBotWindow(): BrowserWindow | null {
  return botWindow && !botWindow.isDestroyed() ? botWindow : null
}

/** 窗口是否可见且未被用户主动关闭（官方 isPromaBotWindowVisible 的本地等价物）。 */
export function isBotWindowVisible(): boolean {
  const win = getBotWindow()
  return !!win && !win.isDestroyed() && win.isVisible() && !hiddenByUser
}

/**
 * 向 Bot 窗口转发一条消息。
 *
 * @returns 窗口不存在/已销毁/渲染层未就绪时返回 false —— 调用方按"窗口未就绪"处理，
 *          不要静默丢弃事件（D3 的 IPC 层需要据此提示用户）。
 */
export function sendToBotWindow(channel: string, payload?: unknown): boolean {
  const win = getBotWindow()
  if (!win || win.isDestroyed()) return false
  try {
    win.webContents.send(channel, payload)
    return true
  } catch (error) {
    console.warn(`[Bot 窗口] 发送 ${channel} 失败:`, error)
    return false
  }
}

/** 隐藏窗口（不销毁，保留会话状态）。 */
export function hideBotWindow(): void {
  const win = getBotWindow()
  if (win?.isVisible()) {
    hiddenByUser = true
    win.hide()
  }
}

/** 销毁窗口（应用退出或 Bot 被删除时）。 */
export function destroyBotWindow(): void {
  const win = botWindow
  botWindow = null
  hiddenByUser = false
  if (win && !win.isDestroyed()) win.destroy()
}
