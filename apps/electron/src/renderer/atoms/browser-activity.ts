import { atom } from 'jotai'
import type { BrowserActivityChange } from '@proma/shared'

/**
 * Agent 浏览器操作活跃状态。
 *
 * 主进程在 Agent 浏览器操作开始/结束以及停止时广播，渲染层据此点亮或熄灭
 * 内嵌页面四周的蓝色呼吸光。这里只缓存最新一条，不记录历史。
 */
export const browserAgentActivityMapAtom = atom<Map<string, BrowserActivityChange>>(new Map())

/** 写入一条活跃状态；与当前状态相同时不产生新引用，避免无谓重渲染。 */
export const publishBrowserAgentActivityAtom = atom(
  null,
  (get, set, change: BrowserActivityChange) => {
    const previous = get(browserAgentActivityMapAtom)
    if (previous.get(change.sessionId)?.active === change.active) return
    const next = new Map(previous)
    next.set(change.sessionId, change)
    set(browserAgentActivityMapAtom, next)
  },
)

/** 会话被销毁时移除其活跃状态，防止已关闭会话残留点亮标记。 */
export const clearBrowserAgentActivityAtom = atom(
  null,
  (get, set, sessionId: string) => {
    const previous = get(browserAgentActivityMapAtom)
    if (!previous.has(sessionId)) return
    const next = new Map(previous)
    next.delete(sessionId)
    set(browserAgentActivityMapAtom, next)
  },
)
