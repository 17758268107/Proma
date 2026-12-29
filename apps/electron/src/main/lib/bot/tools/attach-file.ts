/**
 * attach_file 工具（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/tools/attach-file.ts` 逐行反推：把工作目录里的
 * 文件复制进资料库（attach），main 会话交付即出现在对话里。本地差异：官方对
 * HTML 有 html-package 离线包校验（D7 模块，本阶段禁止 import），本地先按
 * 普通文件入库；描述里的 HTML 打包规则保留为提示词，TODO(D7) 接 html-package。
 */

import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { LocalLibraryStore } from '../library-store'
import type { BotToolDefinition } from '../main-bot-session'

/** 工具名（slice L98）。 */
export const ATTACH_FILE_TOOL_NAME = 'attach_file'

function toolResult(text: string, terminate = false): { content: Array<{ type: 'text'; text: string }>; details: Record<string, never>; terminate?: true } {
  return { content: [{ type: 'text', text }], details: {}, ...(terminate ? { terminate: true } : {}) }
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function containedIn(target: string, dir: string): boolean {
  const rel = relative(dir, target)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

function resolveAllowed(rawPath: string, allowedDirs: string[]): string | null {
  if (!rawPath || typeof rawPath !== 'string') return null
  const candidates = isAbsolute(rawPath) ? [rawPath] : allowedDirs.map((dir) => join(dir, rawPath))
  let missing: string | undefined
  for (const candidate of candidates) {
    const abs = resolve(candidate)
    for (const dir of allowedDirs) {
      if (!containedIn(abs, resolve(dir))) continue
      if (!existsSync(abs)) {
        missing ??= abs
        continue
      }
      if (containedIn(realOrResolved(abs), realOrResolved(dir))) return abs
    }
  }
  return missing ?? null
}

export interface AttachFileToolOptions {
  botId: string
  /** 'main' | 'organizer' | 执行者 id 语境（slice source） */
  source: string
  taskId?: string
  producerId?: string
  /** 交付上下文（D8 传入回合 delivery 对象；attach 内随 status 落库） */
  delivery?: unknown
  deliverImmediately?: boolean
  allowedDirs: () => string[]
  /** 本轮用户附件短 ID 列表；main 会话原样发回时直接复用原条目 */
  userAttachmentIds?: string[]
  store: LocalLibraryStore
}

export function createAttachFileTool(opts: AttachFileToolOptions): BotToolDefinition {
  return {
    name: ATTACH_FILE_TOOL_NAME,
    label: '发文件给用户',
    description: `把工作目录里的文件发给用户，它会出现在对话里并保存到资料库。
适合：截图、生成的图片、文档、HTML、PDF、md、CSV 等用户需要看到的东西。
HTML 交互预览离线运行：单文件 ≤20 MiB；多文件请把根目录 index.html 和所需相对路径资源（CSS/JS、图片、字体、CSV/JSON）一起打成 .html.zip 再交付，最多 256 项，压缩前后均 ≤50 MiB，CSS/JS/CSV/JSON 各 ≤5 MiB。不读取同目录或另附的文件。
不适合：脚本、临时文件、日志、中间产物。
${opts.userAttachmentIds?.length ? '用户要原样发回本轮附件时，直接把该附件的 lib_ 短 ID 作为 path，不需要另存或交办。' : ''}
同一个 title 再次调用会生成新版本，不会出现两个同名文件。`,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: opts.userAttachmentIds?.length
            ? '工作目录内的文件路径（可用相对路径），或本轮用户附件的短 ID。'
            : '文件在你工作目录里的路径，绝对或相对都行。',
        },
        title: {
          type: 'string',
          description: '用户看到的文件标题（可选，不填就用文件名）。',
        },
        description: {
          type: 'string',
          description: '资料库里的一句话说明确（可选）。',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(_id: string, args: { path?: string; title?: string; description?: string }) {
      const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
      if (!rawPath) return toolResult('path 不能为空。')
      const allowedDirs = opts.allowedDirs()
      const original = opts.source === 'main' && opts.userAttachmentIds?.includes(rawPath) ? opts.store.get(opts.botId, rawPath) : undefined
      const resolvedPath = original?.source === 'user' && original.status === 'delivered' && !original.deletedAt
        ? opts.store.itemPath(opts.botId, original)
        : resolveAllowed(rawPath, allowedDirs)
      if (!resolvedPath) return toolResult(`路径不在允许目录内：${rawPath}`)
      if (!existsSync(resolvedPath)) return toolResult(`文件不存在：${resolvedPath}`)
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined
      const description = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : undefined
      try {
        const item = opts.store.attach({
          srcPath: resolvedPath,
          botId: opts.botId,
          source: opts.source,
          taskId: opts.taskId,
          producerId: opts.producerId,
          title,
          description,
          status: opts.deliverImmediately ? 'delivered' : 'staged',
        })
        void opts.delivery
        const hint = opts.deliverImmediately
          ? `已交付给用户：${item.title}（${item.id}）`
          : `已暂存，等汇报时确认后交付：${item.title}（${item.id}）`
        return toolResult(hint)
      } catch (error) {
        return toolResult(error instanceof Error ? error.message : '文件存入资料库失败。')
      }
    },
  }
}
