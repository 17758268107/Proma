/**
 * Bot 归档服务（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-archive-service.ts` 不在 stageD，官方 0.25.52
 * main.cjs 无同名模块头（routine/任务归档的**落盘**已在 D5 routine-archive.ts、
 * D4 task-* 本地落盘；官方云端归档同步按用户决定 #2 **禁用**）。
 * 本模块提供本地归档闭环：
 * - packArchive：把"条目 → 文件内容"打成 .zip 落到指定目录（资料库导出用）；
 * - createBotArchiveService：接 InjectedLibrary 的最小子集，产出某 Bot 的
 *   已交付文件 zip 与解包导入；
 * - cloudSync：恒返回"未配置"文本，不臆造云后端。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import AdmZip from 'adm-zip'
import { safeArchiveName, extractArchive, listArchive } from './bot-archive-extract'

export interface ArchiveFileSpec {
  /** zip 内相对路径（经 safeArchiveName 校验） */
  name: string
  data: Buffer | string
}

/** 打一个本地归档包，返回落盘绝对路径。 */
export function packArchive(destDir: string, archiveName: string, files: readonly ArchiveFileSpec[]): string {
  const zip = new AdmZip()
  for (const file of files) {
    zip.addFile(safeArchiveName(file.name), Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8'))
  }
  const target = join(destDir, /\.zip$/i.test(archiveName) ? archiveName : `${archiveName}.zip`)
  zip.writeZip(target)
  return target
}

/** 服务需要的资料库能力（InjectedLibrary 的最小子集，边界放宽）。 */
export interface ArchiveLibraryLike {
  listDelivered: (botId: string) => Array<{ id: string; name: string; deletedAt?: string }>
  itemPath: (botId: string, item: unknown) => string
}

/** Bot 归档服务（D8 装配：library 传 service.library，dirForBot 传 bot 目录）。 */
export function createBotArchiveService(deps: { library: ArchiveLibraryLike; dirForBot: (botId: string) => string }) {
  return {
    /** 导出该 Bot 全部已交付文件为 zip（文件名带时间戳）。 */
    exportDelivered(botId: string): string {
      const items = deps.library.listDelivered(botId).filter((item) => !item.deletedAt)
      const files: ArchiveFileSpec[] = items.map((item) => ({
        name: `files/${item.name}`,
        data: readFileSync(deps.library.itemPath(botId, item)),
      }))
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      return packArchive(deps.dirForBot(botId), `library-${stamp}.zip`, files)
    },
    /** 把一个 .zip 导入解到 Bot 目录的 imported/ 子目录，返回文件清单。 */
    importArchive(botId: string, bytes: Buffer): string[] {
      return extractArchive(bytes, join(deps.dirForBot(botId), 'imported'))
    },
    /** 只看清单不解包（前端确认弹窗用）。 */
    inspectArchive(bytes: Buffer) {
      return listArchive(bytes)
    },
    /** 云归档同步：本地版禁用（用户决定 #2）。 */
    cloudSync(): string {
      return '云归档未配置：本地版只支持导出/导入本地 .zip（exportDelivered / importArchive）。'
    },
  }
}

export type BotArchiveService = ReturnType<typeof createBotArchiveService>
