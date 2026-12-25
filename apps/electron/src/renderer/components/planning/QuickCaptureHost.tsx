/**
 * 快速捕获宿主（v0.22.0 清单全局快速捕获）
 *
 * 主窗口由 GlobalShortcuts 承载捕获面板与应用级快捷键；独立会话/探索窗口不挂全量
 * GlobalShortcuts（避免 Cmd+N / Cmd+W 等应用级行为串窗），这里提供一个就地宿主：
 * 渲染捕获面板并监听 Cmd/Ctrl+Shift+T 开关，保证「随时唤起」在所有窗口一致生效。
 */

import * as React from 'react'
import { useSetAtom } from 'jotai'
import { quickCaptureOpenAtom } from '@/atoms/planning-atoms'
import { QuickCapturePanel } from './QuickCapturePanel'

export function QuickCaptureHost(): React.ReactElement {
  const setOpen = useSetAtom(quickCaptureOpenAtom)

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // 输入法组合中不拦截
      if (event.isComposing) return
      const mod = event.metaKey || event.ctrlKey
      if (!mod || !event.shiftKey || event.altKey) return
      if (event.key.toLowerCase() !== 't') return
      event.preventDefault()
      setOpen((current) => !current)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [setOpen])

  return <QuickCapturePanel />
}
