import type { HtmlPreviewFocusSnapshot } from '@proma/shared'
import type { PreviewFile } from '@/atoms/preview-atoms'

/**
 * 从主进程记录的 HTML 预览焦点重建右侧工作区的预览文件（v0.23.62 拆窗保留右工作区）。
 *
 * 独立窗口是一份新的 renderer，预览状态不随进程共享；主进程按会话保存了右侧
 * 正在呈现的 HTML 文件，这里把它还原成打开预览所需的最小元数据。
 * 没有记录或路径为空时返回 null，调用方保持默认工作区即可。
 */
export function buildPreviewFileFromHtmlFocus(
  snapshot: HtmlPreviewFocusSnapshot | null | undefined,
): PreviewFile | null {
  const filePath = snapshot?.filePath?.trim()
  if (!filePath) return null
  const separatorIndex = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return {
    filePath,
    ...(separatorIndex > 0 ? { dirPath: filePath.slice(0, separatorIndex) } : {}),
    previewOnly: true,
  }
}
