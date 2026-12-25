/**
 * Pi session artifact 路径解析
 *
 * 背景：Proma 数据目录可由 PROMA_CONFIG_DIR 整体搬家（例如从 C:\\Users\\...\\.proma
 * 迁到 D:\\.proma），但会话索引里的 piSessionFile 是写入当时的绝对路径，迁移后仍指向
 * 已不存在的旧目录，导致回退/分叉的 existsSync 守卫失败。
 *
 * 这里只做一件事：旧路径不存在时，尝试当前配置目录 sessions/ 下的**同名**文件；
 * 不做标题/时间模糊匹配，也不搜盘，避免把 artifact 认错成另一棵 Pi tree。
 */

import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { getSdkConfigDir } from './config-paths'

/** 已提示过的重定位（按旧路径去重），避免同一路径在每次读取时刷屏。 */
const loggedRelocations = new Set<string>()

/**
 * 回填 Pi session artifact 路径。
 *
 * - 空值原样返回；
 * - 原路径仍存在时原样返回，绝不改动有效路径；
 * - 原路径失效且当前 sessions/ 下存在同名文件时返回新路径；
 * - 否则返回原路径，让调用方保持既有的报错语义。
 */
export function resolvePiSessionFile(storedPath: string | undefined): string | undefined {
  if (!storedPath) return storedPath
  if (existsSync(storedPath)) return storedPath

  const candidate = join(getSdkConfigDir(), 'sessions', basename(storedPath))
  if (existsSync(candidate)) {
    if (!loggedRelocations.has(storedPath)) {
      loggedRelocations.add(storedPath)
      console.warn(`[Agent 会话] Pi session artifact 已按同名文件回填: ${storedPath} → ${candidate}`)
    }
    return candidate
  }

  return storedPath
}
