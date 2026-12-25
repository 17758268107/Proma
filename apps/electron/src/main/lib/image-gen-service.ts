/**
 * BYOK 生图服务（开源版本地等价能力）
 *
 * 走 OpenAI 兼容的 `POST {baseUrl}/images/generations` 协议，用户自带 API Key。
 * 商业版的官方额度不在本文件范围内：这里只负责「有配置就调、没配置就给提示」。
 *
 * 关键约定：
 * - 单张结果按接口给的原始字节落盘（png/webp/gif 各自保留扩展名，不强转 png）
 * - frames > 1 时用仓库已有的 sharp 合成循环 GIF；合成失败回落为逐帧文件列表
 * - 任何失败都转成可读 message，不抛异常打断 Agent；API Key 绝不进日志
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import {
  IMAGE_GEN_FRAMES_RANGE,
  IMAGE_GEN_SIZE_OPTIONS,
  normalizeImageGenFrames,
  type ImageGenSettings,
} from '../../types'
import { getSettings } from './settings-service'
import { getScratchPadPath } from './config-paths'
import { getEffectiveProxyUrl } from './proxy-settings-service'
import { getFetchFn } from './proxy-fetch'

/** 单次生成请求（不含渠道配置，配置由 resolveImageGenConfig 统一解析） */
export interface ImageGenRequest {
  prompt: string
  size?: string
  frames?: number
  framePrompts?: string[]
  /** 产物落盘目录；Agent 工具传会话工作目录，测试按钮传临时目录 */
  outputDir: string
  signal?: AbortSignal
  /** 覆盖设置里的渠道配置（测试按钮用未保存的草稿） */
  config?: ImageGenSettings
}

export interface GeneratedImageFile {
  path: string
  /** 落盘扩展名（不含点），来自响应 Content-Type */
  ext: string
  bytes: number
}

export interface ImageGenOutcome {
  ok: boolean
  /** 面向 Agent / 用户的可读说明，永远有值 */
  message: string
  /** 主产物：frames === 1 时是单张图，> 1 时是循环 GIF */
  primaryPath?: string
  /** 逐帧文件（frames === 1 时即单张图本身） */
  frames: GeneratedImageFile[]
  /** 循环 GIF 路径；未合成或合成失败时缺省 */
  gifPath?: string
}

const IMAGE_GEN_TIMEOUT_MS = 180_000
/** 生图接口返回的可能是几 MB 的 base64，这里不额外限体积，只防止明显异常的大响应 */
const IMAGE_GEN_MAX_BYTES = 40_000_000

/** 常见尺寸下拉值来自 types，渲染层共用同一份 */

/** Content-Type → 落盘扩展名；未知类型统一按 png 处理（OpenAI 默认输出） */
const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * 归一化 baseUrl：去尾部斜杠；用户填了完整 `/v1`（甚至 `/v1/images/generations`）时不重复拼接。
 * 导出以便单测覆盖。
 */
export function normalizeImagesBaseUrl(baseUrl: string): string {
  let base = baseUrl.trim().replace(/\/+$/, '')
  // 允许直接粘完整端点，去掉尾巴后回到 baseUrl
  base = base.replace(/\/images\/generations$/i, '')
  return base.replace(/\/+$/, '')
}

/**
 * 拼接 images 端点：baseUrl 已经带 `/v1` 时不再补 `/v1`。
 * 导出以便单测覆盖。
 */
export function buildImagesEndpoint(baseUrl: string): string {
  const base = normalizeImagesBaseUrl(baseUrl)
  if (!base) return ''
  return /\/v\d+$/i.test(base) ? `${base}/images/generations` : `${base}/v1/images/generations`
}

/** 校验并解析渠道配置；返回 undefined 表示「未配置」，调用方给出可读提示。 */
export function resolveImageGenConfig(override?: ImageGenSettings): { baseUrl: string; model: string; size: string; apiKey: string } | undefined {
  const source = override ?? getSettings().imageGen
  const baseUrl = (source?.baseUrl ?? '').trim()
  const model = (source?.model ?? '').trim()
  const apiKey = (source?.apiKey ?? '').trim()
  if (!baseUrl || !model || !apiKey) return undefined
  const endpoint = buildImagesEndpoint(baseUrl)
  if (!/^https?:\/\//i.test(endpoint)) return undefined
  const size = (source?.size ?? '').trim() || '1024x1024'
  return { baseUrl: endpoint, model, size, apiKey }
}

/** 设置里是否已具备可用的生图渠道（不含 enabled 判断） */
export function hasImageGenConfig(): boolean {
  return resolveImageGenConfig() !== undefined
}

function safeFileStem(prompt: string): string {
  const cleaned = prompt.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return cleaned || 'image'
}

/** Content-Type → 扩展名；缺省 png。导出以便单测。 */
export function imageExtFromContentType(contentType: string | null | undefined): string {
  if (!contentType) return 'png'
  const key = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  return EXT_BY_CONTENT_TYPE[key] ?? 'png'
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * 解析 OpenAI 兼容响应：同时支持 `data[0].b64_json` 与 `data[0].url`。
 * 返回 base64 字符串或需要二次下载的 url；结构不对时抛可读错误。
 * 导出以便单测。
 */
export function parseImageResponseItem(payload: unknown): { b64?: string; url?: string } {
  if (!payload || typeof payload !== 'object') throw new Error('生图接口返回的不是 JSON 对象')
  const root = payload as Record<string, unknown>
  // 服务商有时把错误塞在 200 里，优先透出，避免只报「data 为空」
  const topLevelError = readNonEmptyString(root.error)
    ?? (root.error && typeof root.error === 'object'
      ? readNonEmptyString((root.error as Record<string, unknown>).message)
      : undefined)
  if (topLevelError && !Array.isArray(root.data)) throw new Error(`生图接口报错：${topLevelError}`)

  const data = root.data
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(topLevelError ? `生图接口没有返回图片：${topLevelError}` : '生图接口没有返回图片（data 为空）')
  }
  const first = data[0]
  if (!first || typeof first !== 'object') throw new Error('生图接口返回的 data[0] 结构异常')
  const item = first as Record<string, unknown>
  const b64 = readNonEmptyString(item.b64_json)
  const url = readNonEmptyString(item.url)
  if (!b64 && !url) throw new Error('生图接口的 data[0] 里既没有 b64_json 也没有 url')
  return { b64, url }
}

function readResponseError(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const err = parsed.error
    if (typeof err === 'string') return err
    if (err && typeof err === 'object') {
      const message = readNonEmptyString((err as Record<string, unknown>).message)
      if (message) return message
    }
    return readNonEmptyString(parsed.message)
  } catch {
    return undefined
  }
}

/** 组合外部 signal 与内部超时；沿用 web-search-service 的写法。 */
function combineWithTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('生图请求超时')), ms)
  const onAbort = (): void => controller.abort(signal?.reason ?? new Error('已取消'))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

interface FetchedImage {
  bytes: Buffer
  ext: string
}

/** 调一次 images/generations，拿回原始字节。 */
async function requestOneImage(
  config: { baseUrl: string; model: string; size: string; apiKey: string },
  prompt: string,
  size: string,
  signal: AbortSignal | undefined,
): Promise<FetchedImage> {
  const { signal: timedSignal, cleanup } = combineWithTimeout(signal, IMAGE_GEN_TIMEOUT_MS)
  try {
    const fetchFn = getFetchFn(await getEffectiveProxyUrl())
    const response = await fetchFn(config.baseUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: config.model, prompt, n: 1, size }),
      signal: timedSignal,
    })
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.ok) {
      const detail = readResponseError(await response.text())
      const hint = response.status === 401 || response.status === 403
        ? 'API Key 无效或没有生图权限'
        : response.status === 429
          ? '触发限流或额度用尽'
          : response.status >= 500
            ? '服务商暂时不可用'
            : '请求被拒绝'
      throw new Error(`生图接口返回 HTTP ${response.status}${detail ? `（${detail}）` : `（${hint}）`}`)
    }
    const item = parseImageResponseItem(await response.json())
    if (item.b64) {
      const bytes = Buffer.from(item.b64, 'base64')
      if (bytes.length === 0) throw new Error('生图接口返回的 b64_json 解码后为空')
      if (bytes.length > IMAGE_GEN_MAX_BYTES) throw new Error('生图接口返回的图片过大')
      // b64_json 不带 Content-Type，按字节魔数判断真实格式
      return { bytes, ext: imageExtFromMagicBytes(bytes) }
    }
    const imageUrl = item.url!
    if (!/^https?:\/\//i.test(imageUrl)) throw new Error('生图接口返回的图片地址不是 http(s) 链接')
    const imageResponse = await fetchFn(imageUrl, { signal: timedSignal })
    if (!imageResponse.ok) throw new Error(`下载生成图片失败：HTTP ${imageResponse.status}`)
    const buffer = Buffer.from(await imageResponse.arrayBuffer())
    if (buffer.length === 0) throw new Error('下载生成图片失败：内容为空')
    if (buffer.length > IMAGE_GEN_MAX_BYTES) throw new Error('生成图片过大')
    const fromUrl = imageExtFromContentType(imageResponse.headers.get('content-type'))
    return { bytes: buffer, ext: fromUrl === 'png' ? imageExtFromMagicBytes(buffer) : fromUrl }
  } finally {
    cleanup()
  }
}

/** 按文件魔数判断图片格式，避免服务商给错 Content-Type。导出以便单测。 */
export function imageExtFromMagicBytes(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('latin1') === 'GIF') return 'gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return 'png'
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

/**
 * 用 sharp 把多帧合成循环 GIF（loop: 0）。
 * 失败返回原因字符串由调用方回落，不抛异常。
 */
export async function composeLoopGif(
  frameFiles: GeneratedImageFile[],
  outputPath: string,
  delayMs = 400,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (frameFiles.length < 2) return { ok: false, reason: '少于两帧，没有合成 GIF 的必要' }
  try {
    // sharp 的多输入 join 语义：数组顺序即动画帧顺序，animated 让输出成为多页 GIF
    const buffers = frameFiles.map((frame) => readFileSync(frame.path))
    await sharp(buffers, { join: { animated: true } })
      .gif({ loop: 0, delay: Array.from({ length: frameFiles.length }, () => delayMs) })
      .toFile(outputPath)
    return { ok: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `sharp 合成循环 GIF 失败：${reason}` }
  }
}

/** 供设置界面「测试」使用：写死临时目录，跑完立即删除。 */
export function imageGenTestScratchDir(): string {
  return join(getScratchPadPath(), 'image-gen-test', randomUUID().slice(0, 8))
}

/** 清理测试临时目录；失败静默，避免测试按钮因为清理报错。 */
export function cleanupImageGenTestDir(dir: string): void {
  try {
    // 只清理我们自己创建的临时子目录
    if (dir.includes(join('image-gen-test'))) rmSync(dir, { recursive: true, force: true })
  } catch {
    // 忽略
  }
}

/**
 * 生成图片。frames === 1 返回单张原图；frames > 1 逐帧生成并尝试合成循环 GIF。
 * 永不抛异常：所有失败都写进 outcome.message。
 */
export async function generateImage(request: ImageGenRequest): Promise<ImageGenOutcome> {
  const prompt = request.prompt.trim()
  if (!prompt) return { ok: false, message: '生图提示词不能为空。', frames: [] }

  const config = resolveImageGenConfig(request.config)
  if (!config) {
    return {
      ok: false,
      message: '还没有配置生图渠道。请在「设置 → 生图」里填写 API 兼容服务的 baseUrl、模型与 API Key 后重试。',
      frames: [],
    }
  }

  const size = (request.size ?? '').trim() || config.size
  const requestedFrames = normalizeImageGenFrames(request.frames)
  const frames = request.frames === undefined || request.frames <= 1
    ? 1
    : Math.min(IMAGE_GEN_FRAMES_RANGE.max, Math.max(IMAGE_GEN_FRAMES_RANGE.min, requestedFrames))

  ensureDir(request.outputDir)
  const stem = `${safeFileStem(prompt)}-${Date.now().toString(36)}`

  const frameFiles: GeneratedImageFile[] = []
  for (let index = 0; index < frames; index += 1) {
    const framePrompt = (request.framePrompts?.[index] ?? '').trim() || prompt
    try {
      const image = await requestOneImage(config, framePrompt, size, request.signal)
      const path = join(request.outputDir, `${stem}-frame${String(index + 1).padStart(2, '0')}.${image.ext}`)
      writeFileSync(path, image.bytes)
      frameFiles.push({ path, ext: image.ext, bytes: image.bytes.length })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (frameFiles.length === 0) return { ok: false, message: reason, frames: [] }
      // 已经拿到部分帧：不丢弃，降级返回已有产物
      return {
        ok: false,
        message: `第 ${index + 1} 帧生成失败（${reason}），已保留前 ${frameFiles.length} 帧。`,
        primaryPath: frameFiles[0]?.path,
        frames: frameFiles,
      }
    }
  }

  if (frameFiles.length === 1) {
    const only = frameFiles[0]!
    return {
      ok: true,
      message: `图片已生成：${basename(only.path)}（${only.ext}，${only.bytes} 字节）`,
      primaryPath: only.path,
      frames: frameFiles,
    }
  }

  const gifPath = join(request.outputDir, `${stem}.gif`)
  const composed = await composeLoopGif(frameFiles, gifPath)
  if (!composed.ok) {
    return {
      ok: true,
      message: `${frameFiles.length} 帧已生成，但${composed.reason}；已回退为逐帧文件列表。`,
      primaryPath: frameFiles[0]!.path,
      frames: frameFiles,
    }
  }
  return {
    ok: true,
    message: `循环 GIF 已生成：${basename(gifPath)}（${frameFiles.length} 帧）`,
    primaryPath: gifPath,
    frames: frameFiles,
    gifPath,
  }
}

/** 供设置界面调用的一次极小尺寸试生成；成功/失败都返回可读信息，并清理临时文件。 */
export async function testImageGen(config: ImageGenSettings): Promise<{ ok: boolean; message: string }> {
  const dir = imageGenTestScratchDir()
  try {
    const outcome = await generateImage({
      prompt: 'a tiny red circle on white background',
      size: '256x256',
      outputDir: dir,
      config: { ...config, size: config.size?.trim() || '256x256' },
    })
    return { ok: outcome.ok, message: outcome.ok ? `试生成成功：${extname(outcome.primaryPath ?? '').replace('.', '') || '图片'} 已可落盘` : outcome.message }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    cleanupImageGenTestDir(dir)
  }
}
