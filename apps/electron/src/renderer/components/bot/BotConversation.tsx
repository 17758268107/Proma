/**
 * Bot 对话面板（三层引擎驱动）。
 *
 * 主窗 Bot 标签与独立 Bot 窗口共用同一块：历史走引擎 readBotHistory，
 * 回合提交走 submitBotTurn，事件流走 onBotChatEvent；迁移前的旧 Agent 会话
 * 历史以只读区回显，不丢数据。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue } from 'jotai'
import { Button } from '@/components/ui/button'
import { botsAtom, botProfileDialogBotIdAtom, botRoutinesDialogBotIdAtom } from '@/atoms/bot-atoms'
import { BotProfileDialog } from './BotProfileDialog'
import { BotRoutinesDialog } from './BotRoutinesDialog'
import { BotTaskBoard } from './BotTaskBoard'
import { BotPdfDocument } from './BotPdfDocument'
import { readImageFiles, stageImageDrafts } from './bot-image-drafts'

/** 引擎 chat 事件载荷（preload 里是 unknown，这里收窄）。 */
interface BotChatEventPayload {
  botId: string
  kind: string
  turnId?: string
  items?: Array<{ role: 'user' | 'assistant'; text: string; kind?: 'ask'; question?: string; options?: string[]; files?: Array<{ itemId: string; name: string; mimeType: string }> }>
}

export interface BotConversationProps {
  /** 引擎 Bot ID（标签页 sessionId 字段承载）。 */
  botId: string
}

export function BotConversation({ botId }: BotConversationProps): React.ReactElement {
  const bots = useAtomValue(botsAtom)
  const [items, setItems] = useState<NonNullable<BotChatEventPayload['items']>>([])
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [boardOpen, setBoardOpen] = useState(false)
  const [draftIds, setDraftIds] = useState<string[]>([])
  const [, setProfileBotId] = useAtom(botProfileDialogBotIdAtom)
  const [, setRoutinesBotId] = useAtom(botRoutinesDialogBotIdAtom)
  const draftRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const bot = useMemo(() => bots.find((entry) => entry.id === botId), [bots, botId])

  useEffect(() => {
    let cancelled = false
    const api = window.promaBotApi
    if (!api) {
      setLoading(false)
      return
    }
    api.readBotHistory(botId, { includeUser: true, limit: 100 })
      .then((response: { items?: BotChatEventPayload['items'] }) => {
        if (!cancelled) setItems(response.items ?? [])
      })
      .catch(() => {
        if (!cancelled) setItems([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    const unsubscribe = api.onBotChatEvent((payload: unknown) => {
      const event = payload as BotChatEventPayload
      if (event.botId !== botId) return
      if (event.items) setItems(event.items)
      if (event.kind === 'turn_started') setRunning(true)
      if (event.kind === 'turn_completed' || event.kind === 'turn_failed') setRunning(false)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [botId])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [items, loading])

  const submitText = async (text: string, images: string[]): Promise<void> => {
    const value = text.trim()
    if ((!value && images.length === 0) || sending) return
    setSubmitError(null)
    setSending(true)
    try {
      await window.promaBotApi?.submitBotTurn(botId, value, images)
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error))
    } finally {
      setSending(false)
      if (value && draftRef.current) draftRef.current.value = ''
      if (value) setDraftIds([])
    }
  }

  const handleSubmit = async (): Promise<void> => {
    const value = draftRef.current?.value.trim() ?? ''
    await submitText(value, draftIds)
    if (!value) setDraftIds([])
  }

  const submitAnswer = (option: string): void => {
    void submitText(option, [])
  }

  const handlePaste = async (event: React.ClipboardEvent<HTMLTextAreaElement>): Promise<void> => {
    const images = await readImageFiles(event.clipboardData?.files)
    if (!images.length) return
    event.preventDefault()
    const staged = await stageImageDrafts(botId, images)
    if (staged.length) setDraftIds((current) => [...current, ...staged])
  }

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <span className="text-sm font-medium">
          {bot?.avatar || '🤖'} {bot?.name || 'Bot'}
        </span>
        {running && <span className="text-xs text-muted-foreground animate-pulse">运行中…</span>}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-7 px-2 text-xs"
          onClick={() => setBoardOpen((open) => !open)}
        >
          任务板
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={() => setRoutinesBotId(botId)}
        >
          例行任务
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={() => setProfileBotId(botId)}
        >
          档案
        </Button>
      </header>

      <div ref={bottomRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {loading ? (
          <p className="py-8 text-center text-xs text-muted-foreground">载入中…</p>
        ) : (
          items.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              给 Bot 发一条消息开始对话；完整目标交给负责人独立完成，验收后交给你。
            </p>
          ) : (
            items.map((item, index) => {
              if (item.kind === 'ask') {
                return (
                  <AskBlock
                    key={`ask-${index}`}
                    question={item.question ?? ''}
                    options={item.options}
                    onAnswer={(option) => { void submitAnswer(option) }}
                  />
                )
              }
              return (
                <div key={`${item.role}-${index}`}>
                  <div
                    className={
                      item.role === 'user'
                        ? 'ml-6 mt-1 rounded-lg bg-primary/10 px-2 py-1 text-xs'
                        : 'mr-6 mt-1 rounded-lg bg-muted px-2 py-1 text-xs'
                    }
                  >
                    <span className="whitespace-pre-wrap break-words">{item.text}</span>
                  </div>
                  {item.files && item.files.length > 0 && (
                    <div className="mr-6 mt-1 space-y-1">
                      {item.files.map((file) => (
                        <FileCard key={file.itemId} botId={botId} file={file} />
                      ))}
                    </div>
                  )}
                </div>
              )
            })
          )
        )}
      </div>

      <footer className="border-t border-border/60 p-2">
        <div className="flex items-end gap-2">
          <textarea
            ref={draftRef}
            rows={2}
            placeholder="给 Bot 发消息，Enter 发送；直接粘贴图片"
            disabled={sending}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void handleSubmit()
              }
            }}
            onPaste={(event) => { void handlePaste(event) }}
            className="min-h-[40px] flex-1 resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs outline-none focus:border-primary/60 disabled:opacity-60"
          />
          <Button
            size="sm"
            onClick={() => { void handleSubmit() }}
            disabled={sending || (!draftRef.current?.value.trim() && draftIds.length === 0)}
          >
            {sending ? '发送中' : '发送'}
          </Button>
        </div>
        {draftIds.length > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">已附 {draftIds.length} 张图片，随本次消息发送。</p>
        )}
        {submitError && <p className="mt-1 text-xs text-red-500">{submitError}</p>}
      </footer>

      {boardOpen && <BotTaskBoard botId={botId} onClose={() => setBoardOpen(false)} />}

      <BotProfileDialog />
      <BotRoutinesDialog />
    </div>
  )
}

/** 交付文件卡片：PDF 走连续滚动预览；其余给名称与打开入口（官方文件卡同口径）。 */
function FileCard({
  botId,
  file,
}: {
  botId: string
  file: { itemId: string; name: string; mimeType: string }
}): React.ReactElement {
  const isPdf = /^application\/pdf$/i.test(file.mimeType) || /\.pdf$/i.test(file.name)
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-card px-2 py-1.5">
      {isPdf ? (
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
            onClick={() => { void window.promaBotApi?.libraryOpenItem?.(botId, file.itemId) }}
          >
            打开
          </Button>
        </>
      )}
    </div>
  )
}

/** ask_user 选择卡片：点选项即把答案作为用户回合发回（官方 ask 卡片同口径）。 */function AskBlock({
  question,
  options,
  onAnswer,
}: {
  question: string
  options?: string[]
  onAnswer: (option: string) => void
}): React.ReactElement {
  return (
    <div className="ml-6 mt-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
      <p className="mb-2 whitespace-pre-wrap break-words font-medium">{question}</p>
      {options && options.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {options.map((option) => (
            <Button
              key={option}
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={() => onAnswer(option)}
            >
              {option}
            </Button>
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground">（开放式问题，直接回复你的答案即可）</p>
      )}
    </div>
  )
}
