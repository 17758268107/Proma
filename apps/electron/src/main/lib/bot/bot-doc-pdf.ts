/**
 * Bot 文档 PDF 预览（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-doc-pdf.ts` 不在 stageD，官方 0.25.52 main.cjs
 * 无同名模块头。本地 PDF 预览链路是**已 grep 确认存在**的
 * `file-preview-service.preparePdfPreview`（生成 pdf.js 内联渲染的临时 HTML，
 * proma-file:// 加载，无体积膨胀；见 file-preview-service.ts L600）。
 * 官方 slice 的"逐页渲染成位图"在本地没有主进程渲染器 → 不做假实现，
 * 直接用本地临时 HTML 预览作为唯一 PDF 通道。
 */

import { extname } from 'node:path'
import { preparePdfPreview, resolveFilePath } from '../file-preview-service'

/** PDF 预览结果：resolvedPath + 可直接挂 iframe/webview 的临时 HTML 地址。 */
export interface BotPdfPreview {
  resolvedPath: string
  /** proma-file:// 临时 HTML（pdf.js 渲染页），交给窗口加载 */
  htmlUrl: string
}

/** 是否 PDF 文件（大小写不敏感）。 */
export function isPdfPath(filePath: string): boolean {
  return extname(filePath).toLowerCase() === '.pdf'
}

/**
 * 为资料库文件生成 PDF 预览。
 * 返回 null 的情况：文件不存在 / 超过本地 MAX_FILE_SIZE / 资产解析失败
 * （preparePdfPreview 内部已 console.error 并返回 null）。
 */
export async function botPdfPreview(filePath: string, basePaths?: string[]): Promise<BotPdfPreview | null> {
  if (!isPdfPath(filePath)) return null
  const resolved = resolveFilePath(filePath, basePaths)
  if (!resolved) return null
  const preview = await preparePdfPreview(resolved, basePaths)
  if (!preview) return null
  return { resolvedPath: preview.resolvedPath, htmlUrl: preview.tmpHtmlUrl }
}

/** 明确的不支持文本（供 IPC 层直接回给渲染端展示）。 */
export const PDF_PREVIEW_UNAVAILABLE = 'PDF 预览不可用：文件不存在、过大或本地 pdf.js 资产缺失，请下载原件查看。'
