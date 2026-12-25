/**
 * 运行中切换 checkout 后的工具目录重定位（v0.23.62 对齐）。
 *
 * Pi 的内置文件与命令工具在每次运行开始时用固定 cwd 创建；`SelectWorktree` 校验通过后，
 * 同一轮的后续工具调用必须立刻落到新目录，而不是等到下一轮。
 * 这里只放纯函数：给定「本轮固定 cwd」与「当前 checkout」，决定参数怎么改写。
 */

import { isAbsolute, resolve } from 'node:path'

/** 需要按当前 checkout 重定位相对路径的 Pi 内置文件工具。 */
const PATH_TOOL_NAMES = new Set(['read', 'edit', 'write', 'grep', 'find', 'ls'])

/** 未显式给路径时也默认落在工作目录的检索类工具。 */
const DIRECTORY_DEFAULT_TOOLS = new Set(['ls', 'grep', 'find'])

function normalizeForCompare(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, '') : path
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** 两个路径是否指向同一目录（Windows 下大小写与尾部分隔符不敏感）。 */
export function isSameDirectory(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

export interface ToolInputRebindOptions {
  /** 本轮创建工具定义时固定的 cwd。 */
  runCwd: string
  /** 当前会话已校验的 checkout 目录；未切换时返回 undefined。 */
  getCheckoutCwd: () => string | undefined
}

/** 把文件工具的相对路径改写到当前 checkout；无需改写时原样返回入参对象。 */
export function rebindToolInputToCheckout(
  toolName: string,
  input: Record<string, unknown>,
  options: ToolInputRebindOptions,
): Record<string, unknown> {
  if (!PATH_TOOL_NAMES.has(toolName)) return input

  const checkout = options.getCheckoutCwd()
  if (!checkout || isSameDirectory(checkout, options.runCwd)) return input

  const path = input.path
  if (typeof path === 'string' && path.trim()) {
    // 绝对路径已由权限层校验，不擅自搬动模型的显式选择。
    if (isAbsolute(path)) return input
    return { ...input, path: resolve(checkout, path) }
  }

  // 检索类工具省略 path 时默认落在固定 cwd，这里改指当前 checkout。
  if (DIRECTORY_DEFAULT_TOOLS.has(toolName)) return { ...input, path: checkout }
  return input
}

/**
 * 命令工具的实际 spawn 目录改写。
 * 只有当 spawn 目录仍是本轮固定 cwd（即模型没有显式指定别的目录）时才切换。
 */
export function rebindSpawnCwdToCheckout(
  spawnedCwd: string,
  options: ToolInputRebindOptions,
): string {
  if (!isSameDirectory(spawnedCwd, options.runCwd)) return spawnedCwd
  const checkout = options.getCheckoutCwd()
  return checkout && !isSameDirectory(checkout, options.runCwd) ? checkout : spawnedCwd
}
