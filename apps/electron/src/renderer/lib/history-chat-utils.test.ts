/**
 * 历史 Chat 纯逻辑单测（BDD 风格）
 *
 * 覆盖标题搜索、归档筛选、排序、分页切片、列表预览、
 * 交给 Agent 的上下文构建与旧自定义工具迁移提示词。
 */

import { describe, expect, test } from 'bun:test'
import type { ChatMessage, ChatToolMeta, ConversationMeta } from '@proma/shared'
import {
  buildAgentContinuationContext,
  buildBulkReadHistoryPrompt,
  buildCustomToolMigrationPrompt,
  buildHistoryChatPreview,
  buildSingleHandoffPrompt,
  clampPageIndex,
  filterByArchive,
  formatConversationUpdatedAt,
  HISTORY_CHAT_ARCHIVE_OPTIONS,
  matchesTitleQuery,
  paginateConversations,
  queryHistoryChat,
  sortForHistoryChat,
  truncateForPreview,
} from './history-chat-utils'

// ===== 测试夹具 =====

function conversation(input: Partial<ConversationMeta> & { id: string; title: string }): ConversationMeta {
  return {
    id: input.id,
    title: input.title,
    createdAt: input.createdAt ?? 0,
    updatedAt: input.updatedAt ?? 0,
    pinned: input.pinned,
    archived: input.archived,
    modelId: input.modelId,
    channelId: input.channelId,
  }
}

function message(input: Partial<ChatMessage> & { id: string; role: ChatMessage['role']; content: string }): ChatMessage {
  return {
    id: input.id,
    role: input.role,
    content: input.content,
    createdAt: input.createdAt ?? 0,
  }
}

function makeList(count: number): ConversationMeta[] {
  return Array.from({ length: count }, (_, index) =>
    conversation({ id: `c-${index}`, title: `会话 ${index}`, updatedAt: index }),
  )
}

// ===== 标题搜索 =====

describe('历史 Chat 标题搜索', () => {
  test('Given 大小写混排的标题 When 用小写关键词搜索 Then 命中该会话', () => {
    expect(matchesTitleQuery('如何配置 Proma 代理', 'proma')).toBe(true)
  })

  test('Given 标题不含关键词 When 搜索 Then 不命中', () => {
    expect(matchesTitleQuery('今天的天气', '代理')).toBe(false)
  })

  test('Given 纯空白搜索词 When 搜索 Then 命中全部会话', () => {
    expect(matchesTitleQuery('任意标题', '   ')).toBe(true)
  })

  test('Given 标题带首尾空格 When 搜索中间片段 Then 仍然命中', () => {
    expect(matchesTitleQuery('  周报模板 ', '周报')).toBe(true)
  })
})

// ===== 归档筛选 =====

describe('历史 Chat 归档筛选', () => {
  const list = [
    conversation({ id: 'a', title: '活跃', archived: false }),
    conversation({ id: 'b', title: '已归档', archived: true }),
    conversation({ id: 'c', title: '旧数据缺省字段' }),
  ]

  test('Given 混合归档状态 When 选择「已归档」 Then 只返回归档会话', () => {
    expect(filterByArchive(list, 'archived').map((c) => c.id)).toEqual(['b'])
  })

  test('Given 混合归档状态 When 选择「未归档」 Then 排除归档会话且保留缺省字段数据', () => {
    expect(filterByArchive(list, 'unarchived').map((c) => c.id)).toEqual(['a', 'c'])
  })

  test('Given 混合归档状态 When 选择「全部」 Then 返回原始集合的副本', () => {
    const result = filterByArchive(list, 'all')
    expect(result).toHaveLength(3)
    expect(result).not.toBe(list)
  })
})

// ===== 排序 =====

describe('历史 Chat 排序', () => {
  test('Given 置顶与普通会话混排 When 排序 Then 置顶在前且各自按更新时间降序', () => {
    const sorted = sortForHistoryChat([
      conversation({ id: 'new', title: '新', updatedAt: 30 }),
      conversation({ id: 'pinned-old', title: '置顶旧', updatedAt: 10, pinned: true }),
      conversation({ id: 'old', title: '旧', updatedAt: 20 }),
    ])
    expect(sorted.map((c) => c.id)).toEqual(['pinned-old', 'new', 'old'])
  })
})

// ===== 分页 =====

describe('历史 Chat 分页', () => {
  test('Given 45 条会话 When 取第 0 页（每页 20） Then 返回 20 条并给出 1-20 的序号', () => {
    const page = paginateConversations(makeList(45), 0, 20)
    expect(page.items).toHaveLength(20)
    expect(page.total).toBe(45)
    expect(page.pageCount).toBe(3)
    expect(page.from).toBe(1)
    expect(page.to).toBe(20)
  })

  test('Given 45 条会话 When 取第 2 页 Then 返回剩余 5 条且序号为 41-45', () => {
    const page = paginateConversations(makeList(45), 2, 20)
    expect(page.items).toHaveLength(5)
    expect(page.from).toBe(41)
    expect(page.to).toBe(45)
  })

  test('Given 页码越界 When 分页 Then 收敛到最后一页而不是返回空数组', () => {
    const page = paginateConversations(makeList(45), 99, 20)
    expect(page.pageIndex).toBe(2)
    expect(page.items).toHaveLength(5)
  })

  test('Given 空列表 When 分页 Then 页数为 0 且区间序号为 0', () => {
    const page = paginateConversations([], 0, 20)
    expect(page.items).toEqual([])
    expect(page.pageCount).toBe(0)
    expect(page.pageIndex).toBe(0)
    expect(page.from).toBe(0)
    expect(page.to).toBe(0)
  })

  test('Given 非法页码（负数或 NaN） When 收敛 Then 回到第 0 页', () => {
    expect(clampPageIndex(-3, 5)).toBe(0)
    expect(clampPageIndex(Number.NaN, 5)).toBe(0)
    expect(clampPageIndex(1.8, 5)).toBe(1)
  })

  test('Given 每页条数非法 When 分页 Then 回退到默认 20 条', () => {
    const page = paginateConversations(makeList(25), 0, 0)
    expect(page.pageSize).toBe(20)
    expect(page.items).toHaveLength(20)
  })
})

// ===== 组合查询 =====

describe('历史 Chat 组合查询', () => {
  const list = [
    conversation({ id: '1', title: 'Agent 用法讨论', updatedAt: 100 }),
    conversation({ id: '2', title: 'Agent 部署手册', updatedAt: 200, archived: true }),
    conversation({ id: '3', title: '周报模板', updatedAt: 300 }),
  ]

  test('Given 搜索「agent」并筛选未归档 When 组合查询 Then 只命中未归档的那条', () => {
    const page = queryHistoryChat(list, { query: 'agent', archiveFilter: 'unarchived' })
    expect(page.items.map((c) => c.id)).toEqual(['1'])
    expect(page.total).toBe(1)
  })

  test('Given 搜索结果不足一页 When 请求第 3 页 Then 收敛到唯一一页', () => {
    const page = queryHistoryChat(list, { query: 'agent', pageIndex: 3 })
    expect(page.pageIndex).toBe(0)
    expect(page.items.map((c) => c.id)).toEqual(['2', '1'])
  })

  test('Given 空搜索词与全部筛选 When 组合查询 Then 返回按更新时间降序的完整列表', () => {
    const page = queryHistoryChat(list, { query: '  ', archiveFilter: 'all', pageSize: 2 })
    expect(page.items.map((c) => c.id)).toEqual(['3', '2'])
    expect(page.pageCount).toBe(2)
  })
})

// ===== 列表预览 =====

describe('历史 Chat 列表预览', () => {
  test('Given 尾部消息包含用户与助手 When 构建预览 Then 最后提问优先且带总消息数', () => {
    const preview = buildHistoryChatPreview({
      total: 12,
      messages: [
        message({ id: 'm1', role: 'assistant', content: '好的，已记录。' }),
        message({ id: 'm2', role: 'user', content: '帮我查一下北京天气' }),
      ],
    })
    expect(preview.total).toBe(12)
    expect(preview.lastUserMessage).toBe('帮我查一下北京天气')
    expect(preview.snippet).toBe('帮我查一下北京天气')
  })

  test('Given 尾部没有任何用户消息 When 构建预览 Then 退回最新一条助手正文作为副标题', () => {
    const preview = buildHistoryChatPreview({
      total: 3,
      messages: [
        message({ id: 'm1', role: 'assistant', content: '较早的回复' }),
        message({ id: 'm2', role: 'assistant', content: '这是最后一条回复' }),
      ],
    })
    expect(preview.lastUserMessage).toBeNull()
    expect(preview.snippet).toBe('这是最后一条回复')
  })

  test('Given 提问后面还有回复 When 构建预览 Then 副标题仍取最新一条用户提问', () => {
    const preview = buildHistoryChatPreview({
      total: 4,
      messages: [
        message({ id: 'm1', role: 'user', content: '帮我写一封请假邮件' }),
        message({ id: 'm2', role: 'assistant', content: '好的，请假原因是什么？' }),
      ],
    })
    expect(preview.snippet).toBe('帮我写一封请假邮件')
  })

  test('Given 多行超长提问 When 截断预览 Then 折叠空白并加省略号', () => {
    const text = '第一行\n第二行   第三行\n'.concat('补充'.repeat(200))
    const truncated = truncateForPreview(text, 20)
    expect(truncated.length).toBeLessThanOrEqual(21)
    expect(truncated).toMatch(/…$/)
    expect(truncated).not.toContain('\n')
  })

  test('Given 全空白正文 When 截断预览 Then 返回空字符串', () => {
    expect(truncateForPreview('   \n  ', 10)).toBe('')
  })
})

// ===== 交给 Agent 继续 =====

describe('交给 Agent 继续的上下文构建', () => {
  test('Given 混合角色与空正文消息 When 构建交接上下文 Then 只统计 user/assistant 有正文的消息', () => {
    const context = buildAgentContinuationContext(
      conversation({ id: 'x', title: '混合会话' }),
      [
        message({ id: 'm1', role: 'system', content: '系统提示' }),
        message({ id: 'm2', role: 'user', content: '问题一' }),
        message({ id: 'm3', role: 'assistant', content: '   ' }),
        message({ id: 'm4', role: 'assistant', content: '回答一' }),
        message({ id: 'm5', role: 'user', content: '问题二' }),
      ],
    )
    expect(context.userTurns).toBe(2)
    expect(context.assistantTurns).toBe(1)
    expect(context.migratableCount).toBe(3)
    expect(context.lastUserMessage).toBe('问题二')
    expect(context.summary).toBe('已带入 3 条历史消息（用户 2 · 助手 1）')
    expect(context.isEmpty).toBe(false)
  })

  test('Given 完全空的会话 When 构建交接上下文 Then 标记为空并提示创建空白 Agent 会话', () => {
    const context = buildAgentContinuationContext(conversation({ id: 'e', title: '空会话' }), [])
    expect(context.isEmpty).toBe(true)
    expect(context.migratableCount).toBe(0)
    expect(context.lastUserMessage).toBeNull()
    expect(context.summary).toBe('该会话没有可迁移的消息，已创建空白 Agent 会话')
  })

  test('Given 超长最后提问 When 构建交接上下文 Then 提问被折叠截断', () => {
    const context = buildAgentContinuationContext(
      conversation({ id: 'l', title: '长文本' }),
      [message({ id: 'm1', role: 'user', content: '问'.repeat(500) })],
    )
    expect(context.lastUserMessage).not.toBeNull()
    expect((context.lastUserMessage ?? '').length).toBeLessThanOrEqual(121)
    expect(context.lastUserMessage).toMatch(/…$/)
  })
})

// ===== 相对时间 =====

describe('历史 Chat 相对时间', () => {
  // 固定基准时间，避免用例依赖真实时钟；历史日期需早于该基准才会走具体日期分支
  const now = new Date(2025, 0, 1, 12, 0, 0).getTime()

  test('Given 30 秒前 When 格式化 Then 显示刚刚', () => {
    expect(formatConversationUpdatedAt(now - 30_000, now)).toBe('刚刚')
  })

  test('Given 5 分钟前 When 格式化 Then 按分钟显示', () => {
    expect(formatConversationUpdatedAt(now - 5 * 60_000, now)).toBe('5 分钟前')
  })

  test('Given 3 小时前 When 格式化 Then 按小时显示', () => {
    expect(formatConversationUpdatedAt(now - 3 * 3_600_000, now)).toBe('3 小时前')
  })

  test('Given 12 天前 When 格式化 Then 按天显示', () => {
    expect(formatConversationUpdatedAt(now - 12 * 86_400_000, now)).toBe('12 天前')
  })

  test('Given 超过 30 天的历史 When 格式化 Then 显示具体日期', () => {
    const updatedAt = new Date(2024, 2, 5, 10, 0, 0).getTime()
    expect(formatConversationUpdatedAt(updatedAt, now)).toBe('2024-03-05')
  })
})

// ===== 旧自定义工具迁移 =====

describe('旧 Chat 自定义工具迁移提示词', () => {
  const weather: ChatToolMeta = {
    id: 'weather-query',
    name: '天气查询',
    description: '按城市查询实时天气',
    category: 'custom',
    executorType: 'http',
    httpConfig: {
      urlTemplate: 'https://api.example.com/weather?city={{city}}',
      method: 'GET',
      headers: { 'X-Api-Key': 'secret' },
      resultPath: 'data.result',
    },
    params: [
      { name: 'city', type: 'string', description: '城市名', required: true },
      { name: 'unit', type: 'string', description: '单位', enum: ['c', 'f'] },
    ],
  }

  test('Given 一个 HTTP 自定义工具 When 生成迁移提示词 Then 包含标识、参数与 URL 模板', () => {
    const prompt = buildCustomToolMigrationPrompt([weather])
    expect(prompt).toContain('天气查询（weather-query）')
    expect(prompt).toContain('city (string，必填)：城市名')
    expect(prompt).toContain('unit (string)：单位（可选值：c / f）')
    expect(prompt).toContain('https://api.example.com/weather?city={{city}}')
    expect(prompt).toContain('方法：GET')
    expect(prompt).toContain('结果路径：data.result')
    expect(prompt).toContain('待迁移工具（共 1 个）')
  })

  test('Given 两个自定义工具 When 生成迁移提示词 Then 按输入顺序编号且输出稳定', () => {
    const prompt = buildCustomToolMigrationPrompt([weather, { ...weather, id: 'other', name: '另一个工具' }])
    expect(prompt).toContain('## 工具 1：天气查询')
    expect(prompt).toContain('## 工具 2：另一个工具')
    expect(prompt).toBe(buildCustomToolMigrationPrompt([weather, { ...weather, id: 'other', name: '另一个工具' }]))
  })

  test('Given 没有自定义工具 When 生成迁移提示词 Then 明确提示无待迁移工具', () => {
    const prompt = buildCustomToolMigrationPrompt([])
    expect(prompt).toContain('（当前没有待迁移的自定义工具）')
    expect(prompt).not.toContain('待迁移工具（共')
  })

  test('Given HTTP 工具带凭据请求头 When 生成迁移提示词 Then 只留键名，凭据不进提示词', () => {
    const prompt = buildCustomToolMigrationPrompt([weather])
    expect(prompt).toContain('请求头：X-Api-Key（凭据已省略，迁移时提示我在设置中补充）')
    expect(prompt).not.toContain('"secret"')
    expect(prompt).not.toContain("'secret'")
  })
})

describe('交给 Agent 的提示词（预填输入框，不自动发送）', () => {
  test('Given 批量入口 When 组装提示词 Then 引用批量索引并说明不含正文', () => {
    const prompt = buildBulkReadHistoryPrompt('/path/history-chat-bulk-index.md', 12)
    expect(prompt).toContain('/path/history-chat-bulk-index.md')
    expect(prompt).toContain('共 12 条旧对话')
    expect(prompt).toContain('不含正文')
  })

  test('Given 单条入口 When 组装提示词 Then 引用快照索引并说明安全口径', () => {
    const prompt = buildSingleHandoffPrompt('/path/history-chat-index.md', 8)
    expect(prompt).toContain('/path/history-chat-index.md')
    expect(prompt).toContain('可读消息：8 条')
    expect(prompt).toContain('未读附件正文、未复制附件')
  })
})

describe('归档筛选标签（文档口径）', () => {
  test('Given 筛选选项 When 读取标签 Then 首档为「全部记录」', () => {
    expect(HISTORY_CHAT_ARCHIVE_OPTIONS[0]?.label).toBe('全部记录')
    expect(HISTORY_CHAT_ARCHIVE_OPTIONS.map((option) => option.label)).toEqual(['全部记录', '未归档', '已归档'])
  })
})
