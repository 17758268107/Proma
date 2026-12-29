/**
 * WebSearch / WebFetch 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/web-research.ts`：两个工具消费一个
 * caps 能力端口（search/fetch）。按 D6 用户决定：**不接官方 promaWebCapabilities
 * 云后端**，本地用已存在的 `webSearch` / `fetchWebPage`
 * （src/main/lib/web-search-service.ts L248/L86，provider 走设置 + 凭证 Key，
 * 未配置时本地服务自身返回可读错误文本）实现 `createLocalWebCapabilities()`。
 * 若账号完全没有配置联网检索，WebSearch 会拿到本地服务的
 * “未配置检索渠道/检索失败”文本，而不是伪造云端结果。
 */

import { Type } from 'typebox'
import { fetchWebPage, webSearch } from '../../web-search-service'
import type { BotToolDefinition } from '../main-bot-session'

/** 检索命中（官方 hit 超集，本地 WebSearchResult 提供 title/url/snippet）。 */
export interface WebHit {
  title: string
  url: string
  snippet?: string
  summary?: string
  siteName?: string
  date?: string
  content?: string
}

export type CapsResult<T> = T | { ok: false; error: string; hint?: string; quota?: boolean }

/** 能力端口（slice caps 形状）。 */
export interface WebResearchCaps {
  search: (input: { query: string; count?: number; needContent?: boolean; oriQuestion?: string }, signal?: AbortSignal) => Promise<CapsResult<{ results: WebHit[]; note?: string }>>
  fetch: (url: string, signal?: AbortSignal) => Promise<CapsResult<{ url: string; title: string; content: string; truncated: boolean }>>
}

export interface WebResearchOptions {
  onQuota?: (kind: 'tool') => void
  onForUser?: (text: string) => void
}

const MAX_QUERY = 128
const MAX_URL = 8192
const FOR_USER_MAX = 300
const FOR_USER_HINT = '一句话进度说明，展示给用户（不超过 300 字）。'

const searchSchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: MAX_QUERY }),
  count: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
  need_content: Type.Optional(Type.Boolean()),
  ori_question: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_QUERY })),
}, { additionalProperties: false })

const fetchSchema = Type.Object({
  url: Type.String({ minLength: 1, maxLength: MAX_URL }),
}, { additionalProperties: false })

const TEXT = (text: string, checkFailed = false) => ({
  content: [{ type: 'text' as const, text }],
  details: checkFailed ? { checkFailed } : {},
})

function isFail<T>(result: CapsResult<T>): result is { ok: false; error: string; hint?: string; quota?: boolean } {
  return typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false
}

function formatHits(outcome: { results: WebHit[]; note?: string }): string {
  if (outcome.results.length === 0) {
    return `没有搜到结果。换更宽的关键词，或换一种语言再试。${outcome.note ? `\n${outcome.note}` : ''}`
  }
  const lines = outcome.results.map((hit, index) => {
    const meta = [hit.siteName, hit.date].filter(Boolean).join(' · ')
    return [
      `${index + 1}. ${hit.title}`,
      `   ${hit.url}${meta ? `\n   ${meta}` : ''}`,
      hit.summary ? `   摘要：${hit.summary}` : hit.snippet ? `   摘要：${hit.snippet}` : '',
      hit.content ? `   正文节选：${hit.content.slice(0, 400)}` : '',
    ].filter(Boolean).join('\n')
  })
  return [`共 ${outcome.results.length} 条：`, ...lines].join('\n')
}

function withForUserField(properties: Record<string, unknown>, enabled: boolean): unknown {
  return Type.Object({
    ...properties,
    ...(enabled ? { forUser: Type.Optional(Type.String({ minLength: 1, maxLength: FOR_USER_MAX, description: FOR_USER_HINT })) } : {}),
  }, { additionalProperties: false })
}

export function createWebResearchTools(caps: WebResearchCaps, options: WebResearchOptions = {}): BotToolDefinition[] {
  const progress = !!options.onForUser
  const note = (args: Record<string, unknown>) => {
    if (typeof args.forUser === 'string' && args.forUser.trim()) {
      try {
        options.onForUser?.(args.forUser.trim())
      } catch { /* 进度失败不影响检索 */ }
    }
  }
  return [
    {
      name: 'WebSearch',
      label: '联网检索',
      description: 'Search the public web and return cited results (title, url, snippet, date, site). Use it when the answer needs current or external facts. Independent queries can run in parallel in one turn: send two to four focused queries for breadth, not the same query twice.',
      parameters: withForUserField(searchSchema.properties as Record<string, unknown>, progress),
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        note(args)
        const outcome = await caps.search({
          query: String(args.query ?? ''),
          ...typeof args.count === 'number' ? { count: args.count } : {},
          ...(args.need_content === true ? { needContent: true } : {}),
          ...(args.ori_question ? { oriQuestion: String(args.ori_question) } : {}),
        }, signal)
        if (isFail(outcome)) {
          if (outcome.quota && !signal?.aborted) options.onQuota?.('tool')
          return TEXT(`搜索没有完成：${outcome.error}${outcome.hint ? `\n下一步：${outcome.hint}` : ''}`, true)
        }
        return TEXT(formatHits(outcome))
      },
    },
    {
      name: 'WebFetch',
      label: '读取网页',
      description: 'Fetch one specific page as Markdown. Use it after WebSearch when the answer lives in long-form content, or when a URL is given. Several independent URLs can be fetched in parallel; do not fetch the same URL twice. If a page needs a login, JavaScript rendering or interaction, say so instead of retrying.',
      parameters: withForUserField(fetchSchema.properties as Record<string, unknown>, progress),
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        note(args)
        let parsed: URL
        try {
          parsed = new URL(String(args.url ?? ''))
        } catch {
          return TEXT('这个地址不是合法 URL。给出完整的 http(s) 地址再试。', true)
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return TEXT('只支持 http 或 https 地址。', true)
        if (parsed.username || parsed.password) return TEXT('地址里不要带账号密码。', true)
        const outcome = await caps.fetch(parsed.toString(), signal)
        if (isFail(outcome)) {
          if (outcome.quota && !signal?.aborted) options.onQuota?.('tool')
          return TEXT(`读取失败：${outcome.error}${outcome.hint ? `\n下一步：${outcome.hint}` : ''}`, true)
        }
        const heading = outcome.title && outcome.title !== outcome.url ? `# ${outcome.title}\n\n${outcome.url}` : `# ${outcome.url}`
        const clipped = outcome.truncated ? '\n\n> 内容过长，已截断。' : ''
        return TEXT(`${heading}\n\n${outcome.content}${clipped}`, !!outcome.truncated)
      },
    },
  ]
}

/**
 * 本地能力端口：直接映射 web-search-service 的 webSearch / fetchWebPage。
 * webSearch 出错时本地服务返回 { results: [], error }，这里转成 caps 的
 * ok:false + 可读 error（含“未配置检索渠道”场景），不伪造云端结果。
 */
export function createLocalWebCaps(): WebResearchCaps {
  return {
    async search(input, signal) {
      const outcome = await webSearch(input.query, signal)
      if (outcome.results.length === 0 && outcome.error) {
        return { ok: false, error: outcome.error, hint: '可在 设置 → 联网检索 配置检索渠道（含 API Key），或换关键词重试。' }
      }
      return {
        results: outcome.results.map((hit) => ({ title: hit.title, url: hit.url, snippet: hit.snippet })),
        ...(outcome.error ? { note: `检索引擎：${outcome.engine}（${outcome.error}）` } : {}),
      }
    },
    async fetch(url, signal) {
      const result = await fetchWebPage(url, signal)
      return { url: result.finalUrl || result.url, title: result.title, content: result.text, truncated: result.truncated }
    },
  }
}
