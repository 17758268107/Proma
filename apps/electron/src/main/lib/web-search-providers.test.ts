/**
 * 内置 WebSearch 的 API-Key provider 纯函数测试
 *
 * 覆盖：三家响应 → 统一结果结构（正常 + 缺字段脏数据）、
 * provider 选择与「缺 Key 回落抓取」的计划、Key 掩码与 Bearer 剥离。
 */

import { describe, expect, test } from 'bun:test'
import {
  WEB_SEARCH_PROVIDER_SPECS,
  buildProviderRequest,
  describeHttpFailure,
  maskApiKey,
  parseProviderResults,
  resolveApiKeyProvider,
  resolveSearchPlan,
  stripBearerPrefix,
} from './web-search-providers'

describe('Exa 响应解析', () => {
  test('Given 正常响应 When 解析 Then 得到 title/url/snippet', () => {
    const results = parseProviderResults('exa', {
      results: [
        { title: 'Proma', url: 'https://proma.example/', text: '开源 Agent 客户端' },
        { title: 'Exa Docs', url: 'https://docs.exa.example/', highlights: ['第一段', '第二段'] },
      ],
    })
    expect(results).toEqual([
      { title: 'Proma', url: 'https://proma.example/', snippet: '开源 Agent 客户端' },
      { title: 'Exa Docs', url: 'https://docs.exa.example/', snippet: '第一段\n第二段' },
    ])
  })

  test('Given 缺 title/缺正文/无 url 的脏数据 When 解析 Then 跳过无 url 条目并回退标题', () => {
    const results = parseProviderResults('exa', {
      results: [
        { url: 'https://a.example/' },
        { title: '   ', url: 'https://b.example/', text: '   ' },
        { title: '没有链接', text: '没有链接就不该出现' },
        null,
        '字符串条目',
      ],
    })
    expect(results).toEqual([
      { title: 'https://a.example/', url: 'https://a.example/', snippet: '' },
      { title: 'https://b.example/', url: 'https://b.example/', snippet: '' },
    ])
  })

  test('Given results 缺失 When 解析 Then 抛可读错误而不是返回空数组', () => {
    expect(() => parseProviderResults('exa', { status: 'ok' })).toThrow('Exa 没有返回可用结果')
  })
})

describe('Brave 响应解析', () => {
  test('Given 正常响应 When 解析 Then 取 web.results 的 title/url/description', () => {
    const results = parseProviderResults('brave', {
      web: {
        results: [
          { title: 'Brave 结果一', url: 'https://one.example/', description: '摘要一' },
          { title: 'Brave 结果二', url: 'https://two.example/', description: '摘要二' },
        ],
      },
    })
    expect(results[0]).toEqual({ title: 'Brave 结果一', url: 'https://one.example/', snippet: '摘要一' })
    expect(results).toHaveLength(2)
  })

  test('Given web 结构缺失/条目缺字段 When 解析 Then 只保留有 url 的条目', () => {
    expect(() => parseProviderResults('brave', { results: [{ url: 'https://wrong-shape.example/' }] }))
      .toThrow('Brave Search 没有返回可用结果')
    const results = parseProviderResults('brave', {
      web: { results: [{ title: '没有链接', description: 'x' }, { url: 'https://ok.example/' }] },
    })
    expect(results).toEqual([{ title: '', url: 'https://ok.example/', snippet: '' }])
  })
})

describe('Tavily 响应解析', () => {
  test('Given 正常响应 When 解析 Then 取 results 的 title/url/content', () => {
    const results = parseProviderResults('tavily', {
      query: 'proma',
      results: [{ title: 'Tavily 一', url: 'https://a.example/', content: '正文一' }],
    })
    expect(results).toEqual([{ title: 'Tavily 一', url: 'https://a.example/', snippet: '正文一' }])
  })

  test('Given content 为空且有条目缺 url When 解析 Then 跳过脏条目并受 maxResults 限制', () => {
    const results = parseProviderResults('tavily', {
      results: [
        { title: '缺 url', content: 'x' },
        { url: 'https://b.example/' },
        { title: '第三', url: 'https://c.example/', content: '正文三' },
      ],
    }, 1)
    expect(results).toEqual([{ title: '', url: 'https://b.example/', snippet: '' }])
  })
})

describe('请求描述符', () => {
  test('Given 三家 provider When 构造请求 Then 头部与 body 符合各自协议', () => {
    const exa = buildProviderRequest('exa', '开源 agent', 'exa-key', 5)
    expect(exa.url).toBe('https://api.exa.ai/search')
    expect(exa.headers['x-api-key']).toBe('exa-key')
    expect(JSON.parse(exa.body ?? '{}')).toEqual({ query: '开源 agent', numResults: 5, type: 'auto' })

    const brave = buildProviderRequest('brave', 'a b', 'brave-key', 3)
    expect(brave.url).toBe('https://api.search.brave.com/res/v1/web/search?q=a%20b&count=3')
    expect(brave.headers['X-Subscription-Token']).toBe('brave-key')
    expect(brave.body).toBeUndefined()

    const tavily = buildProviderRequest('tavily', 'q', 'tavily-key')
    expect(JSON.parse(tavily.body ?? '{}')).toEqual({ api_key: 'tavily-key', query: 'q', max_results: 8 })
  })

  test('Given 空 Key When 构造请求 Then 抛错且消息不含 Key', () => {
    expect(() => buildProviderRequest('exa', 'q', '   ')).toThrow('Exa API Key 为空')
  })
})

describe('provider 选择与回落', () => {
  test('Given auto 与未知值 When 归一化 Then 返回 undefined 走抓取路径', () => {
    expect(resolveApiKeyProvider('auto')).toBeUndefined()
    expect(resolveApiKeyProvider('google')).toBeUndefined()
    expect(resolveApiKeyProvider(undefined)).toBeUndefined()
    expect(resolveApiKeyProvider('tavily')).toBe('tavily')
  })

  test('Given 选了 provider 且有 Key When 计划 Then 走 provider', () => {
    expect(resolveSearchPlan('brave', true)).toEqual({ mode: 'provider', provider: 'brave' })
  })

  test('Given 选了 provider 但缺 Key When 计划 Then 回落抓取并附说明', () => {
    const plan = resolveSearchPlan('brave', false)
    expect(plan.mode).toBe('auto')
    expect('note' in plan ? plan.note : '').toContain('Brave Search')
  })

  test('Given 三家 serverName When 读取 specs Then 与「连接」目录同名', () => {
    expect(WEB_SEARCH_PROVIDER_SPECS.exa.serverNames).toEqual(['exa'])
    expect(WEB_SEARCH_PROVIDER_SPECS.brave.serverNames[0]).toBe('brave-search')
    expect(WEB_SEARCH_PROVIDER_SPECS.tavily.serverNames[0]).toBe('tavily-search')
  })
})

describe('错误说明与 Key 掩码', () => {
  test('Given 非 2xx When 生成说明 Then 含状态码与可读原因', () => {
    expect(describeHttpFailure('exa', 401, 'Unauthorized')).toContain('HTTP 401 Unauthorized')
    expect(describeHttpFailure('tavily', 429, '')).toContain('限流')
    expect(describeHttpFailure('brave', 503, 'Unavailable')).toContain('暂时不可用')
  })

  test('Given 长短 Key When 掩码 Then 前4后4 且不泄露完整 Key', () => {
    expect(maskApiKey('sk-1234567890abcd')).toBe('sk-1••••abcd')
    expect(maskApiKey('short')).toBe('••••')
    expect(maskApiKey('  ')).toBeUndefined()
  })

  test('Given Bearer 前缀 When 剥离 Then 只剩裸 Key', () => {
    expect(stripBearerPrefix('Bearer  tvly-abc ')).toBe('tvly-abc')
    expect(stripBearerPrefix('bearer abc')).toBe('abc')
    expect(stripBearerPrefix('tvly-abc')).toBe('tvly-abc')
  })
})
