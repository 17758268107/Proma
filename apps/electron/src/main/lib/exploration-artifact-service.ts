/**
 * 探索分支产物取回服务（v0.23.32）
 *
 * 组合会话管理器与纯推导函数：按分支会话 ID 取回产物文本，
 * 供主会话标题栏「取回到草稿」使用（不会自动发送）。
 */

import type { ExplorationArtifacts } from '@proma/shared'
import { getAgentSessionMeta, getAgentSessionSDKMessages } from './agent-session-manager'
import { deriveExplorationArtifacts } from './exploration-artifacts'

export type { ExplorationArtifacts }

/**
 * 按分支会话 ID 取回产物。
 * 返回 null 的情况：不是探索分支、消息为空或没有任何可取回内容。
 */
export function pullExplorationArtifacts(branchSessionId: string): ExplorationArtifacts | null {
  const meta = getAgentSessionMeta(branchSessionId)
  if (!meta?.explorationParentSessionId) return null
  const messages = getAgentSessionSDKMessages(branchSessionId)
  const text = deriveExplorationArtifacts(messages)
  if (!text.trim()) return null
  return {
    parentSessionId: meta.explorationParentSessionId,
    branchTitle: meta.title ?? '探索分支',
    text,
  }
}
