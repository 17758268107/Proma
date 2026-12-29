/**
 * HTML 离线包解析（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/html-package.ts`（stageD 有切片，逐行移植）。
 * `.html.zip`（index.html 入口）安全解析：条目/体积/CRC/压缩法全量校验，
 * 拒绝加密位、非 store/deflate、目录属性条目、越界名字（decoder）。
 *
 * 本地差异（如实标注）：官方校验用 `node:zlib.crc32`（Node ≥22.2）；本地
 * Electron 的 @types/node 是否带该导出未验证，为避免编译面风险改为
 * **本文件内实现 crc32**（结果与 zlib.crc32 逐位一致）。TODO(D9)：Node 基线
 * 确认后可换回 `zlib.crc32`。adm-zip header 字段用最小形状断言（@types/adm-zip
 * 未安装，file-preview-service.ts 同样直用 adm-zip，此处不再声明模块）。
 */

import AdmZip from 'adm-zip'
import { inflateRawSync } from 'node:zlib'
import { previewLimits, structuredFormat } from './bot-preview-format'

/** 包内文件 → MIME（官方 types，全量）。 */
const types = new Map<string, string>(Object.entries({
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  csv: 'text/csv',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
}))

/** 包入口（官方 INDEX）。 */
export const INDEX = 'index.html'

const invalid = 'HTML 包无效。请使用以 index.html 为入口的 .html.zip，或下载原件查看。'
const tooLarge = 'HTML 包超过预览上限（256 项、共 50 MiB，入口 20 MiB，CSS/JS/CSV/JSON 各 5 MiB），请下载原件。'

/** 包内单文件（data + mime）。 */
export interface HtmlPackageFile {
  data: Buffer
  mime: string
}

/** 解析产物：路径 → 文件（官方 Map 形状）。 */
export type HtmlPackage = Map<string, HtmlPackageFile>

/** adm-zip 头部用到的字段（最小形状断言，见文件头说明）。 */
interface ZipHeaderLike {
  flags: number
  method: number
  attr: number
  size: number
  compressedSize: number
  crc: number
}

/** 条目名 decoder（官方 decoder 全量：512 字节、utf-8 fatal、路径分段约束）。 */
const decoder = {
  encode: (name: string) => Buffer.from(name),
  decode(bytes: Buffer): string {
    if (bytes.length > 512) throw new Error(invalid)
    const name = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const parts = name.replace(/\/$/, '').split('/')
    if (parts.length > 16 || parts.some((part) => !part || part.startsWith('.') || /[\\:%?#\x00-\x1f]/.test(part))) throw new Error(invalid)
    return name
  },
}

/** CRC-32（与 node:zlib.crc32 同值；本地表实现，见文件头差异说明）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c
  }
  return table
})()

function crc32(data: Buffer): number {
  let c = 0xffffffff
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 解析条目字节：非离线包（archive=false）当纯 HTML 直接返回单文件 Map；
 * 离线包走 createHtmlArchive。错误文案逐字保留。
 */
export function htmlPackage(bytes: Buffer, archive: boolean, indexOnly = false): HtmlPackage {
  if (!archive) {
    if (bytes.length > previewLimits.html) throw new Error('HTML 超过 20 MiB 预览上限，请下载原件。')
    return new Map([[INDEX, { mime: 'text/html', data: bytes }]])
  }
  return createHtmlArchive(bytes)(indexOnly)
}

/** 构建惰性解压器：manifest 校验后按 indexOnly 展开数据（官方全量移植）。 */
export function createHtmlArchive(bytes: Buffer): (indexOnly?: boolean) => HtmlPackage {
  if (bytes.length > previewLimits.package) throw new Error(tooLarge)
  try {
    const options = { readEntries: false, decoder }
    const zip = new AdmZip(bytes, options as never)
    if (zip.getEntryCount() > 256) throw new Error(tooLarge)
    let total = 0
    let compressed = 0
    const manifest = new Map<string, { mime: string; entry: any }>()
    for (const entry of zip.getEntries()) {
      const { flags, method, attr, size, compressedSize } = entry.header as ZipHeaderLike
      const name = entry.entryName
      if (flags & 1 || method !== 0 && method !== 8 || (attr >>> 16 & 61440) === 40960) throw new Error(invalid)
      if (entry.isDirectory && !size) continue
      const mime = name === INDEX ? 'text/html' : types.get(name.split('.').pop()!.toLowerCase())
      if (!mime || manifest.has(name) || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(compressedSize) || compressedSize < 0) throw new Error(invalid)
      const format = structuredFormat(mime, name)
      total += size
      compressed += compressedSize
      if (total > previewLimits.package || compressed > bytes.length || format && size > previewLimits[format]) throw new Error(tooLarge)
      manifest.set(name, { mime, entry })
    }
    if (!manifest.has(INDEX)) throw new Error(invalid)
    const files = new Map<string, HtmlPackageFile>()
    return (indexOnly?: boolean) => {
      for (const [name, { entry, mime }] of manifest) {
        if (files.has(name) || indexOnly && name !== INDEX) continue
        const { method, size, crc, compressedSize } = entry.header as ZipHeaderLike
        const raw = entry.getCompressedData() as Buffer
        if (raw.length !== compressedSize) throw new Error(invalid)
        const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) })
        if (data.length !== size || crc32(data) !== crc) throw new Error(invalid)
        files.set(name, { data, mime })
      }
      return files
    }
  } catch (error) {
    throw new Error(error instanceof Error && error.message === tooLarge ? tooLarge : invalid)
  }
}
