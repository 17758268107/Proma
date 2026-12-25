/**
 * macOS Computer Use 权限检测的 Electron 原生回落
 *
 * Electron 主进程是 Node 运行时，没有 `bun:ffi`，无法调用
 * `AXIsProcessTrusted` / `CGPreflightScreenCaptureAccess`；此时改用
 * Electron `systemPreferences` 的原生接口判断辅助功能与屏幕录制授权，
 * 避免设置页在 macOS 上恒显示「未知」。
 */

export interface DarwinPermissionProbe {
  /** 是否已授予辅助功能（Accessibility）权限；null 表示无法判断 */
  accessibility: boolean | null
  /** 是否已授予屏幕录制权限；null 表示无法判断 */
  screenRecording: boolean | null
}

const UNKNOWN: DarwinPermissionProbe = { accessibility: null, screenRecording: null }

/** 把 Electron `getMediaAccessStatus('screen')` 的结果映射为授权布尔值。 */
export function mapMacScreenAccessStatus(status: string | null | undefined): boolean | null {
  if (status === 'granted') return true
  if (status === 'denied' || status === 'restricted' || status === 'not-determined') return false
  return null
}

/**
 * 通过 Electron `systemPreferences` 探测 macOS 权限。
 * 在非 Electron 环境（bun test / 子进程 / 模块不可用）下返回未知且不抛错。
 */
export function probeDarwinPermissionsWithElectron(): DarwinPermissionProbe {
  try {
    // 惰性 require：避免模块加载期在非 Electron 环境触发 electron 导入副作用。
    const electron = require('electron') as typeof import('electron')
    const preferences = electron?.systemPreferences
    if (!preferences) return UNKNOWN
    const accessibility = typeof preferences.isTrustedAccessibilityClient === 'function'
      ? preferences.isTrustedAccessibilityClient(false)
      : null
    const screenRecording = typeof preferences.getMediaAccessStatus === 'function'
      ? mapMacScreenAccessStatus(preferences.getMediaAccessStatus('screen'))
      : null
    return { accessibility, screenRecording }
  } catch {
    return UNKNOWN
  }
}
