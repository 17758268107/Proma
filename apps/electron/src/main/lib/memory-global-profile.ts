/**
 * 全局用户画像层（「关于你」，跨项目常驻）
 *
 * 存储位置：~/.proma/memory/global/（开发模式 ~/.proma-dev/memory/global/），
 * 与 agent-workspaces/、vault/ 等全局配置同级：
 * - user-profile.md            当前画像
 * - history/user-profile-*.md  写入前快照（时间戳命名，保留最近 50 份）
 * - migrations.json            各工作区旧 user-profile.md 的一次性合并迁移标记
 *
 * v0.22.0 画像历史版本：每次写入（含回滚、迁移合并）前先快照旧版本；
 * 提供 list / read / restore。工厂函数接受显式根目录，便于单测隔离。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic, writeTextFileAtomic } from './safe-file'
import { rmSyncWithRetry } from './fs-retry'
import { getFileFingerprint } from './memory-file-paths'
import { MEMORY_CONFLICT_CODE } from '../../types/memory'
import type {
  MemoryProfileDocument,
  MemoryProfileHistoryContent,
  MemoryProfileHistoryVersion,
} from '../../types/memory'

export const PROFILE_HISTORY_LIMIT = 50

const PROFILE_FILE = 'user-profile.md'
const HISTORY_DIR = 'history'
const MIGRATIONS_FILE = 'migrations.json'
const HISTORY_ID_RE = /^user-profile-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})(?:-\d+)?\.md$/

export interface WorkspaceProfileMigrationSource {
  slug: string
  name: string
  /** 工作区 memory/user-profile.md 的绝对路径 */
  filePath: string
}

interface ProfileMigrationsState {
  version: 1
  migrated: Record<string, { hash: string; migratedAt: number }>
}

export interface GlobalProfileStore {
  rootDir: string
  profilePath: string
  read(): MemoryProfileDocument
  write(content: string, expectedContent?: string): MemoryProfileDocument
  /** 仅快照当前版本（供条目级写入在冲突校验通过后调用），无当前文件时返回 undefined */
  snapshotCurrent(): MemoryProfileHistoryVersion | undefined
  listHistory(): MemoryProfileHistoryVersion[]
  readHistory(id: string): MemoryProfileHistoryContent
  restore(id: string): MemoryProfileDocument
  migrateWorkspaceProfiles(sources: WorkspaceProfileMigrationSource[]): void
}

/** 默认全局记忆根：与既有全局配置（~/.proma）同级的 memory/global/。 */
export function getDefaultGlobalMemoryRoot(): string {
  return join(getConfigDir(), 'memory', 'global')
}

function formatHistoryTimestamp(at: number): string {
  const date = new Date(at)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

function parseHistoryCreatedAt(id: string): number {
  const match = id.match(HISTORY_ID_RE)
  if (!match) return 0
  const [, year, month, day, hour, minute, second, ms] = match
  return new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(ms)).getTime()
}

export function createGlobalProfileStore(rootDir: string): GlobalProfileStore {
  const profilePath = join(rootDir, PROFILE_FILE)
  const historyDir = join(rootDir, HISTORY_DIR)

  const ensureRoot = (): void => {
    if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
  }

  const read = (): MemoryProfileDocument => {
    if (!existsSync(profilePath)) {
      return { path: profilePath, exists: false, content: '', size: 0 }
    }
    const st = statSync(profilePath)
    const content = readFileSync(profilePath, 'utf-8')
    return {
      path: profilePath,
      exists: true,
      content,
      size: st.size,
      updatedAt: st.mtimeMs,
      fingerprint: getFileFingerprint(profilePath),
    }
  }

  const listHistory = (): MemoryProfileHistoryVersion[] => {
    if (!existsSync(historyDir)) return []
    const versions: MemoryProfileHistoryVersion[] = []
    for (const name of readdirSync(historyDir)) {
      if (!HISTORY_ID_RE.test(name)) continue
      try {
        const st = statSync(join(historyDir, name))
        if (!st.isFile()) continue
        versions.push({ id: name, createdAt: parseHistoryCreatedAt(name), size: st.size })
      } catch {
        // 单个快照损坏不影响列表
      }
    }
    return versions.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  }

  const pruneHistory = (): void => {
    const stale = listHistory().slice(PROFILE_HISTORY_LIMIT)
    for (const version of stale) {
      try {
        rmSyncWithRetry(join(historyDir, version.id), { force: true })
      } catch (error) {
        console.warn(`[全局画像] 清理历史快照失败: ${version.id}`, error)
      }
    }
  }

  const snapshotCurrent = (): MemoryProfileHistoryVersion | undefined => {
    if (!existsSync(profilePath)) return undefined
    const content = readFileSync(profilePath)
    if (!existsSync(historyDir)) mkdirSync(historyDir, { recursive: true })
    const stamp = formatHistoryTimestamp(Date.now())
    let id = `user-profile-${stamp}.md`
    let suffix = 1
    while (existsSync(join(historyDir, id))) {
      id = `user-profile-${stamp}-${suffix}.md`
      suffix += 1
    }
    writeTextFileAtomic(join(historyDir, id), content.toString('utf-8'))
    pruneHistory()
    return { id, createdAt: parseHistoryCreatedAt(id), size: content.byteLength }
  }

  const write = (content: string, expectedContent?: string): MemoryProfileDocument => {
    const current = existsSync(profilePath) ? readFileSync(profilePath, 'utf-8') : ''
    if (expectedContent !== undefined && current !== expectedContent) {
      throw new Error(`${MEMORY_CONFLICT_CODE}: 全局画像已被外部修改，已停下保存，请刷新后重试或确认覆盖`)
    }
    // 官方语义：每次写入前先快照旧版本（迁移合并与回滚同样适用）。
    snapshotCurrent()
    ensureRoot()
    writeTextFileAtomic(profilePath, content)
    return read()
  }

  const readHistory = (id: string): MemoryProfileHistoryContent => {
    if (!HISTORY_ID_RE.test(id)) throw new Error('非法的历史版本 ID')
    const filePath = join(historyDir, id)
    if (!existsSync(filePath)) throw new Error(`历史版本不存在: ${id}`)
    return { id, createdAt: parseHistoryCreatedAt(id), content: readFileSync(filePath, 'utf-8') }
  }

  const restore = (id: string): MemoryProfileDocument => {
    const version = readHistory(id)
    return write(version.content)
  }

  const migrateWorkspaceProfiles = (sources: WorkspaceProfileMigrationSource[]): void => {
    const migrationsPath = join(rootDir, MIGRATIONS_FILE)
    const state = readJsonFileSafe<ProfileMigrationsState>(migrationsPath) ?? { version: 1, migrated: {} }
    let changed = false

    for (const source of sources) {
      if (state.migrated[source.slug]) continue
      if (!existsSync(source.filePath)) continue
      try {
        const st = statSync(source.filePath)
        if (!st.isFile()) continue
        const legacyContent = readFileSync(source.filePath, 'utf-8')
        const hash = createHash('sha256').update(legacyContent).digest('hex')
        const trimmed = legacyContent.trim()
        if (trimmed.length > 0) {
          const current = read()
          if (!current.exists) {
            // 首个工作区画像直接成为全局画像底稿。
            write(legacyContent)
          } else if (!current.content.includes(trimmed)) {
            // 后续工作区画像按来源追加小节合并；不覆盖已有内容。
            const merged = `${current.content.replace(/\s+$/, '')}\n\n## 来自项目「${source.name}」的画像（自动迁移）\n\n${trimmed}\n`
            write(merged)
          }
        }
        // 保留原文件不动，仅记录迁移标记；同一工作区只合并一次。
        state.migrated[source.slug] = { hash, migratedAt: Date.now() }
        changed = true
        console.log(`[全局画像] 已合并工作区旧画像: ${source.slug} → ${profilePath}`)
      } catch (error) {
        console.warn(`[全局画像] 合并工作区旧画像失败（保留原文件，下次重试）: ${source.slug}`, error)
      }
    }

    if (changed) {
      ensureRoot()
      writeJsonFileAtomic(migrationsPath, state)
    }
  }

  return { rootDir, profilePath, read, write, snapshotCurrent, listHistory, readHistory, restore, migrateWorkspaceProfiles }
}

let defaultStore: GlobalProfileStore | undefined

/** 进程级默认实例（~/.proma/memory/global/）。 */
export function getGlobalProfileStore(): GlobalProfileStore {
  if (!defaultStore) defaultStore = createGlobalProfileStore(getDefaultGlobalMemoryRoot())
  return defaultStore
}