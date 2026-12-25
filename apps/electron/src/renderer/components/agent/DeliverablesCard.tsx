/**
 * DeliverablesCard — 每轮交付物卡（v0.22.28）
 *
 * 一轮结束时把最终成品单独声明出来：点击「预览」在右侧工作区打开，
 * 也可用系统默认应用直接打开。无交付物时整卡不渲染。
 */

import * as React from 'react'
import { useAtom } from 'jotai'
import { Eye, FileText, FileCode2, Image, Package, Globe, ShieldCheck, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { FileTypeIcon } from '@/components/file-browser/FileTypeIcon'
import { DefaultAppOpenButton } from '@/components/diff/DefaultAppOpenButton'
import { useOpenPreview } from '@/components/diff/preview-opener'
import { cn } from '@/lib/utils'
import { htmlDeliverablePreviewMapAtom } from '@/atoms/html-deliverable-preview'
import type { SDKMessage } from '@proma/shared'
import { deriveDeliverables, deliverableDisplayName, type Deliverable, type DeliverableKind } from './deliverables'

const KIND_LABEL: Record<DeliverableKind, string> = {
  document: '文档',
  code: '代码',
  image: '图片',
  html: '网页',
  other: '文件',
}

const KIND_ICON: Record<DeliverableKind, React.ReactNode> = {
  document: <FileText className="size-3" />,
  code: <FileCode2 className="size-3" />,
  image: <Image className="size-3" />,
  html: <Globe className="size-3" />,
  other: <Package className="size-3" />,
}

interface DeliverableRowProps {
  deliverable: Deliverable
  sessionId: string
  basePath?: string
  onPreview: (deliverable: Deliverable) => void
}

function DeliverableRow({ deliverable, sessionId, basePath, onPreview }: DeliverableRowProps): React.ReactElement {
  const name = deliverable.path.split(/[\\/]/).pop() || deliverable.path
  return (
    <div className="group flex h-9 min-w-0 items-center gap-2 rounded-lg px-2 transition-colors hover:bg-primary/5">
      <FileTypeIcon name={name} isDirectory={false} size={16} />
      <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{deliverableDisplayName(deliverable)}</span>
      <span className="flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
        {KIND_ICON[deliverable.kind]}
        {KIND_LABEL[deliverable.kind]}
      </span>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label="预览交付物"
            onClick={() => onPreview(deliverable)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Eye className="size-3.5" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="left">在右侧工作区预览</TooltipContent>
      </Tooltip>
      <DefaultAppOpenButton
        filePath={deliverable.path}
        variant="compact"
        access={{ sessionId, candidateBasePaths: basePath ? [basePath] : undefined, unrestricted: true }}
        className="size-7 shrink-0"
      />
    </div>
  )
}

/**
 * HTML 交付卡（v0.25.0 对齐）——网页交付物以卡片呈现：
 * 默认只显示标题与说明；用户点击「授权网页包」后加载主进程注册的同目录资源
 * 与 HTML 本体，在卡片内提供离线交互预览（沙箱 iframe，不授予同源权限）。
 */
function HtmlDeliverableCard({ deliverable, sessionId, basePath, onPreview }: DeliverableRowProps): React.ReactElement {
  const name = deliverable.path.split(/[\\/]/).pop() || deliverable.path
  const [previewMap, setPreviewMap] = useAtom(htmlDeliverablePreviewMapAtom)
  const previewKey = `${sessionId}::${deliverable.path}`
  const authorizedUrl = previewMap.get(previewKey)
  const [authorizing, setAuthorizing] = React.useState(false)
  const [authorizeError, setAuthorizeError] = React.useState<string | null>(null)

  const handleAuthorize = React.useCallback(async (): Promise<void> => {
    setAuthorizing(true)
    setAuthorizeError(null)
    try {
      const resolved = await window.electronAPI.resolveHtmlPreviewPath(deliverable.path, {
        sessionId,
        candidateBasePaths: basePath ? [basePath] : undefined,
        unrestricted: true,
      })
      if (!resolved?.url) {
        setAuthorizeError('无法授权该网页包：文件不存在或超出可访问范围')
        return
      }
      setPreviewMap((prev) => {
        const next = new Map(prev)
        next.set(previewKey, resolved.url)
        return next
      })
    } catch (error) {
      console.error('[DeliverablesCard] 授权网页包失败:', error)
      setAuthorizeError('授权网页包失败，请稍后重试')
    } finally {
      setAuthorizing(false)
    }
  }, [basePath, deliverable.path, previewKey, sessionId, setPreviewMap])

  return (
    <div className="rounded-lg border border-border/50 bg-background/40">
      <div className="group flex h-9 min-w-0 items-center gap-2 px-2 transition-colors hover:bg-primary/5">
        <FileTypeIcon name={name} isDirectory={false} size={16} />
        <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{deliverableDisplayName(deliverable)}</span>
        <span className="flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
          {KIND_ICON[deliverable.kind]}
          {KIND_LABEL[deliverable.kind]}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="预览交付物"
              onClick={() => onPreview(deliverable)}
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Eye className="size-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="left">在右侧工作区预览</TooltipContent>
        </Tooltip>
        <DefaultAppOpenButton
          filePath={deliverable.path}
          variant="compact"
          access={{ sessionId, candidateBasePaths: basePath ? [basePath] : undefined, unrestricted: true }}
          className="size-7 shrink-0"
        />
      </div>
      <div className="border-t border-border/40">
        {authorizedUrl ? (
          <div className="relative">
            <iframe
              src={authorizedUrl}
              title={`${name} 离线交互预览`}
              sandbox="allow-scripts allow-forms"
              referrerPolicy="no-referrer"
              className="h-48 w-full border-0 bg-white"
            />
            <span className="pointer-events-none absolute right-2 top-2 rounded-full bg-black/55 px-2 py-0.5 text-[10px] text-white">
              离线交互预览
            </span>
          </div>
        ) : (
          <div className="flex flex-col items-start gap-2 px-3 py-2.5">
            <p className="text-[11.5px] leading-relaxed text-muted-foreground">
              网页交付物以卡片呈现。授权网页包后可在此离线交互预览，并加载同目录的样式、脚本与图片资源。
            </p>
            <button
              type="button"
              onClick={() => void handleAuthorize()}
              disabled={authorizing}
              className="flex items-center gap-1.5 rounded-md border border-border/60 bg-background px-2.5 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {authorizing
                ? <Loader2 className="size-3 animate-spin" />
                : <ShieldCheck className="size-3" />}
              {authorizing ? '正在授权…' : '授权网页包'}
            </button>
            {authorizeError && <p className="text-[11px] text-destructive">{authorizeError}</p>}
          </div>
        )}
      </div>
    </div>
  )
}

export interface DeliverablesCardProps {
  sessionId: string
  turnMessages: SDKMessage[]
  /** 相对路径解析的基准目录（会话工作目录） */
  basePath?: string
  className?: string
}

export function DeliverablesCard({ sessionId, turnMessages, basePath, className }: DeliverablesCardProps): React.ReactElement | null {
  const openPreview = useOpenPreview()
  const deliverables = React.useMemo(() => deriveDeliverables(turnMessages), [turnMessages])

  const handlePreview = React.useCallback((deliverable: Deliverable): void => {
    try {
      openPreview(sessionId, {
        filePath: deliverable.path,
        basePaths: basePath ? [basePath] : undefined,
        previewOnly: true,
        unrestricted: true,
      })
    } catch (error) {
      console.error('[DeliverablesCard] 打开预览失败:', error)
      toast.error('无法打开该交付物的预览')
    }
  }, [openPreview, sessionId, basePath])

  if (!sessionId || deliverables.length === 0) return null

  return (
    <div className={cn('pl-[46px] mt-3', className)}>
      <div className="rounded-xl border border-border/60 bg-content-area/60 py-1.5">
        <div className="flex items-center gap-1.5 px-3 pb-1 text-[11px] font-medium text-muted-foreground">
          <Package className="size-3" aria-hidden="true" />
          <span>本轮交付物</span>
          <span className="tabular-nums text-muted-foreground/70">· {deliverables.length}</span>
        </div>
        <div className="flex flex-col gap-0.5 px-1">
          {deliverables.map((deliverable) => (
            deliverable.kind === 'html' ? (
              <HtmlDeliverableCard
                key={deliverable.path}
                deliverable={deliverable}
                sessionId={sessionId}
                basePath={basePath}
                onPreview={handlePreview}
              />
            ) : (
              <DeliverableRow
                key={deliverable.path}
                deliverable={deliverable}
                sessionId={sessionId}
                basePath={basePath}
                onPreview={handlePreview}
              />
            )
          ))}
        </div>
      </div>
    </div>
  )
}
