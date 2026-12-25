/**
 * Computer Use 主进程服务
 *
 * 把驱动、限流器、急停控制器、审计、经验存储与悬浮预览窗组装成一条执行链，
 * 对 Agent 工具层暴露单一入口 `executeComputerUseTool`。
 *
 * **import 无副作用**：Electron API 与悬浮窗模块都在首次使用时惰性取得，
 * 因此在纯 Bun 进程里 import 本模块也不会崩溃（只是所有能力降级为可读错误）。
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS,
  COMPUTER_USE_DEFAULT_MAX_ACTIONS,
  COMPUTER_USE_MAX_ACTIONS_RANGE,
  COMPUTER_USE_ACTION_INTERVAL_RANGE,
  isComputerUseSideEffectAction,
  validateComputerUseToolInput,
} from '@proma/shared'
import type {
  ComputerUseAuditInput,
  ComputerUsePreviewState,
  ComputerUseStatusSnapshot,
} from '@proma/shared'
import { getComputerUseAuditPath, getComputerUseDir, getComputerUseExperiencesPath, getComputerUseScreenshotsDir } from '../config-paths'
import { getSettings } from '../settings-service'
import type { ComputerUseSettings } from '../../../types'
import { appendComputerUseAudit, computeComputerUseTextFingerprint } from './audit'
import { getElectronRuntime } from './capture'
import { ComputerUseExperienceStore } from './experience-store'
import { executeComputerUseResolvedAction } from './executor'
import type { ComputerUseDisplayInfo, ComputerUseExecutorContext } from './executor'
import { currentComputerUsePlatform, getComputerUseDriver } from './index'
import { ComputerUseRateLimiter } from './rate-limiter'
import { ComputerUseStopController } from './stop-state'
import type { ComputerUseStopSource } from './stop-state'
import type { ComputerUseActionOutcome } from './types'

/** 悬浮窗里截图的显示宽度（降采样，避免大图撑爆 IPC）。 */
const PREVIEW_IMAGE_WIDTH = 300
/** 急停后悬浮窗的停留时长（毫秒），让用户看到「已停止」。 */
const PREVIEW_STOP_CLOSE_DELAY_MS = 1500
/** 判定「正在使用」的活跃窗口（毫秒）。 */
const COMPUTER_USE_ACTIVE_WINDOW_MS = 60_000

// ===== 模块级状态 =====

let experienceStore: ComputerUseExperienceStore | null = null
let stopController: ComputerUseStopController | null = null
let limiter: ComputerUseRateLimiter | null = null
let limiterKey = ''
let lastActivityAt: number | null = null
let lastKnownEnabled: boolean | null = null
let previewGeneration = 0
let previewCloseTimer: ReturnType<typeof setTimeout> | null = null

/** 悬浮预览窗模块的最小契约（惰性 require，避免 import 期加载 Electron）。 */
interface ComputerUsePreviewModule {
  showComputerUsePreview(state: ComputerUsePreviewState): void
  closeComputerUsePreview(): void
  isComputerUsePreviewOpen(): boolean
}

let previewModule: ComputerUsePreviewModule | null | undefined

function getPreviewModule(): ComputerUsePreviewModule | null {
  if (previewModule !== undefined) return previewModule
  try {
    const loaded = require('../../computer-use-preview-window') as ComputerUsePreviewModule
    previewModule = loaded
    return loaded
  } catch (error) {
    console.warn('[Computer Use] 悬浮预览窗模块不可用，已跳过实时预览:', error)
    previewModule = null
    return null
  }
}

function getExperienceStore(): ComputerUseExperienceStore {
  if (!experienceStore) {
    experienceStore = new ComputerUseExperienceStore({ filePath: getComputerUseExperiencesPath() })
  }
  return experienceStore
}

function getStopController(): ComputerUseStopController {
  if (!stopController) {
    stopController = new ComputerUseStopController()
  }
  return stopController
}

/** 按当前限流参数取用（必要时重建）限流器。 */
function ensureLimiter(maxActions: number, intervalMs: number): ComputerUseRateLimiter {
  const key = `${maxActions}|${intervalMs}`
  if (!limiter || limiterKey !== key) {
    limiter = new ComputerUseRateLimiter({ maxActions, intervalMs })
    limiterKey = key
  }
  return limiter
}

function resetLimiter(): void {
  limiter?.reset()
}

// ===== 悬浮窗 =====

function updatePreviewState(state: ComputerUsePreviewState): void {
  const module = getPreviewModule()
  if (!module) return
  try {
    module.showComputerUsePreview(state)
    if (state.stopped) {
      // 急停后停留一小会儿再销毁，让用户看到「已停止」
      const generation = ++previewGeneration
      if (previewCloseTimer) clearTimeout(previewCloseTimer)
      previewCloseTimer = setTimeout(() => {
        previewCloseTimer = null
        if (generation === previewGeneration) {
          try {
            module.closeComputerUsePreview()
          } catch (error) {
            console.warn('[Computer Use] 关闭悬浮预览窗失败:', error)
          }
        }
      }, PREVIEW_STOP_CLOSE_DELAY_MS)
    }
  } catch (error) {
    console.warn('[Computer Use] 更新悬浮预览窗失败:', error)
  }
}

function closeComputerUsePreview(): void {
  previewGeneration += 1
  if (previewCloseTimer) {
    clearTimeout(previewCloseTimer)
    previewCloseTimer = null
  }
  const module = getPreviewModule()
  if (!module) return
  try {
    module.closeComputerUsePreview()
  } catch (error) {
    console.warn('[Computer Use] 关闭悬浮预览窗失败:', error)
  }
}

// ===== Electron 相关能力 =====

function toPreviewImage(png: Uint8Array): string {
  const electron = getElectronRuntime()
  if (!electron?.nativeImage) return ''
  try {
    const image = electron.nativeImage.createFromBuffer(Buffer.from(png))
    return image.resize({ width: PREVIEW_IMAGE_WIDTH }).toDataURL()
  } catch {
    return ''
  }
}

function saveScreenshot(png: Uint8Array): string {
  const dir = getComputerUseScreenshotsDir()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const filePath = join(dir, `screen-${stamp}.png`)
  writeFileSync(filePath, Buffer.from(png), { mode: 0o600 })
  return filePath
}

function getDisplayInfo(): ComputerUseDisplayInfo {
  const electron = getElectronRuntime()
  if (!electron) return { width: 0, height: 0, scaleFactor: 1 }
  try {
    const display = electron.screen.getPrimaryDisplay()
    return { width: display.size.width, height: display.size.height, scaleFactor: display.scaleFactor }
  } catch {
    return { width: 0, height: 0, scaleFactor: 1 }
  }
}

// ===== 设置归一化 =====

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 读取并钳制 Computer Use 设置（脏数据一律回落默认值）。 */
export function resolveComputerUseSettings(settings: ComputerUseSettings | undefined): {
  readonly enabled: boolean
  readonly maxActions: number
  readonly intervalMs: number
} {
  return {
    enabled: settings?.enabled === true,
    maxActions: clampNumber(
      settings?.maxActionsPerSession,
      COMPUTER_USE_MAX_ACTIONS_RANGE.min,
      COMPUTER_USE_MAX_ACTIONS_RANGE.max,
      COMPUTER_USE_DEFAULT_MAX_ACTIONS,
    ),
    intervalMs: clampNumber(
      settings?.actionIntervalMs,
      COMPUTER_USE_ACTION_INTERVAL_RANGE.min,
      COMPUTER_USE_ACTION_INTERVAL_RANGE.max,
      COMPUTER_USE_DEFAULT_ACTION_INTERVAL_MS,
    ),
  }
}

// ===== 对外入口 =====

/** 执行 Agent 的 computer_use 工具调用（含入参校验）。 */
export async function executeComputerUseTool(
  input: unknown,
  options: { readonly sessionId?: string } = {},
): Promise<ComputerUseActionOutcome> {
  const validation = validateComputerUseToolInput(input)
  if (!validation.ok) {
    return { ok: false, text: validation.error }
  }

  const resolved = resolveComputerUseSettings(getSettings().computerUse)
  const context = buildExecutorContext({
    sessionId: options.sessionId,
    enabled: resolved.enabled,
    maxActions: resolved.maxActions,
    intervalMs: resolved.intervalMs,
  })

  const outcome = await executeComputerUseResolvedAction(validation.action, context)
  if (isComputerUseSideEffectAction(validation.action.type)) {
    lastActivityAt = Date.now()
  }
  return outcome
}

function buildExecutorContext(options: {
  readonly sessionId?: string
  readonly enabled: boolean
  readonly maxActions: number
  readonly intervalMs: number
}): ComputerUseExecutorContext {
  return {
    driver: getComputerUseDriver(),
    experiences: getExperienceStore(),
    limiter: ensureLimiter(options.maxActions, options.intervalMs),
    stopController: getStopController(),
    isEnabled: () => options.enabled,
    sessionId: options.sessionId,
    sleep: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }),
    writeAudit: (auditInput: ComputerUseAuditInput) => {
      appendComputerUseAudit(auditInput, { filePath: getComputerUseAuditPath() })
    },
    updatePreview: updatePreviewState,
    toPreviewImage,
    saveScreenshot,
    getDisplayInfo,
    textFingerprint: computeComputerUseTextFingerprint,
  }
}

/** 触发急停（悬浮窗按钮 / 托盘菜单）。 */
export function stopComputerUse(source: ComputerUseStopSource): ComputerUseActionOutcome {
  getStopController().stop(source)
  const currentLimiter = limiter
  updatePreviewState({
    actionLabel: '已停止 Computer Use',
    windowTitle: '',
    screenshotDataUrl: '',
    stopped: true,
    executedActions: currentLimiter?.used ?? 0,
    maxActions: currentLimiter?.max ?? COMPUTER_USE_DEFAULT_MAX_ACTIONS,
  })
  return { ok: true, text: 'Computer Use 已停止。如需继续，请在设置中显式复位或重新启用该功能。' }
}

/** 显式复位急停与本轮计数（仅供用户操作调用）。 */
export function resetComputerUse(): ComputerUseActionOutcome {
  getStopController().reset()
  resetLimiter()
  return { ok: true, text: 'Computer Use 已复位，可以继续执行桌面操作。' }
}

/**
 * 同步「启用状态」变化：关闭 → 打开时复位急停；关闭时销毁悬浮窗。
 *
 * 由设置更新 IPC 调用，确保只有真正的开关切换才会清除急停标记。
 */
export function syncComputerUseEnabledTransition(settings: ComputerUseSettings | undefined): void {
  const enabled = settings?.enabled === true
  if (lastKnownEnabled === false && enabled) {
    getStopController().reset()
    resetLimiter()
  }
  lastKnownEnabled = enabled
  if (!enabled) {
    closeComputerUsePreview()
  }
}

/** 是否处于急停状态。 */
export function isComputerUseStopped(): boolean {
  return stopController?.isStopped() === true
}

/** 是否正在使用（悬浮窗存在或近期执行过动作），用于托盘菜单条件项。 */
export function isComputerUseInUse(): boolean {
  const module = getPreviewModule()
  if (module?.isComputerUsePreviewOpen()) return true
  if (lastActivityAt === null) return false
  return Date.now() - lastActivityAt < COMPUTER_USE_ACTIVE_WINDOW_MS
}

/** 设置页与状态查询用的完整状态（结构定义在 shared）。 */
export type ComputerUseStatus = ComputerUseStatusSnapshot

/** 汇总当前状态（平台支持、权限、限流、经验、急停）。 */
export function getComputerUseStatus(): ComputerUseStatusSnapshot {
  const resolved = resolveComputerUseSettings(getSettings().computerUse)
  const driver = getComputerUseDriver()
  const snapshot = getStopController().snapshot()
  return {
    enabled: resolved.enabled,
    platform: currentComputerUsePlatform(),
    supported: driver.isSupported(),
    driverName: driver.name,
    permissions: driver.permissionStatus(),
    stopped: snapshot.stopped,
    stopSource: snapshot.source,
    usedActions: limiter?.used ?? 0,
    maxActions: resolved.maxActions,
    intervalMs: resolved.intervalMs,
    experienceCount: getExperienceStore().count(),
    inUse: isComputerUseInUse(),
    dataDir: getComputerUseDir(),
  }
}

/** 清空经验沉淀，返回删除数量。 */
export function clearComputerUseExperiences(): number {
  return getExperienceStore().clear()
}

/** 打开 Computer Use 数据目录（审计日志与经验所在目录）。 */
export function revealComputerUseDataDir(): { ok: boolean; message: string } {
  const dir = getComputerUseDir()
  const shell = getElectronRuntime()?.shell
  if (!shell) {
    return { ok: false, message: `当前环境无法打开目录，请手动访问：${dir}` }
  }
  void shell.openPath(dir).then((error) => {
    if (error && error.length > 0) {
      console.warn(`[Computer Use] 打开数据目录失败: ${error}`)
    }
  })
  return { ok: true, message: `已打开目录：${dir}` }
}

/** 仅供测试：重置全部模块级状态。 */
export function resetComputerUseServiceForTest(): void {
  experienceStore = null
  stopController = null
  limiter = null
  limiterKey = ''
  lastActivityAt = null
  lastKnownEnabled = null
  previewGeneration = 0
  if (previewCloseTimer) {
    clearTimeout(previewCloseTimer)
    previewCloseTimer = null
  }
}

/** 安装状态检测（独立设置页「安装状态」卡使用），实现见 install-detect.ts。 */
export { detectComputerUseInstall } from './install-detect'
