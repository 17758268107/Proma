import { describe, expect, test } from 'bun:test'
import {
  REASONING_LEVEL_SHORT_LABELS,
  modelReasoningKey,
  resolveEffectiveReasoningLevel,
} from './model-reasoning-level'

describe('模型推理档位生效值', () => {
  test('Given 用户未选择过档位 When 解析 Then 使用目录默认档位', () => {
    expect(resolveEffectiveReasoningLevel(
      {},
      'chan-1',
      'glm-5.4',
      ['low', 'high', 'max'],
      'max',
    )).toBe('max')
  })

  test('Given 用户已选择档位 When 解析 Then 用户选择优先于默认值', () => {
    expect(resolveEffectiveReasoningLevel(
      { [modelReasoningKey('chan-1', 'glm-5.4')]: 'low' },
      'chan-1',
      'glm-5.4',
      ['low', 'high', 'max'],
      'max',
    )).toBe('low')
  })

  test('Given 持久化的档位已不在当前档位表 When 解析 Then 回退默认档位', () => {
    expect(resolveEffectiveReasoningLevel(
      { [modelReasoningKey('chan-1', 'gpt-6.2-astra')]: 'off' },
      'chan-1',
      'gpt-6.2-astra',
      ['low', 'medium', 'high', 'xhigh', 'max'],
      'low',
    )).toBe('low')
  })

  test('Given 默认档位不在档位表 When 解析 Then 取第一个非关闭档位', () => {
    expect(resolveEffectiveReasoningLevel(
      {},
      'chan-1',
      'gemini-4-neon',
      ['off', 'low', 'medium'],
      'xhigh',
    )).toBe('low')
  })

  test('Given 模型没有档位表 When 解析 Then 返回 undefined 不臆造档位', () => {
    expect(resolveEffectiveReasoningLevel({}, 'chan-1', 'minimax-m4', [], undefined)).toBeUndefined()
    expect(resolveEffectiveReasoningLevel({}, 'chan-1', 'minimax-m4', undefined, undefined)).toBeUndefined()
  })

  test('Given 档位 key When 生成组合键 Then 渠道与模型都可区分', () => {
    expect(modelReasoningKey('a', 'b')).toBe('a:b')
    expect(modelReasoningKey('a', 'b')).not.toBe(modelReasoningKey('b', 'a'))
  })

  test('Given 全部档位 When 检查短标签 Then 每个档位都有单字展示名', () => {
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(REASONING_LEVEL_SHORT_LABELS[level]).toBeTruthy()
    }
    expect(REASONING_LEVEL_SHORT_LABELS.off).toBe('关')
    expect(REASONING_LEVEL_SHORT_LABELS.max).toBe('最大')
  })
})
