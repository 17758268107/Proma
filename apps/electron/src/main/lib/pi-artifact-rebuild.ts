/**
 * 从 Proma JSONL 重建 Pi session artifact
 *
 * 背景：Pi 的 session artifact 是回退/分叉的事实源。旧数据盘被清理（例如整个
 * `C:\Users\<user>\.proma` 被删）后，索引里的 `piSessionFile` 指向已不存在的文件，
 * 回退/分叉只能报「未找到 Pi session artifact」，而且因为没有 entry 映射，
 * 连「尚无 entry ID 映射」也一并命中，会话彻底失去回退能力。
 *
 * Proma 自己的 JSONL 保存的是完整 SDKMessage 流，足以把 Pi tree 重新写出来：
 * Pi 的 `toolCall.id` 与 Proma 的 `tool_use.id` 是同一个 provider 下发 ID（原样透传），
 * toolResult 用 `toolCallId` 回指，因此重写后的 tree 仍然自洽。用 SessionManager 逐条
 * append，Pi 自己生成的 entry id 与 Proma assistant uuid 天然一一对应，顺带把全量映射补回来。
 *
 * 取舍：
 * - thinking 块会丢弃。Proma 侧没有保留 provider 的 thinkingSignature，把无签名的思考块
 *   回灌给 provider 会直接被拒；丢弃只损失历史推理文本，不影响续跑。
 * - 任何校验不通过都删除刚写出的文件并抛错，由调用方保留原报错，绝不留下可疑 artifact。
 */

import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import { getSdkConfigDir } from './config-paths'

/** Pi session artifact 与 Proma JSONL 重建结果的对应关系。 */
export interface RebuiltPiSessionArtifact {
  /** 新写出的 Pi session 文件 */
  sessionFile: string
  /** 新 Pi session id（后续 resume 用） */
  sessionId: string
  /** Proma assistant uuid → 新 Pi entry id 的全量映射 */
  bindings: Record<string, string>
  /** 写入的 Pi entry 总数 */
  entryCount: number
}

/** 重建结果所在目录：与运行时读写的 sessions/ 完全一致。 */
export function piSessionDir(): string {
  return join(getSdkConfigDir(), 'sessions')
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** SDK 的 stop_reason 直接来自 Pi 的 stopReason；未知值统一按 stop 收。 */
function toPiStopReason(value: unknown): string {
  const allowed = ['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred']
  return typeof value === 'string' && allowed.includes(value) ? value : 'stop'
}

/** SDK tool_result.content 形状多变（string / blocks / 任意对象），统一成 Pi 的 text|image 块。 */
function toPiToolResultContent(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [{ type: 'text', text: '' }]
  }
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) return [{ type: 'text', text: '' }]
    try {
      return [{ type: 'text', text: JSON.stringify(content) }]
    } catch {
      return [{ type: 'text', text: String(content) }]
    }
  }
  const blocks: Array<Record<string, unknown>> = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      const data = typeof block.data === 'string'
        ? block.data
        : (block.source as Record<string, unknown> | undefined)?.data
      const mimeType = typeof block.mimeType === 'string'
        ? block.mimeType
        : (block.source as Record<string, unknown> | undefined)?.media_type
      if (typeof data === 'string' && typeof mimeType === 'string') blocks.push({ type: 'image', data, mimeType })
    } else {
      try {
        blocks.push({ type: 'text', text: JSON.stringify(block) })
      } catch { /* 无法序列化的块直接丢弃 */ }
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: string } =>
      !!block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text'
      && typeof (block as Record<string, unknown>).text === 'string')
    .map((block) => block.text)
    .join('')
}

/** 一条 Proma SDKMessage 转成 Pi Message；不可重建的类型返回 null。 */
export function convertSDKMessageToPi(
  message: SDKMessage,
  toolNameByCallId: Map<string, string>,
): Record<string, unknown> | null {
  const record = message as Record<string, unknown>
  if (record._partial === true) return null
  const type = record.type
  if (type !== 'user' && type !== 'assistant') return null

  const content = (record.message as Record<string, unknown> | undefined)?.content
  const timestamp = Date.now()

  if (type === 'assistant') {
    const blocks = Array.isArray(content) ? content : []
    const piBlocks: Array<Record<string, unknown>> = []
    for (const raw of blocks) {
      if (!raw || typeof raw !== 'object') continue
      const block = raw as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string') {
        piBlocks.push({ type: 'text', text: block.text })
      } else if (block.type === 'tool_use') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string') continue
        const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input as Record<string, unknown>
          : {}
        toolNameByCallId.set(block.id, block.name)
        piBlocks.push({ type: 'toolCall', id: block.id, name: block.name, arguments: jsonSafe(input) })
      }
      // thinking 块有意丢弃：Proma 未保留 thinkingSignature，回灌会被 provider 拒绝。
    }
    if (piBlocks.length === 0) return null
    const model = (record.message as Record<string, unknown> | undefined)?.model
    return {
      role: 'assistant',
      content: piBlocks,
      api: 'unknown',
      provider: 'unknown',
      model: typeof model === 'string' ? model : 'unknown',
      usage: emptyUsage(),
      stopReason: toPiStopReason((record.message as Record<string, unknown> | undefined)?.stop_reason),
      timestamp,
    }
  }

  // user：tool_result → Pi toolResult，其余 → Pi user text。
  const blocks = Array.isArray(content) ? content : []
  const toolResult = blocks.find((block) =>
    !!block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_result') as
    Record<string, unknown> | undefined
  if (toolResult) {
    const toolCallId = typeof toolResult.tool_use_id === 'string' ? toolResult.tool_use_id : ''
    if (!toolCallId) return null
    return {
      role: 'toolResult',
      toolCallId,
      toolName: toolNameByCallId.get(toolCallId) ?? 'tool',
      content: toPiToolResultContent(toolResult.content),
      isError: toolResult.is_error === true,
      timestamp,
    }
  }

  const text = textOf(content)
  if (!text.trim()) return null
  return { role: 'user', content: [{ type: 'text', text }], timestamp }
}

/** Pi 的 arguments 要求纯 JSON；函数/undefined 等值直接剔除。 */
function jsonSafe(input: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(input)) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * 把 Proma JSONL 里的 SDKMessage 流写成一个新的 Pi session artifact。
 *
 * 校验通过才返回；任何不一致都会删除刚生成的文件并抛错。
 */
export async function rebuildPiSessionArtifact(params: {
  /** Proma 会话 JSONL 路径 */
  messagesPath: string
  /** 新 artifact 的 cwd（写入 header，与运行时 resolveAgentCwd 一致） */
  cwd: string
  /** 日志定位用 */
  label?: string
}): Promise<RebuiltPiSessionArtifact> {
  const { messagesPath, cwd, label = messagesPath } = params
  const lines = readFileSync(messagesPath, 'utf-8').split('\n').filter((line) => line.trim())
  const messages: SDKMessage[] = []
  for (const line of lines) {
    try {
      messages.push(JSON.parse(line) as SDKMessage)
    } catch {
      // 单行损坏不影响重建：与展示侧的容错口径一致，跳过后仍然可回退。
      console.warn(`[Pi artifact 重建] 跳过损坏行 (${label})`)
    }
  }

  const sdk = await import('@earendil-works/pi-coding-agent')
  if (typeof sdk.SessionManager?.create !== 'function' || typeof sdk.SessionManager?.open !== 'function') {
    throw new Error('Pi artifact 重建失败：@earendil-works/pi-coding-agent 未导出可用的 SessionManager')
  }
  const sessionDir = piSessionDir()
  const manager = sdk.SessionManager.create(cwd, sessionDir)
  const bindings: Record<string, string> = {}
  const toolNameByCallId = new Map<string, string>()
  let lastUserText: string | null = null
  let appended = 0

  for (const message of messages) {
    const record = message as Record<string, unknown>
    const piMessage = convertSDKMessageToPi(message, toolNameByCallId)
    if (!piMessage) continue
    // Proma 会为同一次提问同时写自己的 user 消息和 Pi 的 user 投影，重复文本只保留一条。
    if (piMessage.role === 'user') {
      const text = textOf(piMessage.content)
      if (text === lastUserText) continue
      lastUserText = text
    }
    const entryId = manager.appendMessage(piMessage as never)
    appended += 1
    if (piMessage.role === 'assistant' && typeof record.uuid === 'string') {
      bindings[record.uuid] = entryId
    }
  }

  const sessionFile = manager.getSessionFile()
  if (!sessionFile || !existsSync(sessionFile)) {
    throw new Error('Pi artifact 重建失败：没有生成 session 文件')
  }

  try {
    validateRebuiltArtifact({ sessionFile, cwd, sessionDir, bindings, entryCount: appended, sdk })
  } catch (error) {
    try { unlinkSync(sessionFile) } catch { /* 保留校验错误 */ }
    throw error
  }

  return {
    sessionFile,
    sessionId: manager.getSessionId(),
    bindings,
    entryCount: appended,
  }
}

/** 复验：重开后 entry 数一致、每个映射都能解析成 assistant entry、上下文可正常构建。 */
function validateRebuiltArtifact(params: {
  sessionFile: string
  cwd: string
  sessionDir: string
  bindings: Record<string, string>
  entryCount: number
  sdk: typeof import('@earendil-works/pi-coding-agent')
}): void {
  // 复用调用方已经解析到的模块实例：该包只导出 ESM 条件，二次 require 解析不到。
  const manager = params.sdk.SessionManager.open(params.sessionFile, params.sessionDir, params.cwd)
  const entries = manager.getEntries()
  if (entries.length !== params.entryCount) {
    throw new Error(`Pi artifact 重建校验失败：entry 数不一致（写入 ${params.entryCount}，重开 ${entries.length}）`)
  }
  for (const [uuid, entryId] of Object.entries(params.bindings)) {
    const entry = manager.getEntry(entryId)
    if (!entry || entry.type !== 'message' || entry.message.role !== 'assistant') {
      throw new Error(`Pi artifact 重建校验失败：uuid=${uuid} 的 entry ${entryId} 无法解析为 assistant entry`)
    }
  }
  const context = manager.buildSessionContext()
  const assistantInContext = context.messages.filter((message) => message.role === 'assistant').length
  if (assistantInContext < Object.keys(params.bindings).length) {
    throw new Error(`Pi artifact 重建校验失败：上下文里的 assistant 数（${assistantInContext}）少于映射数（${Object.keys(params.bindings).length}）`)
  }
}
