/**
 * 模型推理档位偏好（本地持久化）
 *
 * 以「渠道 ID + 模型 ID」为键记录用户选择的推理档位。
 * 档位选择已并入模型选择器（悬停即选），这里只保存用户显式选择过的组合；
 * 未记录时由模型预设目录 / reasoning profile 的默认档位兜底。
 */

import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import type { AgentThinkingLevel } from '@proma/shared'

/** 档位偏好的存储键（沿用 `proma-` 前缀命名约定）。 */
export const MODEL_REASONING_LEVEL_STORAGE_KEY = 'proma-model-reasoning-level'

/**
 * 推理档位的中文展示名。
 * 模型选择器的档位条空间有限，因此用单字短标签；提示气泡里再给全称。
 */
export const REASONING_LEVEL_SHORT_LABELS: Record<AgentThinkingLevel, string> = {
  off: '关',
  minimal: '极',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超',
  max: '最大',
}

/** 推理档位全称，用于 tooltip 与「当前默认」提示。 */
export const REASONING_LEVEL_FULL_LABELS: Record<AgentThinkingLevel, string> = {
  off: '关闭推理',
  minimal: '极简推理',
  low: '低推理',
  medium: '中推理',
  high: '高推理',
  xhigh: '超高推理',
  max: '最大推理',
}

/** 「渠道 + 模型」的稳定组合键。 */
export function modelReasoningKey(channelId: string, modelId: string): string {
  return `${channelId}:${modelId}`
}

/** 各「渠道 + 模型」组合的推理档位偏好。 */
export const modelReasoningLevelAtom = atomWithStorage<Record<string, AgentThinkingLevel>>(
  MODEL_REASONING_LEVEL_STORAGE_KEY,
  {},
)

/**
 * 解析某模型当前生效的推理档位。
 * 用户显式选择优先，其次取目录声明的默认档位，最后落到档位表首个非 off 档位。
 */
export function resolveEffectiveReasoningLevel(
  preferences: Record<string, AgentThinkingLevel>,
  channelId: string,
  modelId: string,
  levels: readonly AgentThinkingLevel[] | undefined,
  defaultLevel: AgentThinkingLevel | undefined,
): AgentThinkingLevel | undefined {
  if (!levels || levels.length === 0) return undefined
  const stored = preferences[modelReasoningKey(channelId, modelId)]
  if (stored && levels.includes(stored)) return stored
  if (defaultLevel && levels.includes(defaultLevel)) return defaultLevel
  return levels.find((level) => level !== 'off') ?? levels[0]
}

/** 写入档位偏好的原子（保持不可变更新，便于 Jotai 订阅）。 */
export const setModelReasoningLevelAtom = atom(
  null,
  (get, set, input: { channelId: string; modelId: string; level: AgentThinkingLevel | null }): void => {
    const key = modelReasoningKey(input.channelId, input.modelId)
    const current = get(modelReasoningLevelAtom)
    if (input.level === null) {
      if (!(key in current)) return
      const next = { ...current }
      delete next[key]
      set(modelReasoningLevelAtom, next)
      return
    }
    if (current[key] === input.level) return
    set(modelReasoningLevelAtom, { ...current, [key]: input.level })
  },
)
