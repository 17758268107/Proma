/**
 * 超长工具输出落盘（v0.23.0）
 *
 * 工具一次返回几十万字体会把整轮上下文撑爆。超过阈值的输出完整转存到
 * `~/.proma/tool-outputs/`，返回给模型的内容只保留开头预览 + 文件路径，
 * 模型需要时可以用 Read 工具继续读取。
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getConfigDir } from './config-paths'

/** 超过该字符数的工具输出会转存落盘 */
export const TOOL_OUTPUT_SPILL_THRESHOLD_CHARS = 40_000
/** 落盘后仍返回给模型的预览长度 */
export const TOOL_OUTPUT_SPILL_PREVIEW_CHARS = 4_000
/** 保留的转存文件数量上限（按修改时间清理） */
const TOOL_OUTPUT_SPILL_MAX_FILES = 200

let spillDirOverride: string | null = null

/** 测试用：指定落盘目录。 */
export function setToolOutputSpillDirForTest(dir: string | null): void {
  spillDirOverride = dir
}

export function getToolOutputSpillDir(): string {
  const dir = spillDirOverride ?? join(getConfigDir(), 'tool-outputs')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

export interface SpilledToolOutput {
  /** 返回给模型的替换内容（预览 + 说明 + 文件路径） */
  text: string
  filePath: string
  totalChars: number
}

/**
 * 超过阈值时把完整输出写入磁盘并生成替换文本。
 * 未超阈值返回 null（调用方保持原样）。写入失败时同样返回 null，绝不阻断工具调用。
 */
export function spillOversizedToolOutput(text: string, toolName: string): SpilledToolOutput | null {
  if (!text || text.length <= TOOL_OUTPUT_SPILL_THRESHOLD_CHARS) return null
  try {
    const safeName = (toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
    const fileName = `${safeName}-${Date.now()}-${randomUUID().slice(0, 8)}.txt`
    const filePath = join(getToolOutputSpillDir(), fileName)
    writeFileSync(filePath, text, 'utf-8')
    pruneToolOutputSpill()
    const preview = text.slice(0, TOOL_OUTPUT_SPILL_PREVIEW_CHARS)
    return {
      text: `${preview}\n\n（工具输出过长：完整内容共 ${text.length} 字符，已转存到 ${filePath}。需要剩余部分时用 Read 工具读取该文件。）`,
      filePath,
      totalChars: text.length,
    }
  } catch (error) {
    console.error('[工具输出落盘] 写入失败，保留原始输出:', error)
    return null
  }
}

/** 按修改时间保留最近 N 个转存文件，避免无限堆积。 */
function pruneToolOutputSpill(): void {
  try {
    const dir = getToolOutputSpillDir()
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.txt'))
      .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const file of files.slice(TOOL_OUTPUT_SPILL_MAX_FILES)) {
      try {
        unlinkSync(join(dir, file.name))
      } catch { /* 文件可能被占用，下次再清 */ }
    }
  } catch { /* 清理失败不影响主流程 */ }
}
