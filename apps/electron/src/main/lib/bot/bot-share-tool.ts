/**
 * Bot 会话分享（Stage D 强行移植 · D7 周边）
 *
 * ⚠️ slice 缺失说明：`bot-share-tool.ts` 不在 stageD，官方 0.25.52 main.cjs
 * 无同名模块头。官方云分享（proma 云上传会话快照）按用户决定**禁用**：
 * 本地版只做**本地导出**——把回合消息规整成 markdown，可选连同资料库文件
 * 打成 .html.zip / .zip 落到本地目录；没有可注入的上传 sink 时返回明确
 * "云分享未配置"文本，不臆造后端。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import AdmZip from 'adm-zip'

/** 参与分享的消息（渲染层/D8 传入的最简形状）。 */
export interface ShareMessage {
  role: 'user' | 'assistant'
  text: string
  at?: string
}

/** 随分享打包的文件（内容 + 展示名）。 */
export interface ShareFile {
  name: string
  data: Buffer | string
}

/** 云上传 sink（D8 若接企业内部分享可注入；缺省禁用）。 */
export type ShareUploader = (archive: Buffer) => Promise<string>

const MAX_NAME = 120

function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim().slice(0, MAX_NAME)
  return cleaned || 'proma-bot-share'
}

/** 消息列表 → 分享用 markdown 正文（不含文件）。 */
export function shareMarkdown(botName: string, messages: readonly ShareMessage[]): string {
  const head = `# ${botName} · 会话分享\n\n> 导出于 ${new Date().toLocaleString()}（Proma 本地导出，未经云端）\n\n`
  const body = messages
    .filter((message) => message.text.trim())
    .map((message) => `## ${message.role === 'user' ? '用户' : botName}${message.at ? ` · ${message.at}` : ''}\n\n${message.text.trim()}\n`)
    .join('\n')
  return head + body
}

/**
 * 导出分享包：markdown 必含；带文件时打成 zip（index.md + files/）。
 * 返回本地绝对路径；目录不存在会创建。
 */
export function exportShareArchive(destDir: string, title: string, markdown: string, files: readonly ShareFile[] = []): string {
  mkdirSync(destDir, { recursive: true })
  const base = safeFileName(title)
  if (!files.length) {
    const path = join(destDir, `${base}.md`)
    writeFileSync(path, markdown, 'utf8')
    return path
  }
  const zip = new AdmZip()
  zip.addFile('index.md', Buffer.from(markdown, 'utf8'))
  for (const file of files) {
    const name = `files/${safeFileName(file.name)}`
    zip.addFile(name, Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8'))
  }
  const path = join(destDir, `${base}.zip`)
  zip.writeZip(path)
  return path
}

/**
 * 云端分享入口：未注入 uploader 时返回明确禁用文本（用户决定 #2：
 * 云耦合能力本地无对应 → 明确"未配置"，不臆造云后端）。
 */
export async function shareToCloud(archive: Buffer, uploader?: ShareUploader): Promise<string> {
  if (!uploader) return '云分享未配置：本地版只支持导出到本地文件（exportShareArchive）。'
  return uploader(archive)
}

/** 分享目录缺省位置：调用方注入（装配处可用 getBotsOwnerDir 下 share/ 子目录）。 */
export function ensureShareDir(dir: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}
