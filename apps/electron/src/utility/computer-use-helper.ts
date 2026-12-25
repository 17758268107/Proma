/**
 * Computer Use 注入辅助进程入口（Bun 编译为独立可执行文件）
 *
 * Electron 主进程运行在 Node 运行时，没有 `bun:ffi`，无法直接 dlopen user32.dll /
 * CoreGraphics。本进程用 Bun 编译（与 proma CLI 同一分发方式），在 Bun 运行时里
 * 复用主进程的同一套平台驱动实现，通过 stdin/stdout 的 JSON 行协议为桌面注入服务。
 *
 * 协议见 `src/main/lib/computer-use/injection-helper.ts`。
 */

import { createInterface } from 'node:readline'
import { INJECTION_HELPER_INNER_ENV, INJECTION_HELPER_RESULT_PREFIX } from '../main/lib/computer-use/injection-helper'
import { createUnsupportedDriver } from '../main/lib/computer-use/driver-unsupported'
import type { ComputerUseDriver, DriverResult } from '../main/lib/computer-use/types'

// 驱动自身会用 console.log 打诊断信息；统一改写到 stderr，stdout 只留给协议行。
console.log = (...args: unknown[]): void => { console.error(...args) }
console.info = (...args: unknown[]): void => { console.error(...args) }

process.env[INJECTION_HELPER_INNER_ENV] = '1'

let cachedDriver: ComputerUseDriver | null = null

/** 懒加载当前平台驱动（模块顶层不 dlopen 任何系统库）。 */
function getDriver(): ComputerUseDriver {
  if (cachedDriver) return cachedDriver
  if (process.platform === 'win32') {
    const module = require('../main/lib/computer-use/driver-win32') as { win32Driver: ComputerUseDriver }
    cachedDriver = module.win32Driver
    return cachedDriver
  }
  if (process.platform === 'darwin') {
    const module = require('../main/lib/computer-use/driver-darwin') as { darwinDriver: ComputerUseDriver }
    cachedDriver = module.darwinDriver
    return cachedDriver
  }
  cachedDriver = createUnsupportedDriver(process.platform)
  return cachedDriver
}

interface HelperRequest {
  readonly id: number
  readonly command: string
  readonly args?: Record<string, unknown>
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readModifiers(value: unknown): { ctrl: boolean; alt: boolean; shift: boolean } {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return { ctrl: record.ctrl === true, alt: record.alt === true, shift: record.shift === true }
}

/** 把一条命令派发给平台驱动；未知命令返回可读错误。 */
async function dispatch(driver: ComputerUseDriver, request: HelperRequest): Promise<DriverResult<unknown>> {
  const args = request.args ?? {}
  switch (request.command) {
    case 'listWindows':
      return await driver.listWindows()
    case 'focusWindow':
      return await driver.focusWindow(typeof args.windowTitle === 'string' ? args.windowTitle : '')
    case 'moveMouse':
      return await driver.moveMouse(readNumber(args.x, 0), readNumber(args.y, 0))
    case 'clickMouse':
      return await driver.clickMouse({
        x: readNumber(args.x, 0),
        y: readNumber(args.y, 0),
        button: args.button === 'right' ? 'right' : 'left',
        doubleClick: args.doubleClick === true,
      })
    case 'dragMouse':
      return await driver.dragMouse(
        readNumber(args.fromX, 0),
        readNumber(args.fromY, 0),
        readNumber(args.toX, 0),
        readNumber(args.toY, 0),
      )
    case 'scrollMouse':
      return await driver.scrollMouse(readNumber(args.x, 0), readNumber(args.y, 0), readNumber(args.amount, 0))
    case 'typeText':
      return await driver.typeText(typeof args.text === 'string' ? args.text : '')
    case 'pressKey':
      return await driver.pressKey(typeof args.key === 'string' ? args.key : '', readModifiers(args.modifiers))
    default:
      return { ok: false, error: `未知的注入辅助进程命令：${request.command}` }
  }
}

function writeResult(id: number, result: DriverResult<unknown>): void {
  process.stdout.write(`${INJECTION_HELPER_RESULT_PREFIX}${JSON.stringify({ id, ...result })}\n`)
}

/** 主循环：逐行读取请求、顺序执行、逐行回包。 */
function start(): void {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let queue: Promise<void> = Promise.resolve()

  reader.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    queue = queue.then(async () => {
      let request: HelperRequest
      try {
        request = JSON.parse(trimmed) as HelperRequest
      } catch {
        writeResult(-1, { ok: false, error: '注入辅助进程收到无法解析的请求行。' })
        return
      }
      if (typeof request.id !== 'number' || typeof request.command !== 'string') {
        writeResult(-1, { ok: false, error: '注入辅助进程收到字段不完整的请求。' })
        return
      }
      try {
        const result = await dispatch(getDriver(), request)
        writeResult(request.id, result)
      } catch (error) {
        writeResult(request.id, {
          ok: false,
          error: `注入辅助进程执行异常：${error instanceof Error ? error.message : String(error)}`,
        })
      }
    })
  })

  reader.on('close', () => {
    void queue.then(() => process.exit(0))
  })
}

start()
