/**
 * BotAvatarMenu - Bot 头像的交互包装
 *
 * 侧栏与会话顶栏的 Bot 头像共用：左键（或回车/空格）打开共享 emoji 选择器，
 * 右键弹出「更换头像 / 编辑 Bot」菜单；选中 emoji 后直接走现有 Bot 更新 IPC 写回。
 * 头像为空时的展示仍由调用方决定，这里只负责包装。
 */

import * as React from 'react'
import { useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'
import { Popover, PopoverAnchor } from '@/components/ui/popover'
import {
  EmojiAvatarPickerContent,
  type EmojiAvatarPickerAlign,
  type EmojiAvatarPickerSide,
} from '@/components/emoji-avatar-picker/EmojiAvatarPicker'
import { botProfileDialogBotIdAtom, botsAtom } from '@/atoms/bot-atoms'
import { cn } from '@/lib/utils'
import type { BotRecord } from '@proma/shared'

interface BotAvatarMenuProps {
  bot: BotRecord
  /** 头像元素类名，保持各处原有视觉 */
  className?: string
  /** 头像内容（emoji 等） */
  children: React.ReactNode
  /**
   * 左键/键盘触发行为。默认打开头像选择器；
   * 折叠侧栏的头像本身就是打开主会话的唯一入口，传入该回调可保留原行为。
   */
  onActivate?: () => void
  side?: EmojiAvatarPickerSide
  align?: EmojiAvatarPickerAlign
}

export function BotAvatarMenu({
  bot,
  className,
  children,
  onActivate,
  side = 'bottom',
  align = 'start',
}: BotAvatarMenuProps): React.ReactElement {
  const [pickerOpen, setPickerOpen] = React.useState(false)
  const setBots = useSetAtom(botsAtom)
  const setProfileBotId = useSetAtom(botProfileDialogBotIdAtom)

  const handleActivate = (): void => {
    if (onActivate) {
      onActivate()
      return
    }
    setPickerOpen(true)
  }

  const handleSelect = async (emoji: string): Promise<void> => {
    setPickerOpen(false)
    if (emoji === bot.avatar) return
    try {
      const updated = await window.electronAPI.updateBot({ id: bot.id, avatar: emoji })
      if (!updated) {
        toast.error('Bot 不存在或已被删除')
        return
      }
      setBots((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      toast.success(`已更新「${updated.name}」的头像`)
    } catch (error) {
      console.error('[Proma Bot] 更新头像失败:', error)
      toast.error('更新头像失败', { description: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <PopoverAnchor asChild>
            <span
              role="button"
              tabIndex={0}
              aria-label={`更换 ${bot.name} 的头像`}
              className={cn('cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-ring', className)}
              onClick={(event) => {
                event.stopPropagation()
                handleActivate()
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                event.stopPropagation()
                handleActivate()
              }}
            >
              {children}
            </span>
          </PopoverAnchor>
        </ContextMenuTrigger>
        <ContextMenuContent className="z-[9999] w-36 min-w-0 p-0.5">
          <ContextMenuItem onSelect={() => setPickerOpen(true)}>更换头像</ContextMenuItem>
          <ContextMenuItem onSelect={() => setProfileBotId(bot.id)}>编辑 Bot</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <EmojiAvatarPickerContent onSelect={(emoji) => { void handleSelect(emoji) }} side={side} align={align} />
    </Popover>
  )
}
