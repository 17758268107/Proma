/**
 * Bot 文档统一预览（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-doc-preview.ts` 不在 stageD，官方 0.25.52 main.cjs
 * 无同名模块头（desktop-ipc slice L545-564 实证其消费形态：
 * office→convertOfficeToHtml{html,htmlUrl}、mime→getPreviewMimeType、
 * 图片→proma-file://、内联文本→resolveAndReadFile）。本地按这些**已确认存在**
 * 的 file-preview-service 函数重建分派器；HTML 离线包预览不在这里做
 * （走 html-package 与 html-guest 专用链路）。
 */

import { readFile, stat as fsStat } from 'node:fs/promises'
import { extname } from 'node:path'
import { convertOfficeToHtml, resolveAndReadFile, resolveFilePath } from '../file-preview-service'
import { previewLimits, structuredFormat } from './bot-preview-format'
import { botPdfPreview, type BotPdfPreview } from './bot-doc-pdf'

/** 分派结果（kind 决定渲染端用哪种查看器）。 */
export type BotDocPreview =
  | { kind: 'text'; resolvedPath: string; content: string; truncated: boolean }
  | { kind: 'binary-too-large'; resolvedPath: string; size: number }
  | { kind: 'image'; resolvedPath: string; mimeType: string }
  | { kind: 'office'; resolvedPath: string; html: string; htmlUrl?: string }
  | { kind: 'pdf'; preview: BotPdfPreview }
  | { kind: 'unsupported'; reason: string }

const IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.avif', 'image/avif'],
])

/** 文件扩展名 → 预览 MIME（本地版只覆盖图片；其余交给 kind 分派）。 */
export function getPreviewMimeType(name: string): string | undefined {
  return IMAGE_MIMES.get(extname(name).toLowerCase())
}

/**
 * 统一预览分派：图片 → proma-file 可加载路径；office → 本地 HTML 转换；
 * pdf → bot-doc-pdf（本地 pdf.js 临时 HTML）；文本/结构化 → 直读
 * （受 previewLimits 上限）；其余 unsupported 带原因。
 */
export async function previewBotDocument(filePath: string, basePaths?: string[], mimeType?: string): Promise<BotDocPreview> {
  const ext = extname(filePath).toLowerCase()
  const resolved = resolveFilePath(filePath, basePaths)
  if (!resolved) return { kind: 'unsupported', reason: '文件不存在或路径越界。' }

  const imageMime = IMAGE_MIMES.get(ext)
  if (imageMime) return { kind: 'image', resolvedPath: resolved, mimeType: imageMime }

  if (ext === '.pdf') {
    const preview = await botPdfPreview(resolved, basePaths)
    return preview ? { kind: 'pdf', preview } : { kind: 'unsupported', reason: 'PDF 预览不可用，请下载原件查看。' }
  }

  if (/\.(?:docx|xlsx|pptx)$/i.test(ext)) {
    const converted = await convertOfficeToHtml(resolved, basePaths)
    if (!converted) return { kind: 'unsupported', reason: '不是支持的文件。' }
    return { kind: 'office', resolvedPath: resolved, html: converted.html, ...(converted.htmlUrl ? { htmlUrl: converted.htmlUrl } : {}) }
  }

  const structured = structuredFormat(mimeType, resolved)
  if (structured && structured !== 'package') {
    const read = resolveAndReadFile(resolved, basePaths)
    if (!read) return { kind: 'unsupported', reason: '文件不可用。' }
    if (read.isBinary) return { kind: 'unsupported', reason: '二进制文件，无法内联预览。' }
    const limit = previewLimits[structured]
    return { kind: 'text', resolvedPath: resolved, content: read.content.slice(0, limit), truncated: read.isTooLarge || read.content.length > limit }
  }

  return { kind: 'unsupported', reason: '本地预览未配置该类型，请下载原件查看。' }
}

// ── 媒体 MIME 与图片缩略图（对齐官方 `local-file-protocol.getMediaMimeType` +
//    `bot/image-thumbnail.ts`；官方这两个落点本地都没有等价模块，补齐在本预览模块里）──

const MEDIA_MIMES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
  ['.gif', 'image/gif'], ['.svg', 'image/svg+xml'], ['.avif', 'image/avif'],
  ['.mp4', 'video/mp4'], ['.m4v', 'video/x-m4v'], ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'], ['.mkv', 'video/x-matroska'], ['.avi', 'video/x-msvideo'], ['.ogv', 'video/ogg'],
])

/** 文件扩展名 → 媒体 MIME（图片 + 视频；未知返回 application/octet-stream，同官方 getMediaMimeType）。 */
export function getMediaMimeType(name: string): string {
  return MEDIA_MIMES.get(extname(name).toLowerCase()) ?? 'application/octet-stream'
}

/** 缩略图源体积/像素/产物上限（官方 image-thumbnail 常量）。 */
const MAX_SOURCE_BYTES = 32 * 1024 * 1024
const MAX_PIXELS = 48_000_000
const MAX_BASE64_BYTES = 256_000
const THUMBNAIL_EDGE = 640
const THUMBNAIL_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** 缩略图产物（官方 thumbnails.get 返回值）。 */
export interface BotImageThumbnail {
  bytes: Uint8Array
  mimeType: string
}

/** 不解码就拿到原始宽高（PNG/JPEG/WebP 头部探测，官方 dimensions 全量移植）。 */
function dimensions(bytes: Buffer, mime: string): [number, number] | undefined {
  if (mime === 'image/png' && bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  }
  if (mime === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 3 < bytes.length && bytes[offset++] === 0xff) {
      while (bytes[offset] === 0xff) offset++
      if (offset + 2 >= bytes.length) break
      const marker = bytes[offset++]!
      if (marker === 0xda || marker === 0xd9) break
      const size = bytes.readUInt16BE(offset)
      if (size < 2 || offset + size > bytes.length) break
      if (size >= 8 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
      }
      offset += size
    }
    return undefined
  }
  if (mime === 'image/webp' && bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    switch (bytes.toString('ascii', 12, 16)) {
      case 'VP8X':
        return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1]
      case 'VP8L': {
        if (bytes[20] !== 47) break
        const bits = bytes.readUInt32LE(21)
        return [(bits & 16383) + 1, ((bits >>> 14) & 16383) + 1]
      }
      case 'VP8 ': {
        if (bytes[23] !== 157 || bytes[24] !== 1 || bytes[25] !== 42) break
        return [bytes.readUInt16LE(26) & 16383, bytes.readUInt16LE(28) & 16383]
      }
    }
  }
  return undefined
}

/** 缩放（官方 resizeThumbnail：像素闸门 + pi-coding-agent 的 resizeImage）。 */
async function resizeThumbnail(bytes: Buffer, mimeType: string): Promise<{ data: string; mimeType: string } | null> {
  const size = dimensions(bytes, mimeType)
  if (!size || !size[0] || !size[1] || size[0] * size[1] > MAX_PIXELS) return null
  const { resizeImage } = await import('@earendil-works/pi-coding-agent')
  return resizeImage(bytes, mimeType, { maxWidth: THUMBNAIL_EDGE, maxHeight: THUMBNAIL_EDGE, maxBytes: MAX_BASE64_BYTES, jpegQuality: 78 })
}

/**
 * 缩略图缓存（官方 createBotImageThumbnails 全量移植：按 path+mime+inode+体积+时间键缓存、
 * 同一张图并发合流、串行队列防一次拉爆线程）。
 *
 * @param resize 注入的缩放实现（测试替身用）
 * @param maxEntries LRU 上限
 */
export function createBotImageThumbnails(
  resize: (bytes: Buffer, mimeType: string) => Promise<{ data: string; mimeType: string } | null> = resizeThumbnail,
  maxEntries = 96,
): { get: (path: string, mimeType: string) => Promise<BotImageThumbnail | null> } {
  const cache = new Map<string, BotImageThumbnail | null>()
  const pending = new Map<string, Promise<BotImageThumbnail | null>>()
  let tail: Promise<unknown> = Promise.resolve()
  return {
    async get(path, mimeType) {
      if (!THUMBNAIL_MIMES.has(mimeType)) return null
      const attrs = await fsStat(path).catch(() => null)
      if (!attrs?.isFile() || attrs.size <= 0 || attrs.size > MAX_SOURCE_BYTES) return null
      const key = JSON.stringify([path, mimeType, attrs.ino, attrs.size, attrs.mtimeMs, attrs.ctimeMs])
      const cached = cache.get(key)
      if (cached !== undefined) {
        cache.delete(key)
        cache.set(key, cached)
        return cached
      }
      const existing = pending.get(key)
      if (existing) return existing
      const job = tail.then(async () => {
        let result: BotImageThumbnail | null = null
        try {
          const bytes = await readFile(path)
          const output = await resize(bytes, mimeType)
          if (output?.data && output.data.length <= MAX_BASE64_BYTES && THUMBNAIL_MIMES.has(output.mimeType)) {
            result = { bytes: Uint8Array.from(Buffer.from(output.data, 'base64')), mimeType: output.mimeType }
          }
        } catch {
          // 解码失败按"没有缩略图"处理，界面回退到原图/下载
        }
        cache.set(key, result)
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value as string)
        return result
      }).finally(() => pending.delete(key))
      pending.set(key, job)
      tail = job
      return job
    },
  }
}
