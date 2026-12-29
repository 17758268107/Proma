/**
 * Bot 资料库（Library）与文件条目类型（Stage D 强行移植 · D1 基础层）
 *
 * 从 slice `library-store.ts`（createLibraryStore 的 storeFile/commitDrafts/
 * deliver/remove 写入的 index.jsonl 记录）与 `bot-library-access`
 * （LibraryAccessRevokedError 的真实使用点：validateVault/available）反推重建。
 * 官方条目 ID 形态 `lib_<8hex>`（checkedPath 正则 L164），草稿 ID `draft_<16hex>`。
 */

/** 资料库条目 ID 形态 */
export const LIBRARY_ITEM_ID_PATTERN = /^lib_[0-9a-f]{8}$/
/** 输入框草稿 ID 形态（library-store slice DRAFT_ID L742） */
export const LIBRARY_DRAFT_ID_PATTERN = /^draft_[0-9a-f]{16}$/

/** 条目生命周期：staged（任务私有暂存）→ delivered（已交付）/ discarded（清理） */
export type LibraryItemStatus = 'staged' | 'delivered' | 'discarded'

/**
 * 条目来源。slice 中实证出现的取值：'user'（输入框提交）、
 * 'subagent' / 'organizer'（purgeTaskStaging scoped 判定 L546）。
 * 其它来源（如生图工具）拿不准，用 (string & {}) 兜底。TODO D6/D7 收敛。
 */
export type LibraryItemSource = 'user' | 'subagent' | 'organizer' | (string & {})

/**
 * 条目类别。由 libraryKindFromMime(mimeType) 推导（函数体不在 slice 内，
 * 取值集合无法证实）—— TODO D2 反推 bot-library-access 后收窄为字面量联合。
 */
export type LibraryItemKind = string

/** Vault 笔记引用（validateVault 用 vaultId/configuredAt 双字段防换库） */
export interface LibraryVaultRef {
  vaultId: string
  configuredAt: string
  relativePath: string
}

/** 交付锚点：条目挂在主会话第 message 条消息的用户/助手一侧 */
export interface LibraryAnchor {
  message: number
  side: 'user' | 'bot'
}

/** index.jsonl 中的一条资料库记录（storeFile + commitDrafts 合并字段集） */
export interface PromaLibraryItem {
  /** `lib_xxxxxxxx` */
  id: string
  botId: string
  /** 同名条目的版本号（同名递增） */
  version: number
  /** 磁盘文件名 */
  name: string
  /** 展示标题（默认同 name） */
  title: string
  mimeType: string
  kind: LibraryItemKind
  size: number
  sha256: string
  source: LibraryItemSource
  vaultRef?: LibraryVaultRef
  /** 生图调用关联（storeFile extra.imageSessionId/imageCall） */
  imageSessionId?: string
  imageCall?: unknown
  /** 来自输入框草稿提交 */
  sourceDraftId?: string
  anchor?: LibraryAnchor
  status: LibraryItemStatus
  createdAt: string
  deliveredAt?: string
  /** 任务私有暂存归属 */
  taskId?: string
  /** 产出者（执行者/组织器 id） */
  producerId?: string
  description?: string
  starred?: boolean
  /** 软删除时间（remove() 追加写入） */
  deletedAt?: string
}

/** 输入框草稿描述（describeDraft 返回） */
export interface LibraryDraftDescriptor {
  id: string
  name: string
  size: number
  mimeType: string
}

/** prepareDrafts 预检后的可提交草稿（含目标 itemId 与内容指纹） */
export interface PreparedLibraryDraft extends LibraryDraftDescriptor {
  path: string
  itemId: string
  sha256: string
}

/**
 * 资料库访问被撤销（Vault 未启用/已换库/文件已移除时抛出）。
 * slice 证据：library-store.ts `throw new LibraryAccessRevokedError(...)`
 * （validateVault、available4 等处，消息均为面向用户的中文提示）。
 */
export class LibraryAccessRevokedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LibraryAccessRevokedError'
  }
}
