/**
 * ModeSwitcher - 主入口指示器
 *
 * Chat 模式已正式退役：主入口统一为 Agent，因此这里不再提供 Chat/Agent 模式切换，
 * 仅保留一个静态的 Agent 标识，维持侧边栏顶部的既有布局与视觉节奏。
 * 历史 Chat 会话改由「设置 → 历史 Chat」找回，打开后仍复用 ChatView 渲染。
 */

import * as React from 'react'
import { Bot } from 'lucide-react'
import { cn } from '@/lib/utils'

export function ModeSwitcher(): React.ReactElement {
  return (
    <div className="pt-2 titlebar-drag-region select-none">
      <div className="relative flex rounded-xl p-1 titlebar-drag-region mode-switcher-track sidebar-control-surface">
        {/* 单一入口：滑动指示器铺满整条轨道 */}
        <div className="mode-slider pointer-events-none absolute inset-x-1 top-1 bottom-1 rounded-lg bg-background shadow-sm" />
        <span
          className={cn(
            'mode-btn mode-btn-selected relative z-[1] flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-0 text-sm font-medium text-foreground select-none',
          )}
        >
          <Bot size={15} />
          Agent
        </span>
      </div>
    </div>
  )
}
