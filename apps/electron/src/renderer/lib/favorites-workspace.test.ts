import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta } from '@proma/shared'
import {
  buildFavoriteSessionList,
  filterFavoriteSessions,
  isFavoriteSession,
  normalizeFavoritesSortKey,
  shouldInheritFavorite,
  sortFavoriteSessions,
} from './favorites-workspace'

/** 构造一个最小可用的 Agent 会话元数据。 */
function session(overrides: Partial<AgentSessionMeta> & Pick<AgentSessionMeta, 'id'>): AgentSessionMeta {
  return {
    title: `会话 ${overrides.id}`,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

describe('收藏工作区过滤', () => {
  test('Given 混合星标与未星标会话 When 过滤收藏 Then 只保留已加星的活跃会话', () => {
    const sessions = [
      session({ id: 'starred-a', starred: true }),
      session({ id: 'plain-b' }),
      session({ id: 'starred-c', starred: true }),
    ]

    expect(filterFavoriteSessions(sessions).map((item) => item.id)).toEqual(['starred-a', 'starred-c'])
  })

  test('Given 星标会话已归档 When 过滤收藏 Then 默认不展示（归档即离开收藏区）', () => {
    const sessions = [session({ id: 'archived-star', starred: true, archived: true })]

    expect(filterFavoriteSessions(sessions)).toEqual([])
    expect(filterFavoriteSessions(sessions, { includeArchived: true }).map((item) => item.id))
      .toEqual(['archived-star'])
  })

  test('Given 星标会话仍是草稿 When 过滤收藏 Then 不进入收藏工作区', () => {
    const sessions = [
      session({ id: 'draft-star', starred: true, isDraft: true }),
      session({ id: 'pending-star', starred: true }),
    ]

    expect(filterFavoriteSessions(sessions, { draftSessionIds: new Set(['pending-star']) }).map((item) => item.id))
      .toEqual([])
  })

  test('Given 子会话与父会话都加了星 When 过滤收藏 Then 子会话不在顶层重复出现', () => {
    const sessions = [
      session({ id: 'parent', starred: true }),
      session({ id: 'child', starred: true, parentSessionId: 'parent' }),
      session({ id: 'orphan', starred: true, parentSessionId: 'not-favorite' }),
    ]

    expect(filterFavoriteSessions(sessions).map((item) => item.id)).toEqual(['parent', 'orphan'])
  })

  test('Given 星标值为 false 或未设置 When 判断收藏 Then 均视为未收藏', () => {
    expect(isFavoriteSession(session({ id: 'x', starred: false }))).toBe(false)
    expect(isFavoriteSession(session({ id: 'y' }))).toBe(false)
    expect(isFavoriteSession(session({ id: 'z', starred: true }))).toBe(true)
  })
})

describe('收藏工作区排序', () => {
  test('Given 星标会话包含手动置顶 When 排序 Then 置顶会话始终排在最前', () => {
    const sessions = [
      session({ id: 'old-pinned', starred: true, pinned: true, updatedAt: 100 }),
      session({ id: 'new-plain', starred: true, updatedAt: 900 }),
      session({ id: 'mid-pinned', starred: true, pinned: true, updatedAt: 500 }),
    ]

    expect(sortFavoriteSessions(sessions, 'updatedAt').map((item) => item.id))
      .toEqual(['mid-pinned', 'old-pinned', 'new-plain'])
  })

  test('Given 按创建时间排序 When 排序 Then 非置顶会话按 createdAt 降序', () => {
    const sessions = [
      session({ id: 'early', starred: true, createdAt: 100, updatedAt: 999 }),
      session({ id: 'late', starred: true, createdAt: 800, updatedAt: 1 }),
    ]

    expect(sortFavoriteSessions(sessions, 'createdAt').map((item) => item.id)).toEqual(['late', 'early'])
    expect(sortFavoriteSessions(sessions, 'updatedAt').map((item) => item.id)).toEqual(['early', 'late'])
  })

  test('Given 时间戳完全相同 When 排序 Then 按标题稳定排序，不随渲染抖动', () => {
    const sessions = [
      session({ id: 'b', title: 'Beta', starred: true, updatedAt: 500 }),
      session({ id: 'a', title: 'Alpha', starred: true, updatedAt: 500 }),
    ]

    expect(sortFavoriteSessions(sessions, 'updatedAt').map((item) => item.id)).toEqual(['a', 'b'])
  })

  test('Given 未知排序键 When 归一化 Then 回落到默认的最近更新', () => {
    expect(normalizeFavoritesSortKey('createdAt')).toBe('createdAt')
    expect(normalizeFavoritesSortKey('random')).toBe('updatedAt')
    expect(normalizeFavoritesSortKey(undefined)).toBe('updatedAt')
    expect(normalizeFavoritesSortKey(null)).toBe('updatedAt')
  })
})

describe('收藏工作区聚合与派生继承', () => {
  test('Given 全量会话 When 构建收藏列表 Then 过滤与排序一次性生效', () => {
    const sessions = [
      session({ id: 'plain', updatedAt: 900 }),
      session({ id: 'star-new', starred: true, updatedAt: 700 }),
      session({ id: 'star-old-pinned', starred: true, pinned: true, updatedAt: 100 }),
      session({ id: 'star-archived', starred: true, archived: true, updatedAt: 800 }),
    ]

    expect(buildFavoriteSessionList(sessions, {}, 'updatedAt').map((item) => item.id))
      .toEqual(['star-old-pinned', 'star-new'])
  })

  test('Given 源会话已加星 When 派生新会话 Then 自动继承收藏', () => {
    expect(shouldInheritFavorite(session({ id: 'src', starred: true }))).toBe(true)
  })

  test('Given 源会话未加星或不存在 When 派生新会话 Then 不继承收藏', () => {
    expect(shouldInheritFavorite(session({ id: 'src' }))).toBe(false)
    expect(shouldInheritFavorite(session({ id: 'src', starred: false }))).toBe(false)
    expect(shouldInheritFavorite(undefined)).toBe(false)
  })
})
