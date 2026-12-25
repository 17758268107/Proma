/**
 * Agent 协作会话纯工具函数
 *
 * 不依赖 Electron 和磁盘服务，便于单元测试。
 */

import {
  PROMA_DEFAULT_PERMISSION_MODE,
  type AgentDelegationRole,
  type AgentDelegationStatus,
  type AgentSessionMeta,
  type PromaPermissionMode,
} from '@proma/shared'

const PERMISSION_RANK: Record<PromaPermissionMode, number> = {
  plan: 0,
  bypassPermissions: 1,
}

export const MAX_RUNNING_DELEGATIONS_PER_PARENT = 50
/** 未显式指定时，父会话等待子会话完成的时长。 */
export const DEFAULT_DELEGATION_WAIT_SECONDS = 60 * 60
/** 显式指定 timeoutSeconds 时允许的最大等待时长。 */
export const MAX_DELEGATION_WAIT_SECONDS = 2 * 60 * 60

/** 单条子会话结果摘要的字符上限（与摘要生成时的截断一致）。 */
export const DELEGATION_RESULT_CHAR_LIMIT = 50_000
/** 一次向父 Agent 汇总多条子会话结果时的总字符预算。 */
export const DELEGATION_RESULT_TOTAL_CHAR_BUDGET = 60_000
/** 均摊后单条结果至少保留的字符数——再短就没有可读性了。 */
export const DELEGATION_RESULT_MIN_CHAR_SLICE = 1_200

/** 被预算收敛后追加的说明：告诉父 Agent 去哪里看完整记录。 */
function buildBudgetTruncationNote(keptChars: number, originalChars: number): string {
  return `\n\n[协作结果已按汇总预算收敛：保留前 ${keptChars} 字符（原 ${originalChars} 字符）。完整记录请打开该子会话查看。]`
}

/**
 * 按总预算收敛多个子会话的结果摘要（v0.20.14 协作子会话结果按预算收敛）。
 *
 * 子会话越多，单条结果保留得越短：把总预算均摊到每条结果（不低于单条最小保留长度、
 * 不超过单条上限），避免一次等待就把几十个超长结果全部塞回父会话上下文。
 * 单条读取时均摊值就是一次总预算，不会额外裁剪。
 */
export function applyDelegationResultBudget<T extends object>(
  items: readonly T[],
  totalBudgetChars: number = DELEGATION_RESULT_TOTAL_CHAR_BUDGET,
): T[] {
  if (items.length === 0) return []
  const share = Math.floor(totalBudgetChars / items.length)
  const perItemLimit = Math.min(DELEGATION_RESULT_CHAR_LIMIT, Math.max(DELEGATION_RESULT_MIN_CHAR_SLICE, share))
  return items.map((item) => {
    const summary = (item as { resultSummary?: unknown }).resultSummary
    if (typeof summary !== 'string' || summary.length <= perItemLimit) return item
    const kept = summary.slice(0, perItemLimit)
    return { ...item, resultSummary: `${kept}${buildBudgetTruncationNote(kept.length, summary.length)}` }
  })
}

/**
 * 为具有副作用的工具调用提供进程内幂等保护。
 *
 * Pi runtime 在流恢复或上游重放时可能再次执行同一个 toolCallId；以父会话和
 * toolCallId 作为键可复用第一次的结果，避免重复创建子会话。缓存有界，防止长
 * 会话中的工具调用 ID 无限累积。
 */
export function createToolCallIdempotencyCache<T>(maxEntries = 512): {
  getOrCreate: (parentSessionId: string, toolCallId: string | undefined, create: () => T) => T
} {
  const entries = new Map<string, T>()

  return {
    getOrCreate(parentSessionId, toolCallId, create) {
      const normalizedCallId = toolCallId?.trim()
      // 缺少稳定调用 ID 时无法安全去重，保持原有执行语义。
      if (!normalizedCallId) return create()

      const key = `${parentSessionId}:${normalizedCallId}`
      if (entries.has(key)) return entries.get(key)!

      const result = create()
      entries.set(key, result)
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value
        if (!oldestKey) break
        entries.delete(oldestKey)
      }
      return result
    },
  }
}

export interface RecoveredDelegationState {
  delegationId: string
  parentSessionId: string
  childSessionId: string
  title: string
  role: AgentDelegationRole
  goal: string
  permissionMode: PromaPermissionMode
  status: AgentDelegationStatus
  startedAt: number
  completedAt?: number
}

export function resolveDelegationPermissionMode(
  _parentMode: PromaPermissionMode | undefined,
  _requestedMode: PromaPermissionMode | undefined,
): PromaPermissionMode {
  // Pi 子会话目前固定直接执行。
  return 'bypassPermissions'
}

export function buildRecoveredDelegationState(input: {
  parentSessionId: string
  delegationId: string
  session: AgentSessionMeta
  fallbackPermissionMode?: PromaPermissionMode
}): RecoveredDelegationState {
  const persistedStatus = input.session.delegationStatus
  // 从持久化记录恢复但不在 live Map 中，说明当前进程并没有这个委派在跑。
  // 若磁盘里还残留 running（例如应用重启/崩溃后），应视为 interrupted，
  // 否则 continue_delegation 会把它误判为“仍在运行”而拒绝恢复。
  const status = persistedStatus === 'running'
    ? 'interrupted'
    : (persistedStatus ?? 'interrupted')
  return {
    delegationId: input.delegationId,
    parentSessionId: input.parentSessionId,
    childSessionId: input.session.id,
    title: input.session.title,
    role: input.session.delegationRole ?? 'custom',
    goal: input.session.delegationGoal ?? '',
    permissionMode: input.session.permissionMode ?? input.fallbackPermissionMode ?? PROMA_DEFAULT_PERMISSION_MODE,
    status,
    startedAt: input.session.createdAt,
    completedAt: persistedStatus ? input.session.updatedAt : undefined,
  }
}

export function buildDelegationPrompt(input: {
  parentSessionId: string
  delegationId: string
  role: AgentDelegationRole
  task: string
  expectedOutput?: string
}): string {
  const expectedOutput = input.expectedOutput?.trim()
  return `你是 Proma 协作子 Agent。你由父 Agent 会话 ${input.parentSessionId} 委派创建，委派 ID 为 ${input.delegationId}。

## 工作边界

- 只处理下面的子任务，不要扩展到父任务的其他部分。
- 不要创建新的协作子会话。
- 如需修改文件，保持改动最小，并在最终回复说明文件路径和验证结果。
- 如果信息不足，直接列出缺口，不要编造。

## 子任务角色

${input.role}

## 子任务

${input.task.trim()}

## 输出要求

${expectedOutput || '最终回复请包含：关键发现、已执行操作、验证结果、剩余风险或建议。'}`
}

export function buildDelegationTaskWithSharedContext(input: {
  sharedContext?: string
  task: string
}): string {
  const sharedContext = input.sharedContext?.trim()
  const task = input.task.trim()
  if (!sharedContext) return task

  return `共享背景：
${sharedContext}

子任务：
${task}`
}
