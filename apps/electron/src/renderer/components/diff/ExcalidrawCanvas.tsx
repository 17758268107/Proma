/**
 * Excalidraw 画布预览/编辑（v0.23.0 画布落地）
 *
 * 在右侧工作区预览 Tab 中查看和编辑 `.excalidraw` 文件：
 * - 组件级懒加载，避免拖慢主界面首屏；
 * - 编辑后防抖自动写回磁盘（复用 writeTextFile 的文件授权链路）；
 * - 只读模式走 Excalidraw 的 viewMode，隐藏编辑工具；
 * - 解析失败时给出明确提示而不是白屏。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Loader2 } from 'lucide-react'
import type {
  AppState,
  BinaryFiles,
  ExcalidrawInitialDataState,
} from '@excalidraw/excalidraw/types'
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { FileAccessOptions } from '@proma/shared'
import { resolvedThemeAtom } from '@/atoms/theme'
import { cn } from '@/lib/utils'

/** 自动保存防抖时间（毫秒） */
const AUTOSAVE_DEBOUNCE_MS = 900

interface ExcalidrawCanvasProps {
  filePath: string
  /** 写入文件所需的路径授权上下文，与预览加载一致 */
  fileAccess: FileAccessOptions
  /** 磁盘上的 .excalidraw JSON 原文 */
  content: string
  readOnly?: boolean
  className?: string
}

type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'

interface ParsedScene {
  initialData: ExcalidrawInitialDataState
  /** 文件内容不是合法画布 JSON（例如空文件也视为可编辑的空画布） */
  parseError: string | null
}

/** 把磁盘 JSON 解析为 Excalidraw 初始数据；空文件给一个干净的空画布。 */
function parseScene(content: string): ParsedScene {
  const trimmed = content.trim()
  if (!trimmed) {
    return {
      initialData: { elements: [], appState: {}, files: {} },
      parseError: null,
    }
  }
  try {
    const raw = JSON.parse(trimmed) as Partial<ExcalidrawInitialDataState> & { elements?: unknown }
    const elements = Array.isArray(raw.elements) ? (raw.elements as readonly OrderedExcalidrawElement[]) : []
    return {
      initialData: {
        elements,
        appState: raw.appState ?? {},
        files: (raw.files ?? {}) as BinaryFiles,
      },
      parseError: null,
    }
  } catch (error) {
    return {
      initialData: { elements: [], appState: {}, files: {} },
      parseError: error instanceof Error ? error.message : '未知解析错误',
    }
  }
}

const ExcalidrawLazy = React.lazy(async () => {
  const module = await import('@excalidraw/excalidraw')
  await import('@excalidraw/excalidraw/index.css')
  return { default: module.Excalidraw }
})

export function ExcalidrawCanvas({
  filePath,
  fileAccess,
  content,
  readOnly = false,
  className,
}: ExcalidrawCanvasProps): React.ReactElement {
  const theme = useAtomValue(resolvedThemeAtom)
  const scene = React.useMemo(() => parseScene(content), [content])
  const [saveStatus, setSaveStatus] = React.useState<SaveStatus>('idle')
  const saveTimerRef = React.useRef<number | null>(null)
  /** 已序列化但尚未落盘的画布内容（卸载/离开画布时冲刷） */
  const pendingSerializedRef = React.useRef<string | null>(null)
  const lastSerializedRef = React.useRef<string>(content)
  const mountedRef = React.useRef(true)
  const flushRef = React.useRef<() => void>(() => {})
  /** 每次切换文件重置保存状态，避免把上一个文件的“已保存”串到这里。 */
  const fileKeyRef = React.useRef(filePath)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // 卸载前同步冲刷待保存内容；writeTextFile 走 IPC，派发后即返回。
      flushRef.current()
    }
  }, [])

  React.useEffect(() => {
    if (fileKeyRef.current !== filePath) {
      fileKeyRef.current = filePath
      lastSerializedRef.current = content
      setSaveStatus('idle')
    }
  }, [filePath, content])

  const writeScene = React.useCallback(async (serialized: string): Promise<void> => {
    try {
      const ok = await window.electronAPI.writeTextFile(filePath, serialized, fileAccess)
      if (!mountedRef.current) return
      if (ok) {
        lastSerializedRef.current = serialized
        setSaveStatus('saved')
      } else {
        setSaveStatus('error')
      }
    } catch (error) {
      console.error('[ExcalidrawCanvas] 保存画布失败:', error)
      if (mountedRef.current) setSaveStatus('error')
    }
  }, [filePath, fileAccess])

  const handleChange = React.useCallback((
    elements: readonly OrderedExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ): void => {
    if (readOnly || !mountedRef.current) return
    void import('@excalidraw/excalidraw').then(({ serializeAsJSON }) => {
      if (!mountedRef.current) return
      const serialized = serializeAsJSON(elements, appState, files, 'local')
      if (serialized === lastSerializedRef.current) return
      pendingSerializedRef.current = serialized
      setSaveStatus('dirty')
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null
        const pending = pendingSerializedRef.current
        pendingSerializedRef.current = null
        if (pending === null || pending === lastSerializedRef.current) return
        setSaveStatus('saving')
        void writeScene(pending)
      }, AUTOSAVE_DEBOUNCE_MS)
    })
  }, [readOnly, writeScene])

  /** 立即冲刷待保存的编辑（指针离开画布 / 卸载时调用）。 */
  const flushPending = React.useCallback((): void => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const pending = pendingSerializedRef.current
    pendingSerializedRef.current = null
    if (pending === null || pending === lastSerializedRef.current) return
    setSaveStatus('saving')
    void writeScene(pending)
  }, [writeScene])

  React.useEffect(() => {
    flushRef.current = flushPending
  }, [flushPending])

  if (scene.parseError) {
    return (
      <div className={cn('flex h-full items-center justify-center px-6', className)}>
        <div className="max-w-sm rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-center">
          <p className="text-[13px] font-medium text-destructive">画布文件无法解析</p>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">{scene.parseError}</p>
          <p className="mt-2 text-[11px] text-muted-foreground/80">文件仍保留原样；如需继续编辑请先修复或清空该 .excalidraw。</p>
        </div>
      </div>
    )
  }

  return (
    <div className={cn('relative h-full w-full overflow-hidden', className)} onPointerLeave={flushPending}>
      <React.Suspense
        fallback={(
          <div className="flex h-full items-center justify-center gap-2 text-[13px] text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            正在加载画布引擎…
          </div>
        )}
      >
        <ExcalidrawLazy
          key={filePath}
          initialData={scene.initialData}
          viewModeEnabled={readOnly}
          theme={theme}
          langCode="zh-CN"
          onChange={handleChange}
          name={filePath.split(/[\\/]/).pop()}
        />
      </React.Suspense>
      {saveStatus !== 'idle' && (
        <div
          className={cn(
            'pointer-events-none absolute bottom-3 right-3 z-10 rounded-full border px-2.5 py-1 text-[11px] shadow-sm backdrop-blur-sm transition-colors',
            saveStatus === 'error'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : 'border-border/40 bg-background/85 text-muted-foreground',
          )}
          role="status"
        >
          {saveStatus === 'dirty' && '编辑中…'}
          {saveStatus === 'saving' && '保存中…'}
          {saveStatus === 'saved' && '已保存'}
          {saveStatus === 'error' && '保存失败，改动仍在本页'}
        </div>
      )}
    </div>
  )
}
