/**
 * Bot 通知中心装配（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/notification-center.ts`（stageD 有切片，
 * 结构全量移植）。官方云耦合三处按用户决定 #2 本地化：
 * - getAuthState/getCloudSessionRevision → 本地恒 owner=LOCAL_BOT_OWNER、
 *   revision=0（notification-state 的 current() 比对因此只比 owner）；
 * - getAccountDataRoot(root, owner)/bots → 本地 getBotsOwnerDir(owner)
 *   （D1 config-paths 已落盘）；
 * - getPromaBotWindowView/openPromaBotWindow → 本地 bot-chat-window 的
 *   getBotWindow/openBotWindow；
 * - broadcastToMainWindows(BOT_IPC.noticeChanged) → 本地无主窗口广播模块，
 *   由装配方注入 broadcast()（主窗口 store 在 D8 提供；缺省只发 Bot 窗口）。
 * 系统横幅用 Electron `Notification`（本地能力）；lifetime 用 app will-quit
 * 的 AbortController（替代官方云会话 signal）。IPC 注册不在本文件（D8）。
 */

import { app, Notification } from 'electron'
import { getSettings } from '../settings-service'
import { getBotsOwnerDir } from '../config-paths'
import { LOCAL_BOT_OWNER } from './bot-quota'
import { getBotWindow, openBotWindow, sendToBotWindow } from './bot-chat-window'
import { createNoticeState, type NoticeState } from './notification-state'
import { playBotNoticeSound } from './notification-audio'

/** 通知变更推送 channel（官方 BOT_IPC.noticeChanged，与 types/bot/ipc.ts BOT_NOTICE_IPC.changed 同步）。 */
export const NOTICE_CHANGED_CHANNEL = 'proma-bot:notice-changed'
/** 横幅点击跳转就绪 channel（官方 BOT_IPC.noticeTarget，与 BOT_NOTICE_IPC.target 同步）。 */
export const NOTICE_TARGET_CHANNEL = 'proma-bot:notice-target'

/** 本地 app 生命周期 signal（官方 getCloudSessionSignal 的本地等价物）。 */
const lifetime = new AbortController()
app.once('will-quit', () => lifetime.abort())

/** 装配所需注入面（与官方参数同名：playSound/store/tasks）。 */
export interface NotificationCenterDeps {
  playSound?: () => void
  /** bot-store：get(owner, botId) → { name }（抛错视为 Bot 不存在） */
  store: { get: (owner: string, botId: string) => { name: string } }
  /** 活动工作集：pendingReportEvents 缺省视为空集 */
  tasks: { workingSet: (owner: string, botId: string) => { pendingReportEvents?: () => Set<string> } }
  /** 主窗口广播（D8 注入；缺省只发 Bot 窗口） */
  broadcast?: (channel: string) => void
}

/** 建 Bot 通知中心（官方 createBotNotificationCenter 的本地装配）。 */
export function createBotNotificationCenter(deps: NotificationCenterDeps): NoticeState {
  return createNoticeState({
    session() {
      const settings = getSettings()
      return {
        ownerId: LOCAL_BOT_OWNER,
        revision: 0,
        // notifications 只控制"发不发提醒"；音色开关关掉走 getBotNoticeSoundFile()=null
        // 实际静音。两个开关平行，改 settings 结构时需同步检查（官方注释保留）。
        notifications: settings.notificationsEnabled === true,
      }
    },
    directory: (owner) => getBotsOwnerDir(owner),
    botName: (owner, id) => deps.store.get(owner, id).name,
    pendingReportEvents: (owner, id) => deps.tasks.workingSet(owner, id).pendingReportEvents?.() ?? new Set(),
    windowView() {
      const win = getBotWindow()
      if (!win) return null
      return { focused: win.isFocused(), document: win.webContents.getURL() }
    },
    playSound: deps.playSound ?? playBotNoticeSound,
    banner(title, body, click) {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title, body, silent: true })
      const dismiss = () => notification.close()
      const forget = () => lifetime.signal.removeEventListener('abort', dismiss)
      notification.once('click', () => {
        forget()
        click()
      })
      notification.once('close', forget)
      notification.once('failed', (_event, reason) => {
        forget()
        console.warn('[Proma Bot] 系统拒绝或未能投递横幅，可在「Proma Bot 设置」中测试系统通知：', reason)
      })
      lifetime.signal.addEventListener('abort', dismiss, { once: true })
      try {
        notification.show()
      } catch (error) {
        forget()
        throw error
      }
    },
    open: () => Promise.resolve(openBotWindow()),
    changed() {
      deps.broadcast?.(NOTICE_CHANGED_CHANNEL)
      sendToBotWindow(NOTICE_CHANGED_CHANNEL)
    },
    targetReady: () => sendToBotWindow(NOTICE_TARGET_CHANNEL),
  })
}
