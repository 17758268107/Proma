import { describe, expect, test } from 'bun:test'
import { groupArchivedAgentSessionsByProject } from './agent-session-list'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'

const workspace: AgentWorkspace = {
  id: 'ws-a',
  name: '研发项目',
  slug: 'ws-a',
  createdAt: 1,
  updatedAt: 1,
}

function makeSession(overrides: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta {
  return {
    title: `会话 ${overrides.id}`,
    workspaceId: 'ws-a',
    createdAt: 1,
    updatedAt: 1,
    archived: true,
    ...overrides,
  }
}

describe('归档会话按项目分组（v0.21.67 对齐）', () => {
  test('Given 未接管的定时任务会话 When 分组 Then 归入「定时任务」组', () => {
    const groups = groupArchivedAgentSessionsByProject({
      sessions: [makeSession({ id: 'auto-1', sourceAutomationId: 'automation-1' })],
      workspaces: [workspace],
    })

    expect(groups.map((group) => group.kind)).toEqual(['automation'])
    expect(groups[0]?.sessions.map((session) => session.id)).toEqual(['auto-1'])
  })

  test('Given 已被用户接管的定时任务会话 When 分组 Then 回到所属项目组', () => {
    const groups = groupArchivedAgentSessionsByProject({
      sessions: [makeSession({ id: 'auto-2', sourceAutomationId: 'automation-1', automationGraduated: true })],
      workspaces: [workspace],
    })

    expect(groups.map((group) => group.kind)).toEqual(['workspace'])
    expect(groups[0]?.label).toBe('研发项目')
    expect(groups[0]?.sessions.map((session) => session.id)).toEqual(['auto-2'])
  })

  test('Given 接管与未接管会话同时存在 When 分组 Then 各自归属互不串扰', () => {
    const groups = groupArchivedAgentSessionsByProject({
      sessions: [
        makeSession({ id: 'auto-3', sourceAutomationId: 'automation-1' }),
        makeSession({ id: 'auto-4', sourceAutomationId: 'automation-1', automationGraduated: true }),
      ],
      workspaces: [workspace],
    })

    const workspaceGroup = groups.find((group) => group.kind === 'workspace')
    const automationGroup = groups.find((group) => group.kind === 'automation')
    expect(workspaceGroup?.sessions.map((session) => session.id)).toEqual(['auto-4'])
    expect(automationGroup?.sessions.map((session) => session.id)).toEqual(['auto-3'])
  })

  test('Given 无所属项目的归档会话 When 分组 Then 进入未归属项目组', () => {
    const groups = groupArchivedAgentSessionsByProject({
      sessions: [makeSession({ id: 'orphan', workspaceId: undefined })],
      workspaces: [workspace],
    })

    expect(groups.map((group) => group.kind)).toEqual(['unassigned'])
  })

  test('Given 未归档会话或草稿 When 分组 Then 不出现在归档列表中', () => {
    const groups = groupArchivedAgentSessionsByProject({
      sessions: [
        makeSession({ id: 'active', archived: false }),
        makeSession({ id: 'draft', isDraft: true }),
        makeSession({ id: 'excluded' }),
      ],
      workspaces: [workspace],
      excludedSessionIds: new Set(['excluded']),
    })

    expect(groups).toHaveLength(0)
  })
})
