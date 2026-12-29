/**
 * Bot 活动附件（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-activity/agent/attachments.ts` 不在 stageD，官方
 * 0.25.52 main.cjs 无 `src/main/lib/bot-activity/*` 模块头（活动流的 agent
 * 附件目录在 0.25.52 不存在或已被内联，无法还原原文件）。本地按 D1
 * `types/bot/proma-library.ts` 的 PromaLibraryItem 重建活动卡片的附件投影，
 * 供 D8 的活动面板 / 任务汇报卡展示"这条活动带了哪些文件"。
 */

import type { PromaLibraryItem } from '../../../types/bot/proma-library'

/** 活动卡片上的附件行（只带展示与打开所需的最小字段）。 */
export interface ActivityAttachment {
  itemId: string
  name: string
  title: string
  mimeType: string
  size: number
  /** 资料库类别（libraryKindFromMime 的产物，D1 类型为宽松 string） */
  kind: string
  starred?: boolean
}

/** 单条资料库条目 → 活动附件行；已删除条目返回 null。 */
export function activityAttachmentOf(item: PromaLibraryItem | undefined | null): ActivityAttachment | null {
  if (!item || item.deletedAt || item.status === 'discarded') return null
  return {
    itemId: item.id,
    name: item.name,
    title: item.title || item.name,
    mimeType: item.mimeType,
    size: item.size,
    kind: item.kind,
    ...(item.starred ? { starred: true } : {}),
  }
}

/** 按锚点消息号把已交付条目分桶（活动流渲染"这条消息带了哪些文件"）。 */
export function attachmentsByMessage(items: readonly PromaLibraryItem[]): Map<number, ActivityAttachment[]> {
  const buckets = new Map<number, ActivityAttachment[]>()
  for (const item of items) {
    const attachment = activityAttachmentOf(item)
    if (!attachment || !item.anchor) continue
    const list = buckets.get(item.anchor.message) ?? []
    list.push(attachment)
    buckets.set(item.anchor.message, list)
  }
  return buckets
}

/** 任务/回合产出的条目投影（无锚点的 staged→delivered 产物清单用）。 */
export function taskAttachments(items: readonly PromaLibraryItem[], taskId: string): ActivityAttachment[] {
  return items.filter((item) => item.taskId === taskId).flatMap((item) => {
    const attachment = activityAttachmentOf(item)
    return attachment ? [attachment] : []
  })
}
