/**
 * 常用站点自动收录（v0.20.5 右侧工作区启动器）
 *
 * 只记录用户自己在受管浏览器里打开的网页：automation / delegation 产生的访问属于
 * Agent 的行程，不算用户的常用站点。按主机名聚合，访问次数与最近访问时间共同排序。
 * 落盘使用可移植的 JSON（不引入本地数据库），写入带去抖，连续导航不会反复写文件。
 */

import type { BrowserSiteHistoryEntry } from '@proma/shared'
import { getBrowserSiteHistoryPath } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

/** 最多收录的站点数量，避免长期运行无限膨胀。 */
export const BROWSER_SITE_MAX_SITES = 60
/** 超过该天数没有再访问的站点会在下次读取时被清理。 */
export const BROWSER_SITE_MAX_AGE_DAYS = 60
/** 站点名称的最大展示长度。 */
export const BROWSER_SITE_LABEL_MAX_CHARS = 60
/** 落盘去抖时长。 */
const BROWSER_SITE_FLUSH_DEBOUNCE_MS = 1500

interface BrowserSiteHistoryFile {
  version: 1
  sites: BrowserSiteHistoryEntry[]
}

let cachedSites: Map<string, BrowserSiteHistoryEntry> | null = null
let cachedFilePath: string | null = null
let pendingFlushTimer: NodeJS.Timeout | null = null
let dirty = false

/** 解析可收录的站点主机名：只接受 http(s)，排除本机与裸 IP。 */
export function getBrowserSiteHost(rawUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const host = parsed.hostname.toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return null
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return null
  return host
}

/** 站点展示名：优先页面标题，回退主机名。 */
export function getBrowserSiteLabel(title: string | null | undefined, host: string): string {
  const trimmed = title?.replace(/\s+/g, ' ').trim() ?? ''
  if (!trimmed) return host
  return trimmed.length > BROWSER_SITE_LABEL_MAX_CHARS ? `${trimmed.slice(0, BROWSER_SITE_LABEL_MAX_CHARS - 1)}…` : trimmed
}

function pruneSites(sites: Iterable<BrowserSiteHistoryEntry>, now: number): BrowserSiteHistoryEntry[] {
  const maxAgeMs = BROWSER_SITE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
  const alive = [...sites].filter((site) => now - site.lastVisitedAt <= maxAgeMs)
  return sortSites(alive).slice(0, BROWSER_SITE_MAX_SITES)
}

function sortSites(sites: readonly BrowserSiteHistoryEntry[]): BrowserSiteHistoryEntry[] {
  return [...sites].sort((left, right) => (
    right.visits - left.visits || right.lastVisitedAt - left.lastVisitedAt || left.host.localeCompare(right.host)
  ))
}

function loadSites(filePath: string, now: number): Map<string, BrowserSiteHistoryEntry> {
  const sites = new Map<string, BrowserSiteHistoryEntry>()
  const parsed = readJsonFileSafe<BrowserSiteHistoryFile>(filePath)
  if (Array.isArray(parsed?.sites)) {
    for (const site of pruneSites(parsed.sites, now)) {
      if (!site.host || !site.url) continue
      sites.set(site.host, { ...site })
    }
  }
  return sites
}

function ensureSites(filePath: string, now: number): Map<string, BrowserSiteHistoryEntry> {
  if (!cachedSites || cachedFilePath !== filePath) {
    cachedSites = loadSites(filePath, now)
    cachedFilePath = filePath
  }
  return cachedSites
}

function scheduleFlush(filePath: string): void {
  if (pendingFlushTimer) return
  pendingFlushTimer = setTimeout(() => {
    pendingFlushTimer = null
    flushBrowserSiteHistory(filePath)
  }, BROWSER_SITE_FLUSH_DEBOUNCE_MS)
  pendingFlushTimer.unref?.()
}

/** 把缓存写回磁盘；没有变化或路径与当前缓存不一致时什么都不做。 */
export function flushBrowserSiteHistory(filePath: string = getBrowserSiteHistoryPath()): boolean {
  if (!dirty || !cachedSites) return false
  // 只写回与当前缓存同源的文件：避免测试注入的路径或过期定时器把数据落到别处。
  if (cachedFilePath !== filePath) return false
  const payload: BrowserSiteHistoryFile = { version: 1, sites: sortSites([...cachedSites.values()]) }
  try {
    writeJsonFileAtomic(filePath, payload)
    dirty = false
    return true
  } catch (error) {
    console.warn('[常用站点] 写入失败:', error)
    return false
  }
}

/**
 * 记录一次用户浏览访问。
 * 返回 false 表示该地址不适合收录（非 http(s)、本机地址、裸 IP 等）。
 */
export function recordBrowserSiteVisit(
  rawUrl: string,
  title?: string | null,
  options: { filePath?: string; now?: number } = {},
): boolean {
  const now = options.now ?? Date.now()
  const filePath = options.filePath ?? getBrowserSiteHistoryPath()
  const host = getBrowserSiteHost(rawUrl)
  if (!host) return false

  const sites = ensureSites(filePath, now)
  const previous = sites.get(host)
  sites.set(host, {
    host,
    label: getBrowserSiteLabel(title, host),
    url: rawUrl,
    visits: (previous?.visits ?? 0) + 1,
    lastVisitedAt: now,
  })
  dirty = true
  // 收录上限靠排序裁剪：新站点可能把最久未访问的挤出列表。
  if (sites.size > BROWSER_SITE_MAX_SITES) {
    const kept = pruneSites(sites.values(), now)
    sites.clear()
    for (const site of kept) sites.set(site.host, site)
  }
  scheduleFlush(filePath)
  return true
}

/** 列出常用站点：访问次数优先，其次最近访问时间。 */
export function listFrequentBrowserSites(
  limit = 10,
  options: { filePath?: string; now?: number } = {},
): BrowserSiteHistoryEntry[] {
  const now = options.now ?? Date.now()
  const filePath = options.filePath ?? getBrowserSiteHistoryPath()
  const sites = ensureSites(filePath, now)
  return sortSites([...sites.values()]).slice(0, Math.max(0, limit))
}

/** 仅测试用：清空进程内缓存，强制下次重新读盘。 */
export function resetBrowserSiteHistoryForTest(): void {
  if (pendingFlushTimer) {
    clearTimeout(pendingFlushTimer)
    pendingFlushTimer = null
  }
  cachedSites = null
  cachedFilePath = null
  dirty = false
}

/** 默认落盘位置（供诊断与测试引用）。 */
export function getBrowserSiteHistoryDefaultPath(): string {
  return getBrowserSiteHistoryPath()
}
