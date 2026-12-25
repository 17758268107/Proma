/**
 * 开放 API 本地兼容网关
 *
 * 商业版把用户渠道包在 `https://api.proma.cool/v1` 后面；开源版没有云端，
 * 这里用 Node 内置 `node:http` 起一个**只监听 127.0.0.1** 的兼容网关，
 * 把 OpenAI Chat Completions / OpenAI Responses / Anthropic Messages 三种请求
 * 转发到用户在设置里已配置的渠道，复用仓库既有的渠道解析与协议/URL 组装逻辑：
 * - 渠道解析：`channel-manager` 的 `listChannels` / `getChannelById` / `resolveChannelRuntimeApiKey`
 * - 协议归类：`adapters/pi-model-registry` 的 `resolvePiApi`
 * - 上游 URL + 鉴权头：`@proma/core` 的 `getAdapter(provider).buildTitleRequest()`
 *   （各家 anthropic-version / User-Agent 特例都收敛在适配器里，这里不再重写）
 * - 代理出网：`proxy-fetch` 的 `getFetchFn(settings.proxy)`
 *
 * 安全默认值：默认关闭、只绑 127.0.0.1、按密钥滑窗限流、日志只打掩码。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { getAdapter, resolveAnthropicMessagesUrl, resolveOpenAIChatCompletionsUrl, resolveOpenAIResponsesUrl } from '@proma/core'
import type { Channel } from '@proma/shared'
import {
  createApiKey,
  deleteApiKey,
  evaluateApiKeyAccess,
  findApiKeyByPlaintext,
  listApiKeys,
  maskApiKey,
  revokeApiKey,
  setApiKeyEnabled,
  touchApiKeyUsage,
  type CreatedApiKey,
  type CreateApiKeyInput,
  type LocalApiKeyRecord,
  type LocalApiKeyView,
} from './api-key-store'
import { listChannels, resolveChannelRuntimeApiKey } from './channel-manager'
import { getEffectiveProxyUrl } from './proxy-settings-service'
import { getFetchFn } from './proxy-fetch'
import { getSettings, updateSettings } from './settings-service'
import { resolvePiApi } from './adapters/pi-model-registry'
import {
  OPEN_API_HOST,
  anthropicBodyToOpenAiChat,
  anthropicJsonToOpenAiChat,
  createSlidingWindowRateLimiter,
  dispatchOpenApiRequest,
  extractApiKeyFromHeaders,
  extractAnthropicUsage,
  extractOpenAiChatUsage,
  extractResponsesUsage,
  normalizeOpenApiSettings,
  openAiChatBodyToAnthropic,
  openAiChatBodyToResponses,
  openAiChatJsonToAnthropic,
  openAiChatJsonToResponses,
  openApiCorsHeaders,
  openApiError,
  responsesBodyToOpenAiChat,
  responsesJsonToOpenAiChat,
  sniffUsageFromSseText,
  type NormalizedOpenApiSettings,
  type OpenApiResponse,
  type SlidingWindowRateLimiter,
  type UpstreamUsage,
} from './openai-compat-protocol'

/** 请求体上限：8MB，够放长上下文，又能挡住误用/攻击。 */
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024
/** 用量嗅探只保留 SSE 尾部文本（usage 一般在最后一条）。 */
const MAX_SSE_SNIFF_CHARS = 256 * 1024

/** 渠道上游协议（与 Pi 的 api 家族一致）。 */
type ChannelProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai' | 'unsupported'

/** 服务器状态（返回给设置页，不含任何密钥信息）。 */
export interface OpenApiServerStatus {
  /** 设置里的开关 */
  enabled: boolean
  /** 当前是否真的在监听 */
  listening: boolean
  port: number
  baseUrl: string
  rateLimitPerMinute: number
  defaultChannelId?: string
  /** 最近一次启动失败原因（例如端口被占用） */
  error?: string
  startedAt?: number
}

/** 上游调用目标。 */
interface UpstreamTarget {
  channel: Channel
  protocol: ChannelProtocol
  url: string
  headers: Record<string, string>
}

let server: Server | null = null
let serverPort = 0
let serverStartedAt = 0
let lastStartError: string | null = null
let rateLimiter: SlidingWindowRateLimiter | null = null
let rateLimitPerMinute = 0
/** 同一密钥的滑窗上限变化时重建限流器。 */
let limiterSettingsKey = ''

// ===== 状态查询 =====

function currentSettings(): NormalizedOpenApiSettings {
  return normalizeOpenApiSettings(getSettings())
}

/** 当前网关状态。 */
export function getOpenApiServerStatus(): OpenApiServerStatus {
  const settings = currentSettings()
  return {
    enabled: settings.enabled,
    listening: server !== null,
    port: server ? serverPort : settings.port,
    baseUrl: `http://${OPEN_API_HOST}:${server ? serverPort : settings.port}/v1`,
    rateLimitPerMinute: settings.rateLimitPerMinute,
    ...(settings.defaultChannelId ? { defaultChannelId: settings.defaultChannelId } : {}),
    ...(lastStartError ? { error: lastStartError } : {}),
    ...(serverStartedAt ? { startedAt: serverStartedAt } : {}),
  }
}

// ===== 生命周期 =====

/** 开启网关（重复调用幂等；已在同端口监听则直接返回状态）。 */
export async function startOpenApiServer(): Promise<OpenApiServerStatus> {
  const settings = currentSettings()
  if (server && serverPort === settings.port) {
    return getOpenApiServerStatus()
  }
  if (server) {
    // 端口变了：先关旧再开新
    await stopOpenApiServer()
  }

  const limiterKey = `${settings.port}:${settings.rateLimitPerMinute}`
  if (limiterKey !== limiterSettingsKey || !rateLimiter) {
    rateLimiter = createSlidingWindowRateLimiter({ maxPerMinute: settings.rateLimitPerMinute, now: () => Date.now() })
    limiterSettingsKey = limiterKey
    rateLimitPerMinute = settings.rateLimitPerMinute
  }

  const next = createServer((req, res) => {
    void handleHttpRequest(req, res)
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      next.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      next.removeListener('error', onError)
      resolve()
    }
    next.once('error', onError)
    next.once('listening', onListening)
    // 只绑定回环地址，绝不监听 0.0.0.0
    next.listen(settings.port, OPEN_API_HOST)
  }).catch((error: NodeJS.ErrnoException) => {
    next.close()
    const detail = error?.code === 'EADDRINUSE'
      ? `端口 ${settings.port} 已被其它程序占用，请在「开放 API」页换一个端口（或先关闭占用该端口的程序），再点「立即重启服务」。`
      : `启动失败：${error?.message ?? String(error)}`
    lastStartError = detail
    console.error(`[开放API] ${detail}`)
    throw new Error(detail)
  })

  server = next
  serverPort = settings.port
  serverStartedAt = Date.now()
  lastStartError = null
  next.on('close', () => {
    if (server === next) {
      server = null
      serverPort = 0
      serverStartedAt = 0
    }
  })
  console.log(`[开放API] 已监听 http://${OPEN_API_HOST}:${settings.port}/v1（限流 ${settings.rateLimitPerMinute} 次/分钟/密钥）`)
  return getOpenApiServerStatus()
}

/** 关闭网关并清理（未启动时静默返回）。 */
export async function stopOpenApiServer(): Promise<OpenApiServerStatus> {
  const current = server
  if (!current) {
    rateLimiter = null
    limiterSettingsKey = ''
    return getOpenApiServerStatus()
  }
  await new Promise<void>((resolve) => {
    // Node 18.2+ 提供 closeAllConnections；不可用时靠 keep-alive 超时自然回收
    const closeAll = (current as unknown as { closeAllConnections?: () => void }).closeAllConnections
    closeAll?.call(current)
    current.close(() => resolve())
  })
  if (server === current) {
    server = null
    serverPort = 0
    serverStartedAt = 0
  }
  rateLimiter = null
  limiterSettingsKey = ''
  console.log('[开放API] 已停止监听')
  return getOpenApiServerStatus()
}

/** 按当前设置对齐网关状态：开了就启动，关了就停止。 */
export async function syncOpenApiServerFromSettings(): Promise<OpenApiServerStatus> {
  const settings = currentSettings()
  if (!settings.enabled) {
    await stopOpenApiServer()
    lastStartError = null
    return getOpenApiServerStatus()
  }
  try {
    return await startOpenApiServer()
  } catch {
    // 启动失败原因已写进 lastStartError
    return getOpenApiServerStatus()
  }
}

/** 写入开关并同步网关（设置页开关直接调这个，避免「改了没生效」）。 */
export async function setOpenApiEnabled(enabled: boolean): Promise<OpenApiServerStatus> {
  updateSettings({ openApiEnabled: enabled })
  return syncOpenApiServerFromSettings()
}

/** 写入端口并同步网关；正在监听时会先关后开，实现「立即重启服务」。 */
export async function restartOpenApiServerOnPort(port: number): Promise<OpenApiServerStatus> {
  updateSettings({ openApiPort: port })
  const settings = currentSettings()
  if (!settings.enabled) return getOpenApiServerStatus()
  await stopOpenApiServer()
  return startOpenApiServer()
}

// ===== 密钥管理（给 IPC 用，返回体不含哈希/明文，除 createKey 一次性明文）=====

export function listOpenApiKeysForUi(): LocalApiKeyView[] {
  return listApiKeys()
}

export function createOpenApiKeyForUi(input: CreateApiKeyInput): CreatedApiKey {
  return createApiKey(input)
}

export function setOpenApiKeyEnabledForUi(id: string, enabled: boolean): LocalApiKeyView[] {
  setApiKeyEnabled(id, enabled)
  return listApiKeys()
}

export function revokeOpenApiKeyForUi(id: string): LocalApiKeyView[] {
  revokeApiKey(id)
  return listApiKeys()
}

export function deleteOpenApiKeyForUi(id: string): LocalApiKeyView[] {
  deleteApiKey(id)
  return listApiKeys()
}

// ===== HTTP 适配 =====

/** 读取请求体（带大小上限）。 */
function readRequestBody(req: IncomingMessage): Promise<{ text: string; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_REQUEST_BODY_BYTES) {
        resolve({ text: '', tooLarge: true })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf-8'), tooLarge: false }))
    req.on('error', reject)
  })
}

function writeJson(res: ServerResponse, status: number, payload: unknown, cors: Record<string, string>, extra?: Record<string, string>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...cors,
    ...(extra ?? {}),
  })
  res.end(body)
}

/** 把 dispatch 的结果写回 socket。 */
function writeResponse(res: ServerResponse, result: OpenApiResponse, cors: Record<string, string>): void {
  if (result.stream) {
    const nodeStream = Readable.fromWeb(result.stream as unknown as import('node:stream/web').ReadableStream)
    const collected: string[] = []
    let collectedChars = 0
    nodeStream.on('data', (chunk: Buffer) => {
      if (collectedChars >= MAX_SSE_SNIFF_CHARS) return
      const text = chunk.toString('utf-8')
      collected.push(text)
      collectedChars += text.length
    })
    nodeStream.on('end', () => {
      try {
        result.onStreamEnd?.(collected.join(''))
      } catch (error) {
        console.error('[开放API] 用量记账失败:', error)
      }
    })
    nodeStream.on('error', (error) => {
      console.error('[开放API] 上游流中断:', error)
      res.destroy()
    })
    res.writeHead(result.status, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...cors,
    })
    nodeStream.pipe(res)
    return
  }
  writeJson(res, result.status, result.json ?? {}, cors, result.headers)
}

/** 日志：只打掩码，绝不打明文密钥。 */
function logRequest(direction: 'in' | 'out', detail: string): void {
  console.log(`[开放API] ${direction} ${detail}`)
}

async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? 'GET'
  const path = req.url ?? '/'
  const cors = openApiCorsHeaders(req.headers.origin)

  if (method === 'OPTIONS') {
    res.writeHead(204, cors)
    res.end()
    return
  }

  const parsed = extractApiKeyFromHeaders(req.headers)
  // 日志里只出现掩码（首尾各 4 位），绝不打完整密钥
  const keyHint = parsed.key ? `${parsed.source}:${maskApiKey(parsed.key)}` : 'anonymous'
  logRequest('in', `${method} ${path} (${keyHint})`)

  const bodyInfo = await readRequestBody(req)
  if (bodyInfo.tooLarge) {
    writeResponse(res, openApiError(413, 'invalid_request_error', '请求体超过 8MB 上限。', 'body_too_large'), cors)
    return
  }

  let record: LocalApiKeyRecord | null = null
  const started = Date.now()

  try {
    const result = await dispatchOpenApiRequest(
      { method, path, apiKey: parsed.key },
      {
        authenticate: (key) => {
          if (!key) {
            return openApiError(401, 'authentication_error', '缺少密钥：请使用 `Authorization: Bearer <key>` 或 `x-api-key: <key>`。', 'missing_api_key')
          }
          const found = findApiKeyByPlaintext(key)
          if (!found) {
            return openApiError(401, 'invalid_api_key', '密钥无效或已被删除。', 'invalid_api_key')
          }
          const decision = evaluateApiKeyAccess(found, Date.now())
          if (!decision.allowed) {
            return openApiError(decision.status, decision.type, decision.message, decision.type)
          }
          record = found
          return { ok: true, keyId: found.id }
        },
        checkRateLimit: (keyId) => {
          if (!rateLimiter) {
            return openApiError(503, 'api_error', '开放 API 服务未就绪，请在设置页重新启动。', 'server_not_ready')
          }
          const check = rateLimiter.check(keyId)
          if (!check.allowed) {
            return {
              ...openApiError(429, 'rate_limit_exceeded', `超过每分钟 ${rateLimitPerMinute} 次的本地限流上限，请稍后重试。`, 'rate_limit_exceeded'),
              headers: { 'Retry-After': String(check.retryAfterSeconds) },
            }
          }
          return { ok: true }
        },
        parseBody: () => {
          if (!bodyInfo.text.trim()) {
            return openApiError(400, 'invalid_request_error', '请求体为空。', 'empty_body')
          }
          try {
            const parsedBody = JSON.parse(bodyInfo.text) as unknown
            if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
              return openApiError(400, 'invalid_request_error', '请求体必须是 JSON 对象。', 'invalid_json')
            }
            return { ok: true, body: parsedBody as Record<string, unknown> }
          } catch {
            return openApiError(400, 'invalid_request_error', '请求体不是合法 JSON。', 'invalid_json')
          }
        },
        handleModels: () => handleModels(record),
        handleChatCompletions: (body) => handleChatCompletions(body, record),
        handleResponses: (body) => handleResponses(body, record),
        handleMessages: (body) => handleMessages(body, record),
      },
    )

    logRequest('out', `${method} ${path} -> ${result.status} (${Date.now() - started}ms)`)
    writeResponse(res, result, cors)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[开放API] 未处理异常:', error)
    writeResponse(res, openApiError(500, 'api_error', `本地开放 API 网关内部错误：${message}`, 'internal_error'), cors)
  }
}

// ===== 端点实现 =====

/** `GET /v1/models`：列出启用渠道里启用的模型（OpenAI 风格）。 */
function handleModels(record: LocalApiKeyRecord | null): OpenApiResponse {
  const data: Array<{ id: string; object: 'model'; owned_by: string }> = []
  for (const channel of listChannels().filter((item) => item.enabled)) {
    if (record?.allowedChannelId && channel.id !== record.allowedChannelId) continue
    for (const model of channel.models.filter((item) => item.enabled)) {
      data.push({ id: `${channel.id}/${model.id}`, object: 'model', owned_by: channel.name })
      // 同时暴露裸模型名，便于习惯 OpenAI 裸 model 名的客户端直接使用
      data.push({ id: model.id, object: 'model', owned_by: `${channel.name} (${channel.id})` })
    }
  }
  return { status: 200, json: { object: 'list', data } }
}

/** 解析请求要落到哪个渠道。 */
function resolveChannelForRequest(
  record: LocalApiKeyRecord | null,
  rawModel: unknown,
): { channel: Channel; modelId: string } | OpenApiResponse {
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    return openApiError(400, 'invalid_request_error', '缺少 `model`。可用 `渠道ID/模型ID` 明确指定渠道。', 'missing_model')
  }
  const model = rawModel.trim()
  const separatorIndex = model.indexOf('/')
  const explicitChannel = separatorIndex > 0 ? model.slice(0, separatorIndex) : null
  const modelId = separatorIndex > 0 ? model.slice(separatorIndex + 1) : model

  const settings = currentSettings()
  let candidates = listChannels().filter((channel) => channel.enabled)
  if (record?.allowedChannelId) {
    candidates = candidates.filter((channel) => channel.id === record.allowedChannelId)
    if (candidates.length === 0) {
      return openApiError(403, 'channel_not_allowed', '该密钥限定的渠道已被停用或删除。', 'channel_not_allowed')
    }
  }
  if (record?.allowedModelId && record.allowedModelId !== modelId) {
    return openApiError(403, 'model_not_allowed', `该密钥只允许模型 ${record.allowedModelId}。`, 'model_not_allowed')
  }

  if (explicitChannel) {
    const matched = candidates.find((channel) => channel.id === explicitChannel || channel.name === explicitChannel)
    if (!matched) {
      return openApiError(400, 'invalid_request_error', `找不到渠道「${explicitChannel}」，请用 /v1/models 里的 渠道ID/模型ID。`, 'unknown_channel')
    }
    return { channel: matched, modelId }
  }

  const matches = candidates.filter((channel) =>
    channel.models.length === 0 ? true : channel.models.some((item) => item.enabled && item.id === modelId),
  )
  if (matches.length === 0) {
    return openApiError(400, 'invalid_request_error', `没有任何启用渠道包含模型「${modelId}」。可用 /v1/models 查看，或用 渠道ID/模型ID 指定渠道。`, 'unknown_model')
  }
  const preferred = settings.defaultChannelId ? matches.find((channel) => channel.id === settings.defaultChannelId) : undefined
  return { channel: preferred ?? matches[0] as Channel, modelId }
}

/** 组装上游 URL + 鉴权头（复用适配器，避免重写各家特例）。 */
async function buildUpstreamTarget(channel: Channel, modelId: string): Promise<UpstreamTarget | OpenApiResponse> {
  const api = resolvePiApi(channel.provider) as ChannelProtocol
  if (api === 'google-generative-ai') {
    return openApiError(400, 'unsupported_channel_protocol', '该渠道是 Google Generative AI 协议，本地开放 API 网关只转发 OpenAI Chat / OpenAI Responses / Anthropic Messages 三种协议，请在设置里换用同类协议的渠道。', 'unsupported_protocol')
  }

  const runtimeApiKey = await resolveChannelRuntimeApiKey(channel.id)
  const probeModelId = modelId || channel.models.find((item) => item.enabled)?.id || 'default'
  // Responses 家族渠道统一走 openai-responses 适配器取 Responses URL 与鉴权头
  const adapterProvider = api === 'openai-responses' ? 'openai-responses' : channel.provider

  try {
    const request = getAdapter(adapterProvider).buildTitleRequest({
      baseUrl: channel.baseUrl,
      apiKey: runtimeApiKey,
      modelId: probeModelId,
      prompt: 'proma-openai-compat',
    })
    return {
      channel,
      protocol: api,
      url: request.url,
      headers: { ...(request.headers as Record<string, string>) },
    }
  } catch {
    // openai-codex / github-copilot / xai 等未注册适配器的 provider 走兜底 URL 组装
    if (api === 'anthropic-messages') {
      return {
        channel,
        protocol: api,
        url: resolveAnthropicMessagesUrl(channel.baseUrl, channel.provider),
        headers: { 'Content-Type': 'application/json', 'x-api-key': runtimeApiKey, 'anthropic-version': '2023-06-01' },
      }
    }
    if (api === 'openai-responses') {
      return {
        channel,
        protocol: api,
        url: resolveOpenAIResponsesUrl(channel.baseUrl, channel.provider),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtimeApiKey}` },
      }
    }
    return {
      channel,
      protocol: api,
      url: resolveOpenAIChatCompletionsUrl(channel.baseUrl, channel.provider),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtimeApiKey}` },
    }
  }
}

/** 把客户端 model 换成上游真实 model id。 */
function withUpstreamModel(body: Record<string, unknown>, modelId: string): Record<string, unknown> {
  return { ...body, model: modelId }
}

/** 发送一次上游请求（原样 body），走仓库统一的代理取法。 */
async function sendUpstream(target: UpstreamTarget, body: Record<string, unknown>): Promise<Response> {
  const proxyUrl = await getEffectiveProxyUrl()
  const fetchFn = getFetchFn(proxyUrl)
  return fetchFn(target.url, {
    method: 'POST',
    headers: target.headers,
    body: JSON.stringify(body),
  })
}

/** 上游返回的上游状态码/错误体尽量原样透出。 */
function passthroughUpstreamStatus(status: number): OpenApiResponse | null {
  if (status >= 200 && status < 300) return null
  return { status }
}

/** 记录用量（上游没给 usage 时记 0 并标记未上报）。 */
function recordUsage(record: LocalApiKeyRecord | null, modelId: string, usage: UpstreamUsage): void {
  touchApiKeyUsage(record?.id ?? '', { tokens: usage.tokens, reportedUsage: usage.reported, model: modelId })
}

/** 非流式：读取上游 JSON。 */
async function readUpstreamJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  if (!text.trim()) return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { raw: text }
  }
}

/** 跨协议不支持流式的统一错误（明确告诉调用方该走哪个原生端点）。 */
function streamingConversionUnsupported(from: ChannelProtocol, to: string): OpenApiResponse {
  const native = from === 'anthropic-messages'
    ? 'POST /v1/messages'
    : from === 'openai-responses'
      ? 'POST /v1/responses'
      : 'POST /v1/chat/completions'
  return openApiError(
    400,
    'streaming_conversion_unsupported',
    `该渠道上游协议是 ${from}，与当前端点不同；本地网关不做跨协议的 SSE 重组，请去掉 stream，或改用与渠道协议一致的原生端点（${native}）。`,
    'streaming_conversion_unsupported',
  )
}

/** 同协议：原样透传（含 SSE 字节级透传）。 */
async function forwardPassthrough(
  target: UpstreamTarget,
  body: Record<string, unknown>,
  record: LocalApiKeyRecord | null,
  usageReader: (json: Record<string, unknown>) => UpstreamUsage,
): Promise<OpenApiResponse> {
  const wantsStream = body.stream === true
  const response = await sendUpstream(target, body)
  const statusOverride = passthroughUpstreamStatus(response.status)
  const contentType = response.headers.get('content-type') ?? ''

  if (statusOverride) {
    const json = await readUpstreamJson(response)
    return { ...statusOverride, json }
  }

  if (wantsStream || contentType.includes('text/event-stream')) {
    if (!response.body) {
      return openApiError(502, 'api_error', '上游未返回可透传的流。', 'empty_upstream_stream')
    }
    const modelId = String(body.model ?? '')
    return {
      status: 200,
      stream: response.body as unknown as ReadableStream<Uint8Array>,
      onStreamEnd: (text) => recordUsage(record, modelId, sniffUsageFromSseText(text)),
    }
  }

  const json = await readUpstreamJson(response)
  recordUsage(record, String(body.model ?? ''), usageReader(json))
  return { status: 200, json }
}

/**
 * 非流式地把任意协议的上游调用统一成 OpenAI chat.completion JSON。
 *
 * 这是三种端点共用的「内部标准形」：先落到 chat.completion，再按调用方端点转回去。
 */
async function callUpstreamAsOpenAiChat(
  target: UpstreamTarget,
  chatBody: Record<string, unknown>,
): Promise<{ json: Record<string, unknown>; usage: UpstreamUsage } | OpenApiResponse> {
  if (target.protocol === 'openai-completions') {
    const response = await sendUpstream(target, chatBody)
    const json = await readUpstreamJson(response)
    if (!response.ok) return { status: response.status, json }
    return { json, usage: extractOpenAiChatUsage(json) }
  }
  if (target.protocol === 'anthropic-messages') {
    const response = await sendUpstream(target, openAiChatBodyToAnthropic(chatBody))
    const json = await readUpstreamJson(response)
    if (!response.ok) return { status: response.status, json }
    return { json: anthropicJsonToOpenAiChat(json, String(chatBody.model ?? '')), usage: extractAnthropicUsage(json) }
  }
  if (target.protocol === 'openai-responses') {
    const response = await sendUpstream(target, openAiChatBodyToResponses(chatBody))
    const json = await readUpstreamJson(response)
    if (!response.ok) return { status: response.status, json }
    return { json: responsesJsonToOpenAiChat(json, String(chatBody.model ?? '')), usage: extractResponsesUsage(json) }
  }
  return openApiError(400, 'unsupported_channel_protocol', `渠道协议 ${target.protocol} 不支持转发。`, 'unsupported_protocol')
}

/** `POST /v1/chat/completions` */
async function handleChatCompletions(body: Record<string, unknown>, record: LocalApiKeyRecord | null): Promise<OpenApiResponse> {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return openApiError(400, 'invalid_request_error', '缺少 `messages`。', 'missing_messages')
  }
  const resolved = resolveChannelForRequest(record, body.model)
  if ('status' in resolved) return resolved

  const target = await buildUpstreamTarget(resolved.channel, resolved.modelId)
  if ('status' in target) return target

  const upstreamBody = withUpstreamModel(body, resolved.modelId)
  if (target.protocol === 'openai-completions') {
    return forwardPassthrough(target, upstreamBody, record, extractOpenAiChatUsage)
  }
  if (body.stream === true) return streamingConversionUnsupported(target.protocol, 'chat.completion.chunk')

  const result = await callUpstreamAsOpenAiChat(target, upstreamBody)
  if ('status' in result) return result
  recordUsage(record, resolved.modelId, result.usage)
  return { status: 200, json: result.json }
}

/** `POST /v1/responses` */
async function handleResponses(body: Record<string, unknown>, record: LocalApiKeyRecord | null): Promise<OpenApiResponse> {
  if (body.input === undefined || body.input === null) {
    return openApiError(400, 'invalid_request_error', '缺少 `input`（字符串或 item 数组）。', 'missing_input')
  }
  const resolved = resolveChannelForRequest(record, body.model)
  if ('status' in resolved) return resolved

  const target = await buildUpstreamTarget(resolved.channel, resolved.modelId)
  if ('status' in target) return target

  const upstreamBody = withUpstreamModel(body, resolved.modelId)
  if (target.protocol === 'openai-responses') {
    return forwardPassthrough(target, upstreamBody, record, extractResponsesUsage)
  }
  // 收缩：Responses 流式只在渠道本身就是 Responses 协议时支持，否则明确 400
  if (body.stream === true) {
    return openApiError(
      400,
      'streaming_conversion_unsupported',
      `Responses 流式仅支持上游本身就是 OpenAI Responses 协议的渠道；当前渠道协议是 ${target.protocol}，请去掉 stream 使用非流式，或改用 /v1/chat/completions 的 stream。`,
      'responses_stream_unsupported',
    )
  }

  const chatBody = responsesBodyToOpenAiChat(upstreamBody)
  const result = await callUpstreamAsOpenAiChat(target, chatBody)
  if ('status' in result) return result
  recordUsage(record, resolved.modelId, result.usage)
  return { status: 200, json: openAiChatJsonToResponses(result.json, resolved.modelId) }
}

/** `POST /v1/messages`（Anthropic Messages，key 走 x-api-key） */
async function handleMessages(body: Record<string, unknown>, record: LocalApiKeyRecord | null): Promise<OpenApiResponse> {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return openApiError(400, 'invalid_request_error', '缺少 `messages`。', 'missing_messages')
  }
  const resolved = resolveChannelForRequest(record, body.model)
  if ('status' in resolved) return resolved

  const target = await buildUpstreamTarget(resolved.channel, resolved.modelId)
  if ('status' in target) return target

  const upstreamBody = withUpstreamModel(body, resolved.modelId)
  if (target.protocol === 'anthropic-messages') {
    return forwardPassthrough(target, upstreamBody, record, extractAnthropicUsage)
  }
  if (body.stream === true) return streamingConversionUnsupported(target.protocol, 'anthropic message stream')

  const chatBody = anthropicBodyToOpenAiChat(upstreamBody)
  const result = await callUpstreamAsOpenAiChat(target, chatBody)
  if ('status' in result) return result
  recordUsage(record, resolved.modelId, result.usage)
  return { status: 200, json: openAiChatJsonToAnthropic(result.json, resolved.modelId) }
}
