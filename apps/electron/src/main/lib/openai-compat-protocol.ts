/**
 * 开放 API（本地兼容网关）纯逻辑
 *
 * 这里只放「不碰网络、不碰 Electron、不碰磁盘」的部分，便于单测：
 * - 设置项归一化与默认值
 * - OpenAI / Anthropic 风格的错误体
 * - 鉴权头解析、本机 CORS、滑窗限流
 * - 路由分发（handler 可注入，不起真实端口）
 * - 三种协议之间的请求体 / 响应体转换与用量提取
 *
 * 网关的 HTTP 服务器与上游转发在同目录的 `openai-compat-server.ts`。
 */

// ===== 设置项归一化 =====

/** 开放 API 在 AppSettings 里的字段切片。 */
export interface OpenApiSettingsSlice {
  openApiEnabled?: boolean
  openApiPort?: number
  openApiDefaultChannelId?: string
  openApiRateLimitPerMinute?: number
}

/** 归一化后的开放 API 设置。 */
export interface NormalizedOpenApiSettings {
  enabled: boolean
  port: number
  defaultChannelId?: string
  rateLimitPerMinute: number
}

/** 默认端口：刻意选一个不常见的端口，避开常见开发服务。 */
export const OPEN_API_DEFAULT_PORT = 3927
/** 默认每分钟限流。 */
export const OPEN_API_DEFAULT_RATE_LIMIT_PER_MINUTE = 60
/** 只绑定回环地址，绝不监听 0.0.0.0。 */
export const OPEN_API_HOST = '127.0.0.1'

/** 归一化端口：非法值回落默认端口。 */
export function normalizeOpenApiPort(value: unknown): number {
  const port = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(port)) return OPEN_API_DEFAULT_PORT
  const rounded = Math.floor(port)
  if (rounded < 1 || rounded > 65535) return OPEN_API_DEFAULT_PORT
  return rounded
}

/** 归一化限流：非法值回落默认值，范围 1-100000。 */
export function normalizeOpenApiRateLimit(value: unknown): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(raw)) return OPEN_API_DEFAULT_RATE_LIMIT_PER_MINUTE
  const rounded = Math.floor(raw)
  if (rounded < 1) return OPEN_API_DEFAULT_RATE_LIMIT_PER_MINUTE
  return Math.min(rounded, 100_000)
}

/** 归一化整组开放 API 设置（默认关闭）。 */
export function normalizeOpenApiSettings(input: OpenApiSettingsSlice | undefined | null): NormalizedOpenApiSettings {
  const defaultChannelId = typeof input?.openApiDefaultChannelId === 'string'
    ? input.openApiDefaultChannelId.trim()
    : ''
  return {
    enabled: input?.openApiEnabled === true,
    port: normalizeOpenApiPort(input?.openApiPort),
    rateLimitPerMinute: normalizeOpenApiRateLimit(input?.openApiRateLimitPerMinute),
    ...(defaultChannelId ? { defaultChannelId } : {}),
  }
}

/** 归一化结果再映射回 AppSettings 字段名，供 settings-service 直接展开写入。 */
export function openApiSettingsPatch(input: OpenApiSettingsSlice | undefined | null): OpenApiSettingsSlice {
  const normalized = normalizeOpenApiSettings(input)
  return {
    openApiEnabled: normalized.enabled,
    openApiPort: normalized.port,
    openApiRateLimitPerMinute: normalized.rateLimitPerMinute,
    ...(normalized.defaultChannelId ? { openApiDefaultChannelId: normalized.defaultChannelId } : {}),
  }
}

// ===== 错误体 =====

/** OpenAI / Anthropic 一致的错误体形状。 */
export interface OpenApiErrorBody {
  error: {
    type: string
    message: string
    code?: string
  }
}

/** HTTP 响应（JSON 或 SSE 字节流二选一）。 */
export interface OpenApiResponse {
  status: number
  headers?: Record<string, string>
  /** JSON 响应体；与 stream 互斥。 */
  json?: unknown
  /** 原样透传的上游 SSE 字节流；与 json 互斥。 */
  stream?: ReadableStream<Uint8Array> | null
  /** 透传流结束后的回调（只用于用量记账，不改变透传字节）。 */
  onStreamEnd?: (collectedText: string) => void
}

/** 构造统一错误响应。 */
export function openApiError(
  status: number,
  type: string,
  message: string,
  code?: string,
): OpenApiResponse {
  const body: OpenApiErrorBody = { error: { type, message, ...(code ? { code } : {}) } }
  return { status, json: body }
}

// ===== 鉴权头解析 =====

/** 鉴权头来源，便于日志区分。 */
export type OpenApiAuthSource = 'authorization' | 'x-api-key' | 'none'

export interface ParsedOpenApiKey {
  key: string | null
  source: OpenApiAuthSource
}

/**
 * 从请求头取密钥：`Authorization: Bearer <key>` 优先于 `x-api-key`。
 *
 * Anthropic 官方走 `x-api-key`，OpenAI 走 Bearer；两种都接受，Bearer 优先。
 */
export function extractApiKeyFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): ParsedOpenApiKey {
  const readHeader = (name: string): string | null => {
    const wanted = name.toLowerCase()
    let raw: string | string[] | undefined
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted) {
        raw = value
        break
      }
    }
    const value = Array.isArray(raw) ? raw[0] : raw
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }

  const authorization = readHeader('authorization')
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization)
    if (match?.[1]) return { key: match[1].trim(), source: 'authorization' }
    // 允许裸 key（部分客户端不加 Bearer 前缀）
    if (!authorization.includes(' ')) return { key: authorization, source: 'authorization' }
  }

  const apiKey = readHeader('x-api-key')
  if (apiKey) return { key: apiKey, source: 'x-api-key' }

  return { key: null, source: 'none' }
}

// ===== 本机 CORS =====

/**
 * 只放行本机来源：无 Origin（curl / 服务端调用）或 localhost / 127.0.0.1 / [::1]。
 * 通配 `*` 太宽，这里显式收窄。
 */
export function isAllowedOpenApiOrigin(origin: string | undefined | null): boolean {
  if (!origin || origin === 'null') return true
  try {
    const url = new URL(origin)
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1'
  } catch {
    return false
  }
}

/** OPTIONS 预检与实际响应共用的 CORS 头。 */
export function openApiCorsHeaders(origin: string | undefined | null): Record<string, string> {
  if (!isAllowedOpenApiOrigin(origin)) return {}
  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
    'Access-Control-Allow-Headers': 'Authorization, X-Api-Key, Content-Type, Anthropic-Version, Anthropic-Beta, X-Requested-With',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  }
}

// ===== 滑窗限流 =====

export interface SlidingWindowRateLimiter {
  /** 记录一次请求并返回是否放行。 */
  check(bucketId: string, weight?: number): { allowed: boolean; retryAfterSeconds: number }
}

/**
 * 每分钟滑动窗口限流（内存，进程重启即清零）。
 *
 * @param maxPerMinute 每分钟上限
 * @param now 注入的时钟，便于单测
 */
export function createSlidingWindowRateLimiter(options: {
  maxPerMinute: number
  now: () => number
}): SlidingWindowRateLimiter {
  const windowMs = 60_000
  const buckets = new Map<string, number[]>()

  return {
    check(bucketId: string, weight = 1) {
      const now = options.now()
      const cutoff = now - windowMs
      const hits = (buckets.get(bucketId) ?? []).filter((at) => at > cutoff)
      if (hits.length + weight > options.maxPerMinute) {
        buckets.set(bucketId, hits)
        const oldest = hits[0] ?? now
        const retryAfterMs = Math.max(0, oldest + windowMs - now)
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) }
      }
      for (let index = 0; index < weight; index += 1) hits.push(now)
      buckets.set(bucketId, hits)
      return { allowed: true, retryAfterSeconds: 0 }
    },
  }
}

// ===== 路由与分发 =====

/** 网关支持的端点。 */
export type OpenApiRouteKind = 'models' | 'chat-completions' | 'responses' | 'messages'

/** 路径 + 方法解析结果。 */
export type OpenApiRouteResolution =
  | { readonly kind: 'route'; readonly route: OpenApiRouteKind; readonly method: 'GET' | 'POST' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'method-not-allowed'; readonly route: OpenApiRouteKind; readonly method: 'GET' | 'POST' }

/** 支持的端点与各自要求的方法。 */
const ROUTE_TABLE: ReadonlyArray<{ readonly path: string; readonly route: OpenApiRouteKind; readonly method: 'GET' | 'POST' }> = [
  { path: '/v1/models', route: 'models', method: 'GET' },
  { path: '/v1/chat/completions', route: 'chat-completions', method: 'POST' },
  { path: '/v1/responses', route: 'responses', method: 'POST' },
  { path: '/v1/messages', route: 'messages', method: 'POST' },
]

/** 解析路径与方法：其它 404、方法不符 405。 */
export function resolveOpenApiRoute(method: string, path: string): OpenApiRouteResolution {
  const normalizedPath = path.split('?')[0]?.replace(/\/$/, '') || '/'
  const upperMethod = method.toUpperCase()
  const exact = ROUTE_TABLE.find((entry) => entry.path === normalizedPath)
  if (exact) {
    if (exact.method === upperMethod) return { kind: 'route', route: exact.route, method: exact.method }
    return { kind: 'method-not-allowed', route: exact.route, method: exact.method }
  }
  // 常见变体（/models、/v1/model）仍按 404 处理，避免悄悄改变语义
  return { kind: 'not-found' }
}

/** 分发入参：HTTP 层已解析出方法、路径与密钥。 */
export interface OpenApiDispatchRequest {
  method: string
  path: string
  /** 从鉴权头解析出的密钥；未携带为 null。 */
  apiKey: string | null
}

/** 分发上下文：鉴权与限流由外部注入，路由 handler 也可整体替换。 */
export interface OpenApiDispatchContext {
  /** 校验密钥；失败直接返回 401/403/429 响应。 */
  authenticate(key: string | null): OpenApiResponse | { ok: true; keyId: string }
  /** 限流；失败返回 429 响应。 */
  checkRateLimit(keyId: string): OpenApiResponse | { ok: true }
  /** 解析请求体（非法 JSON 时返回错误响应）。 */
  parseBody(): OpenApiResponse | { ok: true; body: Record<string, unknown> }
  handleModels(): OpenApiResponse | Promise<OpenApiResponse>
  handleChatCompletions(body: Record<string, unknown>): OpenApiResponse | Promise<OpenApiResponse>
  handleResponses(body: Record<string, unknown>): OpenApiResponse | Promise<OpenApiResponse>
  handleMessages(body: Record<string, unknown>): OpenApiResponse | Promise<OpenApiResponse>
}

/** 判断注入的 handler 返回值是「成功上下文」还是「HTTP 响应」。 */
function isDispatchResponse(value: OpenApiResponse | { ok: boolean }): value is OpenApiResponse {
  return (value as { ok?: boolean }).ok !== true
}

/**
 * 路由分发（纯调度，不碰 socket）。
 *
 * 单测直接注入 fake context 即可覆盖 404 / 405 / 401 / 429 / 正常分发。
 */
export async function dispatchOpenApiRequest(
  request: OpenApiDispatchRequest,
  context: OpenApiDispatchContext,
): Promise<OpenApiResponse> {
  const route = resolveOpenApiRoute(request.method, request.path)
  if (route.kind === 'not-found') {
    return openApiError(404, 'not_found_error', '未知的开放 API 路径。可用端点：GET /v1/models、POST /v1/chat/completions、POST /v1/responses、POST /v1/messages。', 'unknown_path')
  }
  if (route.kind === 'method-not-allowed') {
    return openApiError(405, 'invalid_request_error', `${route.route} 端点只接受 ${route.method}。`, 'method_not_allowed')
  }

  const auth = context.authenticate(request.apiKey)
  if (isDispatchResponse(auth)) return auth

  const limit = context.checkRateLimit(auth.keyId)
  if (isDispatchResponse(limit)) return limit

  if (route.route === 'models') return context.handleModels()

  const parsed = context.parseBody()
  if (isDispatchResponse(parsed)) return parsed

  switch (route.route) {
    case 'chat-completions':
      return context.handleChatCompletions(parsed.body)
    case 'responses':
      return context.handleResponses(parsed.body)
    case 'messages':
      return context.handleMessages(parsed.body)
    default:
      return openApiError(404, 'not_found_error', '未知的开放 API 路径。', 'unknown_path')
  }
}

// ===== 消息形态 =====

/** OpenAI Chat 消息（宽松形态，尽量原样透传）。 */
export interface OpenAiChatMessage {
  role: string
  content: unknown
  name?: string
  tool_call_id?: string
  tool_calls?: unknown[]
  [key: string]: unknown
}

/** 从 OpenAI content（字符串或多模态数组）里抽出纯文本。 */
export function flattenOpenAiContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('')
}

/**
 * Responses `input` → OpenAI messages。
 *
 * 接受字符串、`{role, content}` 数组、`{type:'message'|'function_call'|'function_call_output'}` 数组。
 */
export function responsesInputToMessages(input: unknown, instructions?: unknown): OpenAiChatMessage[] {
  const messages: OpenAiChatMessage[] = []
  if (typeof instructions === 'string' && instructions.trim()) {
    messages.push({ role: 'system', content: instructions.trim() })
  }

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
    return messages
  }
  if (!Array.isArray(input)) return messages

  for (const item of input) {
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>

    if (record.type === 'function_call') {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: typeof record.call_id === 'string' ? record.call_id : typeof record.id === 'string' ? record.id : '',
          type: 'function',
          function: {
            name: typeof record.name === 'string' ? record.name : '',
            arguments: typeof record.arguments === 'string' ? record.arguments : '',
          },
        }],
      })
      continue
    }
    if (record.type === 'function_call_output') {
      messages.push({
        role: 'tool',
        content: typeof record.output === 'string' ? record.output : JSON.stringify(record.output ?? ''),
        tool_call_id: typeof record.call_id === 'string' ? record.call_id : '',
      })
      continue
    }

    const role = typeof record.role === 'string' ? record.role : 'user'
    messages.push({ role, content: normalizeResponsesContent(record.content) })
  }
  return messages
}

/** Responses 的 content（字符串 / input_text / output_text 数组）→ OpenAI content。 */
function normalizeResponsesContent(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content ?? ''
  return content.map((part) => {
    if (typeof part === 'string') return { type: 'text', text: part }
    if (!part || typeof part !== 'object') return { type: 'text', text: '' }
    const record = part as Record<string, unknown>
    if (record.type === 'input_text' || record.type === 'output_text' || record.type === 'text') {
      return { type: 'text', text: typeof record.text === 'string' ? record.text : '' }
    }
    if (record.type === 'input_image') return { type: 'image_url', image_url: { url: String(record.image_url ?? record.url ?? '') } }
    return { type: 'text', text: typeof record.text === 'string' ? record.text : '' }
  })
}

/** Anthropic `system`（字符串或 text 块数组）→ 字符串。 */
export function flattenAnthropicSystem(system: unknown): string {
  if (typeof system === 'string') return system.trim()
  if (!Array.isArray(system)) return ''
  return system
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      const record = block as Record<string, unknown>
      return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
    })
    .filter(Boolean)
    .join('\n\n')
}

/** Anthropic messages → OpenAI messages（system 提升为独立字段后再回填）。 */
export function anthropicMessagesToOpenAi(body: Record<string, unknown>): OpenAiChatMessage[] {
  const messages: OpenAiChatMessage[] = []
  const systemText = flattenAnthropicSystem(body.system)
  if (systemText) messages.push({ role: 'system', content: systemText })

  const raw = Array.isArray(body.messages) ? body.messages : []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const role = typeof record.role === 'string' ? record.role : 'user'
    const content = record.content

    if (typeof content === 'string') {
      messages.push({ role, content })
      continue
    }
    if (!Array.isArray(content)) {
      messages.push({ role, content: '' })
      continue
    }

    const textParts: string[] = []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const part = block as Record<string, unknown>
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text)
      } else if (part.type === 'tool_use') {
        messages.push({
          role: 'assistant',
          content: textParts.join(''),
          tool_calls: [{
            id: typeof part.id === 'string' ? part.id : '',
            type: 'function',
            function: { name: typeof part.name === 'string' ? part.name : '', arguments: JSON.stringify(part.input ?? {}) },
          }],
        })
        textParts.length = 0
      } else if (part.type === 'tool_result') {
        messages.push({
          role: 'tool',
          content: typeof part.content === 'string' ? part.content : flattenOpenAiContent(part.content),
          tool_call_id: typeof part.tool_use_id === 'string' ? part.tool_use_id : '',
        })
      }
    }
    if (textParts.length > 0 || messages.length === 0) {
      messages.push({ role, content: textParts.join('') })
    }
  }
  return messages
}

/** OpenAI messages → Anthropic `{ system, messages }`。 */
export function openAiMessagesToAnthropic(messages: OpenAiChatMessage[]): {
  system?: string
  messages: Array<{ role: string; content: unknown }>
} {
  const systemParts: string[] = []
  const converted: Array<{ role: string; content: unknown }> = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role
    if (role === 'system' || role === 'developer') {
      const text = flattenOpenAiContent(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === 'tool') {
      converted.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: message.tool_call_id ?? '', content: flattenOpenAiContent(message.content) }],
      })
      continue
    }
    converted.push({ role: role === 'assistant' ? 'assistant' : 'user', content: message.content ?? '' })
  }
  const system = systemParts.join('\n\n')
  return { ...(system ? { system } : {}), messages: converted }
}

/** 允许从客户端 body 原样透传到上游的常见采样参数。 */
export function pickPassthroughParams(body: Record<string, unknown>): Record<string, unknown> {
  const keys = [
    'temperature', 'top_p', 'top_k', 'presence_penalty', 'frequency_penalty',
    'stop', 'seed', 'response_format', 'tools', 'tool_choice', 'parallel_tool_calls',
    'user', 'n', 'logit_bias', 'reasoning_effort',
  ] as const
  const picked: Record<string, unknown> = {}
  for (const key of keys) {
    if (body[key] !== undefined) picked[key] = body[key]
  }
  return picked
}

/** OpenAI Chat body → Anthropic Messages body。 */
export function openAiChatBodyToAnthropic(body: Record<string, unknown>): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? (body.messages as OpenAiChatMessage[]) : []
  const anthropic = openAiMessagesToAnthropic(messages)
  const maxTokens = firstPositiveNumber(body.max_tokens, body.max_completion_tokens) ?? 4096
  return {
    model: body.model,
    max_tokens: maxTokens,
    ...anthropic,
    ...(body.stream === true ? { stream: true } : {}),
    ...pickPassthroughParams(body),
  }
}

/** OpenAI Chat body → Responses body。 */
export function openAiChatBodyToResponses(body: Record<string, unknown>): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? (body.messages as OpenAiChatMessage[]) : []
  const systemParts = messages
    .filter((message) => message.role === 'system' || message.role === 'developer')
    .map((message) => flattenOpenAiContent(message.content))
    .filter(Boolean)
  const input = messages.filter((message) => message.role !== 'system' && message.role !== 'developer')
  const maxTokens = firstPositiveNumber(body.max_tokens, body.max_completion_tokens)
  return {
    model: body.model,
    input,
    ...(systemParts.length > 0 ? { instructions: systemParts.join('\n\n') } : {}),
    ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
    ...(body.stream === true ? { stream: true } : {}),
    ...pickPassthroughParams(body),
  }
}

/** Anthropic Messages body → OpenAI Chat body。 */
export function anthropicBodyToOpenAiChat(body: Record<string, unknown>): Record<string, unknown> {
  const messages = anthropicMessagesToOpenAi(body)
  const maxTokens = firstPositiveNumber(body.max_tokens) ?? 4096
  const stop = Array.isArray(body.stop_sequences) ? body.stop_sequences : undefined
  return {
    model: body.model,
    messages,
    max_tokens: maxTokens,
    ...(body.stream === true ? { stream: true } : {}),
    ...(stop ? { stop } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === 'number' ? { top_p: body.top_p } : {}),
  }
}

/** Responses body → OpenAI Chat body。 */
export function responsesBodyToOpenAiChat(body: Record<string, unknown>): Record<string, unknown> {
  const maxTokens = firstPositiveNumber(body.max_output_tokens, body.max_tokens)
  return {
    model: body.model,
    messages: responsesInputToMessages(body.input, body.instructions),
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
    ...(body.stream === true ? { stream: true } : {}),
    ...pickPassthroughParams(body),
  }
}

function firstPositiveNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
  }
  return undefined
}

// ===== 响应体转换（跨协议、仅非流式使用）=====

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

/** Anthropic Messages JSON → OpenAI chat.completion JSON。 */
export function anthropicJsonToOpenAiChat(json: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const content = Array.isArray(json.content) ? json.content : []
  const text = content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      const record = block as Record<string, unknown>
      return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
    })
    .filter(Boolean)
    .join('')
  const usage = (json.usage ?? {}) as Record<string, unknown>
  const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
  return {
    id: typeof json.id === 'string' ? json.id : `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: nowSeconds(),
    model: typeof json.model === 'string' ? json.model : requestedModel,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text },
      finish_reason: mapAnthropicStopReason(json.stop_reason),
    }],
    usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  }
}

function mapAnthropicStopReason(reason: unknown): string {
  if (reason === 'max_tokens') return 'length'
  if (reason === 'tool_use') return 'tool_calls'
  return 'stop'
}

/** Responses JSON → OpenAI chat.completion JSON。 */
export function responsesJsonToOpenAiChat(json: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const output = Array.isArray(json.output) ? json.output : []
  const textParts: string[] = []
  const toolCalls: unknown[] = []
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record.type === 'message' && Array.isArray(record.content)) {
      for (const part of record.content) {
        if (!part || typeof part !== 'object') continue
        const partRecord = part as Record<string, unknown>
        if (typeof partRecord.text === 'string') textParts.push(partRecord.text)
      }
    } else if (record.type === 'function_call') {
      toolCalls.push({
        id: typeof record.call_id === 'string' ? record.call_id : '',
        type: 'function',
        function: { name: typeof record.name === 'string' ? record.name : '', arguments: typeof record.arguments === 'string' ? record.arguments : '' },
      })
    }
  }
  const usage = (json.usage ?? {}) as Record<string, unknown>
  const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
  return {
    id: typeof json.id === 'string' ? json.id : `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: nowSeconds(),
    model: typeof json.model === 'string' ? json.model : requestedModel,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: textParts.join(''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: json.status === 'incomplete' ? 'length' : toolCalls.length > 0 ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  }
}

function readOpenAiUsage(json: Record<string, unknown>): { prompt: number; completion: number; total: number } {
  const usage = (json.usage ?? {}) as Record<string, unknown>
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
  const completion = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
  const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : prompt + completion
  return { prompt, completion, total }
}

/** 从 OpenAI Chat 响应正文里取 assistant 文本。 */
function readOpenAiAssistantText(json: Record<string, unknown>): string {
  const choices = Array.isArray(json.choices) ? json.choices : []
  const first = choices[0] as Record<string, unknown> | undefined
  const message = (first?.message ?? {}) as Record<string, unknown>
  return typeof message.content === 'string' ? message.content : ''
}

/** OpenAI Chat JSON → Anthropic Messages JSON。 */
export function openAiChatJsonToAnthropic(json: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const usage = readOpenAiUsage(json)
  const choices = Array.isArray(json.choices) ? json.choices : []
  const finishReason = (choices[0] as Record<string, unknown> | undefined)?.finish_reason
  return {
    id: `msg_${typeof json.id === 'string' ? json.id.replace(/^chatcmpl-?/, '') : Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: typeof json.model === 'string' ? json.model : requestedModel,
    content: [{ type: 'text', text: readOpenAiAssistantText(json) }],
    stop_reason: finishReason === 'length' ? 'max_tokens' : finishReason === 'tool_calls' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: usage.prompt, output_tokens: usage.completion },
  }
}

/** OpenAI Chat JSON → Responses JSON。 */
export function openAiChatJsonToResponses(json: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  const usage = readOpenAiUsage(json)
  const text = readOpenAiAssistantText(json)
  const id = typeof json.id === 'string' ? json.id : `resp_${Date.now()}`
  return {
    id: id.startsWith('resp_') ? id : `resp_${id}`,
    object: 'response',
    created_at: typeof json.created === 'number' ? json.created : nowSeconds(),
    status: 'completed',
    error: null,
    model: typeof json.model === 'string' ? json.model : requestedModel,
    output: [{
      type: 'message',
      id: `msg_${id}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }],
    output_text: [text],
    usage: { input_tokens: usage.prompt, output_tokens: usage.completion, total_tokens: usage.total },
  }
}

// ===== 用量提取 =====

/** 上游用量（拿不到时 tokens 记 0 并标记 reported=false）。 */
export interface UpstreamUsage {
  tokens: number
  reported: boolean
}

function usageFromParts(prompt: number, completion: number, total: number): UpstreamUsage {
  if (prompt === 0 && completion === 0 && total === 0) return { tokens: 0, reported: false }
  return { tokens: total > 0 ? total : prompt + completion, reported: true }
}

/** OpenAI Chat 非流式响应用量。 */
export function extractOpenAiChatUsage(json: Record<string, unknown>): UpstreamUsage {
  const usage = (json.usage ?? {}) as Record<string, unknown>
  if (json.usage === undefined) return { tokens: 0, reported: false }
  return usageFromParts(
    typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
    typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
    typeof usage.total_tokens === 'number' ? usage.total_tokens : 0,
  )
}

/** Anthropic Messages 非流式响应用量。 */
export function extractAnthropicUsage(json: Record<string, unknown>): UpstreamUsage {
  if (json.usage === undefined) return { tokens: 0, reported: false }
  const usage = json.usage as Record<string, unknown>
  const prompt = (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0)
    + (typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0)
    + (typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0)
  const completion = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
  return usageFromParts(prompt, completion, prompt + completion)
}

/** Responses 非流式响应用量。 */
export function extractResponsesUsage(json: Record<string, unknown>): UpstreamUsage {
  if (json.usage === undefined) return { tokens: 0, reported: false }
  const usage = json.usage as Record<string, unknown>
  return usageFromParts(
    typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    typeof usage.total_tokens === 'number' ? usage.total_tokens : 0,
  )
}

/**
 * 从透传的 SSE 文本里尽力嗅探 usage（不改变透传字节，只用于记账）。
 *
 * OpenAI 需要 `stream_options.include_usage`，Anthropic 在 message_delta 里带 usage；
 * 都没有时返回 reported=false，UI 会标注「上游未返回用量」。
 */
export function sniffUsageFromSseText(text: string): UpstreamUsage {
  let best: UpstreamUsage = { tokens: 0, reported: false }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>
    const candidate = extractOpenAiChatUsage(record).reported
      ? extractOpenAiChatUsage(record)
      : extractAnthropicUsage(record)
    if (candidate.reported) best = candidate
  }
  return best
}
