import * as React from 'react'
import { cn } from '@/lib/utils'
import { resolvePreviewZoom } from '@/lib/browser-pinch-zoom'

interface PinchZoomPreviewFrameProps {
  /** 预览文档地址。 */
  src: string
  /** iframe 的无障碍标题。 */
  title: string
  /** 外层容器 className；调用方用它控制尺寸与背景。 */
  className?: string
  /** 传给内层 iframe 的 sandbox 属性。 */
  sandbox?: string
  /** 传给内层 iframe 的 referrerPolicy。 */
  referrerPolicy?: React.ComponentProps<'iframe'>['referrerPolicy']
}

/**
 * 支持捏合缩放的 HTML 预览容器（v0.23.0 能力 + v0.23.8 内嵌页面补全）。
 *
 * 缩放以页面缩放的方式实现：iframe 的布局视口按 1/zoom 收窄后再整体放大，
 * 因此页面看到的是同一个物理区域内更少的 CSS 像素，行为与浏览器 Ctrl++ 一致。
 * 事件在父文档的捕获阶段监听：iframe 内未消费的滚轮事件会由 Chromium 回抛到父文档，
 * 这样即使指针停在页面正文上，双指捏合与 Ctrl+滚轮同样生效。
 */
export function PinchZoomPreviewFrame({
  src,
  title,
  className,
  sandbox,
  referrerPolicy,
}: PinchZoomPreviewFrameProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = React.useState(1)

  React.useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const handleWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey || event.deltaY === 0) return
      const rect = host.getBoundingClientRect()
      // 只处理落在这个预览容器内的捏合手势，不影响应用其他区域。
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return
      event.preventDefault()
      event.stopPropagation()
      setZoom((current) => resolvePreviewZoom(current, event.deltaY))
    }
    document.addEventListener('wheel', handleWheel, { capture: true, passive: false })
    return () => document.removeEventListener('wheel', handleWheel, { capture: true })
  }, [])

  const percent = Math.round(zoom * 100)

  return (
    <div ref={hostRef} className={cn('relative h-full w-full overflow-hidden', className)} data-proma-pinch-zoom="true">
      <iframe
        src={src}
        title={title}
        sandbox={sandbox}
        referrerPolicy={referrerPolicy}
        className="h-full w-full border-0 bg-white"
        style={{
          transform: `scale(${zoom})`,
          transformOrigin: '0 0',
          width: `${100 / zoom}%`,
          height: `${100 / zoom}%`,
        }}
      />
      {zoom !== 1 ? (
        <button
          type="button"
          onClick={() => setZoom(1)}
          title="点击重置缩放"
          className="absolute right-3 top-3 z-10 rounded-md border border-border/40 bg-background/85 px-2 py-0.5 text-[11px] font-medium text-muted-foreground shadow-sm backdrop-blur-sm transition-colors hover:bg-muted hover:text-foreground"
        >
          {percent}%
        </button>
      ) : null}
    </div>
  )
}
