/**
 * BackgroundTaskFloat — Agent 后台命令的任务面板。
 *
 * 终端预览浮窗只在本轮 Agent 运行中跟随单个终端，Agent 一结束就消失；用户想「随时查看
 * 或停止后台命令」需要的是任务视角。这里读主进程后台任务登记表（background-task-service）：
 * 列出运行中/已结束的任务、按需取输出尾部、「中断」发送 Ctrl+C（不 kill 进程树，无需二次
 * 确认）、「终止终端」沿用既有 killTerminal 并做二次确认。
 *
 * 没有任何任务时本组件不渲染任何东西，因此默认形态与引入前完全一致。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { BackgroundTaskOutput, BackgroundTaskSummary } from '@proma/shared'
import { ChevronDown, ChevronRight, Square, Terminal as TerminalIcon } from 'lucide-react'
import {
  agentTerminalPreviewAtom,
  backgroundTasksAtom,
  currentAgentSessionIdAtom,
} from '@/atoms/agent-atoms'
import { Button } from '@/components/ui/button'
import { TERMINAL_PREVIEW_FLOAT_MARGIN, TERMINAL_PREVIEW_FLOAT_SIZE } from '@/lib/terminal-preview-model'

/** 展开任务后拉取输出尾部的轮询间隔；任务结束时自动停止。 */
const OUTPUT_POLL_MS = 1000
/** 「终止终端」二次确认的有效期，超时自动退回未确认状态。 */
const KILL_CONFIRM_MS = 4000
/** 距底部小于该像素视为「贴着底部」，新输出可以继续自动跟随。 */
const AT_BOTTOM_PX = 24
/** 面板尺寸：与终端预览浮窗同宽，便于右下角对齐堆叠。 */
const PANEL_WIDTH = TERMINAL_PREVIEW_FLOAT_SIZE.width

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

function formatAgo(at: number, now: number): string {
  const diff = Math.max(0, now - at)
  if (diff < 2000) return '刚刚'
  return `${formatDuration(diff)}前`
}

function statusLabel(task: BackgroundTaskSummary): string {
  if (task.status === 'running') return '运行中'
  if (task.status === 'killed') return '已终止'
  return '已结束'
}

export function BackgroundTaskFloat(): React.ReactElement | null {
  const allTasks = useAtomValue(backgroundTasksAtom)
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)
  const preview = useAtomValue(agentTerminalPreviewAtom)
  const [collapsed, setCollapsed] = React.useState(false)
  const [openTaskId, setOpenTaskId] = React.useState<string | null>(null)
  const [output, setOutput] = React.useState<BackgroundTaskOutput | null>(null)
  const [actionMessage, setActionMessage] = React.useState<string | null>(null)
  const [confirmKillTaskId, setConfirmKillTaskId] = React.useState<string | null>(null)
  const [now, setNow] = React.useState(() => Date.now())
  const bodyRef = React.useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = React.useRef(true)
  const setTasks = useSetAtom(backgroundTasksAtom)

  // 订阅主进程推送的任务快照（已在主进程按 400ms 节流）。
  React.useEffect(() => window.electronAPI.onBackgroundTaskState((next) => setTasks(next)), [setTasks])

  // 面板可能在任务开始之后才挂载（例如切换会话），主动补一次当前会话的快照。
  React.useEffect(() => {
    if (!currentSessionId) return
    let disposed = false
    void window.electronAPI
      .listBackgroundTasks(currentSessionId)
      .then((next) => {
        if (disposed) return
        setTasks((prev) => [...prev.filter((task) => task.sessionId !== currentSessionId), ...next])
      })
      .catch(() => undefined)
    return () => {
      disposed = true
    }
  }, [currentSessionId, setTasks])

  const tasks = React.useMemo(
    () => (currentSessionId ? allTasks.filter((task) => task.sessionId === currentSessionId) : []),
    [allTasks, currentSessionId],
  )
  const openTask = React.useMemo(
    () => tasks.find((task) => task.id === openTaskId) ?? null,
    [tasks, openTaskId],
  )

  // 有任务时才需要秒级刷新「已运行时长 / 最近输出时间」。
  React.useEffect(() => {
    if (tasks.length === 0) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [tasks.length])

  // 展开某条任务后按需拉输出尾部；任务不再是 running 就停止轮询。
  React.useEffect(() => {
    if (!currentSessionId || !openTaskId) {
      setOutput(null)
      return
    }
    let disposed = false
    const load = async (): Promise<void> => {
      try {
        const next = await window.electronAPI.getBackgroundTaskOutput({ sessionId: currentSessionId, taskId: openTaskId })
        if (disposed) return
        // 任务被清理（会话关闭 / 超出保留上限）时清空正文，避免继续显示过期内容。
        setOutput(next)
        if (!next) setOpenTaskId(null)
      } catch (error) {
        if (disposed) return
        setActionMessage(error instanceof Error ? error.message : String(error))
      }
    }
    void load()
    const timer = setInterval(() => void load(), OUTPUT_POLL_MS)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [currentSessionId, openTaskId, openTask?.status, openTask?.outputLines])

  // 手动上滚时不抢滚动；用户滚回底部后恢复自动跟随。
  React.useEffect(() => {
    const body = bodyRef.current
    if (!body || !stickToBottomRef.current) return
    body.scrollTop = body.scrollHeight
  }, [output?.output])

  if (tasks.length === 0 || !currentSessionId) return null

  const runningCount = tasks.filter((task) => task.status === 'running').length

  const toggleTask = (taskId: string): void => {
    stickToBottomRef.current = true
    setOpenTaskId((prev) => (prev === taskId ? null : taskId))
    setOutput(null)
  }

  const handleInterrupt = async (task: BackgroundTaskSummary): Promise<void> => {
    try {
      const outcome = await window.electronAPI.interruptBackgroundTask({ sessionId: currentSessionId, taskId: task.id })
      setActionMessage(outcome.message)
    } catch (error) {
      setActionMessage(error instanceof Error ? error.message : String(error))
    }
  }

  const handleKillTerminal = async (task: BackgroundTaskSummary): Promise<void> => {
    if (confirmKillTaskId !== task.id) {
      setConfirmKillTaskId(task.id)
      setTimeout(() => setConfirmKillTaskId((prev) => (prev === task.id ? null : prev)), KILL_CONFIRM_MS)
      return
    }
    setConfirmKillTaskId(null)
    try {
      await window.electronAPI.killTerminal(task.terminalId)
      setActionMessage('已终止该终端及其中的后台任务')
    } catch (error) {
      setActionMessage(error instanceof Error ? error.message : String(error))
    }
  }

  // 终端预览浮窗停在右下角时把本面板叠在它上方；浮窗被拖动过（position 非空）就不再堆叠。
  const previewVisible = Boolean(preview && !preview.hidden && !preview.position && preview.sessionId === currentSessionId)
  const bottom = previewVisible ? TERMINAL_PREVIEW_FLOAT_MARGIN + TERMINAL_PREVIEW_FLOAT_SIZE.height + 8 : TERMINAL_PREVIEW_FLOAT_MARGIN

  return (
    <div
      className="fixed z-[61] flex max-h-[min(520px,calc(100vh-96px))] flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
      style={{ right: TERMINAL_PREVIEW_FLOAT_MARGIN, bottom, width: PANEL_WIDTH }}
      role="region"
      aria-label={`Agent 后台任务：${runningCount} 个运行中`}
    >
      <div
        className="flex h-8 flex-shrink-0 cursor-pointer select-none items-center gap-1 border-b border-border/60 px-2"
        onClick={() => setCollapsed((prev) => !prev)}
        role="button"
        tabIndex={0}
        aria-label={collapsed ? '展开后台任务面板' : '收起后台任务面板'}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            setCollapsed((prev) => !prev)
          }
        }}
      >
        <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          后台任务 · {runningCount} 运行中
        </span>
        {collapsed
          ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
      </div>

      {!collapsed && (
        <div className="flex min-h-0 flex-col">
          <ul className="max-h-[180px] min-h-0 flex-shrink overflow-y-auto py-1">
            {tasks.map((task) => {
              const isOpen = task.id === openTaskId
              return (
                <li key={task.id} className="px-2 py-1">
                  <div className="flex items-start gap-1.5">
                    <button
                      type="button"
                      className="mt-0.5 flex min-w-0 flex-1 items-start gap-1.5 text-left"
                      onClick={() => toggleTask(task.id)}
                      aria-label={isOpen ? '收起任务输出' : '查看任务输出'}
                    >
                      <span
                        className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                          task.status === 'running' ? 'bg-emerald-500' : task.status === 'killed' ? 'bg-amber-500' : 'bg-muted-foreground/50'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-[11px] leading-4 text-foreground" title={task.command}>
                          {task.command}
                        </span>
                        <span className="block truncate text-[10px] leading-4 text-muted-foreground">
                          {statusLabel(task)}
                          {task.status === 'running' ? ` · 已运行 ${formatDuration(now - task.startedAt)}` : ''}
                          {task.status === 'running' ? ` · 输出 ${formatAgo(task.lastOutputAt, now)}` : ''}
                          {task.status === 'exited' && task.exitCode !== undefined ? ` · 终端退出码 ${task.exitCode}` : ''}
                          {` · ${task.terminalTitle || task.terminalId}`}
                        </span>
                      </span>
                    </button>
                    {task.status === 'running' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="h-6 w-6 shrink-0"
                        title="发送 Ctrl+C 中断当前命令（不关闭终端）"
                        aria-label="中断后台任务"
                        onClick={() => void handleInterrupt(task)}
                      >
                        <Square className="h-3 w-3" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`h-6 shrink-0 rounded-sm px-1.5 text-[10px] focus-visible:ring-0 ${confirmKillTaskId === task.id ? 'text-red-500' : ''}`}
                      title="关闭该终端并终止其中的后台任务"
                      onClick={() => void handleKillTerminal(task)}
                    >
                      {confirmKillTaskId === task.id ? '确认终止终端?' : '终止终端'}
                    </Button>
                  </div>
                  {isOpen && (
                    <div className="mt-1 overflow-hidden rounded border border-border/60 bg-[#111113]">
                      <div
                        ref={bodyRef}
                        className="max-h-[160px] min-h-[48px] overflow-y-auto p-1.5"
                        onScroll={(event) => {
                          const el = event.currentTarget
                          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_PX
                        }}
                      >
                        <pre className="whitespace-pre-wrap break-all font-mono text-[10px] leading-[14px] text-foreground/90">
                          {output?.output || '（暂无输出）'}
                        </pre>
                        {output?.truncated && (
                          <div className="mt-1 text-[10px] text-muted-foreground">更早的输出已丢弃，完整历史请打开终端。</div>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          {actionMessage && (
            <div className="flex items-center gap-1 border-t border-border/60 px-2 py-1">
              <span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground" title={actionMessage}>
                {actionMessage}
              </span>
              <Button type="button" variant="ghost" size="sm" className="h-5 rounded-sm px-1.5 text-[10px] focus-visible:ring-0" onClick={() => setActionMessage(null)}>
                知道了
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
