import type { AgentSessionMeta } from '@proma/shared'

/**
 * 收藏工作区（v0.20.0）纯逻辑
 *
 * 星标会话集中到一个收藏工作区：过滤、排序与派生继承规则都在这里，
 * 组件侧只负责渲染，便于单测与复用。
 */

/** 收藏工作区的排序键。 */
export type FavoritesSortKey = 'updatedAt' | 'createdAt'

/** 排序键对应的界面文案。 */
export const FAVORITES_SORT_LABELS: Readonly<Record<FavoritesSortKey, string>> = {
  updatedAt: '最近更新',
  createdAt: '最近创建',
}

/** 默认按最近更新时间排序。 */
export const DEFAULT_FAVORITES_SORT_KEY: FavoritesSortKey = 'updatedAt'

/** 校验持久化的排序键；未知值回落到默认，避免脏数据导致列表异常。 */
export function normalizeFavoritesSortKey(candidate: unknown): FavoritesSortKey {
  return candidate === 'createdAt' || candidate === 'updatedAt'
    ? candidate
    : DEFAULT_FAVORITES_SORT_KEY
}

/** 会话是否已星标（即已加入收藏）。 */
export function isFavoriteSession(session: Pick<AgentSessionMeta, 'starred'>): boolean {
  return session.starred === true
}

export interface FavoriteSessionFilterOptions {
  /** 尚未发送首条消息的临时会话 ID 集合。 */
  draftSessionIds?: ReadonlySet<string>
  /** 是否包含已归档会话；默认 false（归档即离开收藏工作区）。 */
  includeArchived?: boolean
}

/**
 * 收藏工作区可见会话：已加星、未归档、非草稿。
 *
 * 若某会话的父会话同样在收藏列表内，则不在顶层重复展示——它会作为父会话
 * 的子会话在展开时出现，避免同一个会话在收藏区里出现两次。
 */
export function filterFavoriteSessions(
  sessions: readonly AgentSessionMeta[],
  options: FavoriteSessionFilterOptions = {},
): AgentSessionMeta[] {
  const { draftSessionIds, includeArchived = false } = options
  const favorites = sessions.filter((session) =>
    isFavoriteSession(session)
    && (includeArchived || !session.archived)
    && !session.isDraft
    && !(draftSessionIds?.has(session.id) ?? false),
  )
  const favoriteIds = new Set(favorites.map((session) => session.id))
  return favorites.filter((session) =>
    !(session.parentSessionId && favoriteIds.has(session.parentSessionId)),
  )
}

/**
 * 收藏列表排序：手动置顶的会话优先，其余按排序键降序（新→旧）。
 *
 * 置顶是收藏工作区内的“二次强调”，因此始终压过时间排序；
 * 同一档内再按 updatedAt / createdAt 降序，保持与主进程列表一致的稳定性。
 */
export function sortFavoriteSessions(
  sessions: readonly AgentSessionMeta[],
  sortKey: FavoritesSortKey = DEFAULT_FAVORITES_SORT_KEY,
): AgentSessionMeta[] {
  return [...sessions].sort((a, b) => {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1
    const aValue = sortKey === 'createdAt' ? a.createdAt : a.updatedAt
    const bValue = sortKey === 'createdAt' ? b.createdAt : b.updatedAt
    if (aValue !== bValue) return bValue - aValue
    // 时间完全相同时按标题稳定排序，避免每次渲染都交换行。
    return a.title.localeCompare(b.title)
  })
}

/** 收藏工作区列表 = 过滤 + 排序。 */
export function buildFavoriteSessionList(
  sessions: readonly AgentSessionMeta[],
  options: FavoriteSessionFilterOptions = {},
  sortKey: FavoritesSortKey = DEFAULT_FAVORITES_SORT_KEY,
): AgentSessionMeta[] {
  return sortFavoriteSessions(filterFavoriteSessions(sessions, options), sortKey)
}

/**
 * 派生会话的收藏继承（v0.20.0）。
 *
 * 从加星会话 fork / 探索分支派生出的新会话自动带星标，
 * 避免重要上下文在分叉后散落到普通项目列表。
 */
export function shouldInheritFavorite(
  source: Pick<AgentSessionMeta, 'starred'> | undefined,
): boolean {
  return source ? isFavoriteSession(source) : false
}
