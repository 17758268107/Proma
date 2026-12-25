/**
 * 受管浏览器捏合缩放策略（v0.23.0 能力 + v0.23.8 补全对齐）。
 *
 * 触控板双指捏合与 Ctrl+滚轮都会以带 control 修饰的 mouseWheel 事件到达原生页面；
 * 主进程按事件量换算成温和的乘性缩放，并夹在安全区间内。
 * 同时开启 Chromium 原生视觉缩放，让 macOS 的 gesturePinch 在页面内部同样生效。
 */

/** 单页缩放允许的最小/最大倍率（相对页面默认大小）。 */
export const BROWSER_PAGE_ZOOM_MIN = 0.5
export const BROWSER_PAGE_ZOOM_MAX = 3

/** 原生视觉（双指捏合）缩放范围：不允许缩到 100% 以下，避免页面不可读。 */
export const BROWSER_VISUAL_ZOOM_MIN = 1
export const BROWSER_VISUAL_ZOOM_MAX = 5

/** 一个标准滚轮格（100 单位）对应的缩放比例；精确触控板的小 delta 按比例缩小。 */
const ZOOM_RATIO_PER_TICK = 0.1
/** 单个事件最多折算成的滚轮格数，防止惯性滚动或异常大 delta 造成跳变。 */
const MAX_TICKS_PER_EVENT = 3

/** 将缩放倍率夹到允许区间并保留两位小数。 */
export function clampBrowserPageZoom(factor: number): number {
  if (!Number.isFinite(factor)) return BROWSER_PAGE_ZOOM_MIN
  const rounded = Math.round(factor * 100) / 100
  return Math.min(BROWSER_PAGE_ZOOM_MAX, Math.max(BROWSER_PAGE_ZOOM_MIN, rounded))
}

/**
 * 根据一次捏合/滚轮事件换算新的缩放倍率。
 *
 * deltaY < 0（向上滚动、双指放大）表示放大，deltaY > 0 表示缩小。
 */
export function resolveBrowserPageZoom(currentFactor: number, deltaY: number): number {
  const current = clampBrowserPageZoom(currentFactor)
  if (!Number.isFinite(deltaY) || deltaY === 0) return current
  const ticks = Math.max(-MAX_TICKS_PER_EVENT, Math.min(MAX_TICKS_PER_EVENT, deltaY / 100))
  return clampBrowserPageZoom(current * Math.exp(-ticks * ZOOM_RATIO_PER_TICK))
}
