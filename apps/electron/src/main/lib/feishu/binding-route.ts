import type { FeishuChatBinding } from '@proma/shared'

/** Bot 档案里可用于承载飞书消息的落点（BotRecord 的专属主会话与工作区） */
export interface PromaBotRouteTarget {
  sessionId: string
  workspaceId: string
}

/**
 * 解析飞书绑定的实际会话落点。
 *
 * 绑定 Proma Bot 档案（`promaBotId`）时，落到该 Bot 的专属工作区与主会话——Bot 主会话的
 * meta 带 `sourceBotId`。三层引擎接主窗后，引擎 Bot 不再有 Agent 会话（sessionId 为空），
 * 飞书入口会改投引擎 Main 会话；这里只负责旧链路的落点对齐，引擎 Bot 自动跳过。
 * 未绑定 Bot、Bot 已删除或主会话不可用时，保持绑定原有落点：老 binding 没有 `promaBotId`
 * 字段时结果与改动前完全一致。
 */
export function resolveBindingRoute(
  binding: Pick<FeishuChatBinding, 'sessionId' | 'workspaceId' | 'promaBotId'>,
  bot?: PromaBotRouteTarget | null,
): PromaBotRouteTarget {
  if (!binding.promaBotId || !bot) {
    return { sessionId: binding.sessionId, workspaceId: binding.workspaceId }
  }
  return { sessionId: bot.sessionId, workspaceId: bot.workspaceId }
}
