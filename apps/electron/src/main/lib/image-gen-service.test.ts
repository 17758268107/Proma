/**
 * BYOK 生图纯函数测试
 *
 * 覆盖：baseUrl 归一化与端点拼接、OpenAI 兼容响应解析（b64_json / url / 脏数据）、
 * Content-Type 与魔数 → 扩展名、帧数归一化。
 * 不发真实网络请求，也不落盘。
 */

import { describe, expect, test } from 'bun:test'
import {
  buildImagesEndpoint,
  imageExtFromContentType,
  imageExtFromMagicBytes,
  normalizeImagesBaseUrl,
  parseImageResponseItem,
} from './image-gen-service'
import { IMAGE_GEN_FRAMES_RANGE, normalizeImageGenFrames } from '../../types'

describe('baseUrl 归一化与端点拼接', () => {
  test('Given 带尾斜杠与完整端点 When 归一化 Then 回到干净的 baseUrl', () => {
    expect(normalizeImagesBaseUrl('  https://api.openai.com/v1/  ')).toBe('https://api.openai.com/v1')
    expect(normalizeImagesBaseUrl('https://x.test/v1/images/generations')).toBe('https://x.test/v1')
    expect(normalizeImagesBaseUrl('')).toBe('')
  })

  test('Given 已带 /vN When 拼接 Then 不重复补 /v1', () => {
    expect(buildImagesEndpoint('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/images/generations')
    expect(buildImagesEndpoint('https://gw.test/v2/')).toBe('https://gw.test/v2/images/generations')
  })

  test('Given 根地址 When 拼接 Then 自动补 /v1', () => {
    expect(buildImagesEndpoint('https://gw.test')).toBe('https://gw.test/v1/images/generations')
    expect(buildImagesEndpoint('   ')).toBe('')
  })
})

describe('生图响应解析', () => {
  test('Given b64_json When 解析 Then 返回 base64', () => {
    expect(parseImageResponseItem({ data: [{ b64_json: ' AAAB ' }] })).toEqual({ b64: 'AAAB' })
  })

  test('Given url When 解析 Then 返回待下载的 url', () => {
    expect(parseImageResponseItem({ data: [{ url: 'https://cdn.test/a.png' }] }))
      .toEqual({ url: 'https://cdn.test/a.png' })
  })

  test('Given data 为空/结构脏 When 解析 Then 抛可读错误', () => {
    expect(() => parseImageResponseItem(null)).toThrow('不是 JSON 对象')
    expect(() => parseImageResponseItem({ data: [] })).toThrow('data 为空')
    expect(() => parseImageResponseItem({ data: [{}] })).toThrow('既没有 b64_json 也没有 url')
    expect(() => parseImageResponseItem({ error: { message: '额度不足' } })).toThrow('额度不足')
  })
})

describe('扩展名判定', () => {
  test('Given Content-Type When 判定 Then 忽略参数并回落到 png', () => {
    expect(imageExtFromContentType('image/webp; charset=binary')).toBe('webp')
    expect(imageExtFromContentType('image/jpeg')).toBe('jpg')
    expect(imageExtFromContentType('application/octet-stream')).toBe('png')
    expect(imageExtFromContentType(null)).toBe('png')
  })

  test('Given 文件魔数 When 判定 Then 识别 png/jpg/gif/webp', () => {
    expect(imageExtFromMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))).toBe('png')
    expect(imageExtFromMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpg')
    expect(imageExtFromMagicBytes(Buffer.from('GIF89a', 'latin1'))).toBe('gif')
    const webp = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1')])
    expect(imageExtFromMagicBytes(webp)).toBe('webp')
    expect(imageExtFromMagicBytes(Buffer.from('xx'))).toBe('png')
  })
})

describe('帧数归一化', () => {
  test('Given 越界与非法值 When 归一化 Then 缺省 1 帧、其余钳进 [2,16]', () => {
    expect(normalizeImageGenFrames(undefined)).toBe(1)
    expect(normalizeImageGenFrames('4')).toBe(1)
    expect(normalizeImageGenFrames(NaN)).toBe(1)
    // 单帧由调用方短路处理，归一化函数只负责动画帧区间
    expect(normalizeImageGenFrames(0)).toBe(IMAGE_GEN_FRAMES_RANGE.min)
    expect(normalizeImageGenFrames(1)).toBe(IMAGE_GEN_FRAMES_RANGE.min)
    expect(normalizeImageGenFrames(4)).toBe(4)
    expect(normalizeImageGenFrames(IMAGE_GEN_FRAMES_RANGE.max + 10)).toBe(IMAGE_GEN_FRAMES_RANGE.max)
    expect(IMAGE_GEN_FRAMES_RANGE.min).toBe(2)
    expect(IMAGE_GEN_FRAMES_RANGE.max).toBe(16)
  })
})
