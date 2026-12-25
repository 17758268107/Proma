/**
 * Computer Use 经验存储
 *
 * Agent 完成一个可复用的桌面操作流程后调用 `save_experience` 沉淀；
 * 之后可以 `list_experiences` 查看、`recall_experience` 召回完整步骤。
 *
 * 持久化走 `safe-file.ts` 的原子写（不直接 writeFileSync），
 * 文件损坏或字段非法时按空处理，不影响主流程。
 */

import { randomUUID } from 'node:crypto'
import { readJsonFileSafe, writeJsonFileAtomic } from '../safe-file'
import type { ComputerUseExperience, ComputerUseExperienceStep, ComputerUseExperienceSummary } from '@proma/shared'

/** 经验文件结构。 */
interface ComputerUseExperienceFile {
  readonly version: number
  readonly experiences: readonly ComputerUseExperience[]
}

export interface ComputerUseExperienceStoreOptions {
  /** 经验文件绝对路径 */
  readonly filePath: string
  /** 时间源（测试用） */
  readonly now?: () => number
  /** ID 生成器（测试用） */
  readonly createId?: () => string
}

/** 召回结果：命中时给出经验，未命中时给出候选名称。 */
export interface ComputerUseExperienceRecallResult {
  readonly experience: ComputerUseExperience | null
  readonly candidates: readonly string[]
}

function isValidStep(step: unknown): step is ComputerUseExperienceStep {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return false
  const candidate = step as Record<string, unknown>
  return typeof candidate.action === 'string' && typeof candidate.description === 'string'
}

function isValidExperience(experience: unknown): experience is ComputerUseExperience {
  if (!experience || typeof experience !== 'object' || Array.isArray(experience)) return false
  const candidate = experience as Record<string, unknown>
  if (typeof candidate.id !== 'string' || candidate.id.length === 0) return false
  if (typeof candidate.name !== 'string' || candidate.name.trim().length === 0) return false
  if (typeof candidate.app !== 'string') return false
  if (!Array.isArray(candidate.steps) || candidate.steps.length === 0) return false
  if (!candidate.steps.every(isValidStep)) return false
  if (typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)) return false
  return true
}

/** 归一化单条经验：补齐可选字段并丢弃非法步骤。 */
function normalizeExperience(experience: ComputerUseExperience): ComputerUseExperience {
  return {
    id: experience.id,
    name: experience.name.trim(),
    app: experience.app ?? '',
    steps: experience.steps.filter(isValidStep),
    createdAt: experience.createdAt,
    lastUsedAt: Number.isFinite(experience.lastUsedAt) ? experience.lastUsedAt : experience.createdAt,
    useCount: Number.isFinite(experience.useCount) && experience.useCount >= 0 ? Math.floor(experience.useCount) : 0,
  }
}

/** 经验存储（按文件路径实例化，便于测试注入）。 */
export class ComputerUseExperienceStore {
  private readonly filePath: string
  private readonly now: () => number
  private readonly createId: () => string

  constructor(options: ComputerUseExperienceStoreOptions) {
    this.filePath = options.filePath
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? (() => randomUUID())
  }

  /** 读取全部经验（文件缺失或损坏时返回空数组）。 */
  load(): ComputerUseExperience[] {
    const parsed = readJsonFileSafe<Partial<ComputerUseExperienceFile>>(this.filePath)
    if (!parsed || !Array.isArray(parsed.experiences)) return []
    return parsed.experiences.filter(isValidExperience).map(normalizeExperience)
  }

  private persist(experiences: readonly ComputerUseExperience[]): void {
    const payload: ComputerUseExperienceFile = { version: 1, experiences }
    // 保留 .bak 备份：经验文件是用户资产，崩溃时优先保证不丢
    writeJsonFileAtomic(this.filePath, payload)
  }

  /** 保存（按名称不区分大小写做 upsert）。 */
  save(input: { name: string; app: string; steps: readonly ComputerUseExperienceStep[] }): ComputerUseExperience {
    const name = input.name.trim()
    const now = this.now()
    const experiences = this.load()
    const existingIndex = experiences.findIndex((item) => item.name.toLowerCase() === name.toLowerCase())
    if (existingIndex >= 0) {
      const existing = experiences[existingIndex]!
      const updated: ComputerUseExperience = {
        ...existing,
        name,
        app: input.app.trim(),
        steps: input.steps.filter(isValidStep),
        lastUsedAt: now,
      }
      const next = [...experiences]
      next.splice(existingIndex, 1, updated)
      this.persist(next)
      return updated
    }
    const created: ComputerUseExperience = {
      id: this.createId(),
      name,
      app: input.app.trim(),
      steps: input.steps.filter(isValidStep),
      createdAt: now,
      lastUsedAt: now,
      useCount: 0,
    }
    this.persist([...experiences, created])
    return created
  }

  /** 经验摘要列表（名称 + 适用应用 + 步骤数 + 使用统计）。 */
  list(): ComputerUseExperienceSummary[] {
    return this.load().map((item) => ({
      name: item.name,
      app: item.app,
      stepCount: item.steps.length,
      useCount: item.useCount,
      lastUsedAt: item.lastUsedAt,
    }))
  }

  /** 召回经验：精确匹配优先，其次唯一子串匹配；命中时累加使用统计。 */
  recall(name: string): ComputerUseExperienceRecallResult {
    const needle = name.trim().toLowerCase()
    if (needle.length === 0) {
      return { experience: null, candidates: this.load().map((item) => item.name) }
    }
    const experiences = this.load()
    const exact = experiences.find((item) => item.name.toLowerCase() === needle)
    const partial = experiences.filter((item) => item.name.toLowerCase().includes(needle))
    const target = exact ?? (partial.length === 1 ? partial[0] ?? null : null)
    if (!target) {
      return { experience: null, candidates: (partial.length > 0 ? partial : experiences).map((item) => item.name) }
    }
    const now = this.now()
    // 按对象引用定位，避免 id 重复（异常数据）时改错条目
    const targetIndex = experiences.indexOf(target)
    if (targetIndex < 0) {
      return { experience: null, candidates: experiences.map((item) => item.name) }
    }
    const updated: ComputerUseExperience = { ...target, lastUsedAt: now, useCount: target.useCount + 1 }
    const next = [...experiences]
    next.splice(targetIndex, 1, updated)
    this.persist(next)
    return { experience: updated, candidates: [] }
  }

  /** 经验总数。 */
  count(): number {
    return this.load().length
  }

  /** 清空全部经验，返回被删除的数量。 */
  clear(): number {
    const removed = this.count()
    this.persist([])
    return removed
  }
}
