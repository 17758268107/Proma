/**
 * 设置页渠道展示顺序（v0.22.80 对齐）。
 *
 * 模型设置改版后渠道以卡片呈现：已启用的渠道自动排在前面，
 * 两组内部都保持用户原有的相对顺序，不改动渠道数据本身。
 */
export function sortChannelsForSettings<T extends { enabled?: boolean }>(channels: readonly T[]): T[] {
  const enabled: T[] = []
  const disabled: T[] = []
  for (const channel of channels) {
    if (channel.enabled) enabled.push(channel)
    else disabled.push(channel)
  }
  return [...enabled, ...disabled]
}
