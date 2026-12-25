/**
 * 项目知识每周核验（v0.21.37）
 *
 * 与既有 memoryReview.lastPromptAt 的 3 天冷却互补：
 * - 冷却机制控制「多久邀请一次记忆复查」；
 * - knowledgeVerifiedAt 记录「项目知识上次被核验」的时间，
 *   超过 7 天在 summary 中暴露 needsKnowledgeReview 标志。
 * 提示词如何消费该标志由 lead 接线，这里只提供纯计算。
 */

import type { WorkspaceKnowledgeReviewStatus } from '../../types/memory'

const DAY_MS = 24 * 60 * 60 * 1000

/** 官方每周自动复查节奏：7 天 */
export const KNOWLEDGE_REVIEW_INTERVAL_DAYS = 7

/**
 * 计算核验状态。基线优先取显式核验时间；从未核验过时回退到
 * 记忆最近更新时间；两者都没有（尚未建立记忆）则不触发复查。
 */
export function computeKnowledgeReviewStatus(
  knowledgeVerifiedAt: number | undefined,
  memoryUpdatedAt: number | undefined,
  now = Date.now(),
): WorkspaceKnowledgeReviewStatus {
  const baseline = knowledgeVerifiedAt ?? memoryUpdatedAt
  return {
    ...(knowledgeVerifiedAt !== undefined && { knowledgeVerifiedAt }),
    needsKnowledgeReview: baseline !== undefined && now - baseline > KNOWLEDGE_REVIEW_INTERVAL_DAYS * DAY_MS,
  }
}