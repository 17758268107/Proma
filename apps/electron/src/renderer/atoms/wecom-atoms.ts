/**
 * 企业微信集成 Jotai 状态（多 Bot 版本）
 *
 * 管理多个企业微信智能机器人的 Bridge 连接状态。
 */

import { atom } from 'jotai'
import type { WeComBotBridgeState } from '@/types/wecom'

/** 所有 Bot 的状态（botId → 状态） */
export const wecomBotStatesAtom = atom<Record<string, WeComBotBridgeState>>({})

/** 任一 Bot 已连接 */
export const wecomAnyConnectedAtom = atom((get) => {
  const states = get(wecomBotStatesAtom)
  return Object.values(states).some((s) => s.status === 'connected')
})
