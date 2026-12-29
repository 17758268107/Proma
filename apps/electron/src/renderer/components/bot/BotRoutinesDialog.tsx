/**
 * BotRoutinesDialog - Proma Bot 例行任务管理弹窗
 *
 * 例行任务复用定时任务（Automation）能力：绑定 botId 后，运行结果会话与未读提示回到 Bot。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Clock, Play, Plus, Trash2 } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { botsAtom, botRoutinesDialogBotIdAtom } from '@/atoms/bot-atoms'
import { automationsAtom } from '@/atoms/automation-atoms'
import { agentSessionsAtom, agentChannelIdAtom, agentModelIdAtom } from '@/atoms/agent-atoms'
import { channelsAtom } from '@/atoms/chat-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { activeViewAtom } from '@/atoms/active-view'
import {
  formatRelativeTime,
  formatRoutineSchedule,
  listBotRoutines,
} from '@/lib/bot-ui'
import type { Automation, AutomationScheduleType } from '@proma/shared'

type RoutineScheduleChoice = 'interval' | 'daily' | 'weekly'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 解析默认渠道与模型：Bot 主会话 > 全局默认 > 首个启用渠道/模型。 */
function resolveRoutineTarget(
  sessionChannelId: string | undefined,
  sessionModelId: string | undefined,
  defaultChannelId: string | null,
  defaultModelId: string | null,
  channels: ReadonlyArray<{ id: string; models?: Array<{ id: string; enabled?: boolean }> }>,
): { channelId?: string; modelId?: string } {
  const channelId = sessionChannelId ?? defaultChannelId ?? channels[0]?.id
  const channel = channels.find((item) => item.id === channelId)
  const modelId = sessionModelId
    ?? defaultModelId
    ?? channel?.models?.find((model) => model.enabled !== false)?.id
  return { channelId: channelId ?? undefined, modelId: modelId ?? undefined }
}

export function BotRoutinesDialog(): React.ReactElement | null {
  const [botId, setBotId] = useAtom(botRoutinesDialogBotIdAtom)
  const bots = useAtomValue(botsAtom)
  const automations = useAtomValue(automationsAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const defaultChannelId = useAtomValue(agentChannelIdAtom)
  const defaultModelId = useAtomValue(agentModelIdAtom)
  const channels = useAtomValue(channelsAtom)
  const openSession = useOpenSession()
  const setActiveView = useSetAtom(activeViewAtom)

  const bot = React.useMemo(() => bots.find((item) => item.id === botId), [bots, botId])
  const routines = React.useMemo(() => (bot ? listBotRoutines(bot.id, automations) : []), [automations, bot])
  const sessionMeta = React.useMemo(
    () => (bot ? agentSessions.find((session) => session.id === bot.sessionId) : undefined),
    [agentSessions, bot],
  )

  const [creating, setCreating] = React.useState(false)
  const [name, setName] = React.useState('')
  const [prompt, setPrompt] = React.useState('')
  const [scheduleType, setScheduleType] = React.useState<RoutineScheduleChoice>('daily')
  const [intervalMinutes, setIntervalMinutes] = React.useState('60')
  const [timeOfDay, setTimeOfDay] = React.useState('09:00')
  const [dayOfWeek, setDayOfWeek] = React.useState('1')
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (botId) {
      setCreating(false)
      setSubmitting(false)
    }
  }, [botId])

  if (!botId) return null

  const handleCreate = async (): Promise<void> => {
    if (!bot || submitting) return
    const trimmedName = name.trim()
    const trimmedPrompt = prompt.trim()
    if (!trimmedName) {
      toast.error('请填写例行任务名称')
      return
    }
    if (!trimmedPrompt) {
      toast.error('请填写例行任务指令')
      return
    }
    const target = resolveRoutineTarget(sessionMeta?.channelId, sessionMeta?.modelId, defaultChannelId, defaultModelId, channels)
    if (!target.channelId) {
      toast.error('还没有可用模型渠道', { description: '请先在「设置 → 模型配置」启用一个渠道，再创建例行任务。' })
      return
    }
    const minutes = Number(intervalMinutes)
    if (scheduleType === 'interval' && (!Number.isFinite(minutes) || minutes < 1)) {
      toast.error('间隔分钟数必须是不小于 1 的整数')
      return
    }
    if (scheduleType !== 'interval' && !/^\d{2}:\d{2}$/.test(timeOfDay)) {
      toast.error('触发时刻格式应为 HH:MM')
      return
    }
    setSubmitting(true)
    try {
      await window.electronAPI.createAutomation({
        name: trimmedName,
        prompt: trimmedPrompt,
        scheduleType: scheduleType as AutomationScheduleType,
        intervalMinutes: scheduleType === 'interval' ? Math.floor(minutes) : 10,
        ...(scheduleType === 'daily' ? { timeOfDay } : {}),
        ...(scheduleType === 'weekly' ? { timeOfDay, dayOfWeek: Number(dayOfWeek) } : {}),
        channelId: target.channelId,
        modelId: target.modelId,
        workspaceId: bot.workspaceId,
        botId: bot.id,
        active: true,
      })
      toast.success('已创建例行任务')
      setName('')
      setPrompt('')
      setCreating(false)
    } catch (error) {
      console.error('[Proma Bot] 创建例行任务失败:', error)
      toast.error('创建例行任务失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggle = async (routine: Automation): Promise<void> => {
    try {
      await window.electronAPI.toggleAutomation(routine.id, !routine.active)
    } catch (error) {
      console.error('[Proma Bot] 切换例行任务失败:', error)
      toast.error('切换失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }

  const handleRunNow = async (routine: Automation): Promise<void> => {
    try {
      await window.electronAPI.runAutomationNow(routine.id)
      toast.success('已开始运行')
    } catch (error) {
      console.error('[Proma Bot] 运行例行任务失败:', error)
      toast.error('运行失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }

  const handleDelete = async (routine: Automation): Promise<void> => {
    try {
      await window.electronAPI.deleteAutomation(routine.id, true)
      toast.success(`已删除例行任务「${routine.name}」`)
    } catch (error) {
      console.error('[Proma Bot] 删除例行任务失败:', error)
      toast.error('删除失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }

  const handleOpenRun = (sessionId: string | undefined, title: string): void => {
    if (!sessionId) return
    openSession('agent', sessionId, title, {
      onOpened: () => setActiveView('conversations'),
    })
  }

  return (
    <Dialog open={Boolean(botId)} onOpenChange={(open) => { if (!open) setBotId(null) }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>例行任务 · {bot?.name ?? 'Bot'}</DialogTitle>
          <DialogDescription>
            按计划独立执行并记录结果；运行记录与会话归属到当前 Bot，未查看的结果会计入 Bot 未读。
          </DialogDescription>
        </DialogHeader>

        {bot ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{routines.length} 个例行任务</span>
              <Button type="button" size="sm" variant={creating ? 'outline' : 'default'} onClick={() => setCreating((value) => !value)}>
                {creating ? '取消' : (<><Plus size={14} className="mr-1" />新建例行任务</>)}
              </Button>
            </div>

            {creating && (
              <div className="space-y-3 rounded-lg border border-border/70 p-3">
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="名称，例如：每日收件箱巡检"
                  aria-label="例行任务名称"
                />
                <Textarea
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  rows={3}
                  placeholder="每次触发时交给 Agent 的完整指令，例如：检查收件箱里需要我处理的事项，按紧急程度列出。"
                  aria-label="例行任务指令"
                />
                <div className="grid grid-cols-2 gap-2">
                  <Select value={scheduleType} onValueChange={(value) => setScheduleType(value as RoutineScheduleChoice)}>
                    <SelectTrigger aria-label="调度频率">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="interval">每隔一段时间</SelectItem>
                      <SelectItem value="daily">每天定点</SelectItem>
                      <SelectItem value="weekly">每周定点</SelectItem>
                    </SelectContent>
                  </Select>
                  {scheduleType === 'interval' ? (
                    <Input
                      type="number"
                      min={1}
                      value={intervalMinutes}
                      onChange={(event) => setIntervalMinutes(event.target.value)}
                      aria-label="间隔分钟数"
                      placeholder="间隔分钟数"
                    />
                  ) : (
                    <Input
                      type="time"
                      value={timeOfDay}
                      onChange={(event) => setTimeOfDay(event.target.value)}
                      aria-label="触发时刻"
                    />
                  )}
                  {scheduleType === 'weekly' && (
                    <Select value={dayOfWeek} onValueChange={setDayOfWeek}>
                      <SelectTrigger aria-label="星期">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WEEKDAYS.map((label, index) => (
                          <SelectItem key={label} value={String(index)}>{label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
                <div className="flex justify-end">
                  <Button type="button" size="sm" onClick={() => { void handleCreate() }} disabled={submitting}>
                    {submitting ? '创建中…' : '创建'}
                  </Button>
                </div>
              </div>
            )}

            {routines.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border/70 px-4 py-8 text-center">
                <Clock size={18} className="text-muted-foreground" />
                <p className="text-sm text-muted-foreground">还没有例行任务。也可以直接在 Bot 对话里说「每个工作日上午 9 点检查一次」。</p>
              </div>
            ) : (
              <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                {routines.map((routine) => {
                  const lastRun = routine.runHistory[routine.runHistory.length - 1]
                  return (
                    <div key={routine.id} className="rounded-lg border border-border/70 p-3">
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium">{routine.name}</span>
                            <span className={`rounded px-1.5 py-0.5 text-[10px] ${routine.active ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-muted text-muted-foreground'}`}>
                              {routine.active ? '启用中' : '已暂停'}
                            </span>
                          </div>
                          <div className="mt-0.5 text-xs text-muted-foreground">{formatRoutineSchedule(routine)}</div>
                          <div className="mt-1 truncate text-xs text-muted-foreground">
                            {lastRun
                              ? `上次运行：${formatRelativeTime(lastRun.runAt)} · ${lastRun.status === 'success' ? '成功' : lastRun.status === 'error' ? '失败' : '跳过'}`
                              : '尚未运行'}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            aria-label="立即运行"
                            title="立即运行"
                            onClick={() => { void handleRunNow(routine) }}
                          >
                            <Play size={14} />
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => { void handleToggle(routine) }}
                          >
                            {routine.active ? '暂停' : '启用'}
                          </Button>
                          {lastRun?.sessionId && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => handleOpenRun(lastRun.sessionId, routine.name)}
                            >
                              查看结果
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            aria-label="删除例行任务"
                            title="删除例行任务"
                            className="text-destructive hover:text-destructive"
                            onClick={() => { void handleDelete(routine) }}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">这个 Bot 已被删除。</p>
        )}

        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={() => setBotId(null)}>关闭</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
