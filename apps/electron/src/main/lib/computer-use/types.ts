/**
 * Computer Use 驱动层统一契约
 *
 * 每个平台一个驱动实现（win32 / darwin），对外暴露同一组能力。
 * 驱动**必须惰性加载** OS 库：模块被 import 时不得产生任何副作用，
 * 否则 user32 / CoreGraphics 加载失败会拖垮整个主进程。
 *
 * 所有方法一律返回结构化结果（不抛未捕获异常）：
 * 驱动不可用或权限缺失时，调用方拿到的是可读中文错误。
 */

import type {
  ComputerUseModifiers,
  ComputerUsePermissionStatus,
  ComputerUseResolvedAction,
} from '@proma/shared'

/** 驱动执行结果：成功携带数据，失败携带中文错误。 */
export type DriverResult<T = void> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string }

/**
 * 允许同步或异步结果。
 *
 * Bun 运行时（单测、辅助进程）里驱动直连 FFI，返回同步结果；
 * Electron 主进程没有 bun:ffi，走注入辅助进程，返回 Promise。
 */
export type MaybePromise<T> = T | Promise<T>

/** 单个桌面窗口信息。 */
export interface ComputerUseWindowInfo {
  /** 平台窗口句柄（字符串化，便于跨层传递） */
  readonly handle: string
  readonly title: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** 是否当前前台窗口 */
  readonly isForeground: boolean
  /** 窗口所属进程 pid（macOS 聚焦窗口时按 pid 定位应用；Windows 可缺省） */
  readonly ownerPid?: number
}

/** 屏幕捕获结果。 */
export interface ComputerUseScreenCapture {
  /** PNG 二进制内容 */
  readonly png: Uint8Array
  /** 图像宽度（像素） */
  readonly width: number
  /** 图像高度（像素） */
  readonly height: number
  /** 主显示器缩放比例 */
  readonly scaleFactor: number
  /** 截图方式说明（用于返回给模型，便于判断精度） */
  readonly source: string
}

/** 键鼠注入的一次原子操作描述（供驱动内部复用）。 */
export interface ComputerUsePointerOperation {
  readonly x: number
  readonly y: number
  readonly button: 'left' | 'right'
  readonly doubleClick: boolean
}

/** 统一驱动接口。 */
export interface ComputerUseDriver {
  /** 平台与注入能力是否可用（不会触发 dlopen 之外的副作用） */
  isSupported(): boolean
  /** 枚举可见桌面窗口 */
  listWindows(): MaybePromise<DriverResult<ComputerUseWindowInfo[]>>
  /** 按标题聚焦窗口（大小写不敏感的子串匹配） */
  focusWindow(windowTitle: string): MaybePromise<DriverResult<ComputerUseWindowInfo>>
  /** 移动鼠标到绝对坐标 */
  moveMouse(x: number, y: number): MaybePromise<DriverResult<void>>
  /** 在绝对坐标点击（支持左右键与双击） */
  clickMouse(operation: ComputerUsePointerOperation): MaybePromise<DriverResult<void>>
  /** 从起点拖拽到终点 */
  dragMouse(fromX: number, fromY: number, toX: number, toY: number): MaybePromise<DriverResult<void>>
  /** 在指定坐标滚动（amount 正数向下、负数向上） */
  scrollMouse(x: number, y: number, amount: number): MaybePromise<DriverResult<void>>
  /** 输入文本（不模拟逐键，直接投递 Unicode） */
  typeText(text: string): MaybePromise<DriverResult<void>>
  /** 按下组合键 */
  pressKey(key: string, modifiers: ComputerUseModifiers): MaybePromise<DriverResult<void>>
  /** 截取屏幕 */
  captureScreen(): Promise<DriverResult<ComputerUseScreenCapture>>
  /** 结构化权限状态（含未授予时的具体开启步骤） */
  permissionStatus(): ComputerUsePermissionStatus
  /** 驱动名称（用于日志与返回体） */
  readonly name: string
}

/** 动作执行结果（驱动层与工具层共用）。 */
export interface ComputerUseActionOutcome {
  readonly ok: boolean
  /** 面向 Agent 的说明文本 */
  readonly text: string
  /** 结构化数据（窗口列表、截图路径等） */
  readonly data?: unknown
}

/** 把驱动结果转换为动作执行结果。 */
export function toActionOutcome<T>(result: DriverResult<T>, successText: (data: T) => string, dataMapper?: (data: T) => unknown): ComputerUseActionOutcome {
  if (result.ok) {
    return {
      ok: true,
      text: successText(result.data),
      ...(dataMapper ? { data: dataMapper(result.data) } : {}),
    }
  }
  return { ok: false, text: result.error }
}

/** 未支持平台驱动的占位动作类型（保证 switch 分支穷尽）。 */
export type ComputerUseDriverAction = ComputerUseResolvedAction
