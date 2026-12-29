/**
 * HTML 离线包预览宿主（Stage D8 强行移植 · 官方逐字接线）
 *
 * 官方 slice：`src/main/lib/bot/html-guest.ts`（openBotHtmlGuest/closeBotHtmlGuest）
 * + `src/main/lib/html-preview-guest.ts`（installHtmlGrantGuards）+
 * `src/main/lib/browser-guest-host.ts`（createBrowserGuest/releaseBrowserGuest，
 * 见本地同名文件）。此前本地把宿主做成注入接口 BotHtmlGuestHost 且从未接线（死代码）；
 * D8 用 bot-chat-window 的窗口 WebContents（webviewTag + bindBrowserGuestHost）
 * 真接线后，本文件直接调用官方三件套，installHtmlGrantGuards 逐字移植。
 *
 * proma-file 已在 app ready 前 registerSchemesAsPrivileged（standard/secure/
 * supportFetchAPI），故 per-tabId session.protocol.handle 生效，越权请求（含子帧）
 * 由 webRequest.onBeforeRequest 拦截。
 */

import { randomUUID } from 'node:crypto'
import { session, type BrowserWindow, type Session, type WebContents } from 'electron'
import { createBotHtmlGrant, type BotHtmlGrant } from './html-grant'
import type { HtmlPackage } from './html-package'
import { createBrowserGuest, releaseBrowserGuest } from '../browser-guest-host'

interface ActiveGuest {
  lease: string
  close: () => void
}

const active = new WeakMap<BrowserWindow, ActiveGuest>()

/** 关闭该窗口当前活跃的 HTML 预览（若 lease 匹配）。 */
export function closeBotHtmlGuest(owner: BrowserWindow, lease: string): void {
  const current = active.get(owner)
  if (current?.lease === lease) current.close()
}

/**
 * 在 partition 上安装离线包授权护栏（官方 installHtmlGrantGuards 逐字移植）。
 * 全禁下载/权限/设备/屏幕共享；proma-file 交给 grant.serve 逐请求复检；
 * onBeforeRequest 只放行主帧 bootstrap + 授权包资源 + 非子帧的 data:/blob:。
 */
export function installHtmlGrantGuards(guestSession: Session, grant: BotHtmlGrant): { url: string; dispose: () => void } {
  const denyDownload = (event: { preventDefault: () => void }): void => event.preventDefault()
  guestSession.on('will-download', denyDownload)
  guestSession.setPermissionCheckHandler(() => false)
  guestSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  guestSession.setDevicePermissionHandler(() => false)
  guestSession.setDisplayMediaRequestHandler((_request, callback) => callback({}))
  guestSession.protocol.handle('proma-file', grant.serve as (request: Request) => Response)
  guestSession.webRequest.onBeforeRequest((request, done) => {
    const bootstrap = request.url === 'about:blank' || request.url.startsWith('about:blank#')
    const permitted = request.resourceType === 'mainFrame'
      ? bootstrap || request.url.split('#')[0] === grant.url
      : request.resourceType !== 'subFrame' && (grant.owns(request.url) || /^(data|blob):/.test(request.url))
    done({ cancel: !permitted })
  })
  return {
    url: grant.url,
    dispose() {
      guestSession.protocol.unhandle('proma-file')
      guestSession.webRequest.onBeforeRequest(null)
      guestSession.removeListener('will-download', denyDownload)
      void guestSession.clearStorageData().catch(() => { /* 清理失败忽略 */ })
    },
  }
}

/**
 * 打开一次性 HTML 预览（官方 openBotHtmlGuest 逐字移植；去掉注入接口，直连真实宿主）。
 * load 由调用方给出（`() => htmlPackageStore.htmlPreview(botId, itemId)()`）；
 * authorized 每次 serve 前复检（lease/signal/窗口存活/条目未换）。
 */
export async function openBotHtmlGuest(
  owner: BrowserWindow,
  lease: string,
  load: () => Promise<HtmlPackage>,
  authorized: () => boolean,
  signal: AbortSignal,
): Promise<{ tabId: string }> {
  signal.throwIfAborted()
  active.get(owner)?.close()
  const tabId = `html-preview-${randomUUID()}`
  let closed = false
  const permitted = () => !closed && !signal.aborted && !owner.isDestroyed() && authorized()
  let guards: { url: string; dispose: () => void } | undefined

  const close = () => {
    if (closed) return
    closed = true
    active.delete(owner)
    signal.removeEventListener('abort', close)
    releaseBrowserGuest(owner, tabId)
    guards?.dispose()
  }
  active.set(owner, { lease, close })
  signal.addEventListener('abort', close, { once: true })

  try {
    const files = await load()
    if (!permitted()) throw new Error('文件授权已失效。')
    const partition = session.fromPartition(tabId, { cache: false })
    guards = installHtmlGrantGuards(partition, createBotHtmlGrant(files, permitted))
    partition.enableNetworkEmulation({ offline: true })
    const guest: WebContents = await createBrowserGuest(owner, lease, tabId, tabId)
    guest.once('destroyed', close)
    guest.once('render-process-gone', close)
    if (!permitted()) throw new Error('文件授权已失效。')
    guest.setWindowOpenHandler(() => ({ action: 'deny' as const }))
    guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    guest.on('will-frame-navigate', (event) => event.preventDefault())
    guest.on('will-redirect', (event) => event.preventDefault())
    await guest.loadURL(guards.url)
    if (!permitted()) throw new Error('文件授权已失效。')
    return { tabId }
  } catch (error) {
    close()
    throw error
  }
}
