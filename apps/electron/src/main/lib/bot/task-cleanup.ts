/**
 * Bot 任务清理并发锁（Stage D 强行移植 · D4）
 *
 * 官方 `task-cleanup.ts`：给"同一任务根目录同一时刻只跑一个清理"提供内存闸
 * （purge 期间新请求直接抛错），并判定哪些任务命中清理范围
 * （按例行 planId，或按"已归档 + 早于 before + 终态且无运行中执行者"）。
 * 只做纯判断 + 内存闸，无 D5/D6/D7 依赖。
 */

import type { BotTask } from '../../../types/bot/task'
import { isTerminal } from './task-core'

/** 清理范围：按例行计划裁剪，或裁剪"早于 before 的已归档终态任务"。 */
export type PurgeScope = { plan: string } | { before: number }

export function purgeMatches(task: BotTask, scope: PurgeScope): boolean {
  if ('plan' in scope) return task.routine?.planId === scope.plan
  return (
    !!task.archivedAt &&
    Date.parse(task.archivedAt) < scope.before &&
    isTerminal(task.status) &&
    !task.subagents.some((agent) => agent.status === 'running')
  )
}

const purges = new Map<string, Promise<void>>()

/** 当前任务根目录是否正在清理（有在跑的 purge）。 */
export function currentPurge(root: string): Promise<void> | undefined {
  return purges.get(root)
}

/** 持清理闸执行 work；同根目录并发时抛错。work 可返回 Promise。 */
export function withPurgeLock(root: string, work: () => Promise<void> | void): Promise<void> | undefined {
  if (purges.has(root)) throw new Error('任务正在清理。')
  const gate = Promise.withResolvers<void>()
  purges.set(root, gate.promise)
  const release = (): void => {
    purges.delete(root)
    gate.resolve()
  }
  let pending: Promise<void> | undefined
  try {
    const result = work()
    pending = result instanceof Promise ? result : undefined
  } catch (error) {
    release()
    throw error
  }
  if (pending) return pending.finally(release)
  release()
  return undefined
}
