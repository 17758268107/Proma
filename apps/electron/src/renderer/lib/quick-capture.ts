/**
 * 清单全局快速捕获（v0.22.0）的纯逻辑。
 *
 * 捕获面板只负责浮层交互；草稿校验、目标清单解析与「最近使用清单」集合的
 * 合并 / 恢复都在这里完成，保证可单测且不依赖 React 生命周期。
 */

import type { CreateTodoInput, PlanningGroup } from '@proma/shared'
import { parseTodoGroupViewId } from './planning-view-selection'
import type { TodoListView } from './todo-view'

/** 目标清单选择器中「不分组」的哨兵值。 */
export const QUICK_CAPTURE_NO_GROUP = '__none__'

/** 与主进程 isPlanningTitle 对齐的标题长度上限。 */
export const QUICK_CAPTURE_TITLE_MAX = 500

/** 最近使用清单集合的容量上限。 */
export const QUICK_CAPTURE_RECENT_MAX = 5

/** 捕获草稿：条目文本 + 目标清单 + 可选提醒时间。 */
export interface QuickCaptureDraft {
  /** 条目文本（原始输入，未 trim）。 */
  text: string
  /** 目标清单 ID；`QUICK_CAPTURE_NO_GROUP` 表示不分组。 */
  groupId: string
  /** 可选提醒时间（毫秒时间戳）；缺省时条目不携带提醒。 */
  dueAt?: number
}

/**
 * 把草稿归一化为可直接写入持久层的 CreateTodoInput。
 * 文本为空、纯空白或超长时返回 null，由 UI 侧提示而不是静默丢弃。
 */
export function buildQuickCaptureTodoInput(draft: QuickCaptureDraft): CreateTodoInput | null {
  const title = draft.text.trim()
  if (!title || title.length > QUICK_CAPTURE_TITLE_MAX) return null
  const groupId = draft.groupId && draft.groupId !== QUICK_CAPTURE_NO_GROUP ? draft.groupId : undefined
  const dueAt = typeof draft.dueAt === 'number' && Number.isFinite(draft.dueAt) && draft.dueAt > 0 ? draft.dueAt : undefined
  return {
    title,
    ...(groupId ? { groupId } : {}),
    ...(dueAt !== undefined ? { dueAt } : {}),
  }
}

/** 解析面板打开时默认落到的清单所需的输入。 */
export interface QuickCaptureTargetInput {
  /** 当前 Todo 视图；处于分组视图时优先落在该分组。 */
  currentView?: TodoListView | null
  /** 现存分组（持久层顺序）。 */
  groups: PlanningGroup[]
  /** 最近使用的清单集合，越靠前越新。 */
  recentGroupIds?: readonly string[]
}

/**
 * 目标清单解析优先级：当前分组视图 → 最近使用的清单 → 不分组。
 * 分组被删除后自动跳过，不会把条目写进不存在的清单。
 */
export function resolveQuickCaptureGroupId(input: QuickCaptureTargetInput): string {
  const existing = new Set(input.groups.map((group) => group.id))
  const viewGroupId = parseTodoGroupViewId(input.currentView)
  if (viewGroupId && existing.has(viewGroupId)) return viewGroupId
  for (const groupId of input.recentGroupIds ?? []) {
    if (existing.has(groupId)) return groupId
  }
  return QUICK_CAPTURE_NO_GROUP
}

/**
 * 把本次捕获使用的清单合并进「最近使用」集合：
 * 去重、置顶、限量；「不分组」不进入集合，避免污染候选清单。
 */
export function mergeRecentCaptureGroupIds(
  recent: readonly string[],
  groupId: string,
  limit: number = QUICK_CAPTURE_RECENT_MAX,
): string[] {
  if (!groupId || groupId === QUICK_CAPTURE_NO_GROUP) return [...recent]
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : QUICK_CAPTURE_RECENT_MAX
  return [groupId, ...recent.filter((id) => id !== groupId)].slice(0, safeLimit)
}

/** 恢复「最近使用」集合：剔除已被删除的分组，保持原有新旧顺序。 */
export function restoreRecentCaptureGroupIds(
  recent: readonly string[],
  groups: PlanningGroup[],
): string[] {
  const existing = new Set(groups.map((group) => group.id))
  return recent.filter((id) => existing.has(id))
}

/** 提交成功后要写入本地 Todo 列表的提示文案。 */
export function describeQuickCaptureBatch(count: number): string {
  if (count <= 0) return ''
  return count === 1 ? '已捕获 1 项' : `已捕获 ${count} 项`
}
