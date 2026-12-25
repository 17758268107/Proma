/**
 * EmojiAvatarPicker - 共享 emoji 头像选择弹层
 *
 * 从通用设置的用户档案头像选择中抽出，供用户档案与 Bot 头像（编辑弹窗、侧栏、会话顶栏）复用；
 * emoji-mart 的配置与弹层容器尺寸保持原样，避免两处出现不同外观。
 * - EmojiAvatarPicker：自带 PopoverTrigger 的完整受控弹层（点头像即开关）
 * - EmojiAvatarPickerContent：只提供弹层内容，供需要自己组合 Popover/ContextMenu 的调用方复用
 */

import * as React from 'react'
import Picker from '@emoji-mart/react'
import data from '@emoji-mart/data'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

interface EmojiMartEmoji {
  native: string
}

export type EmojiAvatarPickerSide = 'top' | 'right' | 'bottom' | 'left'
export type EmojiAvatarPickerAlign = 'start' | 'center' | 'end'

export interface EmojiAvatarPickerContentProps {
  /** 选中 emoji（原生字符） */
  onSelect: (emoji: string) => void
  /** 弹层底部附加内容（如用户档案的「上传自定义图片」入口） */
  footer?: React.ReactNode
  side?: EmojiAvatarPickerSide
  align?: EmojiAvatarPickerAlign
  /** 追加到弹层容器的类名 */
  className?: string
}

/** 选择器弹层内容（emoji-mart + 底部自定义区） */
export function EmojiAvatarPickerContent({
  onSelect,
  footer,
  side = 'right',
  align = 'start',
  className,
}: EmojiAvatarPickerContentProps): React.ReactElement {
  return (
    <PopoverContent side={side} align={align} sideOffset={12} className={cn('w-auto p-0 border-none shadow-xl', className)}>
      <Picker
        data={data}
        onEmojiSelect={(emoji: EmojiMartEmoji) => onSelect(emoji.native)}
        locale="zh"
        theme="auto"
        previewPosition="none"
        skinTonePosition="search"
        perLine={8}
      />
      {footer}
    </PopoverContent>
  )
}

export interface EmojiAvatarPickerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (emoji: string) => void
  /** 头像触发元素（点击即开关弹层） */
  children: React.ReactElement
  footer?: EmojiAvatarPickerContentProps['footer']
  side?: EmojiAvatarPickerSide
  align?: EmojiAvatarPickerAlign
}

/** 受控的头像 emoji 选择弹层 */
export function EmojiAvatarPicker({
  open,
  onOpenChange,
  onSelect,
  children,
  footer,
  side,
  align,
}: EmojiAvatarPickerProps): React.ReactElement {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <EmojiAvatarPickerContent onSelect={onSelect} footer={footer} side={side} align={align} />
    </Popover>
  )
}
