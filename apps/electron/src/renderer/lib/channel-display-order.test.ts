import { describe, expect, test } from 'bun:test'
import { sortChannelsForSettings } from './channel-display-order'

interface FakeChannel {
  id: string
  enabled: boolean
}

describe('设置页渠道展示顺序（v0.22.80 对齐）', () => {
  test('Given 混合启用状态 When 排序 Then 已启用渠道排在前面', () => {
    const channels: FakeChannel[] = [
      { id: 'a', enabled: false },
      { id: 'b', enabled: true },
      { id: 'c', enabled: false },
      { id: 'd', enabled: true },
    ]

    expect(sortChannelsForSettings(channels).map((channel) => channel.id)).toEqual(['b', 'd', 'a', 'c'])
  })

  test('Given 全部启用 When 排序 Then 保持原顺序不变', () => {
    const channels: FakeChannel[] = [{ id: 'a', enabled: true }, { id: 'b', enabled: true }]

    expect(sortChannelsForSettings(channels).map((channel) => channel.id)).toEqual(['a', 'b'])
  })

  test('Given 全部停用 When 排序 Then 保持原顺序不变', () => {
    const channels: FakeChannel[] = [{ id: 'a', enabled: false }, { id: 'b', enabled: false }]

    expect(sortChannelsForSettings(channels).map((channel) => channel.id)).toEqual(['a', 'b'])
  })

  test('Given 空列表 When 排序 Then 返回空列表', () => {
    expect(sortChannelsForSettings([])).toEqual([])
  })

  test('Given 原数组 When 排序 Then 不修改原数组', () => {
    const channels: FakeChannel[] = [{ id: 'a', enabled: false }, { id: 'b', enabled: true }]
    const sorted = sortChannelsForSettings(channels)

    expect(channels.map((channel) => channel.id)).toEqual(['a', 'b'])
    expect(sorted).not.toBe(channels)
  })
})
