/** 标题生成 Prompt */
export const TITLE_PROMPT = '根据用户的第一条消息，生成一个简短的对话标题（10字以内）。只输出标题，不要有任何其他内容、标点符号或引号。如果消息内容过短或无明确主题，直接使用原始消息作为标题。\n\n用户消息：'

/** 短消息阈值：低于此长度直接使用原文作为标题 */
export const SHORT_MESSAGE_THRESHOLD = 4

/** 最大标题长度 */
export const MAX_TITLE_LENGTH = 20

const TITLE_PUNCTUATION = /^["'“”‘’「《]+|["'“”‘’」》]+$/g
const MARKDOWN_PREFIX = /^(?:[#>*\-\d.)]\s*)+/
const WHITESPACE = /\s+/g

/**
 * 从模型返回的原始标题内容中提取文本。
 *
 * OpenAI 兼容端点对推理模型可能把 `message.content` 返回为
 * 字符串、内容块数组（`[{ type: 'text', text: '...' }]`）或空值。逐个归一为
 * 纯文本，避免 `.trim()` 在非字符串上抛异常，导致整个标题生成在 catch 里静默丢弃。
 */
function extractTitleText(title: unknown): string {
  if (typeof title === 'string') return title
  if (Array.isArray(title)) {
    return title
      .map((block) => {
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          return (block as { text: string }).text
        }
        return ''
      })
      .join('')
      .trim()
  }
  if (title && typeof title === 'object' && typeof (title as { text?: unknown }).text === 'string') {
    return (title as { text: string }).text
  }
  return ''
}

/** 清理模型返回的标题。兼容字符串与内容块数组，非文本内容返回 null。 */
export function sanitizeGeneratedTitle(title: string | unknown): string | null {
  const text = extractTitleText(title)
  const cleaned = text.trim().replace(TITLE_PUNCTUATION, '').trim()
  return cleaned.slice(0, MAX_TITLE_LENGTH) || null
}

/**
 * Anthropic 协议族渠道（`@proma/core` 用 AnthropicAdapter 承载的一组 provider）。
 *
 * 这些渠道的 `parseTitleResponse` 在没有 `text` 块时会退化成「取 thinking 块最后一行」，
 * 于是 Kimi / MiniMax 这类思考模型的推理片段会被写进会话标题（官方 v0.25.52 修复项）。
 * 共享包源码不在本仓库管控范围（`packages/core` 为空目录），因此在应用层覆盖解析。
 */
const ANTHROPIC_PROTOCOL_PROVIDERS: ReadonlySet<string> = new Set([
  'anthropic',
  'anthropic-compatible',
  'deepseek',
  'kimi-api',
  'kimi-coding',
  'zhipu-coding',
  'zhipu-coding-team',
  'minimax',
  'qwen-anthropic',
  'qwen-token-plan',
  'xiaomi',
  'xiaomi-token-plan',
])

/** 该渠道的标题响应需要严格解析（只接受 text 块），避免思考内容被当成标题。 */
export function requiresStrictTitleParsing(provider: string): boolean {
  return ANTHROPIC_PROTOCOL_PROVIDERS.has(provider)
}

/**
 * 取不到可用 AI 标题时，用首条用户消息兜底重命名的渠道。
 *
 * 这些渠道要么不支持稳定的轻量标题请求，要么（Kimi 订阅/API）标题请求会被思考内容占满，
 * 与其留下默认标题，不如直接用用户的第一条消息。
 */
export function shouldFallbackToInputTitle(provider: string): boolean {
  return (
    provider === 'google'
    || provider === 'custom'
    || provider === 'openai-codex'
    || provider === 'kimi-coding'
    || provider === 'kimi-api'
  )
}

/**
 * Anthropic 消息响应的严格标题解析。
 *
 * 只拼接 `type === 'text'` 的内容块；`stop_reason === 'max_tokens'` 说明输出被截断，
 * 此时往往只有思考块有内容，整份响应按不可用处理，交给首条消息兜底。
 */
export function parseAnthropicTitle(body: unknown): string | null {
  const data = body as { stop_reason?: unknown; content?: unknown } | null
  if (!data || data.stop_reason === 'max_tokens' || !Array.isArray(data.content)) return null
  const text = data.content
    .filter((block): block is { type: 'text'; text: string } =>
      !!block
      && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string')
    .map((block) => block.text)
    .join('')
    .trim()
  return text || null
}

/**
 * 无法调用标题模型时，基于首条用户消息生成一个稳定兜底标题。
 *
 * ChatGPT (Codex) OAuth 使用 Pi SDK 的 Codex Responses 协议，不适配当前
 * @proma/core 的 Chat Completions / Messages 标题请求，因此需要本地兜底，
 * 避免会话长期停留在“新 Agent 会话”。
 */
export function createFallbackTitle(userMessage: string): string | null {
  const firstLine = userMessage
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?? userMessage.trim()

  const cleaned = firstLine
    .replace(MARKDOWN_PREFIX, '')
    .replace(WHITESPACE, ' ')
    .trim()

  return cleaned.slice(0, MAX_TITLE_LENGTH) || null
}
