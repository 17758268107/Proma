/**
 * Computer Use 注入辅助进程客户端（主进程侧）
 *
 * 背景：Electron 主进程运行在 Node 运行时，没有 `bun:ffi`；而平台驱动的键鼠注入
 * 依赖 `bun:ffi` 调用 user32.dll / CoreGraphics。因此在主进程直接 dlopen 不可用时，
 * 改为拉起随应用分发的 Bun 编译辅助进程（`resources/bin/computer-use-helper`），
 * 由它在 Bun 运行时里执行同一套驱动逻辑，通过 stdin/stdout 的 JSON 行协议往返。
 *
 * 协议：
 * - 请求：`{"id":1,"command":"clickMouse","args":{...}}\n`
 * - 响应：`@@PROMA_CU_RESULT@@{"id":1,"ok":true,"data":...}\n`
 * 响应带固定前缀，辅助进程里驱动自身的 console 日志不会污染解析。
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DriverResult } from './types'

/** 辅助进程响应行的固定前缀。 */
export const INJECTION_HELPER_RESULT_PREFIX = '@@PROMA_CU_RESULT@@'
/** 标记当前进程本身就是辅助进程，防止递归再拉起辅助进程。 */
export const INJECTION_HELPER_INNER_ENV = 'PROMA_COMPUTER_USE_HELPER_INNER'
/** 显式指定辅助进程路径（开发、测试与排障用）。 */
export const INJECTION_HELPER_ENV_OVERRIDE = 'PROMA_COMPUTER_USE_HELPER'

const REQUEST_TIMEOUT_MS = 15_000
const HELPER_BINARY_NAME = process.platform === 'win32' ? 'computer-use-helper.exe' : 'computer-use-helper'

/** 主进程可派发给辅助进程的命令名。 */
export type InjectionHelperCommandName =
  | 'listWindows'
  | 'focusWindow'
  | 'moveMouse'
  | 'clickMouse'
  | 'dragMouse'
  | 'scrollMouse'
  | 'typeText'
  | 'pressKey'

/** 辅助进程单行响应的解析结果。 */
export interface InjectionHelperResponse {
  readonly id: number
  readonly result: DriverResult<unknown>
}

/** 当前进程是否就是注入辅助进程（防止自我派发死循环）。 */
export function isInsideInjectionHelperProcess(): boolean {
  return process.env[INJECTION_HELPER_INNER_ENV] === '1'
}

/**
 * 列出注入辅助进程可执行文件的候选路径（按查找顺序）。
 *
 * 独立于存在性检查导出，供安装状态检测在「未安装」时向用户说明期望位置。
 */
export function listInjectionHelperCandidatePaths(): string[] {
  const candidates: string[] = []
  const override = process.env[INJECTION_HELPER_ENV_OVERRIDE]
  if (override && override.trim().length > 0) candidates.push(override.trim())

  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(join(resourcesPath, 'bin', HELPER_BINARY_NAME))
  }
  // 开发/打包主进程 bundle：apps/electron/dist/main.cjs → apps/electron/resources/bin
  candidates.push(join(__dirname, '..', 'resources', 'bin', HELPER_BINARY_NAME))
  // 单测直接从源码目录加载：src/main/lib/computer-use → apps/electron/resources/bin
  candidates.push(join(__dirname, '..', '..', '..', '..', 'resources', 'bin', HELPER_BINARY_NAME))
  return candidates
}

/**
 * 解析注入辅助进程可执行文件路径；找不到返回 null。
 *
 * 查找顺序：显式环境变量 → 打包后的 `process.resourcesPath/bin` →
 * 开发态 `apps/electron/resources/bin`（相对 dist/main.cjs 与源码目录各一份候选）。
 */
export function resolveInjectionHelperPath(): string | null {
  for (const candidate of listInjectionHelperCandidatePaths()) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** 是否存在可用的注入辅助进程。 */
export function isInjectionHelperAvailable(): boolean {
  return resolveInjectionHelperPath() !== null
}

/** 解析辅助进程输出的一行；不是响应行或格式非法时返回 null。 */
export function parseInjectionHelperLine(line: string): InjectionHelperResponse | null {
  const markerIndex = line.indexOf(INJECTION_HELPER_RESULT_PREFIX)
  if (markerIndex < 0) return null
  const payload = line.slice(markerIndex + INJECTION_HELPER_RESULT_PREFIX.length).trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as { id?: unknown; ok?: unknown; data?: unknown; error?: unknown }
  if (typeof record.id !== 'number' || typeof record.ok !== 'boolean') return null
  if (record.ok) {
    return { id: record.id, result: { ok: true, data: record.data } }
  }
  const error = typeof record.error === 'string' && record.error.length > 0
    ? record.error
    : '注入辅助进程返回了未知错误。'
  return { id: record.id, result: { ok: false, error } }
}

// ===== 常驻辅助进程 =====

interface PendingEntry {
  readonly resolve: (result: DriverResult<unknown>) => void
  readonly timer: ReturnType<typeof setTimeout>
}

let helperProcess: ChildProcess | null = null
let helperStdoutBuffer = ''
let nextRequestId = 1
const pendingRequests = new Map<number, PendingEntry>()

function failAllPending(message: string): void {
  for (const [id, entry] of pendingRequests) {
    clearTimeout(entry.timer)
    pendingRequests.delete(id)
    entry.resolve({ ok: false, error: message })
  }
}

function ensureHelperProcess(): ChildProcess | null {
  if (helperProcess && helperProcess.exitCode === null && !helperProcess.killed) return helperProcess
  const helperPath = resolveInjectionHelperPath()
  if (!helperPath) return null

  let proc: ChildProcess
  try {
    proc = spawn(helperPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, [INJECTION_HELPER_INNER_ENV]: '1' },
    })
  } catch (error) {
    console.warn('[Computer Use] 启动注入辅助进程失败:', error)
    return null
  }

  helperProcess = proc
  helperStdoutBuffer = ''

  proc.stdout?.on('data', (chunk: Buffer | string) => {
    helperStdoutBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let newlineIndex = helperStdoutBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = helperStdoutBuffer.slice(0, newlineIndex)
      helperStdoutBuffer = helperStdoutBuffer.slice(newlineIndex + 1)
      const response = parseInjectionHelperLine(line)
      if (response) {
        const entry = pendingRequests.get(response.id)
        if (entry) {
          clearTimeout(entry.timer)
          pendingRequests.delete(response.id)
          entry.resolve(response.result)
        }
      }
      newlineIndex = helperStdoutBuffer.indexOf('\n')
    }
  })

  proc.stderr?.on('data', (chunk: Buffer | string) => {
    const text = chunk.toString('utf8').trim()
    if (text.length > 0) console.warn(`[Computer Use 辅助进程] ${text}`)
  })

  proc.on('error', (error) => {
    if (helperProcess === proc) helperProcess = null
    failAllPending(`注入辅助进程启动失败：${error.message}`)
  })

  proc.on('exit', (code, signal) => {
    if (helperProcess === proc) helperProcess = null
    failAllPending(`注入辅助进程已退出（code=${String(code)} signal=${String(signal)}），请重试该操作。`)
  })

  return proc
}

/** 向注入辅助进程派发一条命令并等待结果（单命令往返，超时 15 秒）。 */
export async function sendInjectionCommand<T = void>(
  command: InjectionHelperCommandName,
  args: Record<string, unknown> = {},
): Promise<DriverResult<T>> {
  if (isInsideInjectionHelperProcess()) {
    return { ok: false, error: '注入辅助进程内部不能再向自身派发注入请求。' }
  }
  const proc = ensureHelperProcess()
  const input = proc?.stdin
  if (!proc || !input) {
    return {
      ok: false,
      error: '未找到 Computer Use 注入辅助进程（resources/bin/computer-use-helper），当前无法注入键鼠事件。请在应用目录执行 bun run build 生成辅助进程后重试。',
    }
  }

  const id = nextRequestId++
  const line = `${JSON.stringify({ id, command, args })}\n`
  return await new Promise<DriverResult<T>>((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id)
      resolve({
        ok: false,
        error: `注入辅助进程响应超时（${REQUEST_TIMEOUT_MS / 1000} 秒），操作可能已执行，请先截图确认界面状态。`,
      })
    }, REQUEST_TIMEOUT_MS)

    pendingRequests.set(id, {
      resolve: (result) => resolve(result as DriverResult<T>),
      timer,
    })

    try {
      input.write(line)
    } catch (error) {
      clearTimeout(timer)
      pendingRequests.delete(id)
      resolve({
        ok: false,
        error: `向注入辅助进程写入请求失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  })
}

/** 仅供测试与诊断：销毁辅助进程并清空状态。 */
export function resetInjectionHelperForTest(): void {
  failAllPending('注入辅助进程已被重置。')
  if (helperProcess) {
    try {
      helperProcess.kill()
    } catch {
      // 进程可能已经退出，忽略
    }
  }
  helperProcess = null
  helperStdoutBuffer = ''
  nextRequestId = 1
}
