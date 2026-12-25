import { describe, expect, test } from 'bun:test'
import { mergePiEntryBindings, rebuildPiEntryBindings } from './pi-entry-bindings'

/** Pi artifact 侧的 assistant content（toolCall 原样带 provider 下发的 id）。 */
function piBlocks(toolId: string, text: string) {
  return [
    { type: 'thinking', thinking: '想一想' },
    { type: 'text', text },
    { type: 'toolCall', id: toolId, name: 'read', arguments: { path: 'a.ts' } },
  ]
}

/** Proma 侧同一轮回复：tool_use.id 与 Pi 一致，input 被 normalizeToolUseInput 改过名。 */
function promaBlocks(toolId: string, text: string) {
  return [
    { type: 'thinking', thinking: '想一想' },
    { type: 'text', text },
    { type: 'tool_use', id: toolId, name: 'Read', input: { file_path: 'a.ts' } },
  ]
}

describe('rebuildPiEntryBindings', () => {
  test('签名唯一时按顺序建立映射，忽略两侧字段命名差异', () => {
    const bindings = rebuildPiEntryBindings({
      promaAssistants: [
        { uuid: 'u1', content: promaBlocks('t1', '第一条') },
        { uuid: 'u2', content: promaBlocks('t2', '第二条') },
      ],
      piEntries: [
        { id: 'e1', content: piBlocks('t1', '第一条') },
        { id: 'e2', content: piBlocks('t2', '第二条') },
      ],
    })
    expect(bindings).toEqual({ u1: 'e1', u2: 'e2' })
  })

  test('同名出现多次视为歧义，整组跳过，绝不猜', () => {
    const bindings = rebuildPiEntryBindings({
      promaAssistants: [
        { uuid: 'u1', content: promaBlocks('dup', '重复') },
        { uuid: 'u2', content: promaBlocks('dup', '重复') },
        { uuid: 'u3', content: promaBlocks('t3', '唯一') },
      ],
      piEntries: [
        { id: 'e1', content: piBlocks('dup', '重复') },
        { id: 'e2', content: piBlocks('dup', '重复') },
        { id: 'e3', content: piBlocks('t3', '唯一') },
      ],
    })
    expect(bindings).toEqual({ u3: 'e3' })
  })

  test('无工具/无文本/无思考的退化签名不参与匹配', () => {
    const bindings = rebuildPiEntryBindings({
      promaAssistants: [{ uuid: 'u1', content: [{ type: 'image' }] }],
      piEntries: [{ id: 'e1', content: [{ type: 'image' }] }],
    })
    expect(bindings).toEqual({})
  })

  test('entry 顺序倒挂时跳过该条，避免绑到别的轮次', () => {
    const bindings = rebuildPiEntryBindings({
      promaAssistants: [
        { uuid: 'u1', content: promaBlocks('t2', '第二条') },
        { uuid: 'u2', content: promaBlocks('t1', '第一条') },
      ],
      piEntries: [
        { id: 'e1', content: piBlocks('t1', '第一条') },
        { id: 'e2', content: piBlocks('t2', '第二条') },
      ],
    })
    expect(bindings).toEqual({ u1: 'e2' })
  })

  test('artifact 里没有对应轮次时保持不映射', () => {
    const bindings = rebuildPiEntryBindings({
      promaAssistants: [{ uuid: 'u1', content: promaBlocks('t1', '只在 Proma 侧存在') }],
      piEntries: [],
    })
    expect(bindings).toEqual({})
  })
})

describe('mergePiEntryBindings', () => {
  test('既有映射绝不被覆盖或丢弃', () => {
    const merged = mergePiEntryBindings(
      { u1: 'old-entry', u2: 'e2' },
      { u1: 'other-entry', u3: 'e3' },
    )
    expect(merged).toEqual({ u1: 'old-entry', u2: 'e2', u3: 'e3' })
  })

  test('两侧都为空时返回空对象', () => {
    expect(mergePiEntryBindings(undefined, undefined)).toEqual({})
  })
})
