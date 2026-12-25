import { describe, expect, test } from 'bun:test'
import type { PlanningGroup } from '@proma/shared'
import {
  QUICK_CAPTURE_NO_GROUP,
  QUICK_CAPTURE_TITLE_MAX,
  buildQuickCaptureTodoInput,
  describeQuickCaptureBatch,
  mergeRecentCaptureGroupIds,
  resolveQuickCaptureGroupId,
  restoreRecentCaptureGroupIds,
} from './quick-capture'
import { DEFAULT_SHORTCUTS } from './shortcut-defaults'

function group(id: string, name: string, sortOrder = 0): PlanningGroup {
  return { id, scope: 'todo', name, sortOrder, createdAt: 1, updatedAt: 1 }
}

describe('清单快速捕获草稿归一化', () => {
  test('Given 条目文本与目标清单 When 归一化草稿 Then 生成写入该清单的 CreateTodoInput', () => {
    const input = buildQuickCaptureTodoInput({ text: '  整理季度报销  ', groupId: 'group-a', dueAt: 1_700_000_000_000 })
    expect(input).toEqual({ title: '整理季度报销', groupId: 'group-a', dueAt: 1_700_000_000_000 })
  })

  test('Given 只写了文本 When 归一化草稿 Then 不分组且不携带提醒时间', () => {
    const input = buildQuickCaptureTodoInput({ text: '买咖啡豆', groupId: QUICK_CAPTURE_NO_GROUP })
    expect(input).toEqual({ title: '买咖啡豆' })
    expect(input?.groupId).toBeUndefined()
    expect(input?.dueAt).toBeUndefined()
  })

  test('Given 文本为空或纯空白 When 归一化草稿 Then 返回 null 交给 UI 提示', () => {
    expect(buildQuickCaptureTodoInput({ text: '', groupId: 'group-a' })).toBeNull()
    expect(buildQuickCaptureTodoInput({ text: '   \n  ', groupId: 'group-a' })).toBeNull()
  })

  test('Given 文本超过 500 字 When 归一化草稿 Then 返回 null 避免主进程拒绝', () => {
    expect(buildQuickCaptureTodoInput({ text: '字'.repeat(QUICK_CAPTURE_TITLE_MAX + 1), groupId: 'group-a' })).toBeNull()
    expect(buildQuickCaptureTodoInput({ text: '字'.repeat(QUICK_CAPTURE_TITLE_MAX), groupId: 'group-a' })?.title.length).toBe(QUICK_CAPTURE_TITLE_MAX)
  })

  test('Given 提醒时间非法（0 或 NaN）When 归一化草稿 Then 忽略提醒时间而不是写坏数据', () => {
    expect(buildQuickCaptureTodoInput({ text: '内容', groupId: QUICK_CAPTURE_NO_GROUP, dueAt: 0 })?.dueAt).toBeUndefined()
    expect(buildQuickCaptureTodoInput({ text: '内容', groupId: QUICK_CAPTURE_NO_GROUP, dueAt: Number.NaN })?.dueAt).toBeUndefined()
  })
})

describe('清单快速捕获目标清单解析', () => {
  test('Given 当前处于某分组视图 When 解析默认目标清单 Then 优先落在该分组', () => {
    const groups = [group('group-a', '工作'), group('group-b', '生活')]
    expect(resolveQuickCaptureGroupId({ currentView: 'group:group-b', groups, recentGroupIds: ['group-a'] })).toBe('group-b')
  })

  test('Given 当前是固定视图 When 解析默认目标清单 Then 采用最近使用的清单', () => {
    const groups = [group('group-a', '工作'), group('group-b', '生活')]
    expect(resolveQuickCaptureGroupId({ currentView: 'today', groups, recentGroupIds: ['group-b', 'group-a'] })).toBe('group-b')
  })

  test('Given 最近使用的分组已被删除 When 解析默认目标清单 Then 跳过失效项', () => {
    const groups = [group('group-a', '工作')]
    expect(resolveQuickCaptureGroupId({ currentView: null, groups, recentGroupIds: ['group-gone', 'group-a'] })).toBe('group-a')
  })

  test('Given 没有任何可用清单 When 解析默认目标清单 Then 回落到不分组', () => {
    expect(resolveQuickCaptureGroupId({ currentView: 'group:group-gone', groups: [], recentGroupIds: [] })).toBe(QUICK_CAPTURE_NO_GROUP)
  })
})

describe('清单快速捕获最近使用集合', () => {
  test('Given 连续捕获同一清单 When 合并最近使用集合 Then 去重并置顶', () => {
    expect(mergeRecentCaptureGroupIds(['group-a', 'group-b'], 'group-b')).toEqual(['group-b', 'group-a'])
  })

  test('Given 最近使用集合已满 When 合并新清单 Then 只保留上限内的最新项', () => {
    const recent = ['g1', 'g2', 'g3', 'g4', 'g5']
    expect(mergeRecentCaptureGroupIds(recent, 'g6', 5)).toEqual(['g6', 'g1', 'g2', 'g3', 'g4'])
  })

  test('Given 捕获到不分组 When 合并最近使用集合 Then 集合保持不变', () => {
    expect(mergeRecentCaptureGroupIds(['group-a'], QUICK_CAPTURE_NO_GROUP)).toEqual(['group-a'])
  })

  test('Given 集合里有被删除的分组 When 恢复集合 Then 过滤失效项并保持新旧顺序', () => {
    const groups = [group('group-a', '工作'), group('group-c', '灵感')]
    expect(restoreRecentCaptureGroupIds(['group-c', 'group-gone', 'group-a'], groups)).toEqual(['group-c', 'group-a'])
  })

  test('Given 本会话已捕获若干条 When 生成提示文案 Then 数量与中文单复数一致', () => {
    expect(describeQuickCaptureBatch(0)).toBe('')
    expect(describeQuickCaptureBatch(1)).toBe('已捕获 1 项')
    expect(describeQuickCaptureBatch(4)).toBe('已捕获 4 项')
  })
})

describe('清单快速捕获快捷键定义', () => {
  test('Given v0.22.0 快速捕获 When 检查默认绑定 Then 使用 Cmd/Ctrl+Shift+T 且属于应用级', () => {
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'open-quick-capture')).toMatchObject({
      defaultMac: 'Cmd+Shift+T',
      defaultWin: 'Ctrl+Shift+T',
      category: 'app',
    })
  })

  test('Given 新增 open-quick-capture When 检查全部默认绑定 Then 不与其他快捷键冲突', () => {
    const capture = DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'open-quick-capture')
    expect(capture).toBeDefined()
    const others = DEFAULT_SHORTCUTS.filter((shortcut) => shortcut.id !== 'open-quick-capture')
    expect(others.some((shortcut) => shortcut.defaultMac === capture?.defaultMac)).toBe(false)
    expect(others.some((shortcut) => shortcut.defaultWin === capture?.defaultWin)).toBe(false)
  })

  test('Given 每个快捷键定义 When 检查标识与文案 Then ID 唯一且名称描述非空', () => {
    const ids = DEFAULT_SHORTCUTS.map((shortcut) => shortcut.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(DEFAULT_SHORTCUTS.every((shortcut) => shortcut.name.length > 0 && shortcut.description.length > 0)).toBe(true)
  })
})
