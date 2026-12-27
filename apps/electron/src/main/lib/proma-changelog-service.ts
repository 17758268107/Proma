/**
 * Proma 公开更新日志服务
 *
 * 从官方公开更新日志接口获取与官网一致的正式发布说明，供「设置 → 关于 → 版本历史」展示。
 * 带内存缓存、请求超时与字段宽松校验；网络不可用时抛出中文错误，交由 UI 呈现失败态。
 */

import type {
  PromaChangelogEntry,
  PromaChangelogListOptions,
  PromaChangelogPage,
} from '@proma/shared'

/** 官方公开更新日志接口地址 */
const CHANGELOG_API_URL = 'https://api.proma.cool/api/v1/changelogs'

/** 默认与最大返回条数（接口上限 50） */
const DEFAULT_LIMIT = 5
const MAX_LIMIT = 50

/** 请求超时（毫秒） */
const REQUEST_TIMEOUT_MS = 10_000

/** 缓存有效期（30 分钟） */
const CACHE_TTL = 30 * 60 * 1000

/** 按 limit + cursor 组合缓存分页结果 */
const changelogCache = new Map<string, { data: PromaChangelogPage; timestamp: number }>()

/** 接口返回的原始条目（字段先按 unknown 接收，再逐个校验） */
interface RawChangelogItem {
  id?: unknown
  version?: unknown
  title?: unknown
  content?: unknown
  publishedAt?: unknown
}

/** 接口返回的原始分页体 */
interface RawChangelogResponse {
  changelogs?: unknown
  nextCursor?: unknown
}

/**
 * 校验并归一化单条更新日志。
 *
 * @returns 合法条目；关键字段缺失或类型不符时返回 null 并跳过。
 */
function normalizeChangelogEntry(raw: RawChangelogItem): PromaChangelogEntry | null {
  const { id, version, title, content, publishedAt } = raw
  if (typeof id !== 'string' || id.length === 0) return null
  if (typeof version !== 'string' || version.length === 0) return null
  if (typeof content !== 'string' || content.length === 0) return null

  return {
    id,
    version,
    title: typeof title === 'string' && title.length > 0 ? title : `${version} 更新`,
    content,
    publishedAt: typeof publishedAt === 'string' ? publishedAt : '',
  }
}

/** 当前应用版本缓存（非 Electron 环境下为空字符串） */
let cachedAppVersion: string | undefined

/**
 * 以运行时方式读取当前应用版本。
 *
 * 不静态 `import { app } from 'electron'`，避免测试（bun test）在纯 Node 环境
 * 解析 electron 包时抛出命名导出缺失错误；读取失败时返回空串，调用方跳过过滤。
 */
function getCurrentAppVersion(): string {
  if (cachedAppVersion !== undefined) return cachedAppVersion
  try {
    const electron = require('electron') as { app?: { getVersion?: () => string } }
    cachedAppVersion = typeof electron?.app?.getVersion === 'function' ? electron.app.getVersion() : ''
  } catch {
    cachedAppVersion = ''
  }
  return cachedAppVersion
}

/** 把 `v0.25.52` / `0.25.52` 这类版本号拆成数字段数组，缺失段按 0 处理 */
function parseVersionParts(version: string): number[] {
  return version
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

/**
 * 判断日志条目版本是否不高于当前应用版本（逐段数值比较）。
 *
 * 官方更新日志接口可能提前发布官网尚未上线的新版本条目（如官网上线 0.25.29
 * 时接口已挂出 v0.25.52），这类超前条目不应展示给当前安装版本。
 */
export function isEntryVersionAtMost(entryVersion: string, appVersion: string): boolean {
  const entry = parseVersionParts(entryVersion)
  const current = parseVersionParts(appVersion)
  const length = Math.max(entry.length, current.length)
  for (let i = 0; i < length; i++) {
    const entryPart = entry[i] ?? 0
    const currentPart = current[i] ?? 0
    if (entryPart !== currentPart) return entryPart < currentPart
  }
  return true
}

/**
 * 拉取公开更新日志分页。
 *
 * @param options - 条数与分页游标
 * @returns 本页条目与下一页游标（无更多数据时 nextCursor 为 null）
 */
export async function listPromaChangelog(
  options: PromaChangelogListOptions = {},
): Promise<PromaChangelogPage> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, options.limit ?? DEFAULT_LIMIT))
  const cursor = options.cursor?.trim() || undefined
  const cacheKey = `${limit}:${cursor ?? '-'}`

  const cached = changelogCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data
  }

  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  const url = `${CHANGELOG_API_URL}?${params.toString()}`

  console.log(`[更新日志] 正在请求: ${url}`)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Proma-Desktop-App',
      },
    })
  } catch (err) {
    const reason = err instanceof Error && err.name === 'AbortError' ? '请求超时' : String(err)
    throw new Error(`获取更新日志失败：${reason}`)
  } finally {
    clearTimeout(timeout)
  }

  if (!response.ok) {
    throw new Error(`获取更新日志失败：HTTP ${response.status}`)
  }

  let body: RawChangelogResponse
  try {
    body = (await response.json()) as RawChangelogResponse
  } catch {
    throw new Error('获取更新日志失败：响应不是合法 JSON')
  }

  const rawItems = Array.isArray(body.changelogs) ? (body.changelogs as RawChangelogItem[]) : []
  const parsedEntries = rawItems
    .map(normalizeChangelogEntry)
    .filter((entry): entry is PromaChangelogEntry => entry !== null)
  const appVersion = getCurrentAppVersion()
  const entries = appVersion
    ? parsedEntries.filter((entry) => {
        if (isEntryVersionAtMost(entry.version, appVersion)) return true
        console.log(`[更新日志] 过滤超前版本条目: ${entry.version}（当前版本 ${appVersion}）`)
        return false
      })
    : parsedEntries
  const nextCursor =
    typeof body.nextCursor === 'string' && body.nextCursor.length > 0 ? body.nextCursor : null

  const page: PromaChangelogPage = { entries, nextCursor }
  changelogCache.set(cacheKey, { data: page, timestamp: Date.now() })
  return page
}
