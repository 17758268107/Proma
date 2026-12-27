/**
 * 企业微信通道的附件与文本处理
 *
 * - 入站：解析 aibot_msg_callback 的正文/引用/资源，按官方要求从 COS 下载并 AES-256-CBC 解密。
 * - 出站：分片上传素材（init / chunk / finish），并把 Markdown 正文按 20480 字节切分。
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { extname } from 'node:path'
import { inferImageMediaType } from '../bridge-attachment-utils'

const MB = 1024 * 1024
/** 入站资源总量上限（与官方一致） */
const INBOUND_LIMIT = 100 * MB
/** 单条企微 Markdown 消息的正文上限 */
export const MARKDOWN_LIMIT = 20480

/** 企业微信资源主机的严格白名单 */
const RESOURCE_HOST = /^ww-aibot-img-1258476243\.cos\.[a-z0-9-]+\.myqcloud\.com$/

export interface WeComResource {
  url?: string
  aeskey?: string
}

export interface WeComInboundContent {
  text: string
  resources: WeComResource[]
}

export interface WeComFile {
  bytes: Buffer
  name: string
  mimeType: string
}

/** 企业微信出站素材消息体（msgtype + 对应 media_id 容器） */
export type WeComMediaMessage =
  | { msgtype: 'image'; image: { media_id: string } }
  | { msgtype: 'video'; video: { media_id: string } }
  | { msgtype: 'file'; file: { media_id: string } }
/** 从 aibot_msg_callback.body 提取可读正文与待下载资源 */
export function extractWeComContent(body: any, single: boolean): WeComInboundContent | undefined {
  const resources: WeComResource[] = []

  const render = (part: any, direct: boolean): string => {
    const kind = part?.msgtype
    if (kind === 'text') return typeof part.text?.content === 'string' ? part.text.content : ''
    if (kind === 'mixed' && Array.isArray(part.mixed?.msg_item)) {
      return part.mixed.msg_item
        .map((item: any) => (item?.msgtype === 'image' || item?.msgtype === 'text' ? render(item, true) : ''))
        .filter(Boolean)
        .join('\n')
    }
    if (!direct) return ''
    if (kind === 'voice' && typeof part.voice?.content === 'string' && part.voice.content.trim()) {
      return `[语音转写] ${part.voice.content.trim()}`
    }
    if ((kind === 'image' || kind === 'video' || kind === 'file') && part[kind]) {
      const { url, aeskey } = part[kind]
      resources.push({ url, aeskey })
      return `[${{ image: '图片', file: '文件', video: '视频' }[kind as 'image' | 'file' | 'video']} ${resources.length}]`
    }
    return ''
  }

  const content = render(body, single).trim()
  if (!content) return undefined
  const quote = body.quote && render(body.quote, true).trim()
  const text = quote ? `${content}\n[引用内容] ${quote}` : content
  return { text, resources }
}

/** 把 Markdown 正文按字节上限切分为多段（逐字符累加，避免截断多字节字符） */
export function* markdownParts(text: string): Generator<string> {
  let start = 0
  let end = 0
  let bytes = 0
  for (const char of text) {
    const length = Buffer.byteLength(char)
    if (bytes + length > MARKDOWN_LIMIT) {
      yield text.slice(start, end)
      start = end
      bytes = 0
    }
    end += char.length
    bytes += length
  }
  yield text.slice(start)
}

/** 清洗文件名：去掉控制字符与 Windows 保留名，并限制字节长度 */
export function sanitizeFileName(input: string, maxBytes: number): string {
  let name = input
    .split(/[\\/]/)
    .at(-1)!
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_')
    .replace(/^[. ]+|[. ]+$/g, '') || '附件'
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(name)) name = `_${name}`
  if (Buffer.byteLength(name) <= maxBytes) return name

  const suffix = /\.html\.zip$/i.test(name) ? name.slice(-9) : extname(name)
  const ext = Buffer.byteLength(suffix) <= 32 ? suffix : ''
  let stem = ''
  let budget = maxBytes - Buffer.byteLength(ext)
  for (const char of name) {
    budget -= Buffer.byteLength(char)
    if (budget < 0) break
    stem += char
  }
  return `${stem.replace(/[. ]+$/g, '')}${ext}`
}

/** 按魔数识别文件类型；返回 [扩展名, MIME] */
function detectType(bytes: Buffer, ext: string): [string, string] | undefined {
  const head = bytes.subarray(0, 16).toString('latin1')
  if (inferImageMediaType(bytes).startsWith('image/')) {
    const suffix = extname(`x.${ext}`).slice(1)
    const mapped = inferImageMediaType(bytes)
    if (mapped === 'image/png') return ['png', mapped]
    if (mapped === 'image/jpeg') return ['jpg', mapped]
    if (mapped === 'image/gif') return ['gif', mapped]
    if (mapped === 'image/webp') return ['webp', mapped]
    return [suffix || 'bin', mapped]
  }
  if ((bytes.length > 6 && head.startsWith('#!AMR\n')) || (bytes.length > 9 && head.startsWith('#!AMR-WB\n'))) {
    return ['amr', 'audio/amr']
  }
  if (head.startsWith('ftyp', 4) && bytes.readUInt32BE(0) >= 16 && bytes.readUInt32BE(0) <= bytes.length) {
    const brand = head.slice(8, 12)
    if (brand === 'qt  ') return ['mov', 'video/quicktime']
    if (/^M4[AB] /.test(brand)) return ['m4a', 'audio/mp4']
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV|hvc1|hev1)$/.test(brand)) {
      if (bytes.includes('moov') && bytes.includes('hdlr')) {
        if (bytes.includes('vide')) return ['mp4', 'video/mp4']
        if (bytes.includes('soun')) return ['m4a', 'audio/mp4']
      }
    }
  }
  if (head.startsWith('RIFF') && head.startsWith('WAVE', 8)) return ['wav', 'audio/wav']
  if (head.startsWith('fLaC')) return ['flac', 'audio/flac']
  if (head.startsWith('OggS') && ext !== 'ogv' && /OpusHead|vorbis|Speex   /.test(bytes.subarray(0, 512).toString('latin1'))) {
    return ['ogg', 'audio/ogg']
  }
  const mp3Sync = bytes.length > 4 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe6) === 0xe2
  if ((head.startsWith('ID3') && (!ext || ext === 'mp3')) || mp3Sync) {
    return ['mp3', 'audio/mpeg']
  }
  if (head.startsWith('%PDF-')) return ['pdf', 'application/pdf']
  return undefined
}

function dispositionName(header: string | null): string {
  const value =
    /(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]+)/i.exec(header ?? '')?.[1] ??
    /(?:^|;)\s*filename\s*=\s*"([^"]*)"/i.exec(header ?? '')?.[1] ??
    /(?:^|;)\s*filename\s*=\s*([^;]+)/i.exec(header ?? '')?.[1]
  if (!value) return '附件'
  try {
    return decodeURIComponent(value.trim())
  } catch {
    return value.trim()
  }
}

async function downloadResource(
  resource: WeComResource,
  signal: AbortSignal,
  limit: number,
): Promise<WeComFile> {
  const { url, aeskey } = resource
  if (typeof url !== 'string' || typeof aeskey !== 'string') throw new Error('企微资源缺少 url 或 aeskey')
  if (/[\s\\]/.test(url)) throw new Error('企微资源 URL 非法')

  const src = new URL(url)
  if (src.protocol !== 'https:' || src.port || src.username || src.password || src.hash || !RESOURCE_HOST.test(src.hostname)) {
    throw new Error('企微资源域名不在白名单内')
  }

  const key =
    Buffer.byteLength(aeskey) === 32
      ? Buffer.from(aeskey)
      : /^[a-zA-Z0-9+/]{43}=?$/.test(aeskey)
        ? Buffer.from(aeskey, 'base64')
        : undefined
  if (key?.length !== 32 || limit <= 0) throw new Error('企微资源密钥无效')

  const response = await fetch(src.href, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
  signal.throwIfAborted()

  const lengthHeader = response.headers.get('content-length')
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    (response.url && response.url !== src.href) ||
    (lengthHeader !== null && (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) > limit + 32))
  ) {
    throw new Error('企微资源下载失败')
  }

  const cipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  const reader = response.body.getReader()
  let plain = Buffer.alloc(lengthHeader === null ? Math.min(limit + 32, 64 * 1024) : Number(lengthHeader))
  let size = 0
  let written = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit + 32) throw new Error('企微资源超出大小限制')
      if (size > plain.length) {
        if (lengthHeader !== null) throw new Error('企微资源长度与声明不一致')
        const next = Buffer.alloc(Math.min(limit + 32, Math.max(size, plain.length * 2)))
        plain.copy(next, 0, 0, written)
        plain = next
      }
      written += cipher.update(chunk.value).copy(plain, written)
    }
  } finally {
    reader.releaseLock()
  }

  if (!size || size % 32 || (lengthHeader !== null && size !== Number(lengthHeader))) {
    throw new Error('企微资源解密失败')
  }
  if (written + cipher.final().copy(plain, written) !== size) throw new Error('企微资源解密失败')

  const pad = plain[size - 1]
  if (!pad || pad > 32 || size <= pad || size - pad > limit || !plain.subarray(size - pad, size).equals(Buffer.alloc(pad, pad))) {
    throw new Error('企微资源填充校验失败')
  }

  const bytes = plain.subarray(0, size - pad)
  const original = sanitizeFileName(dispositionName(response.headers.get('content-disposition')), 232)
  const ext = extname(original).slice(1).toLowerCase()
  const detected = detectType(bytes, ext)
  const name = detected && detected[0] !== ext
    ? `${original.slice(0, original.length - extname(original).length)}.${detected[0]}`
    : original
  return { bytes, name: sanitizeFileName(name, 232), mimeType: detected?.[1] ?? 'application/octet-stream' }
}

/** 下载并解密一条消息里的全部资源 */
export async function receiveWeComMedia(
  resources: WeComResource[],
  parent?: AbortSignal,
): Promise<WeComFile[]> {
  const controller = new AbortController()
  const signals: AbortSignal[] = [controller.signal, AbortSignal.timeout(120_000), ...(parent ? [parent] : [])]
  const signal = AbortSignal.any(signals)
  try {
    const files: WeComFile[] = []
    let remaining = INBOUND_LIMIT
    for (const resource of resources) {
      signal.throwIfAborted()
      const file = await downloadResource(resource, signal, Math.min(INBOUND_LIMIT, remaining))
      remaining -= file.bytes.length
      files.push(file)
    }
    return files
  } finally {
    controller.abort()
  }
}

/** 出站素材上限：企业微信智能机器人允许 5 字节至 20 MB */
export const OUTBOUND_LIMIT = 20 * MB
/** 上传分片大小 */
const UPLOAD_CHUNK = 512 * 1024

type RequestCommand = (cmd: string, body: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>

/** 出站素材：校验大小 → 分片上传 → 返回企微消息体 */
export async function uploadWeComMedia(
  file: { bytes: Buffer; name: string },
  request: RequestCommand,
): Promise<WeComMediaMessage> {
  const bytes = file.bytes
  if (bytes.length < 5 || bytes.length > OUTBOUND_LIMIT) {
    throw new Error('附件大小不符合要求（5 字节至 20 MB）')
  }
  const original = sanitizeFileName(file.name, 256)
  const ext = extname(original).slice(1).toLowerCase()
  const detected = detectType(bytes, ext)
  const kind = detected?.[0] === 'mp4' || detected?.[0] === 'mov'
    ? 'video'
    : detected?.[1]?.startsWith('image/')
      ? 'image'
      : 'file'
  const sizeLimit = kind === 'image' ? 10 : kind === 'video' ? 10 : 20
  const type = bytes.length <= sizeLimit * MB ? kind : 'file'
  const total = Math.ceil(bytes.length / UPLOAD_CHUNK)

  const init = await request('aibot_upload_media_init', {
    type,
    filename: original,
    total_size: bytes.length,
    total_chunks: total,
    md5: createHash('md5').update(bytes).digest('hex'),
  })
  const uploadId = init?.upload_id
  if (typeof uploadId !== 'string' || !uploadId.trim()) throw new Error('企微素材上传初始化失败')

  for (let index = 0; index < total; index++) {
    await request('aibot_upload_media_chunk', {
      upload_id: uploadId,
      chunk_index: index,
      base64_data: bytes.subarray(index * UPLOAD_CHUNK, (index + 1) * UPLOAD_CHUNK).toString('base64'),
    })
  }

  const finish = await request('aibot_upload_media_finish', { upload_id: uploadId })
  if (finish?.type !== type || typeof finish.media_id !== 'string' || !finish.media_id.trim()) {
    throw new Error('企微素材上传未完成')
  }
  return { msgtype: type, [type]: { media_id: finish.media_id } } as WeComMediaMessage
}

