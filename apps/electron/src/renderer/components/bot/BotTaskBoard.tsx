/**
 * BotTaskBoard - Bot 窗口里的任务板面板（b7）
 *
 * 数据来自 `promaBotApi.botTaskBoard()`：任务状态/进度/介入额度/慢标记、步骤清单、
 * 执行者（跑了多久）、看板条目。引擎只在负责人与执行者之间传话，界面靠条目上的归因
 * 标签（负责人 / 执行者 / 巡检…）区分是谁写的，不把它们当成用户发言。
 * `promaBotApi` 缺失、Bot 被删、读取失败都只在本面板内降级，不影响会话区。
 */

import * as React from 'react'
import { X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  formatAgoZh,
  formatInterventions,
  formatTaskStatus,
  listAgentRows,
  listBoardRows,
  listStepRows,
  progressOf,
  sortTasksForBoard,
  summarizeBoard,
  type BoardSnapshot,
  type BoardTask,
} from '@/lib/bot-task-board'

interface BotTaskBoardProps {
  botId: string | null
  onClose: () => void
}

/** 面板自用的刷新节拍：只重算时长文案，不反复敲 IPC。 */
const TICK_MS = 15_000
/** 推送合流窗口：任务连着变更时只重读一次。 */
const RELOAD_DEBOUNCE_MS = 400

type BoardPhase = 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'

/** 读取任务板；preload 没注入时返回 null 让上层显示不可用文案。 */
async function readTaskBoard(botId: string): Promise<BoardSnapshot | null> {
  const api = (window as unknown as { promaBotApi?: { botTaskBoard?: (id: string) => Promise<unknown> } }).promaBotApi
  if (!api || typeof api.botTaskBoard !== 'function') return null
  const raw = (await api.botTaskBoard(botId)) as BoardSnapshot | null
  return raw && Array.isArray(raw.tasks) ? raw : { botId, now: Date.now(), tasks: [] }
}

const STEP_STATE_CLASS: Record<string, string> = {
  todo: 'text-muted-foreground',
  ongoing: 'text-primary',
  done: 'text-muted-foreground line-through',
  blocked: 'text-amber-600 dark:text-amber-400',
}

const STEP_STATE_MARK: Record<string, string> = { todo: '○', ongoing: '▶', done: '✓', blocked: '!' }

export function BotTaskBoard({ botId, onClose }: BotTaskBoardProps): React.ReactElement {
  const [phase, setPhase] = React.useState<BoardPhase>('loading')
  const [failure, setFailure] = React.useState('')
  const [tasks, setTasks] = React.useState<BoardTask[]>([])
  const [openTaskId, setOpenTaskId] = React.useState<string | null>(null)
  const [tick, setTick] = React.useState(() => Date.now())
  const reloadTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const reload = React.useCallback((): void => {
    if (!botId) {
      setTasks([])
      setPhase('idle')
      return
    }
    readTaskBoard(botId).then((snapshot) => {
      if (!snapshot) {
        setPhase('unavailable')
        return
      }
      setTasks(snapshot.tasks ?? [])
      setFailure('')
      setPhase('ready')
    }).catch((error: unknown) => {
      setFailure(String(error))
      setPhase('failed')
    })
  }, [botId])

  // 打开面板 / 换 Bot：立刻读一次。
  React.useEffect(() => {
    setOpenTaskId(null)
    reload()
  }, [reload])

  // 引擎推任务或活动变更时合流重读；订阅不上就只靠手动刷新。
  React.useEffect(() => {
    if (!botId) return
    const api = (window as unknown as {
      promaBotApi?: {
        onBotTasksChanged?: (callback: (payload: unknown) => void) => () => void
        onBotActivityChanged?: (callback: (payload: unknown) => void) => () => void
      }
    }).promaBotApi
    if (!api) return
    const schedule = (): void => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current)
      reloadTimer.current = setTimeout(reload, RELOAD_DEBOUNCE_MS)
    }
    const offs: Array<() => void> = []
    try {
      if (typeof api.onBotTasksChanged === 'function') offs.push(api.onBotTasksChanged(schedule))
      if (typeof api.onBotActivityChanged === 'function') offs.push(api.onBotActivityChanged(schedule))
    } catch (error) {
      console.warn('[Bot 任务板] 订阅任务变更失败:', error)
    }
    return () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current)
      for (const off of offs) {
        try {
          off()
        } catch {
          /* 忽略解绑异常 */
        }
      }
    }
  }, [botId, reload])

  // 时长文案靠本地节拍增长，不必反复问主进程。
  React.useEffect(() => {
    const timer = setInterval(() => setTick(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])

  const ordered = React.useMemo(() => sortTasksForBoard(tasks), [tasks])
  const stats = React.useMemo(() => summarizeBoard(ordered), [ordered])
  const current = React.useMemo(
    () => ordered.find((task) => task.id === openTaskId) ?? ordered[0],
    [ordered, openTaskId],
  )

  return (
    <aside
      className="absolute inset-y-0 right-0 z-40 flex w-[380px] max-w-full flex-col border-l border-border/60 bg-background shadow-lg"
      data-bot-task-board={botId ?? ''}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <span className="text-sm font-medium">任务板</span>
        {phase === 'ready' && ordered.length > 0 && (
          <span className="truncate text-[11px] text-muted-foreground">
            在跑 {stats.active} · 等你 {stats.waiting} · 已收尾 {stats.finished}
          </span>
        )}
        <Button type="button" size="sm" variant="ghost" className="ml-auto h-7 px-2 text-xs" onClick={reload}>
          重读
        </Button>
        <Button type="button" size="sm" variant="ghost" className="h-7 px-1.5" onClick={onClose} aria-label="关闭任务板">
          <X size={14} />
        </Button>
      </header>

      {botId === null && (
        <PanelNote text="没有选中 Bot，先在上面挑一个再看它的任务。" />
      )}
      {phase === 'loading' && <PanelNote text="正在读取任务板…" />}
      {phase === 'unavailable' && (
        <PanelNote text="任务板不可用：promaBotApi 未注入（preload 缺失或版本不匹配），本页不会显示任何任务。" />
      )}
      {phase === 'failed' && (
        <PanelNote text={`读取任务板失败：${failure || '未知错误'}`} actionLabel="重试" onAction={reload} />
      )}
      {phase === 'ready' && ordered.length === 0 && (
        <PanelNote text="这个 Bot 还没有任务。在对话里把一件需要动手的事交给它，主 Bot 会把目标转给负责人，负责人再拆步骤派执行者。" />
      )}

      {phase === 'ready' && ordered.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="max-h-[38%] shrink-0 overflow-y-auto border-b border-border/60 p-2">
            <ul className="space-y-0.5">
              {ordered.map((task) => {
                const progress = progressOf(task)
                const selected = task.id === current?.id
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => setOpenTaskId(task.id)}
                      className={cn(
                        'w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted',
                        selected && 'bg-muted',
                      )}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-xs">{task.title || task.goal || task.id}</span>
                        {task.slow === true && (
                          <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] text-amber-600 dark:text-amber-400">偏慢</Badge>
                        )}
                      </span>
                      <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="shrink-0">{formatTaskStatus(task.status)}</span>
                        <span className="shrink-0">{progress.done}/{progress.total} 步</span>
                        <span className="truncate">{formatAgoZh(task.lastMeaningfulAt, tick)}</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>

          <TaskDetail key={current?.id ?? 'none'} task={current} now={tick} />
        </div>
      )}
    </aside>
  )
}

function TaskDetail({ task, now }: { task: BoardTask | undefined; now: number }): React.ReactElement {
  if (!task) return <PanelNote text="没有可显示的任务。" />
  const progress = progressOf(task)
  const steps = listStepRows(task)
  const agents = listAgentRows(task, now)
  const notes = listBoardRows(task, now)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 text-xs">
      <div className="text-sm font-medium">{task.title || task.goal || task.id}</div>
      {task.goal && task.title && task.goal !== task.title && (
        <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{task.goal}</div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">{formatTaskStatus(task.status)}</Badge>
        {task.lane === 'ask' && <Badge variant="outline" className="h-4 px-1.5 text-[10px]">问答</Badge>}
        {task.brief !== 'ready' && <Badge variant="outline" className="h-4 px-1.5 text-[10px]">还在弄清需求</Badge>}
        {task.slow === true && <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-amber-600 dark:text-amber-400">偏慢</Badge>}
        <span className="text-[11px] text-muted-foreground">{formatInterventions(task)}</span>
      </div>

      <div className="mt-2">
        <div className="flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary/70" style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }} />
          </div>
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {progress.done}/{progress.total} 步{progress.percent > 0 ? ` · ${progress.percent}%` : ''}
          </span>
        </div>
        {task.activityLine && <div className="mt-1 text-[11px] text-muted-foreground">{task.activityLine}</div>}
        {progress.note && !task.activityLine && <div className="mt-1 text-[11px] text-muted-foreground">{progress.note}</div>}
      </div>

      {task.wait && (
        <div className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5">
          <div className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
            {task.wait.kind === 'intervention' ? '等你授权' : '等你定一件事'}
          </div>
          <div className="mt-0.5 whitespace-pre-wrap break-words">{task.wait.question}</div>
          {!!task.wait.options?.length && (
            <div className="mt-1 text-[11px] text-muted-foreground">可选：{task.wait.options.join(' / ')}</div>
          )}
        </div>
      )}

      <SectionTitle>步骤</SectionTitle>
      {steps.length === 0 ? (
        <Empty text="负责人还没提交计划，暂时只有「读对话，弄清要做什么」这一步。" />
      ) : (
        <ul className="space-y-1">
          {steps.map((step) => (
            <li key={step.id} className="flex items-start gap-1.5">
              <span className={cn('shrink-0 font-mono text-[11px]', STEP_STATE_CLASS[step.state])}>{STEP_STATE_MARK[step.state]}</span>
              <span className="min-w-0 flex-1">
                <span className={cn('block break-words', STEP_STATE_CLASS[step.state])}>{step.title}</span>
                {step.hint && <span className="block text-[11px] text-muted-foreground">{step.hint}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}

      <SectionTitle>执行者</SectionTitle>
      {agents.length === 0 ? (
        <Empty text="还没有派出执行者。" />
      ) : (
        <ul className="space-y-1">
          {agents.map((agent) => (
            <li key={agent.id} className="flex items-baseline gap-1.5">
              <span className="min-w-0 flex-1 truncate">{agent.label}</span>
              <span className="shrink-0 text-[11px] text-muted-foreground">{agent.roleLabel}</span>
              <span className="shrink-0 text-[11px] text-muted-foreground">{agent.statusLabel}</span>
              {agent.inquiry && <span className="shrink-0 text-[11px] text-muted-foreground">代问</span>}
              {agent.runtime && <span className="shrink-0 text-[11px] text-muted-foreground">{agent.runtime}</span>}
            </li>
          ))}
        </ul>
      )}

      <SectionTitle>看板</SectionTitle>
      {notes.length === 0 ? (
        <Empty text="看板上还没有内容。" />
      ) : (
        <ul className="space-y-1">
          {notes.map((note, index) => (
            <li key={`${note.at ?? 'at'}-${index}`} className="rounded-md bg-muted/50 px-2 py-1.5">
              <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                <span className="font-medium">{note.by || '系统'}</span>
                <span>·</span>
                <span>{note.kindLabel}</span>
                {!!note.ago && (
                  <>
                    <span>·</span>
                    <span>{note.ago}</span>
                  </>
                )}
              </div>
              <div className="mt-0.5 whitespace-pre-wrap break-words">{note.text}</div>
            </li>
          ))}
        </ul>
      )}

      {!!task.result && (
        <>
          <SectionTitle>交付结果</SectionTitle>
          <div className="whitespace-pre-wrap break-words">{task.result}</div>
        </>
      )}
      {!!task.error && (
        <>
          <SectionTitle>失败原因</SectionTitle>
          <div className="whitespace-pre-wrap break-words text-red-600 dark:text-red-400">{task.error}</div>
        </>
      )}
    </div>
  )
}

function SectionTitle({ children }: { children: React.ReactNode }): React.ReactElement {
  return <div className="mb-1 mt-3 text-[11px] font-medium text-muted-foreground">{children}</div>
}

function Empty({ text }: { text: string }): React.ReactElement {
  return <p className="text-[11px] text-muted-foreground">{text}</p>
}

function PanelNote({
  text,
  actionLabel,
  onAction,
}: {
  text: string
  actionLabel?: string
  onAction?: () => void
}): React.ReactElement {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="max-w-[260px] text-xs leading-relaxed text-muted-foreground">{text}</p>
      {actionLabel && onAction && (
        <Button type="button" size="sm" variant="outline" onClick={onAction}>{actionLabel}</Button>
      )}
    </div>
  )
}
