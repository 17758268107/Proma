/**
 * Token-gated local file protocol support for inline previews.
 *
 * The renderer never receives raw proma-file:// absolute paths. Main process
 * code registers an already-authorized file or directory and gets back an
 * opaque URL that the protocol handler can resolve.
 *
 * 与官方 `src/main/lib/local-file-protocol.ts` 对齐：
 * - 条目可携带一份 `media` 授权（mimeType + 申请窗口 + 复检闭包 + 可选 videoOrigin）；
 *   富媒体（图片/视频）走 `registerPromaImagePath` / `registerPromaVideoPath`，
 *   协议处理器每请求复检授权、闸门 videoOrigin CORS，并按 Range 流式回源。
 * - 普通条目（PDF / 离线包 / 目录）走 `registerPromaFilePath` / `registerPromaDirectoryPath`，
 *   同一套 Range 流式回源 + 符号链接闸门。
 */

import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { dirname, extname, resolve, sep } from 'node:path'

/** 富媒体授权（官方 media grant）：serve 前据此复检授权、闸门 CORS、覆盖响应 MIME。 */
export type MediaGrant = {
  mimeType: string
  windowId: number
  /** serve/回传前复检：窗口未销毁、Bot 未删、条目路径未被替换。 */
  isAuthorized: () => boolean
  /** 视频 CORS 闸门：只放行该 origin 的请求（官方 event.sender.mainFrame.origin）。 */
  videoOrigin?: string
}

type RegisteredEntry = {
  root: string
  isDirectory: boolean
  createdAt: number
  media?: MediaGrant
}

const registeredEntries = new Map<string, RegisteredEntry>()
const ENTRY_TTL_MS = 60 * 60 * 1000
const MAX_ENTRIES = 500

/** 音视频 MIME（官方 MEDIA_MIME_TYPES）：Range 流式回源、<video> 可播。 */
const MEDIA_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.flac': 'audio/flac',
}

/** 文档 / 图片 / 字体 MIME（官方 DOCUMENT_MIME_TYPES）。 */
const DOCUMENT_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

const DEFAULT_DOCUMENT_MIME = 'application/octet-stream'

/** 音视频 → 媒体 MIME（官方 getMediaMimeType：非媒体返回 undefined）。 */
export function getMediaMimeType(path: string): string | undefined {
  return MEDIA_MIME_TYPES[extname(path).toLowerCase()]
}

/** 预览 MIME（官方 getPreviewMimeType：媒体优先，其次文档/图片，兜底 octet-stream）。 */
export function getPreviewMimeType(path: string): string {
  return getMediaMimeType(path) ?? DOCUMENT_MIME_TYPES[extname(path).toLowerCase()] ?? DEFAULT_DOCUMENT_MIME
}

type ByteRange = { start: number; end: number } | 'unsatisfiable' | null

/** 解析单段 `bytes=start-end` Range（官方 parseSingleByteRange：含后缀区间）。 */
function parseSingleByteRange(header: string | null, size: number): ByteRange {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match) return null
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (!rawStart && !rawEnd) return null
  if (size <= 0) return 'unsatisfiable'
  if (!rawStart) {
    const suffixLength = Number(rawEnd)
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffixLength), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd ? Number(rawEnd) : size - 1
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'unsatisfiable'
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end: Math.min(end, size - 1) }
}

/** 文件 → 响应（官方 createFileResponse：Range/206/416/HEAD/零字节 + accept-ranges）。 */
export function createFileResponse(target: string, request: Request, mimeType: string = getPreviewMimeType(target)): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
  }
  let size: number
  try {
    const st = statSync(target)
    if (!st.isFile()) return new Response('Not Found', { status: 404 })
    size = st.size
  } catch {
    return new Response('Not Found', { status: 404 })
  }
  const headers = new Headers({
    'content-type': mimeType,
    'accept-ranges': 'bytes',
    // 预览的是本地可变文件，命中缓存会让刷新后播放旧内容
    'cache-control': 'no-cache',
  })
  const range = parseSingleByteRange(request.headers.get('range'), size)
  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }
  const start = range ? range.start : 0
  const end = range ? range.end : Math.max(0, size - 1)
  const status = range ? 206 : 200
  headers.set('content-length', String(size === 0 ? 0 : end - start + 1))
  if (range) headers.set('content-range', `bytes ${start}-${end}/${size}`)
  if (size === 0 || request.method === 'HEAD') {
    return new Response(null, { status, headers })
  }
  const stream = createReadStream(target, { start, end })
  stream.on('error', () => {
    // 读取中断（客户端断开/文件被删）：让流自然结束，不抛出。
  })
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, { status, headers })
}

/** 媒体文件 → 响应（官方 createMediaFileResponse：非媒体 415）。 */
export function createMediaFileResponse(target: string, request: Request, mimeType = getMediaMimeType(target)): Response {
  if (!mimeType) return new Response('Unsupported Media Type', { status: 415 })
  return createFileResponse(target, request, mimeType)
}

function pruneEntries(): void {
  const now = Date.now()
  for (const [token, entry] of registeredEntries) {
    if (now - entry.createdAt > ENTRY_TTL_MS) {
      registeredEntries.delete(token)
    }
  }

  while (registeredEntries.size > MAX_ENTRIES) {
    const oldest = registeredEntries.keys().next().value
    if (!oldest) break
    registeredEntries.delete(oldest)
  }
}

function realpathExisting(path: string): string {
  const resolved = realpathSync(resolve(path))
  if (!existsSync(resolved)) {
    throw new Error(`文件不存在: ${path}`)
  }
  return resolved
}

function isInsideDirectory(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

function registerEntry(path: string, isDirectory: boolean, media?: MediaGrant): string {
  pruneEntries()
  const root = realpathExisting(path)
  const st = statSync(root)
  if (isDirectory && !st.isDirectory()) {
    throw new Error(`不是目录: ${path}`)
  }
  if (!isDirectory && !st.isFile()) {
    throw new Error(`不是文件: ${path}`)
  }

  const token = randomUUID()
  registeredEntries.set(token, { root, isDirectory, createdAt: Date.now(), media })
  return `proma-file://${token}`
}

export function registerPromaFilePath(path: string): string {
  return registerEntry(path, false)
}

export function registerPromaDirectoryPath(path: string): string {
  return registerEntry(path, true)
}

/** 官方 registerPromaImagePath：图片富媒体授权（协议按 media 每请求复检 + 覆盖 MIME）。 */
export function registerPromaImagePath(path: string, grant: MediaGrant): string {
  if (!/^image\/[\w.+-]+$/.test(grant.mimeType)) throw new Error('文件不是可预览的图片。')
  return registerEntry(path, false, grant)
}

/** 官方 registerPromaVideoPath：视频富媒体授权（quicktime→mp4，附带 videoOrigin CORS 闸门）。 */
export function registerPromaVideoPath(path: string, grant: MediaGrant, videoOrigin: string | undefined): string {
  if (!grant.mimeType.startsWith('video/') || getMediaMimeType(path) !== grant.mimeType) {
    throw new Error('文件不是可预览的视频。')
  }
  const mimeType = grant.mimeType === 'video/quicktime' ? 'video/mp4' : grant.mimeType
  return registerEntry(path, false, { ...grant, mimeType, videoOrigin })
}

/** 官方 releasePromaMediaPath：仅当初申请该富媒体地址的窗口才能归还。 */
export function releasePromaMediaPath(rawUrl: string, windowId: number): void {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return
  }
  if (url.protocol !== 'proma-file:') return
  const entry = registeredEntries.get(url.hostname)
  if (entry?.media?.windowId === windowId) registeredEntries.delete(url.hostname)
}

/**
 * 归还一个 proma-file 临时授权（HTML 预览等非富媒体条目的释放语义）。
 * 只按 URL 里的 token 删条目；非 proma-file 协议或非法 URL 静默忽略。
 * 富媒体请走 `releasePromaMediaPath`（带 windowId 校验）。
 */
export function releasePromaFilePath(rawUrl: string): void {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return
  }
  if (url.protocol !== 'proma-file:') return
  registeredEntries.delete(url.hostname)
}

/**
 * 把 proma-file URL 反解析回真实的本地文件绝对路径。
 * 用于判断某个受管浏览器标签当前呈现的是哪个本地文件；未注册、越界或文件已消失时返回 null。
 */
export function resolvePromaFilePathFromUrl(url: string): string | null {
  if (!url.startsWith('proma-file://')) return null
  try {
    const parsed = new URL(url)
    const entry = registeredEntries.get(parsed.hostname)
    if (!entry) return null
    if (!entry.isDirectory) return existsSync(entry.root) ? entry.root : null
    const relativePath = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
    if (!relativePath) return null
    const target = realpathSync(resolve(entry.root, relativePath))
    if (!isInsideDirectory(target, entry.root) || !statSync(target).isFile()) return null
    return target
  } catch {
    return null
  }
}

/** 已注册条目 → 响应（官方 serveRegisteredEntry：目录越界 + 文件符号链接闸门 + Range 流式）。 */
function serveRegisteredEntry(entry: RegisteredEntry, url: URL, request: Request, mimeType?: string): Response {
  let target = entry.root
  if (entry.isDirectory) {
    try {
      const relativePath = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
      target = realpathSync(resolve(entry.root, relativePath))
    } catch {
      return new Response('Not Found', { status: 404 })
    }
    if (!isInsideDirectory(target, entry.root)) {
      return new Response('Forbidden', { status: 403 })
    }
  } else {
    if (url.pathname && url.pathname !== '/') return new Response('Not Found', { status: 404 })
    try {
      const st = lstatSync(target)
      if (st.isSymbolicLink() || realpathSync(dirname(target)) !== dirname(entry.root)) {
        return new Response('Forbidden', { status: 403 })
      }
      if (!st.isFile()) return new Response('Not Found', { status: 404 })
    } catch {
      return new Response('Not Found', { status: 404 })
    }
  }
  return createFileResponse(target, request, mimeType ?? getPreviewMimeType(target))
}

export function handlePromaFileRequest(request: Request): Promise<Response> | Response {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return new Response('Bad Request', { status: 400 })
  }

  const token = url.hostname
  const entry = registeredEntries.get(token)
  if (!entry) {
    return new Response('Not Found', { status: 404 })
  }

  if (entry.media) {
    if (Date.now() - entry.createdAt > ENTRY_TTL_MS || !entry.media.isAuthorized()) {
      registeredEntries.delete(token)
      return new Response('Not Found', { status: 404 })
    }
    const { videoOrigin } = entry.media
    const origin = request.headers.get('origin')
    if (videoOrigin && origin !== null && origin !== videoOrigin) return new Response('Forbidden', { status: 403 })
    const response = serveRegisteredEntry(entry, url, request, entry.media.mimeType)
    if (videoOrigin && origin === videoOrigin) response.headers.set('Access-Control-Allow-Origin', videoOrigin)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('Content-Security-Policy', "sandbox; default-src 'none'")
    response.headers.set('X-Content-Type-Options', 'nosniff')
    return response
  }

  return serveRegisteredEntry(entry, url, request)
}
