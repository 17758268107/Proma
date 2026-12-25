/**
 * openai-compat-protocol 纯逻辑单测
 *
 * 覆盖：鉴权头解析、限流滑窗（注入 clock）、路由与分发（404/405/401/429/正常）、
 * Responses input → messages、Anthropic 请求/响应互转、错误体形状、用量提取。
 * 不起真实 HTTP 服务，也不碰磁盘与渠道配置。
 */

import { describe, expect, test } from 'bun:test'
import {
  anthropicBodyToOpenAiChat,
  anthropicJsonToOpenAiChat,
  anthropicMessagesToOpenAi,
  createSlidingWindowRateLimiter,
  dispatchOpenApiRequest,
  extractApiKeyFromHeaders,
  extractAnthropicUsage,
  extractOpenAiChatUsage,
  extractResponsesUsage,
  flattenAnthropicSystem,
  isAllowedOpenApiOrigin,
  normalizeOpenApiPort,
  normalizeOpenApiRateLimit,
  normalizeOpenApiSettings,
  openApiCorsHeaders,
  openApiError,
  openAiChatJsonToAnthropic,
  openAiMessagesToAnthropic,
  openApiSettingsPatch,
  responsesInputToMessages,
  resolveOpenApiRoute,
  sniffUsageFromSseText,
  type OpenApiDispatchContext,
  type OpenApiResponse,
} from './openai-compat-protocol'

/** 构造一个全部放行的 context，只让指定 handler 返回预设响应。 */
function makeContext(
  overrides: Partial<OpenApiDispatchContext> = {},
): OpenApiDispatchContext {
  return {
    authenticate: () => ({ ok: true, keyId: 'key-1' }),
    checkRateLimit: () => ({ ok: true }),
    parseBody: () => ({ ok: true, body: {} }),
    handleModels: () => ({ status: 200, json: { object: 'list', data: [] } }),
    handleChatCompletions: () => ({ status: 200, json: { object: 'chat.completion' } }),
    handleResponses: () => ({ status: 200, json: { object: 'response' } }),
    handleMessages: () => ({ status: 200, json: { type: 'message' } }),
    ...overrides,
  }
}

describe('normalizeOpenApiSettings', () => {
  test('缺省为关闭、3927 端口、60 次限流', () => {
    expect(normalizeOpenApiSettings({})).toEqual({
      enabled: false,
      port: 3927,
      rateLimitPerMinute: 60,
    })
  })

  test('只有显式 true 才算开启', () => {
    expect(normalizeOpenApiSettings({ openApiEnabled: true }).enabled).toBe(true)
    expect(normalizeOpenApiSettings({ openApiEnabled: 'true' as unknown as boolean }).enabled).toBe(false)
  })

  test('端口与限流非法值回落到默认', () => {
    expect(normalizeOpenApiPort(0)).toBe(3927)
    expect(normalizeOpenApiPort(70_000)).toBe(3927)
    expect(normalizeOpenApiPort('not-a-port')).toBe(3927)
    expect(normalizeOpenApiPort('4100')).toBe(4100)
    expect(normalizeOpenApiRateLimit(-1)).toBe(60)
    expect(normalizeOpenApiRateLimit(0)).toBe(60)
    expect(normalizeOpenApiRateLimit(500)).toBe(500)
    expect(normalizeOpenApiRateLimit(500_000)).toBe(100_000)
  })

  test('patch 写回 AppSettings 字段名', () => {
    expect(openApiSettingsPatch({ openApiEnabled: true, openApiPort: 4100, openApiRateLimitPerMinute: 10 })).toEqual({
      openApiEnabled: true,
      openApiPort: 4100,
      openApiRateLimitPerMinute: 10,
    })
  })
})

describe('extractApiKeyFromHeaders', () => {
  test('Authorization Bearer 优先于 x-api-key', () => {
    const parsed = extractApiKeyFromHeaders({
      authorization: 'Bearer sk-from-auth',
      'x-api-key': 'sk-from-header',
    })
    expect(parsed.key).toBe('sk-from-auth')
    expect(parsed.source).toBe('authorization')
  })

  test('无 Authorization 时回落 x-api-key', () => {
    const parsed = extractApiKeyFromHeaders({ 'x-api-key': 'sk-from-header' })
    expect(parsed.key).toBe('sk-from-header')
    expect(parsed.source).toBe('x-api-key')
  })

  test('裸 Authorization（无 Bearer 前缀）也接受', () => {
    expect(extractApiKeyFromHeaders({ authorization: 'sk-bare' }).key).toBe('sk-bare')
  })

  test('两者都缺时返回 none', () => {
    const parsed = extractApiKeyFromHeaders({})
    expect(parsed.key).toBeNull()
    expect(parsed.source).toBe('none')
  })

  test('大小写与多余空格不影响解析', () => {
    expect(extractApiKeyFromHeaders({ Authorization: 'bearer   sk-padded ' } as Record<string, string | string[]>).key).toBe('sk-padded')
  })
})

describe('isAllowedOpenApiOrigin / CORS', () => {
  test('只放行本机来源', () => {
    expect(isAllowedOpenApiOrigin('http://localhost:3000')).toBe(true)
    expect(isAllowedOpenApiOrigin('http://127.0.0.1:5173')).toBe(true)
    expect(isAllowedOpenApiOrigin(undefined)).toBe(true)
    expect(isAllowedOpenApiOrigin('https://evil.example.com')).toBe(false)
  })

  test('本机来源才回 CORS 头', () => {
    expect(openApiCorsHeaders('http://localhost:1')['Access-Control-Allow-Origin']).toBe('http://localhost:1')
    expect(Object.keys(openApiCorsHeaders('https://evil.example.com'))).toEqual([])
  })
})

describe('createSlidingWindowRateLimiter', () => {
  test('按注入的 clock 做每分钟滑窗', () => {
    let now = 0
    const limiter = createSlidingWindowRateLimiter({ maxPerMinute: 2, now: () => now })
    expect(limiter.check('key-1').allowed).toBe(true)
    expect(limiter.check('key-1').allowed).toBe(true)
    const blocked = limiter.check('key-1')
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterSeconds).toBe(60)

    // 滑出窗口后恢复
    now = 60_000
    expect(limiter.check('key-1').allowed).toBe(true)
  })

  test('不同 bucket 互不影响', () => {
    let now = 0
    const limiter = createSlidingWindowRateLimiter({ maxPerMinute: 1, now: () => now })
    expect(limiter.check('key-a').allowed).toBe(true)
    expect(limiter.check('key-a').allowed).toBe(false)
    expect(limiter.check('key-b').allowed).toBe(true)
    void now
  })
})

describe('resolveOpenApiRoute', () => {
  test('识别 4 个端点', () => {
    expect(resolveOpenApiRoute('GET', '/v1/models')).toMatchObject({ kind: 'route', route: 'models' })
    expect(resolveOpenApiRoute('POST', '/v1/chat/completions')).toMatchObject({ route: 'chat-completions' })
    expect(resolveOpenApiRoute('POST', '/v1/responses')).toMatchObject({ route: 'responses' })
    expect(resolveOpenApiRoute('POST', '/v1/messages')).toMatchObject({ route: 'messages' })
  })

  test('忽略查询串', () => {
    expect(resolveOpenApiRoute('GET', '/v1/models?x=1')).toMatchObject({ kind: 'route' })
  })

  test('未知路径 404，方法不符 405', () => {
    expect(resolveOpenApiRoute('POST', '/v1/nope')).toEqual({ kind: 'not-found' })
    expect(resolveOpenApiRoute('POST', '/v1/models')).toMatchObject({ kind: 'method-not-allowed', method: 'GET' })
  })
})

describe('dispatchOpenApiRequest', () => {
  test('未知路径优先返回 404，不触发鉴权', async () => {
    let authCalled = false
    const response = await dispatchOpenApiRequest(
      { method: 'GET', path: '/v1/nope', apiKey: null },
      makeContext({ authenticate: () => { authCalled = true; return { ok: true, keyId: 'x' } } }),
    )
    expect(response.status).toBe(404)
    expect(authCalled).toBe(false)
  })

  test('鉴权失败直接返回其状态码', async () => {
    const response = await dispatchOpenApiRequest(
      { method: 'GET', path: '/v1/models', apiKey: 'bad' },
      makeContext({ authenticate: () => openApiError(401, 'authentication_error', '密钥无效') }),
    )
    expect(response.status).toBe(401)
  })

  test('限流失败返回 429', async () => {
    const response = await dispatchOpenApiRequest(
      { method: 'GET', path: '/v1/models', apiKey: 'good' },
      makeContext({ checkRateLimit: () => openApiError(429, 'rate_limit_exceeded', '太频繁') }),
    )
    expect(response.status).toBe(429)
  })

  test('正常分发到对应 handler', async () => {
    const response = await dispatchOpenApiRequest(
      { method: 'POST', path: '/v1/chat/completions', apiKey: 'good' },
      makeContext({
        parseBody: () => ({ ok: true, body: { model: 'm', messages: [] } }),
        handleChatCompletions: (body) => ({ status: 200, json: { echo: body.model } }),
      }),
    )
    expect(response.json).toEqual({ echo: 'm' })
  })

  test('请求体非法时返回 parseBody 的错误', async () => {
    const response = await dispatchOpenApiRequest(
      { method: 'POST', path: '/v1/messages', apiKey: 'good' },
      makeContext({ parseBody: () => openApiError(400, 'invalid_request_error', 'JSON 解析失败') }),
    )
    expect(response.status).toBe(400)
  })
})

describe('responsesInputToMessages', () => {
  test('input 字符串转成单条 user 消息', () => {
    expect(responsesInputToMessages('你好')).toEqual([{ role: 'user', content: '你好' }])
  })

  test('instructions 变成 system 前缀', () => {
    const messages = responsesInputToMessages('你好', '你是一个助手')
    expect(messages[0]).toEqual({ role: 'system', content: '你是一个助手' })
    expect(messages[1]?.role).toBe('user')
  })

  test('item 数组支持 message / function_call / function_call_output', () => {
    const messages = responsesInputToMessages([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '查天气' }] },
      { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"北京"}' },
      { type: 'function_call_output', call_id: 'c1', output: '晴' },
    ])
    // content 数组会被归一成 OpenAI 的 text part，而不是压成字符串
    expect(messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: '查天气' }] })
    expect(messages[1]).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'get_weather' } }] })
    expect(messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'c1', content: '晴' })
  })

  test('content 为纯字符串时保持字符串', () => {
    expect(responsesInputToMessages([{ role: 'user', content: '查天气' }])).toEqual([{ role: 'user', content: '查天气' }])
  })

  test('非法 input 返回空数组', () => {
    expect(responsesInputToMessages(42)).toEqual([])
  })
})

describe('Anthropic 与 OpenAI 消息互转', () => {
  test('system 字符串提升为 system 消息', () => {
    const messages = anthropicMessagesToOpenAi({
      system: '保持简洁',
      messages: [{ role: 'user', content: '你好' }],
    })
    expect(messages[0]).toEqual({ role: 'system', content: '保持简洁' })
    expect(messages[1]).toEqual({ role: 'user', content: '你好' })
  })

  test('system 块数组拼接文本', () => {
    expect(flattenAnthropicSystem([{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }])).toBe('A\n\nB')
  })

  test('tool_result 映射为 role=tool', () => {
    const messages = anthropicMessagesToOpenAi({
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '结果' }] }],
    })
    expect(messages[0]).toMatchObject({ role: 'tool', tool_call_id: 't1' })
  })

  test('OpenAI 消息转 Anthropic 时 system 单独提出', () => {
    const converted = openAiMessagesToAnthropic([
      { role: 'system', content: '保持简洁' },
      { role: 'user', content: '你好' },
    ])
    expect(converted.system).toBe('保持简洁')
    expect(converted.messages).toEqual([{ role: 'user', content: '你好' }])
  })

  test('Anthropic 请求体转 OpenAI chat 请求体', () => {
    const body = anthropicBodyToOpenAiChat({
      model: 'claude-x',
      max_tokens: 128,
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(body.model).toBe('claude-x')
    expect(body.max_tokens).toBe(128)
    expect((body.messages as Array<{ role: string }>)[0]?.role).toBe('system')
  })

  test('Anthropic 响应转 OpenAI chat.completion', () => {
    const json = anthropicJsonToOpenAiChat(
      { id: 'msg_1', model: 'claude-x', stop_reason: 'end_turn', content: [{ type: 'text', text: '你好' }], usage: { input_tokens: 3, output_tokens: 5 } },
      'claude-x',
    )
    expect(json.object).toBe('chat.completion')
    expect((json.choices as Array<{ message: { content: string }; finish_reason: string }>)[0]?.message.content).toBe('你好')
    expect((json.usage as { total_tokens: number }).total_tokens).toBe(8)
  })

  test('OpenAI chat 响应转 Anthropic message', () => {
    const json = openAiChatJsonToAnthropic(
      { id: 'cmpl_1', model: 'gpt-x', choices: [{ message: { content: '你好' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 4 } },
      'gpt-x',
    )
    expect(json.type).toBe('message')
    expect((json.content as Array<{ text: string }>)[0]?.text).toBe('你好')
    expect((json.usage as { input_tokens: number }).input_tokens).toBe(2)
  })
})

describe('openApiError 形状', () => {
  test('错误体固定为 {error:{type,message,code}}', () => {
    const response = openApiError(403, 'permission_error', '没有权限', 'nope')
    const body = response.json as { error: Record<string, unknown> }
    expect(body.error).toEqual({ type: 'permission_error', message: '没有权限', code: 'nope' })
    expect(response.status).toBe(403)
  })

  test('code 可缺省', () => {
    const body = openApiError(400, 'invalid_request_error', '参数缺失').json as { error: Record<string, unknown> }
    expect('code' in body.error).toBe(false)
  })
})

describe('用量提取', () => {
  test('OpenAI chat usage', () => {
    expect(extractOpenAiChatUsage({ usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }))
      .toEqual({ tokens: 3, reported: true })
  })

  test('Anthropic usage 含 cache tokens', () => {
    const usage = extractAnthropicUsage({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 } })
    expect(usage.reported).toBe(true)
    expect(usage.tokens).toBe(22)
  })

  test('Responses usage', () => {
    expect(extractResponsesUsage({ usage: { input_tokens: 4, output_tokens: 6 } }).tokens).toBe(10)
  })

  test('缺失 usage 记 0 且 reported=false', () => {
    expect(extractOpenAiChatUsage({})).toEqual({ tokens: 0, reported: false })
  })

  test('从 SSE 文本嗅探 usage，不改变字节', () => {
    const text = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    expect(sniffUsageFromSseText(text)).toEqual({ tokens: 7, reported: true })
  })

  test('SSE 无 usage 时记 0 且未上报', () => {
    expect(sniffUsageFromSseText('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'))
      .toEqual({ tokens: 0, reported: false })
  })
})

/** 让 TS 知道 OpenApiResponse 已被上面断言用到（避免未使用告警）。 */
void (null as unknown as OpenApiResponse)
