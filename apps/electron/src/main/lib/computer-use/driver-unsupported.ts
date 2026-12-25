/**
 * 不支持平台（Linux 等）的占位驱动
 *
 * 官方 Computer Use 只覆盖 macOS / Windows。这里不抛异常，
 * 所有方法都返回可读中文错误，保证调用方与 Agent 拿到一致的降级体验。
 */

import { COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR, buildUnsupportedPermissionStatus } from '@proma/shared'
import type { ComputerUsePermissionStatus } from '@proma/shared'
import type {
  ComputerUseDriver,
  ComputerUsePointerOperation,
  ComputerUseScreenCapture,
  ComputerUseWindowInfo,
  DriverResult,
} from './types'

function unsupported<T = void>(): DriverResult<T> {
  return { ok: false, error: COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR }
}

/** 构造一个始终返回「平台不支持」的驱动。 */
export function createUnsupportedDriver(platform: string): ComputerUseDriver {
  const status: ComputerUsePermissionStatus = buildUnsupportedPermissionStatus(platform)
  return {
    name: 'unsupported',
    isSupported: () => false,
    listWindows: (): DriverResult<ComputerUseWindowInfo[]> => unsupported(),
    focusWindow: (): DriverResult<ComputerUseWindowInfo> => unsupported(),
    moveMouse: (): DriverResult<void> => unsupported(),
    clickMouse: (_operation: ComputerUsePointerOperation): DriverResult<void> => unsupported(),
    dragMouse: (_fromX: number, _fromY: number, _toX: number, _toY: number): DriverResult<void> => unsupported(),
    scrollMouse: (_x: number, _y: number, _amount: number): DriverResult<void> => unsupported(),
    typeText: (_text: string): DriverResult<void> => unsupported(),
    pressKey: (_key: string): DriverResult<void> => unsupported(),
    captureScreen: async (): Promise<DriverResult<ComputerUseScreenCapture>> => unsupported(),
    permissionStatus: () => status,
  }
}
