/**
 * UserAvatar - 用户头像组件
 *
 * 对标 Cherry Studio 的 EmojiAvatar 设计：
 * - 支持 emoji 字符串（直接渲染文字）
 * - 支持 data:image/* URL（渲染为图片）
 * - 可配置大小
 * - 圆角 20%，柔和边框
 */

import * as React from 'react'
import { UserRound } from 'lucide-react'
import { cn } from '@/lib/utils'

interface UserAvatarProps {
  /** 头像内容（emoji 字符串 或 data:image/* URL） */
  avatar: string
  /** 尺寸（像素），默认 35 */
  size?: number
  className?: string
  onClick?: React.MouseEventHandler<HTMLDivElement>
}

/** 判断是否为图片 URL（data:image 或 http） */
function isImageUrl(avatar: string): boolean {
  return avatar.startsWith('data:image') || avatar.startsWith('http')
}

export function UserAvatar({
  avatar,
  size = 35,
  className,
  onClick,
}: UserAvatarProps): React.ReactElement {
  const fontSize = Math.round(size * 0.5)
  const isImage = isImageUrl(avatar)
  const [imageFailed, setImageFailed] = React.useState(false)

  // 头像源变化时重置失败状态，避免切换账号后沿用上一张图的错误结果。
  React.useEffect(() => {
    setImageFailed(false)
  }, [avatar])

  if (isImage && !imageFailed) {
    return (
      <div
        className={cn(
          'shrink-0 overflow-hidden rounded-[20%] border-[0.5px] border-foreground/10',
          // 远程头像加载期间用浅色占位，避免圆形区域先闪一下空白。
          'bg-muted/60',
          onClick && 'cursor-pointer hover:opacity-80 transition-opacity',
          className
        )}
        style={{ width: size, height: size }}
        onClick={onClick}
      >
        <img
          src={avatar}
          alt="用户头像"
          className="size-full object-cover"
          onError={() => setImageFailed(true)}
        />
      </div>
    )
  }

  // emoji 渲染；图片加载失败（含远程头像不可达）时退回默认头像图标。
  return (
    <div
      className={cn(
        'shrink-0 flex items-center justify-center rounded-[20%]',
        'bg-foreground/[0.04] dark:bg-foreground/[0.08] border-[0.5px] border-foreground/10',
        onClick && 'cursor-pointer hover:opacity-80 transition-opacity',
        className
      )}
      style={{ width: size, height: size, fontSize }}
      onClick={onClick}
    >
      {isImage ? <UserRound size={Math.round(size * 0.52)} className="text-muted-foreground" /> : avatar}
    </div>
  )
}
