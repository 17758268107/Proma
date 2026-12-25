/**
 * 内置 WebSearch 的 API-Key 检索 provider（开源版 BYOK）
 *
 * 这里只放「纯函数」：请求描述符构造、响应 → 统一结果结构、失败说明、Key 掩码。
 * 真正发请求与读取钥匙串凭证在 web-search-service.ts，方便本文件被单测直接引用。
 *
 * 注意：字段名对三家的差异做了空值容错——任一字段缺失只会跳过该条结果，不会抛错。
 */

import type { WebSearchProvider } from '../../types'
import { WEB_SEARCH_PROVIDER_KEY_TARGETS } from '../../types'
import type { WebSearchResult } from './web-fetch-text'

/** 单个 provider 的静态描述。 */
export interface WebSearchProviderSpec {
  id: Exclude<WebSearchProvider, 'auto'>
  /** 展示名，写进 engine 字段与失败说明 */
  label: string
  /**
   * 「连接」目录里可能出现的 serverName，按顺序尝试。
   * 第一项与 integration-catalog.ts 保持一致，其余是历史/别名的兼容位。
   */
  serverNames: string[]
}

/** serverName 的唯一来源在 types/settings.ts，这里只做形状适配。 */
export const WEB_SEARCH_PROVIDER_SPECS: Record<WebSearchProviderSpec['id'], WebSearchProviderSpec> = Object.fromEntries(
  Object.values(WEB_SEARCH_PROVIDER_KEY_TARGETS).map((target) => [
    target.id,
    { id: target.id, label: target.label, serverNames: [target.serverName, ...target.aliasServerNames] },
  ]),
) as Record<WebSearchProviderSpec['id'], WebSearchProviderSpec>

/** auto 之外的三个可选项，用于渲染层单选与 IPC 校验。 */
export const API_KEY_WEB_SEARCH_PROVIDERS = Object.keys(WEB_SEARCH_PROVIDER_SPECS) as WebSearchProviderSpec['id'][]

/** provider 归一化：'auto'/未知值返回 undefined（表示走抓取路径）。 */
export function resolveApiKeyProvider(provider: unknown): WebSearchProviderSpec['id'] | undefined {
  return typeof provider === 'string' && provider !== 'auto' && provider in WEB_SEARCH_PROVIDER_SPECS
    ? provider as WebSearchProviderSpec['id']
    : undefined
}

/**
 * 决定本轮检索走哪条路径。
 * 未配置 Key 不抛错，而是带着说明回落抓取，保证 Agent 调用零改动。
 */
export function resolveSearchPlan(
  provider: unknown,
  hasApiKey: boolean,
): { mode: 'provider'; provider: WebSearchProviderSpec['id'] } | { mode: 'auto'; note?: string } {
  const resolved = resolveApiKeyProvider(provider)
  if (!resolved) return { mode: 'auto' }
  if (!hasApiKey) {
    return {
      mode: 'auto',
      note: `未找到 ${WEB_SEARCH_PROVIDER_SPECS[resolved].label} 的 API Key（请在「连接」里填写同名服务凭证），已回落到搜索引擎抓取。`,
    }
  }
  return { mode: 'provider', provider: resolved }
}

/** 构造请求所需的纯描述符（不触发网络）。 */
export interface ProviderRequestDescriptor {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
}

function readPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(20, Math.max(1, Math.round(value)))
}

/**
 * 构造某一家的 HTTP 请求描述符。
 * Key 为空时抛错由调用方转成回落说明；这里只做纯拼装。
 */
export function buildProviderRequest(
  provider: WebSearchProviderSpec['id'],
  query: string,
  apiKey: string,
  maxResults?: number,
): ProviderRequestDescriptor {
  const trimmedKey = apiKey.trim()
  if (!trimmedKey) throw new Error(`${WEB_SEARCH_PROVIDER_SPECS[provider].label} API Key 为空`)
  const numResults = readPositiveInt(maxResults, 8)

  switch (provider) {
    case 'exa':
      return {
        url: 'https://api.exa.ai/search',
        method: 'POST',
        headers: {
          'x-api-key': trimmedKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query, numResults, type: 'auto' }),
      }
    case 'brave':
      return {
        url: `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${numResults}`,
        method: 'GET',
        headers: {
          'X-Subscription-Token': trimmedKey,
          Accept: 'application/json',
        },
      }
    case 'tavily':
      return {
        url: 'https://api.tavily.com/search',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({ api_key: trimmedKey, query, max_results: numResults }),
      }
  }
}

/** HTTP 非 2xx → 可读错误（绝不带上 Key）。 */
export function describeHttpFailure(provider: WebSearchProviderSpec['id'], status: number, statusText: string): string {
  const label = WEB_SEARCH_PROVIDER_SPECS[provider].label
  const hint = status === 401 || status === 403
    ? 'API Key 无效或没有该接口权限'
    : status === 429
      ? '触发限流或额度用尽'
      : status >= 500
        ? '服务商暂时不可用'
        : '请求被拒绝'
  return `${label} 返回 HTTP ${status}${statusText ? ` ${statusText}` : ''}（${hint}）`
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Exa 的正文可能落在 text 或 highlights（字符串数组），逐层兜底。 */
function readExaSnippet(item: Record<string, unknown>): string {
  const text = readText(item.text)
  if (text) return text
  const highlights = item.highlights
  if (Array.isArray(highlights)) {
    return highlights.map((entry) => readText(entry)).filter(Boolean).join('\n')
  }
  return ''
}

function mapItems(
  items: unknown[],
  maxResults: number,
  pick: (item: Record<string, unknown>) => { title: string; url: string; snippet: string } | undefined,
): WebSearchResult[] {
  const results: WebSearchResult[] = []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const picked = pick(raw as Record<string, unknown>)
    // 没有 url 的结果对模型没有可追溯价值，直接丢弃而不是编造占位
    if (!picked?.url) continue
    results.push({ title: picked.title, url: picked.url, snippet: picked.snippet })
    if (results.length >= maxResults) break
  }
  return results
}

/**
 * 响应 JSON → 统一的 WebSearchResult[]。
 * 任何字段缺失或结构不对都只跳过对应条目；整体拿不到列表时抛可读错误。
 */
export function parseProviderResults(
  provider: WebSearchProviderSpec['id'],
  payload: unknown,
  maxResults?: number,
): WebSearchResult[] {
  const limit = readPositiveInt(maxResults, 8)
  if (!payload || typeof payload !== 'object') {
    throw new Error(`${WEB_SEARCH_PROVIDER_SPECS[provider].label} 响应不是 JSON 对象`)
  }
  const root = payload as Record<string, unknown>

  switch (provider) {
    case 'exa': {
      const items = Array.isArray(root.results) ? root.results : []
      const results = mapItems(items, limit, (item) => ({
        title: readText(item.title) || readText(item.url),
        url: readText(item.url),
        snippet: readExaSnippet(item),
      }))
      if (results.length === 0) throw new Error(`${WEB_SEARCH_PROVIDER_SPECS.exa.label} 没有返回可用结果`)
      return results
    }
    case 'brave': {
      const web = root.web
      const items = web && typeof web === 'object' && Array.isArray((web as Record<string, unknown>).results)
        ? ((web as Record<string, unknown>).results as unknown[])
        : []
      const results = mapItems(items, limit, (item) => ({
        title: readText(item.title),
        url: readText(item.url),
        snippet: readText(item.description),
      }))
      if (results.length === 0) throw new Error(`${WEB_SEARCH_PROVIDER_SPECS.brave.label} 没有返回可用结果`)
      return results
    }
    case 'tavily': {
      const items = Array.isArray(root.results) ? root.results : []
      const results = mapItems(items, limit, (item) => ({
        title: readText(item.title),
        url: readText(item.url),
        snippet: readText(item.content),
      }))
      if (results.length === 0) throw new Error(`${WEB_SEARCH_PROVIDER_SPECS.tavily.label} 没有返回可用结果`)
      return results
    }
  }
}

/** 钥匙串里的 Key 掩码显示：只保留前后 4 位。 */
export function maskApiKey(key: string | undefined): string | undefined {
  const trimmed = key?.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= 8) return '••••'
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`
}

/** 「连接」卡片存的是 `Bearer xxx` 时，取原生 API 需要的裸 Key。 */
export function stripBearerPrefix(value: string): string {
  const trimmed = value.trim()
  return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, '').trim() : trimmed
}
