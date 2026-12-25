/**
 * ContextCompactionNotice — 上下文压缩短时反馈 + 回到最下方按钮
 *
 * v0.22.0 起任务进度浮层（TaskProgressOverlay/TaskProgressCard）下线；
 * 本组件只保留系统级的上下文压缩进度反馈，不承担任务工具聚合展示。
 */

import * as React from 'react'
import { ArrowDownIcon, CheckCircle2, CircleAlert, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useStickToBottomContext } from 'use-stick-to-bottom'

const FINISH_RETENTION_MS = 4_000
const FADE_OUT_DURATION_MS = 200

export interface ContextCompactionProgress {
  status: 'running' | 'success' | 'noop' | 'failed'
  label: string
  detail?: string
  summary?: string
}

interface ContextCompactionNoticeProps {
  streaming: boolean
  /** 系统级短时操作进度；当前用于上下文压缩。 */
  contextCompaction?: ContextCompactionProgress
}

function compactionSignature(progress: ContextCompactionProgress): string {
  return `${progress.status}:${progress.label}:${progress.detail ?? ''}:${progress.summary ?? ''}`
}

export function shouldRestoreCompactionProgress(signature: string, dismissedSignature: string): boolean {
  return signature !== dismissedSignature
}

/**
 * 压缩成功后，如果同一个 stream 已恢复正常工作，保留的终态反馈不能继续覆盖新的进度。
 * 手动压缩直接结束时 streaming 会变为 false，因此仍可保留短时成功反馈。
 */
export function shouldClearRetainedCompactionForResumedStream(
  streaming: boolean,
  contextCompaction: ContextCompactionProgress | undefined,
  retainedCompaction: ContextCompactionProgress | undefined,
): boolean {
  return streaming && !contextCompaction && !!retainedCompaction
}

function CompactionProgressDetails({ progress }: { progress: ContextCompactionProgress }): React.ReactElement {
  const isRunning = progress.status === 'running'
  const isFailed = progress.status === 'failed'

  return (
    <div className="space-y-3 p-1">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
          {isRunning && <Loader2 className="size-4 animate-spin text-blue-500" />}
          {progress.status === 'success' && <CheckCircle2 className="size-4 text-green-500" />}
          {progress.status === 'noop' && <CheckCircle2 className="size-4 text-muted-foreground" />}
          {isFailed && <CircleAlert className="size-4 text-destructive" />}
        </span>
        <div className="min-w-0 space-y-1">
          <div className="text-[13px] font-medium text-foreground">{progress.label}</div>
          {progress.detail && <p className="text-xs text-muted-foreground">{progress.detail}</p>}
        </div>
      </div>
      {progress.summary && !isRunning && (
        <p className="max-h-28 overflow-y-auto rounded-md bg-muted/50 px-2.5 py-2 text-xs leading-5 text-muted-foreground">
          {progress.summary}
        </p>
      )}
    </div>
  )
}

/** 压缩进行时展示单行进度，点击展开详情；无压缩反馈时退化为「回到最下方」箭头按钮。 */
export function ContextCompactionNotice({ streaming, contextCompaction }: ContextCompactionNoticeProps): React.ReactElement | null {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext()
  const [retainedCompaction, setRetainedCompaction] = React.useState<ContextCompactionProgress | undefined>()
  const [retainedCompactionSignature, setRetainedCompactionSignature] = React.useState('')
  const [dismissedCompactionSignature, setDismissedCompactionSignature] = React.useState('')
  const [visible, setVisible] = React.useState(false)
  const [fading, setFading] = React.useState(false)
  const [open, setOpen] = React.useState(false)

  const liveCompactionSignature = contextCompaction ? compactionSignature(contextCompaction) : ''
  React.useEffect(() => {
    if (!contextCompaction) return
    if (contextCompaction.status === 'running' && dismissedCompactionSignature) {
      setDismissedCompactionSignature('')
    }
    if (
      liveCompactionSignature === retainedCompactionSignature
      || !shouldRestoreCompactionProgress(liveCompactionSignature, dismissedCompactionSignature)
    ) return
    setRetainedCompaction(contextCompaction)
    setRetainedCompactionSignature(liveCompactionSignature)
    setFading(false)
    setVisible(true)
  }, [contextCompaction, dismissedCompactionSignature, liveCompactionSignature, retainedCompactionSignature])

  React.useEffect(() => {
    if (!shouldClearRetainedCompactionForResumedStream(streaming, contextCompaction, retainedCompaction)) return
    setRetainedCompaction(undefined)
    setRetainedCompactionSignature('')
    setFading(false)
    setVisible(false)
  }, [streaming, contextCompaction, retainedCompaction])

  const displayCompaction = contextCompaction ?? retainedCompaction
  // 上游每次 liveMessages 更新都会重建 progress 对象；超时 effect 必须依赖稳定签名，不能依赖对象引用。
  const displayCompactionSignature = displayCompaction ? compactionSignature(displayCompaction) : ''
  const compactionIsRunning = displayCompaction?.status === 'running'
  const shouldRetainFinishedProgress = displayCompaction
    ? !compactionIsRunning && displayCompaction.status !== 'failed'
    : false
  const hideKey = shouldRetainFinishedProgress ? `${displayCompactionSignature}:${streaming}` : null

  React.useEffect(() => {
    if (!hideKey) return

    const fadeTimer = window.setTimeout(() => {
      setFading(true)
    }, FINISH_RETENTION_MS - FADE_OUT_DURATION_MS)
    const hideTimer = window.setTimeout(() => {
      if (displayCompactionSignature) {
        setDismissedCompactionSignature(displayCompactionSignature)
      }
      setVisible(false)
      setOpen(false)
      setRetainedCompaction(undefined)
      setRetainedCompactionSignature('')
    }, FINISH_RETENTION_MS)
    return () => {
      window.clearTimeout(fadeTimer)
      window.clearTimeout(hideTimer)
    }
  }, [displayCompactionSignature, hideKey])

  const showCompaction = visible && !!displayCompaction

  if (!showCompaction && isAtBottom) return null

  if (!showCompaction) {
    return (
      <Button
        className="absolute bottom-[26px] left-1/2 size-10 -translate-x-1/2 rounded-md border border-border/60 bg-background/85 shadow-sm backdrop-blur-sm transition-[background-color,transform] duration-200 hover:bg-accent/80 active:scale-[0.96]"
        onClick={() => scrollToBottom()}
        type="button"
        variant="ghost"
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  }

  return (
    <div className={cn(
      'pointer-events-none absolute bottom-[22px] left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 transition-opacity duration-200',
      fading && 'opacity-0',
    )}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              'pointer-events-auto flex min-h-10 max-w-[min(460px,calc(100vw-9rem))] items-center gap-2 rounded-md border border-border/60 bg-background/85 py-2 pr-3 pl-2.5 text-left shadow-sm backdrop-blur-sm',
              'transition-[background-color,transform] duration-200 hover:bg-accent/80 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            )}
          >
            {displayCompaction.status === 'running' && <Loader2 className="size-3.5 shrink-0 animate-spin text-blue-500" />}
            {displayCompaction.status === 'success' && <CheckCircle2 className="size-3.5 shrink-0 text-green-500" />}
            {displayCompaction.status === 'noop' && <CheckCircle2 className="size-3.5 shrink-0 text-muted-foreground" />}
            {displayCompaction.status === 'failed' && <CircleAlert className="size-3.5 shrink-0 text-destructive" />}
            <span className="truncate text-[13px] text-foreground/90">{displayCompaction.label}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-[min(420px,calc(100vw-2rem))] rounded-md border-border/60 bg-background/95 p-2 backdrop-blur-sm" side="top" align="center">
          <CompactionProgressDetails progress={displayCompaction} />
        </PopoverContent>
      </Popover>

      {!isAtBottom && (
        <Button
          aria-label="回到最下方"
          className="pointer-events-auto size-10 rounded-md border border-border/60 bg-background/85 shadow-sm backdrop-blur-sm transition-[background-color,transform] duration-200 hover:bg-accent/80 active:scale-[0.96]"
          onClick={() => scrollToBottom()}
          type="button"
          variant="ghost"
        >
          <ArrowDownIcon className="size-3.5" />
        </Button>
      )}
    </div>
  )
}