/**
 * Computer Use 驱动分发入口
 *
 * 按 `process.platform` 选择平台驱动；Linux 等不支持平台返回占位驱动，
 * 调用方拿到清晰中文错误而不是崩溃。
 *
 * **惰性 require**：平台驱动模块（含 FFI 绑定）只在首次取用驱动时加载，
 * 因此 import 本模块不会触发任何 dlopen。
 */

import { isComputerUsePlatformSupported, normalizeComputerUsePlatform } from '@proma/shared'
import { createUnsupportedDriver } from './driver-unsupported'
import type { ComputerUseDriver } from './types'

let cachedDriver: ComputerUseDriver | null = null

/** 当前平台的规范化标识。 */
export function currentComputerUsePlatform(): ReturnType<typeof normalizeComputerUsePlatform> {
  return normalizeComputerUsePlatform(process.platform)
}

/** 获取当前平台驱动（首次调用时解析并缓存）。 */
export function getComputerUseDriver(): ComputerUseDriver {
  if (cachedDriver) return cachedDriver
  const platform = normalizeComputerUsePlatform(process.platform)
  if (!isComputerUsePlatformSupported(platform)) {
    cachedDriver = createUnsupportedDriver(process.platform)
    return cachedDriver
  }
  try {
    if (platform === 'win32') {
      // 惰性 require：避免 import 期触发 user32.dll 的 dlopen
      const module = require('./driver-win32') as { win32Driver: ComputerUseDriver }
      cachedDriver = module.win32Driver
      return cachedDriver
    }
    const module = require('./driver-darwin') as { darwinDriver: ComputerUseDriver }
    cachedDriver = module.darwinDriver
    return cachedDriver
  } catch (error) {
    console.warn('[Computer Use] 平台驱动加载失败，已降级为不可用:', error)
    cachedDriver = createUnsupportedDriver(process.platform)
    return cachedDriver
  }
}

/** 仅供测试与诊断：重置驱动缓存。 */
export function resetComputerUseDriverForTest(): void {
  cachedDriver = null
}
