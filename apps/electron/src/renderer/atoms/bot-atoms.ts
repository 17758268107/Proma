/**
 * Proma Bot（本地 Bot 模式）状态管理
 *
 * - botsAtom：Bot 列表（由 BotSidebarSection 初始化并从主进程订阅变更刷新）
 * - botProfileDialogBotIdAtom：档案编辑弹窗当前 Bot
 * - botRoutinesDialogBotIdAtom：例行任务弹窗当前 Bot
 */

import { atom } from 'jotai'
import type { BotRecord } from '@proma/shared'

/** 全部 Bot 列表 */
export const botsAtom = atom<BotRecord[]>([])

/** 是否已完成首次加载（避免把「尚未加载」误显示成未读） */
export const botsLoadedAtom = atom<boolean>(false)

/** 当前打开「Bot 档案」弹窗的 Bot ID */
export const botProfileDialogBotIdAtom = atom<string | null>(null)

/** 当前打开「例行任务」弹窗的 Bot ID */
export const botRoutinesDialogBotIdAtom = atom<string | null>(null)
