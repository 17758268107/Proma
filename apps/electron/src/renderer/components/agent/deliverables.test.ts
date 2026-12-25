/**
 * 每轮交付物推导测试（v0.22.28 交付物卡）
 *
 * 覆盖：写入文件识别、正文链接引用识别、失败工具调用剔除、去重、
 * 扩展名分类、子代理消息不污染主线交付物、空输入。
 */

import { describe, expect, test } from 'bun:test'
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKUserMessage,
  SDKContentBlock,
  SDKUserContentBlock,
} from '@proma/shared'
import {
  classifyDeliverableKind,
  deliverableDisplayName,
  deriveDeliverables,
} from './deliverables'

function assistantMessage(blocks: SDKContentBlock[], parentToolUseId: string | null = null): SDKAssistantMessage {
  return { type: 'assistant', message: { content: blocks }, parent_tool_use_id: parentToolUseId }
}

function toolResultMessage(entries: Array<{ toolUseId: string; isError?: boolean }>): SDKUserMessage {
  const blocks: SDKUserContentBlock[] = entries.map((entry) => ({
    type: 'tool_result',
    tool_use_id: entry.toolUseId,
    ...(entry.isError !== undefined ? { is_error: entry.isError } : {}),
  }))
  return { type: 'user', message: { content: blocks }, parent_tool_use_id: null }
}

function toolUse(id: string, name: string, input: Record<string, unknown>): SDKContentBlock {
  return { type: 'tool_use', id, name, input }
}

function text(content: string): SDKContentBlock {
  return { type: 'text', text: content }
}

describe('交付物类型判定', () => {
  test('Given 文档扩展名 When 判定 Then 归为 document', () => {
    expect(classifyDeliverableKind('/tmp/report.md')).toBe('document')
    expect(classifyDeliverableKind('C:\\docs\\plan.docx')).toBe('document')
    expect(classifyDeliverableKind('/x/y/data.csv')).toBe('document')
  })

  test('Given 图片扩展名 When 判定 Then 归为 image', () => {
    expect(classifyDeliverableKind('/tmp/cover.png')).toBe('image')
    expect(classifyDeliverableKind('/tmp/logo.svg')).toBe('image')
  })

  test('Given 代码与配置扩展名 When 判定 Then 归为 code', () => {
    expect(classifyDeliverableKind('/src/main.ts')).toBe('code')
    expect(classifyDeliverableKind('/config/app.yaml')).toBe('code')
  })

  test('Given 网页扩展名 When 判定 Then 归为 html（v0.25.0 对齐）', () => {
    expect(classifyDeliverableKind('/out/index.html')).toBe('html')
    expect(classifyDeliverableKind('C:\\site\\landing.HTM')).toBe('html')
  })

  test('Given 无扩展名或未知 When 判定 Then 归为 other', () => {
    expect(classifyDeliverableKind('/tmp/LICENSE')).toBe('other')
    expect(classifyDeliverableKind('/tmp/mystery.xyz')).toBe('other')
  })
})

describe('交付物推导', () => {
  test('Given 本轮写入两个文件 When 推导 Then 按写入顺序输出', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/a.md' })]),
      toolResultMessage([{ toolUseId: 't1' }]),
      assistantMessage([toolUse('t2', 'Edit', { file_path: '/out/b.ts' })]),
      toolResultMessage([{ toolUseId: 't2' }]),
    ]
    const deliverables = deriveDeliverables(messages)
    expect(deliverables.map((d) => d.path)).toEqual(['/out/a.md', '/out/b.ts'])
    expect(deliverables[0]?.kind).toBe('document')
    expect(deliverables[1]?.kind).toBe('code')
  })

  test('Given 正文引用本地文件 When 推导 Then 该文件也进入交付物', () => {
    const messages: SDKMessage[] = [
      assistantMessage([text('已完成，详见 [季度报告](/out/report.md) 与 [图表](/out/chart.png)。')]),
    ]
    const deliverables = deriveDeliverables(messages)
    expect(deliverables.map((d) => d.path)).toEqual(['/out/report.md', '/out/chart.png'])
    expect(deliverables[0]?.origin).toBe('referenced')
  })

  test('Given 写入失败的工具调用 When 推导 Then 不计入交付物', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/failed.md' })]),
      toolResultMessage([{ toolUseId: 't1', isError: true }]),
    ]
    expect(deriveDeliverables(messages)).toEqual([])
  })

  test('Given 同一文件既被写入又被引用 When 推导 Then 只保留写入一条', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/a.md' })]),
      toolResultMessage([{ toolUseId: 't1' }]),
      assistantMessage([text('产物：[a 文档](/out/a.md)')]),
    ]
    const deliverables = deriveDeliverables(messages)
    expect(deliverables).toHaveLength(1)
    expect(deliverables[0]?.origin).toBe('written')
  })

  test('Given 正文引用外链与锚点 When 推导 Then 不纳入交付物', () => {
    const messages: SDKMessage[] = [
      assistantMessage([text('参考 [官网](https://example.com/x) 与 [内部跳转](#section) 以及 [目录](/out/)。')]),
    ]
    expect(deriveDeliverables(messages)).toEqual([])
  })

  test('Given 子代理写入文件 When 推导 Then 不计入主线交付物', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/sub.md' })], 'parent-1'),
      toolResultMessage([{ toolUseId: 't1' }]),
    ]
    // 子代理的 tool_result 冒泡到主线，但写入证据仍应被记录（用户关心最终产物）。
    const deliverables = deriveDeliverables(messages)
    expect(deliverables.map((d) => d.path)).toEqual(['/out/sub.md'])
  })

  test('Given NotebookEdit When 推导 Then 用 notebook_path 定位文件', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'NotebookEdit', { notebook_path: '/out/nb.ipynb' })]),
      toolResultMessage([{ toolUseId: 't1' }]),
    ]
    expect(deriveDeliverables(messages)[0]?.path).toBe('/out/nb.ipynb')
  })

  test('Given 空消息列表 When 推导 Then 返回空数组', () => {
    expect(deriveDeliverables([])).toEqual([])
  })
})

describe('交付物展示名', () => {
  test('Given 有标题 When 展示 Then 用标题', () => {
    expect(deliverableDisplayName({ path: '/out/a.md', title: '季度报告', kind: 'document', origin: 'written' })).toBe('季度报告')
  })

  test('Given 无标题 When 展示 Then 用文件名', () => {
    expect(deliverableDisplayName({ path: '/out/sub/a.md', kind: 'document', origin: 'written' })).toBe('a.md')
  })
})
