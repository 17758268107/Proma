/**
 * Computer Use 悬浮预览小窗（渲染层）
 *
 * 实时展示 Agent 正在执行的桌面操作：最新截图、动作中文标签、目标窗口标题，
 * 以及「停止」急停按钮。窗口本身不可聚焦，因此不会抢走用户当前应用的焦点。
 */

import * as React from 'react'
import { Computer, Square, X } from 'lucide-react'
import { COMPUTER_USE_DEFAULT_MAX_ACTIONS } from '@proma/shared'
import type { ComputerUsePreviewState } from '@proma/shared'

/** 初始状态（尚未收到主进程推送时展示）。 */
const INITIAL_STATE: ComputerUsePreviewState = {
  actionLabel: '等待 Agent 操作',
  windowTitle: '',
  screenshotDataUrl: '',
  stopped: false,
  executedActions: 0,
  maxActions: COMPUTER_USE_DEFAULT_MAX_ACTIONS,
}

export function ComputerUsePreviewApp(): React.ReactElement {
  const [state, setState] = React.useState<ComputerUsePreviewState>(INITIAL_STATE)
  const dragOriginRef = React.useRef<{ x: number; y: number } | null>(null)

  React.useEffect(() => {
    return window.electronAPI.computerUse.onState((next) => {
      setState(next)
    })
  }, [])

  const handleDragStart = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    dragOriginRef.current = { x: event.screenX, y: event.screenY }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleDragMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const origin = dragOriginRef.current
    if (!origin) return
    const deltaX = event.screenX - origin.x
    const deltaY = event.screenY - origin.y
    if (deltaX === 0 && deltaY === 0) return
    dragOriginRef.current = { x: event.screenX, y: event.screenY }
    window.electronAPI.computerUse.move(deltaX, deltaY)
  }

  const handleDragEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
    dragOriginRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const progress = state.maxActions > 0
    ? Math.min(100, Math.round((state.executedActions / state.maxActions) * 100))
    : 0

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden rounded-lg border border-border/70 bg-background/95 text-foreground shadow-lg backdrop-blur">
      {/* 标题栏：按住可拖动悬浮窗 */}
      <div
        className="flex shrink-0 cursor-grab items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5 active:cursor-grabbing"
        onPointerDown={handleDragStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
      >
        <Computer className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium">Computer Use 实时预览</span>
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
          {state.executedActions}/{state.maxActions}
        </span>
        <button
          type="button"
          onClick={() => { void window.electronAPI.computerUse.close() }}
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label="关闭悬浮预览"
          title="关闭悬浮预览"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* 最新截图 */}
      <div className="relative min-h-0 flex-1 bg-muted/40">
        {state.screenshotDataUrl.length > 0 ? (
          <img
            src={state.screenshotDataUrl}
            alt="最新屏幕截图"
            className="absolute inset-0 size-full object-contain"
            draggable={false}
          />
        ) : (
          <div className="flex size-full items-center justify-center px-4 text-center text-[11px] leading-4 text-muted-foreground">
            {state.stopped ? '已停止，不再执行新的桌面操作' : '等待第一张屏幕截图…'}
          </div>
        )}
        {state.stopped && (
          <div className="absolute inset-0 flex items-center justify-center bg-background/70">
            <span className="rounded-md border border-border/70 bg-background px-2 py-1 text-[11px] font-medium">
              已停止
            </span>
          </div>
        )}
      </div>

      {/* 当前动作 + 目标窗口 */}
      <div className="shrink-0 space-y-1 px-2.5 py-1.5">
        <p className="truncate text-[11px] font-medium leading-4" aria-live="polite">
          {state.actionLabel}
        </p>
        <p className="truncate text-[10px] leading-3 text-muted-foreground" title={state.windowTitle}>
          {state.windowTitle.length > 0 ? `目标窗口：${state.windowTitle}` : '目标窗口：未指定'}
        </p>
        <div className="h-1 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full bg-primary/70 transition-[width] duration-200" style={{ width: `${progress}%` }} />
        </div>
      </div>

      {/* 急停按钮 */}
      <div className="shrink-0 border-t border-border/60 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => { void window.electronAPI.computerUse.stop() }}
          disabled={state.stopped}
          className="flex w-full items-center justify-center gap-1.5 rounded-md bg-destructive px-2 py-1 text-[11px] font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Square className="size-3" aria-hidden="true" />
          {state.stopped ? '已停止' : '停止 Computer Use'}
        </button>
      </div>
    </div>
  )
}
