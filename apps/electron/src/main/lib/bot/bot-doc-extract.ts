/**
 * Bot 文档文本抽取（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-doc-extract.ts` 不在 stageD，官方 0.25.52 main.cjs
 * 无同名模块头。本地只接**已 grep 确认存在**的本地能力：
 * - 文本类：file-preview-service.resolveAndReadFile（含大小/二进制护栏）；
 * - Office（docx/xlsx/pptx）：file-preview-service.convertOfficeToHtml → 去标签取文本；
 * - PDF：主进程无文本抽取器（pdfjs 渲染链路在渲染层临时 HTML，见 bot-doc-pdf），
 *   按规则返回明确"未配置"文本，不臆造后端。
 */

import { extname } from 'node:path'
import { convertOfficeToHtml, resolveAndReadFile } from '../file-preview-service'
import { previewLimits } from './bot-preview-format'

const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.log', '.yaml', '.yml', '.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.go', '.css', '.html', '.htm'])
const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx'])

/** 抽取结果：截断标注 + 来源方式，方便活动卡与工具直接展示。 */
export interface DocExtractResult {
  text: string
  truncated: boolean
  /** 抽取通道：text=本地直读，office=HTML 转换，pdf=未配置 */
  via: 'text' | 'office' | 'unsupported'
}

/** HTML → 近似纯文本（去 script/style/标签、还原常见空白；本地实现，无外部依赖）。 */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 抽取文档文本。文件不存在返回 null；PDF 返回 via:"unsupported" 的说明文本
 * （明确"未配置"，调用方原样展示）。
 */
export async function extractDocText(filePath: string, basePaths?: string[]): Promise<DocExtractResult | null> {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.pdf') {
    return {
      text: 'PDF 文本提取未配置：本地版请在预览中查看，或先转换成文本/Office 文件。',
      truncated: false,
      via: 'unsupported',
    }
  }
  if (OFFICE_EXTS.has(ext)) {
    const converted = await convertOfficeToHtml(filePath, basePaths)
    if (!converted) return null
    const text = converted.text?.trim() || htmlToText(converted.html)
    const limit = previewLimits.source
    return { text: text.slice(0, limit), truncated: text.length > limit, via: 'office' }
  }
  if (!TEXT_EXTS.has(ext)) return null
  const read = resolveAndReadFile(filePath, basePaths)
  if (!read || read.isBinary) return null
  const limit = previewLimits.source
  return {
    text: read.content,
    truncated: read.isTooLarge || read.content.length > limit,
    via: 'text',
  }
}
