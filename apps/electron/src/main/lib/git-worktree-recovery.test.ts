/**
 * 已删除 worktree 恢复的纯逻辑测试（v0.22.28）
 *
 * 覆盖：记录去重、上限裁剪、输入校验（缺失/相对路径/已存在/主仓库丢失）。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentDeletedWorktree } from '@proma/shared'
import {
  appendDeletedWorktree,
  DELETED_WORKTREES_LIMIT,
  validateRecoverInput,
} from './git-worktree-recovery'

function record(path: string, branch = 'feature/x', deletedAt = 1_000): AgentDeletedWorktree {
  return { path, mainRepoRoot: '/repo', branch, deletedAt }
}

describe('已删除记录追加', () => {
  test('Given 空历史 When 追加 Then 只有一条', () => {
    expect(appendDeletedWorktree(undefined, record('/wt/a'))).toEqual([record('/wt/a')])
  })

  test('Given 同路径重复 When 追加 Then 用最新记录替换且不重复', () => {
    const result = appendDeletedWorktree([record('/wt/a', 'old', 1), record('/wt/b', 'other', 2)], record('/wt/a', 'new', 9))
    expect(result).toHaveLength(2)
    expect(result[0]).toEqual(record('/wt/a', 'new', 9))
    expect(result[1]!.branch).toBe('other')
  })

  test('Given 超过上限 When 追加 Then 丢弃最旧记录', () => {
    let items: AgentDeletedWorktree[] = []
    for (let i = 0; i < DELETED_WORKTREES_LIMIT + 3; i += 1) {
      items = appendDeletedWorktree(items, record(`/wt/${i}`, 'b', i))
    }
    expect(items).toHaveLength(DELETED_WORKTREES_LIMIT)
    expect(items[0]!.path).toBe(`/wt/${DELETED_WORKTREES_LIMIT + 2}`)
    expect(items.some((item) => item.path === '/wt/0')).toBe(false)
  })
})

describe('恢复输入校验', () => {
  test('Given 无记录 When 校验 Then 拒绝', () => {
    expect(validateRecoverInput(undefined)).toContain('没有找到')
  })

  test('Given 相对路径 When 校验 Then 拒绝', () => {
    expect(validateRecoverInput(record('wt/relative'))).toContain('绝对路径')
  })

  test('Given 分支为空 When 校验 Then 拒绝', () => {
    expect(validateRecoverInput(record('/wt/a', '   '))).toContain('分支名')
  })

  test('Given 目录仍存在 When 校验 Then 提示无需恢复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proma-wt-'))
    try {
      expect(validateRecoverInput(record(dir))).toContain('已存在')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Given 主仓库丢失 When 校验 Then 拒绝并说明', () => {
    const missing = join(tmpdir(), 'proma-definitely-missing-repo-9f3a21')
    const result = validateRecoverInput({ path: '/wt/gone', mainRepoRoot: missing, branch: 'b', deletedAt: 1 })
    expect(result).toContain('主仓库目录已不存在')
  })
})
