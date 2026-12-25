/**
 * 单条记忆维护服务（v0.22.0）
 *
 * 把 MEMORY.md / 主题文件 / 全局画像中的 Markdown 列表项与小节解析为
 * 带稳定 id 的条目，提供 add / update / delete / search 能力：
 * - 单条操作只拼接对应行区间，其余行（含行尾风格）逐字节保留，绝不重写整篇；
 * - 写入前校验调用方持有的文件指纹（mtime + 内容 hash），被外部修改则
 *   抛 MEMORY_CONFLICT 冲突错误停下保存，等待用户确认（force）后再写。
 *
 * 本模块只操作显式传入的文件路径，作用域 → 路径的绑定在 memory-service.ts。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { writeTextFileAtomic } from './safe-file'
import { fingerprintsEqual, getFileFingerprint } from './memory-file-paths'
import { MEMORY_CONFLICT_CODE } from '../../types/memory'
import type {
  MemoryAddEntryInput,
  MemoryEntry,
  MemoryEntryDocument,
  MemoryEntryKind,
  MemoryEntryMutationResult,
  MemoryEntryScope,
  MemoryFileFingerprint,
  MemorySearchHit,
} from '../../types/memory'

/** 外部修改冲突：message 携带稳定标记，renderer 依赖它识别冲突。 */
export class MemoryConflictError extends Error {
  readonly code = MEMORY_CONFLICT_CODE
  readonly currentFingerprint?: MemoryFileFingerprint

  constructor(filePath: string, currentFingerprint?: MemoryFileFingerprint) {
    super(`${MEMORY_CONFLICT_CODE}: 记忆文件已被外部修改（${filePath}），已停下保存，请刷新后重试或确认覆盖`)
    this.name = 'MemoryConflictError'
    this.currentFingerprint = currentFingerprint
  }
}

/** 内部写入选项：beforeWrite 供全局画像在冲突校验通过后做历史快照。 */
export interface InternalMutationOptions {
  expected?: MemoryFileFingerprint
  force?: boolean
  beforeWrite?: () => void
}

// ===== 行级文件模型：保留每一行原始行尾，未触碰的行逐字节不变 =====

interface MemoryFileLines {
  lines: string[]
  /** 与 lines 一一对应的原始行尾（'' 表示文件末行无换行） */
  endings: string[]
  dominantEol: string
}

function parseFileContent(content: string): MemoryFileLines {
  const chunks = content.length > 0 ? content.split(/(?<=\n)/) : []
  const lines: string[] = []
  const endings: string[] = []
  for (const chunk of chunks) {
    const match = chunk.match(/(\r\n|\n|\r)$/)
    if (match) {
      lines.push(chunk.slice(0, chunk.length - match[1]!.length))
      endings.push(match[1]!)
    } else {
      lines.push(chunk)
      endings.push('')
    }
  }
  const crlfCount = endings.filter((eol) => eol === '\r\n').length
  const dominantEol = crlfCount * 2 > endings.length ? '\r\n' : '\n'
  return { lines, endings, dominantEol }
}

function joinFileContent(file: MemoryFileLines): string {
  return file.lines.map((line, index) => line + file.endings[index]).join('')
}

// ===== 条目解析 =====

const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/
const FENCE_RE = /^\s*(```|~~~)/

function scopeKey(scope: MemoryEntryScope): string {
  return scope.layer === 'global-profile'
    ? 'global-profile'
    : `project-memory:${scope.workspaceSlug}:${scope.relativePath}`
}

function entryId(scope: MemoryEntryScope, kind: MemoryEntryKind, headingPath: string[], text: string, occurrence: number): string {
  const base = createHash('sha1')
    .update(`${scopeKey(scope)}|${kind}|${headingPath.join('\u0000')}|${text.trim()}`)
    .digest('hex')
    .slice(0, 16)
  return occurrence === 0 ? base : `${base}-${occurrence}`
}

function indentWidth(line: string): number {
  const match = line.match(/^\s*/)
  return match ? match[0].replace(/\t/g, '    ').length : 0
}

/**
 * 解析条目。规则：
 * - 小节：每个标题行到下一个同级或更高级标题（含正文与其下所有列表项）；
 * - 列表项：标记行 + 缩进更深的续行（含从属嵌套项）；嵌套项自身也是独立条目；
 * - 围栏代码块内的内容不解析；
 * - id 由作用域 + 类型 + 标题路径 + 文本派生，同一内容重复出现时追加序号。
 */
export function parseMemoryEntries(content: string, scope: MemoryEntryScope): MemoryEntry[] {
  const { lines } = parseFileContent(content)
  const entries: MemoryEntry[] = []
  const idOccurrences = new Map<string, number>()
  const headingStack: Array<{ level: number; text: string }> = []
  let inFence = false

  const pushEntry = (kind: MemoryEntryKind, startLine: number, endLine: number, headingPath: string[]): void => {
    // 收缩尾部的空行，让条目文本紧凑且删除时不误吞分隔空行。
    let end = endLine
    while (end > startLine + 1 && lines[end - 1]!.trim() === '') end -= 1
    const text = lines.slice(startLine, end).join('\n')
    const provisional = entryId(scope, kind, headingPath, text, 0)
    const occurrence = idOccurrences.get(provisional) ?? 0
    idOccurrences.set(provisional, occurrence + 1)
    entries.push({
      id: entryId(scope, kind, headingPath, text, occurrence),
      kind,
      scope,
      text,
      headingPath,
      startLine,
      endLine: end,
    })
  }

  const headingPathNow = (): string[] => headingStack.map((heading) => heading.text)

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const headingMatch = line.match(HEADING_RE)
    if (headingMatch) {
      const level = headingMatch[1]!.length
      const headingText = headingMatch[2]!
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) headingStack.pop()
      const parentPath = headingPathNow()
      // 小节区间：到下一个层级 <= 自身的标题为止。
      let end = lines.length
      let fenceInside = false
      for (let probe = index + 1; probe < lines.length; probe += 1) {
        const probeLine = lines[probe]!
        if (FENCE_RE.test(probeLine)) {
          fenceInside = !fenceInside
          continue
        }
        if (fenceInside) continue
        const nextHeading = probeLine.match(HEADING_RE)
        if (nextHeading && nextHeading[1]!.length <= level) {
          end = probe
          break
        }
      }
      pushEntry('section', index, end, parentPath)
      headingStack.push({ level, text: headingText })
      continue
    }

    const listMatch = line.match(LIST_ITEM_RE)
    if (listMatch) {
      const indent = indentWidth(line)
      let end = index + 1
      for (let probe = index + 1; probe < lines.length; probe += 1) {
        const probeLine = lines[probe]!
        if (probeLine.trim() === '') continue
        if (HEADING_RE.test(probeLine) || indentWidth(probeLine) <= indent) break
        end = probe + 1
      }
      pushEntry('list-item', index, end, headingPathNow())
    }
  }

  return entries
}

// ===== 读取与冲突校验 =====

function readContent(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, 'utf-8') : ''
}

export function readEntryDocument(filePath: string, scope: MemoryEntryScope): MemoryEntryDocument {
  const content = readContent(filePath)
  return {
    scope,
    filePath,
    content,
    fingerprint: getFileFingerprint(filePath),
    entries: parseMemoryEntries(content, scope),
  }
}

function assertFresh(filePath: string, options: InternalMutationOptions | undefined): void {
  if (!options?.expected || options.force) return
  const current = getFileFingerprint(filePath)
  if (!fingerprintsEqual(current, options.expected)) {
    throw new MemoryConflictError(filePath, current)
  }
}

function findEntry(document: MemoryEntryDocument, entryIdValue: string): MemoryEntry {
  const entry = document.entries.find((item) => item.id === entryIdValue)
  if (!entry) throw new Error('条目不存在或已被修改，请刷新后重试')
  return entry
}

function commitLines(filePath: string, file: MemoryFileLines, options: InternalMutationOptions | undefined): void {
  options?.beforeWrite?.()
  const parent = dirname(filePath)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
  writeTextFileAtomic(filePath, joinFileContent(file))
}

/** 把新文本行拼接进 [start, end) 区间；区间外的行与行尾逐字节保留。 */
function spliceLines(file: MemoryFileLines, start: number, end: number, newLines: string[]): void {
  const wasLastWithoutEol = end === file.lines.length && file.endings[end - 1] === ''
  const newEndings = newLines.map((_, index) =>
    wasLastWithoutEol && index === newLines.length - 1 ? '' : file.dominantEol,
  )
  file.lines.splice(start, end - start, ...newLines)
  file.endings.splice(start, end - start, ...newEndings)
}

function textToLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  if (normalized.length === 0) throw new Error('条目内容不能为空')
  return normalized.split('\n')
}

// ===== 单条增删改 =====

export function addMemoryEntry(
  filePath: string,
  scope: MemoryEntryScope,
  input: MemoryAddEntryInput,
  options?: InternalMutationOptions,
): MemoryEntryMutationResult {
  assertFresh(filePath, options)
  const content = readContent(filePath)
  const file = parseFileContent(content)
  const document: MemoryEntryDocument = { scope, filePath, content, entries: parseMemoryEntries(content, scope) }

  let newLines = textToLines(input.text)
  if (input.kind === 'list-item' && !LIST_ITEM_RE.test(newLines[0]!)) {
    newLines = [`- ${newLines[0]!}`, ...newLines.slice(1)]
  }
  if (input.kind === 'section' && !HEADING_RE.test(newLines[0]!)) {
    newLines = [`## ${newLines[0]!}`, ...newLines.slice(1)]
  }

  let insertAt = file.lines.length
  if (input.afterEntryId) {
    insertAt = findEntry(document, input.afterEntryId).endLine
  }
  // 与前文之间保证空行分隔（追加小节或紧接非空正文时），避免 Markdown 粘连。
  const needsSeparator = insertAt > 0
    && file.lines[insertAt - 1]!.trim() !== ''
    && (input.kind === 'section' || !LIST_ITEM_RE.test(file.lines[insertAt - 1]!))
  if (needsSeparator) newLines = ['', ...newLines]
  // 文件末行无换行时先补上行尾，再追加。
  if (insertAt === file.lines.length && insertAt > 0 && file.endings[insertAt - 1] === '') {
    file.endings[insertAt - 1] = file.dominantEol
  }
  const startLine = insertAt + (needsSeparator ? 1 : 0)
  spliceLines(file, insertAt, insertAt, newLines)
  commitLines(filePath, file, options)

  const nextDocument = readEntryDocument(filePath, scope)
  const entry = nextDocument.entries.find((item) => item.startLine === startLine && item.kind === input.kind)
  return { document: nextDocument, ...(entry && { entry }) }
}

export function updateMemoryEntry(
  filePath: string,
  scope: MemoryEntryScope,
  entryIdValue: string,
  text: string,
  options?: InternalMutationOptions,
): MemoryEntryMutationResult {
  assertFresh(filePath, options)
  const content = readContent(filePath)
  const document: MemoryEntryDocument = { scope, filePath, content, entries: parseMemoryEntries(content, scope) }
  const entry = findEntry(document, entryIdValue)
  const file = parseFileContent(content)
  spliceLines(file, entry.startLine, entry.endLine, textToLines(text))
  commitLines(filePath, file, options)

  const nextDocument = readEntryDocument(filePath, scope)
  const nextEntry = nextDocument.entries.find((item) => item.startLine === entry.startLine && item.kind === entry.kind)
  return { document: nextDocument, ...(nextEntry && { entry: nextEntry }) }
}

export function deleteMemoryEntry(
  filePath: string,
  scope: MemoryEntryScope,
  entryIdValue: string,
  options?: InternalMutationOptions,
): MemoryEntryMutationResult {
  assertFresh(filePath, options)
  const content = readContent(filePath)
  const document: MemoryEntryDocument = { scope, filePath, content, entries: parseMemoryEntries(content, scope) }
  const entry = findEntry(document, entryIdValue)
  const file = parseFileContent(content)
  spliceLines(file, entry.startLine, entry.endLine, [])
  commitLines(filePath, file, options)
  return { document: readEntryDocument(filePath, scope) }
}

// ===== 跨层全文检索 =====

const SEARCH_FILE_SIZE_LIMIT = 512 * 1024
const SEARCH_HIT_LIMIT = 100

export interface MemorySearchFile {
  filePath: string
  scope: MemoryEntryScope
}

/**
 * 跨全局画像与项目记忆的条目级全文检索（大小写不敏感）。
 * 同一命中行优先归属最小条目（列表项优先于包含它的小节），避免重复结果。
 */
export function searchMemoryEntries(query: string, files: MemorySearchFile[]): MemorySearchHit[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const hits: MemorySearchHit[] = []
  for (const { filePath, scope } of files) {
    if (hits.length >= SEARCH_HIT_LIMIT) break
    let content: string
    try {
      const fingerprint = getFileFingerprint(filePath)
      if (!fingerprint) continue
      content = readFileSync(filePath, 'utf-8')
      if (Buffer.byteLength(content, 'utf-8') > SEARCH_FILE_SIZE_LIMIT) continue
    } catch {
      continue
    }
    const { lines } = parseFileContent(content)
    const entries = parseMemoryEntries(content, scope)
      .slice()
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))
    const coveredLines = new Set<number>()
    for (const entry of entries) {
      if (hits.length >= SEARCH_HIT_LIMIT) break
      for (let index = entry.startLine; index < entry.endLine; index += 1) {
        if (coveredLines.has(index)) continue
        const line = lines[index]!
        if (!line.toLowerCase().includes(needle)) continue
        coveredLines.add(index)
        hits.push({ entry, snippet: line.trim().slice(0, 200), lineNumber: index + 1 })
        break
      }
    }
  }
  return hits
}