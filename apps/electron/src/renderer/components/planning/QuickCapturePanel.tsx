/**
 * 清单全局快速捕获面板（v0.22.0）
 *
 * Cmd/Ctrl+Shift+T 在任意视图唤起的顶层浮层：选目标清单 + 写条目 + 可选提醒时间，
 * 回车直接写入该清单（复用 planning:create-todo 持久化链路）。
 * 提交后保持面板打开，支持连续捕获；Esc 关闭。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Check, Inbox, ListTodo, Loader2, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TodoDatePicker } from '@/components/ui/todo-date-picker'
import { ShortcutKeycaps } from '@/components/shortcuts/ShortcutKeycaps'
import {
  quickCaptureOpenAtom,
  quickCaptureRecentGroupIdsAtom,
  todoListViewAtom,
  todoPlanningGroupsAtom,
  todosAtom,
} from '@/atoms/planning-atoms'
import { upsertTodo } from '@/lib/todo-state'
import {
  QUICK_CAPTURE_NO_GROUP,
  QUICK_CAPTURE_TITLE_MAX,
  buildQuickCaptureTodoInput,
  describeQuickCaptureBatch,
  mergeRecentCaptureGroupIds,
  resolveQuickCaptureGroupId,
  restoreRecentCaptureGroupIds,
} from '@/lib/quick-capture'

/** 面板内展示的最近捕获条目上限。 */
const RECENT_CAPTURED_TITLES = 3

export function QuickCapturePanel(): React.ReactElement {
  const open = useAtomValue(quickCaptureOpenAtom)
  const setOpen = useSetAtom(quickCaptureOpenAtom)
  const groups = useAtomValue(todoPlanningGroupsAtom)
  const currentView = useAtomValue(todoListViewAtom)
  const recentGroupIds = useAtomValue(quickCaptureRecentGroupIdsAtom)
  const setRecentGroupIds = useSetAtom(quickCaptureRecentGroupIdsAtom)
  const setTodos = useSetAtom(todosAtom)

  const [text, setText] = React.useState('')
  const [groupId, setGroupId] = React.useState<string>(QUICK_CAPTURE_NO_GROUP)
  const [dueAt, setDueAt] = React.useState<number | undefined>(undefined)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [capturedCount, setCapturedCount] = React.useState(0)
  const [capturedTitles, setCapturedTitles] = React.useState<string[]>([])
  const submittingRef = React.useRef(false)
  const wasOpenRef = React.useRef(false)

  // 仅在面板由关闭转为打开时解析默认目标清单并重置本轮捕获统计；
  // 面板保持打开时不覆盖用户手选的清单。
  React.useEffect(() => {
    if (open && !wasOpenRef.current) {
      setError(null)
      setCapturedCount(0)
      setCapturedTitles([])
      // 分组可能在其他窗口被删除：先清理最近使用集合里的失效项，再解析默认清单。
      setRecentGroupIds((recent) => restoreRecentCaptureGroupIds(recent, groups))
      setGroupId(resolveQuickCaptureGroupId({ currentView, groups, recentGroupIds }))
    }
    wasOpenRef.current = open
  }, [open, currentView, groups, recentGroupIds, setRecentGroupIds])

  // 分组可能在其他窗口被删除：目标失效时回落到「不分组」，不会写坏数据。
  const targetGroupId = groupId !== QUICK_CAPTURE_NO_GROUP && groups.some((group) => group.id === groupId)
    ? groupId
    : QUICK_CAPTURE_NO_GROUP
  const targetGroup = groups.find((group) => group.id === targetGroupId)
  const trimmedText = text.trim()

  const submit = React.useCallback(async (): Promise<void> => {
    if (submittingRef.current) return
    const input = buildQuickCaptureTodoInput({ text, groupId: targetGroupId, dueAt })
    if (!input) {
      setError(trimmedText ? `条目内容不能超过 ${QUICK_CAPTURE_TITLE_MAX} 字` : '先写下要记的内容')
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const todo = await window.electronAPI.createTodo(input)
      setTodos((items) => upsertTodo(items, todo))
      setRecentGroupIds((recent) => mergeRecentCaptureGroupIds(recent, targetGroupId))
      setCapturedCount((count) => count + 1)
      setCapturedTitles((titles) => [todo.title, ...titles].slice(0, RECENT_CAPTURED_TITLES))
      // 连续捕获：保留目标清单，只清空文本与提醒时间，面板保持打开。
      setText('')
      setDueAt(undefined)
    } catch (captureError) {
      console.error('[快速捕获] 写入清单失败:', captureError)
      const message = captureError instanceof Error ? captureError.message : '未知错误'
      setError(`捕获失败：${message}`)
      toast.error('快速捕获失败', { description: message })
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [dueAt, setRecentGroupIds, setTodos, targetGroupId, text, trimmedText])

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void submit()
  }

  const handleTextKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    void submit()
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) setOpen(false) }}>
      <DialogContent
        hideClose
        className="w-[calc(100vw-2rem)] max-w-2xl gap-0 overflow-hidden p-0"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">快速捕获到清单</DialogTitle>

        <div className="flex items-center justify-between gap-3 border-b border-border/60 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Zap size={14} className="shrink-0 text-primary" />
            <span className="shrink-0 text-sm font-semibold">快速捕获</span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              写入{targetGroup ? `清单「${targetGroup.name}」` : '未分组清单'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
            <ShortcutKeycaps shortcutId="open-quick-capture" keycapClassName="h-5 min-w-5 rounded-[3px] px-1 text-[10px]" />
            <span>Esc 关闭</span>
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <label className="sr-only" htmlFor="quick-capture-text">条目内容</label>
          <Textarea
            id="quick-capture-text"
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleTextKeyDown}
            placeholder="记点什么… Enter 捕获，Shift+Enter 换行"
            className="min-h-24 resize-y rounded-none border-0 bg-transparent px-4 py-3 text-base shadow-none focus-visible:ring-0"
          />

          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 bg-muted/20 px-2 py-1.5">
            <Select value={targetGroupId} onValueChange={setGroupId} disabled={submitting}>
              <SelectTrigger aria-label="选择目标清单" className="h-9 w-auto max-w-56 gap-1.5 border-0 bg-transparent px-2 text-sm shadow-none hover:bg-muted/70">
                {targetGroup ? <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: targetGroup.color ?? 'currentColor' }} /> : <Inbox size={18} />}
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[120]">
                <SelectItem value={QUICK_CAPTURE_NO_GROUP}>不分组</SelectItem>
                {groups.map((group) => (
                  <SelectItem key={group.id} value={group.id}>
                    <span className="flex items-center gap-2">
                      <span className="size-2 rounded-full" style={{ backgroundColor: group.color ?? 'currentColor' }} />
                      {group.name}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <TodoDatePicker
              value={dueAt}
              onChange={setDueAt}
              label="选择提醒时间"
              disabled={submitting}
              className="h-9 max-w-52"
            />

            {groups.length === 0 && (
              <span className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground">
                还没有清单分组，条目会先保存到未分组。
              </span>
            )}

            <Button
              type="submit"
              size="sm"
              disabled={!trimmedText || submitting}
              className="ml-auto h-9 shrink-0 gap-1.5 px-4"
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <ListTodo size={14} />}
              {submitting ? '捕获中…' : '捕获'}
            </Button>
          </div>
        </form>

        {error && (
          <p role="alert" className="border-t border-border/60 bg-destructive/8 px-4 py-2 text-xs text-destructive">
            {error}
          </p>
        )}

        {capturedCount > 0 && (
          <div className="border-t border-border/60 px-4 py-2">
            <p className="text-xs font-medium text-muted-foreground" aria-live="polite">
              {describeQuickCaptureBatch(capturedCount)}
            </p>
            <ul className="mt-1 space-y-0.5">
              {capturedTitles.map((title, index) => (
                <li key={`${title}-${index}`} className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <Check size={12} className="shrink-0 text-primary" />
                  <span className="truncate">{title}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
