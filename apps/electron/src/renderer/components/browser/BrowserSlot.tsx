import * as React from 'react'
import { cn } from '@/lib/utils'
import { nextBrowserLayoutRevision } from './browser-layout-revision'
import { useBrowserAgentActivity } from './useBrowserAgentActivity'

// 每次 publish（包括卸载隐藏）分配全局单调 revision。旧 slot 的 IPC 即使晚到，
// 主进程也不会覆盖随后已挂载 tab 的可见性和边界。
// WebContentsView 是原生子视图，天然盖在 renderer DOM 之上；CSS z-index 无法反转。
// 它的可见性只由 BrowserSlot 的尺寸和 Tab 生命周期控制，不再因为任何应用浮层
//（Dialog、Popover、Dropdown、Toast 等）出现而隐藏，避免右侧浏览器白屏。

/**
 * 呼吸光环预留的边缘宽度。
 *
 * 原生页面比外层容器内缩这个距离，四周留下的窄带由 CSS 绘制蓝色呼吸光；
 * 原生视图会覆盖它边界内的所有 DOM，因此不能把光环画在页面矩形内部。
 */
const BREATH_RING_INSET_PX = 6

export function BrowserSlot({ sessionId, tabId }: { sessionId: string; tabId: string }): React.ReactElement {
  const ref = React.useRef<HTMLDivElement>(null)
  // Agent 正在操作该会话的页面时，页面四周持续亮起蓝色呼吸光；轮末或停止时熄灭。
  const isAgentOperating = useBrowserAgentActivity(sessionId)

  React.useLayoutEffect(() => {
    const element = ref.current
    const setLayout = (window.electronAPI as Partial<typeof window.electronAPI>).setAgentBrowserLayout
    if (!element || typeof setLayout !== 'function') return
    let frame = 0
    const commitLayout = (visible: boolean, preserveSessionOnHide: boolean) => {
      const rect = element.getBoundingClientRect()
      void setLayout({
        sessionId,
        tabId,
        revision: nextBrowserLayoutRevision(),
        visible: visible && rect.width > 4 && rect.height > 4,
        preserveSessionOnHide,
        bounds: {
          x: Math.round(rect.x), y: Math.round(rect.y),
          width: Math.round(rect.width), height: Math.round(rect.height),
        },
      })
    }
    const publish = (visible: boolean, preserveSessionOnHide = false, immediate = false) => {
      if (frame) cancelAnimationFrame(frame)
      if (immediate) {
        frame = 0
        commitLayout(visible, preserveSessionOnHide)
        return
      }
      frame = requestAnimationFrame(() => {
        frame = 0
        commitLayout(visible, preserveSessionOnHide)
      })
    }
    const publishCurrentVisibility = (immediate = false) => publish(true, false, immediate)
    const observer = new ResizeObserver(() => publishCurrentVisibility())
    const publishBounded = () => publishCurrentVisibility()
    observer.observe(element)
    window.addEventListener('resize', publishBounded)
    // Tab 切换时先前 Slot 会立即发出 hide。新 Slot 不能再等一帧才 show，
    // 否则快速左右切换时原生视图会停留在隐藏状态，表现为页面内容消失。
    publishCurrentVisibility(true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', publishBounded)
      if (frame) cancelAnimationFrame(frame)
      void setLayout({ sessionId, tabId, revision: nextBrowserLayoutRevision(), visible: false, preserveSessionOnHide: false, bounds: { x: 0, y: 0, width: 0, height: 0 } })
    }
  }, [sessionId, tabId])

  return (
    <div
      className={cn(
        'browser-slot-frame relative flex-1 min-h-0 bg-muted/15 titlebar-no-drag',
        isAgentOperating && 'browser-slot-frame-breathing',
      )}
    >
      <div
        ref={ref}
        className="absolute titlebar-no-drag"
        style={{ inset: BREATH_RING_INSET_PX }}
        aria-label="受管浏览器页面"
      />
    </div>
  )
}
