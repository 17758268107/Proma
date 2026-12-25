/**
 * 记忆系统三层结构共享类型（主进程 + renderer 共用）
 *
 * 对齐商业版 v0.21.37 / v0.22.0：
 * - 三层结构：全局用户画像（关于你）/ 项目规则 AGENTS.md / 项目长期记忆
 * - 单条记忆维护：条目级增删改 + 外部修改冲突检测
 * - 画像历史版本：写入前快照，可预览与回滚
 * - 每周知识核验：knowledgeVerifiedAt + needsKnowledgeReview
 *
 * 说明：packages/shared 的 exports 地图与现有文件由其他代理独占，
 * 因此新类型放在 electron 应用内（main 与 renderer 均可引用）。
 */

import type { SkillFileNode, WorkspaceMemorySummary } from '@proma/shared'

/** 记忆三层：越往上越常驻（全局画像 → 项目规则 → 项目记忆） */
export type MemoryLayer = 'global-profile' | 'project-rules' | 'project-memory'

/** 条目作用域：全局画像单文件；项目记忆按工作区 + 相对路径定位 */
export type MemoryEntryScope =
  | { layer: 'global-profile' }
  | { layer: 'project-memory'; workspaceSlug: string; relativePath: string }

/** 文件指纹：写入前用于检测外部修改（mtime + 内容 hash 双保险） */
export interface MemoryFileFingerprint {
  mtimeMs: number
  hash: string
}

export type MemoryEntryKind = 'list-item' | 'section'

/** 解析出的单条记忆（Markdown 列表项或小节），id 在同一文件内容下稳定可复现 */
export interface MemoryEntry {
  id: string
  kind: MemoryEntryKind
  scope: MemoryEntryScope
  /** 条目原始 Markdown 文本（列表项含标记与续行；小节含标题行与正文） */
  text: string
  /** 所属标题路径（不含小节自身的标题） */
  headingPath: string[]
  /** 0-based 行区间，含头不含尾 */
  startLine: number
  endLine: number
}

/** 一个记忆文件的条目视图（含内容指纹，供后续单条操作做冲突检测） */
export interface MemoryEntryDocument {
  scope: MemoryEntryScope
  filePath: string
  content: string
  fingerprint?: MemoryFileFingerprint
  entries: MemoryEntry[]
}

export interface MemoryEntryMutationOptions {
  /** 读取条目时拿到的文件指纹；不匹配则抛冲突错误等待确认 */
  expected?: MemoryFileFingerprint
  /** 用户已确认覆盖外部修改 */
  force?: boolean
}

export interface MemoryAddEntryInput {
  kind: MemoryEntryKind
  /** 新条目 Markdown 文本；缺少列表标记/标题时自动补全 */
  text: string
  /** 插入到该条目之后；缺省追加到文件末尾 */
  afterEntryId?: string
}

export interface MemoryEntryMutationResult {
  document: MemoryEntryDocument
  /** 新增/更新后的条目（删除时缺省） */
  entry?: MemoryEntry
}

export interface MemorySearchHit {
  entry: MemoryEntry
  /** 命中行摘录 */
  snippet: string
  /** 命中行号（1-based，文件内） */
  lineNumber: number
}

/** 全局用户画像文档（「关于你」） */
export interface MemoryProfileDocument {
  path: string
  exists: boolean
  content: string
  size: number
  updatedAt?: number
  fingerprint?: MemoryFileFingerprint
}

export interface MemoryProfileHistoryVersion {
  /** 快照文件名（时间戳命名），亦是 read/restore 的凭据 */
  id: string
  createdAt: number
  size: number
}

export interface MemoryProfileHistoryContent {
  id: string
  createdAt: number
  content: string
}

/** 项目知识每周核验状态（v0.21.37） */
export interface WorkspaceKnowledgeReviewStatus {
  knowledgeVerifiedAt?: number
  needsKnowledgeReview: boolean
}

/** 扩展 summary：在既有 WorkspaceMemorySummary 上叠加每周核验标志 */
export interface WorkspaceMemorySummaryWithReview extends WorkspaceMemorySummary {
  knowledgeReview: WorkspaceKnowledgeReviewStatus
}

/** 记忆页三块结构的聚合视图 */
export interface MemoryOverview {
  workspaceSlug: string
  workspaceName: string
  globalProfile: MemoryProfileDocument
  agentsMd: WorkspaceMemorySummary['agentsMd']
  summary: WorkspaceMemorySummaryWithReview
  files: SkillFileNode[]
}

/**
 * 冲突错误标记。IPC 边界会把 Error 包装成字符串，renderer 只能通过
 * message 中的稳定标记识别「外部修改冲突」，因此约定所有冲突错误
 * 的 message 均包含该标记。
 */
export const MEMORY_CONFLICT_CODE = 'MEMORY_CONFLICT'

export function isMemoryConflictMessage(message: string): boolean {
  return message.includes(MEMORY_CONFLICT_CODE)
}

/**
 * renderer 侧记忆 API 表面（临时适配层契约）。
 * lead 在 preload 中把 `memory: MemoryApiSurface` 挂到 electronAPI 后生效；
 * 接线前 renderer 通过 getMemoryApi() 得到 undefined 并优雅降级。
 */
export interface MemoryApiSurface {
  getOverview(workspaceSlug: string): Promise<MemoryOverview>
  readGlobalProfile(): Promise<MemoryProfileDocument>
  writeGlobalProfile(content: string, expectedContent?: string): Promise<MemoryProfileDocument>
  listProfileHistory(): Promise<MemoryProfileHistoryVersion[]>
  readProfileHistory(id: string): Promise<MemoryProfileHistoryContent>
  restoreProfileVersion(id: string): Promise<MemoryProfileDocument>
  listEntries(scope: MemoryEntryScope): Promise<MemoryEntryDocument>
  addEntry(scope: MemoryEntryScope, input: MemoryAddEntryInput, options?: MemoryEntryMutationOptions): Promise<MemoryEntryMutationResult>
  updateEntry(scope: MemoryEntryScope, entryId: string, text: string, options?: MemoryEntryMutationOptions): Promise<MemoryEntryMutationResult>
  deleteEntry(scope: MemoryEntryScope, entryId: string, options?: MemoryEntryMutationOptions): Promise<MemoryEntryMutationResult>
  searchEntries(workspaceSlug: string, query: string): Promise<MemorySearchHit[]>
  markKnowledgeVerified(workspaceSlug: string): Promise<WorkspaceKnowledgeReviewStatus>
}