/**
 * Windows Computer Use 驱动（bun:ffi + user32.dll）
 *
 * 键鼠注入首选 `SendInput`，窗口移动用 `SetCursorPos`；
 * 窗口枚举用 `EnumWindows` + `GetWindowTextW` + `GetWindowRect` + `IsWindowVisible`，
 * 聚焦用 `SetForegroundWindow`。
 *
 * **惰性加载**：`bun:ffi` 与 `user32.dll` 的 dlopen 都发生在首次需要注入时，
 * 并且包在 try/catch 里。模块被 import 时不产生任何副作用。
 * 驱动不可用时所有方法返回可读中文错误，不抛未捕获异常。
 *
 * 截图不走 GDI 位图管线，改用 Electron 自带的 `desktopCapturer`（见 capture.ts）。
 */

import { buildWin32PermissionStatus } from '@proma/shared'
import type { ComputerUseModifiers, ComputerUsePermissionStatus } from '@proma/shared'
import { loadBunFfi } from './bun-ffi'
import type { FfiFunctionSpec, FfiLibrary } from './bun-ffi'
import { captureScreenWithElectron } from './capture'
import { isInjectionHelperAvailable, sendInjectionCommand } from './injection-helper'
import type {
  ComputerUseDriver,
  ComputerUsePointerOperation,
  ComputerUseScreenCapture,
  ComputerUseWindowInfo,
  DriverResult,
  MaybePromise,
} from './types'

// ===== Win32 常量 =====

/** 64 位下 INPUT 结构体大小（type u32 + 4 字节填充 + 32 字节 union）。 */
const INPUT_SIZE_X64 = 40
/** INPUT_MOUSE */
const INPUT_MOUSE = 0
/** INPUT_KEYBOARD */
const INPUT_KEYBOARD = 1

const MOUSEEVENTF_MOVE = 0x0001
const MOUSEEVENTF_LEFTDOWN = 0x0002
const MOUSEEVENTF_LEFTUP = 0x0004
const MOUSEEVENTF_RIGHTDOWN = 0x0008
const MOUSEEVENTF_RIGHTUP = 0x0010
const MOUSEEVENTF_WHEEL = 0x0800
/** 一个滚格对应的像素增量。 */
const WHEEL_DELTA = 120

const KEYEVENTF_EXTENDEDKEY = 0x0001
const KEYEVENTF_KEYUP = 0x0002
const KEYEVENTF_UNICODE = 0x0004

/** 单次 SendInput 最多投递的事件数（防止一次性塞入过多导致失败）。 */
const MAX_EVENTS_PER_SEND = 64

const VK_CONTROL = 0x11
const VK_MENU = 0x12
const VK_SHIFT = 0x10

/** 需要带 EXTENDEDKEY 标志的按键。 */
const EXTENDED_KEY_NAMES = new Set([
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  'delete',
  'insert',
])

/** 命名按键 → 虚拟键码。 */
const VIRTUAL_KEY_MAP = new Map<string, number>([
  ['enter', 0x0d],
  ['return', 0x0d],
  ['tab', 0x09],
  ['escape', 0x1b],
  ['esc', 0x1b],
  ['space', 0x20],
  ['backspace', 0x08],
  ['delete', 0x2e],
  ['insert', 0x2d],
  ['home', 0x24],
  ['end', 0x23],
  ['pageup', 0x21],
  ['pagedown', 0x22],
  ['up', 0x26],
  ['down', 0x28],
  ['left', 0x25],
  ['right', 0x27],
  ['f1', 0x70],
  ['f2', 0x71],
  ['f3', 0x72],
  ['f4', 0x73],
  ['f5', 0x74],
  ['f6', 0x75],
  ['f7', 0x76],
  ['f8', 0x77],
  ['f9', 0x78],
  ['f10', 0x79],
  ['f11', 0x7a],
  ['f12', 0x7b],
])

/** user32.dll 需要的导出符号签名。 */
const USER32_SYMBOLS: Record<string, FfiFunctionSpec> = {
  SetCursorPos: { args: ['i32', 'i32'], returns: 'i32' },
  SendInput: { args: ['u32', 'pointer', 'i32'], returns: 'u32' },
  EnumWindows: { args: ['pointer', 'pointer'], returns: 'i32' },
  GetWindowTextW: { args: ['pointer', 'pointer', 'i32'], returns: 'i32' },
  GetWindowRect: { args: ['pointer', 'pointer'], returns: 'i32' },
  IsWindowVisible: { args: ['pointer'], returns: 'i32' },
  SetForegroundWindow: { args: ['pointer'], returns: 'i32' },
  GetForegroundWindow: { args: [], returns: 'pointer' },
  VkKeyScanW: { args: ['u16'], returns: 'i16' },
}

// ===== 惰性 dlopen =====

interface Win32Bindings {
  readonly library: FfiLibrary
  readonly setCursorPos: (x: number, y: number) => boolean
  readonly sendInput: (count: number, buffer: Buffer) => number
  readonly enumWindows: (callback: number, lParam: number) => number
  readonly getWindowText: (hwnd: number) => string
  readonly getWindowRect: (hwnd: number) => { x: number; y: number; width: number; height: number } | null
  readonly isWindowVisible: (hwnd: number) => boolean
  readonly setForegroundWindow: (hwnd: number) => boolean
  readonly getForegroundWindow: () => number
  readonly vkKeyScan: (codeUnit: number) => number | null
}

let bindingsCache: Win32Bindings | null | undefined
let bindingsError: string | null = null

function callSymbol(library: FfiLibrary, name: string, args: unknown[]): unknown {
  const fn = library.symbols[name]
  if (typeof fn !== 'function') {
    throw new Error(`user32.dll 缺少导出 ${name}`)
  }
  return fn(...args)
}

/** 首次调用时才 dlopen user32.dll；失败缓存错误信息，后续直接降级。 */
function getBindings(): Win32Bindings | null {
  if (bindingsCache !== undefined) return bindingsCache
  try {
    const ffi = loadBunFfi()
    if (!ffi) {
      bindingsError = '当前运行时不提供 bun:ffi，且未找到 Computer Use 注入辅助进程（resources/bin/computer-use-helper）；请执行 bun run build 生成辅助进程，或改用 Bun 运行时启动。'
      bindingsCache = null
      return null
    }
    if (process.arch !== 'x64') {
      bindingsError = `Computer Use 目前只支持 Windows x64，当前架构为 ${process.arch}。`
      bindingsCache = null
      return null
    }
    const library = ffi.dlopen('user32.dll', USER32_SYMBOLS)
    const ptr = ffi.ptr
    bindingsCache = {
      library,
      setCursorPos: (x, y) => Number(callSymbol(library, 'SetCursorPos', [x, y])) !== 0,
      sendInput: (count, buffer) => Number(callSymbol(library, 'SendInput', [count, ptr(buffer), INPUT_SIZE_X64])),
      enumWindows: (callback, lParam) => Number(callSymbol(library, 'EnumWindows', [callback, lParam])),
      getWindowText: (hwnd) => {
        const buffer = Buffer.alloc(1024)
        const written = Number(callSymbol(library, 'GetWindowTextW', [hwnd, ptr(buffer), 512]))
        if (written <= 0) return ''
        return buffer.toString('utf16le', 0, written * 2)
      },
      getWindowRect: (hwnd) => {
        const buffer = Buffer.alloc(16)
        const ok = Number(callSymbol(library, 'GetWindowRect', [hwnd, ptr(buffer)]))
        if (ok === 0) return null
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        const left = view.getInt32(0, true)
        const top = view.getInt32(4, true)
        const right = view.getInt32(8, true)
        const bottom = view.getInt32(12, true)
        return { x: left, y: top, width: right - left, height: bottom - top }
      },
      isWindowVisible: (hwnd) => Number(callSymbol(library, 'IsWindowVisible', [hwnd])) !== 0,
      setForegroundWindow: (hwnd) => Number(callSymbol(library, 'SetForegroundWindow', [hwnd])) !== 0,
      getForegroundWindow: () => Number(callSymbol(library, 'GetForegroundWindow', [])),
      vkKeyScan: (codeUnit) => {
        const value = Number(callSymbol(library, 'VkKeyScanW', [codeUnit]))
        // -1 表示当前键盘布局无法映射该字符
        if (value === -1 || Number.isNaN(value)) return null
        return value
      },
    }
    console.log('[Computer Use] 已加载 user32.dll（惰性 dlopen）')
    return bindingsCache
  } catch (error) {
    bindingsError = `加载 user32.dll 失败：${error instanceof Error ? error.message : String(error)}`
    console.warn('[Computer Use] ' + bindingsError)
    bindingsCache = null
    return null
  }
}

function unavailableError(): DriverResult<never> {
  return {
    ok: false,
    error:
      bindingsError ??
      'Windows 桌面注入驱动不可用（未能加载 bun:ffi 或 user32.dll），无法执行该操作。',
  }
}

// ===== 输入结构体拼装 =====

function writeMouseInput(view: DataView, offset: number, dx: number, dy: number, mouseData: number, dwFlags: number): void {
  view.setUint32(offset, INPUT_MOUSE, true)
  view.setUint32(offset + 4, 0, true)
  view.setInt32(offset + 8, dx, true)
  view.setInt32(offset + 12, dy, true)
  view.setUint32(offset + 16, mouseData >>> 0, true)
  view.setUint32(offset + 20, dwFlags, true)
  view.setUint32(offset + 24, 0, true)
  view.setBigUint64(offset + 32, 0n, true)
}

function writeKeyboardInput(view: DataView, offset: number, vk: number, scan: number, dwFlags: number): void {
  view.setUint32(offset, INPUT_KEYBOARD, true)
  view.setUint32(offset + 4, 0, true)
  view.setUint16(offset + 8, vk, true)
  view.setUint16(offset + 10, scan, true)
  view.setUint32(offset + 12, dwFlags, true)
  view.setUint32(offset + 16, 0, true)
  view.setBigUint64(offset + 24, 0n, true)
}

interface MouseInputRecord {
  readonly kind: 'mouse'
  readonly dx: number
  readonly dy: number
  readonly mouseData: number
  readonly dwFlags: number
}

interface KeyboardInputRecord {
  readonly kind: 'keyboard'
  readonly vk: number
  readonly scan: number
  readonly dwFlags: number
}

type InputRecord = MouseInputRecord | KeyboardInputRecord

/** 批量投递输入事件，按 MAX_EVENTS_PER_SEND 分片。 */
function sendRecords(records: readonly InputRecord[]): DriverResult<void> {
  const bindings = getBindings()
  if (!bindings) return unavailableError()
  if (records.length === 0) return { ok: true, data: undefined }

  try {
    for (let start = 0; start < records.length; start += MAX_EVENTS_PER_SEND) {
      const chunk = records.slice(start, start + MAX_EVENTS_PER_SEND)
      const buffer = Buffer.alloc(chunk.length * INPUT_SIZE_X64)
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      chunk.forEach((record, index) => {
        const offset = index * INPUT_SIZE_X64
        if (record.kind === 'mouse') {
          writeMouseInput(view, offset, record.dx, record.dy, record.mouseData, record.dwFlags)
        } else {
          writeKeyboardInput(view, offset, record.vk, record.scan, record.dwFlags)
        }
      })
      const sent = bindings.sendInput(chunk.length, buffer)
      if (sent !== chunk.length) {
        return {
          ok: false,
          error: `SendInput 只接受了 ${sent}/${chunk.length} 个事件，可能被系统安全策略或前台窗口限制拦截。`,
        }
      }
    }
    return { ok: true, data: undefined }
  } catch (error) {
    return { ok: false, error: `投递输入事件失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

// ===== 驱动实现 =====

/** 直接经 user32 枚举窗口（仅 FFI 可用时使用）。 */
function listWindowsSync(): DriverResult<ComputerUseWindowInfo[]> {
  const bindings = getBindings()
  if (!bindings) return unavailableError()

  const windows: ComputerUseWindowInfo[] = []
  const ffi = loadBunFfi()
  if (!ffi) return unavailableError()

  let foregroundHandle = 0
  try {
    foregroundHandle = bindings.getForegroundWindow()
  } catch {
    foregroundHandle = 0
  }

  let callbackError: unknown = null
  const handle = new ffi.JSCallback((hwndArg: unknown) => {
    try {
      const hwnd = Number(hwndArg)
      if (!bindings.isWindowVisible(hwnd)) return 1
      const title = bindings.getWindowText(hwnd)
      if (title.trim().length === 0) return 1
      const rect = bindings.getWindowRect(hwnd)
      windows.push({
        handle: String(hwnd),
        title,
        x: rect?.x ?? 0,
        y: rect?.y ?? 0,
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        isForeground: hwnd === foregroundHandle,
      })
    } catch (error) {
      callbackError = error
    }
    return 1
  }, { args: ['pointer', 'pointer'], returns: 'i32' })

  try {
    bindings.enumWindows(Number(handle.ptr ?? 0), 0)
  } catch (error) {
    handle.close()
    return { ok: false, error: `枚举窗口失败：${error instanceof Error ? error.message : String(error)}` }
  }
  handle.close()

  if (callbackError) {
    return { ok: false, error: `枚举窗口时出错：${callbackError instanceof Error ? callbackError.message : String(callbackError)}` }
  }
  return { ok: true, data: windows }
}

function listWindows(): MaybePromise<DriverResult<ComputerUseWindowInfo[]>> {
  // Electron 主进程没有 bun:ffi：改由 Bun 编译的注入辅助进程执行同一套逻辑。
  if (!getBindings()) return sendInjectionCommand<ComputerUseWindowInfo[]>('listWindows')
  return listWindowsSync()
}

/** 按标题（不区分大小写的子串）查找第一个可见窗口。 */
function findWindowByTitle(windowTitle: string): ComputerUseWindowInfo | null {
  const result = listWindowsSync()
  if (!result.ok) return null
  const needle = windowTitle.trim().toLowerCase()
  if (needle.length === 0) return null
  const exact = result.data.find((item) => item.title.toLowerCase() === needle)
  if (exact) return exact
  return result.data.find((item) => item.title.toLowerCase().includes(needle)) ?? null
}

function focusWindow(windowTitle: string): MaybePromise<DriverResult<ComputerUseWindowInfo>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<ComputerUseWindowInfo>('focusWindow', { windowTitle })
  const window = findWindowByTitle(windowTitle)
  if (!window) {
    return { ok: false, error: `没有找到标题包含「${windowTitle}」的可见窗口。可先用 list_windows 确认目标窗口标题。` }
  }
  try {
    const ok = bindings.setForegroundWindow(Number(window.handle))
    if (!ok) {
      return {
        ok: false,
        error: `SetForegroundWindow 未能把「${window.title}」切到前台（Windows 限制：只有前台应用才能主动切走焦点）。`,
      }
    }
    return { ok: true, data: window }
  } catch (error) {
    return { ok: false, error: `聚焦窗口失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 直接调用 user32 的鼠标移动（仅 FFI 可用时使用）。 */
function moveMouseDirect(bindings: Win32Bindings, x: number, y: number): DriverResult<void> {
  try {
    const ok = bindings.setCursorPos(x, y)
    if (!ok) {
      return { ok: false, error: `SetCursorPos 未能把光标移到 (${x}, ${y})，可能超出了屏幕范围或被会话锁定。` }
    }
    return { ok: true, data: undefined }
  } catch (error) {
    return { ok: false, error: `移动鼠标失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function moveMouse(x: number, y: number): MaybePromise<DriverResult<void>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<void>('moveMouse', { x, y })
  return moveMouseDirect(bindings, x, y)
}

function clickMouse(operation: ComputerUsePointerOperation): MaybePromise<DriverResult<void>> {
  const bindings = getBindings()
  if (!bindings) {
    return sendInjectionCommand<void>('clickMouse', {
      x: operation.x,
      y: operation.y,
      button: operation.button,
      doubleClick: operation.doubleClick,
    })
  }
  const moved = moveMouseDirect(bindings, operation.x, operation.y)
  if (!moved.ok) return moved
  const downFlag = operation.button === 'left' ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_RIGHTDOWN
  const upFlag = operation.button === 'left' ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_RIGHTUP
  const clicks = operation.doubleClick ? 2 : 1
  const records: InputRecord[] = []
  for (let index = 0; index < clicks; index++) {
    records.push({ kind: 'mouse', dx: 0, dy: 0, mouseData: 0, dwFlags: downFlag })
    records.push({ kind: 'mouse', dx: 0, dy: 0, mouseData: 0, dwFlags: upFlag })
  }
  return sendRecords(records)
}

function dragMouse(fromX: number, fromY: number, toX: number, toY: number): MaybePromise<DriverResult<void>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<void>('dragMouse', { fromX, fromY, toX, toY })
  const start = moveMouseDirect(bindings, fromX, fromY)
  if (!start.ok) return start
  const pressed = sendRecords([{ kind: 'mouse', dx: 0, dy: 0, mouseData: 0, dwFlags: MOUSEEVENTF_LEFTDOWN }])
  if (!pressed.ok) return pressed
  const moved = moveMouseDirect(bindings, toX, toY)
  if (!moved.ok) return moved
  return sendRecords([{ kind: 'mouse', dx: 0, dy: 0, mouseData: 0, dwFlags: MOUSEEVENTF_LEFTUP }])
}

function scrollMouse(x: number, y: number, amount: number): MaybePromise<DriverResult<void>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<void>('scrollMouse', { x, y, amount })
  const moved = moveMouseDirect(bindings, x, y)
  if (!moved.ok) return moved
  // 正值向下滚：Windows 的滚轮增量正数表示向上，因此取反。
  const delta = -Math.sign(amount) * Math.min(Math.abs(Math.round(amount)), 30) * WHEEL_DELTA
  return sendRecords([{ kind: 'mouse', dx: 0, dy: 0, mouseData: delta, dwFlags: MOUSEEVENTF_WHEEL }])
}

function typeText(text: string): MaybePromise<DriverResult<void>> {
  if (!getBindings()) return sendInjectionCommand<void>('typeText', { text })
  if (text.length === 0) {
    return { ok: false, error: '要输入的文本为空。' }
  }
  const records: InputRecord[] = []
  // 逐 UTF-16 码元投递 Unicode 事件，可覆盖中文与表情符号。
  for (let index = 0; index < text.length; index++) {
    const codeUnit = text.charCodeAt(index)
    records.push({ kind: 'keyboard', vk: 0, scan: codeUnit, dwFlags: KEYEVENTF_UNICODE })
    records.push({ kind: 'keyboard', vk: 0, scan: codeUnit, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP })
  }
  return sendRecords(records)
}

function modifierRecords(modifiers: ComputerUseModifiers, pressed: boolean): InputRecord[] {
  const sequence: Array<{ vk: number; active: boolean }> = [
    { vk: VK_CONTROL, active: modifiers.ctrl },
    { vk: VK_MENU, active: modifiers.alt },
    { vk: VK_SHIFT, active: modifiers.shift },
  ]
  const active = sequence.filter((item) => item.active)
  const ordered = pressed ? active : [...active].reverse()
  return ordered.map((item) => ({
    kind: 'keyboard',
    vk: item.vk,
    scan: 0,
    dwFlags: pressed ? 0 : KEYEVENTF_KEYUP,
  }))
}

/** 把单个字符解析为虚拟键码（借助 VkKeyScanW，自动带出 shift 状态）。 */
function resolveCharKey(codeUnit: number): { vk: number; needsShift: boolean } | null {
  const bindings = getBindings()
  if (!bindings) return null
  const scanned = bindings.vkKeyScan(codeUnit)
  if (scanned === null) return null
  const vk = scanned & 0xff
  const shiftState = (scanned >> 8) & 0xff
  return { vk, needsShift: (shiftState & 0x01) === 1 }
}

function pressKey(key: string, modifiers: ComputerUseModifiers): MaybePromise<DriverResult<void>> {
  if (!getBindings()) return sendInjectionCommand<void>('pressKey', { key, modifiers })
  const normalized = key.trim().toLowerCase()
  let vk = VIRTUAL_KEY_MAP.get(normalized)
  let needsShift = false
  const isExtended = EXTENDED_KEY_NAMES.has(normalized)

  if (vk === undefined) {
    const codePoints = Array.from(normalized)
    if (codePoints.length !== 1) {
      return { ok: false, error: `按键 "${key}" 不是可识别的按键名，也不是单个字符。` }
    }
    const resolved = resolveCharKey(codePoints[0]!.charCodeAt(0))
    if (!resolved) {
      return { ok: false, error: `当前键盘布局无法映射按键 "${key}"。` }
    }
    vk = resolved.vk
    needsShift = resolved.needsShift
  }

  const effectiveModifiers: ComputerUseModifiers = {
    ctrl: modifiers.ctrl,
    alt: modifiers.alt,
    shift: modifiers.shift || needsShift,
  }

  const records: InputRecord[] = [
    ...modifierRecords(effectiveModifiers, true),
    { kind: 'keyboard', vk, scan: 0, dwFlags: isExtended ? KEYEVENTF_EXTENDEDKEY : 0 },
    { kind: 'keyboard', vk, scan: 0, dwFlags: (isExtended ? KEYEVENTF_EXTENDEDKEY : 0) | KEYEVENTF_KEYUP },
    ...modifierRecords(effectiveModifiers, false),
  ]
  return sendRecords(records)
}

async function captureScreen(): Promise<DriverResult<ComputerUseScreenCapture>> {
  return captureScreenWithElectron()
}

function permissionStatus(): ComputerUsePermissionStatus {
  return buildWin32PermissionStatus()
}

/** Windows 驱动实例。 */
export const win32Driver: ComputerUseDriver = {
  name: 'win32-user32',
  // 注入能力来自两处：Bun 运行时可直接 dlopen user32.dll；Electron 主进程则依赖
  // 随应用分发的 Bun 编译辅助进程（resources/bin/computer-use-helper）。
  isSupported: () => process.platform === 'win32' && (getBindings() !== null || isInjectionHelperAvailable()),
  listWindows,
  focusWindow,
  moveMouse,
  clickMouse,
  dragMouse,
  scrollMouse,
  typeText,
  pressKey,
  captureScreen,
  permissionStatus,
}

/** 仅供测试与诊断：重置惰性加载缓存。 */
export function resetWin32BindingsForTest(): void {
  bindingsCache = undefined
  bindingsError = null
}
