/**
 * 侧栏标题跑马灯的纯计算（v0.22.80 侧栏标题跑马灯）
 *
 * 会话标题被截断时，悬停把完整标题滚出来。这里只负责「要不要滚」和「滚多久」，
 * 与 React / DOM 解耦，便于确定性测试。
 */

/** 悬停时每秒滚动的像素数——快一点，长标题也能在两秒内滚完。 */
export const MARQUEE_SPEED_PX_PER_SEC = 220
/** 最短动画时长：极短溢出也保证肉眼能跟上。 */
export const MARQUEE_MIN_DURATION_MS = 300
/** 最长动画时长：超长标题不无限拖长。 */
export const MARQUEE_MAX_DURATION_MS = 4_000
/** 至少溢出 2 像素才算被截断，避免亚像素误差触发无意义动画。 */
const MARQUEE_TRUNCATION_EPSILON_PX = 2

/** 需要滚动的距离；未截断时返回 0。 */
export function getMarqueeOverflowPx(scrollWidth: number, clientWidth: number): number {
  const overflow = scrollWidth - clientWidth
  return overflow > MARQUEE_TRUNCATION_EPSILON_PX ? overflow : 0
}

/** 按固定速度换算动画时长（毫秒）；溢出为 0 时不产生动画。 */
export function getMarqueeDurationMs(overflowPx: number): number {
  if (overflowPx <= 0) return 0
  const raw = (overflowPx / MARQUEE_SPEED_PX_PER_SEC) * 1000
  return Math.min(MARQUEE_MAX_DURATION_MS, Math.max(MARQUEE_MIN_DURATION_MS, Math.round(raw)))
}
