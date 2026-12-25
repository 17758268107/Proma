/**
 * 会话连续改动流（v0.22.28）
 *
 * 把本会话的文件改动按「轮次（runId）」连成一条时间流：
 * - 当前轮次单独成卡，始终展开；
 * - 更早轮次按时间倒序排列，默认折叠，可一键展开；
 * - 轮次之间给出间隔区间（距上一轮多久），间隔过长的更早轮次收进折叠区。
 *
 * 纯函数 + 明确类型，便于单测；渲染在 SessionChangeStream.tsx。
 */

import type { SessionFileChange } from '@/lib/session-file-changes'

/** 单轮改动 */
export interface ChangeStreamTurn {
  runId: string
  /** 是否为当前正在进行的轮次 */
  isCurrent: boolean
  /** 该轮内文件最后改动时间 */
  updatedAt: number
  files: SessionFileChange[]
}

export interface ChangeStreamModel {
  /** 当前轮次；没有 runId 归属时为 null */
  current: ChangeStreamTurn | null
  /** 更早轮次，按 updatedAt 倒序 */
  earlier: ChangeStreamTurn[]
  /** 更早轮次涉及的文件总数（折叠区文案用） */
  earlierFileCount: number
  /** 全部文件数（去重后） */
  totalFileCount: number
}

/** 间隔超过该阈值时，在时间流里显示「间隔」提示（毫秒） */
export const CHANGE_STREAM_GAP_THRESHOLD_MS = 10 * 60 * 1000

/**
 * 按轮次聚合改动。
 * - 无 runId 归属（历史数据）的改动归入 `runId === ''` 的轮次；
 * - 当前轮次排最前，其余按 updatedAt 倒序；
 * - 同一文件若在多轮出现，各轮都保留（体现「哪一轮改了什么」）。
 */
export function buildChangeStream(
  changes: readonly SessionFileChange[],
  currentRunId?: string,
): ChangeStreamModel {
  const groups = new Map<string, SessionFileChange[]>()
  for (const change of changes) {
    const key = change.runId || ''
    const bucket = groups.get(key)
    if (bucket) bucket.push(change)
    else groups.set(key, [change])
  }

  const turns: ChangeStreamTurn[] = []
  for (const [runId, files] of groups) {
    const sortedFiles = [...files].sort((a, b) => b.updatedAt - a.updatedAt)
    turns.push({
      runId,
      isCurrent: currentRunId !== undefined && runId === currentRunId,
      updatedAt: sortedFiles[0]?.updatedAt ?? 0,
      files: sortedFiles,
    })
  }

  turns.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
    return b.updatedAt - a.updatedAt
  })

  const current = turns.find((turn) => turn.isCurrent) ?? null
  const earlier = turns.filter((turn) => !turn.isCurrent)
  return {
    current,
    earlier,
    earlierFileCount: earlier.reduce((total, turn) => total + turn.files.length, 0),
    totalFileCount: new Set(changes.map((change) => change.path)).size,
  }
}

/** 相邻两轮的间隔是否需要显式提示 */
export function shouldShowGap(previousUpdatedAt: number, nextUpdatedAt: number): boolean {
  return Math.abs(previousUpdatedAt - nextUpdatedAt) >= CHANGE_STREAM_GAP_THRESHOLD_MS
}

/** 间隔的人类可读描述：3 分钟 / 2 小时 / 3 天 */
export function formatChangeGap(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.round(hours / 24)} 天`
}

/** 轮次时间标签：今天 14:32 / 昨天 09:10 / 09-18 14:32 */
export function formatChangeStreamTime(at: number, now = Date.now()): string {
  if (!at) return '更早'
  const date = new Date(at)
  const today = new Date(now)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate()
  if (sameDay) return `今天 ${clock}`
  const yesterday = new Date(now - 24 * 60 * 60 * 1000)
  const isYesterday = date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate()
  if (isYesterday) return `昨天 ${clock}`
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
}
