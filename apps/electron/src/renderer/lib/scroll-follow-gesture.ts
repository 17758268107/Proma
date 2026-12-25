/**
 * 滚动跟随的手势判定（v0.22.60 滚动跟随重写）
 *
 * 官方口径：缓慢上滑不再被强行拉回底部，任何向上的手势都立即停止跟随。
 * 内置的 use-stick-to-bottom 用速度阈值判断「用户是否想往上读」，慢速滚动
 * （触控板、拖动滚动条、键盘方向键）会被漏判，内容增长时又把人拉回底部。
 * 这里不依赖阈值：只要位置向上变化或滚轮向上，就判定为需要停止跟随。
 */

export interface ScrollFollowGestureInput {
  /** 滚轮事件的纵向增量：负数表示向上；无滚轮事件时传 null。 */
  wheelDeltaY: number | null
  /** 滚动位置相对上一次的差值：负数表示向上；无位置变化时传 null。 */
  scrollTopDelta: number | null
}

/** 滚轮增量与滚动位置变化中，只要有一个指向上方，就停止跟随底部。 */
export function shouldStopScrollFollow(input: ScrollFollowGestureInput): boolean {
  const { wheelDeltaY, scrollTopDelta } = input
  if (wheelDeltaY !== null && Number.isFinite(wheelDeltaY) && wheelDeltaY < 0) return true
  if (scrollTopDelta !== null && Number.isFinite(scrollTopDelta) && scrollTopDelta < 0) return true
  return false
}
