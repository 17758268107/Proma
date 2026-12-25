/**
 * 向上手势即刻停止滚动跟随（v0.22.60 滚动跟随重写）
 *
 * 内置的 use-stick-to-bottom 用速度阈值识别「用户想往上读」，慢速上滑会被漏判，
 * 流式内容增长时又把人拉回底部。这里在滚动容器上直接监听 wheel/scroll：
 * 任何向上的手势都立刻调用 stopScroll()，不再依赖阈值。
 *
 * 必须挂在 StickToBottom（Conversation）内部使用。
 */

import * as React from 'react'
import { useStickToBottomContext } from 'use-stick-to-bottom'
import { shouldStopScrollFollow } from '@/lib/scroll-follow-gesture'

export function useUpwardGestureStopFollow(): void {
  const { scrollRef, stopScroll } = useStickToBottomContext()

  React.useEffect(() => {
    const element = scrollRef.current
    if (!element) return

    let lastScrollTop = element.scrollTop
    const handleWheel = (event: WheelEvent): void => {
      if (shouldStopScrollFollow({ wheelDeltaY: event.deltaY, scrollTopDelta: null })) stopScroll()
    }
    const handleScroll = (): void => {
      const nextScrollTop = element.scrollTop
      if (shouldStopScrollFollow({ wheelDeltaY: null, scrollTopDelta: nextScrollTop - lastScrollTop })) stopScroll()
      lastScrollTop = nextScrollTop
    }

    element.addEventListener('wheel', handleWheel, { passive: true })
    element.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      element.removeEventListener('wheel', handleWheel)
      element.removeEventListener('scroll', handleScroll)
    }
  }, [scrollRef, stopScroll])
}
