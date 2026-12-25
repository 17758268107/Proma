/**
 * 侧栏标题跑马灯（v0.22.80 侧栏标题跑马灯）
 *
 * 会话标题被截断时，悬停自动向左滚出完整标题，移开指针立即复位；未截断时不产生任何动画。
 * 外层负责裁剪、内层负责位移——这样滚动过程中可见区域仍固定在同一位置，不会盖到相邻图标。
 */

import * as React from 'react'
import { cn } from '@/lib/utils'
import { getMarqueeDurationMs, getMarqueeOverflowPx } from '@/lib/sidebar-title-marquee'

interface MarqueeTitleProps {
  /** 完整标题文本 */
  text: string
  /** 外层裁剪容器的附加样式 */
  className?: string
  /** 双击重命名等交互由调用方接管 */
  onDoubleClick?: (event: React.MouseEvent<HTMLSpanElement>) => void
}

export function MarqueeTitle({ text, className, onDoubleClick }: MarqueeTitleProps): React.ReactElement {
  const viewportRef = React.useRef<HTMLSpanElement>(null)
  const [offsetPx, setOffsetPx] = React.useState(0)
  const [durationMs, setDurationMs] = React.useState(0)

  const handleMouseEnter = (): void => {
    const el = viewportRef.current
    if (!el) return
    const overflow = getMarqueeOverflowPx(el.scrollWidth, el.clientWidth)
    if (overflow === 0) return
    setDurationMs(getMarqueeDurationMs(overflow))
    setOffsetPx(-overflow)
  }

  const handleMouseLeave = (): void => {
    setDurationMs(0)
    setOffsetPx(0)
  }

  return (
    <span
      ref={viewportRef}
      className={cn('min-w-0 truncate', className)}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onDoubleClick={onDoubleClick}
    >
      <span
        className="inline-block whitespace-nowrap transition-transform ease-linear"
        style={{
          transform: offsetPx === 0 ? undefined : `translateX(${offsetPx}px)`,
          transitionDuration: `${durationMs}ms`,
        }}
      >
        {text}
      </span>
    </span>
  )
}
