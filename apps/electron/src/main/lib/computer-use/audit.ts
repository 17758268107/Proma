/**
 * Computer Use 审计日志
 *
 * 每个副作用动作追加一行 JSONL。**只记录长度与指纹，绝不记录明文输入内容**：
 * 记录内容由 `@proma/shared` 的 `buildComputerUseAuditRecord` 构造，
 * 该函数会忽略任何明文文本字段，从根上保证日志不出现敏感信息。
 *
 * 落盘失败不阻断主流程（只打一条 warn）。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, readFileSync } from 'node:fs'
import { buildComputerUseAuditRecord } from '@proma/shared'
import type { ComputerUseAuditInput, ComputerUseAuditRecord } from '@proma/shared'

/** 计算输入文本指纹（sha256 前 8 位）：便于人工比对，无法还原内容。 */
export function computeComputerUseTextFingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 8)
}

export interface ComputerUseAuditWriterOptions {
  /** 审计文件绝对路径 */
  readonly filePath: string
  /** 覆盖默认落盘实现（测试用） */
  readonly append?: (filePath: string, line: string) => void
  /** 时间源（测试用） */
  readonly nowMs?: () => number
}

/** 默认落盘：追加 JSONL，新建文件时把权限收紧到 0o600（与既有原子写一致）。 */
function appendLine(filePath: string, line: string): void {
  const isNew = !existsSync(filePath)
  appendFileSync(filePath, line, 'utf-8')
  if (isNew) {
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // Windows 上 chmod 只对只读位有效，失败可忽略
    }
  }
}

/**
 * 追加一条脱敏审计记录。
 *
 * 返回写入的记录（便于测试与调试）；失败时返回 null。
 */
export function appendComputerUseAudit(
  input: ComputerUseAuditInput,
  options: ComputerUseAuditWriterOptions,
): ComputerUseAuditRecord | null {
  try {
    const record = buildComputerUseAuditRecord(input, options.nowMs?.() ?? Date.now())
    const writer = options.append ?? appendLine
    writer(options.filePath, `${JSON.stringify(record)}\n`)
    return record
  } catch (error) {
    console.warn('[Computer Use] 审计日志写入失败:', error)
    return null
  }
}

/** 读取审计日志尾部若干行（供设置页展示与排查用；解析失败的行会被跳过）。 */
export function readComputerUseAuditTail(filePath: string, limit = 20): ComputerUseAuditRecord[] {
  if (!existsSync(filePath)) return []
  try {
    const lines = readFileSync(filePath, 'utf-8').split('\n').filter((line) => line.trim().length > 0)
    const tail = lines.slice(Math.max(0, lines.length - limit))
    const records: ComputerUseAuditRecord[] = []
    for (const line of tail) {
      try {
        const parsed = JSON.parse(line) as ComputerUseAuditRecord
        if (parsed && typeof parsed === 'object' && typeof parsed.action === 'string') {
          records.push(parsed)
        }
      } catch {
        // 单行损坏不影响整体
      }
    }
    return records
  } catch (error) {
    console.warn('[Computer Use] 审计日志读取失败:', error)
    return []
  }
}
