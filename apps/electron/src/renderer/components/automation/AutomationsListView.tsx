/**
 * 定时任务列表视图（codex Automations 风格）
 *
 * 由侧边栏 Automations 入口触发显示，全屏占据中间内容区（隐藏 TabBar）。
 *
 * 结构：
 * - 顶部：标题 "定时任务" + 「+ 新建」按钮
 * - 内容：分组列表
 *   - Current（启用中）：active=true
 *   - Paused（已暂停 / 草稿）：active=false
 * - 每行：名称 + prompt 摘要 + 调度文案
 * - 点击行 → 通过 automationFormAtom 打开编辑表单 overlay
 */

import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { Clock, Pause, Play, Power, Plus, Sparkles, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import {
  automationsAtom,
  automationFormAtom,
  automationToDraft,
  createEmptyDraft,
} from '@/atoms/automation-atoms'
import { agentSessionsAtom } from '@/atoms/agent-atoms'
import { activeTabIdAtom, tabsAtom } from '@/atoms/tab-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { useSyncActiveTabSideEffects } from '@/hooks/useSyncActiveTabSideEffects'
import { collectAutomationSessionIds } from '@proma/shared'
import { countUnviewedRuns, formatReminderPolicyLabel, getNextUnviewedRun } from '@/lib/automation-reminder'
import type { Automation } from '@proma/shared'

/** 把调度配置格式化为可读文案（所有调度模式统一在末尾标注次数上限） */
function formatSchedule(a: Automation): string {
  let body: string
  if (a.scheduleType === 'once') {
    const when = a.scheduledAt
      ? new Date(a.scheduledAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '指定时间'
    body = `仅一次 ${when}`
  } else if (a.scheduleType === 'daily') {
    body = `每天 ${a.timeOfDay ?? '09:00'}`
  } else if (a.scheduleType === 'weekly') {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    body = `每${names[a.dayOfWeek ?? 1]} ${a.timeOfDay ?? '09:00'}`
  } else if (a.scheduleType === 'monthly') {
    const dom = a.dayOfMonth ?? 1
    // 29-31 号在短月会自动落在当月最后一天，列表里追加提示避免用户误以为漏跑
    const suffix = dom >= 29 ? '（短月落在最后一天）' : ''
    body = `每月 ${dom} 号 ${a.timeOfDay ?? '09:00'}${suffix}`
  } else {
    const min = a.intervalMinutes
    let label: string
    if (min < 60) label = `每 ${min} 分钟`
    else if (min < 1440) label = `每 ${min / 60} 小时`
    else label = `每 ${min / 1440} 天`
    const weekdayLabel = a.activeWeekdays && a.activeWeekdays.length > 0 ? ` · ${formatWeekdays(a.activeWeekdays)}` : ''
    const windowLabel = a.activeWindowStart && a.activeWindowEnd ? ` · ${a.activeWindowStart}–${a.activeWindowEnd}` : ''
    body = label + weekdayLabel + windowLabel
  }
  // 叠加了运行次数上限时在末尾标注，让列表能看出"跑 N 次就停"（所有调度模式通用）
  return a.maxRuns !== undefined ? `${body} · 限 ${a.maxRuns} 次` : body
}

function formatWeekdays(days?: number[]): string {
  const normalized = [...new Set(days ?? [])].sort((a, b) => a - b)
  if (normalized.length === 0) return '每天'
  if (normalized.join(',') === '1,2,3,4,5') return '工作日'
  if (normalized.join(',') === '0,6') return '周末'
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return normalized.map((day) => names[day] ?? '').join('、')
}

function formatNextRun(a: Automation): string {
  if (!a.active) return a.completedAt ? '已完成' : '已暂停'
  return `下次 ${new Date(a.nextRunAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}`
}

/** 定时任务列表嵌入统一的任务/日程页，页头由父级提供。 */
export function AutomationsListView(): React.ReactElement {
  const automations = useAtomValue(automationsAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const [pendingDeletion, setPendingDeletion] = React.useState<Automation | null>(null)
  /** 「与 Agent 一起创建」对话框：一句话描述需求，由 Agent 协助配置任务 */
  const [agentCreateOpen, setAgentCreateOpen] = React.useState(false)
  const [agentCreateDescription, setAgentCreateDescription] = React.useState('')
  const setAutomations = useSetAtom(automationsAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setForm = useSetAtom(automationFormAtom)
  const store = useStore()
  const syncActiveTabSideEffects = useSyncActiveTabSideEffects()
  const openSession = useOpenSession()

  const refreshList = React.useCallback(async () => {
    const list = await window.electronAPI.listAutomations()
    setAutomations(list)
  }, [setAutomations])

  /** 「N 待查看」徽标点击：标记最近一次未查看的运行已查看，并打开该次运行会话。 */
  const handleOpenRun = React.useCallback(async (a: Automation): Promise<void> => {
    const run = getNextUnviewedRun(a)
    if (!run?.sessionId) return
    try {
      await window.electronAPI.updateAutomation({ id: a.id, lastViewedRunAt: run.runAt })
      setAutomations(await window.electronAPI.listAutomations())
    } catch (err) {
      console.error('[定时任务] 写回已查看时间失败:', err)
    }
    openSession('agent', run.sessionId, a.name)
  }, [openSession, setAutomations])

  /** 待删任务已产生、且用户尚未接管的会话：数量同时决定弹窗里是否给出级联选项。 */
  const pendingSessionIds = React.useMemo(
    () => (pendingDeletion ? collectAutomationSessionIds(agentSessions, pendingDeletion.id) : []),
    [agentSessions, pendingDeletion],
  )

  /** 删除后同步会话列表：被级联清理的会话要立刻从侧栏消失。 */
  const refreshAgentSessions = React.useCallback(async (): Promise<void> => {
    try {
      setAgentSessions(await window.electronAPI.listAgentSessions())
    } catch (error) {
      console.error('[定时任务] 刷新会话列表失败:', error)
    }
  }, [setAgentSessions])

  /** 关闭被清理会话的标签页（连同其预览标签）。 */
  const closeTabsForSessions = React.useCallback((sessionIds: string[]): void => {
    if (sessionIds.length === 0) return
    const ids = new Set(sessionIds)
    const currentTabs = store.get(tabsAtom)
    if (!currentTabs.some((tab) => (tab.type === 'agent' || tab.type === 'preview') && ids.has(tab.sessionId))) return
    const currentActiveTabId = store.get(activeTabIdAtom)
    const nextTabs = currentTabs.filter((tab) => (tab.type !== 'agent' && tab.type !== 'preview') || !ids.has(tab.sessionId))
    const nextActiveTabId = currentActiveTabId && nextTabs.some((tab) => tab.id === currentActiveTabId)
      ? currentActiveTabId
      : nextTabs[0]?.id ?? null
    store.set(tabsAtom, nextTabs)
    store.set(activeTabIdAtom, nextActiveTabId)
    syncActiveTabSideEffects(nextActiveTabId ? nextTabs.find((tab) => tab.id === nextActiveTabId) ?? null : null)
  }, [store, syncActiveTabSideEffects])

  const current = automations.filter((a) => a.active)
  // 已完成（once 跑完 / 跑满 maxRuns 自动停用，带 completedAt）单独成组，区别于用户手动暂停 / 草稿
  const completed = automations.filter((a) => !a.active && a.completedAt)
  const paused = automations.filter((a) => !a.active && !a.completedAt)

  const handleCreate = (): void => {
    // 自动命名「定时任务 N」：取现有最大 X + 1
    let maxN = 0
    for (const a of automations) {
      const m = /^定时任务\s*(\d+)$/.exec(a.name.trim())
      if (m) maxN = Math.max(maxN, Number(m[1]))
    }
    const draft = createEmptyDraft()
    draft.name = `定时任务 ${maxN + 1}`
    setForm({ open: true, draft })
  }

  const handleEdit = (a: Automation): void => {
    setForm({ open: true, draft: automationToDraft(a) })
  }

  /** 与 Agent 一起创建：一句话描述需求 → 自动生成任务草稿（名称、提示词、默认每日排期），再打开表单确认。 */
  const handleAgentCreate = (): void => {
    const sentence = agentCreateDescription.trim()
    if (!sentence) return
    const draft = createEmptyDraft()
    // 名称取句首 12 字，避免过长标题
    draft.name = sentence.length > 12 ? `${sentence.slice(0, 12)}…` : sentence
    draft.prompt = `${sentence}\n\n请帮我把上面的需求配置成一个定时任务：确定合适的执行频率（如每天/每周）、需要引用的文件或 Skill，并在启用前向我确认。`
    draft.scheduleType = 'daily'
    setAgentCreateOpen(false)
    setAgentCreateDescription('')
    setForm({ open: true, draft })
  }
  const confirmDelete = async (cascade: boolean): Promise<void> => {
    const automation = pendingDeletion
    if (!automation) return
    const sessionIds = cascade ? pendingSessionIds : []
    try {
      await window.electronAPI.deleteAutomation(automation.id, cascade)
      closeTabsForSessions(sessionIds)
      await refreshList()
      await refreshAgentSessions()
      setPendingDeletion(null)
      toast.success(sessionIds.length > 0 ? `已删除，并清理了 ${sessionIds.length} 个历史会话` : '已删除')
    } catch (error) {
      console.error('[定时任务] 删除失败:', error)
      toast.error('删除失败')
    }
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* 列表内容 */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {automations.length === 0 ? (
          <EmptyState onCreate={handleCreate} onAgentCreate={() => setAgentCreateOpen(true)} />
        ) : (
          <div className="flex w-full flex-col gap-8 pb-8">
            {current.length > 0 && (
              <Section title="启用中" automations={current} onEdit={handleEdit} onRefresh={refreshList} onDelete={setPendingDeletion} onOpenRun={handleOpenRun} />
            )}
            {paused.length > 0 && (
              <Section title="已暂停" automations={paused} onEdit={handleEdit} onRefresh={refreshList} onDelete={setPendingDeletion} onOpenRun={handleOpenRun} />
            )}
            {completed.length > 0 && (
              <Section title="已完成" automations={completed} onEdit={handleEdit} onRefresh={refreshList} onDelete={setPendingDeletion} onOpenRun={handleOpenRun} />
            )}
          </div>
        )}
      </div>
      <AlertDialog open={pendingDeletion !== null} onOpenChange={(open) => { if (!open) setPendingDeletion(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除定时任务</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingSessionIds.length > 0
                ? `删除「${pendingDeletion?.name}」后无法恢复。该任务已产生 ${pendingSessionIds.length} 个历史会话。`
                : `删除「${pendingDeletion?.name}」后无法恢复。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => { void confirmDelete(false) }} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              {pendingSessionIds.length > 0 ? '只删任务' : '删除'}
            </AlertDialogAction>
            {pendingSessionIds.length > 0 && (
              <AlertDialogAction onClick={() => { void confirmDelete(true) }} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                连历史会话一起删
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 与 Agent 一起创建：一句话描述需求，Agent 协助配置任务 */}
      <AlertDialog open={agentCreateOpen} onOpenChange={(open) => { if (!open) { setAgentCreateOpen(false); setAgentCreateDescription('') } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>与 Agent 一起创建定时任务</AlertDialogTitle>
            <AlertDialogDescription>
              用一句话描述你希望周期性完成的事情，Proma 会帮你把任务配置好，你只需确认频率与细节。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <textarea
            autoFocus
            value={agentCreateDescription}
            onChange={(e) => setAgentCreateDescription(e.target.value)}
            placeholder="例如：每天早上 9 点帮我总结 GitHub 上所有仓库的昨日 Issues"
            className="w-full rounded-md border border-border bg-background p-3 text-sm min-h-[88px] resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={handleAgentCreate} disabled={!agentCreateDescription.trim()}>
              交给 Agent 配置
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

interface SectionProps {
  title: string
  automations: Automation[]
  onEdit: (a: Automation) => void
  onRefresh: () => Promise<void>
  onDelete: (a: Automation) => void
  /** 「N 待查看」徽标点击：打开最近一次未查看的运行会话并标记已查看 */
  onOpenRun: (a: Automation) => Promise<void>
}

function Section({ title, automations, onEdit, onRefresh, onDelete, onOpenRun }: SectionProps): React.ReactElement {
  /** 列表上的任务是否具备运行 / 启用所需的最小完整度 */
  const isRunnable = (a: Automation): boolean => !!a.channelId && !!a.workspaceId

  const handleRunNow = async (e: React.MouseEvent, a: Automation): Promise<void> => {
    e.stopPropagation()
    if (!isRunnable(a)) {
      toast.error('请先为该任务配置模型与项目')
      onEdit(a)
      return
    }
    toast.success(`已开始运行「${a.name}」`, {
      description: '本次任务会创建新的 Agent 会话，可在左侧会话列表查看',
    })
    try {
      await window.electronAPI.runAutomationNow(a.id)
    } catch (err) {
      toast.error('运行失败')
      console.error('[定时任务] 立即运行失败:', err)
    }
  }

  const handleToggle = async (e: React.MouseEvent, a: Automation): Promise<void> => {
    e.stopPropagation()
    // 启用前必须配齐模型与项目，否则打开编辑面板让用户补全
    if (!a.active && !isRunnable(a)) {
      toast.error('请先为该任务配置模型与项目')
      onEdit(a)
      return
    }
    try {
      await window.electronAPI.toggleAutomation(a.id, !a.active)
      await onRefresh()
      toast.success(a.active ? '已暂停' : '已启用')
    } catch (err) {
      toast.error('操作失败')
      console.error('[定时任务] 切换状态失败:', err)
    }
  }

  const handleDelete = (event: React.MouseEvent, automation: Automation): void => {
    event.stopPropagation()
    onDelete(automation)
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="text-[13px] font-medium text-foreground/55 px-1">{title}</div>
      <div className="overflow-hidden rounded-none border border-border/60 bg-card">
        {automations.map((a, i) => (
          // 行容器：用 div + role=button，避免与内部 button（立即运行/删除/暂停）
          // 形成嵌套 button 的非法 HTML，同时通过 keyDown 维持键盘可达。
          <div
            key={a.id}
            role="button"
            tabIndex={0}
            onClick={() => onEdit(a)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onEdit(a)
              }
            }}
            className={cn(
              'group w-full flex items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 cursor-pointer focus:outline-none focus-visible:bg-muted/50',
              i > 0 && 'border-t border-border/60',
            )}
          >
            <div className="flex-1 min-w-0">
              <div className="flex items-baseline gap-2">
                <span className="text-[14px] font-medium text-foreground truncate">{a.name}</span>
                {/* 有未看过的执行结果时，任务名后标「N 待查看」，点击直达该次运行会话 */}
                {(() => {
                  const unviewed = countUnviewedRuns(a)
                  if (unviewed === 0) return null
                  return (
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); void onOpenRun(a) }}
                      className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 transition-colors hover:bg-amber-500/25 dark:text-amber-400"
                      title="有未查看的执行结果，点击查看"
                    >
                      {unviewed} 待查看
                    </button>
                  )
                })()}
                <span className="text-[12px] text-foreground/45 truncate">
                  {a.prompt.slice(0, 60)}{a.prompt.length > 60 ? '…' : ''}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-muted-foreground">
                <span className="inline-flex items-center gap-1"><Clock className="size-3" />{formatSchedule(a)}</span>
                {/* 设了不打扰的提醒策略时标注「静默运行」「仅失败提醒」 */}
                {formatReminderPolicyLabel(a.reminderPolicy) && (
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {formatReminderPolicyLabel(a.reminderPolicy)}
                  </span>
                )}
                <span className="tabular-nums">{formatNextRun(a)}</span>
              </div>
            </div>
            {/* 右侧槽位固定宽度，只在悬浮时显示行操作，避免改变列表布局。 */}
            <div className="relative h-7 w-16 shrink-0">
              <div className="pointer-events-none absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`立即运行 ${a.name}`}
                      onClick={(e) => { void handleRunNow(e, a) }}
                      className="p-1.5 rounded-md text-foreground/50 hover:text-foreground/85 hover:bg-foreground/[0.08] transition-colors"
                    >
                      <Play className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">立即运行一次</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`删除 ${a.name}`}
                      onClick={(e) => handleDelete(e, a)}
                      className="p-1.5 rounded-md text-foreground/50 hover:text-destructive hover:bg-destructive/10 transition-colors"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">删除任务</TooltipContent>
                </Tooltip>
              </div>
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={a.active ? `暂停 ${a.name}` : `启用 ${a.name}`}
                  onClick={(e) => { void handleToggle(e, a) }}
                  className={cn(
                    'p-1.5 -m-1.5 shrink-0 flex items-center justify-center rounded-md transition-colors',
                    a.active
                      ? 'text-foreground/35 hover:bg-foreground/[0.06] hover:text-foreground/70 group-hover:text-foreground/55'
                      : 'text-foreground/30 hover:bg-emerald-500/10 hover:text-emerald-500 group-hover:text-foreground/45',
                  )}
                >
                  {a.active ? <Pause className="size-3.5" /> : <Power className="size-3.5" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {a.active ? '暂停任务：从当前开始不再继续后续自动处理' : '启用任务'}
              </TooltipContent>
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  )
}

function EmptyState({ onCreate, onAgentCreate }: { onCreate: () => void; onAgentCreate: () => void }): React.ReactElement {
  return (
    <div className="max-w-2xl mx-auto pt-24 flex flex-col items-center text-center gap-4">
      <div className="size-16 rounded-2xl bg-foreground/[0.04] flex items-center justify-center">
        <Clock className="size-8 text-foreground/30" />
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="text-[16px] font-medium text-foreground/85">暂无定时任务</div>
        <div className="text-[13px] text-foreground/50 leading-relaxed max-w-md">
          定时任务可以让 AI 周期性地执行某项任务，如每天总结新邮件、每小时检查 GitHub 仓库等。
          也可以在对话中用「以后每隔 X 分钟…」让 Proma 自动识别并创建。
        </div>
      </div>
      <button
        type="button"
        onClick={onCreate}
	        className="mt-2 flex items-center gap-1.5 px-4 py-2 rounded-md text-[13px] font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors shadow-sm"
      >
        <Plus size={14} />
        <span>新建定时任务</span>
      </button>
      <button
        type="button"
        onClick={onAgentCreate}
        className="mt-2 flex items-center gap-1.5 px-4 py-2 rounded-md text-[13px] font-medium border border-border text-foreground/70 hover:bg-foreground/[0.04] transition-colors"
      >
        <Sparkles size={14} />
        <span>与 Agent 一起创建</span>
      </button>
    </div>
  )
}
