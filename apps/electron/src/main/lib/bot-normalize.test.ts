import { describe, expect, test } from 'bun:test'
import {
  BOT_MEMORY_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  DEFAULT_BOT_AVATAR,
  DEFAULT_BOT_NAME,
} from '@proma/shared'
import { normalizeBotAvatar, normalizeBotDesktopOperation, normalizeBotMemory, normalizeBotName } from './bot-normalize'

describe('Proma Bot 输入规范化', () => {
  test('Given 空名称或纯空白 When 规范化 Then 使用默认名称', () => {
    expect(normalizeBotName(undefined)).toBe(DEFAULT_BOT_NAME)
    expect(normalizeBotName('   ')).toBe(DEFAULT_BOT_NAME)
  })

  test('Given 超长名称 When 规范化 Then 去空白并按上限截断', () => {
    const name = `  ${'研'.repeat(BOT_NAME_MAX_LENGTH + 10)}  `
    expect(normalizeBotName(name)).toHaveLength(BOT_NAME_MAX_LENGTH)
  })

  test('Given 空白头像 When 规范化 Then 回落默认 emoji', () => {
    expect(normalizeBotAvatar(undefined)).toBe(DEFAULT_BOT_AVATAR)
    expect(normalizeBotAvatar('  ')).toBe(DEFAULT_BOT_AVATAR)
  })

  test('Given 多字符头像 When 规范化 Then 最多保留 8 个字符', () => {
    expect(normalizeBotAvatar('🤖🤖🤖🤖🤖🤖🤖🤖🤖🤖')).toBe('🤖🤖🤖🤖🤖🤖🤖🤖')
    expect(normalizeBotAvatar('🦞')).toBe('🦞')
  })

  test('Given 超长档案 When 规范化 Then 按上限截断并保留 Markdown 原文', () => {
    const memory = `# 偏好\n${'内容'.repeat(BOT_MEMORY_MAX_LENGTH)}`
    const normalized = normalizeBotMemory(memory)
    expect(normalized).toHaveLength(BOT_MEMORY_MAX_LENGTH)
    expect(normalized.startsWith('# 偏好\n')).toBe(true)
  })

  test('Given 未提供档案 When 规范化 Then 返回空字符串', () => {
    expect(normalizeBotMemory(undefined)).toBe('')
  })

  test('Given 桌面操作开关 When 规范化 Then 只接受布尔 true，其余回落 false', () => {
    expect(normalizeBotDesktopOperation(true)).toBe(true)
    expect(normalizeBotDesktopOperation(false)).toBe(false)
    expect(normalizeBotDesktopOperation(undefined)).toBe(false)
  })
})
