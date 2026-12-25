/**
 * 送模图片超限自动压缩（v0.25.0 对齐）
 *
 * 官方行为：送给模型的图片超出上限时自动压缩并续接一次，不再中断任务。
 * 开源版在 Pi runtime 的 transformContext 钩子里、每次 provider 请求前检查
 * 消息里的图片块：原始字节超过阈值或最长边超过上限时，用 sharp 重新编码
 * 并等比缩小到安全范围，让任务继续而不是被 provider 以「图片过大」拒绝。
 */

import { createHash } from 'node:crypto'
import sharp from 'sharp'

/** 单张图片原始字节上限：3.5MB（base64 后约 4.67MB，低于 Anthropic 单图 5MB 的常见限制）。 */
export const MODEL_IMAGE_MAX_BYTES = 3_500_000
/** 最长边上限（像素）：超过则等比缩小。 */
export const MODEL_IMAGE_MAX_DIMENSION = 4096

/** 允许被压缩的图片块最小结构（Pi 消息中的 image 内容块）。 */
export interface CompressibleImage {
  data: string
  mimeType: string
}

export interface ImageCompressionOptions {
  /** 原始字节上限，默认 MODEL_IMAGE_MAX_BYTES */
  maxBytes?: number
  /** 最长边像素上限，默认 MODEL_IMAGE_MAX_DIMENSION */
  maxDimension?: number
}

const JPEG_QUALITIES = [85, 75, 65, 55] as const
const RESIZE_SCALES = [1, 0.75, 0.5, 0.35, 0.2] as const

/** 压缩结果缓存：同一张图片在后续请求里不再重复解码压缩。 */
const compressionCache = new Map<string, CompressibleImage>()
const MAX_CACHE_ENTRIES = 200

function imageCacheKey(image: CompressibleImage): string {
  return createHash('sha256').update(image.mimeType).update('\0').update(image.data).digest('hex')
}

function rememberCompressed(key: string, image: CompressibleImage): void {
  if (compressionCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = compressionCache.keys().next().value
    if (oldest !== undefined) compressionCache.delete(oldest)
  }
  compressionCache.set(key, image)
}

/** 供测试隔离使用：清空压缩缓存。 */
export function resetImageCompressionCacheForTest(): void {
  compressionCache.clear()
}

async function encodeWithinLimit(buffer: Buffer, maxBytes: number, maxDimension: number): Promise<Buffer | undefined> {
  const meta = await sharp(buffer, { animated: false, limitInputPixels: 50_000_000 }).metadata()
  const width = meta.width ?? 0
  const height = meta.height ?? 0
  if (width <= 0 || height <= 0) return undefined
  const longest = Math.max(width, height)
  const baseTarget = Math.min(longest, maxDimension)

  for (const scale of RESIZE_SCALES) {
    const target = Math.max(64, Math.round(baseTarget * scale))
    for (const quality of JPEG_QUALITIES) {
      const out = await sharp(buffer, { animated: false, limitInputPixels: 50_000_000 })
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize({ width: target, height: target, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer()
      if (out.length <= maxBytes) return out
    }
  }
  return undefined
}

/**
 * 检查并按需压缩一张图片；未超限时原样返回（compressed=false）。
 * 非法 base64、无法解码的图片原样返回，交由既有图片校验处理。
 */
export async function compressImageForModel(
  image: CompressibleImage,
  options: ImageCompressionOptions = {},
): Promise<{ image: CompressibleImage; compressed: boolean }> {
  const maxBytes = options.maxBytes ?? MODEL_IMAGE_MAX_BYTES
  const maxDimension = options.maxDimension ?? MODEL_IMAGE_MAX_DIMENSION

  let buffer: Buffer
  try {
    buffer = Buffer.from(image.data, 'base64')
  } catch {
    return { image, compressed: false }
  }
  if (buffer.length === 0) return { image, compressed: false }

  const cacheKey = imageCacheKey(image)
  const cached = compressionCache.get(cacheKey)
  if (cached) return { image: cached, compressed: true }

  let needsCompression = buffer.length > maxBytes
  if (!needsCompression) {
    try {
      const meta = await sharp(buffer, { animated: false, limitInputPixels: 50_000_000 }).metadata()
      needsCompression = (meta.width ?? 0) > maxDimension || (meta.height ?? 0) > maxDimension
    } catch {
      return { image, compressed: false }
    }
  }
  if (!needsCompression) return { image, compressed: false }

  try {
    const encoded = await encodeWithinLimit(buffer, maxBytes, maxDimension)
    if (!encoded || encoded.length === 0) return { image, compressed: false }
    // 压缩后反而更大（极小图片或已高度优化）就不替换，避免无意义重编码。
    if (encoded.length >= buffer.length && buffer.length <= maxBytes) return { image, compressed: false }
    const compressed: CompressibleImage = { data: encoded.toString('base64'), mimeType: 'image/jpeg' }
    rememberCompressed(cacheKey, compressed)
    return { image: compressed, compressed: true }
  } catch {
    return { image, compressed: false }
  }
}

interface PiImageBlock {
  type?: unknown
  data?: unknown
  mimeType?: unknown
}

interface PiMessageLike {
  role?: unknown
  content?: unknown
}

/**
 * 在 provider 请求前压缩消息里超限的图片块（user 与 toolResult 消息）。
 * 返回新消息数组；没有图片被压缩时尽量保持原引用，减少无谓拷贝。
 */
export async function compressPiMessageImages<T extends PiMessageLike>(messages: T[]): Promise<T[]> {
  const results = await Promise.all(messages.map(async (message) => {
    if ((message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content)) return message
    const blocks = message.content as PiImageBlock[]
    let changed = false
    const nextBlocks = await Promise.all(blocks.map(async (block) => {
      if (!block || block.type !== 'image' || typeof block.data !== 'string' || typeof block.mimeType !== 'string') return block
      const result = await compressImageForModel({ data: block.data, mimeType: block.mimeType })
      if (!result.compressed) return block
      changed = true
      return { ...block, data: result.image.data, mimeType: result.image.mimeType }
    }))
    return changed ? { ...message, content: nextBlocks } : message
  }))
  return results
}
