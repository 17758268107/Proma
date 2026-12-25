import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { browserAgentActivityMapAtom, publishBrowserAgentActivityAtom } from '@/atoms/browser-activity'
import { subscribeBrowserAgentActivity } from '@/lib/browser-activity'

/** 操作结束后呼吸光保留的宽限时长；避免连续工具调用之间反复点亮与熄灭。 */
export const BROWSER_BREATH_GRACE_MS = 1200

/**
 * 该会话当前是否处于「Agent 正在操作内嵌页面」的状态。
 *
 * 状态由主进程广播，缓存在 Jotai atom 中，因此 Tab 切换导致 Slot 重新挂载时
 * 能立即恢复点亮，不会从熄灭重新淡入。
 */
export function useBrowserAgentActivity(sessionId: string): boolean {
  const publishActivity = useSetAtom(publishBrowserAgentActivityAtom)
  React.useEffect(
    () => subscribeBrowserAgentActivity((change) => {
      if (change.sessionId === sessionId) publishActivity(change)
    }),
    [publishActivity, sessionId],
  )

  const isActive = useAtomValue(browserAgentActivityMapAtom).get(sessionId)?.active === true
  const [lit, setLit] = React.useState(isActive)
  React.useEffect(() => {
    if (isActive) {
      setLit(true)
      return
    }
    const timer = setTimeout(() => setLit(false), BROWSER_BREATH_GRACE_MS)
    return () => clearTimeout(timer)
  }, [isActive])
  return lit
}
