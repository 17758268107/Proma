/**
 * Bot 文档 PDF 预览（官方 BotPdfDocument 同行为：连续滚动 + 阅读工具在文件名栏）。
 *
 * - 连续滚动：所有页面渲染进同一个滚动容器，像读一份长文档，而不是翻页器。
 * - 阅读工具移到文件名栏：页码指示、跳页输入、下载。
 * - 字节经 `promaBotApi.libraryReadBytes`（主进程按资料库条目读，路径不出主进程边界）。
 */
import React, { useEffect, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker'
import { Button } from '@/components/ui/button'

pdfjsLib.GlobalWorkerOptions.workerPort = new PdfWorker()

interface BotPdfDocumentProps {
  botId: string
  itemId: string
  fileName: string
}

interface PdfPageView {
  canvas: HTMLCanvasElement
  height: number
}

export function BotPdfDocument({ botId, itemId, fileName }: BotPdfDocumentProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const [pages, setPages] = useState<PdfPageView[]>([])
  const [pageCount, setPageCount] = useState(0)
  const [current, setCurrent] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const jumpRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    const api = window.promaBotApi
    if (!api?.libraryReadBytes) {
      setError('当前环境不支持读取文件字节。')
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    api.libraryReadBytes(botId, itemId)
      .then((bytes: Uint8Array) => {
        if (cancelled || !bytes?.byteLength) throw new Error('文件为空或已失效。')
        const task = pdfjsLib.getDocument({ data: bytes as Uint8Array })
        return task.promise.then(async (pdf) => {
          if (cancelled) return
          const rendered: PdfPageView[] = []
          for (let index = 1; index <= pdf.numPages; index += 1) {
            if (cancelled) return
            const page = await pdf.getPage(index)
            const viewport = page.getViewport({ scale: 1.4 })
            const canvas = document.createElement('canvas')
            const ratio = Math.max(1, window.devicePixelRatio || 1)
            canvas.width = Math.floor(viewport.width * ratio)
            canvas.height = Math.floor(viewport.height * ratio)
            canvas.style.width = `${Math.floor(viewport.width)}px`
            canvas.style.height = `${Math.floor(viewport.height)}px`
            const context = canvas.getContext('2d')
            if (!context) throw new Error('无法创建画布。')
            context.scale(ratio, ratio)
            await page.render({ canvasContext: context, viewport }).promise
            rendered.push({ canvas, height: viewport.height })
          }
          if (cancelled) return
          setPageCount(pdf.numPages)
          setPages(rendered)
        })
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : 'PDF 解析失败。')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [botId, itemId])

  // 连续滚动：滚动时更新当前页（阅读工具栏跟着走）。
  useEffect(() => {
    const container = containerRef.current
    if (!container || pages.length === 0) return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const index = Number((entry.target as HTMLElement).dataset.page ?? '')
          if (Number.isFinite(index) && index >= 1) setCurrent(index)
        }
      },
      { root: container, threshold: 0.5 },
    )
    for (const page of pages) observer.observe(page.canvas)
    return () => observer.disconnect()
  }, [pages])

  const handleJump = (): void => {
    const value = Number(jumpRef.current?.value ?? 0)
    if (!Number.isFinite(value) || value < 1 || value > pageCount) return
    const target = pages[value - 1]?.canvas
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setCurrent(value)
    if (jumpRef.current) jumpRef.current.value = ''
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border">
      {/* 文件名栏 + 阅读工具（官方：阅读工具移到文件名栏） */}
      <div className="flex items-center gap-2 border-b border-border bg-muted px-3 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium" title={fileName}>{fileName}</span>
        {pageCount > 0 && (
          <span className="shrink-0 text-muted-foreground">{current}/{pageCount} 页</span>
        )}
        {pageCount > 1 && (
          <input
            ref={jumpRef}
            type="number"
            min={1}
            max={pageCount}
            placeholder="页"
            className="h-6 w-12 rounded border border-border bg-background px-1 text-xs"
            onKeyDown={(event) => {
              if (event.key === 'Enter') handleJump()
            }}
          />
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs"
          disabled={pageCount === 0}
          onClick={() => { void handleJump() }}
        >
          跳转
        </Button>
      </div>

      {loading ? (
        <div className="py-10 text-center text-xs text-muted-foreground">正在解析 PDF…</div>
      ) : error ? (
        <div className="py-10 text-center text-xs text-red-500">{error}</div>
      ) : (
        <div ref={containerRef} className="max-h-[60vh] overflow-y-auto bg-muted/30 p-2">
          {pages.map((page, index) => (
            <div key={index} className="mb-2 first:mt-0" data-page={index + 1}>
              <canvas ref={(element) => {
                if (element && pages[index]) {
                  const ctx = element.getContext('2d')
                  if (ctx) ctx.drawImage(pages[index].canvas, 0, 0)
                }
              }} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
