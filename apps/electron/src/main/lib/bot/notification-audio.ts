/**
 * 来信提示音（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/notification-audio.ts`（stageD 有切片，结构全量移植）。
 * 用隐藏 WebContentsView 加载渲染层 `bot-sounds/player.html` 播提示音
 * （30s 闲置回收、will-navigate 拒绝、setWindowOpenHandler deny）。
 *
 * 本地差异（核心 + 桩）：
 * - 官方音色映射在 `bot-notice-sound.ts`（未随 slice 提供）；本地按已确认存在的
 *   settings 字段接线：`notificationSoundEnabled=false → null`（注释见官方
 *   notification-center：音色开关与 notificationsEnabled 平行）；音色 id 走
 *   `notificationSounds.taskComplete`，映射到 `<bot-sounds>/<id>.mp3` 本地文件。
 * - 本地 renderer 尚无 bot-sounds 目录（已核实 src/renderer 下无 public/bot-sounds）
 *   → 首次缺文件时告警一次并静默降级（TODO(D8)：渲染层落 bot-sounds/player.html
 *   与音色文件后自动生效）。不接任何云端音色。
 */

import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { app, WebContentsView } from 'electron'
import { getIsQuitting } from '../app-lifecycle'
import { getSettings } from '../settings-service'

interface AudioHost {
  view: WebContentsView
  ready: Promise<void>
}

let host: AudioHost | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
let warnedMissing = false

/** 释放播放宿主（幂等；will-quit 自动触发）。 */
function releaseHost(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = undefined
  const current = host
  host = undefined
  app.removeListener('will-quit', releaseHost)
  if (current && !current.view.webContents.isDestroyed()) current.view.webContents.close()
}

/** 取（或懒建）播放宿主。 */
function getHost(): AudioHost {
  if (host && !host.view.webContents.isDestroyed()) return host
  releaseHost()
  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  const contents = view.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  const root = app.isPackaged ? join(__dirname, 'renderer') : join(__dirname, '../src/renderer/public')
  host = { view, ready: contents.loadFile(join(root, 'bot-sounds', 'player.html')) }
  app.once('will-quit', releaseHost)
  return host
}

/** 音色目录根（与 getHost 同源）。 */
function soundRoot(): string {
  return app.isPackaged ? join(__dirname, 'renderer') : join(__dirname, '../src/renderer/public', 'bot-sounds')
}

/** 本地音色文件解析（bot-notice-sound 的本地替身，见文件头差异说明）。 */
export function getBotNoticeSoundFile(): string | null {
  const settings = getSettings()
  if (settings.notificationSoundEnabled === false) return null
  const soundId = settings.notificationSounds?.taskComplete
  if (soundId === 'none') return null
  const name = typeof soundId === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(soundId) ? soundId : 'notify'
  const file = join(soundRoot(), `${name}.mp3`)
  if (!existsSync(file)) return null
  return new URL(`file:///${file.replaceAll('\\', '/')}`).toString()
}

/** 播放来信提示音（fire-and-forget；任何失败只 warn）。 */
export function playBotNoticeSound(): void {
  if (!app.isReady() || getIsQuitting()) return
  void (async () => {
    const file = getBotNoticeSoundFile()
    if (!file) {
      if (!warnedMissing && getSettings().notificationSoundEnabled !== false) {
        warnedMissing = true
        console.warn('[Proma Bot] 提示音资源未配置：本地 renderer 缺少 bot-sounds 目录，音色静默降级（D8 落资源后自动生效）。')
      }
      return
    }
    const current = getHost()
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(releaseHost, 30_000)
    try {
      await current.ready
    } catch (error) {
      if (current === host) releaseHost()
      throw error
    }
    if (host !== current || getIsQuitting() || current.view.webContents.isDestroyed()) return
    await current.view.webContents.executeJavaScript(`new Audio(${JSON.stringify(file)}).play()`)
  })().catch((error) => console.warn('[Proma Bot] Notification audio unavailable:', error))
}
