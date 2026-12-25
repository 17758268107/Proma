import { describe, expect, test } from 'bun:test'
import { buildAssistantTurnRenderItems, promoteThinkingOnlyAnswer } from './ProcessBlockGroup'
import type { SDKContentBlock } from '@proma/shared'

const LONG_ANSWER = '这是模型写在思考块里的最终结论：任务已完成，改动集中在三个文件，测试全部通过，没有遗留问题。'

describe('答案写进思考块时按正文展示（v0.20.35 对齐）', () => {
  test('Given 整轮只有工具与末尾长思考 When 构建渲染项 Then 思考被提升为正文块', () => {
    const blocks: SDKContentBlock[] = [
      { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      { type: 'thinking', thinking: LONG_ANSWER },
    ]

    const items = buildAssistantTurnRenderItems(blocks, { isStreaming: false })

    expect(items.length).toBe(2)
    expect(items[0]?.type).toBe('process-group')
    expect(items[1]?.type).toBe('block')
    if (items[1]?.type === 'block') {
      expect(items[1].item.block.type).toBe('text')
      expect((items[1].item.block as { text: string }).text).toBe(LONG_ANSWER)
    }
  })

  test('Given 流式中途只有思考 When 构建渲染项 Then 不做提升，仍归入过程组', () => {
    const blocks: SDKContentBlock[] = [
      { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      { type: 'thinking', thinking: LONG_ANSWER },
    ]

    const items = buildAssistantTurnRenderItems(blocks, { isStreaming: true })

    expect(items.length).toBe(1)
    expect(items[0]?.type).toBe('process-group')
  })

  test('Given 本轮已有正文 When 构建渲染项 Then 思考块保持原样不重复展示', () => {
    const blocks: SDKContentBlock[] = [
      { type: 'thinking', thinking: LONG_ANSWER },
      { type: 'text', text: '这是正常正文。' },
    ]

    const items = buildAssistantTurnRenderItems(blocks, { isStreaming: false })

    expect(items.length).toBe(2)
    if (items[1]?.type === 'block') {
      expect((items[1].item.block as { text: string }).text).toBe('这是正常正文。')
    }
  })

  test('Given 末尾思考太短 When 构建渲染项 Then 不当作最终答案', () => {
    const items = buildAssistantTurnRenderItems(
      [{ type: 'thinking', thinking: '嗯，让我想想。' }],
      { isStreaming: false },
    )
    expect(items.length).toBe(1)
    expect(items[0]?.type).toBe('process-group')
  })

  test('Given 思考块后面还有工具调用 When 构建渲染项 Then 不提升中间态思考', () => {
    const items = buildAssistantTurnRenderItems(
      [
        { type: 'thinking', thinking: LONG_ANSWER },
        { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
      ],
      { isStreaming: false },
    )
    expect(items.length).toBe(1)
    expect(items[0]?.type).toBe('process-group')
  })

  test('Given 已经提升过的块 When 再次执行提升 Then 结果保持不变', () => {
    const promoted = promoteThinkingOnlyAnswer([{ type: 'thinking', thinking: LONG_ANSWER }], false)
    expect(promoted).toEqual([{ type: 'text', text: LONG_ANSWER }])
    expect(promoteThinkingOnlyAnswer(promoted, false)).toBe(promoted)
  })

  test('Given 空内容或异常思考 When 执行提升 Then 原样返回', () => {
    expect(promoteThinkingOnlyAnswer([], false)).toEqual([])
    expect(promoteThinkingOnlyAnswer([{ type: 'thinking' } as SDKContentBlock], false)).toHaveLength(1)
    expect(
      promoteThinkingOnlyAnswer([{ type: 'thinking', thinking: LONG_ANSWER }], true),
    ).toEqual([{ type: 'thinking', thinking: LONG_ANSWER }])
  })
})
