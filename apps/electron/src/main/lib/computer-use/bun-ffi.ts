/**
 * Bun 内置 FFI 运行时的惰性接入
 *
 * 严格约束：**模块被 import 时不得产生任何副作用**。
 * - `bun:ffi` 的加载（以及随后的 dlopen）只发生在首次真正需要注入时；
 * - 全部包在 try/catch 中，失败即返回 null，由调用方降级为可读错误；
 * - 在 Node / Electron 主进程（无 bun:ffi）下同样安全，不会抛出。
 */

/** FFI 函数签名（用字符串标签，避免依赖 bun:ffi 的枚举常量）。 */
export interface FfiFunctionSpec {
  readonly args: readonly string[]
  readonly returns: string
}

/** dlopen 后的库对象。 */
export interface FfiLibrary {
  readonly symbols: Record<string, ((...args: unknown[]) => unknown) | undefined>
  close(): void
}

/** JSCallback 实例。 */
export interface FfiCallbackHandle {
  readonly ptr: number | null
  close(): void
}

/** bun:ffi 命名空间（只声明本仓库用到的部分）。 */
export interface BunFfiRuntime {
  dlopen(path: string, symbols: Record<string, FfiFunctionSpec>): FfiLibrary
  JSCallback: new (callback: (...args: unknown[]) => unknown, definition: FfiFunctionSpec) => FfiCallbackHandle
  /** 把 JS 缓冲区别名成原生指针（bun:ffi 的 ptr）。 */
  ptr(view: NodeJS.ArrayBufferView | ArrayBufferLike | DataView, byteOffset?: number): number
}

let cachedRuntime: BunFfiRuntime | null | undefined

/**
 * 惰性加载 bun:ffi。
 *
 * 返回 null 表示当前运行时不具备 FFI 能力（例如主进程跑在 Node 上），
 * 调用方必须把这种情况降级为可读错误，而不是抛异常。
 */
export function loadBunFfi(): BunFfiRuntime | null {
  if (cachedRuntime !== undefined) return cachedRuntime
  try {
    const request = typeof require === 'function' ? require : null
    if (!request) {
      cachedRuntime = null
      return null
    }
    // 计算式模块名：打包器不会把它当成静态依赖，运行期才尝试解析。
    const mod = request('bun:' + 'ffi') as unknown
    if (!mod || typeof mod !== 'object') {
      cachedRuntime = null
      return null
    }
    const candidate = mod as Record<string, unknown>
    if (typeof candidate.dlopen !== 'function') {
      cachedRuntime = null
      return null
    }
    const JSCallback = candidate.JSCallback
    if (typeof JSCallback !== 'function') {
      cachedRuntime = null
      return null
    }
    if (typeof candidate.ptr !== 'function') {
      cachedRuntime = null
      return null
    }
    cachedRuntime = {
      dlopen: candidate.dlopen as BunFfiRuntime['dlopen'],
      JSCallback: JSCallback as BunFfiRuntime['JSCallback'],
      ptr: candidate.ptr as BunFfiRuntime['ptr'],
    }
    console.log('[Computer Use] 已加载 bun:ffi（惰性）')
  } catch (error) {
    // 只打一行摘要：这属于预期的降级路径，完整堆栈只会污染日志
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[Computer Use] bun:ffi 不可用（${message.split('\n')[0]}），桌面注入改由注入辅助进程执行`)
    cachedRuntime = null
  }
  return cachedRuntime
}

/** 当前运行时是否为 Bun（用于错误文案区分）。 */
export function isBunRuntime(): boolean {
  return typeof process.versions !== 'undefined' && process.versions.bun != null
}
