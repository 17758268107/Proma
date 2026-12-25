/**
 * 文件路径解析缓存（v0.22.0 流式闪烁修复）
 *
 * 模型自由文本里的路径候选要先经主进程确认「存在且落在会话授权范围内」，才能升级成可点击
 * chip。流式输出会让同一批路径每帧重新渲染：如果每次都重发 IPC 并把状态重置回原始 Markdown，
 * chip 就会反复消失重现，视觉上不停闪烁。这里把「按 key 去重 + 在途合并」收拢成可注入的
 * 独立模块，组件侧只保留「同一 key 不重置」这一条规则。
 */

import type { FileAccessOptions, ResolvedFileUrl } from '@proma/shared'

export interface FileResolutionCacheEntry {
  exists: boolean
  resolvedPath?: string
}

/** 可注入的解析函数：默认走主进程 IPC，测试里换成假实现。 */
export type FilePathResolver = (
  filePath: string,
  access: FileAccessOptions,
) => Promise<(ResolvedFileUrl & { resolvedPath?: string }) | null>

/** 缓存键：会话授权上下文 + 路径 + 候选根，任一不同都不得复用。 */
export function existsCacheKey(filePath: string, bases: string[], sessionId?: string): string {
  return `${sessionId ?? ''}\0${filePath}\0${bases.join('\0')}`
}

export interface FileResolutionCache {
  /** 已有的解析结果；未解析过时为 undefined。 */
  peek: (filePath: string, bases: string[], sessionId?: string) => FileResolutionCacheEntry | undefined
  /** 解析路径：命中缓存直接返回，同一 key 的并发请求合并为一次。 */
  resolve: (filePath: string, bases: string[], sessionId?: string) => Promise<FileResolutionCacheEntry>
  /** 清空缓存（仅测试使用）。 */
  clear: () => void
}

export function createFileResolutionCache(resolver: FilePathResolver): FileResolutionCache {
  const entries = new Map<string, FileResolutionCacheEntry>()
  const inFlight = new Map<string, Promise<FileResolutionCacheEntry>>()

  function resolve(filePath: string, bases: string[], sessionId?: string): Promise<FileResolutionCacheEntry> {
    const key = existsCacheKey(filePath, bases, sessionId)
    const cached = entries.get(key)
    if (cached) return Promise.resolve(cached)
    const pending = inFlight.get(key)
    if (pending) return pending

    const request = resolver(filePath, {
      sessionId,
      candidateBasePaths: bases.length > 0 ? bases : undefined,
    }).then((resolved) => {
      const entry: FileResolutionCacheEntry = {
        exists: resolved !== null,
        ...(resolved?.resolvedPath ? { resolvedPath: resolved.resolvedPath } : {}),
      }
      entries.set(key, entry)
      return entry
    }).finally(() => {
      inFlight.delete(key)
    })
    inFlight.set(key, request)
    return request
  }

  return {
    peek: (filePath, bases, sessionId) => entries.get(existsCacheKey(filePath, bases, sessionId)),
    resolve,
    clear: () => {
      entries.clear()
      inFlight.clear()
    },
  }
}

/** 渲染进程共享的默认缓存：解析走主进程 IPC。 */
export const filePathResolutionCache = createFileResolutionCache((filePath, access) =>
  window.electronAPI.resolveFilePath(filePath, access),
)

/** 既有调用点使用的解析入口。 */
export function resolveFilePathEntry(
  filePath: string,
  bases: string[],
  sessionId?: string,
): Promise<FileResolutionCacheEntry> {
  return filePathResolutionCache.resolve(filePath, bases, sessionId)
}
