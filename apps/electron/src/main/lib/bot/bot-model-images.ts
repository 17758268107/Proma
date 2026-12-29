/**
 * Bot 模型图片管道（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/bot-model-images.ts`（stageD 有切片，逐函数移植）。
 * 职责：把会话里的 image part 统一压成 JPEG（≤1600px，sharp）再发给模型；
 * 历史图片在 413 超限时先"省略历史图"重试；被省略的图片写回会话投影
 * （appendContextEdit），让模型知道图没发。
 *
 * D3 注入位（main-bot-service.ts L793 `imageInputs` TODO）：
 * `imageInputFromBuffer(buffer, itemId)` 即"把 image 草稿转成模型可吃的图片"，
 * D8 用它把 inputId 草稿（staged lib 图片）映射成 send(prompt, imageInputs) 的入参。
 */

import { LIBRARY_ITEM_ID_PATTERN } from '../../../types/bot/proma-library'

/** 单图源文件上限（官方 MAX_IMAGE_SOURCE = 32 MiB）。 */
export const MAX_IMAGE_SOURCE = 32 * 1024 * 1024

/** 413 之后的用户可读兜底（官方 slice 内文，逐字保留）。 */
export const REQUEST_TOO_LARGE_USER = '请求过大（413），本次未能完成。请减少图片或缩短内容后继续。'

/** sharp 处理失败的占位文本（官方 unavailable 内文，逐字保留）。 */
const UNAVAILABLE_TEXT = '（图片无法处理，未发送给模型，不要声称看到图片了。）'

/** 历史图片被省略时的占位（官方 omitted()，带 lib_ 条目 ID 尾注）。 */
export function omitted(image: Record<string, unknown>): { type: 'text'; text: string } {
  const itemId = typeof image.promaItemId === 'string' && LIBRARY_ITEM_ID_PATTERN.test(image.promaItemId) ? ` ${image.promaItemId}` : ''
  return { type: 'text', text: `（历史图片${itemId}未随本次请求发送，不能据此识图；需要时请用户重新提供。）` }
}

/** 模型侧图片 part（宽类型；带 proma* 注记字段）。 */
export type ModelImagePart = Record<string, any>

/**
 * 把原始字节压成模型可吃的 JPEG part。
 * 失败/超限/动图返回 undefined（官方返回 void 0 的分支逐条保留）。
 */
export async function modelImage(bytes: Buffer, promaItemId?: string): Promise<ModelImagePart | undefined> {
  if (!bytes.length || bytes.length > MAX_IMAGE_SOURCE) return
  try {
    const sharp = (await import('sharp')).default
    const image = sharp(bytes, { limitInputPixels: 48e6, failOn: 'warning' })
    const { format, pages, autoOrient: { width, height } } = await image.metadata()
    if (!['png', 'jpeg', 'webp', 'gif'].includes(String(format)) || (pages ?? 1) > 1) return
    const { data, info } = await image
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' })
      .jpeg({ quality: 80 })
      .toBuffer({ resolveWithObject: true })
    const scale = Math.max(width, height) / Math.max(info.width, info.height)
    const note = scale > 1
      ? `[Image: original ${width}x${height}, displayed at ${info.width}x${info.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`
      : undefined
    return {
      type: 'image',
      mimeType: 'image/jpeg',
      data: data.toString('base64'),
      promaJpeg: true,
      promaItemId,
      note,
      dimensions: { width, height, sentWidth: info.width, sentHeight: info.height },
    }
  } catch {
    return undefined
  }
}

/** D3 imageInputs 注入点：单张草稿字节 → 模型图片入参（失败返回 undefined）。 */
export async function imageInputFromBuffer(buffer: Buffer, promaItemId?: string): Promise<ModelImagePart | undefined> {
  return modelImage(buffer, promaItemId)
}

/** 413/超限判定（官方 sizeFailure，正则逐字移植）。 */
const PAYLOAD_LIMIT = /payload|content too large|request too large|entity too large|too large/i

/** 官方 tooLarge：错误文案里出现 413 或超限字样即判真。 */
export function isRequestTooLarge(errorMessage: string): boolean {
  if (!errorMessage) return false
  return (
    PAYLOAD_LIMIT.test(errorMessage) ||
    /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|error code|upstream[ _-]status)\s*[:=]?\s*413\b/i.test(errorMessage) ||
    /(?:^|\bupstream\s*:?\s*)413\s*(?=[:：]|$)/i.test(errorMessage.trim()) ||
    /\bAPI error \(413\):/i.test(errorMessage)
  )
}

/** toolResult 图补坐标映射说明（官方 toolDimensions 全量移植）。 */
function toolDimensions(copy: ModelImagePart, content: ModelImagePart[], tool: string | undefined): void {
  if (!copy.note || !copy.dimensions) return
  const { sentWidth, sentHeight } = copy.dimensions
  let { width, height } = copy.dimensions
  const last = content.at(-1)
  if (tool === 'read' && last?.type === 'text') {
    const old = /^(Read image file \[image\/\w+\])\n\[Image: original (\d+)x(\d+), displayed at (\d+)x(\d+)\. Multiply coordinates by \d+\.\d{2} to map to original image\.\]$/.exec(last.text)
    if (old && Number(old[4]) === width && Number(old[5]) === height) {
      width = Number(old[2])
      height = Number(old[3])
      content[content.length - 1] = { type: 'text', text: old[1] }
    }
  }
  content.push({ type: 'text', text: `[Image: original ${width}x${height}, displayed at ${sentWidth}x${sentHeight}. Map pixels to original: x \xD7 ${width}/${sentWidth}, y \xD7 ${height}/${sentHeight}.]` })
}

/** 该 image part 是否已经过本地压缩（promaJpeg 标记）。 */
export function preparedImage(image: ModelImagePart): boolean {
  return image.mimeType === 'image/jpeg' && image.promaJpeg === true
}

/**
 * 给 pi 会话装上图片投影 + 413 降载重试（官方 installModelImages 全量移植）。
 *
 * 边界放宽：session/agent/sessionManager 用 any（与 pi-session.ts 的 PiSdk 边界
 * 一致）。`tooLarge(errorMessage)` 由各渠道模型包装：能识别 413/oversized
 * 文案时返回 true，触发"先省略历史图片重试一次"的逻辑。
 * 返回 beginTurn（每回合开始时重建历史图集合）；无 tooLarge 判定返回 undefined。
 */
export function installModelImages(
  session: any,
  tooLarge?: (errorMessage: string) => boolean,
): (() => void) | undefined {
  const stream = session.agent.streamFunction as (model: any, context: any, options: any) => any
  const previous = session.agent.transformContext as ((messages: any[], signal?: AbortSignal) => Promise<any[]>) | undefined
  let sources: ModelImagePart[] = []

  session.agent.transformContext = async (messages: any[], signal?: AbortSignal) => {
    sources = []
    const tagged = messages.map((message) => {
      if ((message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content) || !message.content.some((p: any) => p.type === 'image')) return message
      return { ...message, content: message.content.map((part: any) => part.type === 'image' ? { ...part, promaIndex: sources.push(part) - 1 } : part) }
    })
    return await previous?.(tagged, signal) ?? tagged
  }

  const cache = new WeakMap<ModelImagePart, ModelImagePart>()
  const excluded = new WeakSet<ModelImagePart>()
  const compaction = session.autoCompactionEnabled as boolean
  const retry = session.autoRetryEnabled as boolean
  let history = new WeakSet<ModelImagePart>()

  function beginTurn(): void {
    if (session.autoRetryEnabled !== retry) session.setAutoRetryEnabled(retry)
    if (session.autoCompactionEnabled !== compaction) session.setAutoCompactionEnabled(compaction)
    history = new WeakSet()
    for (const message of session.messages as any[]) {
      if ((message.role === 'user' || message.role === 'toolResult') && Array.isArray(message.content)) {
        for (const part of message.content) if (part.type === 'image') history.add(part)
      }
    }
  }

  function exclude(images: Set<ModelImagePart>): void {
    if (!images.size) return
    for (const image of images) excluded.add(image)
    const manager = session.sessionManager
    for (const { sourceEntry, messages } of manager.buildSessionProjection().entries as any[]) {
      if (sourceEntry.type !== 'message') continue
      const message = messages[0]
      if (!message || (message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content)) continue
      if (!message.content.some((part: any) => part.type === 'image' && images.has(part))) continue
      manager.appendContextEdit(sourceEntry.id, {
        content: message.content.map((part: any) => part.type === 'image' && images.has(part) ? omitted(part) : part),
      })
    }
  }

  session.agent.streamFunction = async (model: any, context: any, options?: any) => {
    const old = new Set<ModelImagePart>()
    const current = new Set<ModelImagePart>()

    async function project(): Promise<any> {
      if (!model.input.includes('image')) return context
      const messages: any[] = []
      for (const message of context.messages as any[]) {
        if ((message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content) || !message.content.some((p: any) => p.type === 'image')) {
          messages.push(message)
          continue
        }
        const content: ModelImagePart[] = []
        for (const part of message.content as ModelImagePart[]) {
          if (part.type !== 'image') {
            content.push(part)
            continue
          }
          const source = typeof part.promaIndex === 'number' ? sources[part.promaIndex] ?? part : part
          if (excluded.has(source)) {
            content.push(omitted(source))
            continue
          }
          options?.signal?.throwIfAborted()
          let copy = cache.get(source)
          if (!copy) {
            if (message.role === 'user' && preparedImage(part)) copy = part
            else if (part.data.length <= Math.ceil(MAX_IMAGE_SOURCE / 3) * 4) copy = await modelImage(Buffer.from(part.data, 'base64'))
            copy ??= { type: 'text', text: UNAVAILABLE_TEXT }
            cache.set(source, copy)
          }
          if (copy.type === 'image') {
            if (message.role === 'toolResult') toolDimensions(copy, content, message.toolName)
            const group = history.has(source) ? old : current
            group.add(source)
            content.push({ type: 'image', data: copy.data, mimeType: copy.mimeType })
          } else content.push(copy)
        }
        messages.push({ ...message, content })
      }
      return { ...context, messages }
    }

    const request = async () => {
      const input = await project()
      options?.signal?.throwIfAborted()
      return stream(model, input, options)
    }

    const response = await request()
    if (!tooLarge) return response
    const iterate = response[Symbol.asyncIterator].bind(response)
    let final = response.result.bind(response)
    response.result = () => final()
    response[Symbol.asyncIterator] = async function* () {
      let events: any = { [Symbol.asyncIterator]: iterate }
      for (let attempt = 0; attempt <= 1; attempt++) {
        let start: any
        let emitted = false
        for await (const event of events) {
          if (event.type === 'start') {
            start = event
            continue
          }
          if (event.type === 'error' && event.reason === 'error') {
            const sizeError = tooLarge(event.error.errorMessage ?? '')
            if (sizeError || attempt) {
              options?.signal?.throwIfAborted()
              exclude(old)
              if (sizeError && !attempt && !emitted && old.size && !event.error.content.length) {
                old.clear()
                const reduced = await request()
                final = reduced.result.bind(reduced)
                events = reduced
                break
              }
              session.setAutoRetryEnabled(false)
              session.setAutoCompactionEnabled(false)
              exclude(current)
              if (sizeError) {
                event.error.errorMessage = REQUEST_TOO_LARGE_USER
                delete event.error.diagnostics
              }
            }
          }
          if (start) {
            yield start
            start = undefined
          }
          emitted = true
          yield event
          if (event.type === 'done' || event.type === 'error') return
        }
      }
    }
    return response
  }
  return tooLarge ? beginTurn : undefined
}
