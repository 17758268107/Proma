/**
 * 技能使用统计（v0.22.28）
 *
 * 记录每个工作区内 Skill 的真实使用情况，供「技能能力中心」按使用排序、
 * 识别 30 天未使用的闲置技能。数据是纯 JSON 配置，遵循本地优先原则。
 *
 * 存储：`~/.proma/skills-usage.json`
 * 结构：`{ [workspaceSlug]: { [skillSlug]: { lastUsedAt, useCount, sessionCount, sessionIds } } }`
 */

import { existsSync } from 'node:fs'
import type { SkillUsageRecord } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

export type { SkillUsageRecord }

/** workspaceSlug → skillSlug → 使用记录（落盘形态带 sessionIds 去重表） */
export type SkillsUsageByWorkspace = Record<string, Record<string, PersistedSkillUsageRecord>>

/** 落盘记录：在共享类型之外附带会话 id 列表，用于跨重启去重。 */
interface PersistedSkillUsageRecord extends SkillUsageRecord {
  sessionIds: string[]
}

/** 30 天未使用判定阈值 */
export const UNUSED_SKILL_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000

let cache: SkillsUsageByWorkspace | null = null
let dirty = false
let flushTimer: ReturnType<typeof setTimeout> | null = null
/** 测试专用覆盖；生产环境为 null。 */
let usagePathOverride: string | null = null

/** 内存去重表：`${workspaceSlug}:${skillSlug}` → 已计入 sessionCount 的 sessionId 集合。 */
const seenSessionIds = new Map<string, Set<string>>()

const FLUSH_DELAY_MS = 1_500

function getUsagePath(): string {
  return usagePathOverride ?? `${getConfigDir()}/skills-usage.json`
}

/** 测试专用：把使用统计文件指向临时路径。 */
export function setSkillsUsagePathForTest(path: string | null): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  cache = null
  dirty = false
  usagePathOverride = path
  seenSessionIds.clear()
}

function loadCache(): SkillsUsageByWorkspace {
  if (cache) return cache
  const path = getUsagePath()
  if (existsSync(path)) {
    const parsed = readJsonFileSafe<SkillsUsageByWorkspace>(path)
    cache = parsed && typeof parsed === 'object' ? parsed : {}
    // 用落盘的会话 id 重建去重表，避免重启后同一会话重复计数。
    for (const [workspaceSlug, bySkill] of Object.entries(cache)) {
      for (const [skillSlug, record] of Object.entries(bySkill)) {
        const persisted = record as Partial<PersistedSkillUsageRecord>
        if (persisted.sessionIds) {
          const key = `${workspaceSlug}:${skillSlug}`
          seenSessionIds.set(key, new Set(persisted.sessionIds))
        }
      }
    }
  } else {
    cache = {}
  }
  return cache
}

function scheduleFlush(): void {
  dirty = true
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushSkillsUsage()
  }, FLUSH_DELAY_MS)
}

/** 立即把内存中的使用统计落盘（测试与退出前调用） */
export function flushSkillsUsage(): void {
  if (!dirty || !cache) return
  dirty = false
  try {
    writeJsonFileAtomic(getUsagePath(), cache)
  } catch (error) {
    console.error('[技能使用统计] 写入失败:', error)
  }
}

/**
 * 记录一次技能使用。
 * - 同一 sessionId 重复激活同一 Skill：只刷新 lastUsedAt，不重复累加次数；
 * - 新会话（或未提供 sessionId）：useCount 与 sessionCount 各 +1，并记录会话 id 用于去重。
 */
export function recordSkillUsage(
  workspaceSlug: string,
  skillSlug: string,
  sessionId?: string,
): void {
  const trimmedWorkspace = workspaceSlug.trim()
  const trimmedSkill = skillSlug.trim()
  if (!trimmedWorkspace || !trimmedSkill) return
  const store = loadCache()
  const bySkill = store[trimmedWorkspace] ?? {}
  const current = bySkill[trimmedSkill] as PersistedSkillUsageRecord | undefined
  const dedupeKey = `${trimmedWorkspace}:${trimmedSkill}`
  const seen = seenSessionIds.get(dedupeKey) ?? new Set<string>()
  const isNewSession = !sessionId || !seen.has(sessionId)
  if (sessionId) seen.add(sessionId)
  seenSessionIds.set(dedupeKey, seen)
  bySkill[trimmedSkill] = {
    lastUsedAt: Date.now(),
    useCount: (current?.useCount ?? 0) + (isNewSession ? 1 : 0),
    sessionCount: (current?.sessionCount ?? current?.useCount ?? 0) + (isNewSession ? 1 : 0),
    sessionIds: isNewSession && sessionId ? [...(current?.sessionIds ?? []), sessionId] : current?.sessionIds ?? [],
  }
  store[trimmedWorkspace] = bySkill
  scheduleFlush()
}

/** 读取某工作区的技能使用表；无记录时返回空对象。 */
export function getSkillsUsage(workspaceSlug: string): Record<string, SkillUsageRecord> {
  const trimmed = workspaceSlug.trim()
  if (!trimmed) return {}
  const store = loadCache()
  return store[trimmed] ? { ...store[trimmed] } : {}
}

/** 技能是否属于「30 天未使用」：从未记录或最近一次早于阈值。 */
export function isSkillUnusedForThirtyDays(
  record: SkillUsageRecord | undefined,
  now = Date.now(),
): boolean {
  if (!record) return true
  return now - record.lastUsedAt >= UNUSED_SKILL_THRESHOLD_MS
}

/** 测试辅助：清空内存缓存，强制下次从磁盘重读。 */
export function resetSkillsUsageCacheForTest(): void {
  flushSkillsUsage()
  cache = null
  dirty = false
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  seenSessionIds.clear()
}
