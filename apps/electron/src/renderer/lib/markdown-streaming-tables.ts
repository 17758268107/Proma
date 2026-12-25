/**
 * 流式 Markdown 表格的稳定化（v0.20.0 对齐）
 *
 * Agent 与 Chat 逐字输出表格时，文本末尾常停在「某一行只打了一半」或「表头刚到、
 * 分隔行还没来」的中间态。GFM 需要表头行 + 分隔行才认定这是表格，于是这些半截内容
 * 会被当作普通段落渲染：竖线裸露、行高随字符数抖动，下一帧又变成表格——看起来就像
 * 同一段内容被解析了两遍。
 *
 * 这里只补全、不丢弃：把末尾那一行没收完的 `|` 补齐，必要时补出与表头列数一致的分隔行，
 * 让表格在流式过程中始终以合法结构渲染。所有内容都会保留，后续增量到达后自然继续生长。
 * 代码围栏与缩进代码块里的竖线属于代码本身，不参与处理。
 */

/** 表格行：允许 0-3 个前导空格，行首是 `|`。 */
function isTableRow(line: string): boolean {
  return /^ {0,3}\|/.test(line)
}

/** 缩进代码行（4 个空格或制表符起始）。 */
function isIndentedCode(line: string): boolean {
  return /^(?: {4}|\t)/.test(line)
}

/** 扫描前 upto 行，判断文本是否停在未闭合的代码围栏里。 */
function isInCodeFence(lines: readonly string[], upto: number): boolean {
  let fence: { marker: string; length: number } | null = null
  for (let index = 0; index < upto; index++) {
    const match = (lines[index] ?? '').match(/^ {0,3}(`{3,}|~{3,})/)
    if (!match) continue
    const text = match[1] ?? ''
    const marker = text[0] ?? ''
    if (!fence) {
      fence = { marker, length: text.length }
    } else if (marker === fence.marker && text.length >= fence.length) {
      fence = null
    }
  }
  return fence !== null
}

/** 统计一行的单元格数量（识别 `\|` 转义竖线）。 */
function countTableCells(line: string): number {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  if (!inner.trim()) return 1
  let cells = 1
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index]
    if (char === '\\') {
      index++
    } else if (char === '|') {
      cells++
    }
  }
  return cells
}

/** 整行是否已经是分隔行（如 `| --- | :--: |`）：此时不需要再补分隔行。 */
function isDelimiterRow(line: string): boolean {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  if (!inner.trim()) return false
  return inner.split('|').every((cell) => /^\s*:?-{1,}:?\s*$/.test(cell))
}

export function normalizeStreamingMarkdownTables(markdown: string): string {
  if (!markdown.includes('|')) return markdown
  // 行尾已经收束：不是流式中间态。
  if (markdown.endsWith('\n')) return markdown

  const lines = markdown.split('\n')
  const lastIndex = lines.length - 1
  const lastLine = lines[lastIndex] ?? ''
  if (isIndentedCode(lastLine) || !isTableRow(lastLine)) return markdown
  // 末尾停在代码围栏内：里面的竖线是代码内容。
  if (isInCodeFence(lines, lastIndex)) return markdown

  // 补全还没打完的行尾竖线。
  const completedLine = lastLine.trimEnd().endsWith('|') ? lastLine : `${lastLine.trimEnd()} |`
  lines[lastIndex] = completedLine

  // 表格只有表头、分隔行还没出现时，补出与列数一致的分隔行，否则 GFM 不认这是表格。
  const previousLine = lastIndex > 0 ? lines[lastIndex - 1] : undefined
  const continuesTable = previousLine !== undefined && isTableRow(previousLine) && !isIndentedCode(previousLine)
  if (!continuesTable && !isDelimiterRow(completedLine)) {
    const cells = countTableCells(completedLine)
    lines.push(`| ${Array.from({ length: cells }, () => '---').join(' | ')} |`)
  }

  return lines.join('\n')
}
