/**
 * 模型选择器的数据层（纯函数）
 *
 * 把「渠道列表 → 扁平模型选项」的推导从 React 组件中剥离，
 * 便于 `bun test` 直接覆盖，也保证主进程 / 渲染进程共用同一份能力解析口径。
 */

import { resolveModelCapabilities } from '@proma/shared'
import type { Channel, ModelOption, ProviderType } from '@proma/shared'

/** 从渠道列表构建扁平化的模型选项（附带本地预设目录解析出的能力与推理档位）。 */
export function buildModelOptions(
  channels: Channel[],
  filterChannelId?: string,
  filterChannelIds?: string[],
  excludedProviders?: readonly ProviderType[],
): ModelOption[] {
  const options: ModelOption[] = []

  for (const channel of channels) {
    if (!channel.enabled) continue
    if (filterChannelId && channel.id !== filterChannelId) continue
    if (filterChannelIds && !filterChannelIds.includes(channel.id)) continue
    if (excludedProviders?.includes(channel.provider)) continue

    for (const model of channel.models) {
      if (!model.enabled) continue

      const capabilities = resolveModelCapabilities(channel.provider, model.id, model)
      options.push({
        channelId: channel.id,
        channelName: channel.name,
        modelId: model.id,
        modelName: model.name,
        provider: channel.provider,
        ...(capabilities.contextWindow !== undefined ? { contextWindow: capabilities.contextWindow } : {}),
        ...(capabilities.supportsImageInput !== undefined ? { supportsImageInput: capabilities.supportsImageInput } : {}),
        ...(capabilities.reasoningLevels ? { reasoningLevels: capabilities.reasoningLevels } : {}),
        ...(capabilities.defaultReasoningLevel ? { defaultReasoningLevel: capabilities.defaultReasoningLevel } : {}),
      })
    }
  }

  return options
}

/** 按渠道分组模型选项，保持渠道首次出现的顺序。 */
export function groupOptionsByChannel(options: ModelOption[]): Map<string, ModelOption[]> {
  const groups = new Map<string, ModelOption[]>()

  for (const option of options) {
    const group = groups.get(option.channelId) ?? []
    group.push(option)
    groups.set(option.channelId, group)
  }

  return groups
}

/** 按搜索词过滤模型选项（匹配模型名或渠道名，大小写不敏感）。 */
export function filterModelOptions(options: ModelOption[], query: string): ModelOption[] {
  const keyword = query.trim().toLowerCase()
  if (!keyword) return options
  return options.filter(
    (option) =>
      option.modelName.toLowerCase().includes(keyword)
      || option.channelName.toLowerCase().includes(keyword),
  )
}
