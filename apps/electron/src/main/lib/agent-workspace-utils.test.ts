import { describe, expect, test } from 'bun:test'
import { mergeWorkspaceUpdates } from './agent-workspace-utils'
import type { AgentWorkspace } from '@proma/shared'

function makeWorkspace(overrides: Partial<AgentWorkspace> & { id: string }): AgentWorkspace {
  return {
    name: `项目 ${overrides.id}`,
    slug: `slug-${overrides.id}`,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

const existing = makeWorkspace({ id: 'ws-1' })
const others = [existing, makeWorkspace({ id: 'ws-2', name: '研发中台' })]

describe('项目元数据合并（v0.19.71 对齐）', () => {
  test('Given 项目 When 归档 Then 只切换归档标记，不刷新更新时间', () => {
    const updated = mergeWorkspaceUpdates(existing, { archived: true }, others)

    expect(updated.archived).toBe(true)
    expect(updated.name).toBe(existing.name)
    expect(updated.updatedAt).toBe(existing.updatedAt)
  })

  test('Given 已归档项目 When 取消归档 Then 标记清除且时间戳保持不变', () => {
    const archived = makeWorkspace({ id: 'ws-3', archived: true })
    const updated = mergeWorkspaceUpdates(archived, { archived: false }, [archived])

    expect(updated.archived).toBe(false)
    expect(updated.updatedAt).toBe(archived.updatedAt)
  })

  test('Given 未提供归档字段 When 合并 Then 保留原有归档状态', () => {
    const archived = makeWorkspace({ id: 'ws-4', archived: true })
    const updated = mergeWorkspaceUpdates(archived, { name: '新名字' }, [archived])

    expect(updated.name).toBe('新名字')
    expect(updated.archived).toBe(true)
    expect(updated.updatedAt).toBeGreaterThan(archived.updatedAt)
  })

  test('Given 改名输入带首尾空白 When 合并 Then 去掉空白后写入', () => {
    const updated = mergeWorkspaceUpdates(existing, { name: '  数据平台  ' }, others)

    expect(updated.name).toBe('数据平台')
  })

  test('Given 目标名称与自身相同 When 合并 Then 不算改名也不报错', () => {
    const updated = mergeWorkspaceUpdates(existing, { name: existing.name }, others)

    expect(updated.name).toBe(existing.name)
    expect(updated.updatedAt).toBe(existing.updatedAt)
  })

  test('Given 名称与其它项目冲突 When 改名 Then 抛出可读错误', () => {
    expect(() => mergeWorkspaceUpdates(existing, { name: '研发中台' }, others))
      .toThrow('项目名称「研发中台」已存在')
  })

  test('Given 只有空白的名称 When 合并 Then 不改名', () => {
    const updated = mergeWorkspaceUpdates(existing, { name: '   ' }, others)

    expect(updated.name).toBe(existing.name)
    expect(updated.updatedAt).toBe(existing.updatedAt)
  })

  test('Given 普通项目 When 标记为 Bot 工作区 Then 只写入 botWorkspace 标记', () => {
    const updated = mergeWorkspaceUpdates(existing, { botWorkspace: true }, others)

    expect(updated.botWorkspace).toBe(true)
    expect(updated.name).toBe(existing.name)
    expect(updated.updatedAt).toBe(existing.updatedAt)
  })

  test('Given 未提供 botWorkspace When 合并 Then 保留原有标记', () => {
    const botWorkspace = makeWorkspace({ id: 'ws-bot', botWorkspace: true })
    const updated = mergeWorkspaceUpdates(botWorkspace, { archived: true }, [botWorkspace])

    expect(updated.botWorkspace).toBe(true)
  })
})
