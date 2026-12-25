/**
 * 独立会话窗口应用（v0.23.0 多窗口拆分）
 *
 * 由主进程用 `?window=agent-session&session=<id>` 打开。窗口内只渲染一个
 * Agent 会话的完整视图（含右侧工作区），不显示全局侧边栏与标签栏；
 * 会话运行仍在主进程，流式事件经由 useGlobalAgentListeners 接管。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { Loader2 } from 'lucide-react'
import { agentDiffPanelTabAtom, agentSessionsAtom, currentAgentSessionIdAtom, getBrowserSidePanelTab } from '@/atoms/agent-atoms'
import { browserPanelMinimizedMapAtom, browserPanelOpenMapAtom, browserStateMapAtom } from '@/atoms/browser-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { TooltipProvider } from '@/components/ui/tooltip'
import { WindowControls } from '@/components/WindowControls'
import { useGlobalAgentListeners } from '@/hooks/useGlobalAgentListeners'
import { detectIsWindows } from '@/lib/platform'
import { getWindowTitlebarContentInsetClass } from '@/lib/window-titlebar-layout'
import { buildPreviewFileFromHtmlFocus } from '@/lib/detached-workspace-restore'
import { openPreviewInStore } from '@/components/diff/preview-opener'
import { RightSidePanel } from '@/components/app-shell/RightSidePanel'
import { QuickCaptureHost } from '@/components/planning/QuickCaptureHost'
import { cn } from '@/lib/utils'
import { AgentView } from './AgentView'

/** 独立会话窗口内的全局监听（流式事件/完成通知），与主窗口共享同一套原子状态语义。 */
function DetachedAgentListeners(): null {
  useGlobalAgentListeners()
  return null
}

export function DetachedSessionWindowApp(): React.ReactElement {
  const params = new URLSearchParams(window.location.search)
  const sessionId = params.get('session') ?? ''
  const parentSessionId = params.get('parent')
  // 窗口类型：普通会话拆窗 或 探索分支独立成窗（v0.23.32）。
  const isExploration = params.get('window') === 'exploration-session'
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setCurrentAgentSessionId = useSetAtom(currentAgentSessionIdAtom)
  const setAppMode = useSetAtom(appModeAtom)
  const isWindows = React.useMemo(() => detectIsWindows(), [])
  const [isLoading, setIsLoading] = React.useState(true)
  const [sessionExists, setSessionExists] = React.useState<boolean | null>(null)
  const agentSessions = useAtomValue(agentSessionsAtom)

  // 会话列表只拉取一次：AgentView 依赖 agentSessionsAtom 里的会话元数据。
  React.useEffect(() => {
    if (!sessionId) {
      setIsLoading(false)
      setSessionExists(false)
      return
    }
    let cancelled = false
    setAppMode('agent')
    setCurrentAgentSessionId(sessionId)
    void window.electronAPI
      .listAgentSessions()
      .then((sessions) => {
        if (cancelled) return
        setAgentSessions(sessions)
        setSessionExists(sessions.some((session) => session.id === sessionId))
      })
      .catch((error: unknown) => {
        console.error('[DetachedSessionWindowApp] 加载会话列表失败:', error)
        if (!cancelled) setSessionExists(false)
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, setAgentSessions, setAppMode, setCurrentAgentSessionId])

  // 窗口标题跟随会话标题（主进程创建时只有占位标题）。
  React.useEffect(() => {
    const session = agentSessions.find((item) => item.id === sessionId)
    if (session) {
      document.title = isExploration ? `Proma · 独立探索窗口 · ${session.title}` : `Proma · ${session.title}`
    }
  }, [agentSessions, sessionId, isExploration])

  // 右侧工作区宽度：独立窗口没有主窗口的拖拽布局，按视口给一个稳定值。
  const workspaceWidth = React.useMemo(() => {
    const viewport = typeof window === 'undefined' ? 1280 : window.innerWidth
    return Math.round(Math.min(560, Math.max(360, viewport * 0.34)))
  }, [])

  // 拆出的窗口是一份新的 renderer，右侧工作区的预览状态不跨窗口共享（v0.23.62）：
  // 会话带着本地文件预览拆窗时，从主进程记录的聚焦预览重建，右工作区不再整块空掉。
  const store = useStore()
  const [workspaceRestoreStarted, setWorkspaceRestoreStarted] = React.useState(false)
  React.useEffect(() => {
    if (sessionExists !== true || workspaceRestoreStarted) return
    setWorkspaceRestoreStarted(true)
    void window.electronAPI.getSessionHtmlPreviewFocus(sessionId)
      .then((snapshot) => {
        const file = buildPreviewFileFromHtmlFocus(snapshot)
        if (!file) return
        openPreviewInStore(store, sessionId, file)
      })
      .catch((error: unknown) => {
        console.warn('[DetachedSessionWindowApp] 恢复右侧工作区预览失败:', error)
      })
  }, [sessionId, sessionExists, store, workspaceRestoreStarted])

  // 拆窗网页恢复（v0.23.32）：会话里还有打开着的网页时，独立窗口直接接管它们的呈现，
  // 不再出现「主窗口那边还挂着网页、新窗口里什么都没有」的静默失败。
  React.useEffect(() => {
    if (sessionExists !== true) return
    let cancelled = false
    void window.electronAPI.getAgentBrowserState(sessionId)
      .then((state) => {
        if (cancelled || !state || state.tabs.length === 0) return
        store.set(browserStateMapAtom, (previous) => {
          const next = new Map(previous)
          next.set(sessionId, state)
          return next
        })
        store.set(browserPanelOpenMapAtom, (previous) => {
          const next = new Map(previous)
          next.set(sessionId, true)
          return next
        })
        store.set(browserPanelMinimizedMapAtom, (previous) => {
          const next = new Map(previous)
          next.set(sessionId, false)
          return next
        })
        store.set(agentDiffPanelTabAtom, (previous) => {
          const next = new Map(previous)
          next.set(sessionId, getBrowserSidePanelTab(state.activeTabId))
          return next
        })
      })
      .catch((error: unknown) => {
        console.warn('[DetachedSessionWindowApp] 恢复会话网页失败:', error)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, sessionExists, store])

  if (isLoading) {
    return (
      <div className={cn('flex h-screen items-center justify-center bg-background', getWindowTitlebarContentInsetClass(isWindows))}>
        <WindowControls />
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  if (sessionExists === false) {
    return (
      <div className={cn('flex h-screen items-center justify-center bg-background', getWindowTitlebarContentInsetClass(isWindows))}>
        <WindowControls />
        <div className="text-center">
          <p className="text-sm text-muted-foreground">该会话已不存在或无权访问。</p>
          <p className="mt-1 text-xs text-muted-foreground/70">可以关闭本窗口，回到主窗口继续。</p>
        </div>
      </div>
    )
  }

  return (
    <TooltipProvider delayDuration={200} disableHoverableContent>
      <DetachedAgentListeners />
      {/* 独立窗口内同样支持 Cmd/Ctrl+Shift+T 快速捕获 */}
      <QuickCaptureHost />
      <div className={cn('relative flex h-screen w-screen overflow-hidden bg-background', getWindowTitlebarContentInsetClass(isWindows))}>
        <WindowControls />
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {isExploration && (
            <div className="flex shrink-0 items-center gap-2 border-b border-border/40 bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">
                独立探索窗口
              </span>
              <span>主线会话与工作区保持不变；可在主会话标题栏取回分支产物到草稿。</span>
              {parentSessionId && <span className="truncate opacity-70">父会话 {parentSessionId.slice(0, 8)}…</span>}
            </div>
          )}
          <AgentView sessionId={sessionId} />
        </div>
        {/* 独立窗口保留右侧工作区（v0.23.62）：文件、改动、预览与项目级能力都在这里呈现 */}
        <RightSidePanel width={workspaceWidth} />
      </div>
    </TooltipProvider>
  )
}
