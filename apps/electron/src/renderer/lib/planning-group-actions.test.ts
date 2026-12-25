import { describe, expect, test } from 'bun:test'
import type { PlanningGroup } from '@proma/shared'
import { migratePlanningGroupColor } from '@proma/shared'
import {
  PLANNING_GROUP_COLORS,
  applyPlanningGroupOrder,
  canMovePlanningGroup,
  getPlanningGroupColorLabel,
  movePlanningGroupOrder,
  recolorPlanningGroupInList,
  renamePlanningGroupInList,
  sortPlanningGroups,
} from './planning-group-actions'

function group(id: string, name: string, sortOrder: number, color?: string): PlanningGroup {
  return { id, scope: 'todo', name, sortOrder, ...(color ? { color } : {}), createdAt: 1, updatedAt: 1 }
}

// 既有数据里新建分组不落 sortOrder，全部为 0，仅靠名称决定顺序。
const FLAT_GROUPS = [group('g1', '工作', 0), group('g2', '生活', 0), group('g3', '灵感', 0)]
const ORDERED_GROUPS = [group('g1', '工作', 0, '#5b6ee8'), group('g2', '生活', 1), group('g3', '灵感', 2)]

describe('分组右键排序', () => {
  test('Given 分组序号全为 0 When 下移首个分组 Then 重排序号使其落到第二位', () => {
    // g2 顺势占据 0 号位，无需写回；g1 落到 1，g3 顺延到 2，否则会退回原顺序。
    const changes = movePlanningGroupOrder(FLAT_GROUPS, 'g1', 'down')
    expect(changes).toEqual([{ id: 'g1', sortOrder: 1 }, { id: 'g3', sortOrder: 2 }])
    expect(applyPlanningGroupOrder(FLAT_GROUPS, changes).map((item) => item.id)).toEqual(['g2', 'g1', 'g3'])
  })

  test('Given 已有连续序号 When 上移末位分组 Then 与相邻分组交换位置', () => {
    const changes = movePlanningGroupOrder(ORDERED_GROUPS, 'g3', 'up')
    expect(changes).toEqual([{ id: 'g3', sortOrder: 1 }, { id: 'g2', sortOrder: 2 }])
    expect(applyPlanningGroupOrder(ORDERED_GROUPS, changes).map((item) => item.id)).toEqual(['g1', 'g3', 'g2'])
  })

  test('Given 分组已在首位 When 上移 Then 不产生写回变化', () => {
    expect(movePlanningGroupOrder(ORDERED_GROUPS, 'g1', 'up')).toEqual([])
    expect(canMovePlanningGroup(ORDERED_GROUPS, 'g1', 'up')).toBe(false)
    expect(canMovePlanningGroup(ORDERED_GROUPS, 'g1', 'down')).toBe(true)
  })

  test('Given 分组已在末位 When 下移 Then 不产生写回变化', () => {
    expect(movePlanningGroupOrder(ORDERED_GROUPS, 'g3', 'down')).toEqual([])
    expect(canMovePlanningGroup(ORDERED_GROUPS, 'g3', 'down')).toBe(false)
  })

  test('Given 分组不存在或列表为空 When 排序 Then 安全返回空变化', () => {
    expect(movePlanningGroupOrder(ORDERED_GROUPS, 'g-gone', 'up')).toEqual([])
    expect(movePlanningGroupOrder([], 'g1', 'up')).toEqual([])
    expect(canMovePlanningGroup([], 'g1', 'up')).toBe(false)
  })

  test('Given 没有序号变化 When 应用排序 Then 复用原数组引用', () => {
    expect(applyPlanningGroupOrder(ORDERED_GROUPS, [])).toBe(ORDERED_GROUPS)
  })

  test('Given 展示顺序 When 按 sortOrder 排序 Then 保持持久层的相对顺序', () => {
    const shuffled = [group('g3', '灵感', 2), group('g1', '工作', 0), group('g2', '生活', 1)]
    expect(sortPlanningGroups(shuffled).map((item) => item.id)).toEqual(['g1', 'g2', 'g3'])
    expect(ORDERED_GROUPS.every((item, index) => sortPlanningGroups(ORDERED_GROUPS)[index] === item)).toBe(true)
  })
})

describe('分组右键换色', () => {
  test('Given 调色板 When 检查配色 Then 与日程分组同色且色名不重复', () => {
    expect(PLANNING_GROUP_COLORS.map((option) => option.value)).toEqual(['#5b6ee8', '#7c5cbf', '#c2417a', '#d0563f', '#d99a2b', '#4f9d5d', '#2f9e9b', '#4a7fb5'])
    expect(new Set(PLANNING_GROUP_COLORS.map((option) => option.label)).size).toBe(PLANNING_GROUP_COLORS.length)
  })

  test('Given 已选中的颜色 When 取色名 Then 返回中文色名且大小写无关', () => {
    expect(getPlanningGroupColorLabel('#5b6ee8')).toBe('靛蓝')
    expect(getPlanningGroupColorLabel('#4f9d5d'.toUpperCase())).toBe('苔绿')
    expect(getPlanningGroupColorLabel(undefined)).toBeUndefined()
    expect(getPlanningGroupColorLabel('#123456')).toBeUndefined()
  })

  test('Given 分组已有颜色 When 本地换色 Then 只替换目标分组', () => {
    const updated = recolorPlanningGroupInList(ORDERED_GROUPS, 'g2', '#d0563f')
    expect(updated.find((item) => item.id === 'g2')?.color).toBe('#d0563f')
    expect(updated.find((item) => item.id === 'g1')?.color).toBe('#5b6ee8')
  })

  test('Given 分组已有颜色 When 传 null 恢复默认 Then 清除自定义颜色', () => {
    const updated = recolorPlanningGroupInList(ORDERED_GROUPS, 'g1', null)
    expect(updated.find((item) => item.id === 'g1')?.color).toBeUndefined()
  })

  test('Given 颜色未变化 When 本地换色 Then 复用原分组引用', () => {
    const updated = recolorPlanningGroupInList(ORDERED_GROUPS, 'g1', '#5b6ee8')
    expect(updated[0]).toBe(ORDERED_GROUPS[0])
  })
})

describe('分组配色自动迁移（v0.23.32）', () => {
  test('Given 旧 7 色 When 读取分组 Then 按色相迁移到新色板', () => {
    expect(migratePlanningGroupColor('#2563eb')).toBe('#5b6ee8')
    expect(migratePlanningGroupColor('#7c3aed')).toBe('#7c5cbf')
    expect(migratePlanningGroupColor('#db2777')).toBe('#c2417a')
    expect(migratePlanningGroupColor('#dc2626')).toBe('#d0563f')
    expect(migratePlanningGroupColor('#d97706')).toBe('#d99a2b')
    expect(migratePlanningGroupColor('#059669')).toBe('#4f9d5d')
    expect(migratePlanningGroupColor('#0891b2')).toBe('#2f9e9b')
  })

  test('Given 大小写与空白不一致的旧色 When 迁移 Then 同样命中新色板', () => {
    expect(migratePlanningGroupColor('  #059669  '.toUpperCase())).toBe('#4f9d5d')
  })

  test('Given 新色或未收录的自定义色 When 迁移 Then 原样保留保证幂等', () => {
    expect(migratePlanningGroupColor('#2f9e9b')).toBe('#2f9e9b')
    expect(migratePlanningGroupColor('#123456')).toBe('#123456')
    expect(migratePlanningGroupColor(undefined)).toBeUndefined()
    expect(migratePlanningGroupColor('   ')).toBeUndefined()
  })
})

describe('分组右键改名', () => {
  test('Given 新名称 When 本地改名 Then 只替换目标分组名称', () => {
    const updated = renamePlanningGroupInList(ORDERED_GROUPS, 'g1', '  工作项目  ')
    expect(updated.find((item) => item.id === 'g1')?.name).toBe('工作项目')
    expect(updated.find((item) => item.id === 'g2')?.name).toBe('生活')
  })

  test('Given 名称为空白或未变化 When 本地改名 Then 保持原数组不变', () => {
    expect(renamePlanningGroupInList(ORDERED_GROUPS, 'g1', '   ')).toBe(ORDERED_GROUPS)
    expect(renamePlanningGroupInList(ORDERED_GROUPS, 'g1', '工作').find((item) => item.id === 'g1')).toBe(ORDERED_GROUPS[0])
  })
})
