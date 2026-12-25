/**
 * 会话 PR 上下文解析测试（v0.22.28）
 */

import { describe, expect, test } from 'bun:test'
import { resolveSessionPrContext } from './SessionPrBadge'

interface SessionFixture {
  id: string
  workspaceId?: string
  activeWorktree?: { path: string; branch: string }
}
interface WorkspaceFixture {
  id: string
  projectRootPath?: string
}

const sessions: SessionFixture[] = [
  { id: 's1', workspaceId: 'w1' },
  { id: 's2', workspaceId: 'w1', activeWorktree: { path: '/wt/feature', branch: 'feature/x' } },
  { id: 's3', workspaceId: 'w2' },
  { id: 's4' },
]
const workspaces: WorkspaceFixture[] = [
  { id: 'w1', projectRootPath: '/repo/main' },
  { id: 'w2' },
]

describe('会话 PR 上下文解析', () => {
  test('Given 活动 worktree When 解析 Then 用 worktree 路径与分支', () => {
    expect(resolveSessionPrContext('s2', sessions, workspaces)).toEqual({
      repoPath: '/wt/feature',
      branch: 'feature/x',
    })
  })

  test('Given 无 worktree 但有项目根 When 解析 Then 回退项目根且不指定分支', () => {
    expect(resolveSessionPrContext('s1', sessions, workspaces)).toEqual({ repoPath: '/repo/main' })
  })

  test('Given 托管工作区（无项目根） When 解析 Then 返回 null', () => {
    expect(resolveSessionPrContext('s3', sessions, workspaces)).toBeNull()
  })

  test('Given 会话没有工作区 When 解析 Then 返回 null', () => {
    expect(resolveSessionPrContext('s4', sessions, workspaces)).toBeNull()
  })

  test('Given 未知会话 When 解析 Then 返回 null', () => {
    expect(resolveSessionPrContext('missing', sessions, workspaces)).toBeNull()
  })
})
