import { describe, expect, test } from 'bun:test'
import {
  parseAnthropicTitle,
  requiresStrictTitleParsing,
  sanitizeGeneratedTitle,
  shouldFallbackToInputTitle,
} from './title-generation'

describe('parseAnthropicTitle', () => {
  test('只接受 text 块内容作为标题', () => {
    expect(parseAnthropicTitle({
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '用户想让我先梳理需求，再拆解步骤……' }, { type: 'text', text: '重构登录模块' }],
    })).toBe('重构登录模块')
  })

  test('只有思考块时不返回标题，避免推理片段被写成会话标题', () => {
    expect(parseAnthropicTitle({
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '首先需要理解用户意图，用户消息是关于…' }],
    })).toBeNull()
  })

  test('被 max_tokens 截断的响应整体按不可用处理', () => {
    expect(parseAnthropicTitle({
      stop_reason: 'max_tokens',
      content: [{ type: 'thinking', thinking: '让我分析这条消息' }, { type: 'text', text: '让我分析这条' }],
    })).toBeNull()
  })

  test('响应结构缺失或 text 非字符串时返回 null', () => {
    expect(parseAnthropicTitle(null)).toBeNull()
    expect(parseAnthropicTitle({ content: '不是数组' })).toBeNull()
    expect(parseAnthropicTitle({ content: [{ type: 'text', text: 123 }] })).toBeNull()
    expect(parseAnthropicTitle({ content: [{ type: 'text', text: '   ' }] })).toBeNull()
  })
})

describe('shouldFallbackToInputTitle', () => {
  test('Kimi 订阅/API、google、custom、openai-codex 用首条消息兜底', () => {
    for (const provider of ['kimi-api', 'kimi-coding', 'google', 'custom', 'openai-codex']) {
      expect(shouldFallbackToInputTitle(provider)).toBe(true)
    }
  })

  test('标题请求稳定的渠道保持原行为，取不到标题就不重命名', () => {
    for (const provider of ['openai', 'anthropic', 'deepseek', 'zhipu']) {
      expect(shouldFallbackToInputTitle(provider)).toBe(false)
    }
  })
})

describe('requiresStrictTitleParsing', () => {
  test('Anthropic 协议族需要严格解析，OpenAI 兼容渠道沿用适配器', () => {
    expect(requiresStrictTitleParsing('kimi-coding')).toBe(true)
    expect(requiresStrictTitleParsing('minimax')).toBe(true)
    expect(requiresStrictTitleParsing('openai')).toBe(false)
    expect(requiresStrictTitleParsing('custom')).toBe(false)
  })
})

describe('sanitizeGeneratedTitle', () => {
  test('去掉包裹引号并按长度截断', () => {
    expect(sanitizeGeneratedTitle('“重构登录模块”')).toBe('重构登录模块')
    expect(sanitizeGeneratedTitle('一二三四五六七八九十一二三四五六七八九十超出部分')).toHaveLength(20)
    expect(sanitizeGeneratedTitle([{ type: 'text', text: '  重构登录模块 ' }])).toBe('重构登录模块')
    expect(sanitizeGeneratedTitle([{ type: 'text', text: '重构' }, { type: 'text', text: '登录模块' }])).toBe('重构登录模块')
    expect(sanitizeGeneratedTitle([{ type: 'image', url: 'x' }])).toBeNull()
  })
})
