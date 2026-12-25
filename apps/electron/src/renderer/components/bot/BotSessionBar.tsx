/**
 * BotSessionBar - Bot 主会话顶部的 Bot 信息条
 *
 * 只在当前会话是 Bot 主会话时渲染：展示 Bot 头像、名称、任务数，
 * 并提供「例行任务 / 任务 / 档案」入口；打开时自动清除未读。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { Clock, FolderOpen, Settings2, ListChecks } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  botsAtom,
  botProfileDialogBotIdAtom,
  botRoutinesDialogBotIdAtom,
} from '@/atoms/bot-atoms'
import { automationsAtom } from '@/atoms/automation-atoms'
import { agentSessionsAtom } from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { useOpenSession } from '@/hooks/useOpenSession'
import {
  formatDelegationStatus,
  formatRelativeTime,
  getBotForSession,
  listBotRoutines,
  listBotTasks,
} from '@/lib/bot-ui'
import { cn } from '@/lib/utils'
import { BotAvatarMenu } from './BotAvatarMenu'

interface BotSessionBarProps {
  sessionId: string
  /** 嵌入右侧面板时使用更紧凑的标题栏 */
  embedded?: boolean
}

export function BotSessionBar({ sessionId, embedded = false }: BotSessionBarProps): React.ReactElement | null {
  const bots = useAtomValue(botsAtom)
  const automations = useAtomValue(automationsAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const [, setProfileBotId] = useAtom(botProfileDialogBotIdAtom)
  const [, setRoutinesBotId] = useAtom(botRoutinesDialogBotIdAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const openSession = useOpenSession()

  const bot = React.useMemo(() => getBotForSession(bots, sessionId), [bots, sessionId])
  const session = React.useMemo(
    () => agentSessions.find((item) => item.id === sessionId),
    [agentSessions, sessionId],
  )
  const tasks = React.useMemo(
    () => (bot ? listBotTasks(agentSessions, bot.sessionId) : []),
    [agentSessions, bot],
  )
  const routineCount = React.useMemo(
    () => (bot ? listBotRoutines(bot.id, automations).length : 0),
    [automations, bot],
  )

  // 打开 Bot 主会话即视为已查看：清掉侧栏未读圆点与例行未读计数。
  React.useEffect(() => {
    if (!bot) return
    void window.electronAPI.markBotViewed(bot.id).catch((error) => {
      console.warn('[Proma Bot] 标记已查看失败:', error)
    })
  }, [bot?.id, session?.updatedAt])

  if (!bot) return null

  const handleOpenTask = (taskId: string, title: string): void => {
    openSession('agent', taskId, title, {
      onOpened: () => setActiveView('conversations'),
    })
  }

  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-3 border-b border-border/50 bg-muted/20',
        embedded ? 'px-3 py-1.5' : 'px-4 py-2',
      )}
      data-bot-session-bar={bot.id}
    >
      <BotAvatarMenu bot={bot} className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-background text-lg shadow-sm">
        {bot.avatar}
      </BotAvatarMenu>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{bot.name}</span>
          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">Bot</Badge>
        </div>
        {!embedded && (
          <div className="truncate text-[11px] text-muted-foreground">
            常驻主会话 · 任务交给子会话独立执行，结果回到这里
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={() => setRoutinesBotId(bot.id)}
        >
          <Clock size={13} className="mr-1" />
          例行任务{routineCount > 0 ? ` · ${routineCount}` : ''}
        </Button>
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs">
              <ListChecks size={13} className="mr-1" />
              任务{tasks.length > 0 ? ` · ${tasks.length}` : ''}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 p-2">
            <div className="px-2 py-1 text-xs font-medium text-muted-foreground">Bot 派出的子任务</div>
            {tasks.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                还没有子任务。在对话里把任务交给 Bot，它会按需派出子会话独立执行。
              </p>
            ) : (
              <div className="max-h-72 space-y-0.5 overflow-y-auto">
                {tasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() => handleOpenTask(task.id, task.title)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
                  >
                    <FolderOpen size={13} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs">{task.title}</span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {formatDelegationStatus(task.delegationStatus)} · {formatRelativeTime(task.updatedAt)}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </PopoverContent>
        </Popover>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={() => setProfileBotId(bot.id)}
        >
          <Settings2 size={13} className="mr-1" />
          档案
        </Button>
      </div>
    </div>
  )
}
