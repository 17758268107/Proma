import { describe, expect, test } from 'bun:test'
import type { PlanningGroup } from '@proma/shared'
import {
  DEFAULT_TODO_LIST_VIEW,
  buildTodoGroupView,
  isKnownTodoListView,
  isStaticTodoListView,
  mergeTodoListViewSelection,
  parseTodoGroupViewId,
  restoreTodoListViewSelection,
} from './planning-view-selection'

function group(id: string, name: string): PlanningGroup {
  return { id, scope: 'todo', name, sortOrder: 0, createdAt: 1, updatedAt: 1 }
}

const GROUPS = [group('g1', '工作'), group('g2', '生活')]

describe('清单视图选中项编解码', () => {
  test('Given 分组 ID When 构造并解析分组视图 Then 往返一致', () => {
    expect(buildTodoGroupView('g1')).toBe('group:g1')
    expect(parseTodoGroupViewId('group:g1')).toBe('g1')
    expect(parseTodoGroupViewId('today')).toBeUndefined()
    expect(parseTodoGroupViewId('group:')).toBeUndefined()
  })

  test('Given 视图值 When 判断有效性 Then 固定视图与现存分组都算有效', () => {
    expect(isStaticTodoListView('upcoming')).toBe(true)
    expect(isStaticTodoListView('group:g1')).toBe(false)
    expect(isKnownTodoListView('group:g2', GROUPS)).toBe(true)
    expect(isKnownTodoListView('group:g3', GROUPS)).toBe(false)
    expect(isKnownTodoListView(42, GROUPS)).toBe(false)
  })
})

describe('清单视图选中项恢复', () => {
  test('Given 持久化视图仍指向现存分组 When 恢复 Then 原样保留选中项', () => {
    expect(restoreTodoListViewSelection('group:g2', GROUPS)).toBe('group:g2')
    expect(restoreTodoListViewSelection('completed', GROUPS)).toBe('completed')
  })

  test('Given 分组已在其他窗口被删除 When 恢复 Then 回退到全部任务而不是停留在空视图', () => {
    expect(restoreTodoListViewSelection('group:g9', GROUPS)).toBe('all')
    expect(restoreTodoListViewSelection('group:g1', [])).toBe('all')
  })

  test('Given 首次进入没有持久化值 When 恢复 Then 使用默认视图', () => {
    expect(restoreTodoListViewSelection(undefined, GROUPS)).toBe(DEFAULT_TODO_LIST_VIEW)
    expect(restoreTodoListViewSelection(null, GROUPS)).toBe(DEFAULT_TODO_LIST_VIEW)
  })

  test('Given 持久化的是脏数据 When 恢复 Then 回退到全部任务', () => {
    expect(restoreTodoListViewSelection('nonsense', GROUPS)).toBe('all')
    expect(restoreTodoListViewSelection({}, GROUPS)).toBe('all')
  })
})

describe('清单视图选中项合并', () => {
  test('Given 外部入口写入仍然有效的视图 When 合并 Then 采纳新视图', () => {
    expect(mergeTodoListViewSelection('today', 'group:g1', GROUPS)).toBe('group:g1')
  })

  test('Given 外部入口写入已失效的分组视图 When 合并 Then 保留当前选中项', () => {
    expect(mergeTodoListViewSelection('group:g2', 'group:g9', GROUPS)).toBe('group:g2')
  })

  test('Given 外部入口写入空值 When 合并 Then 保留当前选中项', () => {
    expect(mergeTodoListViewSelection('all', undefined, GROUPS)).toBe('all')
  })
})
