/**
 * 侧边栏状态 Atoms
 *
 * 管理侧边栏视图模式（活跃 / 收藏 / 已归档）与收藏列表的排序偏好。
 */

import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import { DEFAULT_FAVORITES_SORT_KEY, type FavoritesSortKey } from '@/lib/favorites-workspace'

/** 侧边栏视图模式 */
export type SidebarViewMode = 'active' | 'favorites' | 'archived'

/** 侧边栏视图模式（active = 活跃，favorites = 收藏工作区，archived = 已归档） */
export const sidebarViewModeAtom = atom<SidebarViewMode>('active')

/** 收藏工作区的排序键（持久化，重启后保持用户选择；读取时统一归一化）。 */
export const favoritesSortKeyAtom = atomWithStorage<FavoritesSortKey>(
  'proma-sidebar-favorites-sort',
  DEFAULT_FAVORITES_SORT_KEY,
  undefined,
  { getOnInit: true },
)

/** 项目列表高度（px），用户可拖拽调整，持久化到 localStorage */
export const projectListHeightAtom = atomWithStorage<number>(
  'proma-workspace-list-height',
  120,
)

/** 左侧边栏宽度（px），用户可拖拽调整，持久化到 localStorage */
export const leftSidebarWidthAtom = atomWithStorage<number>(
  'proma-left-sidebar-width',
  240,
)
