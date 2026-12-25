/**
 * Computer Use 安装状态检测（主进程）
 *
 * 真实信号来源（不伪造数据）：
 * 1. 平台支持矩阵 —— `isComputerUsePlatformSupported`（darwin/win32），其它平台直接判「暂不支持」；
 * 2. 注入辅助进程可执行文件 —— `resolveInjectionHelperPath()` 实际查找
 *    `resources/bin/computer-use-helper(.exe)`（打包后在 `process.resourcesPath/bin`）；
 *    win32 下若主进程本身具备 `bun:ffi`（仅 Bun 运行时，如单测环境），驱动可直接注入，视为就绪；
 * 3. 握手探测 —— 调用驱动的只读命令 `listWindows()`（win32/darwin 无 FFI 时会真实拉起辅助进程
 *    并走 stdin/stdout JSON 行协议往返），存在但握手失败/超时 → 检测失败；
 * 4. 系统权限 —— `permissionStatus()` 的必需项（macOS 辅助功能/屏幕录制）未授予或无法判定时
 *    返回「需要检查」，等用户授权后再复检。
 *
 * 版本：辅助进程由 `scripts/build-computer-use-helper.ts` 用 bun 单文件编译生成，
 * 协议中没有 version 命令、二进制也未内嵌版本号。这里只读可执行文件同目录下可选的
 * `computer-use-helper.version` 文本文件；没有该文件就返回 undefined，UI 显示「版本未知」。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  COMPUTER_USE_LINUX_EXPERIMENTAL_NOTE,
  COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR,
  isComputerUsePlatformSupported,
  normalizeComputerUsePlatform,
} from '@proma/shared'
import type { ComputerUseInstallInfo, ComputerUsePlatform, ComputerUsePermissionStatus } from '@proma/shared'
import { getComputerUseDriver } from './index'
import { listInjectionHelperCandidatePaths, resolveInjectionHelperPath } from './injection-helper'
import type { ComputerUseDriver } from './types'

/** 握手探测的短超时：辅助进程单命令自身超时是 15 秒，检测场景不能等这么久。 */
export const COMPUTER_USE_DETECT_TIMEOUT_MS = 5_000

/** 可选的辅助进程版本说明文件名（由构建脚本或用户手工写入；不存在则版本未知）。 */
export const COMPUTER_USE_HELPER_VERSION_FILE = 'computer-use-helper.version'

/** 状态说明文本的最大长度（错误摘要可能带堆栈，截断后再单行化）。 */
const DETAIL_MAX_LENGTH = 400

/** 把任意错误摘要归一为一句可读的单行文本。 */
export function normalizeInstallDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (oneLine.length === 0) return undefined
  return oneLine.length > DETAIL_MAX_LENGTH ? `${oneLine.slice(0, DETAIL_MAX_LENGTH)}…` : oneLine
}

/** 读取可执行文件同目录的可选版本说明文件；读不到返回 undefined（严禁编造版本）。 */
export function readComputerUseHelperVersion(executablePath: string | null): string | undefined {
  if (!executablePath) return undefined
  try {
    const text = readFileSync(join(dirname(executablePath), COMPUTER_USE_HELPER_VERSION_FILE), 'utf8').trim()
    return text.length > 0 ? normalizeInstallDetail(text) : undefined
  } catch {
    return undefined
  }
}

/** 纯映射输入：状态判定只依赖这些事实信号（便于单测注入）。 */
export interface ComputerUseInstallSignals {
  readonly platform: ComputerUsePlatform
  /** 解析到的辅助进程可执行文件路径；null 表示不存在 */
  readonly executablePath: string | null
  /** 未安装时向用户说明的期望路径候选（按查找顺序） */
  readonly expectedPaths: readonly string[]
  /** 驱动自身报告可直接注入（如 Bun 运行时下 user32/CoreGraphics FFI 可用） */
  readonly directDriverReady: boolean
  /** 握手探测结果 */
  readonly probe: { ok: true } | { ok: false; error: string }
  /** permissionStatus 必需项中存在 denied */
  readonly requiredPermissionDenied: boolean
  /** permissionStatus 必需项无法判定（unknown） */
  readonly requiredPermissionUnknown: boolean
  readonly version?: string
  readonly checkedAt: number
}

/** 6 态映射（纯函数）：unsupported → notInstalled → checkFailed → needsCheck → installed。 */
export function mapComputerUseInstallSignals(input: ComputerUseInstallSignals): ComputerUseInstallInfo {
  if (!isComputerUsePlatformSupported(input.platform)) {
    return {
      platform: input.platform,
      status: 'unsupported',
      detail: `${COMPUTER_USE_UNSUPPORTED_PLATFORM_ERROR}${COMPUTER_USE_LINUX_EXPERIMENTAL_NOTE}`,
      checkedAt: input.checkedAt,
    }
  }
  const executablePath = input.executablePath ?? undefined
  if (input.executablePath === null && !input.directDriverReady) {
    return {
      platform: input.platform,
      status: 'notInstalled',
      detail: `未找到 Computer Use 注入辅助进程，期望位置：${input.expectedPaths.join('、')}`,
      checkedAt: input.checkedAt,
    }
  }
  if (!input.probe.ok) {
    return {
      platform: input.platform,
      status: 'checkFailed',
      executablePath,
      detail: normalizeInstallDetail(input.probe.error),
      checkedAt: input.checkedAt,
    }
  }
  if (input.requiredPermissionDenied || input.requiredPermissionUnknown) {
    const permissionHint = input.requiredPermissionDenied
      ? '系统权限未授予，请按权限清单完成授权后重新检测'
      : '无法确认系统权限状态，请检查授权后重新检测'
    return {
      platform: input.platform,
      status: 'needsCheck',
      executablePath,
      version: input.version,
      detail: permissionHint,
      checkedAt: input.checkedAt,
    }
  }
  return {
    platform: input.platform,
    status: 'installed',
    executablePath,
    version: input.version,
    checkedAt: input.checkedAt,
  }
}

/** 从权限状态提取「必需项 denied / 无法判定」两个事实信号；permissionStatus 抛错按无法判定处理。 */
function inspectRequiredPermissions(
  permissions: ComputerUsePermissionStatus | null,
): { denied: boolean; unknown: boolean } {
  if (!permissions) return { denied: false, unknown: true }
  const required = permissions.checks.filter((check) => check.required)
  return {
    denied: required.some((check) => check.state === 'denied'),
    unknown: required.some((check) => check.state === 'unknown'),
  }
}

/** 握手探测：对驱动发一次只读的 listWindows，加短超时；不抛异常，只返回结果。 */
async function probeDriver(driver: Pick<ComputerUseDriver, 'listWindows'>, timeoutMs: number): Promise<{ ok: true } | { ok: false; error: string }> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => driver.listWindows()),
      new Promise<{ ok: false; error: string }>((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ ok: false, error: `握手探测超时（${Math.round(timeoutMs / 1000)} 秒）` }), timeoutMs)
      }),
    ])
    return result.ok ? { ok: true } : { ok: false, error: result.error }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

/** detectComputerUseInstall 的可注入依赖（单测不需要真实文件系统与真实驱动）。 */
export interface DetectComputerUseInstallOptions {
  /** 覆盖当前平台（默认 process.platform 归一化） */
  readonly platform?: string
  /** 覆盖驱动（默认按当前平台取工厂驱动） */
  readonly driver?: Pick<ComputerUseDriver, 'isSupported' | 'listWindows' | 'permissionStatus'>
  /** 覆盖辅助进程解析结果（undefined = 走真实解析；null = 视为未找到） */
  readonly executablePath?: string | null
  /** 握手超时（默认 5 秒） */
  readonly timeoutMs?: number
  /** 时间源（便于测试） */
  readonly now?: () => number
}

/**
 * 检测 Computer Use 安装状态。异步、短超时，不阻塞主线程。
 *
 * 判定顺序：平台矩阵 → 辅助进程/驱动可用性 → 握手探测 → 权限 → 安装成功。
 */
export async function detectComputerUseInstall(options: DetectComputerUseInstallOptions = {}): Promise<ComputerUseInstallInfo> {
  const platform = normalizeComputerUsePlatform(options.platform ?? process.platform)
  const checkedAt = options.now?.() ?? Date.now()
  if (!isComputerUsePlatformSupported(platform)) {
    return mapComputerUseInstallSignals({
      platform,
      executablePath: null,
      expectedPaths: [],
      directDriverReady: false,
      probe: { ok: true },
      requiredPermissionDenied: false,
      requiredPermissionUnknown: false,
      checkedAt,
    })
  }

  const driver = options.driver ?? getComputerUseDriver()
  const executablePath = options.executablePath !== undefined ? options.executablePath : resolveInjectionHelperPath()
  let directDriverReady = false
  try {
    directDriverReady = driver.isSupported()
  } catch {
    directDriverReady = false
  }

  if (executablePath === null && !directDriverReady) {
    return mapComputerUseInstallSignals({
      platform,
      executablePath: null,
      expectedPaths: listInjectionHelperCandidatePaths(),
      directDriverReady: false,
      probe: { ok: true },
      requiredPermissionDenied: false,
      requiredPermissionUnknown: false,
      checkedAt,
    })
  }

  const probe = await probeDriver(driver, options.timeoutMs ?? COMPUTER_USE_DETECT_TIMEOUT_MS)

  let permissions: ComputerUsePermissionStatus | null
  try {
    permissions = driver.permissionStatus()
  } catch {
    permissions = null
  }
  const required = inspectRequiredPermissions(permissions)

  return mapComputerUseInstallSignals({
    platform,
    executablePath,
    expectedPaths: listInjectionHelperCandidatePaths(),
    directDriverReady,
    probe,
    requiredPermissionDenied: required.denied,
    requiredPermissionUnknown: required.unknown,
    version: readComputerUseHelperVersion(executablePath),
    checkedAt,
  })
}
