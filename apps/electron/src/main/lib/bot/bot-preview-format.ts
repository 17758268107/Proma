/**
 * Bot 预览格式与限额（Stage D 强行移植 · D7 周边）
 *
 * 官方源：`src/lib/bot-preview-format.ts`（official-main.cjs 模块头注释实证）。
 * preview-file.ts / html-package.ts / html-grant.ts 共用的单点定义。
 */

/** 网页离线包专用 MIME（官方 HTML_PACKAGE_MIME）。 */
export const HTML_PACKAGE_MIME = 'application/vnd.proma.html+zip'

export const MIB = 1024 * 1024

/** 各类预览的字节上限（官方 previewLimits，文案里引用同一组数字）。 */
export const previewLimits: Record<'html' | 'package' | 'csv' | 'json' | 'source', number> = {
  html: 20 * MIB,
  package: 50 * MIB,
  csv: 5 * MIB,
  json: 5 * MIB,
  source: 5 * MIB,
}

export type StructuredFormat = 'package' | 'csv' | 'json' | 'html' | 'source' | null

/** 按 MIME + 文件名推断结构化预览格式（官方 structuredFormat 全量保留）。 */
export function structuredFormat(mime: string | undefined, name: string): StructuredFormat {
  const type = mime?.split(';')[0]?.trim().toLowerCase()
  if (type === HTML_PACKAGE_MIME) return 'package'
  if (type === 'text/csv' || type === 'application/csv') return 'csv'
  if (type === 'application/json' || type === 'text/json' || type?.endsWith('+json')) return 'json'
  if (type === 'text/html') return 'html'
  if (type === 'text/css' || /^(application|text)\/(x-)?(java|ecma)script$/.test(type ?? '')) return 'source'
  if (/\.html\.zip$/i.test(name) && (type === 'application/zip' || type === 'application/x-zip-compressed')) return 'package'
  if (!type || type === 'text/plain' || type === 'application/octet-stream' || type === 'application/vnd.ms-excel') {
    if (/\.html\.zip$/i.test(name)) return 'package'
    if (/\.(css|m?js|cjs)$/i.test(name)) return 'source'
    if (/\.csv$/i.test(name)) return 'csv'
    if (/\.json$/i.test(name)) return 'json'
    if (/\.html?$/i.test(name)) return 'html'
  }
  return null
}
