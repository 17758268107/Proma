/**
 * Obsidian Callout 解析（v0.21.67 阅读体验对齐）
 *
 * 语法：`> [!类型] ±标题` 起始，后续 `>` 行为正文。
 * 类型别名与配色遵循 Obsidian 默认约定；标题缺省用类型名。
 * 纯文本解析，不依赖 CodeMirror，便于单测。
 */

/** 已知的 callout 类型（含 Obsidian 别名）。 */
const CALLOUT_TYPE_ALIASES: Record<string, string> = {
  note: 'note',
  abstract: 'abstract',
  summary: 'abstract',
  tldr: 'abstract',
  info: 'info',
  todo: 'todo',
  tip: 'tip',
  hint: 'tip',
  important: 'tip',
  success: 'success',
  check: 'success',
  done: 'success',
  question: 'question',
  help: 'question',
  faq: 'question',
  warning: 'warning',
  caution: 'warning',
  attention: 'warning',
  failure: 'failure',
  fail: 'failure',
  missing: 'failure',
  danger: 'danger',
  error: 'danger',
  bug: 'bug',
  example: 'example',
  quote: 'quote',
  citation: 'quote',
}

/** 各类型的中文标题（Obsidian 本地化习惯）。 */
const CALLOUT_TYPE_LABELS: Record<string, string> = {
  note: '备注',
  abstract: '摘要',
  info: '信息',
  todo: '待办',
  tip: '提示',
  success: '成功',
  question: '问题',
  warning: '警告',
  failure: '失败',
  danger: '危险',
  bug: '缺陷',
  example: '示例',
  quote: '引用',
}

/** 主进程/渲染层统一使用的类型集合。 */
export const CALLOUT_TYPES = new Set(Object.keys(CALLOUT_TYPE_LABELS))

export interface CalloutHeader {
  /** 归一化类型（别名折叠后的主类型） */
  type: string
  /** 是否可折叠（标题带 +/- 号） */
  foldable: boolean
  /** 初始是否收起 */
  collapsed: boolean
  /** 展示标题（缺省用类型中文名） */
  title: string
}

/**
 * 解析 callout 起始行。
 * 兼容 `> [!note]`、`> [!note] 自定义标题`、`> [!note]-`、`> [!note]+ 标题`、
 * 以及嵌套引用 `>> [!note]`（按最外层处理）。
 */
export function parseCalloutHeader(line: string): CalloutHeader | null {
  const match = line.match(/^ {0,3}>+\s*\[!([a-zA-Z_-]+)\]([+-])?\s*(.*)$/)
  if (!match) return null
  const rawType = (match[1] ?? '').toLowerCase()
  const type = CALLOUT_TYPE_ALIASES[rawType] ?? null
  if (!type) return null
  const marker = match[2] ?? ''
  const remainder = (match[3] ?? '').trim()
  return {
    type,
    foldable: marker !== '',
    collapsed: marker === '-',
    title: remainder.length > 0 ? remainder : (CALLOUT_TYPE_LABELS[type] ?? type),
  }
}

/**
 * 从起始行开始收集整个 callout 块（含后续 `>` 引用行）。
 * 返回最后一行的 0 基索引；不构成块时返回 null。
 * 空引用行（`>` 后无内容）也属于块内。
 */
export function collectCalloutEndLine(lines: readonly string[], startIndex: number): number | null {
  const header = parseCalloutHeader(lines[startIndex] ?? '')
  if (!header) return null
  let end = startIndex
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (/^ {0,3}>/.test(line)) {
      end = index
    } else if (line.trim() === '') {
      // 空行后若仍继续引用，则视为块内；否则结束。
      const next = lines[index + 1] ?? ''
      if (/^ {0,3}>/.test(next)) {
        end = index
      } else {
        break
      }
    } else {
      break
    }
  }
  return end
}

/** 去掉每行的 `>` 前缀，得到可交给 Markdown 渲染的正文。 */
export function stripCalloutQuotePrefixes(lines: readonly string[]): string {
  return lines.map((line) => line.replace(/^ {0,3}> ?/, '')).join('\n')
}
