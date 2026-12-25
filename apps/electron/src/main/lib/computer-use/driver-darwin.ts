/**
 * macOS Computer Use 驱动（bun:ffi + CoreGraphics / ApplicationServices / CoreFoundation）
 *
 * - 事件注入：`CGEventCreateMouseEvent` / `CGEventCreateKeyboardEvent` /
 *   `CGEventCreateScrollWheelEvent` + `CGEventPost`；输入文本用
 *   `CGEventKeyboardSetUnicodeString` 直接投递 Unicode（不逐键模拟）。
 * - 窗口枚举：`CGWindowListCopyWindowInfo`（标题、属主 pid、位置尺寸）。
 * - 窗口聚焦：Accessibility API（`AXUIElementCreateApplication` +
 *   `AXUIElementSetAttributeValue`），与键鼠注入共用辅助功能权限。
 * - 权限检测：`AXIsProcessTrusted` 与 `CGPreflightScreenCaptureAccess`（macOS 11+，可选符号）。
 * - 截图：优先 Electron `desktopCapturer`，失败时回落到 `/usr/sbin/screencapture`。
 *
 * **惰性加载**：所有 dlopen 都发生在首次需要时并包在 try/catch 内；
 * 模块被 import 时不产生任何副作用。驱动不可用时方法返回可读中文错误。
 */

import { buildDarwinPermissionStatus } from '@proma/shared'
import type { ComputerUseModifiers, ComputerUsePermissionStatus } from '@proma/shared'
import { loadBunFfi } from './bun-ffi'
import type { FfiFunctionSpec, FfiLibrary } from './bun-ffi'
import { captureScreenWithElectron, captureScreenWithScreencapture, readPngDimensions } from './capture'
import { isInjectionHelperAvailable, sendInjectionCommand } from './injection-helper'
import { probeDarwinPermissionsWithElectron } from './darwin-permission-fallback'
import type {
  ComputerUseDriver,
  ComputerUsePointerOperation,
  ComputerUseScreenCapture,
  ComputerUseWindowInfo,
  DriverResult,
  MaybePromise,
} from './types'

// ===== CoreGraphics 常量 =====

const K_CG_EVENT_LEFT_MOUSE_DOWN = 1
const K_CG_EVENT_LEFT_MOUSE_UP = 2
const K_CG_EVENT_RIGHT_MOUSE_DOWN = 3
const K_CG_EVENT_RIGHT_MOUSE_UP = 4
const K_CG_EVENT_MOUSE_MOVED = 5
const K_CG_EVENT_LEFT_MOUSE_DRAGGED = 6

/** kCGHIDEventTap */
const K_CG_EVENT_TAP = 0
/** kCGScrollEventUnitLine */
const K_CG_SCROLL_EVENT_UNIT_LINE = 1

const K_CG_EVENT_FLAG_MASK_SHIFT = 0x20000
const K_CG_EVENT_FLAG_MASK_CONTROL = 0x40000
const K_CG_EVENT_FLAG_MASK_ALTERNATE = 0x80000

/** kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements */
const WINDOW_LIST_OPTIONS = 1 | 16
/** 只保留普通图层窗口（过滤菜单栏、桌面图标与浮动面板） */
const NORMAL_WINDOW_LAYER = 0

/** kCFStringEncodingUTF8 */
const K_CF_STRING_ENCODING_UTF8 = 0x08000100
/** kCFNumberDoubleType */
const K_CF_NUMBER_DOUBLE_TYPE = 6

/** 辅助功能属性名（常量字符串值与 kAX*Attribute 一致）。 */
const AX_ATTR_WINDOWS = 'AXWindows'
const AX_ATTR_TITLE = 'AXTitle'
const AX_ATTR_MAIN = 'AXMain'
const AX_ATTR_FOCUSED = 'AXFocused'
const AX_ATTR_FRONTMOST = 'AXFrontmost'
const AX_ATTR_FOCUSED_APPLICATION = 'AXFocusedApplication'

/** 单个 UTF-16 码元数量上限（UniCharCount 在部分系统上是 16 位）。 */
const MAX_UNICODE_CODE_UNITS = 2000

/** 虚拟键码（ANSI 布局）。 */
const KEY_CODE_MAP = new Map<string, number>([
  ['enter', 0x24],
  ['return', 0x24],
  ['tab', 0x30],
  ['escape', 0x35],
  ['esc', 0x35],
  ['space', 0x31],
  ['backspace', 0x33],
  ['delete', 0x75],
  ['insert', 0x72],
  ['home', 0x73],
  ['end', 0x77],
  ['pageup', 0x74],
  ['pagedown', 0x79],
  ['up', 0x7e],
  ['down', 0x7d],
  ['left', 0x7b],
  ['right', 0x7c],
  ['f1', 0x7a],
  ['f2', 0x78],
  ['f3', 0x63],
  ['f4', 0x76],
  ['f5', 0x60],
  ['f6', 0x61],
  ['f7', 0x62],
  ['f8', 0x64],
  ['f9', 0x65],
  ['f10', 0x6d],
  ['f11', 0x67],
  ['f12', 0x6f],
  ['a', 0x00], ['s', 0x01], ['d', 0x02], ['f', 0x03], ['h', 0x04], ['g', 0x05],
  ['z', 0x06], ['x', 0x07], ['c', 0x08], ['v', 0x09], ['b', 0x0b], ['q', 0x0c],
  ['w', 0x0d], ['e', 0x0e], ['r', 0x0f], ['y', 0x10], ['t', 0x11], ['o', 0x1f],
  ['u', 0x20], ['i', 0x22], ['p', 0x23], ['l', 0x25], ['j', 0x26], ['k', 0x28],
  ['n', 0x2d], ['m', 0x2e],
  ['1', 0x12], ['2', 0x13], ['3', 0x14], ['4', 0x15], ['6', 0x16], ['5', 0x17],
  ['9', 0x19], ['7', 0x1a], ['8', 0x1c], ['0', 0x1d],
])

// ===== 符号表（按框架分组，分组加载以便单独降级） =====

const CORE_GRAPHICS_SYMBOLS: Record<string, FfiFunctionSpec> = {
  CGEventCreateMouseEvent: { args: ['pointer', 'u32', 'f64', 'f64', 'i32'], returns: 'pointer' },
  CGEventCreateKeyboardEvent: { args: ['pointer', 'u16', 'u8'], returns: 'pointer' },
  CGEventCreateScrollWheelEvent: { args: ['pointer', 'u32', 'u32', 'i32'], returns: 'pointer' },
  CGEventPost: { args: ['u32', 'pointer'], returns: 'void' },
  CGEventSetFlags: { args: ['pointer', 'u64'], returns: 'void' },
  CGEventKeyboardSetUnicodeString: { args: ['pointer', 'u32', 'pointer'], returns: 'void' },
}

const ACCESSIBILITY_SYMBOLS: Record<string, FfiFunctionSpec> = {
  AXIsProcessTrusted: { args: [], returns: 'u8' },
  AXUIElementCreateApplication: { args: ['i32'], returns: 'pointer' },
  AXUIElementCreateSystemWide: { args: [], returns: 'pointer' },
  AXUIElementCopyAttributeValue: { args: ['pointer', 'pointer', 'pointer'], returns: 'i32' },
  AXUIElementSetAttributeValue: { args: ['pointer', 'pointer', 'pointer'], returns: 'i32' },
}

const CORE_FOUNDATION_SYMBOLS: Record<string, FfiFunctionSpec> = {
  CFRelease: { args: ['pointer'], returns: 'void' },
  CFRetain: { args: ['pointer'], returns: 'pointer' },
  CFStringCreateWithCString: { args: ['pointer', 'pointer', 'u32'], returns: 'pointer' },
  CFStringGetCString: { args: ['pointer', 'pointer', 'i64', 'u32'], returns: 'u8' },
  CFArrayGetCount: { args: ['pointer'], returns: 'i64' },
  CFArrayGetValueAtIndex: { args: ['pointer', 'i64'], returns: 'pointer' },
  CFDictionaryGetValue: { args: ['pointer', 'pointer'], returns: 'pointer' },
  CFNumberGetValue: { args: ['pointer', 'u32', 'pointer'], returns: 'u8' },
  CFDataCreate: { args: ['pointer', 'pointer', 'i64'], returns: 'pointer' },
  CFPropertyListCreateWithData: { args: ['pointer', 'pointer', 'u32', 'pointer', 'pointer'], returns: 'pointer' },
}

/** 窗口列表：文档归属 ApplicationServices（真实实现在 SkyLight），两处都试一次。 */
const WINDOW_LIST_SYMBOLS: Record<string, FfiFunctionSpec> = {
  CGWindowListCopyWindowInfo: { args: ['u32', 'u32'], returns: 'pointer' },
}

/** 可选符号（macOS 11+）：屏幕录制预检。 */
const SCREEN_RECORDING_SYMBOLS: Record<string, FfiFunctionSpec> = {
  CGPreflightScreenCaptureAccess: { args: [], returns: 'u8' },
}

const CORE_GRAPHICS_PATH = '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics'
const APPLICATION_SERVICES_PATH = '/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices'
const CORE_FOUNDATION_PATH = '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation'

// ===== 惰性加载 =====

interface MacBindings {
  readonly coreGraphics: FfiLibrary
  readonly accessibility: FfiLibrary
  readonly coreFoundation: FfiLibrary
  readonly windowList: FfiLibrary | null
  readonly screenRecording: FfiLibrary | null
}

let bindingsCache: MacBindings | null | undefined
let bindingsError: string | null = null

function dlopenQuiet(path: string, symbols: Record<string, FfiFunctionSpec>): FfiLibrary | null {
  const ffi = loadBunFfi()
  if (!ffi) return null
  try {
    const library = ffi.dlopen(path, symbols)
    console.log(`[Computer Use] 已加载 ${path}（惰性 dlopen）`)
    return library
  } catch (error) {
    console.warn(`[Computer Use] 加载 ${path} 失败:`, error)
    return null
  }
}

function getBindings(): MacBindings | null {
  if (bindingsCache !== undefined) return bindingsCache
  if (process.platform !== 'darwin') {
    bindingsError = '当前操作系统不是 macOS，无法使用 CoreGraphics 事件注入。'
    bindingsCache = null
    return null
  }
  try {
    const coreGraphics = dlopenQuiet(CORE_GRAPHICS_PATH, CORE_GRAPHICS_SYMBOLS)
    const accessibility = dlopenQuiet(APPLICATION_SERVICES_PATH, ACCESSIBILITY_SYMBOLS)
    const coreFoundation = dlopenQuiet(CORE_FOUNDATION_PATH, CORE_FOUNDATION_SYMBOLS)
    if (!coreGraphics || !accessibility || !coreFoundation) {
      bindingsError = '未能加载 CoreGraphics / ApplicationServices / CoreFoundation，无法注入键鼠事件。'
      bindingsCache = null
      return null
    }
    const windowList =
      dlopenQuiet(APPLICATION_SERVICES_PATH, WINDOW_LIST_SYMBOLS) ?? dlopenQuiet(CORE_GRAPHICS_PATH, WINDOW_LIST_SYMBOLS)
    const screenRecording = dlopenQuiet(CORE_GRAPHICS_PATH, SCREEN_RECORDING_SYMBOLS)
    bindingsCache = { coreGraphics, accessibility, coreFoundation, windowList, screenRecording }
    return bindingsCache
  } catch (error) {
    bindingsError = `加载 macOS 系统框架失败：${error instanceof Error ? error.message : String(error)}`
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
      'macOS 桌面注入驱动不可用（未能加载 bun:ffi 或系统框架），无法执行该操作。',
  }
}

function call(library: FfiLibrary, name: string, args: unknown[]): unknown {
  const fn = library.symbols[name]
  if (typeof fn !== 'function') {
    throw new Error(`系统框架缺少导出 ${name}`)
  }
  return fn(...args)
}

function toPointer(value: unknown): number {
  if (value === null || value === undefined) return 0
  return Number(value)
}

// ===== CoreFoundation 辅助 =====

function createCFString(text: string): number | null {
  const bindings = getBindings()
  const ffi = loadBunFfi()
  if (!bindings || !ffi) return null
  const buffer = Buffer.from(`${text}\u0000`, 'utf-8')
  try {
    const value = toPointer(call(bindings.coreFoundation, 'CFStringCreateWithCString', [null, ffi.ptr(buffer), K_CF_STRING_ENCODING_UTF8]))
    return value === 0 ? null : value
  } catch {
    return null
  }
}

function readCFString(pointer: number): string {
  const bindings = getBindings()
  const ffi = loadBunFfi()
  if (!bindings || !ffi || pointer === 0) return ''
  const buffer = Buffer.alloc(4096)
  try {
    const ok = toPointer(call(bindings.coreFoundation, 'CFStringGetCString', [pointer, ffi.ptr(buffer), buffer.length, K_CF_STRING_ENCODING_UTF8]))
    if (ok === 0) return ''
    const decoded = buffer.toString('utf-8')
    const nul = decoded.indexOf('\u0000')
    return nul >= 0 ? decoded.slice(0, nul) : decoded
  } catch {
    return ''
  }
}

function readCFNumberDouble(pointer: number): number {
  const bindings = getBindings()
  const ffi = loadBunFfi()
  if (!bindings || !ffi || pointer === 0) return 0
  const buffer = Buffer.alloc(8)
  try {
    const ok = toPointer(call(bindings.coreFoundation, 'CFNumberGetValue', [pointer, K_CF_NUMBER_DOUBLE_TYPE, ffi.ptr(buffer)]))
    if (ok === 0) return 0
    return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getFloat64(0, true)
  } catch {
    return 0
  }
}

function releasePointer(pointer: number | null): void {
  const bindings = getBindings()
  if (!bindings || pointer === null || pointer === 0) return
  try {
    call(bindings.coreFoundation, 'CFRelease', [pointer])
  } catch {
    // 释放失败不影响主流程
  }
}

/**
 * 取得 `kCFBooleanTrue` 单例指针。
 *
 * CFBoolean 是全局单例且没有公开的构造入口，这里用 OpenStep plist 解析
 * `{v = YES;}` 得到该单例，再缓存复用。失败时返回 null（调用方跳过该属性设置）。
 */
let cfBooleanTrueCache: number | null = null

function cfBooleanTrue(): number | null {
  if (cfBooleanTrueCache !== null) return cfBooleanTrueCache
  const bindings = getBindings()
  const ffi = loadBunFfi()
  if (!bindings || !ffi) return null
  try {
    const plistBytes = Buffer.from('{v = YES;}', 'utf-8')
    const data = toPointer(call(bindings.coreFoundation, 'CFDataCreate', [null, ffi.ptr(plistBytes), plistBytes.length]))
    if (data === 0) return null
    try {
      const plist = toPointer(call(bindings.coreFoundation, 'CFPropertyListCreateWithData', [null, data, 0, null, null]))
      if (plist === 0) return null
      try {
        const key = createCFString('v')
        if (key === null) return null
        const value = toPointer(call(bindings.coreFoundation, 'CFDictionaryGetValue', [plist, key]))
        releasePointer(key)
        if (value === 0) return null
        // 单例由 CoreFoundation 持有，不释放
        cfBooleanTrueCache = value
        return value
      } finally {
        releasePointer(plist)
      }
    } finally {
      releasePointer(data)
    }
  } catch (error) {
    console.warn('[Computer Use] 获取 kCFBooleanTrue 失败:', error)
    return null
  }
}

// ===== 事件注入 =====

function postEvent(event: number): void {
  const bindings = getBindings()
  if (!bindings || event === 0) return
  try {
    call(bindings.coreGraphics, 'CGEventPost', [K_CG_EVENT_TAP, event])
  } finally {
    releasePointer(event)
  }
}

function createMouseEvent(type: number, x: number, y: number, clickCount: number): number {
  const bindings = getBindings()
  if (!bindings) return 0
  try {
    return toPointer(call(bindings.coreGraphics, 'CGEventCreateMouseEvent', [null, type, x, y, clickCount]))
  } catch {
    return 0
  }
}

/** 直接投递鼠标移动事件（仅 FFI 可用时使用）。 */
function moveMouseSync(x: number, y: number): DriverResult<void> {
  if (!getBindings()) return unavailableError()
  const event = createMouseEvent(K_CG_EVENT_MOUSE_MOVED, x, y, 0)
  if (event === 0) {
    return { ok: false, error: '创建鼠标移动事件失败（CGEventCreateMouseEvent 返回空）。' }
  }
  postEvent(event)
  return { ok: true, data: undefined }
}

function moveMouse(x: number, y: number): MaybePromise<DriverResult<void>> {
  if (!getBindings()) return sendInjectionCommand<void>('moveMouse', { x, y })
  return moveMouseSync(x, y)
}

function clickMouse(operation: ComputerUsePointerOperation): MaybePromise<DriverResult<void>> {
  if (!getBindings()) {
    return sendInjectionCommand<void>('clickMouse', {
      x: operation.x,
      y: operation.y,
      button: operation.button,
      doubleClick: operation.doubleClick,
    })
  }
  const downType = operation.button === 'left' ? K_CG_EVENT_LEFT_MOUSE_DOWN : K_CG_EVENT_RIGHT_MOUSE_DOWN
  const upType = operation.button === 'left' ? K_CG_EVENT_LEFT_MOUSE_UP : K_CG_EVENT_RIGHT_MOUSE_UP
  const moved = moveMouseSync(operation.x, operation.y)
  if (!moved.ok) return moved

  const rounds = operation.doubleClick ? 2 : 1
  for (let index = 0; index < rounds; index++) {
    const clickCount = operation.doubleClick && index === 1 ? 2 : 1
    const down = createMouseEvent(downType, operation.x, operation.y, clickCount)
    if (down === 0) return { ok: false, error: '创建鼠标按下事件失败。' }
    postEvent(down)
    const up = createMouseEvent(upType, operation.x, operation.y, clickCount)
    if (up === 0) return { ok: false, error: '创建鼠标抬起事件失败。' }
    postEvent(up)
  }
  return { ok: true, data: undefined }
}

function dragMouse(fromX: number, fromY: number, toX: number, toY: number): MaybePromise<DriverResult<void>> {
  if (!getBindings()) return sendInjectionCommand<void>('dragMouse', { fromX, fromY, toX, toY })
  const start = moveMouseSync(fromX, fromY)
  if (!start.ok) return start
  const down = createMouseEvent(K_CG_EVENT_LEFT_MOUSE_DOWN, fromX, fromY, 1)
  if (down === 0) return { ok: false, error: '创建拖拽按下事件失败。' }
  postEvent(down)
  const dragging = createMouseEvent(K_CG_EVENT_LEFT_MOUSE_DRAGGED, toX, toY, 1)
  if (dragging === 0) return { ok: false, error: '创建拖拽移动事件失败。' }
  postEvent(dragging)
  const up = createMouseEvent(K_CG_EVENT_LEFT_MOUSE_UP, toX, toY, 1)
  if (up === 0) return { ok: false, error: '创建拖拽抬起事件失败。' }
  postEvent(up)
  return { ok: true, data: undefined }
}

function scrollMouse(x: number, y: number, amount: number): MaybePromise<DriverResult<void>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<void>('scrollMouse', { x, y, amount })
  const moved = moveMouseSync(x, y)
  if (!moved.ok) return moved
  try {
    // 正值向下滚：CG 滚轮事件里负值表示向下（远离用户）
    const delta = -Math.sign(amount) * Math.min(Math.abs(Math.round(amount)), 30)
    const event = toPointer(
      call(bindings.coreGraphics, 'CGEventCreateScrollWheelEvent', [null, K_CG_SCROLL_EVENT_UNIT_LINE, 1, Math.round(delta)]),
    )
    if (event === 0) {
      return { ok: false, error: '创建滚轮事件失败（CGEventCreateScrollWheelEvent 返回空）。' }
    }
    postEvent(event)
    return { ok: true, data: undefined }
  } catch (error) {
    return { ok: false, error: `滚动失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function sendUnicodeText(text: string): DriverResult<void> {
  const bindings = getBindings()
  const ffi = loadBunFfi()
  if (!bindings || !ffi) return unavailableError()
  try {
    const codeUnits = Uint16Array.from(text, (char) => char.charCodeAt(0))
    const limited = codeUnits.length > MAX_UNICODE_CODE_UNITS ? codeUnits.subarray(0, MAX_UNICODE_CODE_UNITS) : codeUnits
    const down = toPointer(call(bindings.coreGraphics, 'CGEventCreateKeyboardEvent', [null, 0, 1]))
    if (down === 0) {
      return { ok: false, error: '创建键盘按下事件失败。' }
    }
    call(bindings.coreGraphics, 'CGEventKeyboardSetUnicodeString', [down, limited.length, ffi.ptr(limited)])
    postEvent(down)

    const up = toPointer(call(bindings.coreGraphics, 'CGEventCreateKeyboardEvent', [null, 0, 0]))
    if (up === 0) {
      return { ok: false, error: '创建键盘抬起事件失败。' }
    }
    call(bindings.coreGraphics, 'CGEventKeyboardSetUnicodeString', [up, limited.length, ffi.ptr(limited)])
    postEvent(up)
    if (limited.length < codeUnits.length) {
      return { ok: false, error: `文本过长，只投递了前 ${limited.length} 个字符。` }
    }
    return { ok: true, data: undefined }
  } catch (error) {
    return { ok: false, error: `输入文本失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function typeText(text: string): MaybePromise<DriverResult<void>> {
  if (!getBindings()) return sendInjectionCommand<void>('typeText', { text })
  if (text.length === 0) {
    return { ok: false, error: '要输入的文本为空。' }
  }
  return sendUnicodeText(text)
}

function modifierFlags(modifiers: ComputerUseModifiers): number {
  let flags = 0
  if (modifiers.ctrl) flags |= K_CG_EVENT_FLAG_MASK_CONTROL
  if (modifiers.alt) flags |= K_CG_EVENT_FLAG_MASK_ALTERNATE
  if (modifiers.shift) flags |= K_CG_EVENT_FLAG_MASK_SHIFT
  return flags
}

function pressKey(key: string, modifiers: ComputerUseModifiers): MaybePromise<DriverResult<void>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<void>('pressKey', { key, modifiers })
  const normalized = key.trim().toLowerCase()
  const keyCode = KEY_CODE_MAP.get(normalized)
  if (keyCode === undefined) {
    // 未映射的字符退回 Unicode 事件，保证仍能输入
    if (Array.from(normalized).length === 1) {
      return sendUnicodeText(normalized)
    }
    return { ok: false, error: `按键 "${key}" 在 macOS 上没有对应的虚拟键码。` }
  }

  try {
    const flags = modifierFlags(modifiers)
    const down = toPointer(call(bindings.coreGraphics, 'CGEventCreateKeyboardEvent', [null, keyCode, 1]))
    if (down === 0) {
      return { ok: false, error: '创建按键按下事件失败。' }
    }
    if (flags !== 0) {
      call(bindings.coreGraphics, 'CGEventSetFlags', [down, BigInt(flags)])
    }
    postEvent(down)

    const up = toPointer(call(bindings.coreGraphics, 'CGEventCreateKeyboardEvent', [null, keyCode, 0]))
    if (up === 0) {
      return { ok: false, error: '创建按键抬起事件失败。' }
    }
    if (flags !== 0) {
      call(bindings.coreGraphics, 'CGEventSetFlags', [up, BigInt(flags)])
    }
    postEvent(up)
    return { ok: true, data: undefined }
  } catch (error) {
    return { ok: false, error: `按键失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

// ===== 窗口枚举与聚焦 =====

interface RawWindow {
  readonly windowNumber: number
  readonly ownerName: string
  readonly ownerPid: number
  readonly name: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly layer: number
}

function readNumberFromDictionary(dictionary: number, keyPointer: number): number {
  const bindings = getBindings()
  if (!bindings || dictionary === 0 || keyPointer === 0) return 0
  try {
    return toPointer(call(bindings.coreFoundation, 'CFDictionaryGetValue', [dictionary, keyPointer]))
  } catch {
    return 0
  }
}

function readStringFromDictionary(dictionary: number, keyPointer: number): string {
  return readCFString(readNumberFromDictionary(dictionary, keyPointer))
}

/** 读取单个窗口字典；不符合条件（图层/尺寸）时返回 null。 */
function readRawWindow(entry: number): RawWindow | null {
  const bindings = getBindings()
  if (!bindings) return null
  const keys = {
    ownerName: createCFString('CGWindowOwnerName'),
    name: createCFString('CGWindowName'),
    bounds: createCFString('CGWindowBounds'),
    layer: createCFString('CGWindowLayer'),
    number: createCFString('CGWindowNumber'),
    ownerPid: createCFString('CGWindowOwnerPID'),
    x: createCFString('X'),
    y: createCFString('Y'),
    width: createCFString('Width'),
    height: createCFString('Height'),
  }
  try {
    const layer = readCFNumberDouble(readNumberFromDictionary(entry, keys.layer ?? 0))
    if (layer !== NORMAL_WINDOW_LAYER) return null
    const bounds = readNumberFromDictionary(entry, keys.bounds ?? 0)
    const x = readCFNumberDouble(readNumberFromDictionary(bounds, keys.x ?? 0))
    const y = readCFNumberDouble(readNumberFromDictionary(bounds, keys.y ?? 0))
    const width = readCFNumberDouble(readNumberFromDictionary(bounds, keys.width ?? 0))
    const height = readCFNumberDouble(readNumberFromDictionary(bounds, keys.height ?? 0))
    if (width <= 0 || height <= 0) return null
    const ownerName = readStringFromDictionary(entry, keys.ownerName ?? 0)
    const name = readStringFromDictionary(entry, keys.name ?? 0)
    if (ownerName.trim().length === 0 && name.trim().length === 0) return null
    return {
      windowNumber: Math.round(readCFNumberDouble(readNumberFromDictionary(entry, keys.number ?? 0))),
      ownerName,
      ownerPid: Math.round(readCFNumberDouble(readNumberFromDictionary(entry, keys.ownerPid ?? 0))),
      name,
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      layer: Math.round(layer),
    }
  } catch {
    return null
  }
}

/** 当前获得焦点的应用标题（无法取得时返回 null）。 */
function focusedApplicationTitle(): string | null {
  const bindings = getBindings()
  const ffi = loadBunFfi()
  if (!bindings || !ffi) return null
  try {
    const systemWide = toPointer(call(bindings.accessibility, 'AXUIElementCreateSystemWide', []))
    if (systemWide === 0) return null
    try {
      const attr = createCFString(AX_ATTR_FOCUSED_APPLICATION)
      if (attr === null) return null
      const outBuffer = Buffer.alloc(8)
      const error = Number(call(bindings.accessibility, 'AXUIElementCopyAttributeValue', [systemWide, attr, ffi.ptr(outBuffer)]))
      const appElement = Number(outBuffer.readBigUInt64LE(0))
      if (error !== 0 || appElement === 0) return null
      const titleAttr = createCFString(AX_ATTR_TITLE)
      if (titleAttr === null) return null
      const titleBuffer = Buffer.alloc(8)
      const titleError = Number(call(bindings.accessibility, 'AXUIElementCopyAttributeValue', [appElement, titleAttr, ffi.ptr(titleBuffer)]))
      const titlePointer = Number(titleBuffer.readBigUInt64LE(0))
      if (titleError !== 0 || titlePointer === 0) return null
      return readCFString(titlePointer)
    } finally {
      releasePointer(systemWide)
    }
  } catch {
    return null
  }
}

/** 直接经 CoreGraphics 枚举窗口（仅 FFI 可用时使用）。 */
function listWindowsSync(): DriverResult<ComputerUseWindowInfo[]> {
  const bindings = getBindings()
  if (!bindings) return unavailableError()
  if (bindings.windowList === null) {
    return { ok: false, error: '当前 macOS 无法加载窗口列表接口（CGWindowListCopyWindowInfo 不可用）。' }
  }
  try {
    const infoList = toPointer(call(bindings.windowList, 'CGWindowListCopyWindowInfo', [WINDOW_LIST_OPTIONS, 0]))
    if (infoList === 0) {
      return { ok: false, error: 'CGWindowListCopyWindowInfo 未返回窗口列表。' }
    }
    try {
      const count = Number(call(bindings.coreFoundation, 'CFArrayGetCount', [infoList]))
      const raw: RawWindow[] = []
      for (let index = 0; index < count; index++) {
        const entry = toPointer(call(bindings.coreFoundation, 'CFArrayGetValueAtIndex', [infoList, index]))
        if (entry === 0) continue
        const window = readRawWindow(entry)
        if (window) raw.push(window)
      }
      const focusedApp = focusedApplicationTitle()
      const windows = raw.map((window) => ({
        handle: String(window.windowNumber),
        title: window.name.trim().length > 0 ? window.name : window.ownerName,
        x: window.x,
        y: window.y,
        width: window.width,
        height: window.height,
        isForeground: focusedApp !== null && window.ownerName === focusedApp,
        ownerPid: window.ownerPid > 0 ? window.ownerPid : undefined,
      }))
      return { ok: true, data: windows }
    } finally {
      releasePointer(infoList)
    }
  } catch (error) {
    return { ok: false, error: `枚举窗口失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function listWindows(): MaybePromise<DriverResult<ComputerUseWindowInfo[]>> {
  if (!getBindings()) return sendInjectionCommand<ComputerUseWindowInfo[]>('listWindows')
  return listWindowsSync()
}

/** 用 Accessibility API 把目标窗口切到前台。 */
function focusWindow(windowTitle: string): MaybePromise<DriverResult<ComputerUseWindowInfo>> {
  const bindings = getBindings()
  if (!bindings) return sendInjectionCommand<ComputerUseWindowInfo>('focusWindow', { windowTitle })

  const needle = windowTitle.trim().toLowerCase()
  if (needle.length === 0) {
    return { ok: false, error: 'windowTitle 不能为空。' }
  }
  const listed = listWindowsSync()
  if (!listed.ok) return listed
  const target =
    listed.data.find((item) => item.title.toLowerCase() === needle) ??
    listed.data.find((item) => item.title.toLowerCase().includes(needle))
  if (!target) {
    return {
      ok: false,
      error: `没有找到标题包含「${windowTitle}」的窗口。可先用 list_windows 确认目标窗口标题。`,
    }
  }

  const pid = target.ownerPid
  if (pid === undefined || pid <= 0) {
    // 拿不到 pid 时无法调用 AX，只能报告已定位到窗口
    return { ok: true, data: target }
  }

  const trusted = isProcessTrusted()
  if (trusted === false) {
    return { ok: false, error: `macOS 尚未授予辅助功能权限，无法聚焦窗口「${target.title}」。${buildDarwinPermissionStatus({ accessibility: false, screenRecording: null }).summary}` }
  }

  try {
    const appElement = toPointer(call(bindings.accessibility, 'AXUIElementCreateApplication', [pid]))
    if (appElement === 0) {
      return { ok: true, data: target }
    }
    const trueValue = cfBooleanTrue()
    try {
      const frontmostAttr = createCFString(AX_ATTR_FRONTMOST)
      if (frontmostAttr !== null && trueValue !== null) {
        call(bindings.accessibility, 'AXUIElementSetAttributeValue', [appElement, frontmostAttr, trueValue])
      }
      const windowsAttr = createCFString(AX_ATTR_WINDOWS)
      const ffi = loadBunFfi()
      if (windowsAttr !== null && ffi) {
        const outBuffer = Buffer.alloc(8)
        const error = Number(call(bindings.accessibility, 'AXUIElementCopyAttributeValue', [appElement, windowsAttr, ffi.ptr(outBuffer)]))
        const windowsPointer = Number(outBuffer.readBigUInt64LE(0))
        if (error === 0 && windowsPointer !== 0) {
          const count = Number(call(bindings.coreFoundation, 'CFArrayGetCount', [windowsPointer]))
          const titleAttr = createCFString(AX_ATTR_TITLE)
          const mainAttr = createCFString(AX_ATTR_MAIN)
          const focusedAttr = createCFString(AX_ATTR_FOCUSED)
          for (let index = 0; index < count; index++) {
            const windowElement = toPointer(call(bindings.coreFoundation, 'CFArrayGetValueAtIndex', [windowsPointer, index]))
            if (windowElement === 0) continue
            if (titleAttr === null) break
            const titleBuffer = Buffer.alloc(8)
            const titleError = Number(call(bindings.accessibility, 'AXUIElementCopyAttributeValue', [windowElement, titleAttr, ffi.ptr(titleBuffer)]))
            const titlePointer = Number(titleBuffer.readBigUInt64LE(0))
            const title = titleError === 0 && titlePointer !== 0 ? readCFString(titlePointer) : ''
            if (title.toLowerCase().includes(needle)) {
              if (mainAttr !== null && trueValue !== null) {
                call(bindings.accessibility, 'AXUIElementSetAttributeValue', [windowElement, mainAttr, trueValue])
              }
              if (focusedAttr !== null && trueValue !== null) {
                call(bindings.accessibility, 'AXUIElementSetAttributeValue', [windowElement, focusedAttr, trueValue])
              }
              break
            }
          }
          releasePointer(windowsPointer)
        }
      }
    } finally {
      releasePointer(appElement)
    }
    return { ok: true, data: target }
  } catch (error) {
    return { ok: false, error: `聚焦窗口失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function isProcessTrusted(): boolean | null {
  const bindings = getBindings()
  if (bindings) {
    try {
      return Number(call(bindings.accessibility, 'AXIsProcessTrusted', [])) === 1
    } catch {
      // 原生符号不可用时落到 Electron 回落
    }
  }
  // Electron 主进程没有 bun:ffi：改用 Electron 原生 systemPreferences 判断权限。
  return probeDarwinPermissionsWithElectron().accessibility
}

function screenRecordingGranted(): boolean | null {
  const bindings = getBindings()
  if (bindings && bindings.screenRecording) {
    try {
      return Number(call(bindings.screenRecording, 'CGPreflightScreenCaptureAccess', [])) === 1
    } catch {
      // 原生符号不可用时落到 Electron 回落
    }
  }
  return probeDarwinPermissionsWithElectron().screenRecording
}

function permissionStatus(): ComputerUsePermissionStatus {
  return buildDarwinPermissionStatus({
    accessibility: isProcessTrusted(),
    screenRecording: screenRecordingGranted(),
  })
}

async function captureScreen(): Promise<DriverResult<ComputerUseScreenCapture>> {
  const electronCapture = await captureScreenWithElectron()
  if (electronCapture.ok) return electronCapture
  const fallback = captureScreenWithScreencapture()
  if (!fallback.ok) {
    return { ok: false, error: `${electronCapture.error}；回落 screencapture 也失败：${fallback.error}` }
  }
  const dimensions = readPngDimensions(fallback.data.png)
  return {
    ok: true,
    data: {
      ...fallback.data,
      width: dimensions?.width ?? fallback.data.width,
      height: dimensions?.height ?? fallback.data.height,
    },
  }
}

/** macOS 驱动实例。 */
export const darwinDriver: ComputerUseDriver = {
  name: 'darwin-coregraphics',
  // 注入能力来自两处：Bun 运行时可直接 dlopen 系统框架；Electron 主进程则依赖
  // 随应用分发的 Bun 编译辅助进程（resources/bin/computer-use-helper）。
  isSupported: () => process.platform === 'darwin' && (getBindings() !== null || isInjectionHelperAvailable()),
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
export function resetDarwinBindingsForTest(): void {
  bindingsCache = undefined
  bindingsError = null
  cfBooleanTrueCache = null
}
