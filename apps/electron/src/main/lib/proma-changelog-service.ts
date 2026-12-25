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
  const entries = rawItems
    .map(normalizeChangelogEntry)
    .filter((entry): entry is PromaChangelogEntry => entry !== null)
  const nextCursor =
    typeof body.nextCursor === 'string' && body.nextCursor.length > 0 ? body.nextCursor : null

  const page: PromaChangelogPage = { entries, nextCursor }
  changelogCache.set(cacheKey, { data: page, timestamp: Date.now() })
  return page
}
