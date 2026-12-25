/**
 * 分组右键管理（改名 / 排序 / 换色 / 删除）的纯函数集合。
 *
 * 侧栏分组项的右键菜单只负责交互，真正的状态变换集中在这里：
 * 便于单测，也保证「上移 / 下移」在 sortOrder 全为 0 的既有数据上依然可用。
 */

import type { PlanningGroup } from '@proma/shared'
import { PLANNING_GROUP_COLORS } from '@proma/shared'
import type { PlanningGroupColorOption } from '@proma/shared'

/** 分组配色：清单与日程共用 @proma/shared 的同一套色板（v0.23.32 刷新）。 */
export { PLANNING_GROUP_COLORS }
export type { PlanningGroupColorOption }

/** 按颜色值取中文色名；未识别的颜色返回 undefined。 */
export function getPlanningGroupColorLabel(color?: string | null): string | undefined {
  if (!color) return undefined
  return PLANNING_GROUP_COLORS.find((option) => option.value.toLowerCase() === color.toLowerCase())?.label
}

/** 上移 / 下移方向。 */
export type PlanningGroupMoveDirection = 'up' | 'down'

/** 一次排序调整后需要写回持久层的分组序号变化。 */
export interface PlanningGroupOrderChange {
  id: string
  sortOrder: number
}

/**
 * 展示顺序：先按 sortOrder，再保持入参顺序（入参来自 listPlanningGroups，已是持久层顺序）。
 * 不引入名称二次排序，避免与 SQL 的 NOCASE 规则产生偏差。
 */
export function sortPlanningGroups(groups: PlanningGroup[]): PlanningGroup[] {
  return [...groups].sort((left, right) => left.sortOrder - right.sortOrder)
}

/** 该分组当前方向上是否还能移动（用于右键菜单项置灰）。 */
export function canMovePlanningGroup(
  groups: PlanningGroup[],
  groupId: string,
  direction: PlanningGroupMoveDirection,
): boolean {
  const ordered = sortPlanningGroups(groups)
  const index = ordered.findIndex((group) => group.id === groupId)
  if (index < 0) return false
  return direction === 'up' ? index > 0 : index < ordered.length - 1
}

/**
 * 计算上移 / 下移后的序号变化。
 *
 * 与相邻分组交换位置后，按新的展示顺序重新编号 0..n-1，只返回序号确实改变的分组；
 * 这样即便既有数据全部是 sortOrder=0（新建分组未指定序号），移动依然生效。
 */
export function movePlanningGroupOrder(
  groups: PlanningGroup[],
  groupId: string,
  direction: PlanningGroupMoveDirection,
): PlanningGroupOrderChange[] {
  const ordered = sortPlanningGroups(groups)
  const index = ordered.findIndex((group) => group.id === groupId)
  if (index < 0) return []
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= ordered.length) return []

  const swapped = [...ordered]
  const moved = swapped[index]
  const neighbour = swapped[target]
  if (!moved || !neighbour) return []
  swapped[index] = neighbour
  swapped[target] = moved

  const changes: PlanningGroupOrderChange[] = []
  swapped.forEach((group, position) => {
    if (group.sortOrder !== position) changes.push({ id: group.id, sortOrder: position })
  })
  return changes
}

/** 把序号变化应用到本地分组列表，并返回按新顺序排列的结果。 */
export function applyPlanningGroupOrder(
  groups: PlanningGroup[],
  changes: PlanningGroupOrderChange[],
): PlanningGroup[] {
  if (changes.length === 0) return groups
  const changeById = new Map(changes.map((change) => [change.id, change.sortOrder]))
  const updated = groups.map((group) => {
    const sortOrder = changeById.get(group.id)
    return sortOrder === undefined || sortOrder === group.sortOrder ? group : { ...group, sortOrder }
  })
  return sortPlanningGroups(updated)
}

/** 本地改名：只替换名称，保留其余字段与引用。 */
export function renamePlanningGroupInList(
  groups: PlanningGroup[],
  groupId: string,
  name: string,
): PlanningGroup[] {
  const trimmed = name.trim()
  if (!trimmed) return groups
  return groups.map((group) => (group.id === groupId && group.name !== trimmed ? { ...group, name: trimmed } : group))
}

/** 本地换色：color 传 null 表示清除自定义颜色（回落到主题前景色）。 */
export function recolorPlanningGroupInList(
  groups: PlanningGroup[],
  groupId: string,
  color: string | null,
): PlanningGroup[] {
  return groups.map((group) => {
    if (group.id !== groupId) return group
    const nextColor = color?.trim() || undefined
    if (group.color === nextColor) return group
    return { ...group, color: nextColor }
  })
}
