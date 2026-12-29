/**
 * Bot 归档包安全解包（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-archive-extract.ts` 不在 stageD，官方 0.25.52
 * main.cjs 无同名模块头。本地按 html-package.ts slice 的 decoder 安全规则
 * （条目数/总大小上限、拒绝绝对路径与 ".."）+ adm-zip 重建最小可用核心：
 * 只做**校验式解包**，供任务/例行归档（bot-archive-service）导入使用。
 * 云端归档（云盘/分享链）不存在 → 相关入口一律走"未配置"文本。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import AdmZip from 'adm-zip'
import { MIB } from './bot-preview-format'

/** 归档条目上限（对齐 html-package 的 256 项上限风格，归档放宽到 2048）。 */
export const ARCHIVE_MAX_ENTRIES = 2048
/** 解包总大小上限。 */
export const ARCHIVE_MAX_TOTAL = 500 * MIB
/** 单条目名称最长（同 html-package decoder 的 512）。 */
const MAX_NAME_BYTES = 512

const INVALID = '归档无效：请确认是 Proma 导出的 .zip 归档。'
const TOO_LARGE = `归档过大（超过 ${ARCHIVE_MAX_TOTAL / MIB} MiB 或 ${ARCHIVE_MAX_ENTRIES} 项），请拆分后重试。`

/** 校验归档内条目名（绝对路径、盘符、".."、控制符全部拒绝）。 */
export function safeArchiveName(name: string): string {
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) throw new Error(INVALID)
  const parts = name.replace(/\/$/, '').split('/')
  if (!parts.length || parts.length > 32) throw new Error(INVALID)
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /^[a-zA-Z]:/.test(part) || part.startsWith('/') || /[\\\x00-\x1f]/.test(part)) throw new Error(INVALID)
  }
  return name
}

/** 归档清单行（不解内容）。 */
export interface ArchiveEntryInfo {
  name: string
  size: number
  isDirectory: boolean
}

/** 列出并校验归档条目；超限/非法抛错。 */
export function listArchive(bytes: Buffer): ArchiveEntryInfo[] {
  const zip = new AdmZip(bytes)
  const entries = zip.getEntries()
  if (entries.length > ARCHIVE_MAX_ENTRIES) throw new Error(TOO_LARGE)
  let total = 0
  const result: ArchiveEntryInfo[] = []
  for (const entry of entries) {
    const name = safeArchiveName(entry.entryName)
    if (entry.isDirectory) {
      result.push({ name, size: 0, isDirectory: true })
      continue
    }
    total += entry.header.size
    if (total > ARCHIVE_MAX_TOTAL) throw new Error(TOO_LARGE)
    result.push({ name, size: entry.header.size, isDirectory: false })
  }
  return result
}

/**
 * 解包到 destDir（自动建子目录，拒绝越界路径）。
 * 返回解出的文件绝对路径列表。destDir 由调用方（bot 目录内）负责选址。
 */
export function extractArchive(bytes: Buffer, destDir: string): string[] {
  const infos = listArchive(bytes)
  const zip = new AdmZip(bytes)
  const paths: string[] = []
  for (const info of infos) {
    if (info.isDirectory) continue
    const entry = zip.getEntry(info.name)
    if (!entry) throw new Error(INVALID)
    const data = entry.getData()
    if (data.length !== info.size) throw new Error(INVALID)
    const target = join(destDir, ...info.name.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data)
    paths.push(target)
  }
  return paths
}
