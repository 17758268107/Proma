/**
 * 历史 Chat 面板的纯逻辑
 *
 * Chat 模式退役后，历史会话统一收纳到「设置 → 历史 Chat」。
 * 这里只放不依赖 DOM 与 IPC 的纯函数：标题搜索、归档筛选、分页切片、
 * 交给 Agent 的上下文构建，以及旧自定义工具的迁移提示词生成，便于单元测试。
 */

import type { ChatMessage, ChatToolMeta, ConversationMeta } from '@proma/shared'

// ===== 常量 =====

/** 归档筛选维度 */
export type HistoryChatArchiveFilter = 'all' | 'archived' | 'unarchived'

/** 归档筛选选项（供分段控件展示，顺序即展示顺序） */
export const HISTORY_CHAT_ARCHIVE_OPTIONS: ReadonlyArray<{
  value: HistoryChatArchiveFilter
  label: string
}> = [
  { value: 'all', label: '全部记录' },
  { value: 'unarchived', label: '未归档' },
  { value: 'archived', label: '已归档' },
]

/** 每页会话数 */
export const HISTORY_CHAT_PAGE_SIZE = 20

/** 列表预览读取的尾部消息条数（用于「最后一条提问」与预览） */
export const HISTORY_CHAT_PREVIEW_LIMIT = 8

// ===== 标题搜索 =====

/** 搜索词归一化：去首尾空白 + 小写，保证中英文混排下的大小写不敏感匹配 */
function normalizeSearchText(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * 标题是否命中搜索词。
 * 空搜索词（含纯空白）命中全部会话。
 */
export function matchesTitleQuery(title: string, query: string): boolean {
  const needle = normalizeSearchText(query)
  if (!needle) return true
  return normalizeSearchText(title).includes(needle)
}

// ===== 归档筛选与排序 =====

/** 按归档状态筛选；未归档包含 archived 字段缺省（undefined）的旧数据 */
export function filterByArchive(
  conversations: readonly ConversationMeta[],
  filter: HistoryChatArchiveFilter,
): ConversationMeta[] {
  if (filter === 'all') return [...conversations]
  if (filter === 'archived') return conversations.filter((c) => c.archived === true)
  return conversations.filter((c) => c.archived !== true)
}

/**
 * 历史 Chat 的稳定排序：置顶优先，其次按更新时间降序。
 * 与侧边栏「置顶 / 对话」分组的直觉一致。
 */
export function sortForHistoryChat(conversations: readonly ConversationMeta[]): ConversationMeta[] {
  return [...conversations].sort((a, b) => {
    const pinDiff = (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0)
    if (pinDiff !== 0) return pinDiff
    return b.updatedAt - a.updatedAt
  })
}

// ===== 分页 =====

/** 一页历史 Chat 的切片结果 */
export interface HistoryChatPage {
  /** 当前页会话（已按排序规则排列） */
  items: ConversationMeta[]
  /** 当前页索引（0 基，已收敛到有效范围） */
  pageIndex: number
  /** 每页条数 */
  pageSize: number
  /** 命中筛选与搜索的会话总数 */
  total: number
  /** 总页数；空结果为 0 */
  pageCount: number
  /** 当前页首条的 1 基序号；空结果为 0 */
  from: number
  /** 当前页末条的 1 基序号；空结果为 0 */
  to: number
}

/** 把任意页码收敛到 [0, pageCount-1]；空列表收敛为 0 */
export function clampPageIndex(pageIndex: number, pageCount: number): number {
  if (!Number.isFinite(pageIndex) || pageIndex < 0) return 0
  const maxIndex = Math.max(0, pageCount - 1)
  return Math.min(Math.floor(pageIndex), maxIndex)
}

/** 对已排序的会话列表做分页切片；页码越界时自动收敛到最后一页 */
export function paginateConversations(
  sortedConversations: readonly ConversationMeta[],
  pageIndex: number,
  pageSize: number = HISTORY_CHAT_PAGE_SIZE,
): HistoryChatPage {
  const safePageSize = pageSize > 0 ? Math.floor(pageSize) : HISTORY_CHAT_PAGE_SIZE
  const total = sortedConversations.length
  const pageCount = total === 0 ? 0 : Math.ceil(total / safePageSize)
  const safeIndex = clampPageIndex(pageIndex, pageCount)
  const start = safeIndex * safePageSize
  const items = total === 0 ? [] : sortedConversations.slice(start, start + safePageSize)
  return {
    items,
    pageIndex: safeIndex,
    pageSize: safePageSize,
    total,
    pageCount,
    from: total === 0 ? 0 : start + 1,
    to: total === 0 ? 0 : start + items.length,
  }
}

/** 历史 Chat 查询条件 */
export interface HistoryChatQuery {
  /** 标题搜索词 */
  query?: string
  /** 归档筛选，默认全部 */
  archiveFilter?: HistoryChatArchiveFilter
  /** 页码（0 基），默认第 0 页 */
  pageIndex?: number
  /** 每页条数，默认 20 */
  pageSize?: number
}

/**
 * 组合查询：归档筛选 → 标题搜索 → 稳定排序 → 分页切片。
 * 面板与单测都走这一个入口，避免多处重复拼装导致行为漂移。
 */
export function queryHistoryChat(
  conversations: readonly ConversationMeta[],
  input: HistoryChatQuery = {},
): HistoryChatPage {
  const archiveFilter = input.archiveFilter ?? 'all'
  const query = input.query ?? ''
  const filtered = filterByArchive(conversations, archiveFilter)
  const searched = normalizeSearchText(query)
    ? filtered.filter((c) => matchesTitleQuery(c.title, query))
    : filtered
  return paginateConversations(sortForHistoryChat(searched), input.pageIndex ?? 0, input.pageSize ?? HISTORY_CHAT_PAGE_SIZE)
}

// ===== 列表预览（消息数 + 最后提问） =====

/** 会话的最近消息读取结果（结构上兼容 RecentMessagesResult） */
export interface RecentMessagesLike {
  messages: readonly ChatMessage[]
  total: number
}

/** 列表行的预览信息 */
export interface HistoryChatPreview {
  /** 会话总消息数（含 system，与主进程 JSONL 行数一致） */
  total: number
  /** 最后一条用户提问（已折叠空白并截断）；没有则为 null */
  lastUserMessage: string | null
  /** 行副标题：优先最后提问，否则退回到任意一条有正文的消息 */
  snippet: string | null
}

/** 折叠空白并按长度截断，超长时以省略号结尾 */
export function truncateForPreview(text: string, maxLength = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (collapsed.length <= maxLength) return collapsed
  return `${collapsed.slice(0, maxLength).trimEnd()}…`
}

/** 由「最近 N 条消息」构建列表行预览（取尾部窗口内最新一条提问/消息） */
export function buildHistoryChatPreview(result: RecentMessagesLike, maxLength = 120): HistoryChatPreview {
  let lastUserMessage: string | null = null
  let lastAny: string | null = null
  for (const message of result.messages) {
    const content = message.content.trim()
    if (!content) continue
    lastAny = truncateForPreview(content, maxLength)
    if (message.role === 'user') lastUserMessage = lastAny
  }
  return {
    total: result.total,
    lastUserMessage,
    snippet: lastUserMessage ?? lastAny,
  }
}

// ===== 交给 Agent 继续：上下文构建 =====

/** 交接给 Agent 的会话上下文 */
export interface AgentContinuationContext {
  /** 会话标题 */
  title: string
  /** 会被迁移进 Agent 会话的消息数（仅 user/assistant 且有正文，与主进程迁移规则一致） */
  migratableCount: number
  /** 用户轮次 */
  userTurns: number
  /** 助手轮次 */
  assistantTurns: number
  /** 最后一条用户提问（已截断）；没有则为 null */
  lastUserMessage: string | null
  /** 面向用户的交接摘要（用于 Toast 描述） */
  summary: string
  /** 是否没有任何可迁移内容 */
  isEmpty: boolean
}

/**
 * 构建「交给 Agent 继续」所需的上下文摘要。
 * 过滤规则与主进程 migrateChatToAgentSession 保持一致：
 * 仅 user / assistant 角色且正文非空的消息会被带入新 Agent 会话。
 */
export function buildAgentContinuationContext(
  conversation: { title: string },
  messages: readonly ChatMessage[],
): AgentContinuationContext {
  let userTurns = 0
  let assistantTurns = 0
  let lastUserMessage: string | null = null

  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    if (!message.content.trim()) continue
    if (message.role === 'user') {
      userTurns += 1
      lastUserMessage = message.content
    } else {
      assistantTurns += 1
    }
  }

  const migratableCount = userTurns + assistantTurns
  const summary = migratableCount === 0
    ? '该会话没有可迁移的消息，已创建空白 Agent 会话'
    : `已带入 ${migratableCount} 条历史消息（用户 ${userTurns} · 助手 ${assistantTurns}）`

  return {
    title: conversation.title,
    migratableCount,
    userTurns,
    assistantTurns,
    lastUserMessage: lastUserMessage === null ? null : truncateForPreview(lastUserMessage),
    summary,
    isEmpty: migratableCount === 0,
  }
}

// ===== 相对时间 =====

/** 会话更新时间的相对描述：刚刚 / N 分钟前 / N 小时前 / N 天前 / 具体日期 */
export function formatConversationUpdatedAt(updatedAt: number, now: number): string {
  const diff = Math.max(0, now - updatedAt)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  const month = 30 * day

  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.max(1, Math.floor(diff / minute))} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < month) return `${Math.floor(diff / day)} 天前`

  const date = new Date(updatedAt)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// ===== 旧自定义工具迁移 =====

/** 工具参数的一行描述 */
function describeToolParam(param: ChatToolMeta['params'][number]): string {
  const parts: string[] = [`${param.name} (${param.type}`]
  if (param.required) parts.push('，必填')
  parts.push(')')
  if (param.description) parts.push(`：${param.description}`)
  if (param.enum && param.enum.length > 0) parts.push(`（可选值：${param.enum.join(' / ')}）`)
  return `  - ${parts.join('')}`
}

/** 单个自定义工具的迁移说明块 */
function describeTool(tool: ChatToolMeta, index: number): string {
  const lines: string[] = [
    `## 工具 ${index + 1}：${tool.name}（${tool.id}）`,
    `- 描述：${tool.description || '（未填写）'}`,
  ]
  if (tool.params.length > 0) {
    lines.push('- 参数：')
    for (const param of tool.params) lines.push(describeToolParam(param))
  } else {
    lines.push('- 参数：无')
  }
  if (tool.executorType === 'http' && tool.httpConfig) {
    lines.push('- 执行方式：HTTP')
    lines.push(`  - 方法：${tool.httpConfig.method}`)
    lines.push(`  - URL 模板：${tool.httpConfig.urlTemplate}`)
    if (tool.httpConfig.headers && Object.keys(tool.httpConfig.headers).length > 0) {
      // 快照安全口径：只留请求头键名，凭据本身不进提示词（不读正文、不复制、不导出凭据）
      const headerKeys = Object.keys(tool.httpConfig.headers).join('、')
      lines.push(`  - 请求头：${headerKeys}（凭据已省略，迁移时提示我在设置中补充）`)
    }
    if (tool.httpConfig.bodyTemplate) {
      lines.push(`  - 请求体模板：${tool.httpConfig.bodyTemplate}`)
    }
    if (tool.httpConfig.resultPath) {
      lines.push(`  - 结果路径：${tool.httpConfig.resultPath}`)
    }
  } else {
    lines.push('- 执行方式：内置（builtin）')
  }
  if (tool.systemPromptAppend) {
    lines.push(`- 原系统提示词追加：${tool.systemPromptAppend}`)
  }
  return lines.join('\n')
}

/**
 * 生成「旧 Chat 自定义工具 → Agent 能力」的迁移提示词。
 * 沿用「数据迁移」面板的做法：把结构化说明复制到剪贴板，交给 Agent 会话执行，
 * 不需要新增 IPC 通道。输出确定性文本，便于单测断言。
 */
export function buildCustomToolMigrationPrompt(tools: readonly ChatToolMeta[]): string {
  const header = [
    '请帮我把下面这些 Proma 旧版 Chat 自定义工具迁移为 Agent 可用的能力。',
    '',
    '迁移要求：',
    '1. 逐个判断工具更适合实现为 Agent Skill（工作区 skills 目录）还是 MCP 工具，并说明理由。',
    '2. 完整保留参数名、类型、必填约束与描述语义；HTTP 调用方式（方法 / URL 模板 / 请求头键名 / 请求体 / 结果路径）需要还原到可执行。',
    '3. 请求头里只保留了键名，凭据本身未随快照提供；不要猜测或编造凭据，需要时提示我在设置中补充。',
    '4. 迁移完成后，说明每个工具落在哪里、如何在 Agent 会话中调用，以及旧 Chat 工具可以何时删除。',
    '',
  ]
  if (tools.length === 0) {
    return [...header, '（当前没有待迁移的自定义工具）'].join('\n')
  }
  const body = tools.map((tool, index) => describeTool(tool, index)).join('\n\n')
  return [...header, `待迁移工具（共 ${tools.length} 个）：`, '', body].join('\n')
}

// ===== 交给 Agent 的提示词（预填入输入框，由用户确认后发送） =====

/**
 * 「用 Agent 读取历史」的提示词：引用批量索引文件，让 Agent 按标题定位旧对话。
 * 不自动执行任何旧指令，只准备本机资料。
 */
export function buildBulkReadHistoryPrompt(indexPath: string, conversationCount: number): string {
  return [
    '请帮我查找并阅读本设备的历史 Chat 记录。',
    '',
    `索引文件：${indexPath}`,
    `共 ${conversationCount} 条旧对话（只含标题 / 更新时间 / 归档态，不含正文）。`,
    '',
    '要求：',
    '1. 先读索引，按标题与时间帮我定位最相关的几条旧对话。',
    '2. 需要某条对话的正文时，请告知我，我会从「设置 → 历史 Chat」把该条记录交给 Agent 生成快照。',
    '3. 整理出旧对话的主题脉络与值得保留的结论，供我决定下一步。',
    '',
  ].join('\n')
}

/**
 * 单条「用 Agent 处理」的提示词：引用快照索引文件。
 * 快照只含角色 / 正文 / 时间 / 附件名与媒体类型，原始记录未被改动。
 */
export function buildSingleHandoffPrompt(indexPath: string, messageCount: number): string {
  return [
    '请阅读这份历史 Chat 交接快照并整理要点。',
    '',
    `索引文件：${indexPath}`,
    `可读消息：${messageCount} 条（仅角色 / 正文 / 时间 / 附件名与媒体类型；未读附件正文、未复制附件）。`,
    '',
    '要求：',
    '1. 提炼对话中的关键结论、待办与未解决的问题。',
    '2. 需要继续追问或深入某一部分时，直接在当前会话提出。',
    '3. 原始 Chat 记录未被改动；需要原文细节时按索引说明处理。',
    '',
  ].join('\n')
}
