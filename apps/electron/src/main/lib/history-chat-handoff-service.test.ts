/**
 * 历史 Chat 交接服务纯函数测试（快照过滤、附件安全口径、索引渲染）
 *
 * agent-session-manager 依赖链在测试进程里需要 electron / Pi 的模块级 mock，
 * 与 agent-session-manager.test.ts 保持同一套写法。
 */

import { describe, expect, mock, test } from 'bun:test'
import * as os from 'node:os'
import { join } from 'node:path'
import type { ChatMessage, FileAttachment } from '@proma/shared'

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? os.homedir(), 'Library', 'Application Support'),
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => process.env.HOME ?? os.homedir(),
}))

const { buildHistoryChatIndexEntries, buildHistoryChatSnapshot, renderHistoryChatIndexMarkdown } =
  await import('./history-chat-handoff-service')

function message(input: Partial<ChatMessage> & { id: string; role: ChatMessage['role']; content: string }): ChatMessage {
  return {
    id: input.id,
    role: input.role,
    content: input.content,
    createdAt: input.createdAt ?? 0,
    ...('attachments' in input ? { attachments: input.attachments } : {}),
  } as ChatMessage
}

function attachment(filename: string, mediaType = 'application/pdf'): FileAttachment {
  return {
    id: `att-${filename}`,
    filename,
    mediaType,
    localPath: `conv/${filename}`,
    size: 128,
  }
}

describe('历史 Chat 快照构建（安全口径）', () => {
  test('Given 混合消息 When 构建快照 Then 只留 user/assistant 且正文非空', () => {
    const messages = [
      message({ id: '1', role: 'user', content: '你好' }),
      message({ id: '2', role: 'assistant', content: '   ' }),
      message({ id: '3', role: 'system', content: '系统提示' }),
      message({ id: '4', role: 'assistant', content: '回答' }),
    ]
    const snapshot = buildHistoryChatSnapshot('c1', '旧对话', messages)
    expect(snapshot.conversationId).toBe('c1')
    expect(snapshot.title).toBe('旧对话')
    expect(snapshot.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
  })

  test('Given 消息带附件 When 构建快照 Then 只留名称与媒体类型，不含路径与正文', () => {
    const messages = [
      message({
        id: '1',
        role: 'user',
        content: '看附件',
        attachments: [attachment('报告.pdf')],
      }),
    ]
    const snapshot = buildHistoryChatSnapshot('c1', '', messages)
    expect(snapshot.messages[0]?.attachments).toEqual([{ name: '报告.pdf', mediaType: 'application/pdf' }])
  })

  test('Given 附件缺文件名 When 构建快照 Then 跳过该附件', () => {
    const noName = { ...attachment('x.pdf'), filename: '' }
    const messages = [
      message({ id: '1', role: 'user', content: 'x', attachments: [noName] }),
    ]
    const snapshot = buildHistoryChatSnapshot('c1', '', messages)
    expect(snapshot.messages[0]?.attachments).toEqual([])
  })
})

describe('历史 Chat 批量索引条目', () => {
  test('Given 对话列表 When 构建条目 Then 空标题兜底「未命名对话」', () => {
    const entries = buildHistoryChatIndexEntries([
      { id: 'c1', title: '  ', updatedAt: 100, archived: false },
      { id: 'c2', title: '正常标题', updatedAt: 200, archived: true },
    ])
    expect(entries[0]?.title).toBe('未命名对话')
    expect(entries[1]?.archived).toBe(true)
  })
})

describe('历史 Chat 索引 Markdown 渲染', () => {
  test('Given 空条目 When 渲染 Then 提示暂无记录', () => {
    expect(renderHistoryChatIndexMarkdown([])).toContain('此设备暂无历史 Chat 记录')
  })

  test('Given 多条条目 When 渲染 Then 含表格与降序时间', () => {
    const markdown = renderHistoryChatIndexMarkdown([
      { conversationId: 'c1', title: '对话一', updatedAt: 200, archived: false },
      { conversationId: 'c2', title: '对话二', updatedAt: 100, archived: true },
    ])
    expect(markdown).toContain('| 1 | 对话一 |')
    expect(markdown).toContain('| 2 | 对话二 |')
    expect(markdown).toContain('是')
    expect(markdown.indexOf('对话一')).toBeLessThan(markdown.indexOf('对话二'))
  })
})
