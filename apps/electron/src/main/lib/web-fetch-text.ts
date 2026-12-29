/**
 * 原生网页抓取与检索的纯函数（v0.22.28）
 *
 * 不依赖浏览器窗口与第三方 SDK：
 * - URL 安全校验（协议 + SSRF 私网拦截，含重定向后复检）
 * - HTML → 适合模型阅读的纯文本（保留标题层级、列表与链接）
 * - 搜索结果页解析（Bing / DuckDuckGo 结构容错）
 * - 输出长度上限与截断标记
 *
 * 全部为纯函数，便于单测；网络 IO 在 web-search-service.ts。
 */

/** 抓取正文的默认字符上限 */
export const WEB_FETCH_MAX_CHARS = 40_000

/** 搜索引擎结果的最大条数 */
export const WEB_SEARCH_MAX_RESULTS = 10

const BLOCK_TAGS = 'p|div|section|article|main|header|footer|aside|nav|li|ul|ol|table|tr|h1|h2|h3|h4|h5|h6|br|hr|figure|figcaption|blockquote|pre|dl|dt|dd'
const DROP_CONTENT_TAGS = 'script|style|noscript|template|svg|canvas|iframe|video|audio|form'

/** 需要拒绝的私有 / 环回 / 链路本地网段 */
const PRIVATE_HOST_PATTERNS: RegExp[] = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /^\[?fe80:/i,
]

export interface SafeUrlCheck {
  ok: boolean
  reason?: string
  url?: URL
}

/**
 * 校验 URL 是否允许抓取：只接受 http/https，拒绝 localhost、私有网段与
 * 链路本地地址（SSRF 防护）。调用方必须在跟随重定向后的每一跳重新校验。
 */
export function checkSafeHttpUrl(raw: string): SafeUrlCheck {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: `无法解析的 URL：${raw}` }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `不支持的协议：${url.protocol}` }
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (!hostname) return { ok: false, reason: 'URL 缺少主机名' }
  if (PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(hostname))) {
    return { ok: false, reason: `出于安全考虑，拒绝访问内网地址：${hostname}` }
  }
  return { ok: true, url }
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&hellip;': '…',
  '&mdash;': '—',
  '&ndash;': '–',
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const point = Number(code)
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : _match
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const point = parseInt(hex, 16)
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : _match
    })
    .replace(/&[a-z]+;/gi, (match) => HTML_ENTITIES[match.toLowerCase()] ?? match)
}

/** 把任意文本安全地嵌入 Markdown 链接标签内 */
function escapeLinkLabel(text: string): string {
  return text.replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * HTML → 模型友好纯文本。
 * 保留：标题（转 `####` 前缀）、列表项（转 `- `）、链接（转 `[文字](地址)`）、
 * 段落分隔。剔除：脚本、样式、导航、页脚与表单等非正文内容。
 */
export function htmlToPlainText(html: string): string {
  let work = html.replace(/<!--[\s\S]*?-->/g, '')
  // 先剔除整块非正文元素（含其内容）
  work = work.replace(new RegExp(`<(${DROP_CONTENT_TAGS})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, 'gi'), '')
  work = work.replace(new RegExp(`<(${DROP_CONTENT_TAGS})\\b[^>]*/?>`, 'gi'), '')
  // 导航与页脚区块通常带语义标签或常见 class，一并剔除内容
  work = work.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  work = work.replace(/<[^>]+\bclass="[^"]*(?:sidebar|breadcrumb|menu|cookie|advert|promo)[^"]*"[^>]*>[\s\S]*?(?=<[a-z])/gi, '')

  // 标题：转成带层级的纯文本
  work = work.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = escapeLinkLabel(stripTags(inner))
    return text ? `\n${'#'.repeat(Number(level))} ${text}\n\n` : '\n\n'
  })
  // 列表项
  work = work.replace(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi, (_m, inner: string) => {
    const text = normalizeInline(stripTags(inner))
    return text ? `\n- ${text}\n` : ''
  })
  // 链接保留为 Markdown 形式，便于模型引用来源
  work = work.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (match, attrs: string, inner: string) => {
    const href = attrs.match(/href\s*=\s*["']([^"']+)["']/i)?.[1]
    const text = normalizeInline(stripTags(inner))
    if (!text) return ''
    if (href && /^(https?:)?\/\//i.test(href)) return ` [${text}](${href})`
    return text
    void match
  })

  let text = stripTags(work)
  text = decodeHtmlEntities(text)
  text = text
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index, lines) => line.length > 0 || (index > 0 && lines[index - 1]!.length > 0))
    .join('\n')
  return text.trim()
}

function stripTags(html: string): string {
  // 块级边界换成换行，其余标签直接去掉
  return html
    .replace(new RegExp(`</(${BLOCK_TAGS})\\s*>`, 'gi'), '\n')
    .replace(new RegExp(`<(${BLOCK_TAGS})\\b[^>]*>`, 'gi'), '\n')
    .replace(/<[^>]*>/g, ' ')
}

function normalizeInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 超长输出截断，并明确告知模型被截断 */
export function truncateForModel(text: string, maxChars = WEB_FETCH_MAX_CHARS): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  return { text: `${text.slice(0, maxChars)}\n\n（内容已截断：原文 ${text.length} 字符，仅返回前 ${maxChars} 字符）`, truncated: true }
}

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

/**
 * 从搜索结果页 HTML 中抽取条目。兼容 Bing 与 DuckDuckGo 的常见结构；
 * 解析不出时返回空数组，由调用方降级处理。
 */
export function parseSearchResults(html: string, maxResults = WEB_SEARCH_MAX_RESULTS): WebSearchResult[] {
  const results: WebSearchResult[] = []
  const seen = new Set<string>()

  const push = (item: WebSearchResult | null): void => {
    if (!item) return
    const title = normalizeInline(decodeHtmlEntities(item.title))
    const snippet = normalizeInline(decodeHtmlEntities(item.snippet))
    if (!title || !item.url) return
    if (seen.has(item.url)) return
    seen.add(item.url)
    results.push({ title, url: item.url, snippet })
  }

  // Bing：`<li class="b_algo">` 内的 `<h2><a href="...">标题</a></h2>` + `<p>` 摘要
  const bingBlocks = html.match(/<li[^>]+class="[^"]*b_algo[^"]*"[^>]*>[\s\S]*?<\/li\s*>/gi) ?? []
  for (const block of bingBlocks) {
    const link = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!link) continue
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    push({
      title: stripTags(link[2] ?? ''),
      url: decodeHtmlEntities(link[1] ?? ''),
      snippet: snippetMatch ? stripTags(snippetMatch[1] ?? '') : '',
    })
  }
  if (results.length >= maxResults) return results.slice(0, maxResults)

  // DuckDuckGo html 端点：`<div class="result__body">` 内的 `<a class="result__a">` + `<a class="result__snippet">`
  const ddgBlocks = html.match(/<div[^>]+class="[^"]*result__body[^"]*"[^>]*>[\s\S]*?(?=<div[^>]+class="[^"]*result__body|$)/gi) ?? []
  for (const block of ddgBlocks) {
    const link = block.match(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!link) continue
    const snippetMatch = block.match(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i)
    push({
      title: stripTags(link[2] ?? ''),
      url: decodeHtmlEntities(unwrapDdgRedirect(link[1] ?? '')),
      snippet: snippetMatch ? stripTags(snippetMatch[1] ?? '') : '',
    })
  }
  if (results.length >= maxResults) return results.slice(0, maxResults)

  // 兜底：任意带 href 的 h2/h3 标题链接
  const generic = html.match(/<h[23][^>]*>\s*<a[^>]*href="(http[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi) ?? []
  for (const block of generic) {
    const link = block.match(/href="(http[^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!link) continue
    push({ title: stripTags(link[2] ?? ''), url: decodeHtmlEntities(link[1] ?? ''), snippet: '' })
  }
  return results.slice(0, maxResults)
}

/** DuckDuckGo 会把结果 URL 包在 /l/?uddg= 重定向里，还原真实地址 */
function unwrapDdgRedirect(raw: string): string {
  try {
    const url = new URL(raw, 'https://duckduckgo.com')
    if (url.pathname.startsWith('/l/') && url.searchParams.get('uddg')) {
      return decodeURIComponent(url.searchParams.get('uddg')!)
    }
  } catch {
    // 保持原样
  }
  return raw
}

/** 把检索结果格式化为给模型的文本（含来源链接） */
export function formatSearchResults(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) return `没有检索到与「${query}」相关的结果。可以换更具体的关键词重试，或直接用 WebFetch 抓取你已知的 URL。`
  const lines = results.map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ''}`)
  return `「${query}」的检索结果（共 ${results.length} 条）：\n\n${lines.join('\n\n')}\n\n请引用实际使用的来源链接；结论与来源不符时以来源为准。`
}
