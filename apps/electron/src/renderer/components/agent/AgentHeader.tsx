/**
 * AgentHeader — Agent 会话头部
 *
 * 显示会话标题；通过标题下拉菜单进入重命名。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { ArrowDownToLine, Check, ChevronDown, ExternalLink, Merge, PanelRight, Pencil, PictureInPicture2, Split, X, Users } from 'lucide-react'
import { agentSessionsAtom, agentSideTemporaryAgentMapAtom, agentDiffPanelTabAtom, currentSessionSidePanelOpenAtom, getExplorationSidePanelTab, agentSessionDraftsAtom, agentSessionDraftSyncVersionsAtom } from '@/atoms/agent-atoms'
import { tabsAtom, updateTabTitle, activeTabIdAtom } from '@/atoms/tab-atoms'
import { botsAtom } from '@/atoms/bot-atoms'
import { replaceAgentSessionInFreshnessOrder } from '@/lib/agent-session-list'
import { buildDetachBrowserConfirmText, countOpenBrowserTabs, shouldAskBeforeDetachWithBrowser } from '@/lib/detach-browser-guard'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/** AgentHeader 属性接口 */
interface AgentHeaderProps {
  sessionId: string
}

export function AgentHeader({ sessionId }: AgentHeaderProps): React.ReactElement | null {
  const sessions = useAtomValue(agentSessionsAtom)
  const session = sessions.find((s) => s.id === sessionId) ?? null
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setTabs = useSetAtom(tabsAtom)
  const setSideTemporaryAgentMap = useSetAtom(agentSideTemporaryAgentMapAtom)
  const setSidePanelTabMap = useSetAtom(agentDiffPanelTabAtom)
  const [isRightPanelOpen, setRightPanelOpen] = useAtom(currentSessionSidePanelOpenAtom)
  const [editing, setEditing] = React.useState(false)
  const [editTitle, setEditTitle] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement>(null)

  // v0.23.0 多窗口拆分：当前头部是渲染在主窗口还是独立窗口内（普通会话/探索分支）。
  const isDetachedWindow = React.useMemo(() => {
    const kind = new URLSearchParams(window.location.search).get('window')
    return kind === 'agent-session' || kind === 'exploration-session'
  }, [])

  /** 待确认拆出的网页数；null 表示没有挂起的确认。 */
  const [pendingDetachTabCount, setPendingDetachTabCount] = React.useState<number | null>(null)

  /** 真正执行拆出（重复拆出时主进程聚焦已有窗口）。 */
  const proceedDetach = React.useCallback((): void => {
    void window.electronAPI.openDetachedSessionWindow?.(sessionId, session?.title)
      .catch((error: unknown) => {
        console.error('[AgentHeader] 拆出独立窗口失败:', error)
      })
  }, [sessionId, session?.title])

  /**
   * 把会话拆出为独立窗口。会话里还有打开着的网页时先询问，
   * 确认后网页随会话迁移到新窗口（v0.23.32 拆窗网页恢复）。
   */
  const handleDetach = React.useCallback(async (): Promise<void> => {
    try {
      const state = await window.electronAPI.getAgentBrowserState?.(sessionId)
      if (shouldAskBeforeDetachWithBrowser(state)) {
        setPendingDetachTabCount(countOpenBrowserTabs(state))
        return
      }
    } catch (error: unknown) {
      // 查询失败不阻塞拆分：按没有网页处理。
      console.warn('[AgentHeader] 查询会话网页状态失败:', error)
    }
    proceedDetach()
  }, [sessionId, proceedDetach])

  /** 独立窗口把会话收回主窗口并关闭自己。 */
  const handleMerge = React.useCallback((): void => {
    void window.electronAPI.mergeDetachedSessionWindow?.(sessionId)
      .catch((error: unknown) => {
        console.error('[AgentHeader] 收回会话窗口失败:', error)
      })
  }, [sessionId])

  const setDraftsMap = useSetAtom(agentSessionDraftsAtom)
  const setDraftSyncVersions = useSetAtom(agentSessionDraftSyncVersionsAtom)
  const setActiveTabId = useSetAtom(activeTabIdAtom)
  const bots = useAtomValue(botsAtom)
  const setBots = useSetAtom(botsAtom)

  /** 一键切换到 Bot 模式：创建新 Bot 并将当前标签切换为 Bot 对话。 */
  const handleSwitchToBot = React.useCallback(async (): Promise<void> => {
    try {
      const bot = await window.electronAPI.createBot()
      // 用 Agent 会话标题作为 Bot 名称
      if (session?.title) {
        try {
          const renamed = await window.electronAPI.updateBot({ id: bot.id, name: session.title })
          if (renamed) {
            setBots((prev) => prev.map((b) => (b.id === bot.id ? renamed : b)))
          }
        } catch { /* 重命名失败不阻塞切换 */ }
      }
      setTabs((current) => {
        // 替换当前 Agent 标签为 Bot 标签
        const updated = current.map((tab) =>
          tab.type === 'agent' && tab.sessionId === sessionId
            ? { ...tab, id: bot.id, type: 'chat' as const, sessionId: bot.id, title: bot.name }
            : tab
        )
        return updated.some((t) => t.id === bot.id) ? updated : [...updated, { id: bot.id, type: 'chat' as const, sessionId: bot.id, title: bot.name }]
      })
      setActiveTabId(bot.id)
      void window.electronAPI.markBotViewed(bot.id).catch(() => undefined)
      toast.success(`已切换到 Bot「${bot.name}」`)
    } catch (error) {
      console.error('[AgentHeader] 切换到 Bot 失败:', error)
      toast.error('切换到 Bot 失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }, [session?.title, sessionId, setActiveTabId, setTabs])

  /** 探索分支在独立窗口打开（v0.23.32）；主线会话与工作区保持不变。 */
  const handleOpenBranchWindow = React.useCallback((branch: typeof explorationBranches[number]): void => {
    void window.electronAPI.openDetachedExplorationWindow(branch.id, sessionId, branch.title)
      .catch((error: unknown) => {
        console.error('[AgentHeader] 打开独立探索窗口失败:', error)
      })
  }, [sessionId])

  /** 把探索分支的产物取回到当前会话草稿，不自动发送。 */
  const handlePullBranchArtifacts = React.useCallback(async (branch: typeof explorationBranches[number]): Promise<void> => {
    try {
      const artifacts = await window.electronAPI.pullExplorationArtifacts(branch.id)
      if (!artifacts) {
        toast.info('该分支暂无可取回的产物')
        return
      }
      setDraftSyncVersions((previous) => {
        const next = new Map(previous)
        next.set(sessionId, (next.get(sessionId) ?? 0) + 1)
        return next
      })
      setDraftsMap((previous) => {
        const current = previous.get(sessionId) ?? ''
        const appended = current.trim() ? `${current}\n\n${artifacts.text}` : artifacts.text
        const next = new Map(previous)
        next.set(sessionId, appended)
        return next
      })
      toast.success(`已取回「${artifacts.branchTitle}」的产物到草稿`)
    } catch (error) {
      console.error('[AgentHeader] 取回分支产物失败:', error)
      toast.error('取回分支产物失败')
    }
  }, [sessionId, setDraftsMap, setDraftSyncVersions])

  const explorationBranches = React.useMemo(() => sessions
    .filter((item) => item.explorationParentSessionId === sessionId && item.explorationSourceMessageId)
    .sort((a, b) => b.updatedAt - a.updatedAt), [sessionId, sessions])

  const reopenExploration = React.useCallback((branch: typeof explorationBranches[number]): void => {
    const sourceMessageId = branch.explorationSourceMessageId
    if (!sourceMessageId) return
    setSideTemporaryAgentMap((prev) => {
      const openBranches = prev.get(sessionId) ?? []
      if (openBranches.some((item) => item.sessionId === branch.id)) return prev
      const next = new Map(prev)
      next.set(sessionId, [...openBranches, {
        sessionId: branch.id,
        sourceMessageId,
        sourceLabel: branch.explorationSourceLabel || '主线探索节点',
      }])
      return next
    })
    setRightPanelOpen(true)
    setSidePanelTabMap((prev) => new Map(prev).set(sessionId, getExplorationSidePanelTab(branch.id)))
  }, [sessionId, setRightPanelOpen, setSidePanelTabMap, setSideTemporaryAgentMap])

  if (!session) return null

  /** 进入编辑模式 */
  const startEdit = (): void => {
    setEditTitle(session.title)
    setEditing(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  /** 保存标题 */
  const saveTitle = async (): Promise<void> => {
    const trimmed = editTitle.trim()
    if (!trimmed || trimmed === session.title) {
      setEditing(false)
      return
    }

    try {
      const updated = await window.electronAPI.updateAgentSessionTitle(session.id, trimmed)
      // 同步更新标签页标题
      setTabs((prev) => updateTabTitle(prev, updated.id, updated.title))
      // 同步更新侧边栏会话列表
      setAgentSessions((prev) => replaceAgentSessionInFreshnessOrder(prev, updated))
    } catch (error) {
      console.error('[AgentHeader] 更新标题失败:', error)
    }
    setEditing(false)
  }

  /** 键盘事件 */
  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      saveTitle()
    } else if (e.key === 'Escape') {
      setEditing(false)
    }
  }

  return (
    <div className="relative z-[51] flex items-center gap-2 px-3 h-[48px]">
      {/* 页面标题栏仍可拖动；系统控制按钮由窗口顶部的统一标题栏承载。 */}
      <div className="absolute inset-0 titlebar-drag-region pointer-events-none" />
      {editing ? (
        <div className="flex items-center gap-1.5 flex-1 min-w-0 titlebar-no-drag">
          <input
            ref={inputRef}
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={saveTitle}
            className="flex-1 bg-transparent text-[15px] font-normal border-b border-primary/50 outline-none px-0 py-0.5 min-w-0"
            maxLength={100}
          />
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={saveTitle}
            className="p-1 text-muted-foreground hover:text-foreground transition-colors"
          >
            <Check className="size-3.5" />
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setEditing(false)}
            className="p-1 text-muted-foreground hover:text-foreground transition-colors"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="titlebar-no-drag group flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left transition-colors hover:bg-muted/60"
              aria-label={`会话菜单：${session.title}`}
            >
              <span className="truncate text-[15px] font-normal text-foreground">{session.title}</span>
              <ChevronDown className="size-3 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="z-[100] min-w-40 titlebar-no-drag">
            <DropdownMenuItem onSelect={startEdit}>
              <Pencil className="size-3.5" />
              重命名
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { void handleSwitchToBot() }}>
              <Users className="size-3.5" />
              切换到 Bot
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {explorationBranches.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="titlebar-no-drag inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-[background-color,color,transform] hover:bg-muted hover:text-foreground active:scale-[0.96]"
              aria-label={`打开 ${explorationBranches.length} 个探索分支`}
              title={`打开探索分支（${explorationBranches.length}）`}
            >
              <Split className="size-3.5" />
              <span className="hidden sm:inline">探索</span>
              {explorationBranches.length > 1 && <span className="tabular-nums">{explorationBranches.length}</span>}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="z-[100] w-64 titlebar-no-drag"
            // 选择或失焦关闭后不要把焦点回跳到「探索」触发器，避免出现残留 focus 框。
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            {explorationBranches.map((branch, index) => (
              <React.Fragment key={branch.id}>
                {index > 0 && <DropdownMenuSeparator />}
                <DropdownMenuLabel className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Split className="size-3 shrink-0" />
                  <span className="min-w-0 truncate">{branch.title}</span>
                </DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => reopenExploration(branch)} className="flex items-center gap-2 py-2">
                  <PanelRight className="size-3.5 shrink-0" />
                  在右侧打开
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => handleOpenBranchWindow(branch)} className="flex items-center gap-2 py-2">
                  <ExternalLink className="size-3.5 shrink-0" />
                  独立窗口打开
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handlePullBranchArtifacts(branch)} className="flex items-center gap-2 py-2">
                  <ArrowDownToLine className="size-3.5 shrink-0" />
                  取回产物到草稿
                </DropdownMenuItem>
              </React.Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {isDetachedWindow ? (
          <button
            type="button"
            onClick={handleMerge}
            className="titlebar-no-drag inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] hover:bg-muted hover:text-foreground active:scale-[0.96]"
            aria-label="收回主窗口"
            title="收回主窗口"
          >
            <Merge className="size-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={handleDetach}
            className="titlebar-no-drag inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] hover:bg-muted hover:text-foreground active:scale-[0.96]"
            aria-label="拆出独立窗口"
            title="拆出独立窗口"
          >
            <PictureInPicture2 className="size-4" />
          </button>
        )}
        {!isRightPanelOpen && (
          <button
            type="button"
            onClick={() => setRightPanelOpen(true)}
            className="titlebar-no-drag inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] hover:bg-muted hover:text-foreground active:scale-[0.96]"
            aria-label="展开右侧工作区"
          >
            <PanelRight className="size-4" />
          </button>
        )}
      </div>
      {pendingDetachTabCount !== null && (() => {
        const { title, description } = buildDetachBrowserConfirmText(pendingDetachTabCount)
        return (
          <ConfirmDialog
            open
            onOpenChange={(open) => { if (!open) setPendingDetachTabCount(null) }}
            title={title}
            description={description}
            confirmLabel="拆出窗口"
            cancelLabel="取消"
            variant="default"
            onConfirm={() => {
              setPendingDetachTabCount(null)
              proceedDetach()
            }}
          />
        )
      })()}
    </div>
  )
}
