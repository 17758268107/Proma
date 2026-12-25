import { describe, expect, test } from 'bun:test'
import sharp from 'sharp'
import {
  compressImageForModel,
  compressPiMessageImages,
  resetImageCompressionCacheForTest,
  type CompressibleImage,
} from './model-image-compression'

async function makePng(width: number, height: number, noisy = false): Promise<Buffer> {
  if (!noisy) {
    return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 } } }).png().toBuffer()
  }
  const raw = Buffer.alloc(width * height * 3)
  for (let index = 0; index < raw.length; index++) raw[index] = (index * 2654435761) % 256
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

function toImage(buffer: Buffer, mimeType = 'image/png'): CompressibleImage {
  return { data: buffer.toString('base64'), mimeType }
}

describe('送模图片超限自动压缩（v0.25.0 对齐）', () => {
  test('Given 未超限的小图片 When 检查 Then 原样返回且不重编码', async () => {
    resetImageCompressionCacheForTest()
    const image = toImage(await makePng(16, 16))
    const result = await compressImageForModel(image)
    expect(result.compressed).toBe(false)
    expect(result.image).toBe(image)
  })

  test('Given 最长边超过上限 When 压缩 Then 等比缩小并转为 JPEG', async () => {
    resetImageCompressionCacheForTest()
    const image = toImage(await makePng(320, 160))
    const result = await compressImageForModel(image, { maxDimension: 100 })
    expect(result.compressed).toBe(true)
    expect(result.image.mimeType).toBe('image/jpeg')
    const meta = await sharp(Buffer.from(result.image.data, 'base64')).metadata()
    expect(meta.format).toBe('jpeg')
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(100)
    // 宽高比保持 2:1
    expect(meta.width).toBe(100)
    expect(meta.height).toBe(50)
  })

  test('Given 字节数超过上限 When 压缩 Then 产物不超过上限', async () => {
    resetImageCompressionCacheForTest()
    const image = toImage(await makePng(240, 240, true))
    const originalBytes = Buffer.from(image.data, 'base64').length
    const maxBytes = Math.max(2_000, Math.floor(originalBytes / 3))
    const result = await compressImageForModel(image, { maxBytes })
    expect(result.compressed).toBe(true)
    const out = Buffer.from(result.image.data, 'base64')
    expect(out.length).toBeLessThanOrEqual(maxBytes)
    expect(result.image.mimeType).toBe('image/jpeg')
  })

  test('Given 非法图片数据 When 检查 Then 原样返回交给既有校验', async () => {
    resetImageCompressionCacheForTest()
    const image = { data: Buffer.from('not-an-image').toString('base64'), mimeType: 'image/png' }
    const result = await compressImageForModel(image, { maxBytes: 1 })
    expect(result.compressed).toBe(false)
    expect(result.image).toBe(image)
  })

  test('Given 同一张超限图片 When 再次压缩 Then 命中缓存且仍返回压缩结果', async () => {
    resetImageCompressionCacheForTest()
    const image = toImage(await makePng(300, 300))
    const first = await compressImageForModel(image, { maxDimension: 64 })
    const second = await compressImageForModel(image, { maxDimension: 64 })
    expect(first.compressed).toBe(true)
    expect(second.compressed).toBe(true)
    expect(second.image).toEqual(first.image)
  })
})

describe('Pi 消息图片块压缩', () => {
  test('Given user 消息含超限图片 When 转换 Then 图片被压缩且文本块保持原样', async () => {
    resetImageCompressionCacheForTest()
    const bigImage = toImage(await makePng(4300, 60))
    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image', ...bigImage },
      ],
    }]
    const result = await compressPiMessageImages(messages)
    expect(result[0]?.content?.[0]).toEqual({ type: 'text', text: '看看这张图' })
    const imageBlock = result[0]?.content?.[1] as { data: string; mimeType: string }
    expect(imageBlock.mimeType).toBe('image/jpeg')
    const meta = await sharp(Buffer.from(imageBlock.data, 'base64')).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(4096)
  })

  test('Given 未超限图片与 assistant 消息 When 转换 Then 保持原引用不变', async () => {
    resetImageCompressionCacheForTest()
    const smallImage = toImage(await makePng(10, 10))
    const messages = [
      { role: 'toolResult', content: [{ type: 'image', ...smallImage }] },
      { role: 'assistant', content: [{ type: 'image', ...toImage(await makePng(4300, 60)) }] },
    ]
    const result = await compressPiMessageImages(messages)
    expect(result[0]).toBe(messages[0])
    expect(result[1]).toBe(messages[1])
  })
})
