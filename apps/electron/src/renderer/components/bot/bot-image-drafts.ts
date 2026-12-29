/**
 * 把粘贴/拖入的图片落成引擎草稿（官方 libraryStageBytes 同路径）。
 *
 * BotConversation 与 BotWindowApp 共用：返回 draftId 列表，随 submitBotTurn
 * 的 draftIds 一起交给主进程，由 main-bot-service 压成模型图片入参。
 */

export interface PastedImage {
  name: string
  mimeType: string
  bytes: Uint8Array
}

/** 支持的图片类型（与官方 Bot 对话一致）。 */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/** 单图上限（官方 MAX_IMAGE_SOURCE 32MiB 的渲染侧预检）。 */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024

/** 从 File 列表提取图片并读字节（粘贴板或拖放）。 */
export async function readImageFiles(files: FileList | File[] | undefined): Promise<PastedImage[]> {
  const images: PastedImage[] = []
  for (const file of Array.from(files ?? [])) {
    if (!file.type || !IMAGE_TYPES.includes(file.type)) continue
    try {
      images.push({
        name: file.name || 'pasted-image.png',
        mimeType: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
      })
    } catch (error) {
      console.warn('[Bot 对话] 读取粘贴图片失败:', error)
    }
  }
  return images
}

/**
 * 把图片草稿提交给引擎草稿区，返回 draftId 列表。
 * 超限/非图片直接丢弃并返回已成功的部分。
 */
export async function stageImageDrafts(botId: string, images: PastedImage[]): Promise<string[]> {
  const api = window.promaBotApi
  if (!api?.libraryStageBytes) return []
  const draftIds: string[] = []
  for (const image of images) {
    if (image.bytes.byteLength > MAX_IMAGE_BYTES) continue
    try {
      const draftId = await api.libraryStageBytes(botId, image.bytes, image.name, image.mimeType)
      if (typeof draftId === 'string' && draftId) draftIds.push(draftId)
    } catch (error) {
      console.warn('[Bot 对话] 图片草稿入库失败:', error)
    }
  }
  return draftIds
}
