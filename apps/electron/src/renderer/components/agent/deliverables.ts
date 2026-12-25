/**
 * 每轮交付物推导（v0.22.28 交付物卡）
 *
 * 一轮结束时，把「本轮最终产出的成品」单独声明出来：
 * - 本轮通过写入类工具（Write / Edit / MultiEdit / NotebookEdit）成功创建或修改的文件；
 * - 本轮助手正文里用 Markdown 链接引用的本地文件。
 *
 * 纯函数 + 明确类型，便于单测；渲染在 DeliverablesCard.tsx。
 */

import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKUserMessage,
  SDKToolUseBlock,
  SDKToolResultBlock,
} from '@proma/shared'

export type DeliverableKind = 'document' | 'code' | 'image' | 'html' | 'other'

export interface Deliverable {
  /** 文件绝对路径（或正文引用中出现的路径） */
  path: string
  /** 展示标题；缺省时用文件名 */
  title?: string
  kind: DeliverableKind
  /** 该成品来自哪类证据 */
  origin: 'written' | 'referenced'
}

/** 写入类工具：本轮真正产出文件的工具 */
const WRITING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

const DOCUMENT_EXTENSIONS = new Set(['md', 'markdown', 'docx', 'doc', 'pdf', 'txt', 'rtf', 'odt', 'pptx', 'ppt', 'xlsx', 'xls', 'csv', 'key', 'pages', 'numbers'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tiff', 'heic', 'avif'])
/** v0.25.0 对齐：HTML 交付物单独成类，以网页卡片呈现（离线交互预览 + 授权网页包）。 */
const HTML_EXTENSIONS = new Set(['html', 'htm'])
const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp',
  'cs', 'rb', 'php', 'vue', 'svelte', 'css', 'scss', 'less', 'sh', 'bash', 'zsh', 'ps1', 'sql',
  'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'env', 'conf', 'r', 'lua', 'pl', 'dart', 'scala', 'ex', 'exs',
])

/** 按扩展名判定成品类型 */
export function classifyDeliverableKind(filePath: string): DeliverableKind {
  const name = filePath.split(/[\\/]/).pop() ?? filePath
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return 'other'
  const ext = name.slice(dot + 1).toLowerCase()
  if (DOCUMENT_EXTENSIONS.has(ext)) return 'document'
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (HTML_EXTENSIONS.has(ext)) return 'html'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  return 'other'
}

function getWritingToolFilePath(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName === 'NotebookEdit') {
    const fp = input.notebook_path
    return typeof fp === 'string' && fp.length > 0 ? fp : null
  }
  const fp = input.file_path ?? input.filePath ?? input.path
  return typeof fp === 'string' && fp.length > 0 ? fp : null
}

/** 收集本轮成功执行的写入类工具目标路径（按出现顺序，去重） */
function collectWrittenPaths(turnMessages: readonly SDKMessage[]): string[] {
  const succeeded = new Set<string>()
  for (const msg of turnMessages) {
    if (msg.type !== 'user') continue
    const blocks = (msg as SDKUserMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'tool_result') continue
      const rb = block as SDKToolResultBlock
      if (rb.is_error !== true) succeeded.add(rb.tool_use_id)
    }
  }

  const seen = new Set<string>()
  const paths: string[] = []
  for (const msg of turnMessages) {
    if (msg.type !== 'assistant') continue
    const blocks = (msg as SDKAssistantMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'tool_use') continue
      const tu = block as SDKToolUseBlock
      if (!WRITING_TOOLS.has(tu.name)) continue
      if (!succeeded.has(tu.id)) continue
      const filePath = getWritingToolFilePath(tu.name, tu.input as Record<string, unknown>)
      if (!filePath || seen.has(filePath)) continue
      seen.add(filePath)
      paths.push(filePath)
    }
  }
  return paths
}

/**
 * 从助手正文里抽取本地文件引用（Markdown 链接指向带扩展名的路径）。
 * 只认形如 `[文字](路径)` 且路径含 `.` 扩展名的写法；网络链接、锚点与
 * 无扩展名目录不纳入，避免把普通外链误当成交付物。
 */
function collectReferencedPaths(turnMessages: readonly SDKMessage[]): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const msg of turnMessages) {
    if (msg.type !== 'assistant') continue
    if (msg.parent_tool_use_id) continue
    const blocks = (msg as SDKAssistantMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'text' || !('text' in block)) continue
      const text = (block as { text: string }).text
      for (const match of text.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)) {
        const target = match[2]
        if (!target) continue
        if (/^(?:https?|ftp|mailto|file):\/\//i.test(target)) continue
        if (target.startsWith('#')) continue
        const name = target.split(/[\\/]/).pop() ?? ''
        if (!name.includes('.')) continue
        if (seen.has(target)) continue
        seen.add(target)
        paths.push(target)
      }
    }
  }
  return paths
}

/**
 * 推导本轮交付物列表。
 * 规则：写入类工具产出优先（按写入顺序），正文引用其次（按出现顺序）；
 * 同一路径只保留一次，已作为交付物的路径不会被正文引用覆盖。
 */
export function deriveDeliverables(turnMessages: readonly SDKMessage[]): Deliverable[] {
  const deliverables: Deliverable[] = []
  const seen = new Set<string>()

  for (const path of collectWrittenPaths(turnMessages)) {
    if (seen.has(path)) continue
    seen.add(path)
    deliverables.push({ path, kind: classifyDeliverableKind(path), origin: 'written' })
  }
  for (const path of collectReferencedPaths(turnMessages)) {
    if (seen.has(path)) continue
    seen.add(path)
    deliverables.push({ path, kind: classifyDeliverableKind(path), origin: 'referenced' })
  }
  return deliverables
}

/** 交付物展示标题：优先正文引用里出现的链接文字，否则文件名 */
export function deliverableDisplayName(deliverable: Deliverable): string {
  if (deliverable.title) return deliverable.title
  return deliverable.path.split(/[\\/]/).pop() || deliverable.path
}
