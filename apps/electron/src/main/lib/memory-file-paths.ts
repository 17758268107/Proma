/**
 * 记忆文件路径解析与指纹工具（纯 fs，无 Electron 依赖，可单测）
 *
 * v0.21.67 符号链接语义：
 * - 记忆根目录本身可以是指向 Obsidian 库 / 同步盘的符号链接；
 * - 根内文件也可以是指向真实文件的链接，写入落在 realpath 解析后的真实目标上；
 * - 但任何链接的真实目标都不得逃逸出声明的根集合（以根的 realpath 为边界）。
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { MemoryFileFingerprint } from '../../types/memory'

export interface ResolvedMemoryFilePath {
  /** 声明根下的字面解析路径（读操作可直接使用） */
  resolvedPath: string
  /** realpath 解析后的真实目标路径（写操作必须落在这里） */
  realPath: string
}

/** realpath 解析（存在时）；不存在或解析失败时原样返回。 */
export function realpathIfExists(path: string): string {
  try {
    return existsSync(path) ? realpathSync(path) : path
  } catch {
    return path
  }
}

/**
 * 把相对路径限制在记忆根目录内，并解析真实写入目标。
 *
 * 与旧版 resolveAutoMemoryFilePath 的差别： containment 以根的 realpath
 * 为基准，因此「根目录本身是链接」与「根内文件是链接」都被允许，只要
 * 真实目标仍在根的真实目录之内。
 */
export function resolveMemoryFilePath(rootDir: string, relativePath: string): ResolvedMemoryFilePath {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new Error('相对路径不能为空')
  }
  if (isAbsolute(relativePath)) {
    throw new Error('禁止传入绝对路径')
  }
  const normalized = relativePath.replace(/\\/g, '/')
  const resolved = resolve(rootDir, normalized)
  const rel = relative(rootDir, resolved)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('非法路径：禁止访问记忆根目录外')
  }

  const rootReal = realpathIfExists(rootDir)
  // 对真实存在的最近祖先做 realpath 校验；不存在的尾段按字面拼回真实路径。
  let probe = resolved
  const tail: string[] = []
  while (probe !== rootDir && !existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    tail.unshift(basename(probe))
    probe = parent
  }
  let realPath = resolved
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe)
    const realRel = relative(rootReal, realProbe)
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('非法路径：禁止通过软链接逃逸记忆根目录')
    }
    realPath = tail.length > 0 ? join(realProbe, ...tail) : realProbe
  }
  return { resolvedPath: resolved, realPath }
}

/**
 * 判断记忆目录内一个条目的展示类型。普通文件/目录直接返回；
 * 符号链接跟随解析，但真实目标逃逸根目录（或链接失效）时跳过。
 * 递归深度由调用方限制，避免链接环。
 */
export function classifyMemoryEntry(absPath: string, rootRealDir: string): 'file' | 'directory' | undefined {
  try {
    const lst = lstatSync(absPath)
    if (lst.isFile()) return 'file'
    if (lst.isDirectory()) return 'directory'
    if (!lst.isSymbolicLink()) return undefined
    const real = realpathSync(absPath)
    const rel = relative(rootRealDir, real)
    if (rel.startsWith('..') || isAbsolute(rel)) return undefined
    const st = statSync(absPath)
    if (st.isFile()) return 'file'
    if (st.isDirectory()) return 'directory'
    return undefined
  } catch {
    return undefined
  }
}

/** 读取文件指纹（mtime + sha256）；文件不存在或不可读时返回 undefined。 */
export function getFileFingerprint(filePath: string): MemoryFileFingerprint | undefined {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return undefined
    const hash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    return { mtimeMs: st.mtimeMs, hash }
  } catch {
    return undefined
  }
}

export function fingerprintsEqual(a: MemoryFileFingerprint | undefined, b: MemoryFileFingerprint | undefined): boolean {
  if (!a || !b) return a === b
  return a.hash === b.hash && a.mtimeMs === b.mtimeMs
}