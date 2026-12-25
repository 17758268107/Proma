/**
 * 安全删除工具
 *
 * 删除文件树时不跟随符号链接与 reparse points（Windows junction）：只移除链接本身，
 * 其目标保持原样。直接对包含链接的目录调用 `rmSync(recursive)` 会因遍历 reparse
 * points 在 Windows 上失败（v0.22.28 对齐）。
 */

import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/** 递归遍历的最大深度，避免异常目录结构造成栈溢出。 */
const MAX_TRAVERSAL_DEPTH = 64

/** 安全删除结果 */
export interface SafeRemoveResult {
  /** 目标（含链接本身）是否已不存在 */
  removed: boolean
  /** 已删除的条目数，包含被移除的链接自身 */
  deletedCount: number
}

/** 路径是否仍然存在（用 lstat 判断，断链的符号链接也算存在）。 */
function pathStillExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * 删除文件或目录，不遍历符号链接 / reparse points。
 *
 * 目录按后序处理：先删子项（链接只删链接自身），再删空目录。
 * 目标不存在时视为已完成，不抛错。
 *
 * @param path - 待删除的绝对路径
 * @returns 删除结果；`removed` 为 false 表示仍有残留（权限或占用）
 */
export function removePathWithoutFollowingLinks(path: string): SafeRemoveResult {
  let deletedCount = 0

  const removeEntry = (target: string, depth: number): void => {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(target)
    } catch {
      return // 已被删除或不存在
    }

    if (stat.isSymbolicLink()) {
      // 链接（含 Windows junction / mount point）只移除链接自身，绝不触碰目标内容。
      unlinkSync(target)
      deletedCount++
      return
    }

    if (stat.isDirectory()) {
      if (depth >= MAX_TRAVERSAL_DEPTH) {
        throw new Error(`目录层级超过 ${MAX_TRAVERSAL_DEPTH} 层，已中止删除：${target}`)
      }
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        const childPath = join(target, entry.name)
        if (entry.isSymbolicLink()) {
          unlinkSync(childPath)
          deletedCount++
          continue
        }
        removeEntry(childPath, depth + 1)
      }
      rmdirSync(target)
      deletedCount++
      return
    }

    unlinkSync(target)
    deletedCount++
  }

  removeEntry(path, 0)
  return { removed: !pathStillExists(path), deletedCount }
}
