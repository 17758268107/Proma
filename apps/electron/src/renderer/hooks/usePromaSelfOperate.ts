/**
 * usePromaSelfOperate - 渲染进程自操作订阅钩子
 *
 * 只在「Proma 自操作」启用时订阅主进程下发的请求，并把处理结果回包给主进程。
 * 卸载或开关关闭时取消订阅，并通知主进程渲染侧已不再就绪。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { promaSelfOperateEnabledAtom } from '@/atoms/ui-preferences'
import { handlePromaSelfOperateRequest } from '@/lib/proma-self-operate-handlers'
import type { PromaSelfOperateRequest } from '@proma/shared'

export function usePromaSelfOperate(): void {
  const enabled = useAtomValue(promaSelfOperateEnabledAtom)

  React.useEffect(() => {
    if (!enabled) return

    const unsubscribe = window.electronAPI.promaSelfOperate.onRequest((request: PromaSelfOperateRequest): void => {
      void handlePromaSelfOperateRequest(request)
        .then((response) => window.electronAPI.promaSelfOperate.respond(response))
        .catch((error: unknown) => {
          console.error('[Proma 自操作] 处理请求失败:', error)
          // 兜底回包：即使处理器抛错，也要让主进程解除等待，避免 Agent 挂死。
          void window.electronAPI.promaSelfOperate.respond({
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }).catch(() => {
            // 通道已不可用（例如窗口正在关闭），忽略即可。
          })
        })
    })

    void window.electronAPI.promaSelfOperate.register(true).catch((error: unknown) => {
      console.error('[Proma 自操作] 登记订阅状态失败:', error)
    })

    return () => {
      unsubscribe()
      void window.electronAPI.promaSelfOperate.register(false).catch((error: unknown) => {
        console.error('[Proma 自操作] 注销订阅状态失败:', error)
      })
    }
  }, [enabled])
}
