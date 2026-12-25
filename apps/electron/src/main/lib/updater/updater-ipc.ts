/**
 * 自动更新 IPC 处理器
 *
 * 注册更新相关的 IPC 通道，供渲染进程调用。
 */

import { ipcMain } from 'electron'
import { UPDATER_IPC_CHANNELS } from './updater-types'
import type { UpdateStatus } from './updater-types'
import {
  cancelIdleInstall,
  checkForUpdates,
  getUpdateStatus,
  installWhenIdle,
  notifyWakeOrNetworkRecovered,
} from './auto-updater'

/** 注册更新 IPC 处理器 */
export function registerUpdaterIpc(): void {
  console.log('[更新 IPC] 正在注册更新 IPC 处理器...')

  ipcMain.handle(
    UPDATER_IPC_CHANNELS.CHECK_FOR_UPDATES,
    async (): Promise<void> => {
      await checkForUpdates()
    }
  )

  ipcMain.handle(
    UPDATER_IPC_CHANNELS.GET_STATUS,
    async (): Promise<UpdateStatus> => {
      return getUpdateStatus()
    }
  )

  ipcMain.handle(
    UPDATER_IPC_CHANNELS.INSTALL_WHEN_IDLE,
    (): boolean => {
      return installWhenIdle()
    }
  )

  ipcMain.handle(
    UPDATER_IPC_CHANNELS.CANCEL_IDLE_INSTALL,
    (): void => {
      cancelIdleInstall()
    }
  )

  // 网络恢复通知：由渲染进程的 online 事件转发，主进程按频率守卫决定是否检查。
  ipcMain.handle(
    UPDATER_IPC_CHANNELS.NOTIFY_NETWORK_ONLINE,
    (): void => {
      notifyWakeOrNetworkRecovered('online')
    }
  )

  console.log('[更新 IPC] 更新 IPC 处理器注册完成')
}
