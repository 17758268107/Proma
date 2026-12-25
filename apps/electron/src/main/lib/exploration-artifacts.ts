/**
 * 探索分支产物推导（v0.23.32）
 *
 * 纯函数：从分支消息里提取「最终回复正文 + 分支实际写出的文件清单」，
 * 供会话管理器与 IPC 组合使用。不 import 任何 Electron 相关模块，便于单测。
 */

import type { SDKAssistantMessage, SDKMessage, SDKToolUseBlock, SDKUserMessage } from '@proma/shared'

/** 取回文本的最大长度，超过部分截断并注明。 */
export const EXPLORATION_ARTIFACT_MAX_CHARS = 8000

/** 写入类工具：分支真正产出文件的工具（与交付物卡保持同一集合）。 */
const WRITING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function getWritingToolFilePath(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName === 'NotebookEdit') {
    const fp = input.notebook_path
    return typeof fp === 'string' && fp.length > 0 ? fp : null
  }
  const fp = input.file_path ?? input.filePath ?? input.path
  return typeof fp === 'string' && fp.length > 0 ? fp : null
}

/** 收集分支成功执行的写入类工具目标路径（按出现顺序，去重）。 */
function collectWrittenPaths(messages: readonly SDKMessage[]): string[] {
  const succeeded = new Set<string>()
  for (const msg of messages) {
    if (msg.type !== 'user') continue
    const blocks = (msg as SDKUserMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type !== 'tool_result') continue
      const rb = block as { tool_use_id?: string; is_error?: boolean }
      if (rb.is_error !== true && rb.tool_use_id) succeeded.add(rb.tool_use_id)
    }
  }

  const seen = new Set<string>()
  const paths: string[] = []
  for (const msg of messages) {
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

/** 取分支最后一条非空 assistant 正文作为最终结论。 */
function extractFinalReply(messages: readonly SDKMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const msg = messages[index]
    if (!msg || msg.type !== 'assistant') continue
    const blocks = (msg as SDKAssistantMessage).message?.content
    if (!Array.isArray(blocks)) continue
    const texts: string[] = []
    for (const block of blocks) {
      if (block.type !== 'text' || !('text' in block)) continue
      const text = (block as { text: string }).text
      if (text.trim()) texts.push(text.trim())
    }
    if (texts.length > 0) return texts.join('\n\n')
  }
  return ''
}

/**
 * 从探索分支消息推导取回文本。
 * 纯函数，便于单测；不处理会话归属，只关心消息内容。
 */
export function deriveExplorationArtifacts(messages: readonly SDKMessage[]): string {
  const finalReply = extractFinalReply(messages)
  const writtenPaths = collectWrittenPaths(messages)

  const lines: string[] = []
  if (finalReply) lines.push(finalReply)
  if (writtenPaths.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('探索分支产出的文件：')
    for (const path of writtenPaths) lines.push(`- ${path}`)
  }

  let result = lines.join('\n')
  if (result.length > EXPLORATION_ARTIFACT_MAX_CHARS) {
    result = `${result.slice(0, EXPLORATION_ARTIFACT_MAX_CHARS)}\n…（分支产物内容过长，已截断）`
  }
  return result
}
