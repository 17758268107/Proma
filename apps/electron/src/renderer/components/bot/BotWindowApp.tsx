/**
 * BotWindowApp - Proma Bot 会话窗口最小界面（`?window=bot`，Stage D8b）
 *
 * 只做安全、可用的引擎入口：列 Bot（listBots）、发回合（submitBotTurn）、
 * 订阅推送（onBotChatEvent / onBotRunningChanged）显示回合结果与运行状态。
 * 不还原官方视觉；`promaBotApi` 缺失或 `botEnabled` 关闭时渲染明确的安全占位，
 * 所有引擎调用 try/catch 兜底，绝不白屏或抛未捕获异常。
 */

import * as React from 'react'
import { Button } from '@/components/ui/button'
import { BotTaskBoard } from './BotTaskBoard'
import { BotPdfDocument } from './BotPdfDocument'
import { readImageFiles, stageImageDrafts } from './bot-image-drafts'
import { bubbleRoleForSourceLabel, type BubbleRole } from '@/lib/bot-task-board'

/** 引擎 listBots() 返回的 BotSummary 最小防御形状（`{ bot: { id, name, avatar }, preview }`）。 */
interface EngineBotEntry {
  bot?: { id?: unknown; name?: unknown; avatar?: unknown }
  preview?: unknown
}

/** 界面内的一条消息行（本窗口会话内累积，不拉历史）。 */
interface BotRow {
  id: string
  role: 'user' | 'bot' | 'error' | 'system'
  text: string
  /** 回合来源标识（0.25.52「消息来源标识」；仅 bot 回合有，来自引擎 sourceLabel）。 */
  sourceLabel?: string
  /** ask_user 选择卡片（官方 ask 条目）。 */
  kind?: 'ask'
  question?: string
  options?: string[]
  /** 本条消息交付的文件（官方 ChatItem.files；PDF 预览卡片的来源）。 */
  files?: Array<{ itemId: string; name: string; mimeType: string }>
}

type EnginePhase = 'checking' | 'unavailable' | 'disabled' | 'ready' | 'failed'

/** 运行时探测 promaBotApi（preload 可能未注入，类型上它是必选成员，这里做存在性收窄）。 */
function getEngineApi(): typeof window.promaBotApi | null {
  try {
    const api = (window as unknown as { promaBotApi?: typeof window.promaBotApi }).promaBotApi
    if (!api || typeof api.listBots !== 'function' || typeof api.submitBotTurn !== 'function') return null
    return api
  } catch {
    return null
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

let rowSeq = 0

function nextRowId(): string {
  rowSeq += 1
  return `row-${Date.now()}-${rowSeq}`
}

const ROLE_LABEL: Record<BotRow['role'], string> = {
  user: '我',
  bot: 'Bot',
  error: '错误',
  system: '系统',
}

/** Bot 侧气泡按来源分流：Main Bot 自己的话 / 负责人的任务汇报 / 其他来源（委托等）不混成同一种。 */
const BUBBLE_ROLE_CLASS: Record<BubbleRole, string> = {
  main: 'mr-8 rounded-lg bg-muted/60 px-3 py-2 text-xs',
  organizer: 'mr-8 rounded-lg border-l-2 border-primary/70 bg-primary/10 px-3 py-2 text-xs',
  other: 'mr-8 rounded-lg border-l-2 border-border bg-muted/40 px-3 py-2 text-xs',
}

/** 一行消息渲染成什么标签与气泡（归因沿用引擎给的 sourceLabel，不另造标记）。 */
function rowPresentation(row: BotRow): { label: string; className: string } {
  if (row.role !== 'bot') return { label: ROLE_LABEL[row.role], className: '' }
  return { label: ROLE_LABEL.bot, className: BUBBLE_ROLE_CLASS[bubbleRoleForSourceLabel(row.sourceLabel)] }
}

/** 条目是否可按 HTML 离线包/单文件预览（对齐 openBotHtmlPreview 的解析口径）。 */
function isPreviewableHtml(item: unknown): boolean {
  const rec = item as { name?: unknown; mimeType?: unknown } | null | undefined
  const name = typeof rec?.name === 'string' ? rec.name.toLowerCase() : ''
  const mime = typeof rec?.mimeType === 'string' ? rec.mimeType.toLowerCase() : ''
  return /\.html\.zip$/.test(name) || name.endsWith('.html') || name.endsWith('.htm')
    || mime === 'application/vnd.proma.html+zip' || mime === 'text/html'
}

export function BotWindowApp(): React.ReactElement {
  const [phase, setPhase] = React.useState<EnginePhase>('checking')
  const [failure, setFailure] = React.useState('')
  const [bots, setBots] = React.useState<Array<{ id: string; name: string; avatar: string }>>([])
  const [botId, setBotId] = React.useState<string | null>(null)
  const [rows, setRows] = React.useState<BotRow[]>([])
  const [draft, setDraft] = React.useState('')
  const [sending, setSending] = React.useState(false)
  const [runningIds, setRunningIds] = React.useState<string[]>([])
  const [reloadTick, setReloadTick] = React.useState(0)
  const [boardOpen, setBoardOpen] = React.useState(false)
  const [draftIds, setDraftIds] = React.useState<string[]>([])
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const botIdRef = React.useRef<string | null>(null)
  botIdRef.current = botId

  // HTML 离线包 guest（官方 browser-guest-host）：主进程请求挂载 → 建 <webview> 覆盖层。
  const guestHostRef = React.useRef<HTMLDivElement | null>(null)
  const guestTabsRef = React.useRef<Map<string, HTMLElement>>(new Map())
  const activeLeaseRef = React.useRef<string | null>(null)
  const [guestOpen, setGuestOpen] = React.useState(false)

  const pushRow = React.useCallback((role: BotRow['role'], text: string, sourceLabel?: string): void => {
    if (!text) return
    const label = typeof sourceLabel === 'string' && sourceLabel.trim() ? sourceLabel.trim() : undefined
    setRows((prev) => [...prev.slice(-199), { id: nextRowId(), role, text, sourceLabel: label }])
  }, [])

  // 引导：promaBotApi 存在性 + botEnabled 开关检查
  React.useEffect(() => {
    let cancelled = false
    setFailure('')
    if (!getEngineApi()) {
      setPhase('unavailable')
      return
    }
    const electron = (window as unknown as {
      electronAPI?: { getSettings?: () => Promise<{ botEnabled?: boolean }> }
    }).electronAPI
    if (!electron || typeof electron.getSettings !== 'function') {
      setPhase('unavailable')
      setFailure('preload 未注入 electronAPI，无法确认 Bot 开关状态。')
      return
    }
    electron.getSettings().then((settings) => {
      if (cancelled) return
      if (settings?.botEnabled !== true) {
        setPhase('disabled')
        return
      }
      setPhase('ready')
    }).catch((error: unknown) => {
      if (cancelled) return
      setPhase('failed')
      setFailure(`读取设置失败：${String(error)}`)
    })
    return () => { cancelled = true }
  }, [reloadTick])

  // 加载 Bot 列表（URL ?botId= 优先选中）
  React.useEffect(() => {
    if (phase !== 'ready') return
    const api = getEngineApi()
    if (!api) return
    let cancelled = false
    api.listBots().then((raw: unknown) => {
      if (cancelled) return
      const list = Array.isArray(raw) ? (raw as EngineBotEntry[]) : []
      const mapped = list.flatMap((entry) => {
        const bot = (entry?.bot ?? entry) as { id?: unknown; name?: unknown; avatar?: unknown } | undefined
        const id = asString(bot?.id)
        if (!id) return []
        const name = asString(bot?.name) || 'Bot'
        const avatar = asString(bot?.avatar) || '🤖'
        return [{ id, name, avatar }]
      })
      setBots(mapped)
      const wanted = new URLSearchParams(window.location.search).get('botId')
      setBotId((prev) => (prev && mapped.some((bot) => bot.id === prev)
        ? prev
        : mapped.find((bot) => bot.id === wanted)?.id ?? mapped[0]?.id ?? null))
    }).catch((error: unknown) => {
      if (cancelled) return
      setPhase('failed')
      setFailure(`加载 Bot 列表失败：${String(error)}`)
    })
    return () => { cancelled = true }
  }, [phase, reloadTick])

  // 切换 Bot 时载入引擎历史（官方 readBotHistory 同路径；重开窗口不丢对话）。
  React.useEffect(() => {
    if (phase !== 'ready' || !botId) return
    const api = getEngineApi()
    if (!api?.readBotHistory) return
    let cancelled = false
    api.readBotHistory(botId, { includeUser: true, limit: 100 })
      .then((response: { items?: Array<Record<string, unknown>> }) => {
        if (cancelled || !response?.items) return
        const loaded: BotRow[] = []
        for (const [index, item] of response.items.entries()) {
          if (item?.kind === 'ask') {
            loaded.push({
              id: `ask-${index}`,
              role: 'system',
              text: '',
              kind: 'ask',
              question: asString(item.question),
              options: Array.isArray(item.options) ? (item.options as string[]) : undefined,
            })
            continue
          }
          const role = item?.role === 'user' ? 'user' : 'bot'
          loaded.push({
            id: `${role}-${index}`,
            role,
            text: asString(item?.text),
            files: Array.isArray(item?.files)
              ? (item.files as Array<{ itemId?: string; name?: string; mimeType?: string }>)
                  .filter((file) => file && typeof file.itemId === 'string')
                  .map((file) => ({
                    itemId: String(file.itemId),
                    name: String(file.name ?? ''),
                    mimeType: String(file.mimeType ?? ''),
                  }))
              : undefined,
          })
        }
        setRows(loaded)
      })
      .catch(() => {
        if (!cancelled) setRows([])
      })
    return () => { cancelled = true }
  }, [phase, botId])

  // 订阅引擎推送；解绑函数在清理里逐一调用
  React.useEffect(() => {
    if (phase !== 'ready') return
    const api = getEngineApi()
    if (!api) return
    const unsubscribers: Array<() => void> = []
    try {
      unsubscribers.push(api.onBotChatEvent((payload: unknown) => {
        const event = payload as { botId?: unknown; preview?: unknown; replyError?: unknown; sourceLabel?: unknown } | null
        const current = botIdRef.current
        if (current && typeof event?.botId === 'string' && event.botId !== current) return
        const replyError = asString(event?.replyError)
        const preview = asString(event?.preview)
        const sourceLabel = asString(event?.sourceLabel) || undefined
        if (replyError) pushRow('error', replyError)
        else if (preview) pushRow('bot', preview, sourceLabel)
      }))
      unsubscribers.push(api.onBotRunningChanged((payload: unknown) => {
        const running = (payload as { running?: unknown } | null)?.running
        setRunningIds(Array.isArray(running) ? running.filter((id): id is string => typeof id === 'string') : [])
      }))
    } catch (error) {
      console.error('[Bot 窗口] 订阅引擎推送失败:', error)
      pushRow('system', '引擎推送订阅失败，回合结果可能不会实时更新。')
    }
    return () => {
      for (const off of unsubscribers) {
        try {
          off()
        } catch {
          /* 忽略解绑异常 */
        }
      }
    }
  }, [phase, pushRow])

  // 消息更新后滚到底部
  React.useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [rows])

  // 订阅浏览器 guest 挂载/释放（官方 browser:guest-mount / browser:guest-release）：
  // 主进程 createBrowserGuest 发挂载请求后，这里建隔离 <webview>（src=about:blank#lease、
  // partition 由主进程指定，webpreferences 全由主进程接管），释放时移除。
  React.useEffect(() => {
    if (phase !== 'ready') return
    const api = getEngineApi()
    if (!api || typeof api.onBrowserGuestMount !== 'function') return
    const offs: Array<() => void> = []
    try {
      offs.push(api.onBrowserGuestMount((payload) => {
        const host = guestHostRef.current
        const tabId = payload?.tabId
        const lease = payload?.lease
        const partition = payload?.partition
        if (!host || typeof tabId !== 'string' || typeof lease !== 'string' || typeof partition !== 'string') return
        if (guestTabsRef.current.has(tabId)) return
        const view = document.createElement('webview')
        view.setAttribute('src', `about:blank#${lease}`)
        view.setAttribute('partition', partition)
        view.setAttribute('resize', 'off')
        view.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff'
        host.appendChild(view)
        guestTabsRef.current.set(tabId, view)
        setGuestOpen(true)
      }))
      offs.push(api.onBrowserGuestRelease((payload) => {
        const tabId = payload?.tabId
        if (typeof tabId !== 'string') return
        const view = guestTabsRef.current.get(tabId)
        if (view) {
          view.remove()
          guestTabsRef.current.delete(tabId)
        }
        if (guestTabsRef.current.size === 0) {
          activeLeaseRef.current = null
          setGuestOpen(false)
        }
      }))
    } catch (error) {
      console.error('[Bot 窗口] 订阅浏览器挂载失败:', error)
      pushRow('system', '网页预览订阅失败，离线包可能无法显示。')
    }
    return () => {
      for (const off of offs) {
        try {
          off()
        } catch {
          /* 忽略解绑异常 */
        }
      }
    }
  }, [phase, pushRow])

  // 打开当前 Bot 首个可预览网页条目的隔离 guest（官方 open-html-preview；带随机 lease）。
  const handlePreview = React.useCallback(async (): Promise<void> => {
    const api = getEngineApi()
    if (!api || !botId) {
      pushRow('system', '没有可预览的 Bot。')
      return
    }
    try {
      const raw = await api.libraryList(botId)
      const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
      const target = list.find(isPreviewableHtml) ?? list[0]
      const itemId = typeof target?.id === 'string' ? target.id : ''
      if (!itemId) {
        pushRow('system', '该 Bot 没有可预览的资料条目。')
        return
      }
      const lease = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`
      activeLeaseRef.current = lease
      await api.openBotHtmlPreview(botId, itemId, lease)
    } catch (error) {
      activeLeaseRef.current = null
      pushRow('error', `打开网页预览失败：${String(error)}`)
    }
  }, [botId, pushRow])

  // 关闭当前活跃预览：交给主进程 close-html-preview（guest 销毁 → release → 移除 webview）。
  const closeGuest = React.useCallback((): void => {
    const api = getEngineApi()
    const lease = activeLeaseRef.current
    if (api && lease) {
      void api.closeBotHtmlPreview(lease).catch(() => {
        /* 关闭失败：主进程仍会经 release 事件收敛 */
      })
    }
  }, [])

  const handleSend = React.useCallback(async (override?: string): Promise<void> => {
    const text = (override ?? draft).trim()
    if ((!text && draftIds.length === 0) || !botId || sending) return
    const api = getEngineApi()
    if (!api) {
      pushRow('error', 'Proma Bot 引擎不可用，无法发送。')
      return
    }
    setDraft('')
    pushRow('user', text)
    setSending(true)
    try {
      const result = (await api.submitBotTurn(botId, text, draftIds)) as
        { items?: unknown; preview?: unknown; replyError?: unknown; sourceLabel?: unknown } | null
      const items = Array.isArray(result?.items) ? (result.items as Array<{ kind?: unknown; role?: unknown; text?: unknown }>) : null
      const turnSource = asString(result?.sourceLabel) || undefined
      if (items) {
        for (const item of items) {
          if (item?.kind === 'message' && typeof item.text === 'string') {
            pushRow(item.role === 'user' ? 'user' : 'bot', item.text, item.role === 'user' ? undefined : turnSource)
          }
        }
      } else if (asString(result?.preview)) {
        pushRow('bot', asString(result?.preview), turnSource)
      }
      const replyError = asString(result?.replyError)
      if (replyError) pushRow('error', replyError)
    } catch (error) {
      pushRow('error', `发送失败：${String(error)}`)
    } finally {
      setSending(false)
      setDraftIds([])
    }
  }, [botId, draft, draftIds, pushRow, sending])

  const handlePaste = React.useCallback(async (event: React.ClipboardEvent<HTMLTextAreaElement>): Promise<void> => {
    const images = await readImageFiles(event.clipboardData?.files)
    if (!images.length || !botId) return
    event.preventDefault()
    const staged = await stageImageDrafts(botId, images)
    if (staged.length) setDraftIds((current) => [...current, ...staged])
  }, [botId])

  const busy = sending || (botId !== null && runningIds.includes(botId))

  if (phase === 'checking') {
    return <Placeholder title="正在检查 Bot 引擎…" />
  }
  if (phase === 'unavailable') {
    return (
      <Placeholder
        title="Proma Bot 引擎不可用"
        description={failure || 'promaBotApi 未注入（preload 缺失或版本不匹配），Bot 窗口已安全停摆。'}
        actionLabel="重试"
        onAction={() => setReloadTick((tick) => tick + 1)}
      />
    )
  }
  if (phase === 'disabled') {
    return (
      <Placeholder
        title="Bot 未启用"
        description="当前设置 botEnabled 为关闭状态。请在 Proma 主窗口「设置 → 机器人 → Proma Bot 引擎」中启用后重新打开本窗口。"
        actionLabel="重新检查"
        onAction={() => setReloadTick((tick) => tick + 1)}
      />
    )
  }
  if (phase === 'failed') {
    return (
      <Placeholder
        title="Bot 引擎暂时不可用"
        description={failure || '未知错误'}
        actionLabel="重试"
        onAction={() => setReloadTick((tick) => tick + 1)}
      />
    )
  }

  return (
    <div className="relative flex h-screen flex-col bg-background text-foreground">
      <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <span className="text-sm font-medium">Proma Bot</span>
        {bots.length > 1 && (
          <select
            value={botId ?? ''}
            onChange={(event) => setBotId(event.target.value || null)}
            className="h-7 max-w-[160px] rounded-md border border-border bg-background px-1.5 text-xs"
            aria-label="选择 Bot"
          >
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>{bot.avatar} {bot.name}</option>
            ))}
          </select>
        )}
        {busy && <span className="text-xs text-muted-foreground animate-pulse">运行中…</span>}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-7 px-2 text-xs"
          onClick={() => setBoardOpen((open) => !open)}
          disabled={!botId}
        >
          任务板
        </Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => { void handlePreview() }} disabled={!botId}>
          网页预览
        </Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setReloadTick((tick) => tick + 1)}>
          刷新
        </Button>
      </header>

      {bots.length === 0 ? (
        <Placeholder
          title="还没有 Bot"
          description="请先在 Proma 主窗口的左侧 Bot 区创建一个 Bot，然后回来点击「刷新」。"
        />
      ) : (
        <>
          <div ref={listRef} className="flex-1 overflow-y-auto px-3 py-2">
            {rows.length === 0 ? (
              <p className="mt-8 text-center text-xs text-muted-foreground">
                发送一条消息开始对话。
              </p>
            ) : (
              <ul className="space-y-2">
                {rows.map((row) => {
                  if (row.kind === 'ask') {
                    return (
                      <li
                        key={row.id}
                        className="ml-8 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs"
                      >
                        <p className="mb-2 whitespace-pre-wrap break-words font-medium">{row.question}</p>
                        {row.options && row.options.length > 0 ? (
                          <div className="flex flex-wrap gap-2">
                            {row.options.map((option) => (
                              <Button
                                key={option}
                                size="sm"
                                variant="outline"
                                className="h-7 px-2 text-xs"
                                onClick={() => { void handleSend(option) }}
                              >
                                {option}
                              </Button>
                            ))}
                          </div>
                        ) : (
                          <p className="text-muted-foreground">（开放式问题，直接回复你的答案即可）</p>
                        )}
                      </li>
                    )
                  }
                  const presentation = rowPresentation(row)
                  return (
                    <li
                      key={row.id}
                      className={
                        row.role === 'error'
                          ? 'rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400'
                          : row.role === 'system'
                            ? 'rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground'
                            : row.role === 'user'
                              ? 'ml-8 rounded-lg bg-primary/10 px-3 py-2 text-xs'
                              : presentation.className
                      }
                    >
                      <span className="mr-1.5 font-medium opacity-60">{presentation.label}</span>
                      {row.sourceLabel && (
                        <span className="mr-1.5 rounded bg-secondary px-1 py-0.5 align-middle text-[10px] text-secondary-foreground">{row.sourceLabel}</span>
                      )}
                      <span className="whitespace-pre-wrap break-words">{row.text}</span>
                      {row.files && row.files.length > 0 && (
                        <div className="mt-2 space-y-1">
                          {row.files.map((file) => {
                            const isPdf = /^application\/pdf$/i.test(file.mimeType) || /\.pdf$/i.test(file.name)
                            return (
                              <div key={file.itemId} className="flex items-center gap-2 rounded-lg border border-border/70 bg-card px-2 py-1.5">
                                {isPdf && botId ? (
                                  <div className="min-w-0 flex-1">
                                    <BotPdfDocument botId={botId} itemId={file.itemId} fileName={file.name} />
                                  </div>
                                ) : (
                                  <>
                                    <span className="min-w-0 flex-1 truncate text-xs" title={file.name}>{file.name}</span>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-6 px-2 text-xs"
                                      onClick={() => { void window.promaBotApi?.libraryOpenItem?.(botId ?? '', file.itemId) }}
                                    >
                                      打开
                                    </Button>
                                  </>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <footer className="border-t border-border/60 p-2">
            <div className="flex items-end gap-2">
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    void handleSend()
                  }
                }}
                onPaste={(event) => { void handlePaste(event) }}
                rows={2}
                placeholder={botId ? '给 Bot 发消息，Enter 发送；直接粘贴图片' : '没有可对话的 Bot'}
                disabled={!botId || sending}
                className="min-h-[40px] flex-1 resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus:border-primary/60 disabled:opacity-60"
              />
              <Button size="sm" onClick={() => { void handleSend() }} disabled={!botId || sending || (!draft.trim() && draftIds.length === 0)}>
                {sending ? '发送中' : '发送'}
              </Button>
            </div>
            {draftIds.length > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">已附 {draftIds.length} 张图片，随本次消息发送。</p>
            )}
          </footer>
        </>
      )}

      {/* 任务板：负责人/执行者的任务状态、步骤、看板条目（数据走 proma-bot:task-board）。 */}
      {boardOpen && <BotTaskBoard botId={botId} onClose={() => setBoardOpen(false)} />}

      {/* HTML 离线包 guest 覆盖层：主进程 browser:guest-mount 时挂 <webview>，release 时移除。 */}
      <div
        ref={guestHostRef}
        className={guestOpen ? 'absolute inset-0 z-50 bg-white' : 'pointer-events-none absolute inset-0 z-50 hidden'}
      >
        {guestOpen && (
          <button
            type="button"
            className="absolute right-2 top-2 z-10 h-7 rounded-md border border-border bg-background/90 px-2 text-xs shadow"
            onClick={closeGuest}
          >
            关闭预览
          </button>
        )}
      </div>
    </div>
  )
}

function Placeholder({
  title,
  description,
  actionLabel,
  onAction,
}: {
  title: string
  description?: string
  actionLabel?: string
  onAction?: () => void
}): React.ReactElement {
  return (
    <div className="flex h-screen flex-col items-center justify-center gap-3 bg-background px-8 text-center text-foreground">
      <span className="text-3xl">🤖</span>
      <p className="text-sm font-medium">{title}</p>
      {description && <p className="max-w-[320px] text-xs leading-relaxed text-muted-foreground">{description}</p>}
      {actionLabel && onAction && (
        <Button size="sm" variant="outline" onClick={onAction}>{actionLabel}</Button>
      )}
    </div>
  )
}
