import * as React from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { cn } from '@/lib/utils'
import { clampVirtualScrollOffset, shouldResetVirtualScrollState } from '@/lib/virtual-scroll-state'

export interface VirtualSidebarRow {
  id: string
  /** 预估高度只影响首帧；实际挂载后由 measureElement 自动校正。 */
  estimateSize: number
  content: React.ReactNode
}

interface VirtualSidebarListProps {
  rows: VirtualSidebarRow[]
  className?: string
  /** 选中行离开挂载范围时，自动定位后再挂载，保持原侧栏的选中项可见行为。 */
  activeRowId?: string | null
  /** 额外提前挂载的行数，保证触控板快速滚动时不会露白。 */
  overscan?: number
  /**
   * 列表身份（如 `agent-favorites`）。切换视图时身份改变，用于重置虚拟滚动
   * 状态；同一身份下的行增量变化不会触发重置。（v0.19.86 顶部空白修复）
   */
  listId?: string
}

/**
 * 左侧栏统一虚拟列表容器。
 *
 * 保持原生 overflow 滚动、可变行高和 DOM 测量；仅让视口附近行挂载，避免会话
 * 数量增长后 ContextMenu、Tooltip、hover hook 等交互树长期占据 DOM。
 */
export function VirtualSidebarList({
  rows,
  className,
  activeRowId,
  overscan = 10,
  listId,
}: VirtualSidebarListProps): React.ReactElement {
  const parentRef = React.useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => rows[index]?.estimateSize ?? 34,
    getItemKey: (index) => rows[index]?.id ?? index,
    overscan,
  })
  const items = virtualizer.getVirtualItems()
  const lastAutoScrolledRowIdRef = React.useRef<string | null>(null)
  const previousListIdRef = React.useRef<string | undefined>(listId)

  // 视图切换时旧列表的行高测量与滚动偏移会残留到新列表上，顶部因此出现空白；
  // 身份变化即清空测量缓存并回到顶部（同一身份下的增量更新不受影响）。
  React.useLayoutEffect(() => {
    if (!shouldResetVirtualScrollState(previousListIdRef.current, listId)) return
    previousListIdRef.current = listId
    virtualizer.measure()
    const scrollElement = parentRef.current
    if (scrollElement) {
      scrollElement.scrollTop = clampVirtualScrollOffset(
        scrollElement.scrollTop,
        virtualizer.getTotalSize(),
        scrollElement.clientHeight,
      )
    }
    lastAutoScrolledRowIdRef.current = null
  }, [listId, virtualizer])

  React.useEffect(() => {
    if (!activeRowId) {
      lastAutoScrolledRowIdRef.current = null
      return
    }
    // 列表行会因状态更新或归档加载重建；这些变化不应打断用户手动滚动。
    if (lastAutoScrolledRowIdRef.current === activeRowId) return

    const index = rows.findIndex((row) => row.id === activeRowId)
    if (index < 0) return

    lastAutoScrolledRowIdRef.current = activeRowId
    virtualizer.scrollToIndex(index, { align: 'auto', behavior: 'auto' })
  }, [activeRowId, rows, virtualizer])

  return (
    <div ref={parentRef} className={cn('min-h-0 overflow-y-auto scrollbar-thin titlebar-no-drag', className)}>
      <div
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {items.map((item) => {
          const row = rows[item.index]
          if (!row) return null
          return (
            <div
              key={item.key}
              ref={virtualizer.measureElement}
              data-index={item.index}
              className="absolute left-0 top-0 w-full"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              {row.content}
            </div>
          )
        })}
      </div>
    </div>
  )
}
