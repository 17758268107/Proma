/**
 * Bot 记忆工具（memory_read / memory_search / memory_write / memory_list）
 *
 * 博客架构描述：Bot 需要跨会话记忆系统，记住用户偏好、项目上下文和历史决策。
 * 官方 Proma Bot 有完整的记忆工具链，本地开源版补齐这一缺失。
 *
 * 设计：
 * - 记忆文件存放在 Bot 工作目录下的 memory/ 子目录（每个 Bot 独立隔离）
 * - memory_list：列出所有记忆文件及摘要
 * - memory_read：读取指定记忆文件全文
 * - memory_search：跨文件关键词检索（标题 + 内容）
 * - memory_write：写入或更新记忆文件（按标题查找，存在则更新，不存在则创建）
 *
 * 安全：所有路径解析限制在 memoryDir 内，禁止路径穿越。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve, relative, sep, dirname } from 'node:path'
import { Type } from 'typebox'
import type { BotToolDefinition } from '../main-bot-session'

/** 记忆工具宿主：提供记忆目录与会话有效性检查。 */
export interface BotMemoryHost {
  /** Bot 记忆根目录（每个 Bot 独立） */
  memoryDir: () => string
  /** 会话有效性检查（Bot 被删/窗口关闭时抛错） */
  assertActive: () => void
}

const MAX_TITLE = 120
const MAX_CONTENT = 8000
const MAX_FILES = 50

/** 安全解析记忆文件路径（禁止穿越 memoryDir）。 */
function safeMemoryPath(memoryDir: string, relativePath: string): string {
  const target = resolve(memoryDir, relativePath)
  const rel = relative(memoryDir, target)
  if (rel.startsWith('..') || rel.includes(`${sep}..`) || target === memoryDir) {
    throw new Error('路径不合法：记忆文件必须在 memory 目录内。')
  }
  return target
}

/** 列出记忆目录下所有 .md 文件。 */
function listMemoryFiles(memoryDir: string): string[] {
  if (!existsSync(memoryDir)) return []
  const results: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${name.name}` : name.name
      if (name.isDirectory()) {
        walk(join(dir, name.name), rel)
      } else if (name.name.endsWith('.md')) {
        results.push(rel)
      }
    }
  }
  walk(memoryDir, '')
  return results.sort().slice(0, MAX_FILES)
}

/** 从 Markdown 文件提取标题（首个 # 标题或文件名）。 */
function extractTitle(content: string, fileName: string): string {
  const match = content.match(/^#\s+(.+)$/m)
  return match && match[1] ? match[1].trim() : fileName.replace(/\.md$/, '')
}

/** 跨文件关键词检索（标题 + 内容全文匹配）。 */
function searchMemory(memoryDir: string, query: string, limit: number): Array<{ file: string; title: string; snippet: string }> {
  const files = listMemoryFiles(memoryDir)
  const lowerQuery = query.toLowerCase()
  const results: Array<{ file: string; title: string; snippet: string }> = []
  for (const file of files) {
    const content = readFileSync(join(memoryDir, file), 'utf8')
    const title = extractTitle(content, file)
    const lowerContent = content.toLowerCase()
    if (title.toLowerCase().includes(lowerQuery) || lowerContent.includes(lowerQuery)) {
      // 截取匹配位置前后 200 字符作为摘要
      const idx = lowerContent.indexOf(lowerQuery)
      const start = Math.max(0, idx - 100)
      const end = Math.min(content.length, idx + query.length + 200)
      const snippet = (start > 0 ? '…' : '') + content.slice(start, end).replace(/\n/g, ' ') + (end < content.length ? '…' : '')
      results.push({ file, title, snippet: snippet.slice(0, 300) })
      if (results.length >= limit) break
    }
  }
  return results
}

/** 创建四个记忆工具。 */
export function createMemoryTools(host: BotMemoryHost): BotToolDefinition[] {
  return [
    {
      name: 'memory_list',
      label: '记忆列表',
      description: '列出当前 Bot 的所有记忆文件。返回文件名和标题摘要，用于了解已记住的内容。',
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: (_id: string, _args: Record<string, any>) => {
        host.assertActive()
        const dir = host.memoryDir()
        const files = listMemoryFiles(dir)
        if (!files.length) {
          return { content: [{ type: 'text' as const, text: '暂无记忆文件。' }], details: {} }
        }
        const items = files.map((file) => {
          const content = readFileSync(join(dir, file), 'utf8')
          return `- ${file}：${extractTitle(content, file)}`
        })
        return {
          content: [{ type: 'text' as const, text: `共 ${files.length} 个记忆文件：\n${items.join('\n')}` }],
          details: { count: files.length },
        }
      },
    },
    {
      name: 'memory_read',
      label: '读取记忆',
      description: '读取指定记忆文件的完整内容。文件名不含 .md 后缀也可。',
      parameters: Type.Object({
        file: Type.String({ minLength: 1, maxLength: 200, description: '记忆文件名（如 user-preferences 或 notes/tech-stack）' }),
      }, { additionalProperties: false }),
      execute: (_id: string, args: Record<string, any>) => {
        host.assertActive()
        const dir = host.memoryDir()
        const fileName = args.file.endsWith('.md') ? args.file : `${args.file}.md`
        const filePath = safeMemoryPath(dir, fileName)
        if (!existsSync(filePath)) {
          return { content: [{ type: 'text' as const, text: `记忆文件不存在：${args.file}` }], details: {} }
        }
        const content = readFileSync(filePath, 'utf8')
        return { content: [{ type: 'text' as const, text: content }], details: { file: fileName } }
      },
    },
    {
      name: 'memory_search',
      label: '搜索记忆',
      description: '在当前 Bot 的所有记忆文件中搜索关键词。返回匹配的文件名、标题和内容摘要。',
      parameters: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 200, description: '搜索关键词' }),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20, description: '最多返回条数，默认 5' })),
      }, { additionalProperties: false }),
      execute: (_id: string, args: Record<string, any>) => {
        host.assertActive()
        const dir = host.memoryDir()
        const results = searchMemory(dir, String(args.query), args.limit ?? 5)
        if (!results.length) {
          return { content: [{ type: 'text' as const, text: `未找到与「${args.query}」相关的记忆。` }], details: {} }
        }
        const lines = results.map((r) => `- ${r.file}｜${r.title}\n  ${r.snippet}`)
        return {
          content: [{ type: 'text' as const, text: `找到 ${results.length} 条记忆：\n${lines.join('\n')}` }],
          details: { count: results.length },
        }
      },
    },
    {
      name: 'memory_write',
      label: '写入记忆',
      description: '写入或更新记忆文件。同名文件已存在时替换内容，不存在时创建。文件内容用 Markdown 格式，首行建议用 # 标题。',
      parameters: Type.Object({
        file: Type.String({ minLength: 1, maxLength: 200, description: '记忆文件名（不含 .md，如 user-preferences）' }),
        content: Type.String({ minLength: 1, maxLength: MAX_CONTENT, description: '记忆内容（Markdown 格式）' }),
      }, { additionalProperties: false }),
      execute: (_id: string, args: Record<string, any>) => {
        host.assertActive()
        const dir = host.memoryDir()
        const fileName = args.file.endsWith('.md') ? args.file : `${args.file}.md`
        const filePath = safeMemoryPath(dir, fileName)
        // 确保目录存在
        const fileDir = dirname(filePath)
        if (!existsSync(fileDir)) mkdirSync(fileDir, { recursive: true })
        writeFileSync(filePath, String(args.content), 'utf8')
        return {
          content: [{ type: 'text' as const, text: `已保存记忆：${fileName}` }],
          details: { file: fileName, size: String(args.content).length },
        }
      },
    },
  ]
}
