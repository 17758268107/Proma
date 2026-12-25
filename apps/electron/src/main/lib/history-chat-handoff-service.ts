/**
 * 历史 Chat 交接服务（官方文档 /docs/settings-legacy-chat 对齐）
 *
 * 交给 Agent 的是「快照 + 索引」，不是把旧消息直接写进会话：
 * - 快照只含角色、正文、时间和附件的名称与媒体类型——不读附件正文、不复制附件、也不导出原路径；
 * - 快照与索引写入该 Agent 会话自己的工作台目录，入口是一个索引文件；
 * - 批量索引只列元信息（标题 / 时间 / 归档态），不含正文。
 *
 * 原始 Chat 记录全程只读，不做任何改动。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatMessage, FileAttachment } from '@proma/shared'
import { getAgentSessionMeta, resolveAgentWorkbenchDir } from './agent-session-manager'
import { getAgentWorkspace } from './agent-workspace-manager'
import { getConversationMessages, listConversations } from './conversation-manager'
import { writeJsonFileAtomic } from './safe-file'

/** 快照中的附件信息：只有名称与媒体类型（绝不读正文、不复制、不导出路径） */
export interface HistoryChatAttachmentRef {
  name: string
  mediaType: string
}

/** 单条消息快照 */
export interface HistoryChatSnapshotMessage {
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  attachments: HistoryChatAttachmentRef[]
}

/** 一条旧对话的交接快照 */
export interface HistoryChatSnapshot {
  conversationId: string
  title: string
  messages: HistoryChatSnapshotMessage[]
}

/** 交接准备结果 */
export interface HistoryChatHandoffResult {
  /** 索引文件绝对路径（Markdown，入口） */
  indexPath: string
  /** 写入的条目数（消息数或对话数） */
  messageCount: number
}

/** 附件承载字段（FileAttachment 的安全子集：原始文件名 + MIME 类型） */
type AttachmentRef = Pick<FileAttachment, 'filename' | 'mediaType'>

/** 批量索引用：旧对话元信息 */
export interface HistoryChatIndexEntryInput {
  id: string
  title: string
  updatedAt: number
  archived?: boolean
}

/** 索引条目（纯函数输出） */
export interface HistoryChatIndexEntry {
  conversationId: string
  title: string
  updatedAt: number
  archived: boolean
}

/**
 * 把原始 Chat 消息过滤为安全快照（纯函数）：
 * 仅 user/assistant 且正文非空；附件只留名称与媒体类型。
 */
export function buildHistoryChatSnapshot(
  conversationId: string,
  title: string,
  messages: readonly ChatMessage[],
): HistoryChatSnapshot {
  const snapshot: HistoryChatSnapshotMessage[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const content = message.content.trim()
    if (!content) continue
    const attachments: HistoryChatAttachmentRef[] = []
    const rawAttachments = message.attachments
    if (Array.isArray(rawAttachments)) {
      for (const attachment of rawAttachments) {
        if (!attachment || !attachment.filename) continue
        attachments.push({
          name: attachment.filename,
          mediaType: attachment.mediaType || 'application/octet-stream',
        })
      }
    }
    snapshot.push({
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      attachments,
    })
  }
  return { conversationId, title, messages: snapshot }
}

/**
 * 批量索引条目（纯函数）：「用 Agent 读取历史」入口，只列元信息。
 */
export function buildHistoryChatIndexEntries(
  conversations: readonly HistoryChatIndexEntryInput[],
): HistoryChatIndexEntry[] {
  return conversations.map((conversation) => ({
    conversationId: conversation.id,
    title: conversation.title.trim() || '未命名对话',
    updatedAt: conversation.updatedAt,
    archived: conversation.archived === true,
  }))
}

/** 索引 Markdown 正文（纯函数，便于测试） */
export function renderHistoryChatIndexMarkdown(entries: readonly HistoryChatIndexEntry[]): string {
  if (entries.length === 0) return '# 历史 Chat 索引\n\n此设备暂无历史 Chat 记录。\n'
  const lines = [
    '# 历史 Chat 索引',
    '',
    `共 ${entries.length} 条旧对话（按更新时间降序）。需要阅读某条对话的正文时，`,
    '请再次从「设置 → 历史 Chat」把该条记录交给 Agent，会生成对应快照。',
    '',
    '| # | 标题 | 更新时间 | 已归档 |',
    '|---|------|----------|--------|',
  ]
  const sorted = [...entries].sort((a, b) => b.updatedAt - a.updatedAt)
  sorted.forEach((entry, index) => {
    const date = new Date(entry.updatedAt)
    const pad = (value: number): string => String(value).padStart(2, '0')
    const when = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    lines.push(`| ${index + 1} | ${entry.title.replace(/\|/g, '\\|')} | ${when} | ${entry.archived ? '是' : '否'} |`)
  })
  return `${lines.join('\n')}\n`
}

/** 单条快照文件的文件名（conversationId 安全化） */
function snapshotFileName(conversationId: string): string {
  return `history-chat-${conversationId.replace(/[^a-zA-Z0-9_-]/g, '')}.json`
}

/**
 * 准备单条历史 Chat 的交接：写快照 + 索引到该会话工作台目录。
 * 原始记录只读；返回索引文件路径供提示词引用。
 */
export function prepareHistoryChatHandoff(
  conversationId: string,
  agentSessionId: string,
): HistoryChatHandoffResult {
  const meta = getAgentSessionMeta(agentSessionId)
  if (!meta) throw new Error(`Agent 会话不存在: ${agentSessionId}`)
  const workspace = meta.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined
  const workbenchDir = resolveAgentWorkbenchDir(workspace, agentSessionId)
  if (!workbenchDir) throw new Error('该 Agent 会话没有可用的工作台目录')

  let title = ''
  try {
    title = listConversations().find((conversation) => conversation.id === conversationId)?.title ?? ''
  } catch (error) {
    console.error('[历史 Chat] 读取对话列表失败:', error)
  }
  const messages = getConversationMessages(conversationId)
  const snapshot = buildHistoryChatSnapshot(conversationId, title, messages)

  const handoffDir = join(workbenchDir, 'handoff')
  if (!existsSync(handoffDir)) mkdirSync(handoffDir, { recursive: true })

  // 快照 JSON（原子写）
  writeJsonFileAtomic(join(handoffDir, snapshotFileName(conversationId)), snapshot)

  // 索引 Markdown：本次交接的快照入口
  const indexMarkdown = [
    '# 历史 Chat 交接索引',
    '',
    `本索引对应旧对话「${snapshot.title || '未命名对话'}」（ID: \`${conversationId}\`）。`,
    '',
    `- 快照文件：\`${snapshotFileName(conversationId)}\``,
    `- 可读消息：${snapshot.messages.length} 条（仅角色 / 正文 / 时间 / 附件名与媒体类型）`,
    '',
    '## 说明',
    '',
    '- 快照由「设置 → 历史 Chat · 用 Agent 处理」生成，原始记录未被改动。',
    '- 请阅读快照后整理要点；需要继续追问时，直接在当前会话提出即可。',
    '',
  ].join('\n')
  const indexPath = join(handoffDir, 'history-chat-index.md')
  writeFileSync(indexPath, indexMarkdown, 'utf-8')

  return { indexPath, messageCount: snapshot.messages.length }
}

/** 批量索引：写全部旧对话的元信息索引（「用 Agent 读取历史」入口，不含正文） */
export function prepareHistoryChatBulkIndex(agentSessionId: string): HistoryChatHandoffResult {
  const meta = getAgentSessionMeta(agentSessionId)
  if (!meta) throw new Error(`Agent 会话不存在: ${agentSessionId}`)
  const workspace = meta.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined
  const workbenchDir = resolveAgentWorkbenchDir(workspace, agentSessionId)
  if (!workbenchDir) throw new Error('该 Agent 会话没有可用的工作台目录')

  let conversations: HistoryChatIndexEntryInput[] = []
  try {
    conversations = listConversations() as unknown as HistoryChatIndexEntryInput[]
  } catch (error) {
    console.error('[历史 Chat] 读取对话列表失败:', error)
    conversations = []
  }
  const entries = buildHistoryChatIndexEntries(conversations)

  const handoffDir = join(workbenchDir, 'handoff')
  if (!existsSync(handoffDir)) mkdirSync(handoffDir, { recursive: true })

  const indexPath = join(handoffDir, 'history-chat-bulk-index.md')
  writeFileSync(indexPath, renderHistoryChatIndexMarkdown(entries), 'utf-8')
  return { indexPath, messageCount: entries.length }
}
