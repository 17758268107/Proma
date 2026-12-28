/**
 * Google AI Ultra OAuth 登录与刷新服务
 *
 * Pi SDK 的 google-ai-ultra provider 使用 Google OAuth 授权码流程 + PKCE + DPoP（RFC 9449），
 * 模型请求本身使用普通 Bearer access token，DPoP 仅用于 token 端点（登录与 refresh）。
 *
 * Google 对每个应用的 OAuth client 单独审批，pi-ai 不内置 clientId/clientSecret，
 * 因此这里由用户在设置中填入自己注册的 Google OAuth Desktop 客户端凭据（或环境变量覆盖）。
 *
 * 注意：本模块会被主进程与独立 Agent runtime（utility process）同时加载，
 * 顶层不得 import electron 的窗口/dialog API；仅在 login 交互时惰性 require('electron')。
 */

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import type { BrowserWindow as BrowserWindowType } from 'electron'
import type { GoogleAiUltraOAuthCredentials } from '@proma/shared'
import { getSettingsPath } from './config-paths'

const require = createRequire(__filename)

export interface GoogleAiUltraClientConfig {
  clientId: string
  clientSecret: string
}

/** 读取 Google OAuth client 配置：settings.json 优先，环境变量兜底。 */
export function resolveGoogleAiUltraClientConfig(): GoogleAiUltraClientConfig | null {
  try {
    const raw = JSON.parse(readFileSync(getSettingsPath(), 'utf-8')) as {
      googleAiUltraOAuth?: { clientId?: unknown; clientSecret?: unknown }
    }
    const clientId = typeof raw.googleAiUltraOAuth?.clientId === 'string' ? raw.googleAiUltraOAuth.clientId.trim() : ''
    const clientSecret = typeof raw.googleAiUltraOAuth?.clientSecret === 'string' ? raw.googleAiUltraOAuth.clientSecret.trim() : ''
    if (clientId && clientSecret) return { clientId, clientSecret }
  } catch {
    // settings.json 不存在或损坏时继续走环境变量兜底
  }

  const envId = process.env.GOOGLE_AI_ULTRA_CLIENT_ID?.trim() ?? ''
  const envSecret = process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim() ?? ''
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret }
  return null
}

type OAuthProviderLike = {
  auth: {
    oauth?: {
      login: (interaction: Record<string, unknown>) => Promise<Record<string, unknown>>
      refresh: (credential: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>
    }
  }
}

async function loadOAuth(client: GoogleAiUltraClientConfig) {
  const mod = await import('@earendil-works/pi-ai/providers/google-ai-ultra')
  const provider = (mod as unknown as {
    googleAiUltraProvider: (c: GoogleAiUltraClientConfig) => OAuthProviderLike
  }).googleAiUltraProvider(client)
  if (!provider.auth.oauth) {
    throw new Error('pi-ai google-ai-ultra provider 未提供 OAuth 能力')
  }
  return provider.auth.oauth
}

function toSharedCredentials(credential: Record<string, unknown>): GoogleAiUltraOAuthCredentials {
  const access = typeof credential.access === 'string' ? credential.access : ''
  const refresh = typeof credential.refresh === 'string' ? credential.refresh : ''
  const expires = typeof credential.expires === 'number' ? credential.expires : 0
  if (!access || !refresh || !expires) {
    throw new Error('Google AI Ultra OAuth 返回的凭据不完整')
  }
  return {
    access,
    refresh,
    expires,
    dpopKey: (credential.dpopKey as Record<string, string> | undefined) ?? undefined,
    dpopNonce: typeof credential.dpopNonce === 'string' ? credential.dpopNonce : undefined,
  }
}

/**
 * 使用 SDK 原生 refresh（内置 DPoP nonce 处理与时钟偏移重试）刷新凭据。
 */
export async function refreshGoogleAiUltraOAuth(
  credentials: GoogleAiUltraOAuthCredentials,
): Promise<GoogleAiUltraOAuthCredentials> {
  const client = resolveGoogleAiUltraClientConfig()
  if (!client) {
    throw new Error('未配置 Google OAuth 客户端凭据（Google AI Ultra Client ID / Secret），无法刷新登录状态')
  }
  const oauth = await loadOAuth(client)
  const refreshed = await oauth.refresh(
    { type: 'oauth', ...credentials },
    AbortSignal.timeout(30_000),
  )
  return toSharedCredentials(refreshed)
}

let activeLoginController: AbortController | null = null

/** 取消进行中的 Google AI Ultra OAuth 登录。 */
export function cancelGoogleAiUltraOAuthLogin(): void {
  activeLoginController?.abort()
  activeLoginController = null
}

/** 在独立小窗口中收集手动回调 URL / 授权码；signal abort 时自动关闭并 reject。 */
function promptManualInput(
  options: { message?: string; placeholder?: string; signal?: AbortSignal },
  authUrl: string | undefined,
  parentWindow: BrowserWindowType | undefined,
): Promise<string> {
  const { BrowserWindow, ipcMain } = require('electron') as typeof import('electron')
  const replyChannel = `google-ai-ultra-oauth-prompt:${Date.now()}:${Math.random().toString(36).slice(2)}`

  return new Promise<string>((resolve, reject) => {
    let settled = false
    let win: BrowserWindowType | undefined

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }

    const cleanup = () => {
      ipcMain.removeAllListeners(replyChannel)
      options.signal?.removeEventListener('abort', onAbort)
      if (win && !win.isDestroyed()) win.destroy()
    }

    const onAbort = () => {
      finish(() => reject(new Error('OAuth prompt aborted')))
    }

    if (options.signal?.aborted) {
      onAbort()
      return
    }

    ipcMain.on(replyChannel, (_event, value: unknown) => {
      if (value === null) {
        finish(() => reject(new Error('cancelled')))
      } else {
        const text = String(value ?? '').trim()
        if (!text) return
        finish(() => resolve(text))
      }
    })

    options.signal?.addEventListener('abort', onAbort, { once: true })

    win = new BrowserWindow({
      width: 540,
      height: 360,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      alwaysOnTop: true,
      title: 'Google AI Ultra 登录',
      ...(parentWindow && !parentWindow.isDestroyed() ? { parent: parentWindow } : {}),
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
      },
    })
    win.on('closed', () => {
      finish(() => reject(new Error('cancelled')))
    })

    const safeUrl = authUrl ? JSON.stringify(authUrl) : 'null'
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Google AI Ultra 登录</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:20px;color:#222;background:#fafafa;font-size:14px}
h3{margin:0 0 10px;font-size:15px}
p{margin:8px 0;line-height:1.5;color:#444}
input{width:100%;box-sizing:border-box;padding:9px 10px;margin:10px 0;border:1px solid #ccc;border-radius:6px;font-size:13px}
button{padding:8px 14px;border-radius:6px;border:1px solid #ccc;background:#fff;cursor:pointer;margin-right:8px;font-size:13px}
button.primary{background:#1a73e8;color:#fff;border-color:#1a73e8}
.actions{margin-top:12px;display:flex;justify-content:space-between}
</style></head>
<body>
<h3>Google AI Ultra 订阅授权</h3>
<p>已尝试在默认浏览器打开 Google 登录页。完成授权后本窗口会自动关闭。</p>
<p>若浏览器未自动打开或授权在其他设备完成，请复制最终跳转的完整回调地址粘贴到下方：</p>
<input id="code" placeholder=${JSON.stringify(options.placeholder || '粘贴回调 URL（含 code=...）或授权码')} autofocus />
<div class="actions">
  <button id="open">在浏览器打开登录页</button>
  <div>
    <button id="cancel">取消</button>
    <button id="ok" class="primary">确认提交</button>
  </div>
</div>
<script>
const { ipcRenderer, shell } = require('electron');
const url = ${safeUrl};
const input = document.getElementById('code');
document.getElementById('open').onclick = () => { if (url) shell.openExternal(url); };
document.getElementById('cancel').onclick = () => ipcRenderer.send(${JSON.stringify(replyChannel)}, null);
const submit = () => { if (input.value.trim()) ipcRenderer.send(${JSON.stringify(replyChannel)}, input.value.trim()); };
document.getElementById('ok').onclick = submit;
input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
</script></body></html>`
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  })
}

/**
 * 发起 Google AI Ultra OAuth 登录，返回完整凭据（含 DPoP 密钥对）。
 * 用户取消时返回 null。
 */
export async function loginGoogleAiUltraOAuth(
  client: GoogleAiUltraClientConfig,
  parentWindow?: BrowserWindowType,
): Promise<GoogleAiUltraOAuthCredentials | null> {
  cancelGoogleAiUltraOAuthLogin()
  const controller = new AbortController()
  activeLoginController = controller

  try {
    const oauth = await loadOAuth(client)
    let authUrl: string | undefined

    const interaction = {
      signal: controller.signal,
      notify: (event: { type: string; url?: string; message?: string }) => {
        if (event.type === 'auth_url' && event.url) {
          authUrl = event.url
          void (require('electron') as typeof import('electron')).shell.openExternal(event.url)
        }
      },
      prompt: (options: { type: string; message?: string; placeholder?: string; signal?: AbortSignal }) => {
        return promptManualInput(options, authUrl, parentWindow)
      },
    }

    const credential = await oauth.login(interaction)
    if (controller.signal.aborted) return null
    return toSharedCredentials(credential)
  } catch (error) {
    if (controller.signal.aborted) return null
    const message = error instanceof Error ? error.message : String(error)
    if (message === 'cancelled' || /abort/i.test(message)) return null
    throw error
  } finally {
    if (activeLoginController === controller) activeLoginController = null
  }
}
