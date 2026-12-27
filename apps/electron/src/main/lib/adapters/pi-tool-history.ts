/**
 * 历史长输出分页回查（0.25.62 差集 · D9 补全）
 *
 * 会话历史里较早的长工具结果（>= 1500 tokens）会把上下文撑爆。本模块在不改写
 * 磁盘 artifact 的前提下，在每次请求前把旧的 toolResult 投影为「头 + 尾 + 提示」
 * 的精简预览，并注册只读的 RecallToolOutput 工具，让模型按 ref + page 回查原文。
 *
 * 对齐官方 src/main/lib/adapters/pi-tool-history.ts 的行为：
 * - 只精简最近 8 条 toolResult 之外的、且未重复 toolCallId 的长文本结果；
 * - 预算 = min(96k, contextWindow / 4)，总 token 不超预算时不做任何处理；
 * - 原文摘要 ref = sha256(原文, utf16le) 前 24 位；每页 8000 字符。
 */

import { createHash } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ToolResultMessage } from '@earendil-works/pi-ai'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const RECENT_RESULTS = 8
const MIN_RESULT_TOKENS = 1500
const MAX_HISTORY_TOKENS = 96_000
const PAGE_CHARS = 8_000

/** 精简预览保留的头/尾 token 预算（对齐官方 buildToolOutputPreview 调用参数）。 */
const PREVIEW_HEAD_TOKENS = 256
const PREVIEW_TAIL_TOKENS = 128

/** 预览断行对齐窗口；避免把一行从中间切开。 */
const LINE_SNAP_CHARS = 400
/** 默认预览预算，与官方 pi-tool-output-spill 的常量保持一致。 */
const TOOL_OUTPUT_HEAD_TOKENS = 7000
const TOOL_OUTPUT_TAIL_TOKENS = 3000

type DefineTool = typeof import('@earendil-works/pi-coding-agent')['defineTool']

function charTokens(code: number): number {
  if ((code >= 12288 && code <= 40959) || (code >= 44032 && code <= 55215) || (code >= 65280 && code <= 65519)) return 1
  if (code >= 55296 && code <= 57343) return 0.5
  return 0.25
}

function isHighSurrogate(code: number): boolean {
  return code >= 55296 && code <= 56319
}

function isLowSurrogate(code: number): boolean {
  return code >= 56320 && code <= 57343
}

export function estimateTextTokens(text: string): number {
  let total = 0
  for (let index = 0; index < text.length; index += 1) total += charTokens(text.charCodeAt(index))
  return Math.ceil(total)
}

function headLength(text: string, budget: number): number {
  let total = 0
  for (let index = 0; index < text.length; index += 1) {
    total += charTokens(text.charCodeAt(index))
    if (total > budget) return index
  }
  return text.length
}

function tailStart(text: string, budget: number): number {
  let total = 0
  for (let index = text.length - 1; index >= 0; index -= 1) {
    total += charTokens(text.charCodeAt(index))
    if (total > budget) return index + 1
  }
  return 0
}

function snapHeadToLine(text: string, end: number): number {
  const newline = text.lastIndexOf('\n', end)
  if (newline > 0 && end - newline <= LINE_SNAP_CHARS) return newline + 1
  return end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end
}

function snapTailToLine(text: string, start: number): number {
  const newline = text.indexOf('\n', start)
  if (newline >= 0 && newline - start <= LINE_SNAP_CHARS) return newline + 1
  return start < text.length && isLowSurrogate(text.charCodeAt(start)) ? start + 1 : start
}

export function buildToolOutputPreview(
  text: string,
  headTokens = TOOL_OUTPUT_HEAD_TOKENS,
  tailTokens = TOOL_OUTPUT_TAIL_TOKENS,
): { head: string; tail: string; omittedChars: number } {
  const headEnd = snapHeadToLine(text, headLength(text, headTokens))
  const tailBegin = Math.max(headEnd, snapTailToLine(text, tailStart(text, tailTokens)))
  return {
    head: text.slice(0, headEnd),
    tail: text.slice(tailBegin),
    omittedChars: tailBegin - headEnd,
  }
}

function fullText(source: ToolResultMessage): string {
  return source.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n')
}

function sameResult(source: ToolResultMessage, current: ToolResultMessage): boolean {
  if (source === current) return true
  if (
    source.timestamp !== current.timestamp
    || source.toolName !== current.toolName
    || source.content.length !== current.content.length
  ) {
    return false
  }
  return current.content.every((block, index) => {
    const prior = source.content[index]
    return block.type === 'text' && prior?.type === 'text' && block.text === prior.text
  })
}

/** 按 code unit 偏移切片时避免从代理对中间切开。 */
function cut(text: string, offset: number): number {
  if (offset >= text.length) return text.length
  const code = text.charCodeAt(offset)
  return isLowSurrogate(code) ? offset - 1 : offset
}

export interface ToolHistoryPlan {
  /** 只读分页回查工具；需随会话固定工具一起注册。 */
  tool: ToolDefinition
  /** 在每次请求前把历史 toolResult 投影为精简预览；原文仍留在会话 artifact 中。 */
  project(messages: AgentMessage[]): AgentMessage[]
}

/**
 * 规划历史工具结果的精简方案。无需精简（结果太少 / 未超预算 / 无可精简候选）时返回 undefined。
 */
export function planToolHistory(
  sdk: { defineTool: DefineTool },
  history: readonly AgentMessage[],
  contextWindow: number,
): ToolHistoryPlan | undefined {
  const results = history.filter((message): message is ToolResultMessage => message.role === 'toolResult')
  if (results.length <= RECENT_RESULTS) return undefined
  const budget = Math.min(MAX_HISTORY_TOKENS, Math.floor(contextWindow / 4))
  if (!(budget > 0)) return undefined

  const ids = new Map<string, number>()
  const candidates: Array<{ source: ToolResultMessage; tokens: number }> = []
  let total = 0
  for (const [index, source] of results.entries()) {
    ids.set(source.toolCallId, (ids.get(source.toolCallId) ?? 0) + 1)
    if (
      source.isError
      || !Array.isArray(source.content)
      || !source.content.length
      || source.content.some((block) => (block as { type?: string } | undefined)?.type !== 'text' || typeof (block as { text?: unknown }).text !== 'string')
    ) {
      continue
    }
    const tokens = source.content.reduce(
      (sum, block) => sum + (block.type === 'text' ? estimateTextTokens(block.text) : 0),
      0,
    )
    total += tokens
    if (index < results.length - RECENT_RESULTS && tokens >= MIN_RESULT_TOKENS) {
      candidates.push({ source, tokens })
    }
  }
  if (total <= budget) return undefined

  const batch = Math.ceil(budget / 4)
  let remaining = Math.ceil((total - budget) / batch) * batch
  const previews = new Map<string, { source: ToolResultMessage; ref: string; text: string }>()
  for (const { source, tokens } of candidates) {
    if (remaining <= 0) break
    // 同一 toolCallId 出现多次时无法只靠 ref 唯一定位，跳过。
    if (!source.toolCallId || ids.get(source.toolCallId) !== 1) continue
    const original = fullText(source)
    const { head, tail } = buildToolOutputPreview(original, PREVIEW_HEAD_TOKENS, PREVIEW_TAIL_TOKENS)
    const ref = createHash('sha256').update(original, 'utf16le').digest('hex').slice(0, 24)
    const pages = Math.ceil(original.length / PAGE_CHARS)
    const text = `${head}

[旧工具结果已精简。需要原文时用 RecallToolOutput，ref=${ref}，page=1..${pages}，不要重复执行原操作。]

${tail}`
    const savings = tokens - estimateTextTokens(text)
    if (savings <= 0) continue
    remaining -= savings
    previews.set(source.toolCallId, { source, ref, text })
  }
  if (!previews.size) return undefined

  /** 本次投影中实际可见的 ref → 原文来源（只有出现在当前上下文里的 ref 才可回查）。 */
  const visible = new Map<string, ToolResultMessage>()

  const tool = sdk.defineTool({
    name: 'RecallToolOutput',
    label: '查看历史工具结果',
    description: '按精简提示中的 ref 分页读取当前会话的历史文本结果。只读，不重新运行工具。',
    parameters: Type.Object({
      ref: Type.String(),
      page: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_id, { ref, page = 1 }) {
      const source = visible.get(ref)
      if (!source) throw new Error('该结果不在当前会话上下文中，请检查精简提示里的 ref。')
      const original = fullText(source)
      const pages = Math.ceil(original.length / PAGE_CHARS)
      if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new Error(`页码应为 1 至 ${pages}。`)
      const text = original.slice(cut(original, (page - 1) * PAGE_CHARS), cut(original, page * PAGE_CHARS))
      return {
        content: [{ type: 'text' as const, text }],
        details: { page, pages, nextPage: page < pages ? page + 1 : null },
      }
    },
  })

  return {
    tool,
    project(messages) {
      visible.clear()
      return messages.map((message) => {
        if (message.role !== 'toolResult' || message.isError) return message
        const preview = previews.get(message.toolCallId)
        if (!preview) return message
        const { source, text, ref } = preview
        if (!sameResult(source, message)) return message
        visible.set(ref, source)
        return { ...message, content: [{ type: 'text' as const, text }] }
      })
    },
  }
}
