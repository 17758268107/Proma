/**
 * 浏览器 guest 宿主（官方 `src/main/lib/browser-guest-host.ts` 逐字移植 · Stage D8 接线）
 *
 * 官方 slice 核对：official-62_dist_main.cjs L20251-20406（dispose /
 * bindBrowserGuestHost / createBrowserGuest / releaseBrowserGuest +
 * MOUNT_TIMEOUT + hosts WeakMap）。此前本地缺此模块，导致 `html-guest.ts`
 * 只能做成"注入接口"的死代码；D8 用 Bot 窗口的 WebContents + per-tabId
 * partition 真接线，本文件逐字移植官方三件套（仅 TS 类型化，逻辑零改动）。
 *
 * 握手协议（主↔渲染）：
 * - 主进程 createBrowserGuest → `browser:guest-mount`{sessionId,tabId,lease,partition}
 * - 渲染端建 <webview src="about:blank#<lease>" partition="<partition>">
 * - will-attach-webview 校验来源/src/partition/webpreferences 白名单后接管 prefs
 * - did-attach-webview → did-finish-load 复检 hostWebContents/分区后 resolve(guest)
 * - 释放/超时/分区不符/主窗口重加载 → dispose(reject) + `browser:guest-release`{tabId}
 */

import { app, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** guest 挂载租约（官方 lease 形状）。 */
interface GuestLease {
  tabId: string
  partition: string
  accepted: boolean
  src: string
  resolve: (guest: WebContents) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  guest?: WebContents
}

/** 单个 owner 窗口的宿主状态。 */
interface GuestHost {
  leases: Map<string, GuestLease>
  trusted: () => boolean
}

/** bindBrowserGuestHost 选项（官方 options3）。 */
export interface BrowserGuestBindOptions {
  /** guest 内 window.open 的处理：'same-page' 时在原 guest 里加载，否则一律 deny。 */
  newWindow?: 'same-page'
}

const MOUNT_TIMEOUT = 1e4
const hosts = new WeakMap<BrowserWindow, GuestHost>()

/** 释放一条租约（幂等）：reject + 通知渲染端移除 + 关闭已挂载的 guest。 */
function dispose(owner: BrowserWindow, lease: GuestLease, reason: string, notify: boolean): void {
  const host = hosts.get(owner)
  if (host?.leases.get(lease.tabId) !== lease) return
  host.leases.delete(lease.tabId)
  clearTimeout(lease.timer)
  lease.reject(new Error(reason))
  if (notify && host.trusted()) {
    try {
      owner.webContents.send('browser:guest-release', { tabId: lease.tabId })
    } catch {
      /* 窗口已不可发送：忽略 */
    }
  }
  if (lease.guest && !lease.guest.isDestroyed()) lease.guest.close({ waitForBeforeUnload: false })
}

/**
 * 绑定 owner 窗口为 guest 宿主（官方 bindBrowserGuestHost 逐字移植）。
 * 只允许"当前文档 == rendererEntryUrl（去 hash/search）"的可信渲染层挂载 webview，
 * 且 webview 的 partition/src/webpreferences 全量白名单校验，违规即 preventDefault + dispose。
 */
export function bindBrowserGuestHost(
  owner: BrowserWindow,
  rendererEntryUrl: string,
  fromPartition: (partition: string) => Session = (partition) => session.fromPartition(partition),
  options: BrowserGuestBindOptions = {},
): void {
  if (hosts.has(owner)) return
  const embedder = owner.webContents
  const documentKey = (url: string): string => {
    const parsed = new URL(url)
    parsed.hash = ''
    parsed.search = ''
    return parsed.href
  }
  const entry = documentKey(rendererEntryUrl)
  const host: GuestHost = {
    leases: new Map(),
    trusted: () => {
      if (owner.isDestroyed() || embedder.isDestroyed()) return false
      try {
        return documentKey(embedder.getURL()) === entry
      } catch {
        return false
      }
    },
  }
  hosts.set(owner, host)
  const bySrc = (src: string): GuestLease | undefined => [...host.leases.values()].find((lease) => lease.src === src)

  embedder.on('will-attach-webview', (event, webPreferences, params) => {
    const prefs = webPreferences as Record<string, unknown>
    const lease = bySrc(params.src ?? '')
    if (!host.trusted() || !lease || lease.accepted) {
      event.preventDefault()
      return
    }
    if (
      params.partition !== lease.partition
      || prefs.partition !== lease.partition
      || prefs.preload
      || params.preload
      || params.webpreferences
      || params.nodeintegration
      || params.nodeintegrationinsubframes
      || params.disablewebsecurity
      || params.plugins
      || params.blinkfeatures
      || params.disableblinkfeatures
      || params.httpreferrer
      || params.useragent
      || prefs.nodeIntegration
      || prefs.nodeIntegrationInSubFrames
      || prefs.webSecurity === false
      || prefs.sandbox === false
      || prefs.contextIsolation === false
    ) {
      event.preventDefault()
      dispose(owner, lease, '浏览器挂载参数无效，请重新打开标签页。', true)
      return
    }
    for (const key of Object.keys(prefs)) Reflect.deleteProperty(prefs, key)
    Object.assign(prefs, {
      partition: lease.partition,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      // Hidden Bot pages must keep running: a backgrounded guest is otherwise throttled to ~1 tick/second.
      backgroundThrottling: false,
      enableWebSQL: false,
      allowRunningInsecureContent: false,
      focusOnNavigation: false,
      disablePopups: lease.tabId.startsWith('html-preview-') || !params.allowpopups,
      disableDialogs: lease.tabId.startsWith('html-preview-'),
    })
    if (process.platform === 'darwin') prefs.preload = join(app.getAppPath(), 'resources/browser-guest-pinch.cjs')
    lease.accepted = true
  })

  embedder.on('did-attach-webview', (_event, guest) => {
    guest.setAudioMuted(true)
    guest.setWindowOpenHandler((details) => {
      if (options.newWindow === 'same-page' && details.url && details.url !== 'about:blank') {
        void guest.loadURL(details.url).catch(() => void 0)
      }
      return { action: 'deny' as const }
    })
    if (!host.trusted() || guest.hostWebContents !== embedder || guest.getType() !== 'webview') {
      guest.close()
      return
    }
    const timer = setTimeout(() => {
      if (!guest.isDestroyed()) guest.close()
    }, MOUNT_TIMEOUT)
    guest.once('destroyed', () => clearTimeout(timer))
    const ready = (): void => {
      guest.removeListener('did-finish-load', ready)
      guest.removeListener('did-navigate-in-page', ready)
      clearTimeout(timer)
      const lease = bySrc(guest.getURL())
      if (!host.trusted() || !lease?.accepted || lease.guest) {
        guest.close()
        return
      }
      if (guest.session !== fromPartition(lease.partition)) {
        dispose(owner, lease, '浏览器存储分区不匹配，请重新打开标签页。', true)
        guest.close()
        return
      }
      clearTimeout(lease.timer)
      lease.guest = guest
      guest.once('destroyed', () => dispose(owner, lease, '浏览器标签页已关闭。', true))
      lease.resolve(guest)
    }
    guest.once('did-finish-load', ready)
    guest.once('did-navigate-in-page', ready)
    if (bySrc(guest.getURL()) && !guest.isLoadingMainFrame()) ready()
  })

  const reset = (): void => {
    for (const lease of host.leases.values()) dispose(owner, lease, '主窗口已重新加载或关闭，请重新打开浏览器。', false)
  }
  embedder.on('did-start-navigation', (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) reset()
  })
  embedder.on('render-process-gone', reset)
  embedder.once('destroyed', reset)
  owner.once('closed', () => {
    reset()
    hosts.delete(owner)
  })
}

/**
 * 在 owner 窗口内挂载一个隔离 guest（官方 createBrowserGuest 逐字移植）。
 * 需要宿主已绑定且可信、tabId 未占用；发送挂载请求后等渲染端把 webview 挂上，
 * 超时/未送达/分区不符即 reject。返回真正 attach 完成的 guest WebContents。
 */
export async function createBrowserGuest(owner: BrowserWindow, sessionId: string, tabId: string, partition: string): Promise<WebContents> {
  const host = hosts.get(owner)
  if (!host?.trusted() || !partition || !sessionId || !tabId || host.leases.has(tabId)) {
    throw new Error('浏览器无法挂载到当前窗口，请重新打开标签页。')
  }
  const token = randomUUID()
  return new Promise<WebContents>((resolve, reject) => {
    const lease: GuestLease = {
      tabId,
      partition,
      accepted: false,
      src: `about:blank#${token}`,
      resolve,
      reject,
      timer: setTimeout(() => dispose(owner, lease, '浏览器标签挂载超时，请重新打开标签页。', true), MOUNT_TIMEOUT),
    }
    host.leases.set(tabId, lease)
    try {
      owner.webContents.send('browser:guest-mount', { sessionId, tabId, lease: token, partition })
    } catch {
      dispose(owner, lease, '浏览器挂载请求未送达，请重新打开标签页。', false)
    }
  })
}

/** 释放 tabId 对应的 guest（官方 releaseBrowserGuest；幂等）。 */
export function releaseBrowserGuest(owner: BrowserWindow, tabId: string): void {
  const lease = hosts.get(owner)?.leases.get(tabId)
  if (lease) dispose(owner, lease, '浏览器标签页已释放。', true)
}
