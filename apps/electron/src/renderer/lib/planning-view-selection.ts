/**
 * 清单（Todo）视图选中态的纯函数集合。
 *
 * 视图选中项（含「分组」选中）原先保存在 TodoWorkspace 组件内 state 中，
 * 切换到会话页 / 设置页会卸载组件并丢失选中项。现提升到 Jotai atom 持久存活，
 * 这里的函数负责跨挂载、跨窗口的「恢复」与「合并」，与组件解耦便于单测。
 */

import type { PlanningGroup } from '@proma/shared'
import type { TodoListView } from './todo-view'

/** 首次进入 Todo 工作区时选中的视图。 */
export const DEFAULT_TODO_LIST_VIEW: TodoListView = 'today'

/** 分组视图的前缀；侧栏分组项的选中态即以此编码。 */
export const TODO_GROUP_VIEW_PREFIX = 'group:'

/** 非分组视图的固定集合。 */
const STATIC_TODO_LIST_VIEWS: readonly string[] = ['all', 'today', 'upcoming', 'completed']

/** 构造分组视图值。 */
export function buildTodoGroupView(groupId: string): TodoListView {
  return `${TODO_GROUP_VIEW_PREFIX}${groupId}`
}

/** 解析分组视图值中的分组 ID；非分组视图返回 undefined。 */
export function parseTodoGroupViewId(view: unknown): string | undefined {
  if (typeof view !== 'string' || !view.startsWith(TODO_GROUP_VIEW_PREFIX)) return undefined
  const groupId = view.slice(TODO_GROUP_VIEW_PREFIX.length)
  return groupId || undefined
}

/** 固定视图（全部 / 今天 / 未来 7 天 / 已完成）。 */
export function isStaticTodoListView(view: unknown): view is TodoListView {
  return typeof view === 'string' && STATIC_TODO_LIST_VIEWS.includes(view)
}

/** 判断某个值是否仍指向一个存在的视图：固定视图或现存分组。 */
export function isKnownTodoListView(view: unknown, groups: PlanningGroup[]): view is TodoListView {
  if (isStaticTodoListView(view)) return true
  const groupId = parseTodoGroupViewId(view)
  return groupId !== undefined && groups.some((group) => group.id === groupId)
}

/**
 * 恢复选中项：持久化值仍有效时原样返回；
 * 分组已被删除（含其他窗口删除）时回退到「全部任务」；完全缺失时回退默认视图。
 */
export function restoreTodoListViewSelection(persisted: unknown, groups: PlanningGroup[]): TodoListView {
  if (isKnownTodoListView(persisted, groups)) return persisted
  return persisted === undefined || persisted === null ? DEFAULT_TODO_LIST_VIEW : 'all'
}

/**
 * 合并选中项：外部入口（提醒跳转、托盘、快速捕获）写入的新视图若仍然有效则采纳，
 * 否则保留当前视图，避免用过期状态覆盖用户刚刚的点击。
 */
export function mergeTodoListViewSelection(
  current: TodoListView,
  incoming: unknown,
  groups: PlanningGroup[],
): TodoListView {
  return isKnownTodoListView(incoming, groups) ? incoming : current
}
