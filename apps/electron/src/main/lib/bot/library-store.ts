/**
 * Bot 资料库本地目录版（Stage D 强行移植 · D6 工具层）
 *
 * 官方 slice `src/main/lib/bot/library-store.ts` 把条目写进 Obsidian Vault；
 * 按 D6 用户决定，本地版用**目录文件存储**替代 vault：
 *   <libraryRoot>/            = getBotLibraryRoot(ownerId, botId) 派生的每 Bot 根目录
 *     index.jsonl    追加式条目记录（每行一条 PromaLibraryItem，读时后者覆盖前者）
 *     items/         交付/暂存条目文件（<itemId>/<文件名>）
 *     drafts/        输入框草稿（<draftId>/<文件名>）
 *     notes/         本地 Markdown 笔记（替代 Obsidian vault 的 bot_obsidian 落点）
 * 对外方法形状对齐 D3 `InjectedLibrary`（main-bot-service.ts L119-141），
 * 另加工具层需要的 attach / 笔记 / 画布辅助（attach-file、bot-documents 消费）。
 *
 * 未启用或访问被撤销时抛 LibraryAccessRevokedError（D1 已建），不臆造 vault 后端。
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync,
  readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import {
  LIBRARY_DRAFT_ID_PATTERN, LIBRARY_ITEM_ID_PATTERN, LibraryAccessRevokedError,
  type LibraryDraftDescriptor, type LibraryItemSource,
  type PreparedLibraryDraft, type PromaLibraryItem,
} from '../../../types/bot/proma-library'
import type { InjectedLibrary } from './main-bot-service'

/** 条目 ID 生成（官方 `lib_` + 8 hex，sha 派生保证同内容幂等）。 */
function newItemId(sha256: string): string {
  return `lib_${sha256.slice(0, 8)}`
}

/** 草稿 ID（官方 draft_ + 16 hex，见 proma-library.ts）。 */
function newDraftId(): string {
  return `draft_${randomBytes(8).toString('hex')}`
}

const BOT_ID_RE = /^bot_[0-9a-f]{8}$/

function assertBotId(botId: string): void {
  if (!BOT_ID_RE.test(botId)) throw new Error('非法 Bot ID。')
}

/** 去掉路径分隔与越权片段，得到单层安全文件名。 */
function safeName(raw: string): string {
  const cleaned = basename(String(raw ?? '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') throw new Error('文件名不合法。')
  return cleaned.slice(0, 200)
}

/** 常用 MIME 猜测（本地版够用；官方走 file-type 库）。 */
export function guessMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html',
  '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.excalidraw': 'application/vnd.excalidraw', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
}

function kindFromMime(mime: string): string {
  if (mime.startsWith('image/')) return 'image'
  if (mime === 'text/markdown') return 'note'
  if (mime.startsWith('text/') || mime === 'application/json') return 'document'
  if (mime === 'application/vnd.excalidraw') return 'canvas'
  return 'file'
}

function sha256Of(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 本地笔记/画布的产出者上下文（官方 bot-documents 的 input 形状）。 */
export interface LibraryActorInput {
  source: LibraryItemSource
  botId: string
  taskId?: string
  producerId?: string
}

/** attach() 的入参（官方 attach-file 工具 opts.store.attach 的调用形状）。 */
export interface LibraryAttachInput {
  srcPath: string
  botId: string
  source: LibraryItemSource
  taskId?: string
  producerId?: string
  title?: string
  description?: string
  status?: 'staged' | 'delivered'
  imageSessionId?: string
  imageCall?: unknown
}

/** 本地笔记条目（bot_obsidian 读写目标）。 */
export interface LocalNote {
  relativePath: string
  content: string
  sha256: string
  size: number
}

export interface LibraryStoreOptions {
  /** botId → 资料库根目录（D8 装配为 (botId) => getBotLibraryRoot(ownerId, botId)）。 */
  rootFor: (botId: string) => string
  /**
   * 访问闸门（对齐官方 vault 双字段防换库 + settings.productivityTools 开关）。
   * 返回 { ok: false, reason } 时一切读写抛 LibraryAccessRevokedError(reason)。
   * D8 可接 settings.productivityTools.obsidianEnabled；缺省视为允许。
   */
  isAvailable?: () => { ok: boolean; reason?: string }
  /** 资料库变更后推送（D8 接 pushLibrary）。 */
  notify?: (botId: string) => void
  /** 时钟（测试注入）。 */
  now?: () => number
}

export interface LocalLibraryStore {
  /** 追加式索引读取（当前态，剔除软删） */
  list: (botId: string) => PromaLibraryItem[]
  listDelivered: (botId: string) => PromaLibraryItem[]
  listDeliveredNotes: (botId: string, check?: () => void) => Promise<PromaLibraryItem[]>
  get: (botId: string, itemId: string) => PromaLibraryItem | undefined
  itemPath: (botId: string, item: PromaLibraryItem) => string
  prepareDrafts: (botId: string, draftIds: string[]) => Promise<PreparedLibraryDraft[]>
  commitDrafts: (botId: string, drafts: PreparedLibraryDraft[], meta: Record<string, unknown>) => PromaLibraryItem[]
  deliver: (botId: string, itemId: string, meta: Record<string, unknown>) => void
  finishDelivery: (botId: string, delivery: unknown, last: number) => void
  setStarred: (botId: string, itemId: string, value: boolean) => void
  stagePath: (botId: string, srcPath: string) => string
  stageBytes: (botId: string, bytes: Uint8Array, name: string, mimeType: string) => LibraryDraftDescriptor
  draftContent: (botId: string, draftId: string) => { name: string; mimeType: string; size: number; bytes: Buffer }
  dropDraft: (botId: string, draftId: string) => void
  copyDraft: (botId: string, draftId: string) => LibraryDraftDescriptor
  sweepDrafts: (botId: string, keep: string[], olderThanMs: number) => void
  remove: (botId: string, itemId: string) => void
  htmlPreview: (botId: string, itemId: string) => { text: string; truncated: boolean }
  readDelivered: (botId: string, itemId: string) => Buffer
  writeDelivered: (botId: string, itemId: string, bytes: Uint8Array, title?: string) => PromaLibraryItem
  clearHtmlCache: () => void
  // ── 工具层扩展（不在 InjectedLibrary 里，attach-file / bot-documents 消费）──
  attach: (input: LibraryAttachInput) => PromaLibraryItem
  /** 写本地笔记（revision 乐观锁；新建传 undefined） */
  writeNote: (botId: string, relativePath: string, content: string, revision?: string) => LocalNote
  readNote: (botId: string, relativePath: string) => LocalNote
  searchNotes: (botId: string, query: string, check?: () => void) => Promise<Array<{ path: string; hits: number; preview: string }>>
  /** 把本地笔记按引用暂存为条目（stageNote 语义：复制原件进 items） */
  stageNote: (input: LibraryActorInput, relativePath: string) => PromaLibraryItem
  /** 画布：列出/读取/暂存 .excalidraw（readCanvas 返回 revision=sha256） */
  readCanvas: (botId: string, itemId: string, taskId?: string) => { name: string; revision: string; content: string }
  stageCanvas: (input: LibraryActorInput, name: string, content: string) => PromaLibraryItem
  listCanvases: (botId: string) => Array<{ itemId: string; name: string; title: string; version: number }>
  /** 批量 staged → discarded（官方 library.ts L71397-71408）；keepIds 等待 Main 交付。 */
  discardStagedForTask: (botId: string, taskId: string, keepIds?: string[]) => void
}

/** 编译期形状闸门：LocalLibraryStore 必须满足 D3 InjectedLibrary。 */
const _injectedLibraryGate: (store: LocalLibraryStore) => InjectedLibrary = (store) => store

export function createLibraryStore(options: LibraryStoreOptions): LocalLibraryStore {
  const now = options.now ?? Date.now
  const htmlCache = new Map<string, { text: string; at: number }>()

  function gate(): void {
    const avail = options.isAvailable?.() ?? { ok: true as const }
    if (!avail.ok) throw new LibraryAccessRevokedError(avail.reason ?? '资料库当前不可用。')
  }

  function rootFor(botId: string): string {
    assertBotId(botId)
    gate()
    return resolve(options.rootFor(botId))
  }

  function dirOf(botId: string, sub: string): string {
    const dir = join(rootFor(botId), sub)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  function indexFile(botId: string): string {
    return join(rootFor(botId), 'index.jsonl')
  }

  function append(botId: string, record: Partial<PromaLibraryItem> & { id: string }): void {
    const file = indexFile(botId)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    options.notify?.(botId)
  }

  /** 读索引：同 id 后者覆盖前者；deletedAt 软删剔除。 */
  function readIndex(botId: string): Map<string, PromaLibraryItem> {
    const map = new Map<string, PromaLibraryItem>()
    const file = indexFile(botId)
    if (!existsSync(file)) return map
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const record = JSON.parse(trimmed) as Partial<PromaLibraryItem> & { id: string }
        const prev = map.get(record.id)
        if (record.deletedAt !== undefined && prev) map.delete(record.id)
        else if (record.deletedAt !== undefined) continue
        else map.set(record.id, { ...(prev ?? ({} as PromaLibraryItem)), ...record } as PromaLibraryItem)
      } catch {
        /* 损坏行跳过 */
      }
    }
    return map
  }

  function itemsDir(botId: string, itemId: string): string {
    if (!LIBRARY_ITEM_ID_PATTERN.test(itemId)) throw new Error('条目 ID 不合法。')
    return join(dirOf(botId, 'items'), itemId)
  }

  function itemFile(botId: string, item: PromaLibraryItem): string {
    return join(itemsDir(botId, item.id), item.name)
  }

  function draftDir(botId: string, draftId: string): string {
    if (!LIBRARY_DRAFT_ID_PATTERN.test(draftId)) throw new Error('草稿 ID 不合法。')
    return join(dirOf(botId, 'drafts'), draftId)
  }

  function describeDraftFile(botId: string, draftId: string): LibraryDraftDescriptor {
    const dir = draftDir(botId, draftId)
    const names = existsSync(dir) ? readdirSync(dir) : []
    if (names.length !== 1 || !names[0]) throw new Error('草稿不存在或已损坏。')
    const name = names[0]
    const path = join(dir, name)
    return { id: draftId, name, size: statSync(path).size, mimeType: guessMimeType(name) }
  }

  function writeItemFile(botId: string, id: string, name: string, bytes: Uint8Array | Buffer | string): string {
    const dir = itemsDir(botId, id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, safeName(name))
    writeFileSync(file, bytes)
    return file
  }

  const store: LocalLibraryStore = {
    // ── InjectedLibrary 对齐 ──

    list: (botId) => {
      const items = [...readIndex(botId).values()].filter((item) => !item.deletedAt)
      return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    },
    listDelivered: (botId) => store.list(botId).filter((item) => item.status === 'delivered'),
    listDeliveredNotes: async (botId, check) => {
      const notes = store.listDelivered(botId).filter((item) => item.kind === 'note')
      check?.()
      return notes
    },
    get: (botId, itemId) => readIndex(botId).get(itemId),
    itemPath: (botId, item) => itemFile(botId, item),
    prepareDrafts: async (botId, draftIds) => {
      const prepared: PreparedLibraryDraft[] = []
      for (const draftId of draftIds) {
        const descriptor = describeDraftFile(botId, draftId)
        const bytes = readFileSync(join(draftDir(botId, draftId), descriptor.name))
        const sha256 = sha256Of(bytes)
        prepared.push({ ...descriptor, itemId: newItemId(sha256), sha256, path: join(draftDir(botId, draftId), descriptor.name) })
      }
      return prepared
    },
    commitDrafts: (botId, drafts, meta) => {
      const items: PromaLibraryItem[] = []
      for (const draft of drafts) {
        const bytes = readFileSync(draft.path)
        const sha256 = sha256Of(bytes)
        const name = safeName(String(draft.name))
        const version = store.list(botId).filter((item) => item.name === name).length + 1
        const id = newItemId(sha256Of(`${sha256}|${name}|${version}`))
        writeItemFile(botId, id, name, bytes)
        const item = {
          id,
          botId,
          version,
          name,
          title: String((meta.title as string | undefined) ?? name),
          mimeType: draft.mimeType || guessMimeType(name),
          kind: kindFromMime(draft.mimeType || guessMimeType(name)),
          size: bytes.length,
          sha256,
          source: String(meta.source ?? 'user') as PromaLibraryItem['source'],
          sourceDraftId: draft.id,
          status: (meta.status === 'delivered' ? 'delivered' : 'staged') as PromaLibraryItem['status'],
          createdAt: new Date(now()).toISOString(),
          ...typeof meta.taskId === 'string' ? { taskId: meta.taskId } : {},
          ...typeof meta.producerId === 'string' ? { producerId: meta.producerId } : {},
          ...typeof meta.description === 'string' ? { description: meta.description } : {},
        }
        append(botId, item)
        store.dropDraft(botId, draft.id)
        items.push(item)
      }
      return items
    },
    deliver: (botId, itemId, meta) => {
      const item = readIndex(botId).get(itemId)
      if (!item) throw new Error('条目不存在。')
      const anchor = typeof meta.message === 'number'
        ? { message: meta.message as number, side: (meta.side === 'user' ? 'user' : 'bot') as 'user' | 'bot' }
        : undefined
      append(botId, {
        id: itemId,
        status: 'delivered',
        deliveredAt: new Date(now()).toISOString(),
        ...(anchor ? { anchor } : {}),
        ...(typeof meta.title === 'string' ? { title: meta.title } : {}),
      })
    },
    finishDelivery: (botId, delivery, last) => {
      // 官方在回合收尾时把交付条目锚定到最后一条消息；本地：delivery = 本轮交付的 itemId 列表。
      const ids = Array.isArray(delivery) ? delivery.filter((item): item is string => typeof item === 'string') : []
      for (const id of ids) {
        const item = readIndex(botId).get(id)
        if (!item || item.status !== 'delivered' || item.anchor) continue
        append(botId, { id, anchor: { message: last, side: 'bot' } })
      }
    },
    setStarred: (botId, itemId, value) => append(botId, { id: itemId, starred: value }),
    stagePath: (botId, srcPath) => {
      const abs = resolve(srcPath)
      if (!lstatSync(abs).isFile()) throw new Error('只能暂存普通文件。')
      const id = newDraftId()
      const dir = draftDir(botId, id)
      mkdirSync(dir, { recursive: true })
      const target = join(dir, safeName(basename(abs)))
      copyFileSync(abs, target)
      return target
    },
    stageBytes: (botId, bytes, name, mimeType) => {
      const id = newDraftId()
      const dir = draftDir(botId, id)
      mkdirSync(dir, { recursive: true })
      const fileName = safeName(name)
      writeFileSync(join(dir, fileName), bytes)
      void mimeType
      return { id, name: fileName, size: bytes.byteLength, mimeType: mimeType || guessMimeType(fileName) }
    },
    draftContent: (botId, draftId) => {
      const descriptor = describeDraftFile(botId, draftId)
      return { name: descriptor.name, mimeType: descriptor.mimeType, size: descriptor.size, bytes: readFileSync(join(draftDir(botId, draftId), descriptor.name)) }
    },
    dropDraft: (botId, draftId) => {
      rmSync(draftDir(botId, draftId), { recursive: true, force: true })
    },
    copyDraft: (botId, draftId) => {
      const descriptor = describeDraftFile(botId, draftId)
      const src = join(draftDir(botId, draftId), descriptor.name)
      const copyId = newDraftId()
      const dir = draftDir(botId, copyId)
      mkdirSync(dir, { recursive: true })
      copyFileSync(src, join(dir, descriptor.name))
      return { ...descriptor, id: copyId }
    },
    sweepDrafts: (botId, keep, olderThanMs) => {
      const keepSet = new Set(keep)
      const draftsRoot = join(rootFor(botId), 'drafts')
      if (!existsSync(draftsRoot)) return
      const cutoff = now() - olderThanMs
      for (const id of readdirSync(draftsRoot)) {
        if (keepSet.has(id)) continue
        const dir = join(draftsRoot, id)
        try {
          if (statSync(dir).mtimeMs > cutoff) continue
          rmSync(dir, { recursive: true, force: true })
        } catch {
          /* 竞态忽略 */
        }
      }
    },
    remove: (botId, itemId) => {
      if (!readIndex(botId).has(itemId)) throw new Error('条目不存在。')
      append(botId, { id: itemId, deletedAt: new Date(now()).toISOString() })
    },
    htmlPreview: (botId, itemId) => {
      const item = readIndex(botId).get(itemId)
      if (!item || !/\.html?$/i.test(item.name)) throw new Error('不是 HTML 条目。')
      const key = `${itemId}:${item.sha256}`
      const hit = htmlCache.get(key)
      if (hit) return { text: hit.text, truncated: false }
      const text = readFileSync(itemFile(botId, item), 'utf8')
      htmlCache.set(key, { text, at: now() })
      return { text, truncated: false }
    },
    readDelivered: (botId, itemId) => {
      const item = readIndex(botId).get(itemId)
      if (!item) throw new Error('条目不存在。')
      return readFileSync(itemFile(botId, item))
    },
    writeDelivered: (botId, itemId, bytes, title) => {
      const item = readIndex(botId).get(itemId)
      if (!item) throw new Error('条目不存在。')
      const file = itemFile(botId, item)
      writeFileSync(file, bytes)
      const sha256 = sha256Of(bytes)
      const record: Partial<PromaLibraryItem> & { id: string } = { id: itemId, sha256, size: bytes.byteLength }
      if (title && title !== item.title) record.title = title
      append(botId, record)
      return { ...item, ...record } as PromaLibraryItem
    },
    clearHtmlCache: () => htmlCache.clear(),

    // ── 工具层扩展 ──

    attach: ({ srcPath, botId, source, taskId, producerId, title, description, status = 'staged', imageSessionId, imageCall }) => {
      const abs = resolve(srcPath)
      const st = statSync(abs)
      if (!st.isFile()) throw new Error('只能发送文件。')
      const bytes = readFileSync(abs)
      const name = safeName(basename(abs))
      const sha256 = sha256Of(bytes)
      const version = store.list(botId).filter((item) => item.name === name).length + 1
      const id = newItemId(sha256Of(`${sha256}|${name}|${version}`))
      const mimeType = guessMimeType(name)
      writeItemFile(botId, id, name, bytes)
      const item: PromaLibraryItem = {
        id,
        botId,
        version,
        name,
        title: title ?? name,
        mimeType,
        kind: kindFromMime(mimeType),
        size: bytes.length,
        sha256,
        source,
        status,
        createdAt: new Date(now()).toISOString(),
        ...(taskId ? { taskId } : {}),
        ...(producerId ? { producerId } : {}),
        ...(description ? { description } : {}),
        ...(imageSessionId ? { imageSessionId } : {}),
        ...(imageCall !== undefined ? { imageCall } : {}),
        ...(status === 'delivered' ? { deliveredAt: new Date(now()).toISOString() } : {}),
      }
      append(botId, item)
      return item
    },

    writeNote: (botId, relativePath, content, revision) => {
      const notesRoot = resolve(dirOf(botId, 'notes'))
      const file = resolve(notesRoot, relativePath)
      const rel = relative(notesRoot, file)
      if (!rel || rel.startsWith('..') || rel.includes(sep) && rel.split(sep).some((part) => part === '..')) throw new Error('笔记路径越界。')
      if (!/\.md$/i.test(file)) throw new Error('笔记必须是 .md 文件。')
      if (revision !== undefined) {
        if (!existsSync(file)) throw new Error('笔记不存在或已被删除，请重新读取。')
        if (sha256Of(readFileSync(file)) !== revision) throw new Error('笔记已被修改，请重新读取。')
      } else if (existsSync(file)) {
        throw new Error('笔记已存在，请重新读取后带 revision 更新。')
      }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content, 'utf8')
      options.notify?.(botId)
      const sha = sha256Of(content)
      return { relativePath: rel.split(sep).join('/'), content, sha256: sha, size: Buffer.byteLength(content) }
    },
    readNote: (botId, relativePath) => {
      const notesRoot = resolve(dirOf(botId, 'notes'))
      const file = resolve(notesRoot, relativePath)
      const rel = relative(notesRoot, file)
      if (!rel || rel.startsWith('..')) throw new Error('笔记路径越界。')
      if (!existsSync(file)) throw new Error('笔记不存在，请先 search。')
      const content = readFileSync(file, 'utf8')
      return { relativePath: rel.split(sep).join('/'), content, sha256: sha256Of(content), size: Buffer.byteLength(content) }
    },
    searchNotes: async (botId, query, check) => {
      const notesRoot = resolve(dirOf(botId, 'notes'))
      const needle = query.trim().toLowerCase()
      const matches: Array<{ path: string; hits: number; preview: string }> = []
      if (!needle) return matches
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) { walk(full); continue }
          if (!/\.md$/i.test(entry.name)) continue
          const rel = relative(notesRoot, full).split(sep).join('/')
          const content = readFileSync(full, 'utf8')
          const lower = content.toLowerCase()
          let hits = 0
          let index = lower.indexOf(needle)
          if (rel.toLowerCase().includes(needle)) hits += 1
          while (index >= 0 && hits < 10) { hits += 1; index = lower.indexOf(needle, index + needle.length) }
          if (hits > 0) {
            const at = lower.indexOf(needle)
            matches.push({ path: rel, hits, preview: at >= 0 ? content.slice(Math.max(0, at - 40), at + needle.length + 80) : content.slice(0, 120) })
          }
          check?.()
        }
      }
      if (existsSync(notesRoot)) walk(notesRoot)
      return matches.slice(0, 30)
    },
    stageNote: (input, relativePath) => {
      const note = store.readNote(input.botId, relativePath)
      const name = safeName(note.relativePath.split('/').pop() ?? '笔记.md')
      const list = store.list(input.botId)
      const version = list.filter((item) => item.name === name).length + 1
      const id = newItemId(sha256Of(`${note.sha256}|${name}|${version}`))
      writeItemFile(input.botId, id, name, note.content)
      const mimeType = 'text/markdown'
      const item: PromaLibraryItem = {
        id,
        botId: input.botId,
        version,
        name,
        title: name,
        mimeType,
        kind: 'note',
        size: note.size,
        sha256: note.sha256,
        source: input.source,
        status: 'staged',
        createdAt: new Date(now()).toISOString(),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.producerId ? { producerId: input.producerId } : {}),
      }
      append(input.botId, item)
      return item
    },
    readCanvas: (botId, itemId, taskId) => {
      const item = readIndex(botId).get(itemId)
      if (!item || !/\.excalidraw$/i.test(item.name)) throw new Error('画布条目不存在。')
      if (item.status === 'staged' && taskId && item.taskId && item.taskId !== taskId) throw new Error('不是本任务的暂存画布。')
      const content = readFileSync(itemFile(botId, item), 'utf8')
      return { name: item.name, revision: sha256Of(content), content }
    },
    stageCanvas: (input, name, content) => {
      const fileName = safeName(/\.excalidraw$/i.test(name) ? name : `${name}.excalidraw`)
      const list = store.list(input.botId)
      const version = list.filter((item) => item.name === fileName).length + 1
      const sha256 = sha256Of(content)
      const id = newItemId(sha256Of(`${sha256}|${fileName}|${version}`))
      writeItemFile(input.botId, id, fileName, content)
      const item: PromaLibraryItem = {
        id,
        botId: input.botId,
        version,
        name: fileName,
        title: fileName,
        mimeType: 'application/vnd.excalidraw',
        kind: 'canvas',
        size: Buffer.byteLength(content),
        sha256,
        source: input.source,
        status: 'staged',
        createdAt: new Date(now()).toISOString(),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.producerId ? { producerId: input.producerId } : {}),
      }
      append(input.botId, item)
      return item
    },
    listCanvases: (botId) => store.listDelivered(botId)
      .filter((item) => /\.excalidraw$/i.test(item.name))
      .slice(-50)
      .map((item) => ({ itemId: item.id, name: item.name, title: item.title, version: item.version })),
    discardStagedForTask: (botId, taskId, keepIds = []) => {
      const keep = new Set(keepIds)
      for (const item of readIndex(botId).values()) {
        if (item.taskId === taskId && item.status === 'staged' && !keep.has(item.id)) {
          append(botId, { ...item, status: 'discarded' })
        }
      }
    },
  }

  void _injectedLibraryGate
  return store
}
