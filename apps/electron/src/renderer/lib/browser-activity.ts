import type { BrowserActivityChange } from '@proma/shared'

type BrowserActivityListener = (change: BrowserActivityChange) => void

const listeners = new Set<BrowserActivityListener>()
let disconnect: (() => void) | null = null

function dispatchActivity(change: BrowserActivityChange): void {
  for (const listener of [...listeners]) listener(change)
}

/**
 * 订阅主进程的 Agent 浏览器操作活跃事件。
 *
 * 双 Pane 与多个面板共用同一条 IPC 订阅：首个消费者挂载时建立，
 * 最后一个消费者卸载时断开，避免重复监听造成的状态抖动。
 */
export function subscribeBrowserAgentActivity(listener: BrowserActivityListener): () => void {
  listeners.add(listener)
  if (!disconnect) {
    const subscribe = (window.electronAPI as Partial<typeof window.electronAPI>).onAgentBrowserActivityChanged
    if (typeof subscribe === 'function') {
      disconnect = subscribe(dispatchActivity)
    }
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && disconnect) {
      disconnect()
      disconnect = null
    }
  }
}
