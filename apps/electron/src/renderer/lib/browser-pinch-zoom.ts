/**
 * HTML 预览的捏合缩放策略（v0.23.0 能力 + v0.23.8 内嵌页面补全对齐）。
 *
 * 触控板双指捏合与 Ctrl+滚轮都会产生带 ctrlKey 的 wheel 事件；渲染层把它换算成
 * 温和的乘性缩放并夹在安全区间内，语义与受管浏览器的单页缩放保持一致。
 */

/** 预览缩放允许的最小/最大倍率。 */
export const PREVIEW_ZOOM_MIN = 0.5
export const PREVIEW_ZOOM_MAX = 3

/** 一个标准滚轮格（100 单位）对应的缩放比例；精确触控板的小 delta 按比例缩小。 */
const ZOOM_RATIO_PER_TICK = 0.1
/** 单个事件最多折算成的滚轮格数，防止惯性滚动或异常大 delta 造成跳变。 */
const MAX_TICKS_PER_EVENT = 3

/** 将缩放倍率夹到允许区间并保留两位小数。 */
export function clampPreviewZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return PREVIEW_ZOOM_MIN
  const rounded = Math.round(zoom * 100) / 100
  return Math.min(PREVIEW_ZOOM_MAX, Math.max(PREVIEW_ZOOM_MIN, rounded))
}

/**
 * 根据一次捏合/滚轮事件换算新的缩放倍率。
 *
 * deltaY < 0（向上滚动、双指放大）表示放大，deltaY > 0 表示缩小。
 */
export function resolvePreviewZoom(currentZoom: number, deltaY: number): number {
  const current = clampPreviewZoom(currentZoom)
  if (!Number.isFinite(deltaY) || deltaY === 0) return current
  const ticks = Math.max(-MAX_TICKS_PER_EVENT, Math.min(MAX_TICKS_PER_EVENT, deltaY / 100))
  return clampPreviewZoom(current * Math.exp(-ticks * ZOOM_RATIO_PER_TICK))
}
