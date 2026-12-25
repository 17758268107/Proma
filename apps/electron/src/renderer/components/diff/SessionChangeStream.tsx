/**
 * 会话连续改动流（v0.22.28）
 *
 * 把本会话的文件改动按轮次连成一条时间线：当前轮次展开，更早轮次默认折叠，
 * 轮次之间标出间隔；点击文件直达右侧预览。
 */

import * as React from 'react'
import { ChevronDown, ChevronRight, Clock } from 'lucide-react'
import { FileTypeIcon } from '@/components/file-browser/FileTypeIcon'
import { cn } from '@/lib/utils'
import type { SessionFileChange } from '@/lib/session-file-changes'
import {
  buildChangeStream,
  formatChangeGap,
  formatChangeStreamTime,
  shouldShowGap,
  type ChangeStreamTurn,
} from './session-change-stream'

interface SessionChangeStreamProps {
  changes: readonly SessionFileChange[]
  currentRunId?: string
  /** 点击文件打开右侧预览 */
  onFileClick?: (filePath: string) => void
  className?: string
}

function fileParts(path: string): { name: string; parent: string } {
  const parts = path.split(/[\\/]/)
  const name = parts.pop() || path
  const parentParts = parts.filter(Boolean)
  const parent = parentParts.length > 2
    ? `…/${parentParts.slice(-2).join('/')}`
    : parentParts.join('/')
  return { name, parent }
}

function TurnFileRow({
  change,
  onFileClick,
}: {
  change: SessionFileChange
  onFileClick: (filePath: string) => void
}): React.ReactElement {
  const { name, parent } = fileParts(change.path)
  return (
    <button
      type="button"
      onClick={() => onFileClick(change.path)}
      className="group flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      title={change.path}
    >
      <FileTypeIcon name={name} isDirectory={false} size={14} />
      <span className="min-w-0 flex-1 truncate text-[12.5px]">{name}</span>
      {parent && <span className="max-w-[45%] shrink-0 truncate text-[11px] text-muted-foreground">{parent}</span>}
      {change.kind === 'created' && (
        <span className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/10 px-1 text-[10px] text-emerald-600 dark:text-emerald-400">
          新建
        </span>
      )}
    </button>
  )
}

function TurnCard({
  turn,
  onFileClick,
}: {
  turn: ChangeStreamTurn
  onFileClick: (filePath: string) => void
}): React.ReactElement {
  return (
    <div className="rounded-lg border border-border/50 bg-background/40">
      <div className="flex items-center gap-2 border-b border-border/40 px-2.5 py-1.5">
        <Clock className="size-3 shrink-0 text-muted-foreground/70" />
        <span className="text-[11px] tabular-nums text-muted-foreground">{formatChangeStreamTime(turn.updatedAt)}</span>
        {turn.isCurrent && (
          <span className="rounded border border-primary/30 bg-primary/10 px-1 text-[10px] text-primary">本轮</span>
        )}
        <span className="ml-auto text-[11px] tabular-nums text-muted-foreground/70">{turn.files.length} 个文件</span>
      </div>
      <div className="flex flex-col gap-0.5 p-1">
        {turn.files.map((change) => (
          <TurnFileRow key={`${turn.runId}:${change.path}`} change={change} onFileClick={onFileClick} />
        ))}
      </div>
    </div>
  )
}

export function SessionChangeStream({
  changes,
  currentRunId,
  onFileClick,
  className,
}: SessionChangeStreamProps): React.ReactElement | null {
  const model = React.useMemo(() => buildChangeStream(changes, currentRunId), [changes, currentRunId])
  // 更早轮次默认折叠，只保留最近一轮可见，避免长会话把面板撑满。
  const [earlierExpanded, setEarlierExpanded] = React.useState(false)
  const handleFileClick = React.useCallback((filePath: string): void => {
    onFileClick?.(filePath)
  }, [onFileClick])

  if (model.totalFileCount === 0) return null

  const visibleEarlier = earlierExpanded ? model.earlier : model.earlier.slice(0, 1)
  const hiddenEarlier = earlierExpanded ? [] : model.earlier.slice(1)
  const hiddenFileCount = hiddenEarlier.reduce((total, turn) => total + turn.files.length, 0)

  return (
    <div className={cn('flex flex-col gap-2 p-2', className)}>
      <div className="flex items-center justify-between px-1">
        <span className="text-[11px] font-medium text-muted-foreground">按轮次 · 共 {model.totalFileCount} 个文件</span>
      </div>

      {model.current && <TurnCard turn={model.current} onFileClick={handleFileClick} />}

      {visibleEarlier.map((turn, index) => {
        const previous = index === 0 ? model.current : visibleEarlier[index - 1]
        const showGap = previous ? shouldShowGap(previous.updatedAt, turn.updatedAt) : false
        return (
          <React.Fragment key={turn.runId || 'legacy'}>
            {showGap && previous && (
              <div className="flex items-center gap-2 px-2 text-[10px] text-muted-foreground/60">
                <span className="h-px flex-1 bg-border/60" />
                <span>间隔 {formatChangeGap(previous.updatedAt - turn.updatedAt)}</span>
                <span className="h-px flex-1 bg-border/60" />
              </div>
            )}
            <TurnCard turn={turn} onFileClick={handleFileClick} />
          </React.Fragment>
        )
      })}

      {hiddenEarlier.length > 0 && (
        <button
          type="button"
          onClick={() => setEarlierExpanded(true)}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
          展开更早的 {hiddenEarlier.length} 轮改动（{hiddenFileCount} 个文件）
        </button>
      )}

      {earlierExpanded && model.earlier.length > 1 && (
        <button
          type="button"
          onClick={() => setEarlierExpanded(false)}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
          收起更早轮次
        </button>
      )}
    </div>
  )
}
