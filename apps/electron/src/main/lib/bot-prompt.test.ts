import { describe, expect, test } from 'bun:test'
import { buildBotSelfIntroduction } from './bot-prompt'

describe('Proma Bot 自我介绍', () => {
  test('Given Bot 名称、头像与职责 When 构建自我介绍 Then 包含问好、职责与进入对话入口', () => {
    const intro = buildBotSelfIntroduction({ name: '研究员', avatar: '🔬', duty: '调研与整理' })
    expect(intro).toContain('你好！我是「研究员」🔬')
    expect(intro).toContain('我的职责是：调研与整理。')
    expect(intro).toContain('在左侧 Bot 区点击「研究员」🔬')
  })

  test('Given 空职责 When 构建自我介绍 Then 不拼接职责行', () => {
    const intro = buildBotSelfIntroduction({ name: 'Proma Bot', avatar: '🤖' })
    expect(intro).not.toContain('我的职责是')
  })

  test('Given 空名称 When 构建自我介绍 Then 回落默认名称', () => {
    const intro = buildBotSelfIntroduction({ name: '  ', avatar: '🤖' })
    expect(intro).toContain('「Proma Bot」')
  })
})
