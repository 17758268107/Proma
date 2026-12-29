/**
 * 系统横幅自检（Stage D 强行移植 · 对齐官方 BOT_IPC.testBanner / openBannerSettings）
 *
 * 官方 slice：`src/main/lib/bot/banner-diagnostic.ts`（main.cjs L76272）。
 * 语义逐条照搬：
 * - 同一时刻只允许一条测试横幅在飞（pending 复用）；
 * - 系统不支持通知直接回 `{status:'unavailable'}`；
 * - `show` 事件 = 已送达，`failed` 事件带 reason，3.5s 内两者都没来 = `unconfirmed`
 *   （macOS/Windows 上 show 有时不触发，不能当成失败）；
 * - 打开系统通知设置：macOS 走 notifications 面板（打包态用 bundle id，
 *   开发态用 com.github.Electron），Windows 走 ms-settings:notifications。
 * 本地无云账号，因此没有 owner/套餐校验；调用闸门只看通用设置里的
 * `notificationsEnabled`（由 bot-ipc.ts 检查，与官方一致）。
 */

import { app, Notification, shell } from 'electron'
import { randomUUID } from 'node:crypto'

/** 测试横幅的结果（官方 testBotSystemBanner 的返回）。 */
export type BotBannerTestResult =
  | { status: 'delivered' }
  | { status: 'unconfirmed' }
  | { status: 'unavailable' }
  | { status: 'failed'; reason?: string }

/** 在飞的测试横幅（官方 pending）。 */
let pending: Promise<BotBannerTestResult> | undefined

/** 发一条系统横幅测试消息，回执是否真的送达。 */
export function testBotSystemBanner(): Promise<BotBannerTestResult> {
  if (pending) return pending
  if (!Notification.isSupported()) return Promise.resolve({ status: 'unavailable' })
  const notification = new Notification({
    id: `proma-bot-test-${randomUUID()}`,
    title: 'Proma Bot',
    body: '系统横幅测试：如果能看到这条消息，通知已送达。',
    silent: true,
  })
  pending = new Promise<BotBannerTestResult>((resolve) => {
    const finish = (result: BotBannerTestResult): void => {
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => finish({ status: 'unconfirmed' }), 3500)
    notification.once('failed', (_event, reason) => finish({ status: 'failed', reason }))
    notification.once('show', () => finish({ status: 'delivered' }))
    notification.show()
  }).finally(() => {
    pending = undefined
  })
  return pending
}

/** 打开操作系统通知设置（Linux 无对应面板，按官方做法静默不动作）。 */
export async function openBotNotificationSettings(): Promise<void> {
  if (process.platform === 'darwin') {
    const bundle = app.isPackaged ? 'cool.proma.app' : 'com.github.Electron'
    await shell.openExternal(`x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${bundle}`)
  } else if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:notifications')
  }
}
