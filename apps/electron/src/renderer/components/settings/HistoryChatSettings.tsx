/**
 * HistoryChatSettings — 设置 → 历史 Chat
 *
 * 官方文档 /docs/settings-legacy-chat 口径：
 * - 两张卡：历史 Chat 记录（右上「N 个对话」+「用 Agent 读取历史」）、
 *   自定义 Chat 工具（右上「N 个工具」+「转换为 Skills」），数量为 0 时按钮禁用；
 * - 列表按标题查找，支持归档筛选与分页；逐条「用 Agent 处理」；
 * - 交给 Agent 的是快照与索引（写进该会话工作台目录），提示词预填输入框由用户确认后发送；
 * - 准备失败在卡片/行内提示，原始资料未修改，重试沿同一次准备继续。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import {
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  FolderSearch,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  Wrench,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ChatToolInfo, ConversationMeta } from '@proma/shared'
import { conversationsAtom } from '@/atoms/chat-atoms'
import { chatToolsAtom } from '@/atoms/chat-tool-atoms'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { copyTextToClipboard } from '@/lib/clipboard'
import { useOpenSession } from '@/hooks/useOpenSession'
import { useMigrateChatToAgent } from '@/hooks/useMigrateChatToAgent'
import {
  HISTORY_CHAT_ARCHIVE_OPTIONS,
  HISTORY_CHAT_PAGE_SIZE,
  HISTORY_CHAT_PREVIEW_LIMIT,
  buildCustomToolMigrationPrompt,
  buildHistoryChatPreview,
  formatConversationUpdatedAt,
  queryHistoryChat,
  type HistoryChatArchiveFilter,
  type HistoryChatPreview,
} from '@/lib/history-chat-utils'
import { SettingsCard, SettingsSection, SettingsSegmentedControl } from './primitives'

// ===== 会话行 =====

interface HistoryChatRowProps {
  conversation: ConversationMeta
  preview: HistoryChatPreview | undefined
  loadingPreview: boolean
  now: number
  handingOff: boolean
  renaming: boolean
  renameDraft: string
  onRenameDraftChange: (value: string) => void
  onOpen: () => void
  onStartRename: () => void
  onFinishRename: () => void
  onCancelRename: () => void
  onHandoff: () => void
  onToggleArchive: () => void
  onRequestDelete: () => void
}

const HistoryChatRow = React.memo(function HistoryChatRow({
  conversation,
  preview,
  loadingPreview,
  now,
  handingOff,
  renaming,
  renameDraft,
  onRenameDraftChange,
  onOpen,
  onStartRename,
  onFinishRename,
  onCancelRename,
  onHandoff,
  onToggleArchive,
  onRequestDelete,
}: HistoryChatRowProps): React.ReactElement {
  const isArchived = conversation.archived === true

  return (
    <div className="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/40">
      <span
        className={cn(
          'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg',
          isArchived ? 'bg-muted text-muted-foreground/70' : 'bg-muted/70 text-foreground/70',
        )}
        aria-hidden="true"
      >
        {isArchived ? <Archive size={15} /> : <MessageSquare size={15} />}
      </span>

      <div className="min-w-0 flex-1">
        {renaming ? (
          <div className="flex items-center gap-1.5">
            <Input
              autoFocus
              value={renameDraft}
              maxLength={100}
              onChange={(event) => onRenameDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  onFinishRename()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  onCancelRename()
                }
              }}
              aria-label="会话新标题"
              className="h-8 flex-1"
            />
            <Button type="button" size="icon-sm" variant="ghost" onClick={onFinishRename} aria-label="保存标题">
              <Check className="size-3.5" />
            </Button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onOpen}
            title={conversation.title}
            className="block max-w-full truncate text-left text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:underline"
          >
            {conversation.title || '未命名对话'}
          </button>
        )}

        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <span>{formatConversationUpdatedAt(conversation.updatedAt, now)}</span>
          <span aria-hidden="true">·</span>
          {preview ? (
            <span>{preview.total} 条消息</span>
          ) : loadingPreview ? (
            <span className="inline-flex items-center gap-1">
              <Loader2 className="size-3 animate-spin" />
              读取中
            </span>
          ) : (
            <span>消息数未知</span>
          )}
          {conversation.pinned && (
            <>
              <span aria-hidden="true">·</span>
              <span>已置顶</span>
            </>
          )}
          {isArchived && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              已归档
            </span>
          )}
        </div>

        {preview?.snippet && (
          <p className="mt-1 line-clamp-1 text-xs leading-5 text-muted-foreground/80" title={preview.snippet}>
            {preview.snippet}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={onHandoff}
          disabled={handingOff}
          className="gap-1.5"
        >
          {handingOff ? <Loader2 className="size-3.5 animate-spin" /> : <Bot className="size-3.5" />}
          用 Agent 处理
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="更多操作">
              <MoreHorizontal className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[168px]">
            <DropdownMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={onOpen}>
              <MessageSquare size={14} />
              打开会话
            </DropdownMenuItem>
            <DropdownMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={onStartRename}>
              <Pencil size={14} />
              重命名
            </DropdownMenuItem>
            <DropdownMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={onToggleArchive}>
              {isArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
              {isArchived ? '取消归档' : '归档'}
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-0.5" />
            <DropdownMenuItem className="text-xs py-1 [&>svg]:size-3.5 text-destructive" onSelect={onRequestDelete}>
              <Trash2 size={14} />
              删除会话
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
})

// ===== 面板 =====

export function HistoryChatSettings(): React.ReactElement {
  const [conversations, setConversations] = useAtom(conversationsAtom)
  const chatTools = useAtomValue(chatToolsAtom)
  const setChatTools = useSetAtom(chatToolsAtom)
  const openSession = useOpenSession()
  const migrateChatToAgent = useMigrateChatToAgent()

  const [query, setQuery] = React.useState('')
  const [archiveFilter, setArchiveFilter] = React.useState<HistoryChatArchiveFilter>('all')
  const [pageIndex, setPageIndex] = React.useState(0)
  const [previews, setPreviews] = React.useState<Map<string, HistoryChatPreview>>(() => new Map())
  const previewsRef = React.useRef(new Map<string, HistoryChatPreview>())
  const [loadingPreviews, setLoadingPreviews] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const [handoffId, setHandoffId] = React.useState<string | null>(null)
  /** 正在交接的历史对话（失败重试时沿同一次准备继续） */
  const [handoffTarget, setHandoffTarget] = React.useState<ConversationMeta | null>(null)
  /** 单条交接已创建的会话（失败重试时沿用，不新建空会话） */
  const [handoffSessionId, setHandoffSessionId] = React.useState<string | undefined>(undefined)
  /** 卡片/行内展示的准备失败信息（原始资料未修改，可重试） */
  const [handoffError, setHandoffError] = React.useState<string | null>(null)
  /** 批量/工具交接的进行中态：null=空闲，'loading'=准备中，string=已建会话 */
  const [bulkHandoffId, setBulkHandoffId] = React.useState<string | 'loading' | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const [renameDraft, setRenameDraft] = React.useState('')
  const [pendingDelete, setPendingDelete] = React.useState<ConversationMeta | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  const [pendingToolDelete, setPendingToolDelete] = React.useState<ChatToolInfo | null>(null)
  const [now, setNow] = React.useState(() => Date.now())

  /** 首次进入面板时以后端为准刷新会话与工具，避免依赖侧边栏的加载时机 */
  const refreshAll = React.useCallback(async (): Promise<void> => {
    setRefreshing(true)
    try {
      const [list, tools] = await Promise.all([
        window.electronAPI.listConversations(),
        window.electronAPI.getChatTools(),
      ])
      setConversations(list)
      setChatTools(tools)
      setNow(Date.now())
    } catch (error) {
      console.error('[历史 Chat] 加载历史会话失败:', error)
      toast.error('加载历史 Chat 失败')
    } finally {
      setRefreshing(false)
    }
  }, [setConversations, setChatTools])

  React.useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  /** 相对时间每分钟自动刷新 */
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  const page = React.useMemo(
    () => queryHistoryChat(conversations, { query, archiveFilter, pageIndex, pageSize: HISTORY_CHAT_PAGE_SIZE }),
    [conversations, query, archiveFilter, pageIndex],
  )

  const pageIdsKey = React.useMemo(() => page.items.map((c) => c.id).join(','), [page.items])

  /** 为当前页会话按需加载消息数与最后提问（不批量读取全部历史） */
  React.useEffect(() => {
    const pending = page.items.filter((conversation) => !previewsRef.current.has(conversation.id))
    if (pending.length === 0) {
      setLoadingPreviews(false)
      return
    }
    let cancelled = false
    setLoadingPreviews(true)
    void (async () => {
      const entries = await Promise.all(
        pending.map(async (conversation): Promise<[string, HistoryChatPreview] | null> => {
          try {
            const result = await window.electronAPI.getRecentMessages(conversation.id, HISTORY_CHAT_PREVIEW_LIMIT)
            return [conversation.id, buildHistoryChatPreview(result)]
          } catch (error) {
            console.error('[历史 Chat] 读取会话预览失败:', conversation.id, error)
            return null
          }
        }),
      )
      if (cancelled) return
      for (const entry of entries) {
        if (entry) previewsRef.current.set(entry[0], entry[1])
      }
      setPreviews(new Map(previewsRef.current))
      setLoadingPreviews(false)
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageIdsKey])

  const customTools = React.useMemo(() => chatTools.filter((t) => t.meta.category === 'custom'), [chatTools])

  /** 搜索或筛选条件变化时回到第一页 */
  const handleQueryChange = (value: string): void => {
    setQuery(value)
    setPageIndex(0)
  }
  const handleArchiveFilterChange = (value: string): void => {
    setArchiveFilter(value as HistoryChatArchiveFilter)
    setPageIndex(0)
  }

  const handleHandoff = React.useCallback(async (conversation: ConversationMeta): Promise<void> => {
    if (handoffId) return
    setHandoffId(conversation.id)
    setHandoffTarget(conversation)
    setHandoffError(null)
    try {
      const sessionId = await migrateChatToAgent(
        {
          conversationId: conversation.id,
          title: conversation.title,
        },
        // 失败重试时沿用同一次准备，不新建空会话
        { reuseSessionId: handoffSessionId },
      )
      // 迁移会刷新 Agent 会话列表；这里同步一次历史 Chat 的更新时间
      if (sessionId) {
        setHandoffSessionId(sessionId)
        const list = await window.electronAPI.listConversations().catch(() => null)
        if (list) setConversations(list)
      }
    } catch (error) {
      console.error('[历史 Chat] 交给 Agent 处理失败:', error)
      setHandoffError(error instanceof Error ? error.message : '准备失败')
    } finally {
      setHandoffId(null)
    }
  }, [handoffId, handoffSessionId, migrateChatToAgent, setConversations])

  /** 「用 Agent 读取历史」：新建 Agent 会话并预填批量读取提示词（不发送） */
  const handleBulkRead = React.useCallback(async (): Promise<void> => {
    if (bulkHandoffId) return
    setBulkHandoffId('loading')
    setHandoffError(null)
    try {
      const sessionId = await migrateChatToAgent({ conversationId: '', title: '', bulk: true })
      if (sessionId) setBulkHandoffId(sessionId)
    } catch (error) {
      console.error('[历史 Chat] 批量读取准备失败:', error)
      setHandoffError(error instanceof Error ? error.message : '准备失败')
      setBulkHandoffId(null)
    }
  }, [bulkHandoffId, migrateChatToAgent])

  /** 「转换为 Skills」：新建 Agent 会话并预填工具迁移提示词（快照不含凭据，不发送） */
  const handleConvertTools = React.useCallback(async (): Promise<void> => {
    if (bulkHandoffId) return
    setBulkHandoffId('loading')
    setHandoffError(null)
    try {
      const sessionId = await migrateChatToAgent({
        conversationId: '',
        title: '',
        tools: customTools.map((tool) => tool.meta),
      })
      if (sessionId) setBulkHandoffId(sessionId)
    } catch (error) {
      console.error('[历史 Chat] 工具转换准备失败:', error)
      setHandoffError(error instanceof Error ? error.message : '准备失败')
      setBulkHandoffId(null)
    }
  }, [bulkHandoffId, customTools, migrateChatToAgent])

  /** 失败重试：沿同一次准备继续（单条用已建会话，批量重新准备索引） */
  const handleRetry = React.useCallback(async (): Promise<void> => {
    setHandoffError(null)
    if (handoffTarget) {
      await handleHandoff(handoffTarget)
      return
    }
    if (bulkHandoffId === 'loading') return
    if (bulkHandoffId) {
      // 已建会话：只需重新准备并预填，不新建会话
      setBulkHandoffId('loading')
      try {
        await migrateChatToAgent(
          { conversationId: '', title: '', bulk: true },
          { reuseSessionId: bulkHandoffId },
        )
      } catch (error) {
        console.error('[历史 Chat] 批量读取重试失败:', error)
        setHandoffError(error instanceof Error ? error.message : '准备失败')
        setBulkHandoffId(null)
      }
      return
    }
    await handleBulkRead()
  }, [bulkHandoffId, handoffTarget, handleBulkRead, handleHandoff, migrateChatToAgent])

  const startRename = React.useCallback((conversation: ConversationMeta): void => {
    setRenamingId(conversation.id)
    setRenameDraft(conversation.title)
  }, [])

  const finishRename = React.useCallback(async (): Promise<void> => {
    const targetId = renamingId
    if (!targetId) return
    const conversation = conversations.find((c) => c.id === targetId)
    const trimmed = renameDraft.trim()
    setRenamingId(null)
    if (!conversation || !trimmed || trimmed === conversation.title) return
    try {
      const updated = await window.electronAPI.updateConversationTitle(conversation.id, trimmed)
      setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
      toast.success('标题已更新')
    } catch (error) {
      console.error('[历史 Chat] 重命名失败:', error)
      toast.error('重命名失败')
    }
  }, [renamingId, renameDraft, conversations, setConversations])

  const handleToggleArchive = React.useCallback(async (conversation: ConversationMeta): Promise<void> => {
    try {
      const updated = await window.electronAPI.toggleArchiveConversation(conversation.id)
      setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
      toast.success(updated.archived ? '已归档该会话' : '已取消归档')
    } catch (error) {
      console.error('[历史 Chat] 归档状态切换失败:', error)
      toast.error('归档操作失败')
    }
  }, [setConversations])

  const handleConfirmDelete = React.useCallback(async (): Promise<void> => {
    if (!pendingDelete) return
    setDeleting(true)
    try {
      await window.electronAPI.deleteConversation(pendingDelete.id)
      setConversations((prev) => prev.filter((c) => c.id !== pendingDelete.id))
      previewsRef.current.delete(pendingDelete.id)
      setPreviews(new Map(previewsRef.current))
      toast.success('已删除会话')
      setPendingDelete(null)
    } catch (error) {
      console.error('[历史 Chat] 删除会话失败:', error)
      toast.error('删除失败')
    } finally {
      setDeleting(false)
    }
  }, [pendingDelete, setConversations])

  const handleCopyToolPrompt = React.useCallback(async (tool: ChatToolInfo): Promise<void> => {
    try {
      await copyTextToClipboard(buildCustomToolMigrationPrompt([tool.meta]))
      toast.success('迁移提示词已复制', {
        description: '粘贴到任意 Agent 会话，由 Agent 重建等价的 Skill / MCP 工具',
      })
    } catch (error) {
      console.error('[历史 Chat] 复制迁移提示词失败:', error)
      toast.error('复制失败，请手动复制')
    }
  }, [])

  const handleConfirmDeleteTool = React.useCallback(async (): Promise<void> => {
    if (!pendingToolDelete) return
    setDeleting(true)
    try {
      await window.electronAPI.deleteCustomChatTool(pendingToolDelete.meta.id)
      const tools = await window.electronAPI.getChatTools()
      setChatTools(tools)
      toast.success('已删除旧自定义工具')
      setPendingToolDelete(null)
    } catch (error) {
      console.error('[历史 Chat] 删除自定义工具失败:', error)
      toast.error('删除失败')
    } finally {
      setDeleting(false)
    }
  }, [pendingToolDelete, setChatTools])

  const showListSkeleton = refreshing && conversations.length === 0
  const showEmptyState = !showListSkeleton && page.total === 0

  return (
    <div className="space-y-8">
      <SettingsSection
        title="历史 Chat"
        description="此设备上的历史记录和自定义工具仍会保留。让 Agent 帮你查找旧对话，或把工具整理为 Skills。"
        action={
          <Button type="button" size="sm" variant="outline" onClick={() => void refreshAll()} disabled={refreshing} className="gap-1.5">
            {refreshing ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            刷新历史 Chat 资料
          </Button>
        }
      >
        {/* 记录卡：右上「N 个对话」+ 主按钮「用 Agent 读取历史」（0 条时禁用） */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">
            共 <span className="font-medium text-foreground">{conversations.length}</span> 个对话
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              disabled={conversations.length === 0 || bulkHandoffId !== null}
              onClick={() => void handleBulkRead()}
            >
              {bulkHandoffId === 'loading' ? <Loader2 className="size-3.5 animate-spin" /> : <Bot className="size-3.5" />}
              用 Agent 读取历史
            </Button>
          </div>
        </div>
        {/* 准备失败：行内提示，原始资料未修改，可重试 */}
        {handoffError && (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
            <span className="min-w-0 flex-1">原始资料未修改，可点击下方重试：{handoffError}</span>
            <Button type="button" size="sm" variant="outline" className="h-6 shrink-0 px-2 text-xs" onClick={() => void handleRetry()}>
              重试
            </Button>
          </div>
        )}
      </SettingsSection>

      <SettingsSection title="历史 Chat 记录" description="按标题查找，选择一条记录交给 Agent 阅读、整理或继续处理。不会打开旧 Chat 模式。">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/60" />
            <Input
              value={query}
              onChange={(event) => handleQueryChange(event.target.value)}
              placeholder="搜索对话标题…"
              aria-label="搜索对话标题"
              className="h-9 pl-9"
            />
          </div>
          <div className="inline-flex shrink-0 self-start rounded-lg bg-muted p-1 gap-0.5 sm:self-auto">
            {HISTORY_CHAT_ARCHIVE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => handleArchiveFilterChange(option.value)}
                className={cn(
                  'px-3 py-1.5 rounded-md text-sm font-medium transition-colors',
                  archiveFilter === option.value
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {showListSkeleton ? (
          <div className="flex items-center justify-center rounded-xl border border-border/60 bg-muted/20 px-4 py-12">
            <Spinner size="sm" className="text-muted-foreground/60" />
          </div>
        ) : showEmptyState ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/70 bg-muted/20 px-4 py-12 text-center">
            <FolderSearch className="size-6 text-muted-foreground/60" />
            <p className="text-sm font-medium text-foreground">
              {conversations.length === 0 ? '此设备暂未发现历史 Chat 记录。' : '没有符合条件的历史对话'}
            </p>
            <p className="max-w-[420px] text-xs leading-5 text-muted-foreground">
              {conversations.length === 0
                ? 'Chat 模式退役后不再新建对话；如需继续交流，请在左侧「新建任务」中创建 Agent 会话。'
                : '换个关键词试试，或把归档筛选切换回「全部记录」。'}
            </p>
          </div>
        ) : (
          <>
            <SettingsCard>
              {page.items.map((conversation) => (
                <HistoryChatRow
                  key={conversation.id}
                  conversation={conversation}
                  preview={previews.get(conversation.id)}
                  loadingPreview={loadingPreviews}
                  now={now}
                  handingOff={handoffId === conversation.id}
                  renaming={renamingId === conversation.id}
                  renameDraft={renameDraft}
                  onRenameDraftChange={setRenameDraft}
                  onOpen={() => openSession('chat', conversation.id, conversation.title)}
                  onStartRename={() => startRename(conversation)}
                  onFinishRename={() => void finishRename()}
                  onCancelRename={() => setRenamingId(null)}
                  onHandoff={() => void handleHandoff(conversation)}
                  onToggleArchive={() => void handleToggleArchive(conversation)}
                  onRequestDelete={() => setPendingDelete(conversation)}
                />
              ))}
            </SettingsCard>

            {/* 分页：每页 20 条，文档口径「共 N 条 · a–b」+ 文字按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                共 {page.total} 条 · {page.from}–{page.to}
              </p>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={page.pageIndex === 0}
                  onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                >
                  上一页
                </Button>
                <span className="min-w-[72px] text-center text-xs text-muted-foreground">
                  {page.pageIndex + 1} / {page.pageCount}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={page.pageIndex >= page.pageCount - 1}
                  onClick={() => setPageIndex((prev) => Math.min(page.pageCount - 1, prev + 1))}
                >
                  下一页
                </Button>
              </div>
            </div>
          </>
        )}
      </SettingsSection>

      <SettingsSection
        title="自定义 Chat 工具"
        description="Chat 模式曾支持自定义 HTTP 工具。这些定义保留在本地配置中，可交给 Agent 重建为 Skill 或 MCP 工具。"
        action={
          <Button
            type="button"
            size="sm"
            disabled={customTools.length === 0 || bulkHandoffId !== null}
            onClick={() => void handleConvertTools()}
            className="gap-1.5"
          >
            {bulkHandoffId === 'loading' ? <Loader2 className="size-3.5 animate-spin" /> : <Wrench className="size-3.5" />}
            转换为 Skills
          </Button>
        }
      >
        {/* 工具卡：右上「N 个工具」 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">
            共 <span className="font-medium text-foreground">{customTools.length}</span> 个工具
          </span>
          <span className="text-xs text-muted-foreground/70">工具快照不含任何凭据，凭据需迁移后在设置中补充</span>
        </div>
        {customTools.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 bg-muted/20 px-4 py-8 text-center">
            <p className="text-sm font-medium text-foreground">没有需要迁移的自定义工具</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              旧版 Chat 的工具开关与 Agent 模式推荐不影响日常使用，可以忽略本节。
            </p>
          </div>
        ) : (
          <SettingsCard>
            {customTools.map((tool) => (
              <div key={tool.meta.id} className="flex items-start gap-3 px-4 py-3">
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground/70" aria-hidden="true">
                  <Wrench size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium text-foreground">{tool.meta.name}</p>
                    <span className="shrink-0 text-xs text-muted-foreground">{tool.meta.id}</span>
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted-foreground">
                    {tool.meta.description || '未填写描述'}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground/80">
                    {tool.meta.executorType === 'http' ? 'HTTP 调用' : '内置执行'} · 参数 {tool.meta.params.length} 个
                    {tool.enabled ? ' · 当前启用' : ' · 当前停用'}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button type="button" size="sm" variant="outline" onClick={() => void handleCopyToolPrompt(tool)}>
                    迁移到 Agent 工具
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`删除自定义工具 ${tool.meta.name}`}
                    onClick={() => setPendingToolDelete(tool)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </SettingsCard>
        )}
      </SettingsSection>

      {/* 页脚：交接语义说明（只准备本机资料，由用户确认发送） */}
      <p className="px-1 text-xs leading-5 text-muted-foreground/70">
        只准备本机资料并填入提示词。由你确认发送，不会自动执行旧指令或调用工具。
      </p>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => { if (!open) setPendingDelete(null) }}
        title="删除历史会话？"
        description={`「${pendingDelete?.title ?? ''}」的聊天记录将从本机移除，且无法恢复。`}
        confirmLabel="删除"
        loadingLabel="删除中"
        loading={deleting}
        onConfirm={() => void handleConfirmDelete()}
      />

      <ConfirmDialog
        open={pendingToolDelete !== null}
        onOpenChange={(open) => { if (!open) setPendingToolDelete(null) }}
        title="删除旧自定义工具？"
        description={`「${pendingToolDelete?.meta.name ?? ''}」的定义会从 chat-tools.json 中移除。建议先复制迁移提示词。`}
        confirmLabel="删除"
        loadingLabel="删除中"
        loading={deleting}
        onConfirm={() => void handleConfirmDeleteTool()}
      />
    </div>
  )
}
