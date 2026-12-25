import { describe, expect, test } from 'bun:test'
import { buildBotSystemPrompt } from './bot-prompt'

describe('Proma Bot 系统提示词', () => {
  test('Given Bot 名称与档案 When 构建提示词 Then 包含身份、任务分流、验收与档案内容', () => {
    const prompt = buildBotSystemPrompt({
      name: '研究员',
      memory: '偏好：先给结论，再给证据。',
      botId: 'bot-1',
    })
    expect(prompt).toContain('Proma Bot 模式')
    expect(prompt).toContain('「研究员」')
    expect(prompt).toContain('任务分流')
    expect(prompt).toContain('验收与交付')
    expect(prompt).toContain('组织者（Organizer）')
    expect(prompt).toContain('偏好：先给结论，再给证据。')
    expect(prompt).toContain('bot-1')
  })

  test('Given 空档案 When 构建提示词 Then 不拼接空的档案段', () => {
    const prompt = buildBotSystemPrompt({ name: 'Proma Bot', memory: '   ', botId: 'bot-2' })
    expect(prompt).not.toContain('### Bot 档案与记忆')
  })

  test('Given 空名称 When 构建提示词 Then 回落默认名称', () => {
    const prompt = buildBotSystemPrompt({ name: '  ', memory: '', botId: 'bot-3' })
    expect(prompt).toContain('「Proma Bot」')
  })
})
