import { atom } from 'jotai'
import type { ActivePlanningReminder, CalendarEvent, PlanningGroup, PlanningTag, Todo } from '@proma/shared'
import type { TodoListView } from '@/lib/todo-view'

export type PlanningTab = 'todos' | 'calendar' | 'automations'

export const todosAtom = atom<Todo[]>([])
export const calendarEventsAtom = atom<CalendarEvent[]>([])
/** Todo 与日程分组分开维护，避免任何调用方意外混用。 */
export const todoPlanningGroupsAtom = atom<PlanningGroup[]>([])
export const calendarPlanningGroupsAtom = atom<PlanningGroup[]>([])
export const planningTagsAtom = atom<PlanningTag[]>([])
export const activePlanningRemindersAtom = atom<ActivePlanningReminder[]>([])
export const planningTabAtom = atom<PlanningTab>('todos')
/** 外部提醒等入口可指定要在 Todo 工作区中打开的任务。 */
export const planningSelectedTodoIdAtom = atom<string | null>(null)
export const planningSelectedCalendarEventIdAtom = atom<string | null>(null)
/** 页头等外部入口递增该值，Todo 工作区收到后打开创建 Popup。 */
export const planningTodoCreateRequestAtom = atom(0)
/** 页头和快捷键递增该值，日程工作区收到后打开创建表单。 */
export const planningCalendarCreateRequestAtom = atom(0)

// ===== v0.22.0 清单全局快速捕获 =====

/**
 * Todo 工作区当前选中的视图（含分组视图）。
 * 提升为模块级 atom 后，切换到会话页 / 设置页 / 日程与定时任务视图都不再丢失选中项。
 */
export const todoListViewAtom = atom<TodoListView>('today')

/** 快速捕获面板的开关；由 Cmd/Ctrl+Shift+T 在任意视图唤起。 */
export const quickCaptureOpenAtom = atom(false)

/** 最近一次捕获使用过的清单（分组）ID，越靠前越新。 */
export const quickCaptureRecentGroupIdsAtom = atom<string[]>([])
