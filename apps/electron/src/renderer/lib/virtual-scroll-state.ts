/**
 * 虚拟列表状态重置规则（v0.19.86 修复）
 *
 * 侧栏多个视图（活跃 / 收藏 / 归档）共用同一个 `VirtualSidebarList` 组件。
 * 若切换视图时不重置虚拟滚动器的行高测量缓存与滚动偏移，旧列表残留的
 * 尺寸状态会让新列表在顶部渲染出一段空白区域。
 */

/**
 * 判断是否需要重置虚拟滚动状态。
 *
 * - 同一 `listId`：视为同一个列表，行内容增量变化，保留测量与滚动位置；
 * - 不同 `listId`：视图切换到了另一个列表，必须清空测量缓存并回到顶部；
 * - 任一侧缺少 `listId`：无法比较身份，保持旧行为不主动重置。
 */
export function shouldResetVirtualScrollState(
  previousListId: string | null | undefined,
  nextListId: string | null | undefined,
): boolean {
  if (!previousListId || !nextListId) return false
  return previousListId !== nextListId
}

/**
 * 收敛切换视图后残留的滚动偏移。
 *
 * 旧列表停在底部时，新列表的内容高度可能更小；不收敛就会出现
 * “滚动位置超出内容”的空白区域。返回 [0, totalSize - viewportSize] 内的值。
 */
export function clampVirtualScrollOffset(
  scrollTop: number,
  totalSize: number,
  viewportSize: number,
): number {
  const maxOffset = Math.max(0, totalSize - viewportSize)
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) return 0
  return Math.min(scrollTop, maxOffset)
}
