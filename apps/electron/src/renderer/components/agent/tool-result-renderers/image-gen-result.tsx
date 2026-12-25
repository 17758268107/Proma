/**
 * generate_image 工具结果渲染器
 *
 * 展示生图产出物：单张缩略图或循环 GIF 预览 + 各帧文件路径。
 * 本地路径必须经 file:resolve-path 换成 proma-file 协议再交给 <img>，
 * 直接用 file:// 会被渲染层拦掉，也会绕过会话授权边界。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'

interface ImageGenFrame {
  path: string
  ext: string
  bytes: number
}

interface ImageGenPayload {
  ok?: boolean
  message?: string
  path?: string
  gifPath?: string
  frames?: ImageGenFrame[]
}

interface ImageGenResultRendererProps {
  result: string
  isError: boolean
  basePath?: string
}

/** 把本地绝对路径解析成可在渲染层加载的 proma-file URL */
function LocalImage({ filePath, basePath }: { filePath: string; basePath?: string }): React.ReactElement {
  const sessionId = useAtomValue(currentAgentSessionIdAtom) ?? undefined
  const [url, setUrl] = React.useState<string | null>(null)
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setUrl(null)
    setFailed(false)
    void window.electronAPI.resolveFilePath(filePath, {
      sessionId,
      candidateBasePaths: basePath ? [basePath] : undefined,
    }).then((resolved) => {
      if (cancelled) return
      if (!resolved) setFailed(true)
      else setUrl(resolved.url)
    }).catch(() => {
      if (!cancelled) setFailed(true)
    })
    return () => { cancelled = true }
  }, [basePath, filePath, sessionId])

  if (failed) {
    return (
      <div className="flex h-24 w-24 items-center justify-center rounded-md border border-border/40 bg-muted/30 px-2 text-center text-[11px] text-muted-foreground">
        图片无法预览
      </div>
    )
  }
  if (!url) {
    return <div className="h-24 w-24 animate-pulse rounded-md border border-border/40 bg-muted/30" />
  }
  return (
    <img
      src={url}
      alt="生成图片预览"
      className="h-24 w-24 rounded-md border border-border/40 bg-muted/20 object-cover"
      onError={() => setFailed(true)}
    />
  )
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function fileNameFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

export function ImageGenResultRenderer({ result, isError, basePath }: ImageGenResultRendererProps): React.ReactElement {
  const payload = React.useMemo<ImageGenPayload | null>(() => {
    try {
      const parsed = JSON.parse(result) as ImageGenPayload
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }, [result])

  if (isError || !payload || payload.ok === false || !payload.frames?.length) {
    return (
      <pre className="max-h-[360px] overflow-x-auto overflow-y-auto rounded-md bg-content-area p-3 font-mono text-[12px] whitespace-pre-wrap break-all">
        {payload?.message || result}
      </pre>
    )
  }

  const primary = payload.gifPath || payload.path || payload.frames[0]?.path || ''
  return (
    <div className="space-y-2 rounded-md bg-content-area p-3">
      <div className="flex flex-wrap items-start gap-2">
        {primary ? <LocalImage filePath={primary} basePath={basePath} /> : null}
        <div className="min-w-0 flex-1 space-y-1 text-[12px] text-muted-foreground">
          <div className="text-foreground/80">{payload.message}</div>
          {payload.frames.map((frame) => (
            <div key={frame.path} className="truncate font-mono text-[11px] text-muted-foreground/80" title={frame.path}>
              {fileNameFromPath(frame.path)}
              {frame.bytes ? <span className="ml-1 text-muted-foreground/60">{formatBytes(frame.bytes)}</span> : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
