/**
 * 探索分支产物取回测试（v0.23.32）
 *
 * 覆盖：最终正文提取、写入文件清单、失败工具剔除、组合输出、
 * 超长截断、空输入。
 */

import { describe, expect, test } from 'bun:test'
import type {
  SDKAssistantMessage,
  SDKContentBlock,
  SDKMessage,
  SDKUserContentBlock,
  SDKUserMessage,
} from '@proma/shared'
import {
  deriveExplorationArtifacts,
  EXPLORATION_ARTIFACT_MAX_CHARS,
} from './exploration-artifacts'

function assistantMessage(blocks: SDKContentBlock[]): SDKAssistantMessage {
  return { type: 'assistant', message: { content: blocks }, parent_tool_use_id: null }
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

describe('探索分支产物推导', () => {
  test('Given 分支有最终正文 When 推导 Then 取最后一条非空正文', () => {
    const messages: SDKMessage[] = [
      assistantMessage([text('中间思考')]),
      assistantMessage([text('最终结论：方案 A 可行')]),
    ]
    expect(deriveExplorationArtifacts(messages)).toBe('最终结论：方案 A 可行')
  })

  test('Given 分支写入了文件 When 推导 Then 附上文件清单', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/a.md' })]),
      toolResultMessage([{ toolUseId: 't1' }]),
      assistantMessage([text('已生成报告')]),
    ]
    const result = deriveExplorationArtifacts(messages)
    expect(result).toContain('已生成报告')
    expect(result).toContain('探索分支产出的文件：')
    expect(result).toContain('- /out/a.md')
  })

  test('Given 写入工具失败 When 推导 Then 不列入文件清单', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/bad.md' })]),
      toolResultMessage([{ toolUseId: 't1', isError: true }]),
      assistantMessage([text('写入失败了')]),
    ]
    expect(deriveExplorationArtifacts(messages)).not.toContain('/out/bad.md')
  })

  test('Given 同一文件写两次 When 推导 Then 清单去重', () => {
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/x.md' })]),
      toolResultMessage([{ toolUseId: 't1' }]),
      assistantMessage([toolUse('t2', 'Edit', { file_path: '/out/x.md' })]),
      toolResultMessage([{ toolUseId: 't2' }]),
      assistantMessage([text('完成')]),
    ]
    const result = deriveExplorationArtifacts(messages)
    expect(result.match(/- \/out\/x\.md/g)).toHaveLength(1)
  })

  test('Given 正文与文件都很长 When 推导 Then 截断并注明', () => {
    const longText = '长'.repeat(EXPLORATION_ARTIFACT_MAX_CHARS)
    const messages: SDKMessage[] = [
      assistantMessage([toolUse('t1', 'Write', { file_path: '/out/big.md' })]),
      toolResultMessage([{ toolUseId: 't1' }]),
      assistantMessage([text(longText)]),
    ]
    const result = deriveExplorationArtifacts(messages)
    expect(result.length).toBeLessThanOrEqual(EXPLORATION_ARTIFACT_MAX_CHARS + 30)
    expect(result).toContain('已截断')
  })

  test('Given 空消息 When 推导 Then 返回空串', () => {
    expect(deriveExplorationArtifacts([])).toBe('')
  })

  test('Given 只有空白正文 When 推导 Then 不产出无意义草稿', () => {
    const messages: SDKMessage[] = [assistantMessage([text('   ')])]
    expect(deriveExplorationArtifacts(messages).trim()).toBe('')
  })
})
