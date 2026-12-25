/**
 * 崩溃诊断记录（v0.23.0 对齐：主进程原生崩溃不再无声丢失）
 *
 * 将未捕获异常、未处理的 Promise 拒绝、渲染进程与子进程异常退出统一追加到
 * `~/.proma/diagnostics/crashes.jsonl`，并启用仅本地的 crashReporter 采集原生崩溃。
 * 所有记录留在本机，不上传任何数据。
 */

import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import type { App, CrashReporter } from 'electron'
import { getDiagnosticsDir } from './config-paths'

/**
 * 延迟获取 Electron 能力。
 *
 * 与 `config-paths.ts` 保持同一套写法：在纯 Bun 测试进程里 `require('electron')`
 * 不会提供可用的 `app`，此时相关能力自动降级，模块本身仍可被安全加载。
 */
function getElectronApp(): App | null {
  try {
    const mod = require('electron') as { app?: App }
    return mod.app ?? null
  } catch {
    return null
  }
}

function getElectronCrashReporter(): CrashReporter | null {
  try {
    const mod = require('electron') as { crashReporter?: CrashReporter }
    return mod.crashReporter ?? null
  } catch {
    return null
  }
}

function resolveAppVersion(): string {
  try {
    return getElectronApp()?.getVersion() ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/** 崩溃记录类别 */
export type CrashKind =
  | 'uncaught-exception'
  | 'unhandled-rejection'
  | 'render-process-gone'
  | 'child-process-gone'

/** 单条崩溃记录 */
export interface CrashRecord {
  /** 记录时间（ISO 8601） */
  at: string
  /** 崩溃类别 */
  kind: CrashKind
  /** 面向排查的摘要（含堆栈时已截断） */
  message: string
  /** 应用版本 */
  version: string
  /** 结构化附加细节 */
  details?: Record<string, unknown>
}

/** 崩溃日志文件名 */
const CRASH_LOG_NAME = 'crashes.jsonl'
/** 单个崩溃日志的上限字节数，超过后滚动为 .prev，避免无限增长。 */
const MAX_CRASH_LOG_BYTES = 512 * 1024
/** 单条消息的最大长度。 */
const MAX_MESSAGE_LENGTH = 2000

let initialized = false

function crashLogPath(): string {
  return join(getDiagnosticsDir(), CRASH_LOG_NAME)
}

/**
 * 追加一条崩溃记录。
 *
 * 写入失败时只降级为 console，绝不让诊断本身引发二次崩溃。
 */
export function recordCrash(
  kind: CrashKind,
  message: string,
  details?: Record<string, unknown>,
): void {
  const record: CrashRecord = {
    at: new Date().toISOString(),
    kind,
    message: message.slice(0, MAX_MESSAGE_LENGTH),
    version: resolveAppVersion(),
    ...(details ? { details } : {}),
  }

  try {
    const path = crashLogPath()
    if (existsSync(path) && statSync(path).size > MAX_CRASH_LOG_BYTES) {
      renameSync(path, `${path}.prev`)
    }
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf-8')
    console.error(`[崩溃诊断] 已记录 ${kind}: ${record.message}`)
  } catch (err) {
    console.error('[崩溃诊断] 写入崩溃记录失败:', err)
  }
}

/**
 * 读取最近的崩溃记录（新→旧）。
 *
 * @param limit - 最多返回条数
 */
export function readRecentCrashes(limit = 20): CrashRecord[] {
  try {
    const path = crashLogPath()
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .slice(-limit)
      .map((line) => JSON.parse(line) as CrashRecord)
      .reverse()
  } catch {
    return []
  }
}

/**
 * 初始化崩溃诊断。必须在 `app.whenReady()` 之前尽早调用。
 *
 * - 注册未捕获异常与未处理 Promise 拒绝的兜底记录（记录后应用继续运行，不再无声退出）；
 * - 监听渲染进程与子进程异常退出；
 * - 启用仅本地的 crashReporter 采集原生崩溃。
 */
export function initCrashDiagnostics(): void {
  if (initialized) return
  initialized = true

  const app = getElectronApp()
  const crashReporter = getElectronCrashReporter()

  if (!app) {
    // 非 Electron 环境（例如纯 Bun 测试）：只保留 Node 层兜底记录。
    console.warn('[崩溃诊断] 当前环境没有可用的 Electron app，仅记录未捕获异常')
  }

  try {
    crashReporter?.start({
      uploadToServer: false,
      globalExtra: { promaVersion: resolveAppVersion() },
    })
  } catch (err) {
    console.warn('[崩溃诊断] crashReporter 启动失败（不影响主流程）:', err)
  }

  process.on('uncaughtException', (error) => {
    recordCrash('uncaught-exception', error?.stack || error?.message || String(error))
  })

  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? (reason.stack || reason.message) : String(reason)
    recordCrash('unhandled-rejection', message)
  })

  app?.on('web-contents-created', (_event, contents) => {
    contents.on('render-process-gone', (_innerEvent, details) => {
      let url: string | undefined
      try {
        url = contents.getURL()
      } catch {
        url = undefined
      }
      recordCrash(
        'render-process-gone',
        `渲染进程异常退出：${details.reason}（exitCode=${details.exitCode}）`,
        { reason: details.reason, exitCode: details.exitCode, url },
      )
    })
  })

  app?.on('child-process-gone', (_event, details) => {
    recordCrash(
      'child-process-gone',
      `子进程异常退出：${details.type} ${details.reason}（exitCode=${details.exitCode}）`,
      { type: details.type, reason: details.reason, exitCode: details.exitCode },
    )
  })

  console.log('[崩溃诊断] 已启用崩溃记录与本地 crashReporter')
}
