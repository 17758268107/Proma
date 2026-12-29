/**
 * bot_obsidian / bot_excalidraw 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/bot-documents.ts` 走 Obsidian Vault；
 * 按 D6 用户决定 #3，本地版**不接 vault 后端**，笔记/画布全部落在
 * 本地 library-store（getBotLibraryRoot 下的 notes/ 与 items/）。
 * `settings.productivityTools.obsidianEnabled` 关闭时给出明确提示不崩。
 * guide 依赖随包 Excalidraw Skill（ctx.skillPath，装配方提供），缺省提示不可用。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Type } from 'typebox'
import { getSettings } from '../../settings-service'
import { LibraryAccessRevokedError } from '../../../../types/bot/proma-library'
import type { LocalLibraryStore } from '../library-store'
import type { BotToolDefinition } from '../main-bot-session'

/** 官方 DOCUMENT_TOOLS 名单（slice L74）。 */
export const DOCUMENT_TOOLS = ['bot_obsidian', 'bot_excalidraw'] as const

const CONFLICT = '画布已被更新，请重新读取后再修改。'

const optional = Type.Optional(Type.String())
const noteArgs = Type.Object({
  action: Type.Union(['search', 'read', 'write', 'reference', 'show'].map((key) => Type.Literal(key))),
  query: optional,
  path: optional,
  content: optional,
  revision: optional,
}, { additionalProperties: false })
const canvasArgs = Type.Object({
  action: Type.Union(['guide', 'list', 'read', 'write'].map((key) => Type.Literal(key))),
  itemId: optional,
  name: optional,
  content: optional,
  revision: optional,
}, { additionalProperties: false })

const textResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} })

export interface DocumentToolsContext {
  store: LocalLibraryStore
  botId: string
  taskId?: string
  producerId?: string
  /** 写操作前的回合/权限检查（官方 ctx.check(writes)） */
  check?: (writes: boolean) => void
  /** Excalidraw 绘图 Skill 目录（含 SKILL.md），装配方提供 */
  skillPath?: string
  /** 问答车道：允许把读过的笔记选定随回答展示 */
  answerNotes?: Map<string, { relativePath: string }>
}

export function documentTools(ctx: DocumentToolsContext): BotToolDefinition[] {
  const source = ctx.producerId ? 'subagent' : 'organizer'
  const input = { source, botId: ctx.botId, ...(ctx.taskId ? { taskId: ctx.taskId } : {}), ...(ctx.producerId ? { producerId: ctx.producerId } : {}) }
  const readPaths = new Set<string>()
  const notesGate = (): void => {
    const enabled = getSettings().productivityTools.obsidianEnabled
    if (!enabled) throw new LibraryAccessRevokedError('笔记能力已关闭，请在「设置 → 效率工具」重新开启后再使用。')
  }
  return [
    {
      name: DOCUMENT_TOOLS[0],
      label: '本地笔记',
      description: '本 Bot 资料库的本地 Markdown 笔记。search 用 query 查文件名与正文，read 用相对 path 读正文和 revision。write 用 path、完整 content；新建不传 revision，更新必须传 read 返回的 revision。reference 只引用已有笔记。write/reference 自动暂存原件引用，返回 itemId 供 finish_task.files，禁止复制笔记。' + (ctx.answerNotes ? '问答只可 search、read 和 show；读完后若用户需要打开原文，用 show 和 read 返回的 path 选定随回答展示的原笔记卡片。' : 'show 仅限问答。'),
      parameters: noteArgs,
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        signal?.throwIfAborted()
        ctx.check?.(args.action !== 'search' && args.action !== 'read' && args.action !== 'show')
        notesGate()
        if (args.action === 'search') {
          const check = () => {
            signal?.throwIfAborted()
            ctx.check?.(false)
            notesGate()
          }
          const matches = await ctx.store.searchNotes(ctx.botId, String(args.query ?? ''), check)
          check()
          return textResult(matches)
        }
        if (!args.path) throw new Error('请传入笔记相对路径。')
        if (args.action === 'read') {
          const note = ctx.store.readNote(ctx.botId, String(args.path))
          if (ctx.answerNotes) readPaths.add(note.relativePath)
          return textResult({ path: note.relativePath, content: note.content, revision: note.sha256 })
        }
        if (args.action === 'show') {
          if (!ctx.answerNotes || !readPaths.has(String(args.path))) throw new Error('只能展示本次问答成功 read 返回的 path。')
          ctx.answerNotes.set(String(args.path), { relativePath: String(args.path) })
          return textResult({ selected: String(args.path) })
        }
        if (args.action === 'write' && typeof args.content === 'string') {
          ctx.store.writeNote(ctx.botId, String(args.path), args.content, typeof args.revision === 'string' ? args.revision : undefined)
        } else if (args.action !== 'reference') {
          throw new Error('需要有效的笔记操作和正文。')
        }
        const item = ctx.store.stageNote(input, String(args.path))
        return textResult({ itemId: item.id, revision: item.sha256, name: item.name })
      },
    },
    {
      name: DOCUMENT_TOOLS[1],
      label: 'Excalidraw 画布',
      description: 'guide 读取随包绘图 Skill。list 查当前 Bot 最近已交付画布，read 用 itemId 读已交付或本任务暂存的标准场景。write 用 name（如 方案.excalidraw）和 content（完整场景 JSON 字符串）暂存；修改已有图时同时传 itemId 和 read 返回的 revision，保留旧版。返回新 itemId 供 finish_task.files。',
      parameters: canvasArgs,
      async execute(_id: string, args: Record<string, any>, signal?: AbortSignal) {
        signal?.throwIfAborted()
        ctx.check?.(args.action === 'write')
        notesGate()
        if (args.action === 'guide') {
          if (!ctx.skillPath) throw new Error('画布 Skill 不可用。')
          const file = join(ctx.skillPath, 'SKILL.md')
          if (!existsSync(file)) throw new Error('画布 Skill 不可用。')
          return textResult(readFileSync(file, 'utf8'))
        }
        if (args.action === 'list') return textResult(ctx.store.listCanvases(ctx.botId))
        if (args.action === 'read' && args.itemId) return textResult(ctx.store.readCanvas(ctx.botId, String(args.itemId), ctx.taskId))
        if (args.action !== 'write' || typeof args.content !== 'string') throw new Error('请提供画布 ID 或完整场景。')
        const prior = args.itemId ? ctx.store.readCanvas(ctx.botId, String(args.itemId), ctx.taskId) : undefined
        if (prior ? !args.revision || args.revision !== prior.revision : args.revision !== undefined) throw new Error(CONFLICT)
        const item = ctx.store.stageCanvas(input, String(args.name ?? prior?.name ?? '画布'), args.content)
        return textResult({ itemId: item.id, revision: item.sha256, name: item.name })
      },
    },
  ]
}
