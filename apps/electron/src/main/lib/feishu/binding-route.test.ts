import { describe, expect, test } from 'bun:test'
import { resolveBindingRoute } from './binding-route'

const bindingBase = {
  sessionId: 'session-feishu',
  workspaceId: 'workspace-feishu',
}

describe('飞书绑定的 Bot 会话落点', () => {
  test('Given 未绑定 Proma Bot When 解析落点 Then 保持绑定原有会话与工作区', () => {
    expect(resolveBindingRoute(bindingBase, { sessionId: 'session-bot', workspaceId: 'workspace-bot' })).toEqual({
      sessionId: 'session-feishu',
      workspaceId: 'workspace-feishu',
    })
  })

  test('Given 绑定 Proma Bot When 解析落点 Then 落到 Bot 专属主会话与工作区', () => {
    expect(
      resolveBindingRoute({ ...bindingBase, promaBotId: 'bot-1' }, { sessionId: 'session-bot', workspaceId: 'workspace-bot' }),
    ).toEqual({
      sessionId: 'session-bot',
      workspaceId: 'workspace-bot',
    })
  })

  test('Given Bot 已删除或主会话不可用 When 解析落点 Then 回退绑定原有会话', () => {
    expect(resolveBindingRoute({ ...bindingBase, promaBotId: 'bot-missing' }, null)).toEqual({
      sessionId: 'session-feishu',
      workspaceId: 'workspace-feishu',
    })
  })
})
