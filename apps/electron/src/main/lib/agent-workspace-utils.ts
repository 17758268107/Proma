import type { AgentWorkspace } from '@proma/shared'

/** 项目元数据更新输入。 */
export interface WorkspaceUpdates {
  name?: string
  archived?: boolean
  /** 标记/取消 Bot 专属工作区（不出现在普通项目列表）。 */
  botWorkspace?: boolean
}

/**
 * 计算项目元数据更新后的结果（纯函数，便于单测）。
 *
 * 归档只是把项目从列表里收起，不刷新更新时间；只有改名才算一次编辑（v0.19.71 对齐）。
 * 改名仍需避开同名项目，避免列表里出现两个无法区分的入口。
 */
export function mergeWorkspaceUpdates(
  existing: AgentWorkspace,
  updates: WorkspaceUpdates,
  allWorkspaces: readonly AgentWorkspace[],
): AgentWorkspace {
  const nextName = updates.name?.trim()
  const hasRename = Boolean(nextName && nextName !== existing.name)
  if (hasRename && nextName) {
    const duplicate = allWorkspaces.find((workspace) => workspace.id !== existing.id && workspace.name === nextName)
    if (duplicate) {
      throw new Error(`项目名称「${nextName}」已存在`)
    }
  }
  return {
    ...existing,
    ...(hasRename && nextName ? { name: nextName } : {}),
    ...('archived' in updates ? { archived: updates.archived === true } : {}),
    ...('botWorkspace' in updates ? { botWorkspace: updates.botWorkspace === true } : {}),
    updatedAt: hasRename ? Date.now() : existing.updatedAt,
  }
}
