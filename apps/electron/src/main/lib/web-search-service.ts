/**
 * 原生联网检索（v0.22.28）
 *
 * 给 Agent 提供不依赖外部 MCP 的公开资料检索与网页抓取：
 * - WebFetch：抓取任意 http/https 页面并转成模型友好纯文本
 * - WebSearch：搜索引擎检索（Bing 优先，DuckDuckGo 兜底）
 *
 * 安全：协议与 SSRF 私网拦截在每一跳重定向后复检；固定超时与体积上限。
 */

import {
  checkSafeHttpUrl,
  htmlToPlainText,
  parseSearchResults,
  truncateForModel,
  WEB_FETCH_MAX_CHARS,
  type WebSearchResult,
} from './web-fetch-text'
import { getSettings } from './settings-service'
import { findSavedMcpApiKey } from './mcp-oauth-service'
import { normalizeWebSearchProvider, type WebSearchProvider } from '../../types'
import {
  WEB_SEARCH_PROVIDER_SPECS,
  buildProviderRequest,
  describeHttpFailure,
  maskApiKey,
  parseProviderResults,
  resolveApiKeyProvider,
  resolveSearchPlan,
  stripBearerPrefix,
  type WebSearchProviderSpec,
} from './web-search-providers'

const FETCH_TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 5
const MAX_RESPONSE_BYTES = 2_000_000
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

export interface WebFetchResult {
  url: string
  finalUrl: string
  title: string
  text: string
  truncated: boolean
  contentType: string
}

export interface WebSearchOutcome {
  query: string
  results: WebSearchResult[]
  engine: string
  error?: string
}

export interface WebSearchOptions {
  /** 覆盖设置里的 provider；缺省读 settings.webSearchProvider */
  provider?: WebSearchProvider
  /** 用于在「连接」凭证里定位同名服务已保存 Key 的工作区 */
  workspaceSlug?: string
}

/** 错误转可读文案；只取 message，避免把请求头（含 Key）带进日志与结果。 */
function toDisplayError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function extractTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i)
  return match?.[1] ? match[1].replace(/\s+/g, ' ').trim() : ''
}

async function readCappedText(response: Response): Promise<string> {
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength > MAX_RESPONSE_BYTES) {
    // 只保留前面可读的部分，避免超大页面把上下文撑爆
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer.slice(0, MAX_RESPONSE_BYTES))
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer)
}

/**
 * 抓取一个 URL：手动跟随重定向并逐跳复检安全，超时、限体积。
 * 返回已转成纯文本的正文（HTML）或原始文本（非 HTML）。
 */
export async function fetchWebPage(rawUrl: string, signal?: AbortSignal): Promise<WebFetchResult> {
  const start = checkSafeHttpUrl(rawUrl)
  if (!start.ok || !start.url) throw new Error(start.reason ?? 'URL 不合法')

  let current = start.url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const timeout = setTimeoutAbort(signal, FETCH_TIMEOUT_MS)
    let response: Response
    try {
      response = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: timeout.signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      })
    } catch (error) {
      timeout.cleanup()
      throw new Error(`抓取失败：${current.toString()}（${String(error instanceof Error ? error.message : error)}）`)
    }
    timeout.cleanup()

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error(`重定向缺少 Location：${current.toString()}`)
      const next = checkSafeHttpUrl(new URL(location, current).toString())
      if (!next.ok || !next.url) throw new Error(next.reason ?? '重定向目标不合法')
      current = next.url
      continue
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}：${current.toString()}`)
    }

    const contentType = response.headers.get('content-type') ?? ''
    const body = await readCappedText(response)
    const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType) || /^\s*<(!doctype|html)/i.test(body)
    const title = isHtml ? extractTitle(body) : ''
    const text = isHtml ? htmlToPlainText(body) : body.trim()
    const capped = truncateForModel(text, WEB_FETCH_MAX_CHARS)
    return {
      url: rawUrl,
      finalUrl: current.toString(),
      title,
      text: capped.text,
      truncated: capped.truncated,
      contentType: contentType || (isHtml ? 'text/html' : 'text/plain'),
    }
  }
  throw new Error(`重定向次数超过上限（${MAX_REDIRECTS}）：${rawUrl}`)
}

/** 组合外部 signal 与内部超时；返回可清理的 signal */
function setTimeoutAbort(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('抓取超时')), ms)
  const onAbort = (): void => controller.abort(signal?.reason ?? new Error('已取消'))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

const SEARCH_ENGINES: Array<{ name: string; build: (query: string) => string }> = [
  { name: 'Bing', build: (query) => `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-hans` },
  { name: 'DuckDuckGo', build: (query) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}` },
]

/** Provider 返回的是 JSON，不是搜索引擎 HTML，体积上限沿用 fetch 的封顶逻辑。 */
const PROVIDER_MAX_RESULTS = 8

/**
 * 通过 API-Key provider（Exa / Brave / Tavily）检索。
 * 失败一律抛可读 Error（消息不含 Key），由调用方转成回落说明。
 */
async function searchViaApiKeyProvider(
  providerId: WebSearchProviderSpec['id'],
  query: string,
  apiKey: string,
  signal: AbortSignal | undefined,
): Promise<WebSearchResult[]> {
  const descriptor = buildProviderRequest(providerId, query, apiKey, PROVIDER_MAX_RESULTS)
  const { signal: timedSignal, cleanup } = setTimeoutAbort(signal, FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(descriptor.url, {
      method: descriptor.method,
      headers: descriptor.headers,
      ...(descriptor.body ? { body: descriptor.body } : {}),
      signal: timedSignal,
      redirect: 'error',
    })
    if (!response.ok) {
      throw new Error(describeHttpFailure(providerId, response.status, response.statusText))
    }
    return parseProviderResults(providerId, await response.json(), PROVIDER_MAX_RESULTS)
  } finally {
    cleanup()
  }
}

/** 解析某 provider 当前可用的 Key（复用「连接」目录凭证），没有则 undefined。 */
function resolveProviderApiKey(
  providerId: WebSearchProviderSpec['id'],
  workspaceSlug?: string,
): string | undefined {
  const stored = findSavedMcpApiKey(WEB_SEARCH_PROVIDER_SPECS[providerId].serverNames, workspaceSlug)
  if (!stored) return undefined
  const key = stripBearerPrefix(stored.value)
  return key || undefined
}

/**
 * 设置界面的「测试」入口：跑一次真实检索，返回条数或可读错误。
 * 不抛异常，渲染层直接按 ok 提示。
 */
export async function testWebSearchProvider(
  provider: WebSearchProvider,
  workspaceSlug?: string,
): Promise<{ ok: boolean; message: string }> {
  const specId = resolveApiKeyProvider(provider)
  if (!specId) return { ok: true, message: '当前是自动模式，无需 API Key。' }
  const label = WEB_SEARCH_PROVIDER_SPECS[specId].label
  const apiKey = resolveProviderApiKey(specId, workspaceSlug)
  if (!apiKey) return { ok: false, message: `还没有在「连接」里保存 ${label} 的 API Key。` }
  try {
    const results = await searchViaApiKeyProvider(specId, 'proma open source', apiKey, undefined)
    return { ok: true, message: `${label} 连接正常，返回 ${results.length} 条结果。` }
  } catch (error) {
    return { ok: false, message: toDisplayError(error) }
  }
}

/**
 * 设置界面展示「当前 Key 状态」：只回传掩码，真实 Key 不出主进程。
 */
export function getWebSearchKeyStatus(
  provider: WebSearchProvider,
  workspaceSlug?: string,
): { configured: boolean; masked: string | null } {
  const specId = resolveApiKeyProvider(provider)
  if (!specId) return { configured: false, masked: null }
  const apiKey = resolveProviderApiKey(specId, workspaceSlug)
  return { configured: !!apiKey, masked: apiKey ? maskApiKey(apiKey) ?? null : null }
}

/**
 * 检索公开资料。默认（provider='auto'）依次尝试各引擎；全部失败时返回带 error 的空结果，
 * 不抛异常，让 Agent 能够据此改用 WebFetch 或换关键词。
 * 选了 API-Key provider（Exa / Brave / Tavily）时优先走服务商接口，
 * 缺 Key 或请求失败一律回落到抓取路径，并在 error 里附一句说明。
 */
export async function webSearch(
  query: string,
  signal?: AbortSignal,
  options?: WebSearchOptions,
): Promise<WebSearchOutcome> {
  const trimmed = query.trim()
  if (!trimmed) return { query: trimmed, results: [], engine: 'none', error: '检索词为空' }

  const notes: string[] = []
  const provider = normalizeWebSearchProvider(options?.provider ?? getSettings().webSearchProvider)
  const specId = resolveApiKeyProvider(provider)
  if (specId) {
    const apiKey = resolveProviderApiKey(specId, options?.workspaceSlug) ?? ''
    const plan = resolveSearchPlan(specId, !!apiKey)
    if (plan.mode === 'provider' && apiKey) {
      try {
        const results = await searchViaApiKeyProvider(specId, trimmed, apiKey, signal)
        console.log(`[WebSearch] via ${WEB_SEARCH_PROVIDER_SPECS[specId].label}: "${trimmed}" (${results.length} results)`)
        return { query: trimmed, results, engine: WEB_SEARCH_PROVIDER_SPECS[specId].label }
      } catch (error) {
        if (signal?.aborted) throw error
        notes.push(`${WEB_SEARCH_PROVIDER_SPECS[specId].label} 检索失败（${toDisplayError(error)}），已回落到搜索引擎抓取。`)
      }
    } else if ('note' in plan && plan.note) {
      notes.push(plan.note)
    }
  }

  const failures: string[] = []
  for (const engine of SEARCH_ENGINES) {
    try {
      const response = await fetchWebPage(engine.build(trimmed), signal)
      const results = parseSearchResults(response.text)
      if (results.length > 0) {
        const error = [...notes, ...failures].filter(Boolean).join('；') || undefined
        return { query: trimmed, results, engine: engine.name, ...(error ? { error } : {}) }
      }
      failures.push(`${engine.name}：未解析到结果`)
    } catch (error) {
      failures.push(`${engine.name}：${toDisplayError(error)}`)
    }
  }
  const error = [...notes, ...failures].filter(Boolean).join('；') || '所有搜索引擎都没有返回结果'
  return { query: trimmed, results: [], engine: 'none', error }
}
