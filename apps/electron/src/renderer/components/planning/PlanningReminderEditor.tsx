import * as React from 'react'
import { BellRing, Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { PlanningReminder, PlanningReminderTargetType } from '@proma/shared'
import { Button } from '@/components/ui/button'
import { TodoDatePicker, formatTodoDueDate } from '@/components/ui/todo-date-picker'
import { cn } from '@/lib/utils'

/** 提醒状态在详情页的中文标签。 */
const REMINDER_STATUS_LABELS: Record<PlanningReminder['status'], string> = {
  pending: '待处理',
  acknowledged: '已确认',
  completed: '已完成',
}

/** 常用提醒时间：一键选择，不必手填日期。 */
function quickReminderTimes(): Array<{ label: string; triggerAt: number }> {
  const now = new Date()
  const at = (dayOffset: number, hour: number): number =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, 0, 0).getTime()
  const daysToNextMonday = ((8 - now.getDay()) % 7) || 7
  return [
    { label: '今晚 18:00', triggerAt: at(0, 18) },
    { label: '明早 9:00', triggerAt: at(1, 9) },
    { label: '下周一 9:00', triggerAt: at(daysToNextMonday, 9) },
    { label: '一小时后', triggerAt: now.getTime() + 60 * 60 * 1000 },
  ]
}

interface PlanningReminderEditorProps {
  targetType: PlanningReminderTargetType
  targetId: string
  /** 详情已加载的提醒，作为首屏内容；增删改后由组件重新拉取。 */
  initialReminders?: PlanningReminder[]
  /** 提醒集合变化后通知父级刷新目标数据。 */
  onChanged?: () => void
}

/**
 * Todo / 日程详情里的提醒管理（v0.20.32 对齐）：
 * 新建、编辑触发时间、删除与查看全部历史提醒，常用时间一键选择。
 * 提醒的增删改不再只能借道 Agent 工具完成。
 */
export function PlanningReminderEditor({
  targetType,
  targetId,
  initialReminders,
  onChanged,
}: PlanningReminderEditorProps): React.ReactElement {
  const [reminders, setReminders] = React.useState<PlanningReminder[]>(initialReminders ?? [])
  const [draftTriggerAt, setDraftTriggerAt] = React.useState<number | undefined>(undefined)
  const [editingId, setEditingId] = React.useState<string | undefined>(undefined)
  const [saving, setSaving] = React.useState(false)

  // 切换目标时回到该目标自己的提醒集合，避免沿用上一条的列表。
  React.useEffect(() => {
    setReminders(initialReminders ?? [])
    setEditingId(undefined)
    setDraftTriggerAt(undefined)
  }, [targetId])

  const reload = React.useCallback(async (): Promise<void> => {
    try {
      setReminders(await window.electronAPI.listPlanningReminders({ targetType, targetId }))
    } catch (error) {
      console.error('[提醒管理] 读取提醒失败', error)
    }
  }, [targetId, targetType])

  const runMutation = async (action: () => Promise<unknown>, successMessage: string): Promise<void> => {
    if (saving) return
    setSaving(true)
    try {
      await action()
      await reload()
      onChanged?.()
      toast.success(successMessage)
    } catch (error) {
      console.error('[提醒管理] 操作失败', error)
      toast.error(error instanceof Error ? error.message : '提醒操作失败')
    } finally {
      setSaving(false)
    }
  }

  const handleCreate = (): void => {
    if (!draftTriggerAt) {
      toast.error('请先选择提醒时间')
      return
    }
    const triggerAt = draftTriggerAt
    void runMutation(() => window.electronAPI.createPlanningReminder({ targetType, targetId, triggerAt }), '已添加提醒')
    setDraftTriggerAt(undefined)
  }

  const handleUpdate = (id: string, triggerAt: number): void => {
    void runMutation(() => window.electronAPI.updatePlanningReminder({ id, triggerAt }), '已更新提醒时间')
    setEditingId(undefined)
  }

  const handleDelete = (id: string): void => {
    void runMutation(() => window.electronAPI.deletePlanningReminder(id), '已删除提醒')
  }

  const pendingCount = reminders.filter((item) => item.status === 'pending').length

  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h4 className="text-sm font-medium">提醒</h4>
        <span className="text-xs tabular-nums text-muted-foreground">{pendingCount} 条待处理</span>
      </div>
      {reminders.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
          暂无提醒，可在下方新建
        </p>
      ) : (
        <ul className="space-y-1.5">
          {reminders.map((reminder) => (
            <li key={reminder.id} className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm">
              <BellRing size={14} className="shrink-0 text-muted-foreground" />
              {editingId === reminder.id ? (
                <TodoDatePicker
                  value={reminder.triggerAt}
                  label="提醒时间"
                  allowClear={false}
                  onChange={(value) => {
                    if (value) handleUpdate(reminder.id, value)
                  }}
                />
              ) : (
                <span className="min-w-0 flex-1 truncate">{formatTodoDueDate(reminder.triggerAt)}</span>
              )}
              <span
                className={cn(
                  'shrink-0 rounded-md px-1.5 py-0.5 text-[11px]',
                  reminder.status === 'pending' ? 'bg-primary/10 text-primary' : 'text-muted-foreground',
                )}
              >
                {REMINDER_STATUS_LABELS[reminder.status]}
              </span>
              {editingId !== reminder.id && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                  aria-label="编辑提醒时间"
                  onClick={() => setEditingId(reminder.id)}
                >
                  <Pencil size={13} />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                aria-label="删除提醒"
                onClick={() => handleDelete(reminder.id)}
              >
                <Trash2 size={13} />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 space-y-2 border-t border-border/60 pt-3">
        <div className="flex flex-wrap gap-1.5">
          {quickReminderTimes().map((option) => (
            <button
              key={option.label}
              type="button"
              className={cn(
                'rounded-md border border-border/60 px-2 py-1 text-[11px] transition-colors hover:bg-muted',
                draftTriggerAt === option.triggerAt && 'border-primary/40 bg-primary/8 text-primary',
              )}
              onClick={() => setDraftTriggerAt(option.triggerAt)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <TodoDatePicker value={draftTriggerAt} label="提醒时间" onChange={setDraftTriggerAt} />
          <Button type="button" size="sm" variant="outline" className="ml-auto shrink-0" disabled={saving} onClick={handleCreate}>
            <Plus size={14} />
            新建提醒
          </Button>
        </div>
      </div>
    </section>
  )
}
