/**
 * 记忆三层结构门面服务（v0.21.37 / v0.22.0）
 *
 * 把已就位的记忆能力组合成 IPC 边界可用的完整表面：
 * - 三层结构聚合视图（全局画像 / 项目规则 AGENTS.md / 项目记忆）
 * - 单条记忆增删改（条目级，不重写整篇文件；外部修改冲突检测）
 * - 全局画像历史版本（写入前快照，可预览与回滚）
 * - 跨全局画像与项目记忆检索
 * - 项目知识每周核验标志与核验记录
 *
 * 说明：所有项目记忆写入都必须经过工作区受限路径解析器，
 * 保证不会因为 renderer 传入非法相对路径而逃逸出 memory/ 根。
 */

import {
  getWorkspaceAgentsMdPath,
  getWorkspaceAutoMemoryDir,
  getAgentWorkspaceBySlug,
  getWorkspaceMemorySummary,
  listAgentWorkspaces,
  listWorkspaceAutoMemoryFiles,
  recordWorkspaceKnowledgeVerification,
} from './agent-workspace-manager'
import {
  addMemoryEntry,
  deleteMemoryEntry,
  readEntryDocument,
  searchMemoryEntries,
  updateMemoryEntry,
  type MemorySearchFile,
} from './memory-entry-service'
import { getGlobalProfileStore } from './memory-global-profile'
import { resolveMemoryFilePath } from './memory-file-paths'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  MemoryAddEntryInput,
  MemoryEntry,
  MemoryEntryDocument,
  MemoryEntryMutationOptions,
  MemoryEntryMutationResult,
  MemoryEntryScope,
  MemoryOverview,
  MemoryProfileDocument,
  MemoryProfileHistoryContent,
  MemoryProfileHistoryVersion,
  MemorySearchHit,
  WorkspaceKnowledgeReviewStatus,
} from '../../types/memory'

/** 项目记忆相对路径必须是 memory/ 内的文本文件 */
function resolveProjectMemoryPath(workspaceSlug: string, relativePath: string): string {
  const memoryDir = getWorkspaceAutoMemoryDir(workspaceSlug)
  const { realPath } = resolveMemoryFilePath(memoryDir, relativePath)
  return realPath
}

function assertScopeLayer(scope: MemoryEntryScope): void {
  if (scope.layer !== 'global-profile' && scope.layer !== 'project-memory') {
    throw new Error(`该记忆层不支持条目级维护: ${String((scope as { layer?: unknown }).layer)}`)
  }
}

/** 记忆页三块结构的聚合视图 */
export function getMemoryOverview(workspaceSlug: string): MemoryOverview {
  const workspace = getAgentWorkspaceBySlug(workspaceSlug)
  if (!workspace) throw new Error(`工作区不存在: ${workspaceSlug}`)
  const summary = getWorkspaceMemorySummary(workspaceSlug)
  return {
    workspaceSlug,
    workspaceName: workspace.name,
    globalProfile: getGlobalProfileStore().read(),
    agentsMd: summary.agentsMd,
    summary,
    files: listWorkspaceAutoMemoryFiles(workspaceSlug),
  }
}

// ===== 全局用户画像（「关于你」） =====

export function readGlobalProfile(): MemoryProfileDocument {
  return getGlobalProfileStore().read()
}

export function writeGlobalProfile(content: string, expectedContent?: string): MemoryProfileDocument {
  return getGlobalProfileStore().write(content, expectedContent)
}

export function listProfileHistory(): MemoryProfileHistoryVersion[] {
  return getGlobalProfileStore().listHistory()
}

export function readProfileHistory(id: string): MemoryProfileHistoryContent {
  return getGlobalProfileStore().readHistory(id)
}

export function restoreProfileVersion(id: string): MemoryProfileDocument {
  return getGlobalProfileStore().restore(id)
}

// ===== 条目级维护 =====

/** 解析 scope 对应的记忆文件绝对路径（含工作区边界校验） */
function resolveScopeFilePath(scope: MemoryEntryScope): string {
  assertScopeLayer(scope)
  if (scope.layer === 'global-profile') return getGlobalProfileStore().profilePath
  return resolveProjectMemoryPath(scope.workspaceSlug, scope.relativePath)
}

export function listMemoryEntries(scope: MemoryEntryScope): MemoryEntryDocument {
  return readEntryDocument(resolveScopeFilePath(scope), scope)
}

/** 全局画像的每次条目写入前先快照旧版本（与整篇写入语义一致） */
function snapshotIfProfileScope(scope: MemoryEntryScope): void {
  if (scope.layer === 'global-profile') {
    getGlobalProfileStore().snapshotCurrent()
  }
}

export function addMemoryEntryForScope(
  scope: MemoryEntryScope,
  input: MemoryAddEntryInput,
  options?: MemoryEntryMutationOptions,
): MemoryEntryMutationResult {
  const filePath = resolveScopeFilePath(scope)
  return addMemoryEntry(filePath, scope, input, {
    expected: options?.expected,
    force: options?.force,
    beforeWrite: () => snapshotIfProfileScope(scope),
  })
}

export function updateMemoryEntryForScope(
  scope: MemoryEntryScope,
  entryId: string,
  text: string,
  options?: MemoryEntryMutationOptions,
): MemoryEntryMutationResult {
  const filePath = resolveScopeFilePath(scope)
  return updateMemoryEntry(filePath, scope, entryId, text, {
    expected: options?.expected,
    force: options?.force,
    beforeWrite: () => snapshotIfProfileScope(scope),
  })
}

export function deleteMemoryEntryForScope(
  scope: MemoryEntryScope,
  entryId: string,
  options?: MemoryEntryMutationOptions,
): MemoryEntryMutationResult {
  const filePath = resolveScopeFilePath(scope)
  return deleteMemoryEntry(filePath, scope, entryId, {
    expected: options?.expected,
    force: options?.force,
    beforeWrite: () => snapshotIfProfileScope(scope),
  })
}

/**
 * 跨层检索：全局画像 + 该工作区项目记忆（MEMORY.md、AGENTS.md 之外的主题文件）。
 * 只检索可读的文本记忆文件，跳过不存在或不可访问的条目。
 */
export function searchMemoryAcrossLayers(workspaceSlug: string, query: string): MemorySearchHit[] {
  const files: MemorySearchFile[] = []
  const profile = getGlobalProfileStore().read()
  if (profile.exists) {
    files.push({ filePath: profile.path, scope: { layer: 'global-profile' } })
  }
  const memoryDir = getWorkspaceAutoMemoryDir(workspaceSlug)
  const collect = (nodes: ReturnType<typeof listWorkspaceAutoMemoryFiles>, prefix: string): void => {
    for (const node of nodes) {
      const relativePath = prefix ? `${prefix}/${node.name}` : node.name
      if (node.type === 'directory') {
        if (node.children) collect(node.children, relativePath)
        continue
      }
      try {
        files.push({
          filePath: resolveMemoryFilePath(memoryDir, relativePath).realPath,
          scope: { layer: 'project-memory', workspaceSlug, relativePath },
        })
      } catch {
        // 单个文件不可访问不影响其他条目检索
      }
    }
  }
  collect(listWorkspaceAutoMemoryFiles(workspaceSlug), '')
  return searchMemoryEntries(query, files)
}

// ===== 每周知识核验 =====

export function getKnowledgeReviewStatus(workspaceSlug: string): WorkspaceKnowledgeReviewStatus {
  return getWorkspaceMemorySummary(workspaceSlug).knowledgeReview
}

export function markKnowledgeVerified(workspaceSlug: string): WorkspaceKnowledgeReviewStatus {
  recordWorkspaceKnowledgeVerification(workspaceSlug)
  return getKnowledgeReviewStatus(workspaceSlug)
}

/** 供提示词构建层引用：AGENTS.md 绝对路径（项目规则层） */
export function getProjectRulesPath(workspaceSlug: string): string {
  return getWorkspaceAgentsMdPath(workspaceSlug)
}

/**
 * 启动时一次性迁移：把各工作区旧的 memory/user-profile.md 合并进全局画像。
 * 迁移标记持久化在全局画像根，同一工作区只合并一次；原文件保留不动。
 */
export function migrateLegacyWorkspaceProfilesToGlobal(): void {
  const sources = listAgentWorkspaces().map((workspace) => ({
    slug: workspace.slug,
    name: workspace.name,
    filePath: join(getWorkspaceAutoMemoryDir(workspace.slug), 'user-profile.md'),
  })).filter((source) => existsSync(source.filePath))
  if (sources.length === 0) return
  getGlobalProfileStore().migrateWorkspaceProfiles(sources)
}

export type { MemoryEntry }
