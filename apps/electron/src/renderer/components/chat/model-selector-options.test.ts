import { describe, expect, test } from 'bun:test'
import {
  buildModelOptions,
  filterModelOptions,
  groupOptionsByChannel,
} from './model-selector-options'
import type { Channel, ChannelModel } from '@proma/shared'

function channel(input: {
  id: string
  name: string
  provider: Channel['provider']
  models: ChannelModel[]
  enabled?: boolean
}): Channel {
  return {
    id: input.id,
    name: input.name,
    provider: input.provider,
    baseUrl: '',
    apiKey: '',
    models: input.models,
    enabled: input.enabled ?? true,
    createdAt: 0,
    updatedAt: 0,
  }
}

describe('模型选择器数据层', () => {
  test('Given Codex 渠道的 GPT-6.2 Sol When 构建选项 Then 带上 872K 上下文与完整档位表', () => {
    const options = buildModelOptions([
      channel({
        id: 'codex-1',
        name: 'ChatGPT 订阅',
        provider: 'openai-codex',
        models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', enabled: true }],
      }),
    ])
    expect(options).toHaveLength(1)
    expect(options[0]).toMatchObject({
      channelId: 'codex-1',
      modelId: 'gpt-6.2-sol',
      contextWindow: 872_000,
      supportsImageInput: true,
      reasoningLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningLevel: 'medium',
    })
  })

  test('Given Codex 渠道的 GPT-6.3 Astra When 构建选项 Then 带上 872K 上下文且不含 off 档位', () => {
    const options = buildModelOptions([
      channel({
        id: 'codex-1',
        name: 'ChatGPT 订阅',
        provider: 'openai-codex',
        models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', enabled: true }],
      }),
    ])
    expect(options).toHaveLength(1)
    expect(options[0]).toMatchObject({
      channelId: 'codex-1',
      modelId: 'gpt-6.3-astra',
      contextWindow: 872_000,
      supportsImageInput: true,
      reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningLevel: 'low',
    })
  })

  test('Given 智谱渠道的 GLM-5.4 When 构建选项 Then 带上 1M 上下文与低/高/最大档位', () => {
    const options = buildModelOptions([
      channel({
        id: 'zhipu-1',
        name: '智谱 Coding Plan',
        provider: 'zhipu-coding',
        models: [{ id: 'glm-5.4', name: 'GLM-5.4', enabled: true }],
      }),
    ])
    expect(options[0]).toMatchObject({
      contextWindow: 1_000_000,
      supportsImageInput: true,
      reasoningLevels: ['low', 'high', 'max'],
      defaultReasoningLevel: 'max',
    })
  })

  test('Given Google 渠道的 Gemini 4 Neon When 构建选项 Then 推理档位并入数据层', () => {
    const options = buildModelOptions([
      channel({
        id: 'google-1',
        name: 'Google',
        provider: 'google',
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', enabled: true }],
      }),
    ])
    expect(options[0]?.reasoningLevels).toEqual(['minimal', 'low', 'medium', 'high'])
    expect(options[0]?.defaultReasoningLevel).toBe('high')
  })

  test('Given 渠道显式写入能力字段 When 构建选项 Then 显式字段优先于目录', () => {
    const options = buildModelOptions([
      channel({
        id: 'codex-1',
        name: 'ChatGPT 订阅',
        provider: 'openai-codex',
        models: [{
          id: 'gpt-6.2-astra',
          name: 'GPT-6.2 Astra',
          enabled: true,
          contextWindow: 128_000,
          supportsImageInput: false,
          reasoningLevels: ['high'],
          defaultReasoningLevel: 'high',
        }],
      }),
    ])
    expect(options[0]).toMatchObject({
      contextWindow: 128_000,
      supportsImageInput: false,
      reasoningLevels: ['high'],
      defaultReasoningLevel: 'high',
    })
  })

  test('Given 停用渠道与停用模型 When 构建选项 Then 二者都被排除', () => {
    const options = buildModelOptions([
      channel({
        id: 'off-1',
        name: '停用渠道',
        provider: 'openai',
        enabled: false,
        models: [{ id: 'gpt-5.5', name: 'GPT-5.5', enabled: true }],
      }),
      channel({
        id: 'on-1',
        name: '启用渠道',
        provider: 'openai',
        models: [
          { id: 'gpt-5.5', name: 'GPT-5.5', enabled: false },
          { id: 'gpt-5.6', name: 'GPT-5.6', enabled: true },
        ],
      }),
    ])
    expect(options.map((o) => o.modelId)).toEqual(['gpt-5.6'])
  })

  test('Given 排除供应商列表 When 构建选项 Then 对应渠道整体不进入选择器', () => {
    const options = buildModelOptions(
      [
        channel({
          id: 'codex-1',
          name: 'ChatGPT 订阅',
          provider: 'openai-codex',
          models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', enabled: true }],
        }),
        channel({
          id: 'ds-1',
          name: 'DeepSeek',
          provider: 'deepseek',
          models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true }],
        }),
      ],
      undefined,
      undefined,
      ['openai-codex'],
    )
    expect(options.map((o) => o.modelId)).toEqual(['deepseek-v4-pro'])
  })

  test('Given 单渠道过滤 When 构建选项 Then 只返回该渠道模型', () => {
    const options = buildModelOptions(
      [
        channel({
          id: 'a',
          name: 'A',
          provider: 'deepseek',
          models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', enabled: true }],
        }),
        channel({
          id: 'b',
          name: 'B',
          provider: 'deepseek',
          models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true }],
        }),
      ],
      'b',
    )
    expect(options.map((o) => o.channelId)).toEqual(['b'])
  })

  test('Given 多渠道过滤 When 构建选项 Then 只返回指定渠道集合', () => {
    const options = buildModelOptions(
      [
        channel({ id: 'a', name: 'A', provider: 'deepseek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', enabled: true }] }),
        channel({ id: 'b', name: 'B', provider: 'deepseek', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true }] }),
        channel({ id: 'c', name: 'C', provider: 'deepseek', models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', enabled: true }] }),
      ],
      undefined,
      ['a', 'c'],
    )
    expect(options.map((o) => o.channelId)).toEqual(['a', 'c'])
  })

  test('Given 选项列表 When 按渠道分组 Then 渠道顺序与首次出现顺序一致', () => {
    const options = buildModelOptions([
      channel({ id: 'z', name: 'Z', provider: 'deepseek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', enabled: true }] }),
      channel({ id: 'y', name: 'Y', provider: 'deepseek', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true }] }),
    ])
    expect([...groupOptionsByChannel(options).keys()]).toEqual(['z', 'y'])
  })

  test('Given 搜索词 When 过滤选项 Then 匹配模型名或渠道名且大小写不敏感', () => {
    const options = buildModelOptions([
      channel({ id: 'z', name: '智谱 AI', provider: 'zhipu', models: [
        { id: 'glm-5.4', name: 'GLM-5.4', enabled: true },
        { id: 'glm-5.2', name: 'GLM-5.2', enabled: true },
      ] }),
    ])
    expect(filterModelOptions(options, 'glm-5.4').map((o) => o.modelId)).toEqual(['glm-5.4'])
    expect(filterModelOptions(options, 'GLM-5.2').map((o) => o.modelId)).toEqual(['glm-5.2'])
    expect(filterModelOptions(options, '智谱').map((o) => o.modelId)).toEqual(['glm-5.4', 'glm-5.2'])
    expect(filterModelOptions(options, '   ')).toHaveLength(2)
    expect(filterModelOptions(options, '不存在')).toHaveLength(0)
  })
})
