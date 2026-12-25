/**
 * 已删除 worktree 的恢复（v0.22.28）
 *
 * 会话曾检出的 worktree 被用户或外部工具删除后，目录本身还能按原名重建：
 * `git worktree add <path> <branch>`。分支已不存在时给出明确原因，不做猜测。
 *
 * 恢复只在主进程执行，且要求会话此前真实检出过该路径（由调用方提供记录）。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { AgentDeletedWorktree, RecoverWorktreeResult } from '@proma/shared'

const execFileAsync = promisify(execFile)

/** 单个会话保留的已删除 worktree 记录上限 */
export const DELETED_WORKTREES_LIMIT = 10

export type { RecoverWorktreeResult }

/**
 * 追加一条已删除记录：按路径去重（保留最新时间），超出上限时丢弃最旧的。
 * 纯函数，便于单测。
 */
export function appendDeletedWorktree(
  existing: readonly AgentDeletedWorktree[] | undefined,
  record: AgentDeletedWorktree,
): AgentDeletedWorktree[] {
  const withoutSame = (existing ?? []).filter((item) => item.path !== record.path)
  const next = [record, ...withoutSame]
  return next.length > DELETED_WORKTREES_LIMIT ? next.slice(0, DELETED_WORKTREES_LIMIT) : next
}

/** 校验恢复请求的输入；返回 null 表示通过，否则返回错误原因。 */
export function validateRecoverInput(record: AgentDeletedWorktree | undefined): string | null {
  if (!record) return '没有找到该 worktree 的检出记录。'
  if (!isAbsolute(record.path)) return 'worktree 路径不是绝对路径，无法恢复。'
  if (!record.branch.trim()) return '缺少分支名，无法恢复 worktree。'
  if (existsSync(record.path)) return '该目录已存在，无需恢复。'
  if (!existsSync(record.mainRepoRoot)) return `主仓库目录已不存在：${record.mainRepoRoot}`
  return null
}

/**
 * 重建 worktree 目录。
 * 先直接 `git worktree add <path> <branch>`；若 Git 提示该分支不存在，
 * 再尝试基于远端同名分支建立（`origin/<branch>`）。都不行则返回明确错误。
 */
export async function recoverWorktree(record: AgentDeletedWorktree): Promise<RecoverWorktreeResult> {
  const invalid = validateRecoverInput(record)
  if (invalid) return { ok: false, error: invalid }

  const worktreePath = resolve(record.path)
  const attempts: string[][] = [
    ['worktree', 'add', worktreePath, record.branch],
    ['worktree', 'add', worktreePath, `origin/${record.branch}`],
  ]
  const failures: string[] = []
  for (const args of attempts) {
    try {
      await execFileAsync('git', args, { cwd: record.mainRepoRoot, timeout: 30_000 })
      return { ok: true, path: worktreePath }
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }
  console.error('[worktree 恢复] 失败:', failures.join(' | '))
  return {
    ok: false,
    error: `无法重建 worktree（分支 ${record.branch} 可能已被删除）：${failures[failures.length - 1] ?? '未知原因'}`,
  }
}
